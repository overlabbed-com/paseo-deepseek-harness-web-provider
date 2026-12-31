import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import {
  PROVIDER_CAPABILITIES,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { DshHost } from "./internal/host.js";
import { DshWire } from "./internal/wire.js";
import { createDshWebProvider } from "./provider.js";

/**
 * Live contract test: the provider spawns a REAL `dsh web` host and drives it.
 *
 *   DSH_WEB_LIVE=1 npx vitest run plugins/dsh-web-provider
 *
 * A scratch DSH_HOME keeps the user's own DSH state untouched; the host
 * materializes the shipped `web` template there. With no model credentials the
 * prompt turn ends in a credential error, which still proves the prompt reached
 * the adapter — the native `/plan` and `/goal` checks need no model at all.
 *
 *   DSH_WEB_LIVE_HOME=~/.dsh  run against a real, credentialed home
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 240_000;

/** A config event whose plan-mode toggle reads `value`. */
function planToggle(value: boolean) {
  return (event: ProviderEvent): boolean =>
    event.type === "session.config" &&
    event.config.providerOptions?.plan_mode === value;
}

async function dshBinary(): Promise<string> {
  const { stdout } = await execCommand("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

live("dsh-web live", () => {
  let connection: ProviderConnection;
  let home: string;
  let cwd: string;
  let usageHome: string;
  let previousPaseoHome: string | undefined;
  const events: ProviderEvent[] = [];

  beforeAll(async () => {
    home =
      process.env.DSH_WEB_LIVE_HOME ?? (await mkdtemp(path.join(os.tmpdir(), "dsh-web-live-")));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-web-cwd-"));
    // The usage log writer binds PASEO_HOME when the connection is created.
    usageHome = await mkdtemp(path.join(os.tmpdir(), "dsh-web-usage-home-"));
    previousPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = usageHome;
    connection = await createDshWebProvider().connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
      launch: {
        command: await dshBinary(),
        args: [],
        env: { ...process.env, DSH_HOME: home } as Record<string, string>,
      },
    });
    connection.onEvent((event) => {
      events.push(event);
    });
  }, TIMEOUT);

  afterAll(async () => {
    await connection?.close();
    if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousPaseoHome;
    if (process.env.DSH_WEB_LIVE_HOME === undefined) {
      await rm(home, { recursive: true, force: true });
    }
    await rm(cwd, { recursive: true, force: true });
    await rm(usageHome, { recursive: true, force: true }).catch(() => undefined);
  });

  async function wait(predicate: (event: ProviderEvent) => boolean, timeout = TIMEOUT) {
    const started = Date.now();
    for (;;) {
      const found = events.find(predicate);
      if (found !== undefined) return found;
      if (Date.now() - started > timeout) {
        throw new Error(
          `Expected event missing; saw: ${[...new Set(events.map((event) => event.type))].join(", ")}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function send(input: ProviderInput) {
    await connection.send(input);
  }

  it(
    "boots a host, opens a session and lists the host's commands",
    async () => {
      await send({ type: "catalog", requestId: "catalog" });
      const catalog = await wait((event) => event.type === "catalog");
      if (catalog.type !== "catalog") throw new Error("catalog missing");
      // A scratch home has no credentials, so the host reports no routable models;
      // a real home lists them. Either way the catalog call must answer.
      console.log(`PASS check=catalog :: ${String(catalog.catalog.models.length)} models`);

      await send({
        type: "session.open",
        requestId: "open",
        sessionId: "live-1",
        history: "skip",
        config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      });
      await wait((event) => event.type === "session.ready" && event.requestId === "open");
      const opened = await wait((event) => event.type === "session.opened");
      if (opened.type !== "session.opened") throw new Error("opened missing");
      expect(opened.persistence?.data).toMatchObject({
        sessionId: expect.stringMatching(/^session-/),
      });

      const commands = await wait((event) => event.type === "session.commands");
      if (commands.type !== "session.commands") throw new Error("commands missing");
      const names = commands.commands.map((command) => command.name);
      expect(names).toContain("goal");
      expect(names).toContain("plan");
      console.log(`PASS check=commands :: ${names.join(", ")}`);
      const hostCommands = new Set(["goal", "plan", "compact", "feedback", "permission", "export"]);
      const skills = names.filter((name) => !hostCommands.has(name));
      console.log(
        `PASS check=skills :: ${String(skills.length)} (${skills.slice(0, 6).join(", ")})`,
      );

      const config = await wait((event) => event.type === "session.config");
      if (config.type !== "session.config") throw new Error("config missing");
      const modes = config.config.modes;
      expect(modes.length).toBeGreaterThan(0);
      expect(modes.map((mode) => mode.id)).toContain("standard");
      expect(modes.every((mode) => mode.label.length > 0)).toBe(true);
      const controls = config.config.controls ?? [];
      expect(controls.find((control) => control.key === "plan_mode")?.type).toBe("toggle");
      expect(typeof config.config.providerOptions?.plan_mode).toBe("boolean");
      const permission = controls.find(
        (control) => control.key === "permission_preset",
      );
      expect(permission?.type).toBe("select");
      if (permission?.type === "select") {
        // The host's own permissionPresets/catalog decides which presets are
        // offered (read directly in the wire-conformance block below); the
        // control lists those choices and the committed value is one of them.
        expect(permission.choices.length).toBeGreaterThan(0);
        const committed = config.config.providerOptions?.permission_preset;
        expect(typeof committed).toBe("string");
        expect(permission.choices.map((choice) => choice.value)).toContain(committed);
        console.log(
          `PASS check=permission-preset :: ${String(committed ?? "unset")} offered=${permission.choices
            .map((choice) => choice.value)
            .join(",")}`,
        );
      }
      console.log(
        `PASS check=presets :: ${modes.map((mode) => `${mode.id}=${mode.label}`).join(", ")}`,
      );
    },
    TIMEOUT,
  );

  it(
    "selects an agent preset before the first turn",
    async () => {
      const config = await wait((event) => event.type === "session.config");
      if (config.type !== "session.config") throw new Error("config missing");
      const original = config.config.mode;
      const target = config.config.modes.find((mode) => mode.id !== original);
      if (target === undefined) throw new Error("the host offers only one preset");
      await send({
        type: "session.configure",
        requestId: "preset-switch",
        sessionId: "live-1",
        changes: { mode: target.id },
      });
      await wait((event) => event.type === "session.config" && event.config.mode === target.id);
      console.log(`PASS check=preset-switch :: ${target.id}`);
      // Lightweight presets (chat, minimal on 0.3.0-rc.4) do not expose the
      // native /plan command. Switch back to the opened preset so the command
      // plane tests run where /plan is actually offered.
      if (original !== undefined && original !== target.id) {
        await send({
          type: "session.configure",
          requestId: "preset-restore",
          sessionId: "live-1",
          changes: { mode: original },
        });
        await wait((event) => event.type === "session.config" && event.config.mode === original);
        console.log(`PASS check=preset-restore :: ${original}`);
      }
    },
    TIMEOUT,
  );

  it(
    "applies an ordinary permission preset without an acknowledgement",
    async () => {
      const config = await wait((event) => event.type === "session.config");
      if (config.type !== "session.config") throw new Error("config missing");
      const permission = config.config.controls?.find(
        (control) => control.key === "permission_preset",
      );
      if (permission?.type !== "select") {
        throw new Error("the host offers no permission preset control");
      }
      const current = config.config.providerOptions?.permission_preset;
      // Only non-gated presets are safe to drive here. Gated presets raise a
      // Paseo acknowledgement card (permission-ack.ts) and would wait for an
      // answer this test does not give.
      const gated = new Set(["auto", "danger-full-access"]);
      const safe = permission.choices.find(
        (choice) => !gated.has(choice.value) && choice.value !== current,
      );
      if (safe === undefined) {
        console.log("PROBE check=permission-safe :: no alternate safe preset offered");
        return;
      }
      await send({
        type: "session.configure",
        requestId: "permission-safe",
        sessionId: "live-1",
        changes: { providerOptions: { permission_preset: safe.value } },
      });
      await wait(
        (event) =>
          event.type === "request.completed" && event.requestId === "permission-safe",
      );
      await wait(
        (event) =>
          event.type === "session.config" &&
          event.config.providerOptions?.permission_preset === safe.value,
      );
      console.log(`PASS check=permission-safe :: ${safe.value}`);
      // Restore the opened preset when it is itself safe; a gated original
      // would prompt and is left alone.
      if (typeof current === "string" && !gated.has(current)) {
        await send({
          type: "session.configure",
          requestId: "permission-restore",
          sessionId: "live-1",
          changes: { providerOptions: { permission_preset: current } },
        });
        await wait(
          (event) =>
            event.type === "request.completed" && event.requestId === "permission-restore",
        );
        const restored = events.findLast((event) => event.type === "session.config");
        if (restored?.type !== "session.config") throw new Error("config missing");
        expect(restored.config.providerOptions?.permission_preset).toBe(current);
        console.log(`PASS check=permission-restore :: ${current}`);
      }
    },
    TIMEOUT,
  );

  it(
    "runs /plan as the host's own command",
    async () => {
      const clientMessageId = "plan-on";
      await send({
        type: "session.prompt",
        sessionId: "live-1",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "command", name: "plan", arguments: "" },
        },
      });
      await wait(
        (event) =>
          event.type === "session.prompt_result" &&
          event.clientMessageId === clientMessageId &&
          event.result.type === "completed",
      );
      await wait(planToggle(true));
      console.log("PASS check=plan-on :: plan_mode=true");

      const offMessageId = "plan-off";
      await send({
        type: "session.prompt",
        sessionId: "live-1",
        prompt: {
          clientMessageId: offMessageId,
          delivery: "auto",
          input: { type: "command", name: "plan", arguments: "off" },
        },
      });
      await wait(planToggle(false));
      console.log("PASS check=plan-off :: plan_mode=false");
    },
    TIMEOUT,
  );

  it(
    "creates a real goal through /goal",
    async () => {
      await send({
        type: "session.prompt",
        sessionId: "live-1",
        prompt: {
          clientMessageId: "goal-create",
          delivery: "auto",
          input: { type: "command", name: "goal", arguments: "live contract objective" },
        },
      });
      const created = await wait(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "notification" &&
          typeof event.item.message === "string" &&
          event.item.message.includes("Goal created") &&
          event.item.message.includes("live contract objective"),
      );
      if (created.type !== "timeline.item" || created.item.type !== "notification") {
        throw new Error("goal notification missing");
      }
      console.log(`PASS check=goal :: ${created.item.message}`);
    },
    TIMEOUT,
  );

  it(
    "submits a prompt and settles the turn (reply or a credential error)",
    async () => {
      await send({
        type: "session.prompt",
        sessionId: "live-1",
        prompt: {
          clientMessageId: "prompt-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Reply with exactly: ok" }] },
        },
      });
      const terminal = await wait(
        (event) =>
          event.type === "session.turn" &&
          (event.state === "completed" || event.state === "failed" || event.state === "canceled"),
      );
      if (terminal.type !== "session.turn") throw new Error("turn terminal missing");
      if (terminal.state === "completed") {
        const assistant = events.find(
          (event) => event.type === "timeline.item" && event.item.type === "assistant_message",
        );
        expect(assistant).toBeDefined();
        console.log("PASS check=prompt :: model turn completed");
      } else {
        // A credential-free scratch home reaches the adapter and fails there.
        expect(terminal.error?.message ?? "").toMatch(/credential|API key|no API key/i);
        console.log(
          `PASS check=prompt :: turn failed at the adapter (${terminal.error?.message ?? "no message"})`,
        );
      }
    },
    TIMEOUT,
  );

  it(
    "admits a prompt carrying an image",
    async () => {
      // 1x1 red PNG: the host validates the bytes against the declared media type.
      const image =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
      await send({
        type: "session.prompt",
        sessionId: "live-1",
        prompt: {
          clientMessageId: "image-1",
          delivery: "auto",
          input: {
            type: "message",
            content: [
              { type: "text", text: "What colour is this image?" },
              { type: "image", data: image, mimeType: "image/png" },
            ],
          },
        },
      });
      const admitted = await wait(
        (event) => event.type === "session.prompt_result" && event.clientMessageId === "image-1",
      );
      if (admitted.type !== "session.prompt_result") throw new Error("prompt result missing");
      expect(admitted.result.type).not.toBe("failed");
      console.log("PASS check=image :: image prompt admitted");
    },
    TIMEOUT,
  );

  it(
    "refuses a preset switch after the first turn",
    async () => {
      const config = await wait((event) => event.type === "session.config");
      if (config.type !== "session.config") throw new Error("config missing");
      const target = config.config.modes.find((mode) => mode.id !== config.config.mode);
      if (target === undefined) return;
      await send({
        type: "session.configure",
        requestId: "preset-late",
        sessionId: "live-1",
        changes: { mode: target.id },
      });
      const failed = await wait(
        (event) => event.type === "request.failed" && event.requestId === "preset-late",
      );
      if (failed.type !== "request.failed") throw new Error("expected a failed configure");
      expect(failed.error.code).toBe("PRESET_LOCKED");
      console.log(`PASS check=preset-locked :: ${failed.error.message}`);
    },
    TIMEOUT,
  );

  it(
    "delivers the flowly skill to a session and logs its turn usage",
    async () => {
      const skillPath = path.join(cwd, "flowly-live-SKILL.md");
      await writeFile(skillPath, "# Flowly live marker 2026-11-11\nRead flowly_get_task every turn.");
      const contextPath = path.join(cwd, "flowly-live-context.json");
      const cliPath = path.join(cwd, "flowly.mjs");
      await send({
        type: "session.open",
        requestId: "open-flowly-live",
        sessionId: "flowly-live",
        history: "skip",
        config: {
          cwd,
          env: { FLOWLY_SKILL: skillPath, FLOWLY_CONTEXT_FILE: contextPath, FLOWLY_CLI: cliPath },
          settings: {},
          mcpServers: {},
          persist: true,
        },
      });
      const opened = await wait(
        (event) => event.type === "session.opened" && event.sessionId === "flowly-live",
      );
      const dshSessionId =
        opened.type === "session.opened" && opened.persistence
          ? (opened.persistence as { data?: { sessionId?: string } }).data?.sessionId
          : undefined;
      expect(typeof dshSessionId).toBe("string");

      const clientMessageId = "flowly-live-prompt";
      await send({
        type: "session.prompt",
        sessionId: "flowly-live",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "say ready" }] },
        },
      });
      // Without credentials the turn fails at the adapter; either way it ends.
      const turn = await wait(
        (event) =>
          event.type === "session.turn" &&
          event.sessionId === "flowly-live" &&
          (event.state === "completed" || event.state === "failed" || event.state === "canceled"),
      );
      if (turn.type !== "session.turn") throw new Error("session.turn missing");
      console.log(`PASS check=flowly-turn :: ${turn.state}`);

      // The usage row exists for the finished turn (tokens may be zero),
      // keyed by the DSH session id from the opened event's persistence.
      const { readFile } = await import("node:fs/promises");
      const row = JSON.parse(
        await readFile(
          path.join(usageHome, "plugin-data", "dsh-web-provider", "usage", `${dshSessionId}.jsonl`),
          "utf8",
        ),
      ) as Record<string, unknown>;
      expect(row.turnId).toBeTypeOf("string");
      console.log(`PASS check=usage-row :: output=${String(row.outputTokens)}`);

      // The skill text reached the host's durable session log (user message).
      const sessionDir = path.join(home, "sessions");
      const dirs = await readdir(sessionDir).catch(() => [] as string[]);
      let skillSeen = false;
      const decompress = promisify(execFile);
      for (const dir of dirs) {
        const log = path.join(sessionDir, dir, String(dshSessionId), "session.v4.jsonl.zstd");
        try {
          const { stdout } = await decompress("zstd", ["-dc", log], { maxBuffer: 8 * 1024 * 1024 });
          if (stdout.includes("Flowly live marker 2026-11-11")) {
            skillSeen = true;
            break;
          }
        } catch {
          // A different session dir or an unreadable log: keep looking.
        }
      }
      expect(skillSeen).toBe(true);
      console.log("PASS check=flowly-skill-in-log :: skill text in the durable session log");
    },
    TIMEOUT,
  );

  it(
    "streams assistant deltas incrementally on session/follow (D-01)",
    async () => {
      await send({
        type: "session.open",
        requestId: "open-stream-probe",
        sessionId: "stream-probe",
        history: "skip",
        config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      });
      await wait(
        (event) => event.type === "session.opened" && event.sessionId === "stream-probe",
      );
      // The provider opens every follow with assistantStream: true; a host
      // that refused it would fall back silently, so the delta evidence below
      // is what proves the flag took effect on the real host.
      await send({
        type: "session.prompt",
        sessionId: "stream-probe",
        prompt: {
          clientMessageId: "stream-probe-prompt",
          delivery: "auto",
          input: {
            type: "message",
            content: [
              { type: "text", text: "Count from 1 to 30, one number per line, then say ready." },
            ],
          },
        },
      });
      const turn = await wait(
        (event) =>
          event.type === "session.turn" &&
          event.sessionId === "stream-probe" &&
          (event.state === "completed" || event.state === "failed" || event.state === "canceled"),
      );
      if (turn.type !== "session.turn") throw new Error("session.turn missing");
      // Updates to one streamed assistant row (id msg-live-*): each is one
      // assistant-stream chunk the provider rendered before the settlement.
      const updates = new Map<string, number>();
      let finalText = "";
      for (const event of events) {
        if (event.type !== "timeline.item" || event.item.type !== "assistant_message") continue;
        if (!event.item.id.startsWith("msg-live-")) continue;
        updates.set(event.item.id, (updates.get(event.item.id) ?? 0) + 1);
        finalText = event.item.text;
      }
      const streamedUpdates = [...updates.values()].reduce((a, b) => Math.max(a, b), 0);
      console.log(
        `PROBE check=assistant-stream :: turn=${turn.state} streamedRows=${String(updates.size)} maxUpdates=${String(streamedUpdates)}`,
      );
      if (updates.size === 0) {
        // No streamed rows: without model credentials the turn ends at the
        // adapter and the host streams nothing. The flag acceptance itself is
        // unprovable here; say so instead of passing vacuously.
        console.log(
          "PROBE check=assistant-stream :: no streamed rows — the turn produced no model tokens (credential-less home?); delta incrementality UNPROVEN on the live host",
        );
        expect(turn.state).not.toBe("completed");
        return;
      }
      // Incremental: more than one update for the row before the turn ended,
      // and the settlement upserted the final text into the same row.
      expect(streamedUpdates).toBeGreaterThanOrEqual(2);
      expect(finalText.length).toBeGreaterThan(0);
      console.log(
        `PASS check=assistant-stream :: ${String(streamedUpdates)} incremental updates before settlement (D-01)`,
      );
    },
    TIMEOUT,
  );
});

/**
 * Wire conformance: the hand-rolled RFC 6455 + mux client is the riskiest part
 * of the provider, because a host change to framing fails here with no library
 * to catch it. These checks drive the real host's `/api/remote.mux` through the
 * provider's own client (`DshHost.wire`) and assert what comes back, so a frame
 * the client survives but corrupts still fails.
 *
 * The redial check needs the socket to drop under an open stream, which the
 * host will not do on request: a loopback TCP proxy carries the stream and is
 * cut instead. The auth cookie is bound to the authority it was issued for, so
 * the proxy rewrites `Host` to the real one and only the mux goes through it.
 */
live("dsh-web live wire conformance", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "dsh-wire-live-home-"));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-wire-live-cwd-"));
    host = await DshHost.start({
      command: [await dshBinary()],
      env: { ...process.env, DSH_HOME: home } as NodeJS.ProcessEnv,
      cwd,
    });
    await until(() => host.wire.connection.connected, "the mux connection");
  }, TIMEOUT);

  afterAll(async () => {
    await host?.close();
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }, TIMEOUT);

  interface Frame {
    type?: string;
    code?: string;
    message?: string;
  }

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  async function until(predicate: () => boolean, what: string, timeout = 15_000): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`);
      await sleep(20);
    }
  }

  function openStream(wire: DshWire, endpoint: string, args: unknown) {
    const frames: Frame[] = [];
    const handle = wire.open(endpoint, args, {
      item: (value) => frames.push(value as Frame),
      end: () => frames.push({ type: "$end" }),
      error: (error) => frames.push({ type: "$error", code: error.code, message: error.message }),
    });
    return { frames, handle };
  }

  /** One loopback TCP proxy in front of the host, so a test can cut the stream. */
  function makeProxy(targetPort: number) {
    const sockets = new Set<Socket>();
    const server = createServer((client) => {
      const upstream = connect(targetPort, "127.0.0.1");
      sockets.add(client);
      sockets.add(upstream);
      let rewritten = false;
      client.on("data", (chunk: Buffer) => {
        if (rewritten) {
          upstream.write(chunk);
          return;
        }
        rewritten = true;
        const text = chunk.toString("latin1").replace(/^Host: .*$/im, `Host: 127.0.0.1:${String(targetPort)}`);
        upstream.write(Buffer.from(text, "latin1"));
      });
      upstream.pipe(client);
      const drop = (): void => {
        client.destroy();
        upstream.destroy();
        sockets.delete(client);
        sockets.delete(upstream);
      };
      client.on("error", drop);
      client.on("close", drop);
      upstream.on("error", drop);
      upstream.on("close", drop);
    });
    return {
      listen: (): Promise<number> =>
        new Promise((resolve) => {
          server.listen(0, "127.0.0.1", () => {
            resolve((server.address() as AddressInfo).port);
          });
        }),
      cut: (): void => {
        for (const socket of [...sockets]) socket.destroy();
      },
      close: (): Promise<void> =>
        new Promise((resolve) => {
          for (const socket of [...sockets]) socket.destroy();
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  it(
    "reads the permission preset catalog and its gated options directly",
    async () => {
      const result = await host.wire.call("permissionPresets/catalog", {});
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error.message);
      const catalog = result.value as {
        options?: Array<{ value?: string; requiresConfirmation?: boolean }>;
        defaultPreset?: string;
      };
      const options = catalog.options ?? [];
      expect(options.length).toBeGreaterThan(0);
      expect(typeof catalog.defaultPreset).toBe("string");
      expect(options.map((option) => option.value)).toContain(catalog.defaultPreset);
      const gated = options.filter(
        (option) =>
          option.requiresConfirmation === true ||
          option.value === "auto" ||
          option.value === "danger-full-access",
      );
      console.log(
        `PASS check=permission-catalog :: default=${String(catalog.defaultPreset)} options=${options
          .map((option) => `${String(option.value)}${option.requiresConfirmation === true ? "*" : ""}`)
          .join(",")} gated=${gated.map((option) => String(option.value)).join(",")}`,
      );
    },
    TIMEOUT,
  );

  it(
    "reports an error frame for bad args and for a unary method, and keeps the socket",
    async () => {
      const bad = openStream(host.wire, "session/follow", { request: {} });
      await until(() => bad.frames.length > 0, "the input-invalid frame");
      expect(bad.frames[0]?.code).toBe("gateway/input-invalid");
      console.log(`PASS check=error-frame-args :: ${bad.frames[0]?.code ?? ""}`);

      const unary = openStream(host.wire, "session/list", {});
      await until(() => unary.frames.length > 0, "the arguments-invalid frame");
      expect(unary.frames[0]?.code).toBe("gateway/arguments-invalid");
      console.log(`PASS check=error-frame-unary :: ${unary.frames[0]?.code ?? ""}`);

      expect(host.wire.connection.connected).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "delivers nothing after a cancel and keeps serving the same socket",
    async () => {
      const events = openStream(host.wire, "$events", {});
      await until(() => events.frames.length > 0, "the $events ready frame");
      expect(events.frames[0]?.type).toBe("ready");

      events.handle.cancel();
      const seen = events.frames.length;
      await sleep(500);
      expect(events.frames).toHaveLength(seen);
      console.log(`PASS check=cancel :: no frames after cancel (${String(seen)} before)`);

      const again = openStream(host.wire, "$events", {});
      await until(() => again.frames.length > 0, "a fresh stream after the cancel");
      expect(again.frames[0]?.type).toBe("ready");
      console.log("PASS check=cancel-survives :: the socket still serves a new stream");
    },
    TIMEOUT,
  );

  it(
    "survives a 300 KB uplink frame and reports the overflow, keeping the socket",
    async () => {
      const created = await host.wire.call("session/create", { request: { cwd } });
      expect(created.ok).toBe(true);
      const sessionId =
        created.ok && created.value !== null && typeof created.value === "object"
          ? (created.value as { sessionId?: string }).sessionId
          : undefined;
      expect(typeof sessionId).toBe("string");

      const follow = openStream(host.wire, "session/follow", {
        request: { address: { kind: "session", sessionId } },
      });
      await until(() => follow.frames.length > 0, "the follow snapshot");
      expect(follow.frames[0]?.type).toBe("snapshot");

      follow.handle.item("x".repeat(300_000));
      await until(
        () => follow.frames.some((frame) => frame.code === "gateway/uplink-overflow"),
        "the uplink-overflow frame",
      );
      // The host decoded the 64-bit length header and refused on size, rather
      // than closing the socket on a malformed frame.
      expect(host.wire.connection.connected).toBe(true);
      console.log("PASS check=long-uplink :: gateway/uplink-overflow, socket still connected");
    },
    TIMEOUT,
  );

  it(
    "answers the host heartbeat across three ping intervals",
    async () => {
      // The host pings every 2000 ms and terminates after two missed pongs. A
      // reconnect would hide that, so any drop in the window fails the check.
      const drops: string[] = [];
      const off = host.wire.onConnection((state) => {
        if (!state.connected) drops.push(state.detail ?? "disconnected");
      });
      await sleep(7_000);
      off();
      expect(drops).toEqual([]);
      expect(host.wire.connection.connected).toBe(true);
      const events = openStream(host.wire, "$events", {});
      await until(() => events.frames.length > 0, "a stream after 7 s idle");
      expect(events.frames[0]?.type).toBe("ready");
      console.log("PASS check=heartbeat :: no drop across 7 s idle, still streaming");
    },
    TIMEOUT,
  );

  it(
    "recovers when the stream socket drops under an open stream",
    async () => {
      const proxy = makeProxy(host.port);
      const proxyPort = await proxy.listen();
      const wire = new DshWire(`http://127.0.0.1:${String(proxyPort)}`);
      wire.setCookie(host.cookie);
      const states: boolean[] = [];
      wire.onConnection((state) => {
        states.push(state.connected);
      });
      wire.start();
      try {
        await until(() => wire.connection.connected, "the connection through the proxy");
        const events = openStream(wire, "$events", {});
        await until(() => events.frames.length > 0, "the ready frame through the proxy");
        expect(events.frames[0]?.type).toBe("ready");

        proxy.cut();
        await until(
          () => events.frames.some((frame) => frame.code === "upstream-lost"),
          "the upstream-lost failure on the open stream",
        );
        expect(states).toContain(false);
        console.log("PASS check=redial-drop :: open stream failed with upstream-lost");

        await until(() => wire.connection.connected, "the redial");
        const again = openStream(wire, "$events", {});
        await until(() => again.frames.length > 0, "the ready frame after redial");
        expect(again.frames[0]?.type).toBe("ready");
        console.log("PASS check=redial-recover :: reconnected and streamed again");
      } finally {
        wire.stop();
        await proxy.close();
      }
    },
    TIMEOUT,
  );

});
