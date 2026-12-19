import { spawn, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import type {
  ProviderEvent,
  ProviderTimelineItem,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import {
  assistantMessageItem,
  reasoningItem,
  toolCallItem,
  toolResultItem,
  type Json,
  type ToolRecord,
} from "./timeline.js";
import { DshError } from "./wire.js";

/**
 * SEAM-07 — headless transport adapter (docs/roadmap-full-coverage-2026-11-15.md).
 *
 * One-shot: spawns `dsh --profile headless --json` with the task on stdin
 * (the `-` argument), maps the newline-delimited run projection to Paseo
 * ProviderEvents, and resolves with the terminal `final` event. Wire shapes
 * verified against the installed 0.2.2-rc.3 harness
 * (@deepseek-ai/dsh-headless/lib/json-stream-Dc3g2Bl1.js projectJsonRun,
 * extracted from the app.asar 2026-11-17): session / status / thinking / text /
 * tool_call / tool_result / final, plus the failure-path error event.
 *
 * One-shot only, per the SEAM-07 row: there is no follow-up channel — a second
 * task is a second process (adopting the emitted sessionId with --session-id
 * resumes the persisted Session). Diagnostics stay on the child's stderr and
 * are surfaced only on failure. Unknown event kinds degrade LOUDLY (a
 * `session.notice`, never silence — the S-02/S-04 pattern).
 */

export interface HeadlessRunOptions {
  /** The Paseo session id every emitted event carries. */
  sessionId: string;
  /** Sink for ProviderEvents (timeline items, notices, turns, usage). */
  emit?: (event: ProviderEvent) => void;
  /** The task text; delivered on stdin so argv length and quoting never bite. */
  task: string;
  /** Adopt the persisted Session with this id instead of minting one. */
  sessionIdArg?: string;
  /** Select a configured permission preset for this task. */
  permissionMode?: string;
  /** Approval behavior after the preset: "ask" or "never" (the CLI's choices). */
  approvalPolicy?: "ask" | "never";
  /** Extra physical absolute directories allowed under workspace-write. */
  addDir?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Spawn command; defaults to the shipped headless profile with --json. */
  command?: readonly string[];
  /** Test seam: replaces child_process.spawn. */
  spawnImpl?: typeof spawn;
}

export interface HeadlessRunResult {
  /** The DSH session id the run adopted or minted (persist for resume). */
  dshSessionId: string;
  /** The lossless final answer text. */
  text: string;
  /** The durable turn reason, null when the run ended without a terminal turn. */
  reason: string | null;
}

interface HeadlessEvent {
  type?: string;
  sessionId?: string;
  cwd?: string;
  phase?: string;
  turn?: number;
  step?: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
  };
  reason?: { kind?: string } | null;
  text?: string;
  callId?: string;
  tool?: string;
  input?: Json;
  status?: string;
  result?: string;
  error?: Json;
  message?: string;
}

const DEFAULT_COMMAND = ["dsh", "--profile", "headless", "--json"];
const STDERR_TAIL_BYTES = 8 * 1024;

/** Run one headless task to completion; resolves on the `final` event. */
export async function runHeadless(options: HeadlessRunOptions): Promise<HeadlessRunResult> {
  if (options.approvalPolicy !== undefined && options.approvalPolicy !== "ask" && options.approvalPolicy !== "never") {
    throw new DshError(
      `approvalPolicy must be "ask" or "never" (dsh headless --help); got ${JSON.stringify(options.approvalPolicy)}`,
      "HEADLESS_BAD_POLICY",
    );
  }
  const args = [
    ...DEFAULT_COMMAND,
    ...(options.sessionIdArg === undefined ? [] : ["--session-id", options.sessionIdArg]),
    ...(options.permissionMode === undefined ? [] : ["--permission-mode", options.permissionMode]),
    ...(options.approvalPolicy === undefined ? [] : ["--approval-policy", options.approvalPolicy]),
    ...(options.addDir ?? []).flatMap((dir) => ["--add-dir", dir]),
    "-",
  ];
  const spawnFn = options.spawnImpl ?? spawn;
  const child = spawnFn(args[0]!, args.slice(1), {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const emit = options.emit;
  const rowSeq = { value: 0 };
  const toolRecords = new Map<string, ToolRecord>();
  const turnStates = new Map<number, string>();
  const unmapped = new Set<string>();
  let stderrTail = "";
  let dshSessionId = options.sessionIdArg ?? "";
  let final: HeadlessRunResult | undefined;

  const result = new Promise<HeadlessRunResult>((resolve, reject) => {
    child.stdin?.write(options.task);
    child.stdin?.end();
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_BYTES);
    });
    createInterface({ input: child.stdout ?? new PassThrough() }).on("line", (line) => {
      if (line.trim() === "") return;
      let event: HeadlessEvent;
      try {
        event = JSON.parse(line) as HeadlessEvent;
      } catch (error) {
        console.error(
          `[dsh-headless] dropping unparseable run line: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      try {
        onEvent(event);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.on("error", (error) => {
      reject(new DshError(`headless run failed to spawn: ${error.message}`, "HEADLESS_SPAWN_FAILED"));
    });
    child.on("close", (code) => {
      if (final !== undefined) {
        resolve(final);
        return;
      }
      reject(
        new DshError(
          `headless run exited (code ${code}) before the final event; stderr tail: ${stderrTail.trim() || "(empty)"}`,
          "HEADLESS_NO_FINAL",
        ),
      );
    });
  });

  function onEvent(event: HeadlessEvent): void {
    switch (event.type) {
      case "session": {
        if (typeof event.sessionId === "string") dshSessionId = event.sessionId;
        return;
      }
      case "status": {
        if (typeof event.turn !== "number") return;
        if (event.phase === "turn_start") {
          turnStates.set(event.turn, "started");
          emit?.({
            type: "session.turn",
            sessionId: options.sessionId,
            turnId: `headless-turn-${event.turn}`,
            state: "started",
          });
        } else if (event.phase === "turn_end") {
          const kind = event.reason?.kind;
          const state = kind === "error" ? "failed" : kind === "completed" ? "completed" : "canceled";
          turnStates.set(event.turn, state);
          emit?.({
            type: "session.turn",
            sessionId: options.sessionId,
            turnId: `headless-turn-${event.turn}`,
            state,
          });
        } else if (event.phase === "step_end" && event.usage !== undefined) {
          emit?.({ type: "session.usage", sessionId: options.sessionId, usage: usageOf(event.usage) });
        }
        return;
      }
      case "thinking": {
        if (typeof event.text === "string" && event.text !== "") {
          rowSeq.value += 1;
          emit?.({
            type: "timeline.item",
            sessionId: options.sessionId,
            item: reasoningItem(`headless-thought-${rowSeq.value}`, event.text),
          });
        }
        return;
      }
      case "text": {
        if (typeof event.text === "string" && event.text !== "") {
          rowSeq.value += 1;
          emitItem(assistantMessageItem(`headless-text-${rowSeq.value}`, event.text));
        }
        return;
      }
      case "tool_call": {
        if (typeof event.callId !== "string") return;
        const record = toolCallItem({
          id: `headless-call-${event.callId}`,
          callId: event.callId,
          tool: event.tool ?? "unknown_tool",
          input: event.input ?? {},
        });
        toolRecords.set(event.callId, record);
        emitItem(record.item);
        return;
      }
      case "tool_result": {
        if (typeof event.callId !== "string") return;
        const record = toolRecords.get(event.callId);
        if (record === undefined) {
          noticeUnmapped(`tool_result for an unknown callId ${event.callId}`);
          return;
        }
        const failed = event.status === "error";
        const next = toolResultItem(record, {
          status: failed ? "failed" : "completed",
          ...(event.result === undefined ? {} : { output: event.result }),
          ...(failed ? { error: event.result ?? "headless tool failed" } : {}),
        });
        toolRecords.set(event.callId, next);
        emitItem(next.item);
        return;
      }
      case "final": {
        final = {
          dshSessionId: typeof event.sessionId === "string" ? event.sessionId : dshSessionId,
          text: typeof event.text === "string" ? event.text : "",
          reason:
            event.reason === null || event.reason === undefined
              ? null
              : typeof event.reason === "string"
                ? event.reason
                : typeof (event.reason as { kind?: unknown }).kind === "string"
                  ? (event.reason as { kind: string }).kind
                  : JSON.stringify(event.reason),
        };
        return;
      }
      case "error": {
        throw new DshError(
          `headless run failed: ${event.message ?? JSON.stringify(event)}`,
          "HEADLESS_RUN_FAILED",
          event as Json,
        );
      }
      default:
        noticeUnmapped(`run event type ${JSON.stringify(event.type)}`);
    }
  }

  function usageOf(usage: NonNullable<HeadlessEvent["usage"]>): ProviderUsage {
    return {
      ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
      ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
      ...(usage.cacheReadTokens === undefined ? {} : { cachedInputTokens: usage.cacheReadTokens }),
    };
  }

  function emitItem(item: ProviderTimelineItem): void {
    emit?.({ type: "timeline.item", sessionId: options.sessionId, item });
  }

  function noticeUnmapped(detail: string): void {
    if (unmapped.has(detail)) return;
    unmapped.add(detail);
    console.warn(`[dsh-headless] unmapped run event: ${detail}`);
    emit?.({
      type: "session.notice",
      sessionId: options.sessionId,
      notice: {
        id: `headless-unmapped-${detail.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`,
        severity: "warning",
        title: "Headless event not projected",
        description: `The headless run emitted ${detail}; this adapter has no Paseo mapping for it (SEAM-07: one-shot run projection only).`,
      },
    });
  }

  return result;
}
