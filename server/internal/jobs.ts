import type { DshResult, DshWire, StreamHandle } from "./wire.js";

/**
 * D-03: DSH's background-job surface (dsh-api-job-controller, 0.2.2-rc.3
 * app.asar lib/typert.host.js). One row per job; the same shape rides
 * `job/list` rows frames, `job/follow` opened/status frames, and the
 * `job/registered` / `job/settled` session events' registry rows.
 */
export interface JobRow {
  id: string;
  kind: string;
  label: string;
  /** DSH 0.4.0-alpha.1 additive field: UI heading when present. */
  description?: string;
  /** DSH 0.4.0-alpha.1 additive field: true while a foreground caller awaits the job. */
  attached?: boolean;
  owner?: string;
  outputLimitBytes?: number;
  status: "running" | "stopping" | "completed" | "killed" | "failed";
  progress?: string;
  detail?: string;
  exitCode?: number;
  startedAt: number;
  finishedAt?: number;
  output: { total: number; earliest: number; spillPaths?: string[] };
}

/**
 * `job/list` streams whole-set frames (`{type:"rows", jobs:[...]}`) — one on
 * open, then one per coalesced lifecycle commit burst — and has no natural
 * end, so the reader takes the first rows frame and cancels the carrier.
 */
export function jobRows(wire: DshWire, sessionId: string): Promise<JobRow[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => settle(new Error("job/list did not answer in 5s")), 5_000);
    timer.unref?.();
    let handle: StreamHandle | undefined;
    function settle(next: JobRow[] | Error): void {
      clearTimeout(timer);
      handle?.cancel();
      if (next instanceof Error) reject(next);
      else resolve(next);
    }
    handle = wire.open(
      "job/list",
      { request: { sessionId } },
      {
        item: (value) => {
          const frame = value as { type?: unknown; jobs?: unknown };
          if (frame?.type !== "rows" || !Array.isArray(frame.jobs)) return;
          const rows = frame.jobs.filter(isJobRow);
          settle(rows);
        },
        end: () => settle([]),
        error: (error) => settle(new Error(error.message)),
      },
    );
  });
}

export interface JobFollowOutcome {
  /** The terminal row from the `status` frame, when the stream delivered one. */
  row?: JobRow;
  /** Output chunks accumulated until the terminal frame, in arrival order. */
  text: string;
}

/** Maximum job-output text kept in memory per job (matches the terminal buffer cap). */
export const JOB_OUTPUT_TAIL_CHARS = 64 * 1024;

/**
 * Append one output chunk, keeping only the trailing window. A long-running
 * noisy job must not grow the provider's memory with its full lifetime output:
 * the settled card only shows a short preview anyway (audit finding 16).
 */
export function appendBoundedTail(
  current: string,
  chunk: string,
  maxChars: number = JOB_OUTPUT_TAIL_CHARS,
): string {
  if (chunk.length >= maxChars) return chunk.slice(chunk.length - maxChars);
  if (current.length + chunk.length <= maxChars) return current + chunk;
  return (current + chunk).slice(-maxChars);
}

/**
 * `job/follow` streams one job's retained output from an offset, then its
 * terminal projection once settled. The handle resolves on the first `status`
 * frame and cancels the carrier; a stream that ends without one (the carrier
 * closed) resolves with what accumulated.
 */
export function followJob(
  wire: DshWire,
  request: { jobId: string; sessionId?: string },
  onFrame?: (frame: { type: string; row?: JobRow; text?: string }) => void,
): Promise<JobFollowOutcome> {
  return new Promise((resolve) => {
    let output = "";
    let row: JobRow | undefined;
    let handle: StreamHandle | undefined;
    let settled = false;
    function finish(): void {
      if (settled) return;
      settled = true;
      handle?.cancel();
      resolve({ ...(row === undefined ? {} : { row }), text: output });
    }
    handle = wire.open(
      "job/follow",
      { request },
      {
        item: (value) => {
          const frame = value as {
            type?: unknown;
            job?: unknown;
            chunks?: Array<{ text?: unknown }>;
          };
          if (frame?.type === "output" && Array.isArray(frame.chunks)) {
            const text = frame.chunks
              .map((chunk) => (typeof chunk?.text === "string" ? chunk.text : ""))
              .join("");
            if (text !== "") {
              output = appendBoundedTail(output, text);
              onFrame?.({ type: "output", text });
            }
            return;
          }
          if (frame?.type === "opened" || frame?.type === "status") {
            if (isJobRow(frame.job)) {
              row = frame.job;
              onFrame?.({ type: frame.type, row: frame.job });
            }
            if (frame.type === "status") finish();
          }
        },
        end: finish,
        error: finish,
      },
    );
  });
}

/** `job/kill` — a human's stop request; the result is the registry's verdict. */
export async function killJob(
  wire: DshWire,
  request: { sessionId: string; jobId: string },
): Promise<DshResult> {
  return wire.call("job/kill", request);
}

export function isJobRow(value: unknown): value is JobRow {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  // `attached` and `description` are additive and optional; their presence
  // must never drop a row, and both survive on the returned object.
  return (
    typeof row.id === "string" &&
    typeof row.kind === "string" &&
    typeof row.label === "string" &&
    typeof row.status === "string" &&
    ["running", "stopping", "completed", "killed", "failed"].includes(row.status) &&
    typeof row.startedAt === "number" &&
    typeof row.output === "object" &&
    row.output !== null
  );
}
