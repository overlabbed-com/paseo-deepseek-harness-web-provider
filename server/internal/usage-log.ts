import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * DSH's `sessionStats` projection values (turns, steps, llmMs, toolMs, ttftMs,
 * ttftSteps, decodeMs, decodeTokens — dsh-session-stats in DSH 0.2.2-rc.3),
 * carried verbatim. Paseo's usage contract has no field for these figures, so
 * the usage log is where they land.
 */
export type SessionStats = Record<string, number>;

export interface UsageRow {
  time: string;
  turnId: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** DSH's sessionStats projection at turn end, verbatim. */
  sessionStats?: SessionStats;
  startedAt?: string;
  endedAt?: string;
}

/**
 * Append-only per-session usage log: `<dir>/<sessionId>.jsonl`, one row per
 * finished turn. The dsh-web usage parser (Flowly) reads these by Paseo
 * session id, so the file name is the lookup key — no index needed.
 * Every figure is DSH's own (tokenUsage projection deltas); the provider
 * computes no cost (D-14/C-06: DSH publishes none, the rate table is retired).
 * Best-effort: a logging failure must never touch the turn.
 */
export function usageLogWriter(
  dir: string,
): (sessionId: string, row: UsageRow) => void {
  void mkdir(dir, { recursive: true }).catch(() => undefined);
  return (sessionId, row) => {
    // Path safety: ids come from Paseo (UUID-shaped), but the writer is
    // generic — refuse anything that could escape the directory.
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return;
    void appendUsageRow(dir, sessionId, row).catch(() => undefined);
  };
}

/** Serialized per file so concurrent turns of one session append in order. */
const appendChains = new Map<string, Promise<void>>();

export async function appendUsageRow(
  dir: string,
  sessionId: string,
  row: UsageRow,
): Promise<void> {
  await mkdir(dir, { recursive: true }).catch(() => undefined);
  const path = join(dir, `${sessionId}.jsonl`);
  const previous = appendChains.get(path) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => appendFile(path, JSON.stringify(row) + "\n"));
  appendChains.set(path, next);
  // Bound the chain's memory: once settled, drop it if it is still the tail.
  // `finally` returns a NEW promise that rejects with `next`'s reason; left
  // unhandled that rejection kills the whole plugin process on Node 24
  // (measured 2026-11-21: ENOSPC on the usage write took the provider down).
  // Catch on the derived promise — the caller's `await next` still sees the
  // failure, which is the contract: best-effort logging, never a dead plugin.
  void next
    .catch(() => undefined)
    .finally(() => {
      if (appendChains.get(path) === next) appendChains.delete(path);
    });
  await next;
}
