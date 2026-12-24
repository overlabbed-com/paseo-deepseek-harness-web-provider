import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Projection-coverage guard (2026-11-25 audit follow-up to #63/#66).
 *
 * The bug class: a projection adopted ONLY from the follow-open snapshot is
 * correct at open and frozen thereafter, because DSH 0.2.2-rc.5's
 * session/follow carries no projection frames (frame union: snapshot | event |
 * assistant-stream). Live updates exist on exactly two channels: the
 * `session/observeProjections` stream (whole-value, adopted in
 * `adoptProjectionChange`) and durable events folded in `project()`.
 *
 * This guard fails when either invariant regresses:
 *  A. the invented follow-stream projection frame returns (a `frame.type ===
 *     "projection"` branch in acceptFrame), or
 *  B. a snapshot-adopted projection has no live update path (not in the
 *     observe allowlist, not event-folded, and not a declared snapshot-only
 *     exception), or
 *  C. the test fixture emits a projection frame on a follow stream again
 *     (projection publishes must go through the observe-stream broadcaster).
 */

const here = dirname(fileURLToPath(import.meta.url));
const sessionTs = readFileSync(join(here, "session.ts"), "utf8");
const fakeHostMjs = readFileSync(
  join(here, "..", "..", "test", "fake-host.mjs"),
  "utf8",
);

/** Keys with a durable-event fold or event case in `project()`. */
const EVENT_LIVE: Record<string, { via: string; anchor: string }> = {
  tokenUsage: { via: "settlement fold", anchor: "foldUsageSample" },
  sessionStats: { via: "sessionStats fold", anchor: "foldStatsEvent" },
  goal: { via: "goal/change events", anchor: 'case "goal/change"' },
  agentTeam: { via: "team events", anchor: 'case "team/mode"' },
  subagentCatalog: { via: "subagent/catalog events", anchor: 'case "subagent/catalog"' },
  title: { via: "session/title events", anchor: 'case "session/title"' },
  modelSelection: { via: "model/selection events", anchor: 'case "model/selection"' },
  plan: { via: "plan/mode events", anchor: 'case "plan/mode"' },
};

/**
 * Keys adopted from the snapshot with no live update path, each with the
 * reason the freeze is accepted. Adding a key here requires a comment-worthy
 * justification — the default is to wire it into the observe allowlist or an
 * event fold instead.
 */
const SNAPSHOT_ONLY_EXCEPTIONS: Record<string, string> = {
  imageLimits: "attachment limits change at session creation only; the snapshot baseline is authoritative",
  sessionListMetadata: "the blank flag flips once at the first turn; a stale value self-corrects at the next reconnect",
  turnBoundary: "only read on the follow snapshot to classify an open turn and pick a turn id; live child lifecycle comes from subagentTiming projection frames and turn/end events",
};

function extractSnapshotKeys(source: string): string[] {
  const start = source.indexOf("private adoptSnapshot(snapshot: FollowSnapshot): void {");
  if (start === -1) throw new Error("adoptSnapshot not found in session.ts");
  const body = source.slice(start, start + 8000);
  const keys = new Set<string>();
  for (const match of body.matchAll(/values\?\.([a-zA-Z]+)/g)) keys.add(match[1]);
  return [...keys].sort();
}

function extractObserveAllowlist(source: string): string[] {
  const start = source.indexOf("private adoptProjectionChange(key: string, val: unknown): void {");
  if (start === -1) throw new Error("adoptProjectionChange not found in session.ts");
  const body = source.slice(start, start + 6000);
  const keys = new Set<string>();
  for (const match of body.matchAll(/case "([a-zA-Z]+)":/g)) keys.add(match[1]);
  return [...keys].sort();
}

describe("projection coverage guard", () => {
  it("keeps the invented follow-stream projection frame dead (invariant A)", () => {
    expect(sessionTs).not.toMatch(/frame\.type === "projection"/);
  });

  it("keeps projection publishes off the follow stream in the test fixture (invariant C)", () => {
    // All projection publishes must go through broadcastProjection (the
    // observe stream); a raw `send(... type: "projection" ...)` anywhere
    // outside that broadcaster is the invented follow-stream protocol
    // returning.
    const broadcasterStart = fakeHostMjs.indexOf("function broadcastProjection");
    expect(broadcasterStart).toBeGreaterThan(-1);
    const broadcasterEnd = fakeHostMjs.indexOf("\n}", broadcasterStart);
    const outside: number[] = [];
    for (const match of fakeHostMjs.matchAll(/type: "projection"/g)) {
      const at = match.index ?? -1;
      if (at < broadcasterStart || at > broadcasterEnd) outside.push(at);
    }
    expect(outside).toEqual([]);
  });

  it("gives every snapshot-adopted projection a live update path (invariant B)", () => {
    const snapshotKeys = extractSnapshotKeys(sessionTs);
    expect(snapshotKeys.length).toBeGreaterThan(0);
    const observeKeys = new Set(extractObserveAllowlist(sessionTs));
    const problems: string[] = [];
    for (const key of snapshotKeys) {
      if (observeKeys.has(key)) continue;
      const eventLive = EVENT_LIVE[key];
      if (eventLive !== undefined) {
        // The fold function or event case must actually be present in the
        // live path — a stale table entry fails here too.
        if (!sessionTs.includes(eventLive.anchor)) {
          problems.push(
            `${key}: declared ${eventLive.via} but its anchor "${eventLive.anchor}" is gone from session.ts`,
          );
        }
        continue;
      }
      if (SNAPSHOT_ONLY_EXCEPTIONS[key] !== undefined) continue;
      problems.push(
        `${key}: adopted from the follow snapshot with no live update path — ` +
          `add it to the adoptProjectionChange allowlist, fold it from durable ` +
          `events, or declare it in SNAPSHOT_ONLY_EXCEPTIONS with a reason`,
      );
    }
    expect(problems).toEqual([]);
  });

  it("declares no stale snapshot-only exceptions", () => {
    const snapshotKeys = new Set(extractSnapshotKeys(sessionTs));
    for (const key of Object.keys(SNAPSHOT_ONLY_EXCEPTIONS)) {
      expect(snapshotKeys).toContain(key);
    }
  });
});
