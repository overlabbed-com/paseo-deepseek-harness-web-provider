import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROVIDER_CAPABILITIES,
  ProviderEventSchema,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
} from "@getpaseo/plugin/server/provider";
import { createDshWebProvider } from "./provider.js";
import { INBOUND_CONTRACT_PLUGIN_VERSION } from "./internal/inbound.js";
import { ACTION_CARD_ITEM_DATA, EMITTED_FRAMES, frameIssues } from "./internal/frames.js";
import { DshHost } from "./internal/host.js";
import { Session } from "./internal/session.js";
import { actActionCard, fetchAttachment } from "./internal/surface-registry.js";
import { encodeContent } from "./internal/prompt.js";

const fake = fileURLToPath(new URL("../test/fake-host.mjs", import.meta.url));

/**
 * Test-side view of provider events. Every event still passes through
 * ProviderEventSchema.parse at runtime (harness and rawSession below); typing
 * the captured array loosely lets tests read variant fields directly.
 */
type TestEvent = Record<string, any>;
const provider = createDshWebProvider();
const temporary: string[] = [];
const connections: ProviderConnection[] = [];
const hosts: DshHost[] = [];
let previousPaseoHome: string | undefined;

/**
 * Wait for a usage log to hold `rows` complete lines. The writer is
 * fire-and-forget, so a row can land just after the event that announced it, and
 * a single read can catch the file mid-append.
 */
async function usageRows(file: string, rows: number): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const text = await readFile(file, "utf8");
      const lines = text.split("\n").filter((line) => line !== "");
      if (lines.length >= rows) {
        return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      }
    } catch {
      // Missing or mid-append: keep waiting.
    }
    if (Date.now() > deadline) {
      throw new Error(`usage log did not reach ${String(rows)} complete rows: ${file}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  await Promise.all(
    temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
  if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousPaseoHome;
});

async function harness(
  options: {
    env?: Record<string, string>;
    /** Runs after the scratch dirs exist, before connect — the eager warm boots here. */
    beforeConnect?: (cwd: string) => Promise<void>;
  } = {},
) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-web-test-"));
  temporary.push(cwd);
  // Test isolation: turns the fake host completes write usage rows — keep them
  // inside this test's scratch home, never the real plugin-data store.
  previousPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = cwd;
  await options.beforeConnect?.(cwd);
  const launch: ProviderLaunch = {
    command: process.execPath,
    args: [fake],
    // A scratch DSH_HOME keeps the isolation probe away from the real profile.
    env: { DSH_HOME: cwd, ...(options.env ?? {}) },
  };
  const connection = await provider.connect({
    versions: [1],
    capabilities: PROVIDER_CAPABILITIES,
    launch,
  });
  connections.push(connection);
  const events: TestEvent[] = [];
  connection.onEvent((event) => {
    // Every event must satisfy the provider wire contract; a bad one kills the
    // daemon's connection, not just the call.
    ProviderEventSchema.parse(event);
    events.push(event);
  });

  function attach(conn: ProviderConnection, stream: TestEvent[]) {
    async function wait(predicate: (event: TestEvent) => boolean, timeout = 10_000) {
      const started = Date.now();
      for (;;) {
        const found = stream.find(predicate);
        if (found !== undefined) return found;
        if (Date.now() - started > timeout) {
          throw new Error(
            `Expected event missing; saw: ${stream.map((event) => event.type).join(", ")}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    async function send(input: ProviderInput) {
      await conn.send(input);
    }

    async function request(input: ProviderInput) {
      await send(input);
      if ("requestId" in input) {
        await wait(
          (event) =>
            "requestId" in event &&
            event.requestId === input.requestId &&
            (event.type === "request.completed" ||
              event.type === "request.failed" ||
              event.type === "session.ready" ||
              event.type === "catalog"),
        );
      }
    }

    async function open(
      sessionId = "s",
      mode?: string,
      modelConfig?: { model?: string; thinkingOption?: string },
    ) {
      await request({
        type: "session.open",
        requestId: `open-${String(stream.length)}`,
        sessionId,
        history: "skip",
        config: {
          cwd,
          env: {},
          settings: {},
          mcpServers: {},
          persist: true,
          ...(mode === undefined ? {} : { mode }),
          ...(modelConfig ?? {}),
        },
      });
    }

    async function prompt(text: string, sessionId = "s") {
      const clientMessageId = `prompt-${String(stream.length)}`;
      await send({
        type: "session.prompt",
        sessionId,
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text }] },
        },
      });
      await wait(
        (event) =>
          event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
      );
      return clientMessageId;
    }

    async function command(name: string, argumentsText: string, sessionId = "s") {
      const clientMessageId = `command-${String(stream.length)}`;
      await send({
        type: "session.prompt",
        sessionId,
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "command", name, arguments: argumentsText },
        },
      });
      await wait(
        (event) =>
          event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
      );
      return clientMessageId;
    }

    return { connection: conn, events: stream, wait, send, request, open, prompt, command };
  }

  const primary = attach(connection, events);

  async function connectPeer() {
    const peer = await provider.connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
      launch,
    });
    connections.push(peer);
    const peerEvents: TestEvent[] = [];
    peer.onEvent((event) => {
      ProviderEventSchema.parse(event);
      peerEvents.push(event);
    });
    return attach(peer, peerEvents);
  }

  return { ...primary, cwd, connectPeer };
}

/**
 * D-21: a Session wired straight to the fake host, bypassing the Paseo daemon.
 * Paseo's ProviderInput union carries no feedback verb (provider.ts L247-282),
 * so the mapping's only callers are these direct ones — the same gap the
 * methods document.
 */
async function rawSession() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-web-test-"));
  temporary.push(cwd);
  previousPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = cwd;
  const host = await DshHost.start({
    command: [process.execPath, fake],
    env: { DSH_HOME: cwd },
  });
  hosts.push(host);
  const events: TestEvent[] = [];
  const session = new Session({
    id: "raw",
    config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
    wire: host.wire,
    capabilities: [],
    catalog: () => null,
    emit: (event) => {
      ProviderEventSchema.parse(event);
      events.push(event);
    },
    onClosed: () => {},
    answerWaterfall: async () => ({ ok: true, value: null }),
  });
  await session.open("open-raw", undefined, "skip");
  return { session, events, cwd, wire: host.wire };
}

/** A config event whose permission preset reads `value`. */
function permissionPreset(value: string) {
  return (event: TestEvent): boolean =>
    event.type === "session.config" &&
    event.config.providerOptions?.permission_preset === value;
}

/** A config event whose plan-mode toggle reads `value`. */
function planToggle(value: boolean) {
  return (event: TestEvent): boolean =>
    event.type === "session.config" && event.config.providerOptions?.plan_mode === value;
}

/** Reads the fake host's request record (one JSON object per line). */
async function recordedRequests(home: string) {
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(path.join(home, "fake-requests.jsonl"), "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("dsh-web provider", () => {
  it("registers the Paseo Installation contract and official links", () => {
    const registration = createDshWebProvider();
    expect(registration.installation).toBeDefined();
    expect(registration.installation?.installUrl).toBe("https://deepseek.com/harness");
    expect(registration.installation?.updateUrl).toBe("https://deepseek.com/harness");
    expect(typeof registration.installation?.inspect).toBe("function");
    expect(typeof registration.installation?.checkForUpdates).toBe("function");
    expect(typeof registration.installation?.update).toBe("function");
  });

  it("advertises image prompts and encodes them as DSH image blocks", async () => {
    const { connection } = await harness();
    expect(connection.capabilities).toContain("prompt.image");
    expect(
      await encodeContent({
        clientMessageId: "image-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "what is in this image" },
            { type: "image", data: "AAAA", mimeType: "image/png" },
          ],
        },
      }),
    ).toEqual([
      { type: "text", text: "what is in this image" },
      { type: "image", mediaType: "image/png", data: "AAAA" },
    ]);
  });

  it("advertises structured output and wraps an output schema into the message", async () => {
    const { connection, open, send, events, wait } = await harness();
    expect(connection.capabilities).toContain("prompt.output_schema");
    await open();
    const clientMessageId = "schema-prompt-1";
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId,
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "summarize the card" }] },
        outputSchema: {
          type: "object",
          properties: { state: { type: "string" } },
          required: ["state"],
        },
      },
    });
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    const result = events.find(
      (event) =>
        event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
    if (result?.type !== "session.prompt_result" || result.result.type !== "turn") {
      throw new Error("schema prompt did not run a turn");
    }
    // The fake host joins every text block into its reply, so the wrapped
    // instruction must reach the model and come back in the assistant message.
    const assistant = events.find(
      (event) => event.type === "timeline.item" && event.item.type === "assistant_message",
    );
    if (assistant?.type !== "timeline.item" || assistant.item.type !== "assistant_message") {
      throw new Error("assistant message missing");
    }
    expect(assistant.item.text).toContain("JSON Schema");
    expect(assistant.item.text).toContain('"state"');
    // The user's own text leads the message; the schema rides after it.
    const user = events.find(
      (event) => event.type === "timeline.item" && event.item.type === "user_message",
    );
    if (user?.type !== "timeline.item" || user.item.type !== "user_message") {
      throw new Error("user message missing");
    }
    expect(user.item.text.startsWith("summarize the card")).toBe(true);
  });

  it("reopens a persisted session by adopting the named native session", async () => {
    const { open, request, events, wait, cwd } = await harness();
    await open(); // puts session-fake-1 on the host
    await request({
      type: "session.open",
      requestId: "reopen-1",
      sessionId: "reopened",
      history: "replay",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    await wait((event) => event.type === "session.opened" && event.sessionId === "reopened");
    const opened = events.find(
      (event) => event.type === "session.opened" && event.sessionId === "reopened",
    );
    if (opened?.type !== "session.opened" || opened.persistence === undefined) {
      throw new Error("reopened session carried no persistence handle");
    }
    // The host must adopt the named session, not mint a replacement.
    expect((opened.persistence.data as { sessionId?: unknown }).sessionId).toBe("session-fake-1");
  });

  it("opens a fresh session when the host cannot resume the persisted one", async () => {
    const { request, events, wait, prompt, cwd } = await harness();
    await request({
      type: "session.open",
      requestId: "reopen-gone-1",
      sessionId: "gone",
      history: "skip",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-vanished" } },
    });
    await wait((event) => event.type === "session.opened" && event.sessionId === "gone");
    const opened = events.find(
      (event) => event.type === "session.opened" && event.sessionId === "gone",
    );
    if (opened?.type !== "session.opened" || opened.persistence === undefined) {
      throw new Error("fallback open carried no persistence handle");
    }
    const id = (opened.persistence.data as { sessionId?: unknown }).sessionId;
    expect(typeof id).toBe("string");
    expect((id as string).startsWith("session-")).toBe(true);
    // The fallback session is usable: a prompt runs a real turn.
    await prompt("hello there", "gone");
    await wait((event) => event.type === "session.turn" && event.state === "completed");
  });

  it("does not replace a saved session when session/state fails transiently", async () => {
    const h = await harness();
    await h.open(); // puts session-fake-1 on the host
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(h.cwd, "fake-state.json"), JSON.stringify({ error: "carrier" }));
    await h.request({
      type: "session.open",
      requestId: "reopen-carrier-1",
      sessionId: "keep-saved",
      history: "skip",
      config: { cwd: h.cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    const failed = h.events.find(
      (event) => event.type === "request.failed" && event.requestId === "reopen-carrier-1",
    );
    if (failed?.type !== "request.failed") throw new Error("request.failed missing");
    expect(failed.error.code).toBe("carrier");
    expect(failed.error.message).toContain("could not check the saved session");
    expect(
      h.events.some((event) => event.type === "session.opened" && event.sessionId === "keep-saved"),
    ).toBe(false);
    const requests = await recordedRequests(h.cwd);
    // Only the first open's create; the transient resume failure created nothing.
    expect(requests.filter((row) => row.method === "session/create")).toHaveLength(1);
  }, 20_000);

  it("reads the 0.3.0-rc.1 catalog name and falls back to the 0.2.2-rc.5 one", async () => {
    // Both shapes in one test: the installed host answers models/catalog; a
    // rolled-back host answers only session/modelCatalog. The legacy fake also
    // fails the new name, which is exactly the rollback case.
    const current = await harness();
    await current.request({ type: "catalog", requestId: "catalog-new" });
    const fresh = current.events.find((event) => event.type === "catalog");
    if (fresh?.type !== "catalog") throw new Error("catalog missing");
    expect(fresh.catalog.models.map((model: any) => model.id)).toEqual([
      "fake-provider/fake-model",
      "fake-provider/fake-model-fast",
    ]);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const legacy = await harness({
        env: { DSH_FAKE_LEGACY_CATALOG: "1", DSH_FAKE_FAIL_ENDPOINTS: "models/catalog" },
      });
      await legacy.request({ type: "catalog", requestId: "catalog-legacy" });
      const rolledBack = legacy.events.find((event) => event.type === "catalog");
      if (rolledBack?.type !== "catalog") throw new Error("catalog missing on the fallback");
      expect(rolledBack.catalog.models.map((model: any) => model.id)).toEqual([
        "fake-provider/fake-model",
        "fake-provider/fake-model-fast",
      ]);
      // The fallback is named, not silent: both probes appear in the inventory line.
      const summary = logSpy.mock.calls
        .map((call) => call.join(" "))
        .find(
          (line) =>
            line.includes("host optional endpoints") &&
            line.includes("session/modelCatalog=ok"),
        );
      expect(summary).toContain("models/catalog=method-unavailable");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("advertises the host's models and the Build/Plan modes", async () => {
    const { request, events } = await harness();
    await request({ type: "catalog", requestId: "catalog-1" });
    const catalog = events.find((event) => event.type === "catalog");
    if (catalog?.type !== "catalog") throw new Error("catalog missing");
    expect(catalog.catalog.models.map((model: any) => model.id)).toEqual([
      "fake-provider/fake-model",
      "fake-provider/fake-model-fast",
    ]);
    expect(catalog.catalog.defaultModel).toBe("fake-provider/fake-model");
    expect(catalog.catalog.thinkingOptions?.map((option: any) => option.id)).toEqual(["low", "high"]);
    // The create screen reads modes from the catalog, not only from a session.
    expect(catalog.catalog.modes.map((mode: any) => mode.id)).toEqual([
      "standard",
      "ptc",
      "cordis",
      "minimal",
      "dsh-ops",
      "plan",
    ]);
    expect(catalog.catalog.defaultMode).toBe("standard");
  });

  it("opens a session in the fixed event order with the host's command list", async () => {
    const { open, events } = await harness();
    await open();
    const order = events.map((event) => event.type);
    expect(order.indexOf("session.opened")).toBeLessThan(order.indexOf("session.config"));
    expect(order.indexOf("session.config")).toBeLessThan(order.indexOf("session.commands"));
    expect(order.indexOf("session.commands")).toBeLessThan(order.indexOf("session.ready"));
    const opened = events.find((event) => event.type === "session.opened");
    if (opened?.type !== "session.opened") throw new Error("opened missing");
    expect(opened.persistence).toEqual({ version: 1, data: { sessionId: "session-fake-1" } });
    const commands = events.find((event) => event.type === "session.commands");
    if (commands?.type !== "session.commands") throw new Error("commands missing");
    // The host lists `export`; Paseo cannot present a ZIP download, so it is hidden.
    expect(commands.commands.map((command: any) => command.name)).toEqual([
      "goal",
      "plan",
      "compact",
      "feedback",
      "deep-research",
      "write-tests",
    ]);
    const config = events.find((event) => event.type === "session.config");
    if (config?.type !== "session.config") throw new Error("config missing");
    // The host's presets are the modes; the shipped ones have no published name,
    // so the labels come from DSH 0.4.1's built-in locale mapping. `cordis`
    // stays in this fake roster as a legacy offered fixture, so it falls back
    // to its id instead of a separate Creator label.
    expect(config.config.mode).toBe("standard");
    expect(config.config.modes.map((mode: any) => mode.id)).toEqual([
      "standard",
      "ptc",
      "cordis",
      "minimal",
      "dsh-ops",
      "plan",
    ]);
    expect(config.config.modes.map((mode: any) => mode.label)).toEqual([
      "Legacy mode",
      "Agent Mode",
      "cordis",
      "Minimal mode",
      "Ops",
      "Plan",
    ]);
    // Plan is a toggle, the D-23a Agent teams dropdown rides the agentTeam
    // projection, and the permission preset is a select: all three coexist as
    // composer controls with their committed values in providerOptions.
    expect(config.config.controls).toEqual([
      expect.objectContaining({
        type: "toggle",
        key: "plan_mode",
        label: "Plan",
        defaultValue: false,
      }),
      expect.objectContaining({
        type: "select",
        key: "agent_team",
        label: "Agent teams",
        defaultValue: "off",
        choices: [
          { label: "Off", value: "off" },
          { label: "On", value: "on" },
        ],
      }),
      expect.objectContaining({
        type: "select",
        key: "permission_preset",
        label: "Permissions",
        defaultValue: "workspace-write",
        choices: [
          { label: "Read Only", value: "read-only" },
          { label: "Workspace Write", value: "workspace-write" },
          {
            label: "Auto",
            value: "auto",
            description: "Automated review before commands run.",
          },
          { label: "Full access", value: "danger-full-access" },
        ],
      }),
    ]);
    expect(config.config.providerOptions).toEqual({
      plan_mode: false,
      agent_team: "off",
      permission_preset: "workspace-write",
    });
  });

  it("projects a prompt turn into prompt_result, turn, messages and usage", async () => {
    const { open, prompt, events, wait } = await harness();
    await open();
    const clientMessageId = await prompt("hello there");
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    const result = events.find(
      (event) =>
        event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
    if (result?.type !== "session.prompt_result" || result.result.type !== "turn") {
      throw new Error("prompt_result was not a turn");
    }
    const user = events.find(
      (event) => event.type === "timeline.item" && event.item.type === "user_message",
    );
    if (user?.type !== "timeline.item" || user.item.type !== "user_message")
      throw new Error("user message missing");
    expect(user.item.text).toBe("hello there");
    expect(user.item.clientMessageId).toBe(clientMessageId);
    const assistant = events.find(
      (event) => event.type === "timeline.item" && event.item.type === "assistant_message",
    );
    if (assistant?.type !== "timeline.item" || assistant.item.type !== "assistant_message") {
      throw new Error("assistant message missing");
    }
    expect(assistant.item.text).toBe("fake reply to: hello there");
    // Wait for the usage event itself: the provider emits session.usage after
    // the turn-completed event, so scanning the array after a turn wait races
    // on slower CI runners (measured: inputTokens 11 vs 22 on runs
    // 43935167038 / 43936552236).
    const usage = await wait((event) => event.type === "session.usage");
    if (usage?.type !== "session.usage") throw new Error("usage missing");
    expect(usage.usage).toMatchObject({ inputTokens: 11, cachedInputTokens: 5, outputTokens: 7 });
    const started = events.find(
      (event) => event.type === "session.turn" && event.state === "started",
    );
    if (started?.type !== "session.turn") throw new Error("turn start missing");
    expect(started.turnId).toBe(result.result.turnId);
  });

  // D-14 identity: the provider forwards the fake host's tokenUsage and
  // sessionStats verbatim — the emitted usage IS the host's totals under the
  // documented mapping, not a provider-side approximation.
  it("forwards DSH's tokenUsage/sessionStats verbatim and carries no rate-table cost", async () => {
    const { open, prompt, events, wait, cwd } = await harness();
    await open();
    await prompt("turn one");
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    await prompt("turn two");
    // Wait for the cumulative usage emission itself (see the race note above):
    // the second turn's session.usage arrives after its turn-completed event.
    await wait(
      (event) => event.type === "session.usage" && event.usage.inputTokens === 22,
    );
    const usages = events.filter((event) => event.type === "session.usage");
    if (usages.length === 0 || usages.at(-1)?.type !== "session.usage") {
      throw new Error("usage missing");
    }
    // The fake host settles one {uncached 11, output 7, cacheRead 3, cacheWrite 2}
    // sample per turn; the tokenUsage projection totals are 11/7/3/2 per turn.
    // Mapping: inputTokens ← uncachedInputTokens, cachedInputTokens ←
    // cacheRead + cacheWrite, outputTokens ← outputTokens.
    expect(usages[0].usage).toEqual({
      inputTokens: 11,
      cachedInputTokens: 5,
      outputTokens: 7,
    });
    // Running totals: the last emission carries the whole-log cumulative.
    expect(usages.at(-1)?.usage).toEqual({
      inputTokens: 22,
      cachedInputTokens: 10,
      outputTokens: 14,
    });
    // No rate-table cost on any emission: DSH publishes none, the provider
    // computes none.
    for (const event of usages) {
      expect(event.usage).not.toHaveProperty("totalCostUsd");
    }
    // The usage log carries DSH's sessionStats verbatim and the turn's delta of
    // the same totals the emissions showed.
    const usageDir = path.join(cwd, "plugin-data", "dsh-web-provider", "usage");
    const rows = await usageRows(path.join(usageDir, "session-fake-1.jsonl"), 2);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      turnId: usages[0].type === "session.usage" ? rows[0].turnId : "",
      inputTokens: 11,
      cachedInputTokens: 5,
      outputTokens: 7,
    });
    // sessionStats is now FOLDED from the fake host's durable step events
    // (dsh-session-stats semantics ported server-side): the token/step counts
    // are exact, the wall-time figures are real-clock deltas of the fixture's
    // broadcast sequence rather than the old hand-set constants.
    const stats0 = (rows[0].sessionStats ?? {}) as Record<string, any>;
    expect(stats0).toMatchObject({ turns: 1, steps: 1, ttftSteps: 1, decodeTokens: 7 });
    expect(stats0.llmMs).toBeGreaterThan(0);
    expect(stats0.ttftMs).toBeGreaterThanOrEqual(0);
    expect(stats0.decodeMs).toBeGreaterThanOrEqual(0);
    expect(stats0.toolMs).toBe(0);
    const stats1 = (rows[1].sessionStats ?? {}) as Record<string, any>;
    expect(stats1).toMatchObject({ turns: 2, steps: 2, ttftSteps: 2, decodeTokens: 14 });
    expect(rows.some((row) => "costUsd" in row)).toBe(false);
  });

  // Negative control (2026-11-25): a real DSH 0.2.2-rc.5 session/follow sends
  // NO projection frames — the frame union is snapshot | event |
  // assistant-stream, and the fake host now mirrors that. Usage can only come
  // from the provider's own settlement-event fold; on the pre-fix code this
  // test failed with no usage at all, with the fold it lands the figures.
  it("lands usage from settlement events alone when the host sends no projection frames", async () => {
    const { open, prompt, events, wait, cwd } = await harness();
    await open();
    await prompt("turn one");
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    await prompt("turn two");
    await wait(
      (event) => event.type === "session.usage" && event.usage.inputTokens === 22,
    );
    const usages = events.filter((event) => event.type === "session.usage");
    expect(usages[0].usage).toEqual({
      inputTokens: 11,
      cachedInputTokens: 5,
      outputTokens: 7,
    });
    expect(usages.at(-1)?.usage).toEqual({
      inputTokens: 22,
      cachedInputTokens: 10,
      outputTokens: 14,
    });
    // The per-turn usage log rows carry the same non-zero deltas.
    const usageDir = path.join(cwd, "plugin-data", "dsh-web-provider", "usage");
    const rows = await usageRows(path.join(usageDir, "session-fake-1.jsonl"), 2);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ inputTokens: 11, outputTokens: 7 });
    expect(rows[1]).toMatchObject({ inputTokens: 11, outputTokens: 7 });
  });

  it("adapts a reopened session's usage from the snapshot's tokenUsage baseline", async () => {
    const { open, prompt, events, wait, request, cwd } = await harness();
    await open();
    await prompt("turn one");
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    // Reopen the same native session: the follow snapshot's projections carry
    // the host's accumulated tokenUsage, and the next turn continues from it.
    await request({
      type: "session.open",
      requestId: "reopen-usage-1",
      sessionId: "reopened",
      history: "replay",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    await wait(
      (event) => event.type === "session.opened" && event.sessionId === "reopened",
    );
    await prompt("turn two", "reopened");
    await wait(
      (event) =>
        event.type === "session.turn" && event.state === "completed" && event.sessionId === "reopened",
    );
    const usages = events.filter(
      (event) => event.type === "session.usage" && event.sessionId === "reopened",
    );
    if (usages.length === 0 || usages.at(-1)?.type !== "session.usage") {
      throw new Error("reopened session emitted no usage");
    }
    // The reopened session's first emission carries the host's whole-log
    // totals (turn one's baseline plus turn two's sample) — not a reset.
    expect(usages.at(-1)?.usage).toEqual({
      inputTokens: 22,
      cachedInputTokens: 10,
      outputTokens: 14,
    });
    // The usage log keys rows by the native DSH session id, so turn two's row
    // lands on session-fake-1.jsonl with turn two's delta only.
    const usageDir = path.join(cwd, "plugin-data", "dsh-web-provider", "usage");
    const rows = await usageRows(path.join(usageDir, "session-fake-1.jsonl"), 2);
    expect(rows[1]).toMatchObject({
      inputTokens: 11,
      cachedInputTokens: 5,
      outputTokens: 7,
      sessionStats: { turns: 2, steps: 2 },
    });
  });

  it("runs /plan as the host's own command and flips the plan toggle", async () => {
    const { open, command, events, wait } = await harness();
    await open();
    const clientMessageId = await command("plan", "");
    await wait(planToggle(true));
    const result = events.find(
      (event) =>
        event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
    if (result?.type !== "session.prompt_result") throw new Error("result missing");
    // A command is handled without a model turn.
    expect(result.result).toEqual({ type: "completed" });
    const notice = events.find(
      (event) =>
        event.type === "session.notice" &&
        event.notice.description === "Plan mode on. Use /plan off to leave.",
    );
    expect(notice).toBeDefined();
    const configs = events.filter((event) => event.type === "session.config");
    const latest = configs.at(-1);
    if (latest?.type !== "session.config") throw new Error("config missing");
    // Plan is a toggle, and the session's current mode is Plan while it is on.
    expect(latest.config.mode).toBe("plan");
  });

  it("opens a plan-mode session on the default preset with the plan switch on", async () => {
    const { open, events, wait } = await harness();
    await open("s", "plan");
    await wait(planToggle(true));
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    // Plan is not a preset: the session opens on the host's default preset and
    // the switch is already on before the first turn. The mode it reports is
    // the synthetic Plan mode, not the preset it sits on.
    expect(latest.config.mode).toBe("plan");
    expect(latest.config.controls?.map((control: any) => control.key)).toEqual([
      "plan_mode",
      "agent_team",
      "permission_preset",
    ]);
    expect(latest.config.providerOptions).toEqual({
      plan_mode: true,
      agent_team: "off",
      permission_preset: "workspace-write",
    });
  });

  it("maps a configure to the plan mode onto the plan switch, not the preset", async () => {
    const { open, request, events, wait } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "plan-mode-1",
      sessionId: "s",
      changes: { mode: "plan" },
    });
    await wait(planToggle(true));
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    // The preset lock must not trip: plan never calls selectPreset.
    // The mode does stick: Paseo's picker reads this value back.
    expect(latest.config.mode).toBe("plan");
  });

  it("applies the create-time Plan, Agent teams and Permissions picks on open", async () => {
    const { cwd, request, events, wait } = await harness();
    const picks = { plan_mode: true, agent_team: "on", permission_preset: "read-only" };
    await request({
      type: "session.open",
      requestId: "open-with-picks",
      sessionId: "s",
      history: "skip",
      config: {
        cwd,
        env: {},
        // Only the current providerOptions channel carries the picks: the
        // legacy settings map is empty, proving this path reads it.
        settings: {},
        providerOptions: picks,
        mcpServers: {},
        persist: true,
      },
    });
    await wait(
      (event) =>
        event.type === "session.config" &&
        event.config.mode === "plan" &&
        event.config.providerOptions?.plan_mode === true,
    );
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.controls?.map((control: any) => control.key)).toEqual([
      "plan_mode",
      "agent_team",
      "permission_preset",
    ]);
    expect(latest.config.providerOptions).toEqual({
      plan_mode: true,
      agent_team: "on",
      permission_preset: "read-only",
    });
    const records = await recordedRequests(cwd);
    expect(records.filter((row) => row["method"] === "agentTeams/setEnabled")).toMatchObject([
      { enabled: true },
    ]);
    expect(records.filter((row) => row["method"] === "permissionPresets/set")).toMatchObject([
      { preset: "read-only" },
    ]);
  });

  it("applies session options from the deprecated settings alias at open", async () => {
    const { cwd, request, events, wait } = await harness();
    await request({
      type: "session.open",
      requestId: "open-legacy-options",
      sessionId: "s",
      history: "skip",
      config: {
        cwd,
        env: {},
        settings: { plan_mode: true, agent_team: "on" },
        mcpServers: {},
        persist: true,
      },
    });
    await wait(planToggle(true));
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.mode).toBe("plan");
    expect(latest.config.providerOptions).toEqual({
      plan_mode: true,
      agent_team: "on",
      permission_preset: "workspace-write",
    });
    expect(latest.config.controls).toContainEqual(
      expect.objectContaining({
        type: "select",
        key: "agent_team",
        choices: expect.arrayContaining([expect.objectContaining({ value: "on" })]),
      }),
    );
  });

  it("applies a providerOptions-only configure patch (the current Paseo channel)", async () => {
    const { cwd, open, request, events, wait } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "provider-options-team",
      sessionId: "s",
      changes: { providerOptions: { agent_team: "on" } },
    });
    await wait((event) => teamSetting(event, "on"));
    await request({
      type: "session.configure",
      requestId: "provider-options-plan",
      sessionId: "s",
      changes: { providerOptions: { plan_mode: true } },
    });
    await wait(planToggle(true));
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.mode).toBe("plan");
    const records = await recordedRequests(cwd);
    expect(records.some((row) => row["method"] === "agentTeams/setEnabled")).toBe(true);
  });

  it("refuses an unknown providerOptions key like an unknown legacy setting", async () => {
    const { cwd, open, send, wait } = await harness();
    await open();
    const before = (await recordedRequests(cwd)).length;
    await send({
      type: "session.configure",
      requestId: "provider-options-unknown",
      sessionId: "s",
      changes: { providerOptions: { nope: 1 } },
    });
    const failed = await wait(
      (event) => event.type === "request.failed" && event.requestId === "provider-options-unknown",
    );
    if (failed.type !== "request.failed") throw new Error("failed missing");
    expect(failed.error.code).toBe("UNSUPPORTED_SETTING");
    expect(failed.error.message).toContain('"nope"');
    // session.open starts the job seed without awaiting it, so its read-only
    // job/list call can land after the baseline and must not be mistaken for a
    // configure write.
    const rows = (await recordedRequests(cwd)).slice(before);
    expect(rows.filter((row) => row["method"] !== "job/list")).toEqual([]);
  });

  it("validates every setting before any host write", async () => {
    const { cwd, events, open, request, send, wait } = await harness();
    await open();
    const before = (await recordedRequests(cwd)).length;
    await send({
      type: "session.configure",
      requestId: "invalid-combined",
      sessionId: "s",
      changes: {
        providerOptions: { plan_mode: true, permission_preset: "no-such-preset" },
      },
    });
    const failed = await wait(
      (event) => event.type === "request.failed" && event.requestId === "invalid-combined",
    );
    if (failed.type !== "request.failed") throw new Error("failed missing");
    expect(failed.error.code).toBe("INVALID_SETTING");
    const rows = (await recordedRequests(cwd)).slice(before);
    expect(
      rows.some(
        (row) => row["method"] === "commands/execute" || row["method"] === "permissionPresets/set",
      ),
    ).toBe(false);
    // Provoke a config echo: a half-applied plan state would show up here.
    await request({
      type: "session.configure",
      requestId: "after-invalid",
      sessionId: "s",
      changes: {},
    });
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.providerOptions).toMatchObject({ plan_mode: false });
    expect(latest.config.controls).toContainEqual(
      expect.objectContaining({ type: "toggle", key: "plan_mode" }),
    );
  });

  it("maps a null providerOptions value to the provider default (Paseo reset contract)", async () => {
    const { cwd, open, request, events, wait } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "reset-setup",
      sessionId: "s",
      changes: { settings: { plan_mode: true, agent_team: "on" } },
    });
    await wait(planToggle(true));
    await request({
      type: "session.configure",
      requestId: "reset-plan-and-team",
      sessionId: "s",
      changes: { providerOptions: { plan_mode: null, agent_team: null } },
    });
    await wait(
      (event) => event.type === "session.config" && event.config.mode === "standard",
    );
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.controls?.map((control: any) => control.key)).toEqual([
      "plan_mode",
      "agent_team",
      "permission_preset",
    ]);
    expect(latest.config.providerOptions).toEqual({
      plan_mode: false,
      agent_team: "off",
      permission_preset: "workspace-write",
    });
    await request({
      type: "session.configure",
      requestId: "reset-permission-setup",
      sessionId: "s",
      changes: { settings: { permission_preset: "read-only" } },
    });
    await wait(permissionPreset("read-only"));
    await request({
      type: "session.configure",
      requestId: "reset-permission",
      sessionId: "s",
      changes: { providerOptions: { permission_preset: null } },
    });
    // The fake catalog's defaultPreset is workspace-write. Matching the open
    // event's workspace-write would pass vacuously, so read the config the
    // completed configure emitted and the host's recorded write.
    const afterReset = events.findLast((event) => event.type === "session.config");
    if (afterReset?.type !== "session.config") throw new Error("config missing");
    expect(afterReset.config.providerOptions.permission_preset).toBe("workspace-write");
    const resetRows = (await recordedRequests(cwd)).filter(
      (row) => row["method"] === "permissionPresets/set",
    );
    expect(resetRows.at(-1)).toMatchObject({ preset: "workspace-write" });
  });

  it("toggling the Plan setting off reports the recorded preset mode again", async () => {
    const { open, request, events, wait } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "plan-setting-on",
      sessionId: "s",
      changes: { providerOptions: { plan_mode: true } },
    });
    await wait((event) => event.type === "session.config" && event.config.mode === "plan");
    await request({
      type: "session.configure",
      requestId: "plan-setting-off",
      sessionId: "s",
      changes: { providerOptions: { plan_mode: false } },
    });
    await wait(
      (event) => event.type === "session.config" && event.config.mode === "standard",
    );
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.mode).toBe("standard");
  });

  it("leaves plan mode when another preset is chosen before the first turn", async () => {
    const { open, request, events, wait } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "plan-before-preset",
      sessionId: "s",
      changes: { providerOptions: { plan_mode: true } },
    });
    await wait((event) => event.type === "session.config" && event.config.mode === "plan");
    await request({
      type: "session.configure",
      requestId: "preset-after-plan",
      sessionId: "s",
      changes: { mode: "ptc" },
    });
    await wait((event) => event.type === "session.config" && event.config.mode === "ptc");
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.providerOptions.plan_mode).toBe(false);
  });

  it("reports Plan as the current mode and exits it without the post-turn preset lock", async () => {
    const { open, prompt, request, events, wait } = await harness();
    await open();
    await prompt("hello");
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    await request({
      type: "session.configure",
      requestId: "plan-after-turn",
      sessionId: "s",
      changes: { mode: "plan" },
    });
    await wait(
      (event) => event.type === "session.config" && event.config.mode === "plan",
    );
    await request({
      type: "session.configure",
      requestId: "standard-after-plan",
      sessionId: "s",
      changes: { mode: "standard" },
    });
    await wait(
      (event) => event.type === "session.config" && event.config.mode === "standard",
    );
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.providerOptions.plan_mode).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "request.failed" && event.requestId === "standard-after-plan",
      ),
    ).toBe(false);
  });

  it("does not re-run /plan when the plan state is already current", async () => {
    const { cwd, open, request, wait } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "plan-once",
      sessionId: "s",
      changes: { providerOptions: { plan_mode: true } },
    });
    await wait(planToggle(true));
    const before = (await recordedRequests(cwd)).length;
    await request({
      type: "session.configure",
      requestId: "plan-same-again",
      sessionId: "s",
      changes: { providerOptions: { plan_mode: true } },
    });
    expect((await recordedRequests(cwd)).length).toBe(before);
  });

  it("a reopened session adopts the host snapshot instead of reapplying stored options", async () => {
    const { cwd, open, request, events, wait } = await harness();
    await open("s", "plan");
    await wait(planToggle(true));
    await request({
      type: "session.close",
      requestId: "close-before-resume",
      sessionId: "s",
    });
    const before = (await recordedRequests(cwd)).length;
    await request({
      type: "session.open",
      requestId: "reopen-options",
      sessionId: "s2",
      history: "replay",
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
      config: {
        cwd,
        env: {},
        settings: {},
        // Stored options conflict with the host snapshot; the reopened
        // session must keep the host's durable state and skip the retired
        // permission value instead of failing the open.
        providerOptions: { plan_mode: false, permission_preset: "custom" },
        mcpServers: {},
        persist: true,
      },
    });
    const latest = events.findLast(
      (event) => event.type === "session.config" && event.sessionId === "s2",
    );
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.mode).toBe("plan");
    expect(latest.config.providerOptions).toEqual({
      plan_mode: true,
      agent_team: "off",
      permission_preset: "workspace-write",
    });
    expect(latest.config.controls).toContainEqual(
      expect.objectContaining({
        type: "select",
        key: "permission_preset",
        choices: expect.arrayContaining([
          expect.objectContaining({ value: "workspace-write" }),
        ]),
      }),
    );
    const rows = (await recordedRequests(cwd)).slice(before);
    expect(rows.some((row) => row["method"] === "commands/execute")).toBe(false);
  });

  it("skips a stored gated permission preset on create instead of failing the open", async () => {
    const { cwd, request, events, wait } = await harness();
    await request({
      type: "session.open",
      requestId: "open-stale-option",
      sessionId: "s",
      history: "skip",
      config: {
        cwd,
        env: {},
        settings: {},
        providerOptions: { permission_preset: "auto", plan_mode: true },
        mcpServers: {},
        persist: true,
      },
    });
    await wait(planToggle(true));
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.mode).toBe("plan");
    // A create-time stored gated preset is advisory: it is skipped with a
    // notice and no permission prompt, so the host's current value stands.
    expect(
      events.some(
        (event) =>
          event.type === "session.notice" &&
          event.notice.title === "Stored permission preset not applied",
      ),
    ).toBe(true);
    expect(events.some((event) => event.type === "session.permission")).toBe(false);
    expect(latest.config.providerOptions).toEqual({
      plan_mode: true,
      agent_team: "off",
      permission_preset: "workspace-write",
    });
    const rows = await recordedRequests(cwd);
    expect(
      rows.some(
        (row) => row["method"] === "permissionPresets/set" && row["preset"] === "auto",
      ),
    ).toBe(false);
  });

  it("does not reapply the root's create options to a mirrored subagent child", async () => {
    const { cwd, request, prompt, wait } = await harness();
    await request({
      type: "session.open",
      requestId: "open-root-team",
      sessionId: "s",
      history: "skip",
      config: {
        cwd,
        env: {},
        settings: {},
        providerOptions: { agent_team: "on" },
        mcpServers: {},
        persist: true,
      },
    });
    await prompt("spawn-subagent");
    await wait(
      (event) => event.type === "session.ready" && event.sessionId === "session-fake-child-1",
    );
    const calls = (await recordedRequests(cwd)).filter(
      (row) => row["method"] === "agentTeams/setEnabled",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ enabled: true });
  });

  it("adopts the preset the host says the agent is composed under (0.3.0)", async () => {
    // agentPresets/composed is the registry answer about the LIVE agent, which can
    // differ from the id the UI asked for (an alias, or a default the registry
    // applies). The mode Paseo shows must follow the host, not our request.
    const { events, open, request, wait } = await harness({
      env: { FAKE_COMPOSED_PRESET: "minimal" },
    });
    await open();
    await wait((event) => event.type === "session.ready");
    await request({
      type: "session.configure",
      requestId: "mode-composed",
      sessionId: "s",
      changes: { mode: "ptc" },
    });
    await wait(
      (event) =>
        event.type === "session.config" &&
        event.config.modes.some((entry: any) => entry.id === "minimal"),
    );
    const configs = events.filter(
      (event): event is TestEvent =>
        event.type === "session.config",
    );
    const last = configs[configs.length - 1];
    // The host composed "minimal" while the UI asked for "ptc": the host wins.
    expect(last.config.mode).toBe("minimal");
  });

  it("selects an agent preset before the first turn", async () => {
    const { open, events, request, wait } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "mode-1",
      sessionId: "s",
      changes: { mode: "ptc" },
    });
    await wait((event) => event.type === "session.config" && event.config.mode === "ptc");
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.mode).toBe("ptc");
    // The preset switch is a pre-first-turn action, so it is not a model turn.
    expect(events.some((event) => event.type === "session.turn")).toBe(false);
  });

  it("refuses a preset switch after the first turn", async () => {
    const { open, prompt, request, events, wait } = await harness();
    await open();
    await prompt("hello");
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    await request({
      type: "session.configure",
      requestId: "mode-2",
      sessionId: "s",
      changes: { mode: "ptc" },
    });
    const failed = events.find(
      (event) => event.type === "request.failed" && event.requestId === "mode-2",
    );
    if (failed?.type !== "request.failed") throw new Error("expected a failed configure");
    expect(failed.error.message).toMatch(/first turn/);
    expect(failed.error.code).toBe("PRESET_LOCKED");
  });

  it("honours a preset chosen when the session is created", async () => {
    const { request, events } = await harness();
    await request({
      type: "session.open",
      requestId: "open-preset",
      sessionId: "s2",
      history: "skip",
      config: {
        cwd: "/tmp",
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        mode: "minimal",
      },
    });
    const config = events.find(
      (event) => event.type === "session.config" && event.sessionId === "s2",
    );
    if (config?.type !== "session.config") throw new Error("config missing");
    expect(config.config.mode).toBe("minimal");
  });

  it("changes the permission preset through the host's own command", async () => {
    const { open, events, request, wait } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "permission-1",
      sessionId: "s",
      changes: { settings: { permission_preset: "read-only" } },
    });
    await wait(permissionPreset("read-only"));
    const latest = events.findLast((event) => event.type === "session.config");
    if (latest?.type !== "session.config") throw new Error("config missing");
    expect(latest.config.providerOptions.permission_preset).toBe("read-only");
    expect(latest.config.controls).toContainEqual(
      expect.objectContaining({ type: "select", key: "permission_preset" }),
    );
  });

  it("switches the permission preset through the 0.3.0 Remote call", async () => {
    const { cwd, open, request, wait } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "permission-remote",
      sessionId: "s",
      changes: { settings: { permission_preset: "read-only" } },
    });
    await wait(permissionPreset("read-only"));
    const records = await recordedRequests(cwd);
    const set = records.filter((entry: any) => entry.method === "permissionPresets/set");
    expect(set).toHaveLength(1);
    expect(set[0]).toMatchObject({ preset: "read-only" });
    expect(records.some((entry: any) => entry.method === "commands/execute")).toBe(false);
  });


  it("surfaces a host question as a question card and answers it", async () => {
    const { open, prompt, wait, request } = await harness();
    await open();
    await prompt("please ask-question");
    const ask = await wait(
      (event) => event.type === "session.permission" && event.request.kind === "question",
    );
    if (ask.type !== "session.permission") throw new Error("permission missing");
    expect(ask.request.input).toEqual({
      questions: [
        {
          question: "Which option?",
          header: "Choice",
          options: [{ label: "A" }, { label: "B" }],
          multiSelect: false,
          allowOther: true,
        },
      ],
    });
    await request({
      type: "session.permission",
      sessionId: "s",
      permissionId: ask.request.id,
      response: {
        behavior: "allow",
        updatedInput: { answers: { Choice: "B" } },
      },
    });
    await wait(
      (event) =>
        event.type === "session.permission_resolved" && event.permissionId === ask.request.id,
    );
  });

  it("surfaces a plan review as a plan card and approves it", async () => {
    const { open, prompt, wait, request } = await harness();
    await open();
    await prompt("please exit-plan");
    const ask = await wait(
      (event) => event.type === "session.permission" && event.request.kind === "plan",
    );
    if (ask.type !== "session.permission") throw new Error("permission missing");
    expect(ask.request.metadata).toEqual({ planText: "# Plan\nDo the thing." });
    expect(ask.request.actions?.map((action: any) => action.id)).toEqual(["implement", "dismiss"]);
    await request({
      type: "session.permission",
      sessionId: "s",
      permissionId: ask.request.id,
      response: { behavior: "allow", selectedActionId: "implement" },
    });
    await wait(
      (event) =>
        event.type === "session.permission_resolved" && event.permissionId === ask.request.id,
    );
  });

  it("surfaces a tool approval as a tool card and answers allowed-once", async () => {
    const { open, prompt, wait, request, cwd } = await harness();
    await open();
    await prompt("please approve-tool");
    const ask = await wait(
      (event) => event.type === "session.permission" && event.request.kind === "tool",
    );
    if (ask.type !== "session.permission") throw new Error("permission missing");
    expect(ask.request.id).toBe("dsh-approval-evt-approval");
    expect(ask.request.name).toBe("tool-approval");
    expect(ask.request.title).toBe("Approve bash?");
    expect(ask.request.description).toBe("Run a command outside the workspace sandbox");
    expect(ask.request.metadata).toEqual({ toolName: "bash", callId: "call-approval-1" });
    expect(ask.request.actions).toEqual([
      { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" },
      { id: "reject", label: "Reject", behavior: "deny", variant: "danger" },
    ]);
    await request({
      type: "session.permission",
      sessionId: "s",
      permissionId: ask.request.id,
      response: { behavior: "allow", selectedActionId: "allow" },
    });
    await wait(
      (event) =>
        event.type === "session.permission_resolved" && event.permissionId === ask.request.id,
    );
    const answers = (await recordedRequests(cwd)).filter(
      (entry) => entry.method === "$events/result",
    );
    expect(answers.at(-1)).toEqual({
      method: "$events/result",
      clientId: expect.any(String),
      eventId: "evt-approval",
      outcome: { kind: "result", value: "allowed-once" },
    });
  });

  it("maps a rejected tool approval answer to rejected", async () => {
    const { open, prompt, wait, request, cwd } = await harness();
    await open();
    await prompt("please approve-tool");
    const ask = await wait(
      (event) => event.type === "session.permission" && event.request.kind === "tool",
    );
    if (ask.type !== "session.permission") throw new Error("permission missing");
    await request({
      type: "session.permission",
      sessionId: "s",
      permissionId: ask.request.id,
      response: { behavior: "deny", selectedActionId: "reject", message: "Denied by user" },
    });
    await wait(
      (event) =>
        event.type === "session.permission_resolved" && event.permissionId === ask.request.id,
    );
    const answer = (await recordedRequests(cwd)).find(
      (entry) => entry.method === "$events/result",
    );
    expect(answer?.outcome).toEqual({ kind: "result", value: "rejected" });
  });

  it("resolves a cancelled tool approval without sending an answer", async () => {
    const { open, prompt, wait, cwd } = await harness();
    await open();
    await prompt("please approve-tool-cancel");
    const ask = await wait(
      (event) =>
        event.type === "session.permission" &&
        event.request.id === "dsh-approval-evt-approval-cancel",
    );
    if (ask.type !== "session.permission") throw new Error("permission missing");
    await wait(
      (event) =>
        event.type === "session.permission_resolved" &&
        event.permissionId === "dsh-approval-evt-approval-cancel",
    );
    expect(
      (await recordedRequests(cwd)).some((entry) => entry.method === "$events/result"),
    ).toBe(false);
  });

  it("advertises host skills and runs them as message text", async () => {
    const { open, events, send, wait } = await harness();
    await open();
    const commands = events.find((event) => event.type === "session.commands");
    if (commands?.type !== "session.commands") throw new Error("commands missing");
    expect(commands.commands.map((command: any) => command.name)).toContain("deep-research");
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "skill-1",
        delivery: "auto",
        input: { type: "command", name: "deep-research", arguments: "ship it" },
      },
    });
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "user_message" &&
        event.item.text === "/deep-research ship it",
    );
  });

  it("maps /goal create onto goals/create and reflects the state on the timeline (D-08/C-01)", async () => {
    const { open, command, events, wait, cwd } = await harness();
    await open();
    const clientMessageId = await command("goal", "ship the native provider");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("ship the native provider"),
    );
    // The verb mapped: the provider called the host's goals/create, not the
    // free-text command path.
    const requests = await recordedRequests(cwd);
    const create = requests.find((entry: any) => entry.method === "goals/create");
    if (create === undefined) throw new Error("goals/create was never called");
    expect(create.agentId).toBe("session-fake-1");
    expect(create.request).toEqual({ objective: "ship the native provider" });
    // Goal state rides a structured timeline row, not a session notice.
    const item = events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("ship the native provider"),
    );
    if (item?.type !== "timeline.item" || item.item.type !== "notification") {
      throw new Error("goal timeline item missing");
    }
    expect(item.item.message).toContain("active");
    expect(item.item.message).toContain("rounds 0/256");
    expect(item.item.level).toBe("info");
    expect(
      events.some(
        (event) => event.type === "session.notice" && event.notice.id.startsWith("goal-"),
      ),
    ).toBe(false);
    const result = events.find(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
    if (result?.type !== "session.prompt_result") throw new Error("prompt result missing");
    expect(result.result.type).toBe("completed");
  });

  it("maps the show, edit, pause, resume, complete and clear verbs onto their wire methods", async () => {
    const { open, command, events, wait, cwd } = await harness();
    await open();
    // show with no goal: goals/get answers, no row lies about state.
    await command("goal", "");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message === "No goal is currently set.",
    );
    // create → edit → pause → resume → complete → clear, each asserting the
    // wire call and the timeline row the goal/change event produced.
    await command("goal", "launch the fleet");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("Goal created"),
    );
    await command("goal", "edit launch the fleet quietly");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("Goal updated") &&
        event.item.message.includes("launch the fleet quietly"),
    );
    await command("goal", "pause");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("Goal paused"),
    );
    await command("goal", "resume");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("Goal resumed"),
    );
    await command("goal", "complete");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("Goal complete"),
    );
    await command("goal", "clear");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message === "Goal cleared",
    );
    const requests = await recordedRequests(cwd);
    const methodCalls = requests.filter((entry: any) =>
      String(entry.method).startsWith("goals/"),
    );
    expect(methodCalls.map((entry: any) => entry.method)).toEqual([
      "goals/get",
      "goals/create",
      "goals/edit",
      "goals/pause",
      "goals/resume",
      "goals/complete",
      "goals/clear",
    ]);
    // Every mutating verb carried the compare-and-set ref the provider adopted.
    const edit = methodCalls.find((entry: any) => entry.method === "goals/edit");
    expect(edit?.ref).toEqual({ id: expect.any(String), revision: 1 });
    const pause = methodCalls.find((entry: any) => entry.method === "goals/pause");
    expect(pause?.ref).toEqual({ id: (edit?.ref as { id: string }).id, revision: 2 });
  });

  it("surfaces goal refusals as request.failed, never silently", async () => {
    const { open, command, events, wait, cwd } = await harness({ env: { DSH_FAKE_GOAL_CAS_CONFLICT: "1" } });
    await open();
    // Refusal 1: a verb that needs a goal when none is set.
    const first = await command("goal", "pause");
    await wait(
      (event) =>
        event.type === "session.prompt_result" &&
        event.clientMessageId === first &&
        event.result.type === "failed",
    );
    const refusal = events.find(
      (event) =>
        event.type === "session.prompt_result" &&
        event.clientMessageId === first &&
        event.result.type === "failed",
    );
    if (refusal?.type !== "session.prompt_result" || refusal.result.type !== "failed") {
      throw new Error("no-goal pause did not fail");
    }
    expect(refusal.result.error.message).toContain("No goal is currently set");
    // Refusal 2: the host refuses a second create while one is active.
    await command("goal", "first objective");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("first objective"),
    );
    const second = await command("goal", "second objective");
    await wait(
      (event) =>
        event.type === "session.prompt_result" &&
        event.clientMessageId === second &&
        event.result.type === "failed",
    );
    const alreadyExists = events.find(
      (event) =>
        event.type === "session.prompt_result" &&
        event.clientMessageId === second &&
        event.result.type === "failed",
    );
    if (alreadyExists?.type !== "session.prompt_result" || alreadyExists.result.type !== "failed") {
      throw new Error("second create did not fail");
    }
    expect(alreadyExists.result.error.message).toContain("already exists");
    // Refusal 3: a stale compare-and-set ref — with the knob set the fake host
    // advances the goal WITHOUT emitting its change event, so the provider's
    // next edit rides an outdated ref and the host refuses it. The refusal must
    // surface as a failed prompt result, never a silent no-op.
    await command("goal", "edit first rewrite");
    const stale = await command("goal", "edit second rewrite");
    await wait(
      (event) =>
        event.type === "session.prompt_result" &&
        event.clientMessageId === stale &&
        event.result.type === "failed",
    );
    const conflict = events.find(
      (event) =>
        event.type === "session.prompt_result" &&
        event.clientMessageId === stale &&
        event.result.type === "failed",
    );
    if (conflict?.type !== "session.prompt_result" || conflict.result.type !== "failed") {
      throw new Error("stale-ref edit did not fail");
    }
    expect(conflict.result.error.message).toContain("revision");
  });

  it("adopts goal state from the snapshot so a reopened session's CAS ref is fresh", async () => {
    const { open, command, events, wait, request, cwd } = await harness();
    await open();
    await command("goal", "carry across the reopen");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("carry across the reopen"),
    );
    await request({
      type: "session.open",
      requestId: "reopen-goal-1",
      sessionId: "reopened",
      history: "replay",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    await wait((event) => event.type === "session.ready" && event.sessionId === "reopened");
    // The replayed log must not re-emit the historical goal rows.
    const goalRowsBefore = events.filter(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("carry across the reopen"),
    ).length;
    expect(goalRowsBefore).toBe(1);
    // The adopted snapshot projection drives a fresh CAS ref: pause succeeds.
    await command("goal", "pause", "reopened");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.message.includes("Goal paused") &&
        event.item.message.includes("carry across the reopen"),
    );
    const requests = await recordedRequests(cwd);
    const pause = requests.find((entry: any) => entry.method === "goals/pause");
    expect(pause?.ref).toEqual({ id: expect.any(String), revision: 1 });
  });

  it("settles an interrupted turn as canceled", async () => {
    const { open, prompt, wait, request } = await harness();
    await open();
    await prompt("start something long");
    await wait((event) => event.type === "session.turn" && event.state === "started");
    await request({ type: "session.interrupt", requestId: "interrupt-1", sessionId: "s" });
    await wait((event) => event.type === "session.turn" && event.state === "canceled");
  });

  it("closes the session and stops the host", async () => {
    const { open, wait, request } = await harness();
    await open();
    await request({ type: "session.close", requestId: "close-1", sessionId: "s" });
    await wait((event) => event.type === "session.closed");
  });

  it("shares one host across provider connections after a client replacement", async () => {
    const h = await harness();
    await h.open("old");
    await h.prompt("before the provider reload", "old");
    await h.request({ type: "session.close", requestId: "idle-close", sessionId: "old" });
    await h.wait((event) => event.type === "session.closed" && event.sessionId === "old");

    const peer = await h.connectPeer();
    await peer.request({
      type: "session.open",
      requestId: "peer-reopen",
      sessionId: "reopened",
      history: "skip",
      config: { cwd: h.cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    await peer.prompt("after the provider reload", "reopened");
    expect(
      (await recordedRequests(h.cwd)).filter((entry) => entry.method === "host-argv"),
    ).toHaveLength(1);

    await h.connection.close();
    await peer.prompt("after the old connection closed", "reopened");
    expect(
      (await recordedRequests(h.cwd)).filter((entry) => entry.method === "host-argv"),
    ).toHaveLength(1);
  });

  it("moves its interaction stream to the replacement host while a peer keeps the old host", async () => {
    const h = await harness();
    await h.open("warm");
    await h.request({ type: "session.close", requestId: "close-warm", sessionId: "warm" });
    await h.wait((event) => event.type === "session.closed" && event.sessionId === "warm");
    const peer = await h.connectPeer();
    await peer.open("peer-warm");

    await h.request({
      type: "session.open",
      requestId: "relay-open",
      sessionId: "relay-1",
      history: "skip",
      config: {
        cwd: h.cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        providerOptions: { profile: "relay", isolate: false },
      },
    });
    await h.prompt("please ask-question", "relay-1");
    const ask = await h.wait(
      (event) => event.type === "session.permission" && event.request.kind === "question",
      5_000,
    );
    expect(ask.request.kind).toBe("question");
  });

  it("waits for the previous host to exit before starting its replacement", async () => {
    const h = await harness({ env: { DSH_FAKE_SIGTERM_DELAY_MS: "200" } });
    await h.open("old");
    const closing = h.connection.close();
    const peer = await h.connectPeer();
    await peer.open("new");
    await closing;
    const events = (await recordedRequests(h.cwd))
      .filter((entry) => entry.method === "host-argv" || entry.method === "host-exit")
      .map((entry) => entry.method);
    expect(events).toEqual(["host-argv", "host-exit", "host-argv"]);
  });

  it("restarts the host when same-profile provider options change after the last session closes", async () => {
    const h = await harness();
    await h.open("warm");
    await h.request({ type: "session.close", requestId: "close-warm-opt", sessionId: "warm" });
    await h.wait((event) => event.type === "session.closed" && event.sessionId === "warm");
    await h.request({
      type: "session.open",
      requestId: "isolated-open",
      sessionId: "isolated",
      history: "skip",
      config: {
        cwd: h.cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        providerOptions: { isolate: false },
      },
    });
    const rows = (await recordedRequests(h.cwd)).filter((entry) => entry.method === "host-argv");
    expect(rows).toHaveLength(2);
  });

  it("does not let an option-bearing open join the optionless eager warm boot", async () => {
    const h = await harness({ env: { DSH_FAKE_START_DELAY_MS: "150" } });
    await h.request({
      type: "session.open",
      requestId: "relay-immediate",
      sessionId: "relay-1",
      history: "skip",
      config: {
        cwd: h.cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        providerOptions: { profile: "relay", isolate: false },
      },
    });
    const rows = (await recordedRequests(h.cwd)).filter((entry) => entry.method === "host-argv");
    const lastArgv = rows.at(-1)?.argv as string[];
    expect(lastArgv).toContain("--profile");
    expect(lastArgv).toContain("relay");
  });

  it("serves the catalog from the running option-bearing host", async () => {
    const h = await harness();
    await h.request({
      type: "session.open",
      requestId: "option-host-open",
      sessionId: "opt-host",
      history: "skip",
      config: {
        cwd: h.cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        providerOptions: { isolate: false },
      },
    });
    await h.wait(
      (event) => event.type === "session.ready" && event.sessionId === "opt-host",
    );
    // After a plugin reload Paseo can reopen a session before warming the
    // catalog. The catalog request has no provider options: it must use the
    // running host, not compare an optionless launch and fail PROFILE_LOCKED.
    await h.request({ type: "catalog", requestId: "catalog-after-option-host" });
    const catalog = h.events.find(
      (event) => event.type === "catalog" && event.requestId === "catalog-after-option-host",
    );
    if (catalog?.type !== "catalog") throw new Error("catalog missing");
    expect(catalog.catalog.models.length).toBeGreaterThan(0);
    expect(catalog.catalog.modes.map((mode: any) => mode.id)).toContain("plan");
    expect(
      h.events.some(
        (event) =>
          event.type === "request.failed" && event.requestId === "catalog-after-option-host",
      ),
    ).toBe(false);
  });

  it("keeps the model catalog when a provider-option session replaces the warming host", async () => {
    const h = await harness({ env: { DSH_FAKE_DELAY_ENDPOINTS: "models/catalog:600" } });
    await h.send({
      type: "session.open",
      requestId: "race-open",
      sessionId: "race-session",
      history: "skip",
      config: {
        cwd: h.cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        providerOptions: { isolate: false },
      },
    });
    await h.send({ type: "catalog", requestId: "race-catalog" });
    const catalog = await h.wait(
      (event) => event.type === "catalog" && event.requestId === "race-catalog",
      20_000,
    );
    if (catalog?.type !== "catalog") throw new Error("catalog missing after host replacement");
    expect(catalog.catalog.models.length).toBeGreaterThan(0);
    expect(catalog.catalog.modes.map((mode: any) => mode.id)).toContain("plan");
    expect(
      h.events.some(
        (event) => event.type === "request.failed" && event.requestId === "race-catalog",
      ),
    ).toBe(false);
  }, 25_000);

  it("archives through the running option-bearing host without PROFILE_LOCKED", async () => {
    const h = await harness();
    await h.request({
      type: "session.open",
      requestId: "option-archive-open",
      sessionId: "option-archive",
      history: "skip",
      config: {
        cwd: h.cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        providerOptions: { isolate: false },
      },
    });
    await h.request({
      type: "session.archive",
      requestId: "option-archive",
      // An idle pre-existing session: the point of this test is that the
      // option-bearing live host is reused, not that an active session can be
      // archived.
      persistence: { version: 1, data: { sessionId: "session-beta" } },
    });
    expect(
      h.events.some(
        (event) => event.type === "request.failed" && event.requestId === "option-archive",
      ),
    ).toBe(false);
    expect(
      h.events.some(
        (event) => event.type === "request.completed" && event.requestId === "option-archive",
      ),
    ).toBe(true);
  });

  it("degrades loudly when the host refuses the interaction channel (S-02)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { open, wait } = await harness({ env: { DSH_FAKE_INTERACTIONS_FORBIDDEN: "1" } });
      await open("blocked");
      const notice = await wait(
        (event) =>
          event.type === "session.notice" && event.notice.id === "interactions-forbidden",
      );
      if (notice.type !== "session.notice") throw new Error("notice missing");
      expect(notice.notice.severity).toBe("warning");
      expect(notice.notice.description).toContain("gateway/interactions-forbidden");
      // The console names the cause too — the operator-side channel.
      expect(
        errorSpy.mock.calls.some((call) =>
          call.some((part) => String(part).includes("gateway/interactions-forbidden")),
        ),
      ).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("collects optional-endpoint outcomes and skips advertising what failed (S-04)", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { open, events, wait } = await harness({
        env: {
          DSH_FAKE_FAIL_ENDPOINTS:
            "commands/list,skills/list,agentPresets/list,permissionPresets/catalog,session/modelCatalog",
        },
      });
      // The session still opens: degraded endpoints never fail the open.
      await open("inventory");
      await wait(
        (event) => event.type === "session.ready" && event.sessionId === "inventory",
      );
      // Nothing that failed is advertised: no commands event, no presets.
      expect(events.some((event) => event.type === "session.commands")).toBe(false);
      const config = events.find(
        (event) => event.type === "session.config" && event.sessionId === "inventory",
      );
      if (config?.type !== "session.config") throw new Error("config missing");
      // Plan is the provider's own mode and survives; the host's presets do not.
      expect(config.config.modes.map((mode: any) => mode.id)).toEqual(["plan"]);
      expect(config.config.controls).toEqual([
        expect.objectContaining({ type: "toggle", key: "plan_mode" }),
        expect.objectContaining({ type: "select", key: "agent_team" }),
      ]);
      expect(config.config.providerOptions).toEqual({
        plan_mode: false,
        agent_team: "off",
        permission_preset: "workspace-write",
      });
      // One collected line names every endpoint's outcome, including the
      // unprobed upload path.
      const summary = logSpy.mock.calls
        .map((call) => call.join(" "))
        .find((line) => line.includes("session inventory optional endpoints"));
      expect(summary).toBeDefined();
      expect(summary).toContain("commands/list=method-unavailable");
      expect(summary).toContain("skills/list=method-unavailable");
      expect(summary).toContain("agentPresets/list=method-unavailable");
      expect(summary).toContain("permissionPresets/catalog=method-unavailable");
      expect(summary).toContain("fileUploads/upload=unprobed");
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("dsh-web provider: Phase 1 event mapping (D-02/D-10/D-13)", () => {
  it("maps todo/write onto the native todo checklist (D-02)", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("write-todos");
    const todo = await wait((event) => event.type === "timeline.item" && event.item.type === "todo");
    if (todo.type !== "timeline.item" || todo.item.type !== "todo") {
      throw new Error("todo item missing");
    }
    // TodoItem {content,status} -> Paseo {text,completed,status}, whole list, order kept.
    expect(todo.item.items).toEqual([
      { text: "Ship the provider", completed: true, status: "completed" },
      { text: "Map todo events", completed: false, status: "in_progress" },
      { text: "Prove the mapping", completed: false, status: "pending" },
    ]);
  });

  it("surfaces dsh-advisor deliveries as notification timeline items", async () => {
    const { open, prompt, wait, events } = await harness();
    await open();
    await prompt("advisor-note");
    const note = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "notification" &&
        event.item.id.startsWith("advisor-"),
    );
    if (note.type !== "timeline.item" || note.item.type !== "notification") {
      throw new Error("advisor notification missing");
    }
    expect(note.item.level).toBe("warning");
    expect(note.item.message).toContain(
      "Advisor notes are advice, not instructions: verify before acting.",
    );
    expect(note.item.message).toContain(
      "Concern · Verification: Verify the claim in the fixture.",
    );
    expect(note.item.message).toContain("Evidence: fake delta quote");
    // The human prompt still projects as a user row; only advisor/* messages
    // take the notice path among non-user sources.
    expect(
      events.some(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "user_message" &&
          event.item.text === "advisor-note",
      ),
    ).toBe(true);
  });

  it("surfaces the DSH title on a reopened session (D-10)", async () => {
    const { open, prompt, request, events, wait, cwd } = await harness();
    await open();
    await prompt("set-title");
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    await request({ type: "session.close", requestId: "close-titled", sessionId: "s" });
    // Reopen the same native session: the snapshot projection carries the title
    // the session/title event set, and session.opened must surface it.
    await request({
      type: "session.open",
      requestId: "reopen-titled",
      sessionId: "titled",
      history: "replay",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    const opened = await wait(
      (event) => event.type === "session.opened" && event.sessionId === "titled",
    );
    if (opened.type !== "session.opened") throw new Error("opened missing");
    expect(opened.title).toBe("Fake titled session");
  });

  it("maps the compaction lifecycle onto the native compaction item (D-13)", async () => {
    const { open, prompt, events, wait } = await harness();
    await open();
    await prompt("compact-now");
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    const items = events
      .filter((event) => event.type === "timeline.item" && event.item.type === "compaction")
      .map((event) => event.item);
    // start -> loading, then summary -> completed with the shadowed price; same
    // item id so Paseo updates the row instead of stacking a second one.
    expect(items.map((item) => item.status)).toEqual(["loading", "completed"]);
    expect(items[0]?.id).toBe("compaction-cmp-1");
    expect(items[1]?.id).toBe("compaction-cmp-1");
    expect(items[1]?.preTokens).toBe(1234);
    // No sourceCommandId on the lifecycle payload: automatic compaction.
    expect(items[0]?.trigger).toBe("auto");
  });

  it("surfaces a failed compaction as a warning notice, not a completed item (D-13)", async () => {
    const { open, prompt, events, wait } = await harness();
    await open();
    await prompt("compact-fail");
    const notice = await wait(
      (event) => event.type === "session.notice" && event.notice.title === "Compaction failed",
    );
    if (notice.type !== "session.notice") throw new Error("notice missing");
    expect(notice.notice.severity).toBe("warning");
    expect(notice.notice.description).toBe("summary model unavailable");
    // The failed compaction's loading item must not be settled as completed.
    expect(
      events.some(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "compaction" &&
          event.item.id === "compaction-cmp-2" &&
          event.item.status === "completed",
      ),
    ).toBe(false);
  });
});

describe("dsh-web provider: Phase 2 subagents (PC-05/D-05) and team mode (D-23a)", () => {
  it("selects a subsession model through subagents/selectModelByUser (0.3.0)", async () => {
    // A subagent child cannot be addressed by a plain session id: the host refuses
    // that with session/agent-busy. The child model change must go to the child-scoped
    // endpoint instead, or the picker silently does nothing on a subsession.
    const { cwd, open, prompt, request, wait } = await harness();
    await open();
    await prompt("spawn-subagent");
    await wait(
      (event) => event.type === "session.opened" && event.sessionId === "session-fake-child-1",
    );
    await request({
      type: "session.configure",
      requestId: "child-model",
      sessionId: "session-fake-child-1",
      changes: { model: "fake-provider/fake-model-fast" },
    });
    await wait((event) => event.type === "request.completed" && event.requestId === "child-model");
    const records = await recordedRequests(cwd);
    const viaSubagent = records.filter((entry: any) => entry.method === "subagents/selectModelByUser");
    expect(viaSubagent).toHaveLength(1);
    expect(viaSubagent[0]).toMatchObject({
      request: { childSessionId: "session-fake-child-1", model: "fake-model-fast" },
    });
    // And the child was never addressed as a plain Session.
    const plain = records.filter(
      (entry: any) =>
        entry.method === "session/selectModel" &&
        (entry.request as { sessionId?: string } | undefined)?.sessionId === "session-fake-child-1",
    );
    expect(plain).toHaveLength(0);
  });

  it("adopts a subagent/catalog child as a subsession with parent linkage", async () => {
    const { open, prompt, events, wait, cwd } = await harness();
    await open();
    await prompt("spawn-subagent");
    // The parent timeline carries the native sub_agent tool-call card.
    const card = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.detail.type === "sub_agent",
    );
    if (card.type !== "timeline.item" || card.item.type !== "tool_call") {
      throw new Error("subagent card missing");
    }
    expect(card.item.callId).toBe("subagent-session-fake-child-1");
    if (card.item.detail.type !== "sub_agent") throw new Error("detail narrowed");
    expect(card.item.detail.childSessionId).toBe("session-fake-child-1");
    expect(card.item.detail.description).toBe("Researcher");
    expect(card.item.status).toBe("running");
    // The child subsession opens under the parent, linked to the card.
    const childOpened = await wait(
      (event) =>
        event.type === "session.opened" && event.sessionId === "session-fake-child-1",
    );
    if (childOpened.type !== "session.opened") throw new Error("child opened missing");
    expect(childOpened.parentSessionId).toBe("s");
    expect(childOpened.toolCallId).toBe("subagent-session-fake-child-1");
    expect(childOpened.restoration).toBe("parent");
    // Regression control for the untitled/Loading bug: DSH's durable task
    // label names the row and its child name is the supporting subtitle.
    expect(childOpened.description).toBe("Researcher");
    expect(childOpened.title).toBe("researcher");
    const childOpenIndex = events.findIndex(
      (event) => event.type === "session.opened" && event.sessionId === "session-fake-child-1",
    );
    const childReadyIndex = events.findIndex(
      (event) => event.type === "session.ready" && event.sessionId === "session-fake-child-1",
    );
    expect(childOpenIndex).toBeGreaterThanOrEqual(0);
    expect(childReadyIndex).toBeGreaterThan(childOpenIndex);
    // The child's own timeline flows into its subsession.
    const childItem = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.sessionId === "session-fake-child-1" &&
        event.item.type === "assistant_message",
    );
    if (childItem.type !== "timeline.item" || childItem.item.type !== "assistant_message") {
      throw new Error("child item missing");
    }
    expect(childItem.item.text).toBe("child report");
    // Status regression control: the child is opened after its turn already
    // started, so no live turn/start exists to pair with its turn/end. Its
    // terminal status must still reach Paseo instead of staying "running".
    const childTurnDone = await wait(
      (event) =>
        event.type === "session.turn" &&
        event.sessionId === "session-fake-child-1" &&
        event.state === "completed",
    );
    expect(childTurnDone.turnId).toContain("1");
    // The child's subagentTiming projection settles the parent card.
    const settled = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.id === "subagent-session-fake-child-1" &&
        event.item.status === "completed",
    );
    if (settled.type !== "timeline.item" || settled.item.type !== "tool_call") {
      throw new Error("settled card missing");
    }
    if (settled.item.detail.type !== "sub_agent") throw new Error("detail narrowed");
    expect(settled.item.detail.log).toContain("1.5s active-turn time");
    // The child subsession is a real Paseo session: ready, and closable with the parent.
    expect(events.some((event) => event.type === "session.ready" && event.sessionId === "session-fake-child-1")).toBe(true);
    // The live projection channel (2026-11-25 audit fix): both sessions opened
    // a session/observeProjections stream — the route the real host publishes
    // whole-value projection updates on (session/follow carries none).
    const observeOpens = (await recordedRequests(cwd)).filter(
      (entry: any) => entry.method === "session/observeProjections",
    );
    expect(observeOpens.length).toBeGreaterThanOrEqual(2);
    // Issue #64: the child's follow must carry the durable subagent address —
    // the host refuses a plain session-kind address for a child whose header
    // records origin:"subagent" (session/agent-busy), so the fake host now
    // enforces the same rule and this assertion binds the composed address.
    const subFollows = (await recordedRequests(cwd)).filter(
      (entry: any) =>
        entry.method === "session/follow" && entry.address?.kind === "subagent",
    );
    expect(subFollows.length).toBeGreaterThanOrEqual(1);
    expect(subFollows.at(-1)?.address).toEqual({
      kind: "subagent",
      parentSessionId: "session-fake-1",
      childSessionId: "session-fake-child-1",
      mode: "continuable",
    });
    const childRenames = (await recordedRequests(cwd)).filter(
      (entry: any) =>
        entry.method === "session/rename" &&
        (entry.request as { sessionId?: string } | undefined)?.sessionId === "session-fake-child-1",
    );
    expect(childRenames).toHaveLength(0);
  });

  it("re-adopts catalog children from the snapshot projections on reopen",  async () => {
    const { request, open, prompt, wait, cwd, events } = await harness();
    await open();
    await prompt("spawn-subagent");
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.id === "subagent-session-fake-child-1" &&
        event.item.status === "completed",
    );
    await request({ type: "session.close", requestId: "close-1", sessionId: "s" });
    // Reopen: the parent snapshot's subagentCatalog projection restores the
    // child subsession without a new catalog event.
    await request({
      type: "session.open",
      requestId: "reopen-1",
      sessionId: "s2",
      history: "replay",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    const childOpened = await wait(
      (event) =>
        event.type === "session.opened" &&
        event.sessionId === "session-fake-child-1" &&
        event.parentSessionId === "s2",
    );
    if (childOpened.type !== "session.opened") throw new Error("child reopened missing");
    expect(childOpened.toolCallId).toBe("subagent-session-fake-child-1");
    expect(childOpened.description).toBe("Researcher");
    expect(childOpened.title).toBe("researcher");
    // The reopened snapshot already carries the settled timing; the child must
    // announce completion so Paseo does not keep a finished child "running".
    const reopenedIndex = events.findIndex(
      (event) =>
        event.type === "session.opened" &&
        event.sessionId === "session-fake-child-1" &&
        event.parentSessionId === "s2",
    );
    const reopenedDone = events
      .slice(reopenedIndex + 1)
      .find(
        (event) =>
          event.type === "session.turn" &&
          event.sessionId === "session-fake-child-1" &&
          event.state === "completed",
      );
    expect(reopenedDone).toBeDefined();
    // The card re-emits under its stable id (Paseo upserts by id), linked to
    // the reopened parent.
    const card = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.id === "subagent-session-fake-child-1",
    );
    if (card.type !== "timeline.item" || card.item.type !== "tool_call") {
      throw new Error("reopened card missing");
    }
    expect(card.item.detail).toMatchObject({ type: "sub_agent", childSessionId: "session-fake-child-1" });
  });

  it("keeps the catalog task label over a conflicting auto-generated child title", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("spawn-subagent-titled");
    const childOpened = await wait(
      (event) =>
        event.type === "session.opened" && event.sessionId === "session-fake-child-titled",
    );
    if (childOpened.type !== "session.opened") throw new Error("titled child opened missing");
    expect(childOpened.description).toBe("Researcher");
    expect(childOpened.title).toBe("researcher");
  });

  it("uses the child descriptor label when the catalog label is missing", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("spawn-subagent-missing-label");
    const childOpened = await wait(
      (event) =>
        event.type === "session.opened" &&
        event.sessionId === "session-fake-child-missing-label",
    );
    if (childOpened.type !== "session.opened") throw new Error("missing-label child opened missing");
    expect(childOpened.description).toBe("Fieldwork");
    expect(childOpened.title).toBe("researcher");
  });

  it("falls back to the child name and then the opaque child identifier", async () => {
    for (const [promptText, childId, expectedDescription] of [
      ["spawn-subagent-name-only", "session-fake-child-name-only", "solo"],
      [
        "spawn-subagent-unlabeled",
        "11111111-1111-4111-8111-111111111111",
        "11111111-1111-4111-8111-111111111111",
      ],
    ] as const) {
      const { open, prompt, wait } = await harness();
      await open();
      await prompt(promptText);
      const childOpened = await wait(
        (event) => event.type === "session.opened" && event.sessionId === childId,
      );
      if (childOpened.type !== "session.opened") throw new Error("fallback child opened missing");
      expect(childOpened.description).toBe(expectedDescription);
      expect(childOpened.title).toBeUndefined();
    }
  });

  it("settles a child opened mid-turn once its turn completes", async () => {
    const { open, prompt, wait, events } = await harness();
    await open();
    await prompt("spawn-subagent-active");
    const childOpened = await wait(
      (event) =>
        event.type === "session.opened" && event.sessionId === "session-fake-child-active",
    );
    if (childOpened.type !== "session.opened") throw new Error("active child opened missing");
    expect(childOpened.description).toBe("Still running");
    expect(childOpened.title).toBe("worker");
    const terminalBeforeFinish = (events_: TestEvent[]) =>
      events_.filter(
        (event) =>
          event.type === "session.turn" &&
          event.sessionId === "session-fake-child-active" &&
          event.state !== "started",
      );
    expect(terminalBeforeFinish(events)).toHaveLength(0);
    expect(
      events.some(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.id === "subagent-session-fake-child-active" &&
          event.item.status === "completed",
      ),
    ).toBe(false);
    await prompt("finish-subagent-active");
    const childMessage = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.sessionId === "session-fake-child-active" &&
        event.item.type === "assistant_message",
    );
    const cardDone = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.id === "subagent-session-fake-child-active" &&
        event.item.status === "completed",
    );
    // Active timing must not settle the parent card from the snapshot before
    // the child has actually finished its turn.
    expect(events.indexOf(cardDone)).toBeGreaterThan(events.indexOf(childMessage));
    await wait(
      (event) =>
        event.type === "session.turn" &&
        event.sessionId === "session-fake-child-active" &&
        event.state === "completed",
    );
    expect(terminalBeforeFinish(events)).toHaveLength(1);
  });

  it("surfaces a failed child turn instead of leaving it running", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("spawn-subagent-failed");
    await wait(
      (event) =>
        event.type === "session.opened" && event.sessionId === "session-fake-child-failed",
    );
    const failed = await wait(
      (event) =>
        event.type === "session.turn" &&
        event.sessionId === "session-fake-child-failed" &&
        event.state === "failed",
    );
    expect(failed.turnId).toContain("1");
  });

  it("maps an aborted child turn to canceled", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("spawn-subagent-aborted");
    await wait(
      (event) =>
        event.type === "session.opened" && event.sessionId === "session-fake-child-aborted",
    );
    await wait(
      (event) =>
        event.type === "session.turn" &&
        event.sessionId === "session-fake-child-aborted" &&
        event.state === "canceled",
    );
  });

  it("adopts a nested grandchild with its own display identity", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("spawn-subagent-nested");
    await wait(
      (event) =>
        event.type === "session.opened" && event.sessionId === "session-fake-child-1",
    );
    const grandchildOpened = await wait(
      (event) =>
        event.type === "session.opened" &&
        event.sessionId === "session-fake-grandchild-1",
    );
    if (grandchildOpened.type !== "session.opened") throw new Error("grandchild opened missing");
    expect(grandchildOpened.parentSessionId).toBe("session-fake-child-1");
    expect(grandchildOpened.description).toBe("Grandchild field task");
    expect(grandchildOpened.title).toBe("grandchild-role");
    await wait(
      (event) =>
        event.type === "session.turn" &&
        event.sessionId === "session-fake-grandchild-1" &&
        event.state === "completed",
    );
  });

  it("maps team/mode onto an Agent teams dropdown and wires picks to agentTeams/setEnabled (D-23a)", async () => {
    const { open, prompt, request, wait } = await harness();
    await open();
    // The snapshot's agentTeam projection publishes the dropdown from open.
    const initial = await wait((event) => teamSetting(event, "off"));
    if (initial.type !== "session.config") throw new Error("config missing");
    // The durable selection event flips the displayed selection live.
    await prompt("team-toggle");
    await wait((event) => teamSetting(event, "on"));
    // Browsing the dropdown emits no configure; picking Off then On reaches
    // the real host method and re-confirms the selection in the config.
    const home = process.env.PASEO_HOME ?? "";
    const before = await readRequests(home);
    await request({
      type: "session.configure",
      requestId: "team-off",
      sessionId: "s",
      changes: { settings: { agent_team: "off" } },
    });
    await wait((event) => teamSetting(event, "off"));
    await request({
      type: "session.configure",
      requestId: "team-on",
      sessionId: "s",
      changes: { settings: { agent_team: "on" } },
    });
    await wait((event) => teamSetting(event, "on"));
    const calls = (await readRequests(home, before)).filter(
      (row) => row["method"] === "agentTeams/setEnabled",
    );
    expect(calls).toMatchObject([
      { agentId: "session-fake-1", enabled: false },
      { agentId: "session-fake-1", enabled: true },
    ]);
  });

  it("still accepts the legacy boolean agent_team setting", async () => {
    const { open, request, wait, cwd } = await harness();
    await open();
    await request({
      type: "session.configure",
      requestId: "team-legacy",
      sessionId: "s",
      changes: { settings: { agent_team: true } },
    });
    await wait((event) => teamSetting(event, "on"));
    const records = await recordedRequests(cwd);
    expect(
      records.find((row) => row["method"] === "agentTeams/setEnabled"),
    ).toMatchObject({ enabled: true });
  });

  it("refuses an invalid agent_team choice before calling the host", async () => {
    const { open, request, wait, cwd } = await harness();
    await open();
    const before = (await recordedRequests(cwd)).length;
    await request({
      type: "session.configure",
      requestId: "team-bad",
      sessionId: "s",
      changes: { settings: { agent_team: "maybe" } },
    });
    const failed = await wait(
      (event) => event.type === "request.failed" && event.requestId === "team-bad",
    );
    if (failed.type !== "request.failed") throw new Error("failed missing");
    expect(failed.error.code).toBe("INVALID_SETTING");
    expect(failed.error.message).toContain("agent_team");
    const rows = (await recordedRequests(cwd)).slice(before);
    expect(rows.some((row) => row["method"] === "agentTeams/setEnabled")).toBe(false);
  });

  it("refuses an unknown setting alongside the known ones", async () => {
    const { open, request, send, wait } = await harness();
    await open();
    await send({
      type: "session.configure",
      requestId: "bad-setting",
      sessionId: "s",
      changes: { settings: { agent_team: true, nope: 1 } },
    });
    const failed = await wait(
      (event) => event.type === "request.failed" && event.requestId === "bad-setting",
    );
    if (failed.type !== "request.failed") throw new Error("failed missing");
    expect(failed.error.message).toContain('"nope"');
  });
});

/** A config event whose Agent teams dropdown reads `value` (D-23a). */
function teamSetting(event: TestEvent, value: "on" | "off"): boolean {
  return (
    event.type === "session.config" &&
    event.config.providerOptions?.agent_team === value &&
    event.config.controls?.some(
      (control: any) =>
        control.type === "select" &&
        control.key === "agent_team" &&
        control.choices?.some((option: any) => option.value === value),
    )
  );
}

/** Read the fake host's recorded request log; `after` skips rows already counted. */
async function readRequests(
  home: string,
  after?: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const file = path.join(home, "fake-requests.jsonl");
  const deadline = Date.now() + 10_000;
  const baseline = after?.length ?? 0;
  for (;;) {
    try {
      const text = await readFile(file, "utf8");
      const rows = text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      if (rows.length > baseline) return rows.slice(baseline);
    } catch {
      // Missing or mid-append: keep waiting.
    }
    if (Date.now() > deadline) {
      throw new Error(`fake request log did not grow past ${String(baseline)} rows: ${file}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("dsh-web provider: surface-aware isolation (S-03)", () => {
  const OUTWARD_PATCH = [
    "- id: bridle-plugin",
    "  name: '@local/bridle-plugin'",
    "- id: remote-config",
    "- id: plugin-market",
    "  name: '@deepseek-ai/dsh-plugin-market'",
    "",
  ].join("\n");
  const RELAY_EXTRA = "- insert:\n    - id: dsh-multihost\n      name: '@local/dsh-multihost'\n";

  async function writeProfile(cwd: string, extra = "", profile = "web"): Promise<void> {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(path.join(cwd, "profiles", profile), { recursive: true });
    await writeFile(
      path.join(cwd, "profiles", profile, "cordis.patch.yml"),
      OUTWARD_PATCH + extra,
      "utf8",
    );
  }

  /** The fake host records its launch argv at boot; wait for the newest boot
   *  whose argv names `profile` (the warm boot races a profile reboot). */
  async function hostArgv(cwd: string, profile = "web"): Promise<string[]> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const rows = (await recordedRequests(cwd)).filter(
          (entry: any) => entry.method === "host-argv",
        );
        const last = rows.findLast((row) => (row.argv as string[]).includes(profile));
        if (last !== undefined) return last.argv as string[];
      } catch {
        // Not written yet: keep polling.
      }
      if (Date.now() > deadline) throw new Error(`host argv for ${profile} was not recorded`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it("auto isolates a plain profile that mounts only outward rows", async () => {
    const { cwd, open } = await harness({ beforeConnect: (dir) => writeProfile(dir) });
    await open();
    expect(await hostArgv(cwd)).toContain("--patch");
  });

  it("auto leaves a connectivity-dependent profile intact (relay row mounted)", async () => {
    const { cwd, open } = await harness({ beforeConnect: (dir) => writeProfile(dir, RELAY_EXTRA) });
    await open();
    expect(await hostArgv(cwd)).not.toContain("--patch");
  });

  it("explicit isolate:false and isolate:true override auto", async () => {
    // The eager warm boots the default profile with default options, and the
    // boot that carries the session's options only happens once no session
    // holds the old profile: open, close, then open with the override.
    const openWith = async (isolate: boolean) => {
      const h = await harness({ beforeConnect: (dir) => writeProfile(dir, RELAY_EXTRA, "relay") });
      await h.open("warm");
      await h.request({ type: "session.close", requestId: `close-${String(isolate)}`, sessionId: "warm" });
      await h.request({
        type: "session.open",
        requestId: `iso-${String(isolate)}`,
        sessionId: `iso-${String(isolate)}`,
        history: "skip",
        config: {
          cwd: h.cwd,
          env: {},
          settings: {},
          mcpServers: {},
          persist: true,
          providerOptions: { profile: "relay", isolate },
        },
      });
      return h;
    };
    const off = await openWith(false);
    const offArgv = await hostArgv(off.cwd, "relay");
    expect(offArgv).toContain("--profile");
    expect(offArgv).not.toContain("--patch");
    const on = await openWith(true);
    expect(await hostArgv(on.cwd, "relay")).toContain("--patch");
  }, 20_000);

  it("keeps the isolation overlay when a custom patch is supplied", async () => {
    const { readFile, writeFile } = await import("node:fs/promises");
    let customPatch = "";
    const h = await harness({
      beforeConnect: async (dir) => {
        await writeProfile(dir, "", "web");
        await writeProfile(dir, "", "relay");
        customPatch = path.join(dir, "custom.yml");
        await writeFile(customPatch, "- id: custom-row\n", "utf8");
      },
    });
    await h.open("warm");
    await h.request({
      type: "session.close",
      requestId: "close-custom-patch",
      sessionId: "warm",
    });
    await h.request({
      type: "session.open",
      requestId: "iso-custom-patch",
      sessionId: "iso-custom-patch",
      history: "skip",
      config: {
        cwd: h.cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        providerOptions: { profile: "relay", patch: customPatch },
      },
    });
    const argv = await hostArgv(h.cwd, "relay");
    const patches = argv.flatMap((arg, index) =>
      arg === "--patch" ? [argv[index + 1] ?? ""] : [],
    );
    expect(patches).toContain(customPatch);
    expect(patches).toHaveLength(2);
    const isolation = patches.find((entry: any) => entry !== customPatch);
    expect(isolation).toBeDefined();
    const content = await readFile(isolation as string, "utf8");
    expect(content).toContain("- id: bridle-plugin");
    expect(content).toContain("disabled: true");
  }, 20_000);
});

describe("dsh-web provider: request isolation (finding 8)", () => {
  it("runs interrupt immediately while a slow host read is in flight", async () => {
    const h = await harness({ env: { DSH_FAKE_DELAY_ENDPOINTS: "session/list:1500" } });
    await h.open();
    await h.send({ type: "sessions", requestId: "slow-list" });
    const started = Date.now();
    await h.send({ type: "session.interrupt", requestId: "quick-interrupt", sessionId: "s" });
    await h.wait(
      (event) => event.type === "request.completed" && event.requestId === "quick-interrupt",
      1_000,
    );
    expect(Date.now() - started).toBeLessThan(800);
    // The slow call is still pending at that point — the interrupt overtook it.
    expect(
      h.events.some((event) => event.type === "sessions" && event.requestId === "slow-list"),
    ).toBe(false);
    await h.wait(
      (event) => event.type === "sessions" && event.requestId === "slow-list",
      5_000,
    );
  }, 20_000);

  it("close aborts in-flight host calls instead of waiting for the timeout", async () => {
    const h = await harness({ env: { DSH_FAKE_DELAY_ENDPOINTS: "session/list:5000" } });
    await h.open();
    await h.send({ type: "sessions", requestId: "slow-list-close" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = Date.now();
    await h.connection.close();
    expect(Date.now() - started).toBeLessThan(1_500);
  }, 20_000);
});

describe("dsh-web provider: flowly delivery and usage log", () => {

  it("prepends the flowly skill and context path to the first prompt and drops session env (S-01)", async () => {
    const { cwd, open, prompt, request } = await harness();
    const { writeFile } = await import("node:fs/promises");
    const skillPath = path.join(cwd, "SKILL.md");
    await writeFile(skillPath, "# Flowly\nRead flowly_get_task every turn.");
    const contextPath = path.join(cwd, "context.json");
    const cliPath = path.join(cwd, "flowly.mjs");
    await request({
      type: "session.open",
      requestId: "open-flowly-1",
      sessionId: "flowly",
      history: "skip",
      config: {
        cwd,
        env: {
          FLOWLY_SKILL: skillPath,
          FLOWLY_CONTEXT_FILE: contextPath,
          FLOWLY_CLI: cliPath,
        },
        settings: {},
        mcpServers: {},
        persist: true,
      },
    });
    await prompt("start the card", "flowly");
    // One-shot gate: a second prompt must carry no prefix, so send both before
    // asserting.
    await prompt("second message", "flowly");
    const requests = await recordedRequests(cwd);
    const created = requests.find((r) => r.method === "session/create");
    // S-01 (measured): the host's session/create schema has no env field and
    // drops it silently, so the provider must not send it. The Flowly paths
    // are consumed provider-side (loadFlowlyPrefix), not host-side.
    expect(created).toBeDefined();
    expect(created?.env).toBeUndefined();
    const prompts = requests.filter((r) => r.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(String(prompts[0]?.text)).toContain("# Flowly");
    expect(String(prompts[0]?.text)).toContain(`FLOWLY_CONTEXT_FILE='${contextPath}'`);
    expect(String(prompts[0]?.text)).toContain("start the card");
    // One-shot: the second prompt carries no prefix.
    expect(String(prompts[1]?.text)).not.toContain("# Flowly");
  });

  it("appends a usage row when a turn finishes", async () => {
    // The harness points PASEO_HOME at this test's scratch cwd, so the row
    // lands under <cwd>/plugin-data/dsh-web-provider/usage/.
    const { cwd, open, prompt, wait } = await harness();
    await open("usage");
    await prompt("turn one", "usage");
    await wait(
      (event) =>
        event.type === "session.usage" &&
        event.sessionId === "usage" &&
        event.usage.outputTokens > 0,
    );
    const rows = await usageRows(
      // Keyed by the DSH session id the fake host mints (session-fake-1),
      // which is what Flowly derives from the persistence handle.
      path.join(cwd, "plugin-data", "dsh-web-provider", "usage", "session-fake-1.jsonl"),
      1,
    );
    const row = rows[0] ?? {};
    expect(row.outputTokens).toBe(7);
    expect(row.inputTokens).toBe(11);
    expect(typeof row.endedAt).toBe("string");
  });
});

describe("dsh-web provider: 0.2.2 alignment (SPEC-review-2026-11-14)", () => {
  it("stages an uploaded file through fileUploads/upload and rides as a file block", async () => {
    const { cwd, open, send, wait, events } = await harness();
    await open();
    const { writeFile } = await import("node:fs/promises");
    const filePath = path.join(cwd, "notes.txt");
    await writeFile(filePath, "hello");
    const clientMessageId = "file-1";
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId,
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "see attachment" },
            { type: "uploaded_file", id: "upload-1", fileName: "notes.txt", mimeType: "text/plain", size: 5, path: filePath },
          ],
        },
      },
    });
    await wait((event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId);
    const uploads = (await recordedRequests(cwd)).filter((entry: any) => entry.method === "fileUploads/upload");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.name).toBe("notes.txt");
    const receipts = uploads.map((entry: any) => entry.receiptId);
    const promptRecord = (await recordedRequests(cwd)).filter((entry: any) => entry.method === "session/prompt");
    expect(promptRecord.at(-1)?.fileBlocks).toEqual(receipts);
  });

  it("falls back to the text line when the file cannot be staged", async () => {
    const { cwd, open, send, wait, events } = await harness();
    await open();
    const clientMessageId = "file-missing-1";
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId,
        delivery: "auto",
        input: {
          type: "message",
          content: [
            {
              type: "uploaded_file",
              id: "upload-gone-1",
              fileName: "gone.txt",
              mimeType: "text/plain",
              size: 5,
              path: path.join(cwd, "does-not-exist.txt"),
            },
          ],
        },
      },
    });
    await wait((event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId);
    const records = await recordedRequests(cwd);
    expect(records.filter((entry: any) => entry.method === "fileUploads/upload")).toHaveLength(0);
    const promptRecord = records.filter((entry: any) => entry.method === "session/prompt");
    expect(String(promptRecord.at(-1)?.text)).toContain("gone.txt");
  });

  it("S-05: the first attachment probes uploads and falls back; later attachments are refused up front", async () => {
    const { cwd, open, send, wait } = await harness({
      env: { DSH_FAKE_FAIL_ENDPOINTS: "fileUploads/upload" },
    });
    await open();
    const { writeFile } = await import("node:fs/promises");
    const filePath = path.join(cwd, "notes.txt");
    await writeFile(filePath, "hello");
    // First attachment: there is no read-only probe for uploads, so the first
    // real use is the probe — it degrades to the text description, not a failure.
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "upload-probe-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "see attachment" },
            { type: "uploaded_file", id: "upload-1", fileName: "notes.txt", mimeType: "text/plain", size: 5, path: filePath },
          ],
        },
      },
    });
    await wait((event) => event.type === "session.prompt_result" && event.clientMessageId === "upload-probe-1");
    // The probe degraded: the attachment rode as its text description, and the
    // prompt still reached the host (one session/prompt record).
    let prompts = (await recordedRequests(cwd)).filter((entry: any) => entry.method === "session/prompt");
    expect(prompts).toHaveLength(1);
    expect(String(prompts[0]?.text)).toContain("notes.txt");
    // Second attachment: the host has answered gateway/method-unavailable, so
    // the provider refuses up front — the offered surface no-ops no more.
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "upload-refused-2",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "see attachment" },
            { type: "uploaded_file", id: "upload-1", fileName: "notes.txt", mimeType: "text/plain", size: 5, path: filePath },
          ],
        },
      },
    });
    const refused = await wait(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === "upload-refused-2",
    );
    expect(refused.result).toMatchObject({ type: "failed", error: { code: "UPLOAD_UNAVAILABLE" } });
    expect(refused.result).toMatchObject({
      type: "failed",
      error: { message: expect.stringContaining("does not accept file uploads") },
    });
    // And nothing was sent to the host for the refused prompt: the gate fired
    // before the content was encoded (still exactly one session/prompt record).
    prompts = (await recordedRequests(cwd)).filter((entry: any) => entry.method === "session/prompt");
    expect(prompts).toHaveLength(1);
  });

  it("refuses an image over the host's per-image limit before sending", async () => {
    const { open, send, wait } = await harness();
    await open();
    const clientMessageId = "image-big-1";
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId,
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "image", mimeType: "image/png", data: "A".repeat(4096) }],
        },
      },
    });
    const result = await wait(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
    expect(result.result).toMatchObject({ type: "failed", error: { code: "IMAGE_LIMIT" } });
  });

  it("refuses an image media type the host does not accept", async () => {
    const { open, send, wait } = await harness();
    await open();
    const clientMessageId = "image-type-1";
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId,
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "image", mimeType: "image/webp", data: "AAAA" }],
        },
      },
    });
    const result = await wait(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
    expect(result.result).toMatchObject({ type: "failed", error: { code: "IMAGE_LIMIT" } });
  });

  it("refuses more images per message than the host accepts", async () => {
    const { open, send, wait } = await harness();
    await open();
    const clientMessageId = "image-count-1";
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId,
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", mimeType: "image/png", data: "AAAA" },
            { type: "image", mimeType: "image/png", data: "AAAA" },
            { type: "image", mimeType: "image/png", data: "AAAA" },
          ],
        },
      },
    });
    const result = await wait(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
    expect(result.result).toMatchObject({ type: "failed", error: { code: "IMAGE_LIMIT" } });
  });

  it("refuses images whose per-message aggregate exceeds the host limit", async () => {
    const { open, send, wait } = await harness();
    await open();
    const clientMessageId = "image-aggregate-1";
    // Each image is under the 1024-byte per-image limit; the pair is over the
    // 1200-byte per-message aggregate the fake host reports.
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId,
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", mimeType: "image/png", data: "A".repeat(850) },
            { type: "image", mimeType: "image/png", data: "A".repeat(850) },
          ],
        },
      },
    });
    const result = await wait(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
    expect(result.result).toMatchObject({ type: "failed", error: { code: "IMAGE_LIMIT" } });
  });

  it("adopts the host's preset selection from the agentPreset projection", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("select-preset");
    const config = await wait(
      (event) =>
        event.type === "session.config" &&
        event.config.mode === "ptc",
    );
    expect(config.config.mode).toBe("ptc");
  });

  it("lists picker sessions with titles, persistence and recency (PC-01/D-06)", async () => {
    const { send, wait } = await harness();
    await send({ type: "sessions", requestId: "list-1" });
    const event = await wait((event) => event.type === "sessions" && event.requestId === "list-1");
    const ids = event.sessions.map((session: any) => session.persistence.data.sessionId);
    // Subagent and cwd-less rows are not importable conversations; the
    // pre-archived fixture row is filtered through the workspace archive set.
    expect(ids).toEqual(["session-active", "session-gamma", "session-beta", "session-alpha"]);
    const alpha = event.sessions.find(
      (session: any) => session.persistence.data.sessionId === "session-alpha",
    );
    expect(alpha).toMatchObject({
      cwd: "/tmp/alpha",
      title: "Alpha conversation",
      updatedAt: new Date(1_700_000_001_000).toISOString(),
    });
    expect(alpha?.persistence).toEqual({
      version: 1,
      data: { sessionId: "session-alpha" },
    });
    // An untitled row is still offered, without a title field.
    const gamma = event.sessions.find(
      (session: any) => session.persistence.data.sessionId === "session-gamma",
    );
    expect(gamma?.title).toBeUndefined();
  });

  it("honours the picker's cwd filter and limit", async () => {
    const { send, wait } = await harness();
    await send({ type: "sessions", requestId: "cwd-1", cwd: "/tmp/alpha", limit: 1 });
    const event = await wait((event) => event.type === "sessions" && event.requestId === "cwd-1");
    expect(event.sessions.map((session: any) => session.cwd)).toEqual(["/tmp/alpha"]);
  });

  it("answers a picker query from session/searchStream and rides the snippet as description", async () => {
    const { send, wait } = await harness();
    await send({ type: "sessions", requestId: "search-1", query: "deploy" });
    const event = await wait((event) => event.type === "sessions" && event.requestId === "search-1");
    expect(event.sessions).toHaveLength(1);
    expect(event.sessions[0]).toMatchObject({
      persistence: { data: { sessionId: "session-alpha" } },
      title: "Alpha conversation",
      description: "the deploy pipeline ships nightly",
    });
  });

  it("never returns an archived session from picker search", async () => {
    const { send, wait } = await harness();
    await send({ type: "sessions", requestId: "search-archived", query: "deploy" });
    const event = await wait(
      (event) => event.type === "sessions" && event.requestId === "search-archived",
    );
    if (event.type !== "sessions") throw new Error("wrong event");
    const ids = event.sessions.map(
      (session: any) => (session.persistence.data as { sessionId?: unknown }).sessionId,
    );
    expect(ids).toContain("session-alpha");
    expect(ids).not.toContain("session-archived");
  });

  it("keeps archived ids filtered against a DSH 0.4 workspace baseline with environments frames", async () => {
    const { send, wait } = await harness({ env: { FAKE_DSH_04_SHAPES: "1" } });
    await send({ type: "sessions", requestId: "list-env04" });
    const event = await wait(
      (event) => event.type === "sessions" && event.requestId === "list-env04",
    );
    if (event.type !== "sessions") throw new Error("wrong event");
    const ids = event.sessions.map(
      (session: any) => (session.persistence.data as { sessionId?: unknown }).sessionId,
    );
    expect(ids).toContain("session-alpha");
    expect(ids).not.toContain("session-archived");
  });

  it("falls back to title matching when the host disables session/searchStream", async () => {
    const { send, wait } = await harness({
      env: { DSH_FAKE_FAIL_ENDPOINTS: "session/searchStream" },
    });
    await send({ type: "sessions", requestId: "search-2", query: "migration" });
    const event = await wait((event) => event.type === "sessions" && event.requestId === "search-2");
    expect(event.sessions.map((session: any) => session.title)).toEqual(["Beta migration"]);
  });

  it("archives and unarchives through the workspace archive set (PC-06/07)", async () => {
    const { send, wait } = await harness();
    await send({
      type: "session.archive",
      requestId: "arch-1",
      persistence: { version: 1, data: { sessionId: "session-beta" } },
    });
    await wait((event) => event.type === "request.completed" && event.requestId === "arch-1");
    // The archived row leaves the picker…
    await send({ type: "sessions", requestId: "list-after-arch" });
    const after = await wait(
      (event) => event.type === "sessions" && event.requestId === "list-after-arch",
    );
    expect(
      after.sessions.map((session: any) => session.persistence.data.sessionId),
    ).not.toContain("session-beta");
    // …and unarchive restores it.
    await send({
      type: "session.unarchive",
      requestId: "unarch-1",
      persistence: { version: 1, data: { sessionId: "session-beta" } },
    });
    await wait((event) => event.type === "request.completed" && event.requestId === "unarch-1");
    await send({ type: "sessions", requestId: "list-after-unarch" });
    const restored = await wait(
      (event) => event.type === "sessions" && event.requestId === "list-after-unarch",
    );
    expect(
      restored.sessions.map((session: any) => session.persistence.data.sessionId),
    ).toContain("session-beta");
  });

  it("surfaces the wire's archive refusals instead of pretending success (PC-07)", async () => {
    const { send, wait } = await harness();
    // A running session: the wire refuses with workspace/session-active (the
    // no-op-today regression: this must be request.failed, not completed).
    await send({
      type: "session.archive",
      requestId: "arch-active",
      persistence: { version: 1, data: { sessionId: "session-active" } },
    });
    const refused = await wait(
      (event) => event.type === "request.failed" && event.requestId === "arch-active",
    );
    expect(refused.error.code).toBe("workspace/session-active");
    // An unknown session: session/not-found.
    await send({
      type: "session.archive",
      requestId: "arch-unknown",
      persistence: { version: 1, data: { sessionId: "session-missing" } },
    });
    const unknown = await wait(
      (event) => event.type === "request.failed" && event.requestId === "arch-unknown",
    );
    expect(unknown.error.code).toBe("session/not-found");
  });

  it("keeps the picker working when the archive-set read fails", async () => {
    const { send, wait } = await harness({ env: { DSH_FAKE_FAIL_ENDPOINTS: "workspace/follow" } });
    await send({ type: "sessions", requestId: "list-degraded" });
    const event = await wait(
      (event) => event.type === "sessions" && event.requestId === "list-degraded",
    );
    // Degraded: rows are offered unfiltered rather than the picker going dark.
    expect(event.sessions.length).toBeGreaterThan(0);
  });

  it("applies Paseo's session title through session/rename (D-11)", async () => {
    const { send, wait, cwd } = await harness();
    const requestId = "open-titled";
    await send({
      type: "session.open",
      requestId,
      sessionId: "titled",
      history: "skip",
      config: {
        cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        title: "Paseo named this",
      },
    });
    const opened = await wait(
      (event) => event.type === "session.opened" && event.requestId === requestId,
    );
    // The opened event carries the accepted title, so Paseo's UI shows the
    // name the host actually recorded.
    expect(opened.title).toBe("Paseo named this");
    await wait((event) => event.type === "session.ready" && event.requestId === requestId);
    const records = await recordedRequests(cwd);
    const renames = records.filter((record) => record.method === "session/rename");
    expect(renames).toHaveLength(1);
    expect(renames[0]).toMatchObject({ sessionId: "session-fake-1", title: "Paseo named this" });
  });

  it("surfaces a refused rename as request.failed instead of a pretend open (D-11)", async () => {
    const { send, wait, cwd } = await harness({
      env: { DSH_FAKE_FAIL_ENDPOINTS: "session/rename" },
    });
    const requestId = "open-renamed-refused";
    await send({
      type: "session.open",
      requestId,
      sessionId: "renamed-refused",
      history: "skip",
      config: {
        cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        title: "Never applied",
      },
    });
    const failed = await wait(
      (event) => event.type === "request.failed" && event.requestId === requestId,
    );
    expect(failed.error.code).toBe("gateway/method-unavailable");
  });

  it("never renames an adopted session — the host's own title stands (D-11)", async () => {
    const { send, wait, cwd } = await harness();
    // First open mints session-fake-1 and renames it.
    await send({
      type: "session.open",
      requestId: "open-first",
      sessionId: "first",
      history: "skip",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true, title: "Paseo named this" },
    });
    await wait((event) => event.type === "session.ready" && event.requestId === "open-first");
    // Reopening it adopts the known native session: Paseo's (now divergent)
    // title must not clobber the host's rename, and the opened event still
    // carries the host's projection title.
    await send({
      type: "session.open",
      requestId: "open-adopted",
      sessionId: "adopted",
      history: "skip",
      config: {
        cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
        title: "Should not clobber",
      },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    const opened = await wait(
      (event) => event.type === "session.opened" && event.requestId === "open-adopted",
    );
    expect(opened.title).toBe("Paseo named this");
    await wait((event) => event.type === "session.ready" && event.requestId === "open-adopted");
    const renames = (await recordedRequests(cwd)).filter(
      (record) => record.method === "session/rename",
    );
    // Exactly the one rename from the first open: the adopted open sent none.
    expect(renames).toHaveLength(1);
  });

  /**
   * Wait for the user message whose text contains `needle`, then return it.
   *
   * The fake host logs user/message on a ~45ms settle timer after the turn
   * completes, so reading the event list straight after a completed turn races
   * that timer on a loaded CI runner (measured: run 49222351840 failed with
   * "no user message containing \"second question\""). Waiting for the message
   * instead of for the turn pins the log layout without weakening an assertion.
   */
  async function waitedUserMessage(
    events: TestEvent[],
    wait: (predicate: (event: TestEvent) => boolean) => Promise<TestEvent>,
    needle: string,
  ) {
    await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "user_message" &&
        event.item.text.includes(needle),
    );
    return userMessage(events, needle);
  }

  /** The timeline item for the user message whose text contains `needle`. */
  function userMessage(events: TestEvent[], needle: string) {
    const found = events.find(
      (event): event is TestEvent =>
        event.type === "timeline.item" &&
        event.item.type === "user_message" &&
        event.item.text.includes(needle),
    );
    if (found === undefined) throw new Error(`no user message containing ${JSON.stringify(needle)}`);
    return found.item;
  }

  it("rewinds the conversation by forking at the token boundary and continuing on the child (PC-02)", async () => {
    const { connection, events, open, prompt, send, wait, cwd } = await harness();
    expect(connection.capabilities).toContain("session.revert.conversation");
    await open();
    await prompt("first question");
    // Wait for the first turn to settle before the second prompt: prompt()
    // returns at acceptance, and with assistantStream on, the fake host logs
    // user/message on a settle timer (~45ms) AFTER the synchronous turn/start.
    // On a loaded runner the second prompt's turn/start landed at seq 1 before
    // the first message's seq 2, so the first message's anchor was 1, not 0
    // (measured: run 44021458660, "expected 1 to be +0"). Serializing the turns
    // pins the log layout.
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    await prompt("second question");
    // Wait for the second turn to settle before reverting — the provider
    // refuses a rewind while a turn is running (TURN_ACTIVE), and prompt()
    // returns at acceptance (see the race note in the refused-fork test).
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    // PC-02: every user message carries the rewind anchor — the inclusive fork
    // cut just before it. The fake host logs turn/start at seq 0, so the first
    // message anchors at 0 and the second after the first completed turn.
    const first = await waitedUserMessage(events, wait, "first question");
    const second = await waitedUserMessage(events, wait, "second question");
    expect(first.revertToken).toBe(0);
    expect(typeof second.revertToken).toBe("number");
    expect(second.revertToken as number).toBeGreaterThan(0);

    await send({
      type: "session.revert",
      requestId: "revert-1",
      sessionId: "s",
      token: second.revertToken,
      scope: "conversation",
    });
    await wait((event) => event.type === "request.completed" && event.requestId === "revert-1");

    // Lineage: the forked child supersedes the old DSH session in the
    // persistence view, so a reopen lands on the child.
    const persistence = await wait((event) => event.type === "session.persistence");
    const childId =
      persistence.type === "session.persistence"
        ? persistence.persistence.data.sessionId
        : undefined;
    expect(childId).toMatch(/^session-fake-child-\d+$/);
    expect(childId).not.toBe("session-fake-1");

    // The provider forked at exactly the token boundary. DSH 0.4.0-alpha.1
    // removed the `origin` parameter, so the request must not carry it.
    const records = await recordedRequests(cwd);
    const fork = records.find((entry: any) => entry.method === "session/fork");
    expect(fork).toMatchObject({ sessionId: "session-fake-1", atSeq: second.revertToken, childId });
    expect(fork).not.toHaveProperty("origin");

    // The conversation continues on the child, not the pre-revert session.
    await prompt("after rewind");
    const prompts = (await recordedRequests(cwd)).filter((entry: any) => entry.method === "session/prompt");
    expect(prompts.at(-1)?.sessionId).toBe(childId);
    // The forked child replays the inherited prefix (seeded follow), so the
    // retained turns re-appear on the timeline with their original ids.
    const replayed = userMessage(events, "first question");
    expect(replayed.id).toBe(first.id);
  });

  it("surfaces a refused fork as a failed request, never a silent no-op (PC-04)", async () => {
    const { events, open, prompt, send, wait } = await harness({
      env: { DSH_FAKE_FAIL_ENDPOINTS: "session/fork" },
    });
    await open();
    await prompt("hello there");
    // The provider refuses a rewind while a turn is running (TURN_ACTIVE), so
    // wait for the turn to settle before reverting — prompt() returns at
    // prompt acceptance, and on slower CI runners the turn is still live
    // (measured: run 43954340163 answered TURN_ACTIVE instead of the injected
    // fork refusal).
    await wait((event) => event.type === "session.turn" && event.state === "completed");
    const token = userMessage(events, "hello there").revertToken;
    await send({
      type: "session.revert",
      requestId: "revert-fail",
      sessionId: "s",
      token,
      scope: "conversation",
    });
    const failed = await wait(
      (event) => event.type === "request.failed" && event.requestId === "revert-fail",
    );
    expect(failed.type === "request.failed" && failed.error.code).toBe("gateway/method-unavailable");
    // The old session keeps the floor: no persistence handover happened.
    expect(events.some((event) => event.type === "session.persistence")).toBe(false);
  });

  it("refuses a boundary the host does not have with the host's own error", async () => {
    const { open, send, wait } = await harness();
    await open();
    await send({
      type: "session.revert",
      requestId: "revert-range",
      sessionId: "s",
      token: 9999,
      scope: "conversation",
    });
    const failed = await wait(
      (event) => event.type === "request.failed" && event.requestId === "revert-range",
    );
    expect(failed.type === "request.failed" && failed.error.code).toBe("session/fork-unavailable");
  });

  it("refuses a malformed revert token without touching the wire", async () => {
    const { open, send, wait, cwd } = await harness();
    await open();
    await send({
      type: "session.revert",
      requestId: "revert-bad",
      sessionId: "s",
      token: "not-a-boundary",
      scope: "conversation",
    });
    const failed = await wait(
      (event) => event.type === "request.failed" && event.requestId === "revert-bad",
    );
    expect(failed.type === "request.failed" && failed.error.code).toBe("INVALID_REVERT_TOKEN");
    expect((await recordedRequests(cwd)).some((entry: any) => entry.method === "session/fork")).toBe(
      false,
    );
  });

  it("offers only the conversation rewind scope (DSH has no file restore)", async () => {
    const { connection, open, send, wait } = await harness();
    expect(connection.capabilities).toContain("session.revert.conversation");
    expect(connection.capabilities).not.toContain("session.revert.files");
    expect(connection.capabilities).not.toContain("session.revert.both");
    await open();
    // The daemon-side capability gate (RewindCapabilityError) stops files/both
    // before the provider is ever asked; the wire-level backstop here is the
    // provider's own negotiation refusing the unoffered scope at send time.
    await expect(
      send({
        type: "session.revert",
        requestId: "revert-files",
        sessionId: "s",
        token: 0,
        scope: "files",
      }),
    ).rejects.toThrow("session.revert.files");

  });
});

describe("dsh-web provider: session config contract (PC-08/PC-09/PC-11)", () => {
  /** Opens a session with a config the default `open` helper cannot express. */
  async function openWithConfig(
    h: Awaited<ReturnType<typeof harness>>,
    sessionId: string,
    config: Record<string, unknown>,
  ) {
    const { request, cwd } = h;
    await request({
      type: "session.open",
      requestId: `open-${sessionId}`,
      sessionId,
      history: "skip",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true, ...config },
    });
  }

  /** Writes the fake host's session/state override (read fresh per request). */
  async function fakeState(cwd: string, override: Record<string, unknown>) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(cwd, "fake-state.json"), JSON.stringify(override));
  }

  it("answers can_stop_runtime true when the session is idle (PC-08)", async () => {
    const h = await harness();
    expect(h.connection.capabilities).toContain("session.can_stop_runtime");
    await openWithConfig(h, "idle", {});
    h.send({
      type: "session.can_stop_runtime",
      requestId: "stop-idle",
      sessionId: "idle",
    });
    const answer = await h.wait(
      (event) => event.type === "session.can_stop_runtime" && event.requestId === "stop-idle",
    );
    if (answer.type !== "session.can_stop_runtime") throw new Error("wrong event");
    expect(answer.canStop).toBe(true);
  }, 20_000);

  it("answers can_stop_runtime false while a turn runs, the queue holds, or input is pending, and on wire failure (PC-08)", async () => {
    const h = await harness();
    await openWithConfig(h, "busy", {});
    for (const override of [
      { running: true },
      { queue: [{ id: "q1", placement: "queued", content: [] }] },
      { pendingInput: ["question"] },
      { error: "session/unknown" },
    ]) {
      await fakeState(h.cwd, override);
      h.send({
        type: "session.can_stop_runtime",
        requestId: `stop-${JSON.stringify(override)}`,
        sessionId: "busy",
      });
      const answer = await h.wait(
        (event) =>
          event.type === "session.can_stop_runtime" &&
          event.requestId === `stop-${JSON.stringify(override)}`,
      );
      if (answer.type !== "session.can_stop_runtime") throw new Error("wrong event");
      expect(`${JSON.stringify(override)}: ${answer.canStop}`).toBe(`${JSON.stringify(override)}: false`);
    }
  }, 20_000);

  it("accepts tool_policy on open with a notice instead of throwing (PC-09)", async () => {
    const h = await harness();
    expect(h.connection.capabilities).toContain("permission.tool_policy");
    await openWithConfig(h, "policed", {
      toolPolicy: { preapproved: [{ kind: "mcp", server: "s", tool: "t" }] },
    });
    const notice = await h.wait(
      (event) => event.type === "session.notice" && event.notice.id === "tool-policy-unapplied",
    );
    if (notice.type !== "session.notice") throw new Error("wrong event");
    expect(notice.notice.severity).toBe("warning");
  }, 20_000);

  it("prepends the systemPrompt to the first prompt and never sends it on session/create (PC-11)", async () => {
    const h = await harness();
    await openWithConfig(h, "prompted", { systemPrompt: "You are a test agent." });
    const clientMessageId = await h.prompt("summarize the diff", "prompted");
    const requests = await recordedRequests(h.cwd);
    const created = requests.find((r) => r.method === "session/create");
    expect(created).toBeDefined();
    // PC-11 (measured): the create schema carries no system-prompt field, so
    // the payload must stay inside the measured field set — keys vary with
    // what the open carries (sessionId only when adopting, agentPreset only
    // with a mode), so assert the subset and the absence explicitly.
    const keys = (created?.keys as string[]) ?? [];
    expect(keys).not.toContain("systemPrompt");
    expect(keys.every((key) => ["cwd", "sessionId", "agentPreset"].includes(key))).toBe(true);
    // The applied channel is the provider-side prepend: standing instructions
    // ride the first prompt's text block, ahead of the user text.
    const sent = requests.find((r) => r.method === "session/prompt");
    expect(sent).toBeDefined();
    expect((sent?.text as string).startsWith("You are a test agent.\n\nsummarize the diff")).toBe(
      true,
    );
    // The model receives the instructions, but Paseo's transcript shows only
    // what the user typed — never the synthetic system-prompt prefix.
    const user = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "user_message" &&
        event.item.clientMessageId === clientMessageId,
    );
    if (user.type !== "timeline.item" || user.item.type !== "user_message") {
      throw new Error("user message missing");
    }
    expect(user.item.text).toBe("summarize the diff");
  }, 20_000);
});

describe("dsh-web provider: Phase 3 small items (D-12/D-21)", () => {
  it("surfaces a deliverables/presented event as a visible structured notice (D-12)", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("/present reports/report.md notes.md");
    const notice = await wait(
      (event) => event.type === "session.notice" && event.notice.id.startsWith("deliverable-"),
    );
    if (notice.type !== "session.notice") throw new Error("wrong event");
    expect(notice.notice.severity).toBe("info");
    expect(notice.notice.title).toBe("Delivered 2 files");
    expect(notice.notice.description).toBe("reports/report.md\nnotes.md");
  }, 20_000);

  it("keeps the export command hidden — the hiding is load-bearing (D-12)", async () => {
    // Measured against the installed 0.2.2-rc.3 host (dsh-session-log-export
    // lib/index.js L855-883): /export's handler returns only "Session log
    // download requested."; the ZIP rides an authenticated GET
    // /api/session.export route only the DSH web client renders. Paseo has no
    // download surface, so a visible command would promise what it cannot
    // deliver. This test pins the decision.
    const { open, wait } = await harness();
    await open();
    const commands = await wait((event) => event.type === "session.commands");
    if (commands.type !== "session.commands") throw new Error("wrong event");
    expect(commands.commands.map((command: any) => command.name)).not.toContain("export");
  }, 20_000);

  it("maps messageFeedback list/put/delete onto the wire with verdict events (D-21)", async () => {
    const { session, events, cwd: home } = await rawSession();
    const empty = await session.messageFeedbackList();
    expect(empty.ok).toBe(true);
    expect((empty.ok ? (empty.value as { items: unknown[] }).items : [])).toEqual([]);

    // A stale ifVersion is the host's version-conflict refusal, surfaced as
    // Paseo's request.failed (never a silent no-op). The item must exist
    // first: a put against an absent message is a create, not a conflict.
    const created = await session.messageFeedbackPut(
      { messageId: "msg-1", rating: "negative", ifVersion: null },
      "fb-create",
    );
    expect(created.ok).toBe(true);

    const conflict = await session.messageFeedbackPut(
      { messageId: "msg-1", rating: "negative", ifVersion: "stale-version" },
      "fb-conflict",
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("version-conflict");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "request.failed", requestId: "fb-conflict" }),
    );

    const createdVersion = created.ok ? (created.value as { version: string }).version : "";
    const put = await session.messageFeedbackPut(
      { messageId: "msg-1", rating: "positive", note: "helpful", ifVersion: createdVersion },
      "fb-put",
    );
    expect(put.ok).toBe(true);
    expect(events).toContainEqual({ type: "request.completed", requestId: "fb-put" });

    const listed = await session.messageFeedbackList();
    const items = (listed.ok ? (listed.value as { items: Array<Record<string, unknown>> }).items : []);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ messageId: "msg-1", rating: "positive", note: "helpful" });

    // Retract with the version list returned; absence then succeeds.
    const version = items[0]?.version as string;
    const retracted = await session.messageFeedbackDelete(
      { messageId: "msg-1", ifVersion: version },
      "fb-delete",
    );
    expect(retracted.ok).toBe(true);
    expect(retracted.ok ? retracted.value : null).toEqual({ absent: true });
    const after = await session.messageFeedbackList();
    expect((after.ok ? (after.value as { items: unknown[] }).items : [])).toHaveLength(0);

    // The verbs reached the host as the measured wire methods.
    const requests = await recordedRequests(home);
    for (const method of [
      "messageFeedback/list",
      "messageFeedback/put",
      "messageFeedback/delete",
    ]) {
      expect(requests.some((request) => request.method === method)).toBe(true);
    }
  }, 30_000);

  it("records a session remark and refuses an unknown session as request.failed (D-21)", async () => {
    const { session, events, cwd: home, wire } = await rawSession();
    const remark = await session.sessionFeedbackRecord(
      { text: "good turn", category: "task-result" },
      "fb-record",
    );
    expect(remark.ok).toBe(true);
    expect(remark.ok ? remark.value : null).toEqual({ recorded: true });
    const requests = await recordedRequests(home);
    expect(
      requests.find((request) => request.method === "sessionFeedback/record"),
    ).toMatchObject({ text: "good turn", category: "task-result" });

    // A session the host does not know (nativeId still "") is a
    // session-not-found refusal, surfaced as request.failed — the verdict
    // rides the stranger's own emit, so it shares the event recorder.
    const recorded = (event: TestEvent): void => {
      ProviderEventSchema.parse(event);
      events.push(event);
    };
    const stranger = new Session({
      id: "stranger",
      config: { cwd: home, env: {}, settings: {}, mcpServers: {}, persist: true },
      wire,
      capabilities: [],
      catalog: () => null,
      emit: recorded,
      onClosed: () => {},
      answerWaterfall: async () => ({ ok: true, value: null }),
    });
    const refused = await stranger.messageFeedbackList("fb-unknown");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("session-not-found");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "request.failed",
        requestId: "fb-unknown",
        error: expect.objectContaining({ code: "session-not-found" }),
      }),
    );
  }, 30_000);
});

describe("dsh-web provider: Phase 3 plugin timeline (PC-10/D-16/C-03, C-04, D-24)", () => {
  it("renders a DSH action card as a plugin item and round-trips an act (PC-10/D-16/C-03)", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("propose-card");
    // The card renders as a native plugin item, not a notice or a raw tool row.
    const card = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "dsh-action-card",
    );
    if (card.type !== "timeline.item" || card.item.type !== "plugin") {
      throw new Error("card item missing");
    }
    // 0.3.0-rc.1: the card is named by the id of the assistant message whose
    // answer carried the `action-card` block, not by a propose_action call id.
    expect(card.item.id).toBe("card-assistant-1-1");
    expect(card.item.pluginId).toBe("dsh-web-provider");
    expect(card.item.version).toBe(1);
    expect(card.item.data).toEqual({
      dshSessionId: "session-fake-1",
      cardId: "assistant-1-1",
      action: "open-location",
      title: "Open the render",
      brief: "Open the produced artifact in Finder.",
      turn: 1,
      details: { location: "/tmp/render.png" },
    });
    // Round trip: Paseo (plugin RPC) → provider → actionCards/act → the
    // settled decision is reflected by a projection frame upserting the item.
    const result = await actActionCard({
      sessionId: "s",
      cardId: "assistant-1-1",
      verb: "open-location",
      payload: { location: "/tmp/render.png" },
    });
    expect(result).toMatchObject({
      status: "settled",
      decision: { cardId: "assistant-1-1", action: "open-location", phase: "done" },
    });
    const settled = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "dsh-action-card" &&
        (event.item.data as { decision?: { phase?: string } }).decision?.phase === "done",
    );
    if (settled.type !== "timeline.item" || settled.item.type !== "plugin") {
      throw new Error("settled card missing");
    }
    expect(settled.item.id).toBe("card-assistant-1-1");
    expect((settled.item.data as { decision: { data?: unknown } }).decision.data).toEqual({
      location: "/tmp/render.png",
    });
    // The host's own refusal verdict passes through untouched.
    const refused = await actActionCard({ sessionId: "s", cardId: "assistant-1-1", verb: "explode" });
    expect(refused).toEqual({ status: "refused", reason: "unknown verb explode" });
  }, 20_000);

  it("re-adopts action cards from the follow snapshot on reopen", async () => {
    const { open, prompt, request, wait, cwd } = await harness();
    await open();
    await prompt("propose-card");
    await request({
      type: "session.open",
      requestId: "reopen-card-1",
      sessionId: "reopened",
      history: "replay",
      config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    await wait((event) => event.type === "session.opened" && event.sessionId === "reopened");
    // The reopened session's baseline carries the open card; its item re-emits
    // there, so the interactive row survives a Paseo restart.
    const card = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.sessionId === "reopened" &&
        event.item.type === "plugin" &&
        event.item.kind === "dsh-action-card",
    );
    if (card.type !== "timeline.item" || card.item.type !== "plugin") {
      throw new Error("reopened card missing");
    }
    expect(card.item.id).toBe("card-assistant-1-1");
  }, 20_000);

  it("takes the card identity from the view's cardId, not from the record key", async () => {
    // 0.3.0-rc.1 keys the projection by ActionCardId, but a view still keyed by
    // the pre-release tool-call id can carry the right cardId alongside it. The
    // identity must come from the field: keying by the record instead renders a
    // card whose buttons answer to a name the host does not know.
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("propose-card card-legacy-key");
    const card = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "dsh-action-card",
    );
    if (card.type !== "timeline.item" || card.item.type !== "plugin") {
      throw new Error("card item missing");
    }
    expect(card.item.id).toBe("card-assistant-1-1");
    expect((card.item.data as { cardId?: unknown }).cardId).toBe("assistant-1-1");
  }, 20_000);

  it("forwards image-bearing tool results as tool-image plugin items (D-24)", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("screenshot");
    // The tool row still renders with its text output (the completed upsert,
    // not the running first emission)…
    const call = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.callId === "call-shot-1" &&
        event.item.status === "completed",
    );
    if (call.type !== "timeline.item" || call.item.type !== "tool_call") {
      throw new Error("tool call missing");
    }
    expect(call.item.status).toBe("completed");
    // …and the image attachment ref is forwarded as a plugin item instead of
    // being dropped with the text-only result projection.
    const image = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "tool-image",
    );
    if (image.type !== "timeline.item" || image.item.type !== "plugin") {
      throw new Error("tool-image item missing");
    }
    expect(image.item.id).toBe("tool-image-call-shot-1");
    expect(image.item.pluginId).toBe("dsh-web-provider");
    expect(image.item.data).toEqual({
      dshSessionId: "session-fake-1",
      callId: "call-shot-1",
      tool: "computer",
      images: [
        {
          attachmentId: "att-shot-1",
          mediaType: "image/png",
          bytes: 11,
          width: 4,
          height: 4,
          name: "shot.png",
        },
      ],
    });
    // A renderer fetches the bytes through the attachment surface
    // (session/attachment on the wire).
    const value = await fetchAttachment("s", {
      attachmentId: "att-shot-1",
      mediaType: "image/png",
    });
    expect((value as { data?: string }).data).toBe("aGVsbG8=");
    // The emitted item carries the stable DSH session id, and the provider's
    // surface registry resolves the open session by it (the route a persisted
    // item uses after a provider reload minted a new Paseo session id).
    expect((image.item.data as { dshSessionId?: unknown }).dshSessionId).toBe("session-fake-1");
    const routed = await fetchAttachment("session-fake-1", {
      attachmentId: "att-shot-1",
      mediaType: "image/png",
    });
    expect((routed as { data?: string }).data).toBe("aGVsbG8=");
  }, 20_000);

  it("forwards office_render results as tool-image plugin items — carried by D-24 (D-23c)", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("office-render");
    // The measured shape (dsh-tool-office renderImagesContent, 0.2.2-rc.3
    // asar): office_render's image attachment blocks match the same
    // {type:"image", attachment:{...}} projection D-24 forwards for
    // screenshots, so no provider code change is needed — this test proves
    // it end-to-end for the office tool name.
    const image = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "tool-image" &&
        (event.item.data as { callId?: unknown }).callId === "call-office-1",
    );
    if (image.type !== "timeline.item" || image.item.type !== "plugin") {
      throw new Error("office tool-image item missing");
    }
    expect(image.item.id).toBe("tool-image-call-office-1");
    expect(image.item.data).toEqual({
      dshSessionId: "session-fake-1",
      callId: "call-office-1",
      tool: "office_render",
      images: [
        {
          attachmentId: "att-office-p1",
          mediaType: "image/png",
          bytes: 21,
          width: 1240,
          height: 1754,
        },
        {
          attachmentId: "att-office-p2",
          mediaType: "image/png",
          bytes: 22,
          width: 1240,
          height: 1754,
        },
      ],
    });
    // The forwarded refs are fetchable through the attachment surface (the
    // fake proves the wire shape only — it returns one fixed payload).
    const page = await fetchAttachment("s", {
      attachmentId: "att-office-p2",
      mediaType: "image/png",
    });
    expect((page as { data?: string }).data).toBe("aGVsbG8=");
  }, 20_000);

  it("does not emit a tool-image item for office_convert PDF results (D-23c)", async () => {
    const { open, prompt, wait, events } = await harness();
    await open();
    await prompt("office-convert");
    // Measured in the asar: office_convert carries ONE text block naming a
    // temporary file (renderFileContent) — no image blocks, no PDF bytes on
    // the wire — so the text-only result projection is complete and the
    // audit's "PDF byte-window" forward gap does not exist. The tool row
    // completes with its text; no image item follows.
    const call = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.callId === "call-office-conv-1" &&
        event.item.status === "completed",
    );
    if (call.type !== "timeline.item" || call.item.type !== "tool_call") {
      throw new Error("office_convert call missing");
    }
    // The visible detail is the named office card ("Converted document");
    // the temp-file path lives only in the model-facing text.
    expect(
      (call.item.detail as { type?: unknown; label?: unknown }).label,
    ).toBe("Converted document");
    // Give the projection a beat to emit anything it would; assert none is a
    // tool-image item for this call.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(
      events.filter(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "plugin" &&
          event.item.kind === "tool-image" &&
          (event.item.data as { callId?: unknown }).callId === "call-office-conv-1",
      ),
    ).toEqual([]);
  }, 20_000);

  it("preserves the command argument-hint surface (C-04)", async () => {
    const { open, wait } = await harness();
    await open();
    const commands = await wait((event) => event.type === "session.commands");
    if (commands.type !== "session.commands") throw new Error("commands missing");
    const goal = commands.commands.find((command: any) => command.name === "goal");
    const plan = commands.commands.find((command: any) => command.name === "plan");
    const compact = commands.commands.find((command: any) => command.name === "compact");
    // `commands/list` carries input.hint; the provider forwards it as the
    // Paseo argumentHint so the composer shows the argument shape. The popup
    // selects/confirmations are DSH client-plugin territory with no wire
    // channel (measured: dsh-client-ui-commands PopupSelectController), so
    // this hint is the honest maximum the contract can carry.
    expect(goal?.argumentHint).toBe("[<objective>|clear|edit <objective>|pause|resume]");
    expect(plan?.argumentHint).toBe("[off|message]");
    expect(compact?.argumentHint).toBeUndefined();
  }, 20_000);
});

describe("dsh-web provider: Phase 3 schedules (D-07)", () => {
  /** A provider-side schedule verb input (Paseo's union has no schedule case). */
  function scheduleInput(type: string, requestId: string, request?: unknown): ProviderInput {
    return {
      type,
      requestId,
      ...(request === undefined ? {} : { request }),
    } as unknown as ProviderInput;
  }

  it("maps all nine measured schedule verbs onto the wire and completes each request", async () => {
    const { connection, wait, cwd } = await harness();
    const verbs: Array<[string, unknown?]> = [
      ["schedule.catalog"],
      ["schedule.list", { limit: 20, active: true }],
      ["schedule.view", { id: "sched-fake-1" }],
      ["schedule.history", { id: "sched-fake-1", limit: 50 }],
      ["schedule.deliveryLimits"],
      // Deletes the one ended seed row; a nonempty batch announces changed.
      ["schedule.deleteInactive"],
      ["schedule.create", {
        title: "From Paseo",
        prompt: "hello",
        timing: { kind: "after", after_seconds: 60 },
      }],
      ["schedule.edit", { id: "sched-fake-2", action: "update", patch: { active: true } }],
      ["schedule.run", { id: "sched-fake-1" }],
    ];
    for (const [type, request] of verbs) {
      const requestId = `sched-${type}`;
      await connection.send(scheduleInput(type, requestId, request));
      const settled = await wait(
        (event) =>
          "requestId" in event &&
          event.requestId === requestId &&
          (event.type === "request.completed" || event.type === "request.failed"),
      );
      expect(settled.type, `${type} did not complete`).toBe("request.completed");
    }
    // The payloads the provider actually sent, read back from the host record.
    const rows = await recordedRequests(cwd);
    const sent = Object.fromEntries(
      rows
        .filter((row) => String(row.method).startsWith("schedule/"))
        .map((row) => [row.method, row.request]),
    );
    expect(sent["schedule/catalog"]).toEqual({});
    expect(sent["schedule/list"]).toEqual({ limit: 20, active: true });
    expect(sent["schedule/view"]).toEqual({ id: "sched-fake-1" });
    expect(sent["schedule/history"]).toEqual({ id: "sched-fake-1", limit: 50 });
    expect(sent["schedule/deliveryLimits"]).toEqual({});
    expect(sent["schedule/deleteInactive"]).toEqual({});
    expect(sent["schedule/create"]).toEqual({
      title: "From Paseo",
      prompt: "hello",
      timing: { kind: "after", after_seconds: 60 },
    });
    expect(sent["schedule/edit"]).toEqual({
      id: "sched-fake-2",
      action: "update",
      patch: { active: true },
    });
    expect(sent["schedule/run"]).toEqual({ id: "sched-fake-1" });
  });

  it("forwards schedule target.create.workspaceId unchanged and keeps cwd opaque", async () => {
    const { connection, wait, cwd } = await harness();
    const workspaceRequest = {
      title: "Workspace-targeted task",
      prompt: "hello",
      timing: { kind: "after", after_seconds: 60 },
      target: { kind: "new_once", create: { workspaceId: "ws-exact-123" } },
    };
    const cwdRequest = {
      title: "Cwd-targeted task",
      prompt: "hello",
      timing: { kind: "after", after_seconds: 60 },
      target: { kind: "new_once", create: { cwd: "/tmp/ungrouped-dir" } },
    };
    for (const [requestId, request] of [
      ["sched-workspace-id", workspaceRequest],
      ["sched-cwd-opaque", cwdRequest],
    ] as const) {
      await connection.send({
        type: "schedule.create",
        requestId,
        request,
      } as unknown as ProviderInput);
      const settled = await wait(
        (event) =>
          "requestId" in event &&
          event.requestId === requestId &&
          (event.type === "request.completed" || event.type === "request.failed"),
      );
      expect(settled.type).toBe("request.completed");
    }
    const rows = await recordedRequests(cwd);
    const creates = rows.filter((row) => row.method === "schedule/create");
    expect(creates).toHaveLength(2);
    expect(creates[0]?.request).toEqual(workspaceRequest);
    expect((creates[0]?.request as any).target.create.workspaceId).toBe("ws-exact-123");
    expect(creates[1]?.request).toEqual(cwdRequest);
    expect(creates[1]?.request).not.toHaveProperty("target.create.workspaceId");
  });

  it("surfaces wire refusals as request.failed, never as a pretend success", async () => {
    const { connection, wait } = await harness();
    const cases: Array<[string, unknown, string]> = [
      ["schedule.create", { title: "reject me" }, "schedule/input-invalid"],
      [
        "schedule.edit",
        {
          id: "sched-fake-2",
          action: "update",
          patch: { active: true },
          expectedUpdatedAt: "stale",
        },
        "schedule_conflict",
      ],
      ["schedule.edit", { id: "no-such-task", action: "delete" }, "schedule/not-found"],
      ["schedule.run", { id: "sched-fake-4" }, "schedule/target-archived"],
    ];
    for (const [index, [type, request, expectedCode]] of cases.entries()) {
      const requestId = `sched-fail-${String(index)}`;
      await connection.send(scheduleInput(type, requestId, request));
      const settled = await wait(
        (event) =>
          "requestId" in event &&
          event.requestId === requestId &&
          (event.type === "request.completed" || event.type === "request.failed"),
      );
      if (settled.type !== "request.failed") {
        throw new Error(`${type} did not fail (got ${settled.type})`);
      }
      expect(settled.error.code, `${type} code`).toBe(expectedCode);
    }
  });

  it("reflects schedule/changed on open sessions from a fresh catalog read", async () => {
    const { open, request, wait } = await harness();
    await open();
    await request(
      scheduleInput("schedule.create", "sched-create", {
        title: "From Paseo",
        prompt: "hello",
        timing: { kind: "after", after_seconds: 60 },
      }),
    );
    // schedule/changed carries no payload; the notice summarizes the refreshed
    // catalog: four seed rows plus the created one, two of them active.
    const notice = await wait(
      (event) =>
        event.type === "session.notice" && event.notice.title === "DSH schedules changed",
    );
    if (notice.type !== "session.notice") throw new Error("notice missing");
    expect(notice.sessionId).toBe("s");
    expect(notice.notice.severity).toBe("info");
    expect(notice.notice.description).toContain("5 task(s), 2 active");
    expect(notice.notice.description).toMatch(/next fires \d{4}-\d{2}-\d{2}T/);
  });
});

describe("dsh-web provider: Phase 3 terminal panels (D-04)", () => {
  /** A provider-side terminal verb input (Paseo's union has no terminal case). */
  function terminalInput(
    type: string,
    requestId: string,
    fields: { sessionId?: string; request?: unknown } = {},
  ): ProviderInput {
    return {
      type,
      requestId,
      sessionId: fields.sessionId ?? "s",
      ...(fields.request === undefined ? {} : { request: fields.request }),
    } as unknown as ProviderInput;
  }

  it("maps the terminal verbs onto the wire through a create→rename→close lifecycle", async () => {
    const { open, request, wait, cwd } = await harness();
    await open();
    // The full lifecycle: create → rename → close, with list/environment/
    // shells/watch reads around it. Each verb completes; the payloads are read
    // back from the host record and compared against typert.host.js's shapes.
    const verbs: Array<[string, unknown?]> = [
      ["terminal.environment"],
      ["terminal.shells"],
      ["terminal.list"],
      ["terminal.create", { id: "t-1", cols: 100, rows: 30 }],
      ["terminal.rename", { id: "t-1", title: "Build logs" }],
      ["terminal.close", { id: "t-1" }],
      ["terminal.watch"],
    ];
    for (const [type, request_] of verbs) {
      const requestId = `term-${type}`;
      await request(terminalInput(type, requestId, { request: request_ }));
      const settled = await wait(
        (event) =>
          "requestId" in event &&
          event.requestId === requestId &&
          (event.type === "request.completed" || event.type === "request.failed"),
      );
      expect(settled.type, `${type} did not complete`).toBe("request.completed");
    }
    const rows = await recordedRequests(cwd);
    const sent = Object.fromEntries(
      rows
        .filter((row) => String(row.method).startsWith("terminal/"))
        .map((row) => [row.method, row.request]),
    );
    // Agent-scoped verbs carry agentId (typert scope.wire 'agentId');
    // list/watch carry sessionId.
    expect(sent["terminal/environment"]).toEqual({ agentId: "session-fake-1" });
    expect(sent["terminal/shells"]).toEqual({ agentId: "session-fake-1" });
    expect(sent["terminal/list"]).toEqual({ sessionId: "session-fake-1" });
    expect(sent["terminal/create"]).toEqual({
      agentId: "session-fake-1",
      request: { id: "t-1", cols: 100, rows: 30 },
    });
    expect(sent["terminal/rename"]).toEqual({
      agentId: "session-fake-1",
      id: "t-1",
      title: "Build logs",
    });
    expect(sent["terminal/close"]).toEqual({ agentId: "session-fake-1", id: "t-1" });
    expect(sent["terminal/watch"]).toEqual({ sessionId: "session-fake-1" });
  }, 20_000);

  it("surfaces terminal refusals as request.failed with the host's own codes", async () => {
    const { open, request, wait } = await harness();
    await open();
    const cases: Array<[string, unknown | undefined, string]> = [
      ["terminal.create", { id: "reject-me", cols: 80, rows: 24 }, "terminal/limit-reached"],
      ["terminal.close", { id: "no-such" }, "terminal/unavailable"],
      ["terminal.rename", { id: "no-such", title: "x" }, "terminal/unavailable"],
    ];
    for (const [index, [type, request_, expectedCode]] of cases.entries()) {
      const requestId = `term-fail-${String(index)}`;
      await request(terminalInput(type, requestId, { request: request_ }));
      const settled = await wait(
        (event) =>
          "requestId" in event &&
          event.requestId === requestId &&
          (event.type === "request.completed" || event.type === "request.failed"),
      );
      if (settled.type !== "request.failed") {
        throw new Error(`${type} did not fail (got ${settled.type})`);
      }
      expect(settled.error.code, `${type} code`).toBe(expectedCode);
    }
  }, 20_000);

  it("refuses the frame-stream verbs with a named reason instead of opening them", async () => {
    const { open, request, wait, cwd } = await harness();
    await open();
    for (const [index, type] of ["terminal.attach", "terminal.retain"].entries()) {
      const requestId = `term-stream-${String(index)}`;
      await request(terminalInput(type, requestId));
      const settled = await wait(
        (event) =>
          "requestId" in event &&
          event.requestId === requestId &&
          (event.type === "request.completed" || event.type === "request.failed"),
      );
      if (settled.type !== "request.failed") {
        throw new Error(`${type} did not fail (got ${settled.type})`);
      }
      // The provider's own refusal, not a host code: nothing was opened.
      expect(settled.error.code).toBe("TERMINAL_STREAM_UNSUPPORTED");
    }
    // No attach/retain stream was ever opened on the wire.
    const rows = await recordedRequests(cwd);
    expect(rows.filter((row) => /terminal\/(attach|retain)/.test(String(row.method)))).toEqual([]);
  }, 20_000);

  it("reflects terminal state on open sessions from a fresh list read and the watch stream", async () => {
    const { open, request, wait } = await harness();
    await open();
    // A mutating verb reflects the set: the create notice names the new row.
    await request(
      terminalInput("terminal.create", "term-reflect-create", {
        request: { id: "t-2", cols: 80, rows: 24 },
      }),
    );
    const created = await wait(
      (event) =>
        event.type === "session.notice" && event.notice.title === "DSH terminals changed",
    );
    if (created.type !== "session.notice") throw new Error("notice missing");
    expect(created.sessionId).toBe("s");
    expect(created.notice.severity).toBe("info");
    expect(created.notice.description).toContain("1 terminal(s), 1 running");
    expect(created.notice.description).toContain("Terminal t-2 (running)");
    // The watch verb reflects through its own stream read.
    await request(terminalInput("terminal.watch", "term-reflect-watch"));
    const watched = await wait(
      (event) => event.type === "session.notice" && event.notice.title === "DSH terminals",
    );
    if (watched.type !== "session.notice") throw new Error("notice missing");
    expect(watched.notice.description).toContain("1 terminal(s), 1 running");
    // Closing it reflects the empty set.
    await request(
      terminalInput("terminal.close", "term-reflect-close", { request: { id: "t-2" } }),
    );
    const closed = await wait(
      (event) =>
        event.type === "session.notice" &&
        event.notice.title === "DSH terminals changed" &&
        event.notice.description?.startsWith("0 terminal(s)"),
    );
    if (closed.type !== "session.notice") throw new Error("notice missing");
    expect(closed.notice.description).toBe("0 terminal(s), 0 running");
  }, 20_000);

  it("refuses a terminal verb for an unknown session instead of guessing an agent", async () => {
    const { request, wait } = await harness();
    await request(
      terminalInput("terminal.environment", "term-unknown-session", { sessionId: "nope" }),
    );
    const settled = await wait(
      (event) =>
        "requestId" in event &&
        event.requestId === "term-unknown-session" &&
        (event.type === "request.completed" || event.type === "request.failed"),
    );
    if (settled.type !== "request.failed") throw new Error("did not fail");
    expect(settled.error.code).toBe("UNKNOWN_SESSION");
  }, 20_000);
});

describe("dsh-web provider: the provider-owned inbound seam (D-04/D-07)", () => {
  /**
   * The eighteen schedule.* and terminal.* verbs have no case in Paseo's
   * ProviderInput union (dist/server/provider.d.ts L221-L278), so the provider
   * declares and enforces their payloads itself (server/internal/inbound.ts).
   * These tests prove the guard is wired into dispatch() — a unit test on the
   * module cannot see a missing call site — and that a malformed payload is
   * refused by name instead of reaching the wire as an undefined argument.
   */
  function seamInput(
    type: string,
    requestId: string,
    fields: Record<string, unknown> = {},
  ): ProviderInput {
    return { type, requestId, ...fields } as unknown as ProviderInput;
  }

  /** The terminal verbs only resolve through an open session. */
  const SESSION = "s";

  async function settle(
    connection: ProviderConnection,
    wait: (predicate: (event: TestEvent) => boolean) => Promise<TestEvent>,
    input: ProviderInput,
  ) {
    await connection.send(input);
    if (!("requestId" in input)) throw new Error("seam inputs always carry a requestId");
    return wait(
      (event) =>
        "requestId" in event &&
        event.requestId === input.requestId &&
        (event.type === "request.completed" || event.type === "request.failed"),
    );
  }

  it("names the offending field on every verb shape instead of letting it reach the wire", async () => {
    const { connection, open, wait, cwd } = await harness();
    await open();
    const before = (await recordedRequests(cwd)).length;
    // One case per declared shape, each a field rename a drifting daemon would
    // actually make: the forwarded object, the id lifted out of it, and the
    // session-scoped field whose absence used to surface as UNKNOWN_SESSION.
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["schedule.view", { params: { id: "sched-fake-1" } }, "request"],
      ["terminal.close", { sessionId: SESSION, request: { terminalId: "t-1" } }, "request.id"],
      ["terminal.environment", { paseoSessionId: SESSION }, "sessionId"],
    ];
    for (const [index, [type, fields, field]] of cases.entries()) {
      const input = { type, requestId: `seam-bad-${String(index)}`, ...fields } as unknown as ProviderInput;
      const settled = await settle(connection, wait, input);
      if (settled.type !== "request.failed") {
        throw new Error(`${type} was not refused (got ${settled.type})`);
      }
      expect(settled.error.code, type).toBe("INBOUND_INVALID");
      expect(settled.error.message, type).toContain(type);
      expect(settled.error.message, type).toContain(field);
    }
    // Nothing was sent: the guard runs before the host call, so a malformed
    // payload cannot half-apply on the host (an undefined id would have closed
    // the wrong terminal, or none, with no message naming the field).
    expect((await recordedRequests(cwd)).length).toBe(before);
  });

  it("records a refusal Paseo cannot be told about instead of dropping it", async () => {
    const { connection, open } = await harness();
    await open();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // No requestId at all: the connection has no address to report a failure
      // to (provider.ts:1085), so the seam refusal would otherwise disappear.
      await connection.send({
        type: "terminal.list",
        sessionId: SESSION,
      } as unknown as ProviderInput);
      const deadline = Date.now() + 5_000;
      while (!logged.mock.calls.some((call) => String(call[0]).includes("terminal.list"))) {
        if (Date.now() > deadline) throw new Error("the unaddressable refusal was dropped");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      logged.mockRestore();
    }
  }, 20_000);

  it("does not preempt a handler's own refusal, and still completes a well-formed call", async () => {
    const { connection, open, wait } = await harness();
    await open();
    // A well-formed frame-stream verb reaches the handler's own named refusal:
    // the guard has nothing to say about a payload it accepts.
    const attach = await settle(connection, wait, seamInput("terminal.attach", "seam-attach", { sessionId: SESSION }));
    if (attach.type !== "request.failed") throw new Error("terminal.attach did not refuse");
    expect(attach.error.code).toBe("TERMINAL_STREAM_UNSUPPORTED");
    // And a well-formed read still completes end to end.
    const listed = await settle(connection, wait, seamInput("terminal.list", "seam-list", { sessionId: SESSION }));
    expect(listed.type).toBe("request.completed");
    const catalog = await settle(connection, wait, seamInput("schedule.catalog", "seam-catalog"));
    expect(catalog.type).toBe("request.completed");
  }, 20_000);
});

describe("dsh-web provider: Phase 3 background jobs (D-03)", () => {
  /** The job card (synthesized background_job tool_call) for one registry id. */
  function jobItems(events: TestEvent[], jobId: string) {
    return events.filter(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.id === `job-${jobId}`,
    );
  }

  it("reflects a registered→settled lifecycle onto the timeline", async () => {
    const h = await harness();
    await h.open();
    await h.prompt("please background-job-auto");
    const running = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.name === "background_job" &&
        event.item.status === "running",
    );
    if (running.type !== "timeline.item" || running.item.type !== "tool_call")
      throw new Error("wrong event");
    expect(running.item.detail).toMatchObject({ type: "plain_text", label: "Background job" });
    const settled = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.name === "background_job" &&
        event.item.status === "completed",
    );
    if (settled.type !== "timeline.item" || settled.item.type !== "tool_call")
      throw new Error("wrong event");
    // The settled card carries the host's terminal reason.
    expect(JSON.stringify(settled.item.detail)).toContain("exit code: 0");
    expect(settled.item.error).toBeNull();
  }, 20_000);

  it("seeds live jobs from job/list at attach (FAKE_PREEXISTING_JOB)", async () => {
    const h = await harness({ env: { FAKE_PREEXISTING_JOB: "1" } });
    await h.open();
    const card = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.name === "background_job" &&
        event.item.status === "running",
    );
    if (card.type !== "timeline.item" || card.item.type !== "tool_call")
      throw new Error("wrong event");
    expect(JSON.stringify(card.item.detail)).toContain("pre-existing monitor");
    const requests = await recordedRequests(h.cwd);
    expect(requests.some((r) => r.method === "job/list")).toBe(true);
  }, 20_000);

  it("follows a live job (job/follow) and settles the card from the status backstop", async () => {
    const h = await harness();
    await h.open();
    await h.prompt("please background-job-cryptic");
    const running = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.name === "background_job" &&
        event.item.status === "running",
    );
    if (running.type !== "timeline.item" || running.item.type !== "tool_call")
      throw new Error("wrong event");
    const jobId = running.item.id.slice("job-".length);
    // No job/settled event is broadcast for the cryptic job; only its
    // job/follow status frame terminates it.
    const settled = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.id === `job-${jobId}` &&
        event.item.status === "completed",
    );
    if (settled.type !== "timeline.item" || settled.item.type !== "tool_call")
      throw new Error("wrong event");
    expect(JSON.stringify(settled.item.detail)).toContain("exit code: 0");
    const requests = await recordedRequests(h.cwd);
    expect(requests.some((r) => r.method === "job/follow" && r.jobId === jobId)).toBe(true);
  }, 20_000);

  it("raises no permission request for any background job, however long it runs", async () => {
    // The notification-flood regression test (2026-11-18): job Stop affordances
    // used to ride the permission plane — one "Agent needs permission"
    // notification per live job on every Paseo client. Jobs are timeline-only
    // now: both a quick job and one that never settles must produce zero
    // session.permission events.
    const h = await harness();
    await h.open();
    await h.prompt("please background-job-auto and please background-job-sticky");
    await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.name === "background_job" &&
        event.item.status === "completed",
    );
    const stickyRunning = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.name === "background_job" &&
        event.item.status === "running",
    );
    if (stickyRunning.type !== "timeline.item" || stickyRunning.item.type !== "tool_call")
      throw new Error("wrong event");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(
      h.events.filter((event) => event.type === "session.permission"),
    ).toHaveLength(0);
  }, 20_000);

  it("keeps the job card alive after the session that seeded it closes", async () => {
    // The timeline card is the only job surface now; a closed session must not
    // leave a dangling permission behind (there is none to leave) and the
    // settled event still finalizes the card.
    const h = await harness();
    await h.open();
    await h.prompt("please background-job-auto");
    await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.name === "background_job" &&
        event.item.status === "completed",
    );
    expect(
      h.events.filter((event) => event.type === "session.permission"),
    ).toHaveLength(0);
  }, 20_000);
});

describe("dsh-web provider: forge projection fallback (PR #39 follow-up)", () => {
  /** Distinct forge-record item ids per (provider session, binding url). */
  function forgeRowsByUrl(events: TestEvent[]): Map<string, Set<string>> {
    const rows = new Map<string, Set<string>>();
    for (const event of events) {
      if (event.type !== "timeline.item" || event.item.type !== "plugin") continue;
      if (event.item.kind !== "forge-record") continue;
      const url = (event.item.data as { url?: unknown }).url;
      if (typeof url !== "string") continue;
      const key = event.sessionId + " " + url;
      const ids = rows.get(key) ?? new Set<string>();
      ids.add(event.item.id);
      rows.set(key, ids);
    }
    return rows;
  }

  it("surfaces a projection-only binding as a forge-record item (the measured gap)", async () => {
    const h = await harness();
    await h.open();
    await h.prompt("forge-projection");
    const fallback = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "forge-record" &&
        (event.item.data as { recordType?: string }).recordType ===
          "plugin:forge-session/binding",
    );
    if (fallback.type !== "timeline.item" || fallback.item.type !== "plugin") {
      throw new Error("fallback row missing");
    }
    expect(fallback.item.data).toEqual({
      recordType: "plugin:forge-session/binding",
      url: "https://github.com/example/repo/pull/12569",
      origin: "referenced",
    });
    // The projection carries no event seq, so the row keys on the binding url.
    expect(fallback.item.id).toBe("forge-record-binding-https://github.com/example/repo/pull/12569");
  }, 20000);

  it("never duplicates a binding: record-covered urls stay silent, late records upgrade the fallback row", async () => {
    const h = await harness();
    await h.open();
    // Fallback row first, then the record for the same url: one row, upgraded
    // in place to the verbatim record payload, keyed on the binding id.
    await h.prompt("forge-late-record");
    await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "forge-record" &&
        (event.item.data as { action?: string }).action === "reference",
    );
    // A record-covered binding plus a projection-only one: exactly the second
    // surfaces from the fallback.
    await h.prompt("forge-mixed");
    await new Promise((resolve) => setTimeout(resolve, 250));
    let rows = forgeRowsByUrl(h.events);
    // The record arrived live before the projection frame, so its row keeps
    // the seq-keyed record id; the fallback must not add a second one.
    expect(rows.get("s " + "https://github.com/example/repo/pull/42")).toEqual(
      new Set([expect.stringMatching(new RegExp("^forge-record-[0-9]+$"))]),
    );
    expect(rows.get("s " + "https://github.com/example/repo/pull/43")).toEqual(new Set(["forge-record-binding-https://github.com/example/repo/pull/43"]));
    expect(rows.get("s " + "https://github.com/example/plugin/pull/40")).toEqual(new Set(["forge-record-binding-https://github.com/example/plugin/pull/40"]));

    // Reopen with replay: the snapshot adopts the projection BEFORE the log
    // replays, and the record arriving for the already-adopted binding must
    // upgrade that row instead of duplicating it.
    await h.request({
      type: "session.open",
      requestId: "forge-reopen-1",
      sessionId: "reopened-forge",
      history: "replay",
      config: { cwd: h.cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      persistence: { version: 1, data: { sessionId: "session-fake-1" } },
    });
    await h.wait((event) => event.type === "session.opened" && event.sessionId === "reopened-forge");
    await new Promise((resolve) => setTimeout(resolve, 250));
    rows = forgeRowsByUrl(h.events);
    // Per provider session: exactly one row per binding url.
    for (const [key, ids] of rows) {
      expect(ids.size, key).toBe(1);
    }
    // The upgraded row carries the verbatim record payload under the binding id.
    const upgraded = h.events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.id === "forge-record-binding-https://github.com/example/plugin/pull/40" &&
        (event.item.data as { action?: string }).action === "reference",
    );
    if (upgraded === undefined || upgraded.type !== "timeline.item" || upgraded.item.type !== "plugin") {
      throw new Error("upgraded row missing");
    }
    expect(upgraded.item.data).toEqual({
      recordType: "plugin:forge-session/binding",
      action: "reference",
      url: "https://github.com/example/plugin/pull/40",
    });
  }, 20000);
});

describe("dsh-web provider: Phase 3b records (D-23d/D-23e)", () => {
  it("renders forge plugin records as forge-record plugin items (D-23d)", async () => {
    const h = await harness();
    await h.open();
    await h.prompt("forge-record");
    // The measured wire truth: the records are ignorable `plugin:`-named
    // events on session/follow (dsh-api-session-controller session-wire-event
    // admits the envelope; the optional forge bundle must be enabled for any
    // to exist). The provider adopts each payload verbatim into one row.
    const binding = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "forge-record" &&
        (event.item.data as { recordType?: string }).recordType ===
          "plugin:forge-session/binding",
    );
    if (binding.type !== "timeline.item" || binding.item.type !== "plugin") {
      throw new Error("binding record missing");
    }
    expect(binding.item.data).toEqual({
      recordType: "plugin:forge-session/binding",
      action: "created",
      url: "https://github.com/example/plugin/pull/27",
    });
    const worktree = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "forge-record" &&
        (event.item.data as { recordType?: string }).recordType ===
          "plugin:client-ui-forge/worktree",
    );
    if (worktree.type !== "timeline.item" || worktree.item.type !== "plugin") {
      throw new Error("worktree record missing");
    }
    expect(worktree.item.data).toEqual({
      recordType: "plugin:client-ui-forge/worktree",
      action: "created",
      worktree: {
        path: "/tmp/fake-checkout/phase-3b-records",
        branch: "phase-3b-records",
        from: "main",
        baseCommit: "4263d81",
        repositoryRoot: "/tmp/fake-checkout",
      },
    });
    // Replay-safe ids: keyed on the durable event seq, so a re-opened session
    // upserts the same rows instead of duplicating them.
    expect(binding.item.id).toMatch(/^forge-record-\d+$/);
    expect(worktree.item.id).toMatch(/^forge-record-\d+$/);
    expect(worktree.item.id).not.toBe(binding.item.id);
  }, 20_000);

  it("explains cua calls and carries their screenshot through the D-24 path (D-23e)", async () => {
    const h = await harness();
    await h.open();
    await h.prompt("cua-call");
    // The tool row renders with the asar-measured op label, not the generic
    // unknown fallback.
    const call = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.callId === "call-cua-1" &&
        event.item.status === "completed",
    );
    if (call.type !== "timeline.item" || call.item.type !== "tool_call") {
      throw new Error("cua tool call missing");
    }
    expect(call.item.detail).toEqual({
      type: "plain_text",
      label: "Captured screenshot",
      text: "app-1",
      icon: "eye",
    });
    // The screenshot image block rides the merged D-24 forwarding path
    // (projectToolResult → toolImageItem), so a renderer can fetch the bytes.
    const image = await h.wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "tool-image",
    );
    if (image.type !== "timeline.item" || image.item.type !== "plugin") {
      throw new Error("tool-image item missing");
    }
    expect(image.item.id).toBe("tool-image-call-cua-1");
    expect(image.item.data).toEqual({
      dshSessionId: "session-fake-1",
      callId: "call-cua-1",
      tool: "cua",
      images: [
        {
          attachmentId: "att-cua-1",
          mediaType: "image/png",
          bytes: 11,
          width: 4,
          height: 4,
          name: "cua-shot.png",
        },
      ],
    });
  }, 20_000);
});

describe("dsh-web provider: D-23a follow-up — team wire events surfaced", () => {
  const noticeIds = (events: TestEvent[]): string[] =>
    events
      .filter((event) => event.type === "session.notice")
      .map((event) => (event as { notice: { id: string } }).notice.id);

  it("notifies once per member phase, task revision and queued message; delivered stays silent", async () => {
    const { open, prompt, wait, events } = await harness();
    await open();
    await prompt("team-events");
    await wait(
      (event) =>
        event.type === "session.notice" &&
        (event as { notice: { id: string } }).notice.id === "team-message-message:msg-1",
    );
    // The fake host broadcasts every shape twice; the second round must be
    // silent (dedup on member phase / task revision / message id).
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(noticeIds(events)).toEqual([
      "team-member-member:sess-member-1:active",
      "team-task-task:task-1:3",
      "team-message-message:msg-1",
    ]);
  }, 20_000);
});

/**
 * Paseo's per-agent model choice has no create-time channel (session/create
 * carries no model), so the provider must push it with session/selectModel. Before
 * this existed, a session opened on the composed profile's agent-default-model and
 * silently ran a different model than the one Paseo recorded for the agent —
 * measured 2026-11-29 across live sessions.
 */
describe("requested model reaches the session", () => {
  it("pushes config.model before the first turn and echoes it back", async () => {
    const { open, events, cwd } = await harness();
    await open("s", undefined, { model: "gateway/glm-5.3-flash", thinkingOption: "high" });
    const requests = await recordedRequests(cwd);
    const select = requests.find((entry: any) => entry.method === "session/selectModel");
    expect(select).toBeDefined();
    expect(select?.request).toMatchObject({
      provider: "gateway",
      model: "glm-5.3-flash",
      reasoningEffort: "high",
    });
    // The host's own default is a DIFFERENT model, so the push is what makes the
    // echo agree with the request; if the push were skipped this would read the
    // fake host's fake-provider/fake-model.
    const echo = events.find((event) => event.type === "session.config");
    expect(echo).toBeDefined();
    if (echo?.type !== "session.config") throw new Error("no config echo");
    expect(echo.config.model).toBe("gateway/glm-5.3-flash");
  });

  it("leaves the host default alone when Paseo names no model", async () => {
    const { open, cwd } = await harness();
    await open("s");
    const requests = await recordedRequests(cwd);
    expect(requests.some((entry: any) => entry.method === "session/selectModel")).toBe(false);
  });
});

/**
 * The host documents session/selectModel as selecting a Session-local model "after
 * explicitly resuming the Session". A session this open just created has not been
 * resumed, and in that state the selection is accepted without error while the turn
 * keeps the composed profile default (measured 2026-11-29). The open must resume
 * first, and must still open if the host has no such verb.
 */
describe("model selection goes through session/selectModel alone", () => {
  it("sends session/selectModel and no session/resume", async () => {
    const { open, cwd } = await harness();
    await open("s", undefined, { model: "gateway/deepseek-v4.1-flash", thinkingOption: "high" });
    const requests = await recordedRequests(cwd);
    const methods = requests.map((entry: any) => entry.method);
    // A method the host does not serve must not be attempted at all.
    expect(methods).not.toContain("session/resume");
    const selectAt = methods.indexOf("session/selectModel");
    expect(selectAt).toBeGreaterThanOrEqual(0);
    expect(requests[selectAt]?.request).toMatchObject({
      provider: "gateway",
      model: "deepseek-v4.1-flash",
      reasoningEffort: "high",
    });
  });
});

describe("dsh-web provider: the boot-time contract line (PC-17) and the frames contract (PC-18)", () => {
  /**
   * PC-17: the line lands at host start, not at plugin load, so a Paseo change
   * that renames a verb or a field is visible in the log of every agent boot
   * rather than discovered as a feature that half-works.
   */
  it("states the inbound contract once, when the provider's host comes up", async () => {
    const logged: string[] = [];
    const warned: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map((arg) => String(arg)).join(" "));
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.map((arg) => String(arg)).join(" "));
    });
    let line = "";
    try {
      const { request } = await harness();
      // The eager warm already booted the host; the catalog request joins that
      // same single-flight boot, so when it answers the line has been written.
      await request({ type: "catalog", requestId: "boot-line-catalog" });
      const lines = logged.filter((entry: any) => entry.includes("inbound contract"));
      expect(lines).toHaveLength(1);
      line = lines[0] ?? "";
      // The text and the numbers come from the declaration (internal/inbound.ts);
      // this test only proves the wiring and the shape of one line.
      expect(line).toContain("31 verbs");
      expect(line).toContain("13 declared by @getpaseo/plugin");
      expect(line).toContain("18 provider-owned");
      expect(line).toContain(`written against @getpaseo/plugin ${INBOUND_CONTRACT_PLUGIN_VERSION}`);
      expect(line.split("\n")).toHaveLength(1);
      // The installed copy matches the contract here, so this is the info line.
      expect(warned.filter((entry: any) => entry.includes("inbound contract"))).toHaveLength(0);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
    // Printed after the spies are gone: this is the real boot line, in the log.
    console.log(`BOOT LINE: ${line}`);
  }, 20_000);

  /**
   * PC-18: the declaration is checked against production, not against a fixture
   * of itself — a card item whose identity moved fails here even when every
   * hand-written probe still passes.
   */
  it("validates the action card it actually emits against the declared frame", async () => {
    const { open, prompt, wait } = await harness();
    await open();
    await prompt("propose-card");
    const card = await wait(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "dsh-action-card",
    );
    if (card.type !== "timeline.item" || card.item.type !== "plugin") {
      throw new Error("card item missing");
    }
    expect(frameIssues(ACTION_CARD_ITEM_DATA, card.item.data)).toEqual([]);
    expect((card.item.data as { cardId?: unknown }).cardId).toBe("assistant-1-1");
    // The kind it renders by is a declared one, or Paseo resolves no renderer.
    expect(EMITTED_FRAMES.some((contract) => contract.kind === card.item.kind)).toBe(true);
  }, 20_000);
});
