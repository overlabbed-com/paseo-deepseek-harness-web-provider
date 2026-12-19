import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  PROVIDER_CAPABILITIES,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
} from "@getpaseo/plugin/server/provider";
import { createDshWebProvider } from "./provider.js";
import {
  TerminalBuffer,
  openAttachCount,
  registerTerminalPanelHandlers,
} from "./terminal-panel.js";

const fake = fileURLToPath(new URL("../test/fake-host.mjs", import.meta.url));
const provider = createDshWebProvider();
const temporary: string[] = [];
const connections: { close(): Promise<void> }[] = [];

/**
 * The terminal-panel handlers, registered against a stub server context so the
 * tests press them exactly the way the daemon does — through the contracts in
 * shared/terminal-panel.ts, against the provider's real DshHost connection.
 */
type Handler = (input: never) => Promise<unknown>;
const handlers = new Map<string, Handler>();
const stopPanel = registerTerminalPanelHandlers({
  handle: (contract: { name: string }, handler: Handler) => {
    handlers.set(contract.name, handler as Handler);
  },
} as unknown as PluginServerContext);

async function call<R>(name: string, input: unknown): Promise<R> {
  const handler = handlers.get(name);
  if (handler === undefined) throw new Error(`handler ${name} not registered`);
  // An async body turns the synchronous handlers' throws (snapshot, send,
  // close) into rejections, so `.rejects` assertions see a rejected promise.
  return (await handler(input as never)) as R;
}

afterEach(async () => {
  // Idempotent: drops any attach a failed test left behind, so the next test's
  // open() cannot reuse a stream whose fake host is already gone.
  stopPanel();
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(
    temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeout = 10_000,
): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function recordedRequests(home: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(home, "fake-requests.jsonl"), "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Boots one provider connection over the fake host and opens one session. */
async function harness(): Promise<{
  home: string;
  connection: { send(input: ProviderInput): Promise<void>; close(): Promise<void> };
}> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-panel-test-"));
  temporary.push(cwd);
  const launch: ProviderLaunch = {
    command: process.execPath,
    args: [fake],
    env: { DSH_HOME: cwd },
  };
  const connection = await provider.connect({
    versions: [1],
    capabilities: PROVIDER_CAPABILITIES,
    launch,
  });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const requestId = `open-${String(events.length)}`;
  await connection.send({
    type: "session.open",
    requestId,
    sessionId: "s",
    history: "skip",
    config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
  } satisfies ProviderInput);
  await waitFor(
    () => events.some((event) => event.type === "session.ready"),
    "session.ready",
  );
  return { home: cwd, connection };
}

describe("TerminalBuffer", () => {
  it("appends within the cap and reports not-truncated", () => {
    const buffer = new TerminalBuffer();
    buffer.append("hello ");
    buffer.append("world");
    expect(buffer.snapshot()).toEqual({ text: "hello world", truncated: false });
  });

  it("drops the oldest bytes past 64 KiB and sticks truncated", () => {
    const buffer = new TerminalBuffer();
    buffer.append("x".repeat(64 * 1024));
    expect(buffer.snapshot().truncated).toBe(false);
    buffer.append("y".repeat(10));
    const snap = buffer.snapshot();
    expect(snap.truncated).toBe(true);
    expect(snap.text.length).toBe(64 * 1024);
    expect(snap.text.endsWith("y".repeat(10))).toBe(true);
    expect(snap.text.startsWith("x")).toBe(true);
  });

  it("replaces content on a fresh snapshot and clears the truncation mark", () => {
    const buffer = new TerminalBuffer();
    buffer.append("x".repeat(64 * 1024 + 1));
    expect(buffer.snapshot().truncated).toBe(true);
    buffer.replace("fresh");
    expect(buffer.snapshot()).toEqual({ text: "fresh", truncated: false });
  });
});

describe("terminal panel RPCs", () => {
  it("creates a terminal with an id and a size, as the host requires", async () => {
    const { home } = await harness();
    const opened = await call<{ ok: true; terminalId: string }>(
      "dsh-web-provider.terminal-panel.open",
      { agentId: "s" },
    );
    const records = await recordedRequests(home);
    const create = records.find((entry) => entry.method === "terminal/create");
    expect(create).toBeDefined();
    const request = (create?.request as { request?: { id?: string; cols?: number; rows?: number } })?.request;
    expect(request?.id).toBe(opened.terminalId);
    expect(typeof request?.cols).toBe("number");
    expect(typeof request?.rows).toBe("number");
  });

  it("hands a terminal back to its agent, confirming with the host first", async () => {
    const { home } = await harness();
    const opened = await call<{ ok: true; terminalId: string }>(
      "dsh-web-provider.terminal-panel.open",
      { agentId: "s" },
    );
    // The unconfirmed press carries the persona request; the host answers with its
    // confirmation prompt, and only a confirmed press hands control back.
    await expect(
      call("dsh-web-provider.terminal-panel.hand-back", {
        agentId: "s",
        terminalId: opened.terminalId,
      }),
    ).resolves.toEqual({ outcome: "needs-confirmation" });
    await expect(
      call("dsh-web-provider.terminal-panel.hand-back", {
        agentId: "s",
        terminalId: opened.terminalId,
        confirmed: true,
      }),
    ).resolves.toEqual({ outcome: "returned" });
    const records = await recordedRequests(home);
    const calls = records.filter((entry) => entry.method === "terminal/handBack");
    expect(calls).toHaveLength(2);
    expect((calls[0].request as { confirmed?: boolean }).confirmed).toBe(false);
    expect((calls[1].request as { confirmed?: boolean }).confirmed).toBe(true);
    // The wire names the lookup field agentId; an "agent" key is refused live.
    const lookup = (calls[0].request as { agentId?: unknown; agent?: unknown });
    expect(typeof lookup.agentId).toBe("string");
    expect(lookup.agent).toBeUndefined();
  });

  it("lists the session's terminals through terminal/list", async () => {
    await harness();
    await expect(call("dsh-web-provider.terminal-panel.list", { agentId: "s" })).resolves.toEqual({
      terminals: [],
    });
    const opened = await call<{ terminalId: string }>(
      "dsh-web-provider.terminal-panel.open",
      { agentId: "s" },
    );
    await expect(
      call("dsh-web-provider.terminal-panel.list", { agentId: "s" }),
    ).resolves.toEqual({
      terminals: [{ id: opened.terminalId, title: `Terminal ${opened.terminalId}` }],
    });
  });

  it("opens the attach stream, buffers the echo output and writes the uplink", async () => {
    const { home } = await harness();
    const opened = await call<{ ok: true; terminalId: string }>(
      "dsh-web-provider.terminal-panel.open",
      { agentId: "s" },
    );
    expect(opened.ok).toBe(true);
    expect(openAttachCount()).toBe(1);

    // The snapshot starts from the host's (empty) screen.
    await expect(
      call("dsh-web-provider.terminal-panel.snapshot", {
        agentId: "s",
        terminalId: opened.terminalId,
      }),
    ).resolves.toEqual({ text: "", truncated: false });

    // Two sends ride the uplink as write frames with increasing sequences.
    await expect(
      call("dsh-web-provider.terminal-panel.send", {
        agentId: "s",
        terminalId: opened.terminalId,
        data: "echo one\n",
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      call("dsh-web-provider.terminal-panel.send", {
        agentId: "s",
        terminalId: opened.terminalId,
        data: "echo two\n",
      }),
    ).resolves.toEqual({ ok: true });

    // The fake host records the writes when it processes the socket frames, so
    // poll for both rows instead of racing the read.
    await waitFor(async () => {
      const rows = await recordedRequests(home);
      return rows.filter((row) => row.method === "terminal/attach-write").length >= 2;
    }, "both uplink writes recorded");
    const writes = (await recordedRequests(home)).filter(
      (row) => row.method === "terminal/attach-write",
    );
    expect(writes.map((row) => row.sequence)).toEqual([1, 2]);
    expect(writes.map((row) => row.data)).toEqual(["echo one\n", "echo two\n"]);

    // The host echoes each write back as an output frame; the tail holds both.
    await waitFor(async () => {
      const snap = await call<{ text: string }>("dsh-web-provider.terminal-panel.snapshot", {
        agentId: "s",
        terminalId: opened.terminalId,
      });
      return snap.text.includes("echo one\n") && snap.text.includes("echo two\n");
    }, "the echoed output frames");
    const snap = await call<{ text: string; truncated: boolean }>(
      "dsh-web-provider.terminal-panel.snapshot",
      { agentId: "s", terminalId: opened.terminalId },
    );
    expect(snap.truncated).toBe(false);
    expect(snap.text.endsWith("echo one\necho two\n")).toBe(true);
  });

  it("surfaces the host's refusal code instead of swallowing it", async () => {
    await harness();
    await expect(
      call("dsh-web-provider.terminal-panel.open", { agentId: "s", terminalId: "nope" }),
    ).rejects.toThrow(/terminal\/unavailable/);
    // A refused open leaves no attach state behind.
    expect(openAttachCount()).toBe(0);
  });

  it("refuses RPCs for an unknown or not-yet-open Paseo session", async () => {
    await harness();
    await expect(
      call("dsh-web-provider.terminal-panel.list", { agentId: "unknown-session" }),
    ).rejects.toThrow(/Unknown DSH session/);
  });

  it("close detaches the stream; a later open reattaches with a fresh buffer", async () => {
    const { home } = await harness();
    const first = await call<{ terminalId: string }>("dsh-web-provider.terminal-panel.open", {
      agentId: "s",
    });
    await call("dsh-web-provider.terminal-panel.send", {
      agentId: "s",
      terminalId: first.terminalId,
      data: "before-close\n",
    });
    await waitFor(async () => {
      const snap = await call<{ text: string }>("dsh-web-provider.terminal-panel.snapshot", {
        agentId: "s",
        terminalId: first.terminalId,
      });
      return snap.text.includes("before-close\n");
    }, "the pre-close echo");

    await expect(
      call("dsh-web-provider.terminal-panel.close", {
        agentId: "s",
        terminalId: first.terminalId,
      }),
    ).resolves.toEqual({ ok: true });
    expect(openAttachCount()).toBe(0);
    await waitFor(async () => {
      const rows = await recordedRequests(home);
      return rows.some((row) => row.method === "terminal/attach-cancel");
    }, "the cancel frame recorded");
    const cancels = (await recordedRequests(home)).filter(
      (row) => row.method === "terminal/attach-cancel",
    );
    expect(cancels.map((row) => row.id)).toEqual([first.terminalId]);
    // Detached, not killed: the terminal is still listed on the host.
    const listed = await call<{ terminals: { id: string }[] }>(
      "dsh-web-provider.terminal-panel.list",
      { agentId: "s" },
    );
    expect(listed.terminals.map((row) => row.id)).toContain(first.terminalId);
    await expect(
      call("dsh-web-provider.terminal-panel.snapshot", {
        agentId: "s",
        terminalId: first.terminalId,
      }),
    ).rejects.toThrow(/not attached/);

    // Reattach: a fresh buffer, and the host replays its accumulated screen.
    const second = await call<{ terminalId: string }>("dsh-web-provider.terminal-panel.open", {
      agentId: "s",
      terminalId: first.terminalId,
    });
    expect(second.terminalId).toBe(first.terminalId);
    const snap = await call<{ text: string }>("dsh-web-provider.terminal-panel.snapshot", {
      agentId: "s",
      terminalId: first.terminalId,
    });
    expect(snap.text).toContain("before-close\n");
  });

  it("cleanup tears every attach down; sends afterwards are refused", async () => {
    await harness();
    const a = await call<{ terminalId: string }>("dsh-web-provider.terminal-panel.open", {
      agentId: "s",
    });
    const b = await call<{ terminalId: string }>("dsh-web-provider.terminal-panel.open", {
      agentId: "s",
    });
    expect(openAttachCount()).toBe(2);
    stopPanel();
    expect(openAttachCount()).toBe(0);
    for (const terminalId of [a.terminalId, b.terminalId]) {
      await expect(
        call("dsh-web-provider.terminal-panel.snapshot", { agentId: "s", terminalId }),
      ).rejects.toThrow(/not attached/);
      await expect(
        call("dsh-web-provider.terminal-panel.send", { agentId: "s", terminalId, data: "x" }),
      ).rejects.toThrow(/not attached/);
    }
  });

  it("drops every attach for a session when that session closes (finding 14)", async () => {
    const { connection } = await harness();
    const opened = await call<{ ok: true; terminalId: string }>(
      "dsh-web-provider.terminal-panel.open",
      { agentId: "s" },
    );
    expect(openAttachCount()).toBe(1);
    await connection.send({
      type: "session.close",
      requestId: "close-session-attach",
      sessionId: "s",
    });
    await waitFor(() => openAttachCount() === 0, "attach cleanup after session.close");
    await expect(
      call("dsh-web-provider.terminal-panel.snapshot", {
        agentId: "s",
        terminalId: opened.terminalId,
      }),
    ).rejects.toThrow(/Unknown DSH session|not attached/);
  });

  it("drops every attach when the provider connection closes (finding 14)", async () => {
    const { connection } = await harness();
    await call("dsh-web-provider.terminal-panel.open", { agentId: "s" });
    expect(openAttachCount()).toBe(1);
    await connection.close();
    expect(openAttachCount()).toBe(0);
  });
});
