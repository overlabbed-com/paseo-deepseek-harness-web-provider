import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { runHeadless } from "./transport-headless.js";

/**
 * Unit tests for the SEAM-07 headless transport adapter. The child process is
 * faked with the exact --json run-projection shapes read out of the installed
 * 0.2.2-rc.3 app.asar (@deepseek-ai/dsh-headless json-stream projectJsonRun);
 * the live binary is probed in server/live-headless.test.ts behind
 * DSH_WEB_LIVE=1.
 */

interface FakeSpawnOptions {
  lines: Array<Record<string, unknown>>;
  exitCode?: number;
  stderr?: string;
}

function fakeSpawn(options: FakeSpawnOptions) {
  const calls: Array<{ cmd: string; args: string[]; stdin: string }> = [];
  const spawnImpl = ((cmd: string, args: string[]) => {
    const child = new EventEmitter() as ChildProcess & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    const stdinChunks: string[] = [];
    child.stdin.on("data", (chunk: Buffer) => stdinChunks.push(chunk.toString("utf8")));
    const stdinText = () => stdinChunks.join("");
    calls.push({ cmd, args, stdin: "" });
    Object.defineProperty(calls.at(-1)!, "stdin", { get: stdinText });
    process.nextTick(() => {
      for (const line of options.lines) {
        child.stdout.write(`${JSON.stringify(line)}\n`);
      }
      if (options.stderr !== undefined) child.stderr.write(options.stderr);
      child.stdout.end();
      child.stderr.end();
      child.emit("close", options.exitCode ?? 0);
    });
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  return { spawnImpl, calls };
}

function makeEmit() {
  const events: ProviderEvent[] = [];
  return {
    events,
    emit: (event: ProviderEvent) => events.push(event),
  };
}

function items(events: ProviderEvent[]): ProviderTimelineItem[] {
  return events
    .filter(
      (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
        event.type === "timeline.item",
    )
    .map((event) => event.item);
}

const RUN = {
  session: { type: "session", sessionId: "dsh-new", cwd: "/tmp" },
  turnStart: { type: "status", phase: "turn_start", turn: 1 },
  stepStart: { type: "status", phase: "step_start", turn: 1, step: 1 },
  thinking: { type: "thinking", text: "pondering" },
  text: { type: "text", text: "All done." },
  toolCall: { type: "tool_call", callId: "c1", tool: "bash", input: { command: "ls" } },
  toolResult: { type: "tool_result", callId: "c1", status: "completed", result: "a.txt" },
  stepEnd: {
    type: "status",
    phase: "step_end",
    turn: 1,
    step: 1,
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 },
  },
  turnEnd: { type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } },
  final: { type: "final", sessionId: "dsh-new", reason: { kind: "completed" }, text: "All done." },
};

describe("SEAM-07 runHeadless", () => {
  it("runs one task to the final event and projects the timeline", async () => {
    const { spawnImpl, calls: spawnCalls } = fakeSpawn({ lines: Object.values(RUN) });
    const { events, emit } = makeEmit();
    const result = await runHeadless({
      sessionId: "paseo-1",
      task: "list the files",
      emit,
      spawnImpl,
    });
    expect(result).toEqual({ dshSessionId: "dsh-new", text: "All done.", reason: "completed" });
    expect(spawnCalls[0]?.args).toEqual(["--profile", "headless", "--json", "-"]);
    expect(spawnCalls[0]?.stdin).toBe("list the files");
    const rows = items(events);
    expect(rows.map((row) => row.type)).toEqual([
      "reasoning",
      "assistant_message",
      "tool_call",
      "tool_call",
    ]);
    const calls = rows.filter((row) => row.type === "tool_call") as Array<
      Extract<ProviderTimelineItem, { type: "tool_call" }>
    >;
    expect(calls[0]?.name).toBe("bash");
    expect(calls[0]?.status).toBe("running");
    expect(calls[1]?.id).toBe(calls[0]?.id);
    expect(calls[1]?.status).toBe("completed");
    const turns = events.filter(
      (event): event is Extract<ProviderEvent, { type: "session.turn" }> => event.type === "session.turn",
    );
    expect(turns.map((turn) => turn.state)).toEqual(["started", "completed"]);
    const usage = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.usage" }> => event.type === "session.usage",
    );
    expect(usage?.usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 3 });
  });

  it("plumbs --session-id, --permission-mode, --approval-policy and --add-dir", async () => {
    const { spawnImpl, calls } = fakeSpawn({ lines: [RUN.final] });
    await runHeadless({
      sessionId: "paseo-1",
      task: "continue",
      sessionIdArg: "dsh-adopt",
      permissionMode: "workspace-write",
      approvalPolicy: "never",
      addDir: ["/repo/.git"],
      spawnImpl,
    });
    expect(calls[0]?.args).toEqual([
      "--profile",
      "headless",
      "--json",
      "--session-id",
      "dsh-adopt",
      "--permission-mode",
      "workspace-write",
      "--approval-policy",
      "never",
      "--add-dir",
      "/repo/.git",
      "-",
    ]);
  });

  it("maps a failed tool result to a failed tool_call row", async () => {
    const { spawnImpl } = fakeSpawn({
      lines: [
        RUN.session,
        RUN.toolCall,
        { type: "tool_result", callId: "c1", status: "error", result: "boom" },
        RUN.final,
      ],
    });
    const { events, emit } = makeEmit();
    await runHeadless({ sessionId: "paseo-1", task: "x", emit, spawnImpl });
    const call = items(events)[1] as Extract<ProviderTimelineItem, { type: "tool_call" }>;
    expect(call.status).toBe("failed");
    expect(call.error).toBe("boom");
  });

  it("rejects on the error event with its message", async () => {
    const { spawnImpl } = fakeSpawn({
      lines: [
        { type: "error", message: "session not found: dsh-adopt" },
      ],
      exitCode: 1,
    });
    await expect(
      runHeadless({ sessionId: "paseo-1", task: "x", sessionIdArg: "dsh-adopt", spawnImpl }),
    ).rejects.toThrow(/session not found/);
  });

  it("rejects when the process exits before the final event, citing stderr", async () => {
    const { spawnImpl } = fakeSpawn({
      lines: [RUN.session],
      exitCode: 1,
      stderr: "no credentials configured\n",
    });
    await expect(
      runHeadless({ sessionId: "paseo-1", task: "x", spawnImpl }),
    ).rejects.toThrow(/exited \(code 1\).*no credentials configured/s);
  });

  it("degrades loudly on unknown event kinds", async () => {
    const { spawnImpl } = fakeSpawn({
      lines: [RUN.session, { type: "hologram", data: 1 }, RUN.final],
    });
    const { events, emit } = makeEmit();
    await runHeadless({ sessionId: "paseo-1", task: "x", emit, spawnImpl });
    const notice = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.notice" }> =>
        event.type === "session.notice",
    );
    expect(notice?.notice.severity).toBe("warning");
    expect(notice?.notice.description).toContain("one-shot run projection only");
  });

  it("rejects an approval policy the CLI does not offer before spawning", async () => {
    const { spawnImpl, calls } = fakeSpawn({ lines: [] });
    await expect(
      runHeadless({
        sessionId: "paseo-1",
        task: "x",
        approvalPolicy: "sometimes" as never,
        spawnImpl,
      }),
    ).rejects.toThrow(/"ask" or "never"/);
    expect(calls).toEqual([]);
  });
});
