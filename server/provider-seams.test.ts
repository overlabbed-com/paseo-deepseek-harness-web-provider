import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROVIDER_CAPABILITIES,
  ProviderEventSchema,
  type ProviderConnection,
  type ProviderInput,
  type ProviderLaunch,
} from "@getpaseo/plugin/server/provider";
import { createDshWebProvider } from "./provider.js";

const fake = fileURLToPath(new URL("../test/fake-host.mjs", import.meta.url));
const temporary: string[] = [];
const connections: ProviderConnection[] = [];

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(
    temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

type TestEvent = Record<string, any>;

async function recordedRequests(home: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(home, "fake-requests.jsonl"), "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function connect(env: Record<string, string> = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-provider-seams-"));
  temporary.push(cwd);
  const provider = createDshWebProvider({ dataDir: path.join(cwd, "plugin-data") });
  const launch: ProviderLaunch = {
    command: process.execPath,
    args: [fake],
    env: { DSH_HOME: cwd, ...env },
  };
  const connection = await provider.connect({
    versions: [1],
    capabilities: PROVIDER_CAPABILITIES,
    launch,
  });
  connections.push(connection);
  const events: TestEvent[] = [];
  connection.onEvent((event) => {
    ProviderEventSchema.parse(event);
    events.push(event as unknown as TestEvent);
  });

  async function wait(predicate: (event: TestEvent) => boolean, timeoutMs = 10_000): Promise<TestEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = events.find(predicate);
      if (found !== undefined) return found;
      if (Date.now() > deadline) {
        throw new Error(`timed out; saw ${events.map((event) => event.type).join(", ")}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function send(input: ProviderInput): Promise<void> {
    await connection.send(input);
  }

  async function open(sessionId = "s"): Promise<void> {
    await send({
      type: "session.open",
      requestId: `open-${sessionId}`,
      sessionId,
      history: "skip",
      config: {
        cwd,
        env: {},
        settings: {},
        mcpServers: {},
        persist: true,
      },
    });
    await wait((event) => event.type === "session.ready" && event.sessionId === sessionId);
  }

  return { provider, connection, events, cwd, wait, send, open };
}

describe("Paseo 0.23.3 provider seams", () => {
  it("registers the instance hooks and their settings fields", () => {
    const provider = createDshWebProvider();
    expect(provider.command).toHaveLength(1);
    expect(provider.instance?.instanceSettings?.fields.map((field) => field.key)).toEqual([
      "dshHome",
      "defaultProfile",
      "isolation",
    ]);
    expect(typeof provider.instance?.resolveInstance).toBe("function");
    expect(provider.instance?.prepareInstance).toBeUndefined();
    expect(provider.instance?.signInCommand).toBeUndefined();
  });

  it("boots the host with the instance's default profile and isolation", async () => {
    const { cwd, send, wait } = await connect({
      PASEO_DSH_PROFILE: "rescue",
      PASEO_DSH_ISOLATE: "off",
    });
    await send({ type: "catalog", requestId: "catalog-instance-defaults" });
    await wait((event) => event.type === "catalog");
    const argvRows = (await recordedRequests(cwd)).filter((row) => row["method"] === "host-argv");
    const argv = (argvRows.at(-1)?.["argv"] ?? []) as string[];
    expect(argv[argv.indexOf("--profile") + 1]).toBe("rescue");
    expect(argv).not.toContain("--patch");
    expect(argvRows.at(-1)?.["pluginDataDir"]).toBe(path.join(cwd, "plugin-data"));
  });

  it("lets a session's providerOptions profile override the instance default", async () => {
    const { cwd, send, wait } = await connect({ PASEO_DSH_PROFILE: "rescue" });
    await send({ type: "catalog", requestId: "catalog-before-override" });
    await wait((event) => event.type === "catalog");
    await send({
      type: "session.open",
      requestId: "open-profile-override",
      sessionId: "s",
      history: "skip",
      config: {
        cwd,
        env: {},
        settings: {},
        providerOptions: { profile: "web" },
        mcpServers: {},
        persist: true,
      },
    });
    await wait((event) => event.type === "session.ready" && event.sessionId === "s");
    const argvRows = (await recordedRequests(cwd)).filter((row) => row["method"] === "host-argv");
    const profiles = argvRows.map((row) => {
      const argv = row["argv"] as string[];
      return argv[argv.indexOf("--profile") + 1];
    });
    expect(profiles).toContain("rescue");
    expect(profiles.at(-1)).toBe("web");
  });

  it("settles configure before the answer and applies the preset after Allow", async () => {
    const { cwd, connection, events, send, wait, open } = await connect();
    await open();
    const before = (await recordedRequests(cwd)).filter(
      (row) => row["method"] === "permissionPresets/set",
    ).length;
    await send({
      type: "session.configure",
      requestId: "configure-ack-allow",
      sessionId: "s",
      changes: { providerOptions: { permission_preset: "danger-full-access" } },
    });
    // The configure request settles while the card is still open, so Paseo's
    // agent lifecycle lock cannot hold a send or close behind it.
    await wait(
      (event) => event.type === "request.completed" && event.requestId === "configure-ack-allow",
    );
    const request = await wait((event) => event.type === "session.permission");
    expect(request.request.kind).toBe("mode");
    expect(
      (await recordedRequests(cwd)).filter((row) => row["method"] === "permissionPresets/set")
        .length,
    ).toBe(before);
    expect(
      events.findLast((event) => event.type === "session.config")?.config.providerOptions
        .permission_preset,
    ).toBe("workspace-write");
    await connection.send({
      type: "session.permission",
      sessionId: "s",
      permissionId: request.request.id,
      response: { behavior: "allow" },
    });
    await wait(
      (event) =>
        event.type === "session.config" &&
        event.config.providerOptions.permission_preset === "danger-full-access",
    );
    const rows = await recordedRequests(cwd);
    expect(
      rows.filter((row) => row["method"] === "permissionPresets/set").length,
    ).toBe(before + 1);
    expect(
      rows.filter((row) => row["method"] === "permissionPresets/set"),
    ).toMatchObject([{ preset: "danger-full-access" }]);
    expect(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === request.request.id,
      ),
    ).toBe(true);
    expect(
      events.findLast((event) => event.type === "session.config")?.config.providerOptions
        .permission_preset,
    ).toBe("danger-full-access");
  });

  it("never writes DSH when the acknowledgement is denied", async () => {
    const { cwd, connection, send, wait, open } = await connect();
    await open();
    await send({
      type: "session.configure",
      requestId: "configure-ack-deny",
      sessionId: "s",
      changes: { providerOptions: { permission_preset: "danger-full-access" } },
    });
    await wait(
      (event) => event.type === "request.completed" && event.requestId === "configure-ack-deny",
    );
    const request = await wait((event) => event.type === "session.permission");
    await connection.send({
      type: "session.permission",
      sessionId: "s",
      permissionId: request.request.id,
      response: { behavior: "deny", message: "not now" },
    });
    await wait(
      (event) =>
        event.type === "session.permission_resolved" &&
        event.permissionId === request.request.id,
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      (await recordedRequests(cwd)).some((row) => row["method"] === "permissionPresets/set"),
    ).toBe(false);
  });

  it("cancels a pending acknowledgement when a prompt clears pending permissions", async () => {
    const { cwd, send, wait, open } = await connect();
    await open();
    await send({
      type: "session.configure",
      requestId: "configure-ack-clear",
      sessionId: "s",
      changes: { providerOptions: { permission_preset: "danger-full-access" } },
    });
    await wait(
      (event) => event.type === "request.completed" && event.requestId === "configure-ack-clear",
    );
    const request = await wait((event) => event.type === "session.permission");
    const promptId = "prompt-clears-ack";
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: promptId,
        delivery: "auto",
        clearPendingPermissions: true,
        input: { type: "message", content: [{ type: "text", text: "go on" }] },
      },
    });
    await wait(
      (event) =>
        event.type === "session.permission_resolved" &&
        event.permissionId === request.request.id,
    );
    await wait(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === promptId,
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      (await recordedRequests(cwd)).some((row) => row["method"] === "permissionPresets/set"),
    ).toBe(false);
  });

  it("cancels a pending acknowledgement on session close and ignores a late Allow", async () => {
    const { cwd, connection, events, send, wait, open } = await connect();
    await open();
    await send({
      type: "session.configure",
      requestId: "configure-ack-close",
      sessionId: "s",
      changes: { providerOptions: { permission_preset: "auto" } },
    });
    await wait(
      (event) => event.type === "request.completed" && event.requestId === "configure-ack-close",
    );
    const request = await wait((event) => event.type === "session.permission");
    await send({ type: "session.close", requestId: "close-ack", sessionId: "s" });
    await wait(
      (event) =>
        event.type === "session.permission_resolved" &&
        event.permissionId === request.request.id,
    );
    await connection.send({
      type: "session.permission",
      sessionId: "s",
      permissionId: request.request.id,
      response: { behavior: "allow" },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      (await recordedRequests(cwd)).some((row) => row["method"] === "permissionPresets/set"),
    ).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "session.config" &&
          event.config.providerOptions.permission_preset === "auto",
      ),
    ).toBe(false);
  });

  it("honors clearPendingPermissions that arrives before a queued configure raises its card", async () => {
    const { cwd, events, send, wait, open } = await connect({
      DSH_FAKE_DELAY_ENDPOINTS: "permissionPresets/catalog:600",
    });
    await open();
    await send({
      type: "session.configure",
      requestId: "configure-clear-before-card",
      sessionId: "s",
      changes: { providerOptions: { permission_preset: "danger-full-access" } },
    });
    const promptId = "prompt-clear-before-card";
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: promptId,
        delivery: "auto",
        clearPendingPermissions: true,
        input: { type: "message", content: [{ type: "text", text: "go on" }] },
      },
    });
    const failed = await wait(
      (event) =>
        event.type === "request.failed" && event.requestId === "configure-clear-before-card",
    );
    expect(failed.error.code).toBe("PERMISSION_ACKNOWLEDGEMENT_DECLINED");
    await wait(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === promptId,
    );
    expect(events.some((event) => event.type === "session.permission")).toBe(false);
    expect(
      (await recordedRequests(cwd)).some((row) => row["method"] === "permissionPresets/set"),
    ).toBe(false);
  });

  it("logs admitted true, false and unreported while keeping the turn receipt", async () => {
    const { send, wait, open } = await connect();
    await open();
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    try {
      for (const [marker, expected] of [
        ["admitted-true", "true"],
        ["admitted-false", "false"],
        ["no-admission-marker", "unreported"],
      ] as const) {
        const clientMessageId = `prompt-${marker}`;
        await send({
          type: "session.prompt",
          sessionId: "s",
          prompt: {
            clientMessageId,
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: marker }] },
          },
        });
        const result = await wait(
          (event) =>
            event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
        );
        expect(result.result.type).toBe("turn");
        expect(logs.some((line) => line.includes(`admitted=${expected}`))).toBe(true);
      }
    } finally {
      spy.mockRestore();
    }
  });
});
