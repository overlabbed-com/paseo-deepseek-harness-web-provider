/**
 * Provider-side port of DSH's `sessionStats` projection fold
 * (`@deepseek-ai/dsh-session-stats/src/projection.ts`, `sessionStatsProjectionDefinition`),
 * as a pure reducer over provider-side wire events.
 *
 * Why: the provider's per-turn usage log carries DSH's sessionStats verbatim, but the
 * provider only adopts sessionStats from the follow-open snapshot, so the figures go
 * stale mid-session. Folding the same event stream provider-side keeps the view current.
 *
 * The fold mirrors DSH exactly:
 *
 * - `step/end` — not `assistant/message` — is the counted step event (the loop appends
 *   exactly one per entered step, in a `finally`).
 * - Model time is `step/start` → `assistant/message`; first token is the first token
 *   delta of the attempt stream (ported from `@deepseek-ai/dsh-llm`'s
 *   `assistantStreamFirstTokenTime`); decode spans first token → assembled message on
 *   steps that also report output tokens; tool time pairs `tool/call` → `tool/result`
 *   by callId.
 * - `tool/result` reads `pendingCalls` with own-key (`Object.hasOwn`) semantics: callId
 *   is provider-minted across the model/tool JSON boundary, so a result whose callId is
 *   a prototype property name (`constructor`, `toString`) with no recorded call must
 *   read as unmatched, not as an inherited function poisoning toolMs with NaN.
 *
 * Differences from the DSH unit (necessary here, noted for the audit):
 * - The input is `WireEvent` with `data?: unknown` (a durable-log boundary, not a
 *   schema-validated projection input), so every data field is narrowed defensively
 *   instead of trusted; malformed frames are skipped rather than assumed.
 * - `undefined` return = "no change" (the DSH unit returns the same reference; here the
 *   caller skips persisting).
 * - A frame with a missing/invalid `time` skips only the accumulations that need that
 *   frame's time: `step/start`/`tool/call` without a time are skipped entirely (their
 *   whole job is recording a time), `assistant/message` still closes its open step and
 *   still accrues ttft (which uses the step's own clocks) but adds nothing to
 *   llmMs/decodeMs/decodeTokens, and `tool/result` still removes its pending entry but
 *   adds nothing to toolMs.
 *
 * @module server/internal/folds/session-stats
 */

/** One provider wire event (the durable per-turn event-log frame shape). */
export interface WireEvent {
  type: string;
  seq?: number;
  time?: number;
  data?: unknown;
}

/** The open step's boundary facts; null outside a step or after its message assembled. */
export interface SessionStatsOpenStep {
  turn: number;
  step: number;
  startTime: number;
  firstTokenTime: number | null;
}

/**
 * Fold state: the whole-log totals plus the in-flight boundaries they accrue from.
 * Shape matches DSH's `SessionStatsState` (stateVersion 1) so the provider can write
 * the totals verbatim into usage-log rows.
 */
export interface SessionStatsState {
  /** Distinct turns with at least one closed step so far. */
  turns: number;
  /** Closed steps so far. */
  steps: number;
  /** Summed model wall time over message-assembling steps, ms. */
  llmMs: number;
  /** Summed matched tool call→result wall time, ms. */
  toolMs: number;
  /** Summed first-token latency over `ttftSteps`, ms. */
  ttftMs: number;
  /** Steps carrying a recorded first token. */
  ttftSteps: number;
  /** Summed decode wall time over usage-reporting steps, ms. */
  decodeMs: number;
  /** Summed provider output tokens over the same steps. */
  decodeTokens: number;
  /** Turn of the last counted `step/end`; null before the first. */
  lastTurn: number | null;
  /** The open step's boundary facts. */
  openStep: SessionStatsOpenStep | null;
  /** Dispatch times of tool calls whose result has not landed, by callId. */
  pendingCalls: Record<string, number>;
}

function initState(): SessionStatsState {
  return {
    turns: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    lastTurn: null,
    openStep: null,
    pendingCalls: {},
  };
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function frameTime(time: number | undefined): number | null {
  return num(time);
}

function frameData(event: WireEvent): Record<string, unknown> | undefined {
  return typeof event.data === "object" && event.data !== null
    ? (event.data as Record<string, unknown>)
    : undefined;
}

/**
 * Provider-reported completion tokens, guarded the way the DSH window fold guards
 * node usage.
 */
function usageOutputTokens(usage: unknown): number | null {
  if (typeof usage !== "object" || usage === null) return null;
  const value = (usage as { outputTokens?: unknown }).outputTokens;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Whether one chunk carries the model's first output token for latency measurement.
 * Ported from `@deepseek-ai/dsh-llm` `isTokenDelta` (assistant-stream.ts): true for a
 * non-empty text or reasoning delta and for a tool-call delta with a name or any
 * arguments fragment; false for block, usage, and finish chunks.
 */
function isTokenDelta(chunk: unknown): boolean {
  if (typeof chunk !== "object" || chunk === null) return false;
  const c = chunk as { type?: unknown; text?: unknown; argumentsDelta?: unknown; name?: unknown };
  if (c.type === "text-delta" || c.type === "reasoning-delta") return c.text !== "";
  if (c.type === "tool-call-delta") return c.argumentsDelta !== "" || c.name !== undefined;
  return false;
}

/**
 * Time of the first member of one packed delta run that counts as a token: a
 * name-bearing tool-call run starts at its first member, otherwise the first
 * non-empty fragment of `args`/`texts`. Ported from `@deepseek-ai/dsh-llm`
 * `runFirstTokenTime` / `firstRunMemberTime`.
 */
function runFirstTokenTime(record: Record<string, unknown>): number | undefined {
  if (record.type === "tool-call-chunks" && record.name !== undefined) {
    const time0 = num(record.time0);
    return time0 === null ? undefined : time0;
  }
  const fragments = record.type === "tool-call-chunks" ? record.args : record.texts;
  const time0 = num(record.time0);
  if (time0 === null || !Array.isArray(fragments)) return undefined;
  const dt = Array.isArray(record.dt) ? record.dt : [];
  let time = time0;
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) {
      const delta = num(dt[index - 1]);
      if (delta === null) break;
      time += delta;
    }
    const fragment = fragments[index];
    if (typeof fragment === "string" && fragment !== "") return time;
  }
  return undefined;
}

/**
 * Time of the first token in one compact attempt stream, read from the records
 * themselves and stopping at the first qualifying member. Ported from
 * `@deepseek-ai/dsh-llm` `assistantStreamFirstTokenTime`.
 */
export function assistantStreamFirstTokenTime(stream: unknown): number | undefined {
  if (!Array.isArray(stream)) return undefined;
  for (const item of stream) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (record.type === "chunk") {
      const time = num(record.time);
      if (time !== null && isTokenDelta(record.chunk)) return time;
    } else {
      const time = runFirstTokenTime(record);
      if (time !== undefined) return time;
    }
  }
  return undefined;
}

/**
 * Fold one wire event into the sessionStats state. `undefined` return means the event
 * changes nothing (caller skips); `undefined` state input means "start from the
 * zero state". Pure: never mutates its input.
 */
export function foldSessionStats(
  state: SessionStatsState | undefined,
  event: WireEvent,
): SessionStatsState | undefined {
  const base = state ?? initState();
  const data = frameData(event);
  switch (event.type) {
    case "step/start": {
      const turn = num(data?.turn);
      const step = num(data?.step);
      const time = frameTime(event.time);
      if (turn === null || step === null || time === null) return undefined;
      return {
        ...base,
        openStep: { turn, step, startTime: time, firstTokenTime: null },
      };
    }
    case "assistant/attempt": {
      const open = base.openStep;
      const turn = num(data?.turn);
      const step = num(data?.step);
      if (open === null || turn === null || step === null || open.turn !== turn || open.step !== step) {
        return undefined;
      }
      const first = assistantStreamFirstTokenTime(data?.stream) ?? null;
      if (open.firstTokenTime !== null || first === null) return undefined;
      return { ...base, openStep: { ...open, firstTokenTime: first } };
    }
    case "assistant/message": {
      const open = base.openStep;
      const turn = num(data?.turn);
      const step = num(data?.step);
      if (open === null || turn === null || step === null || open.turn !== turn || open.step !== step) {
        return undefined;
      }
      const firstToken = open.firstTokenTime ?? assistantStreamFirstTokenTime(data?.stream) ?? null;
      // One assembled message per step: closing the boundary means a defensive
      // duplicate cannot accrue twice.
      const next: SessionStatsState = { ...base, openStep: null };
      const time = frameTime(event.time);
      if (time !== null) {
        next.llmMs += Math.max(0, time - open.startTime);
      }
      if (firstToken !== null) {
        next.ttftMs += Math.max(0, firstToken - open.startTime);
        next.ttftSteps += 1;
        const outputTokens = usageOutputTokens(data?.usage);
        if (time !== null && outputTokens !== null) {
          next.decodeMs += Math.max(0, time - firstToken);
          next.decodeTokens += outputTokens;
        }
      }
      return next;
    }
    case "tool/call": {
      const callId = data?.callId;
      const time = frameTime(event.time);
      if (typeof callId !== "string" || callId === "" || time === null) return undefined;
      return { ...base, pendingCalls: { ...base.pendingCalls, [callId]: time } };
    }
    case "tool/result": {
      // Own-key check: callId is provider-minted, so a prototype property name on a
      // result with no recorded call must read as unmatched, not as an inherited
      // function that would poison toolMs with NaN.
      const message = data?.message;
      if (typeof message !== "object" || message === null) return undefined;
      // source is either { callId } or { kind: "tool", callId } in real logs.
      const source = (message as { source?: unknown }).source;
      if (typeof source !== "object" || source === null) return undefined;
      const callId = (source as { callId?: unknown }).callId;
      if (typeof callId !== "string" || callId === "") return undefined;
      if (!Object.hasOwn(base.pendingCalls, callId)) return undefined;
      const dispatched = base.pendingCalls[callId];
      const pendingCalls: Record<string, number> = {};
      for (const [id, t] of Object.entries(base.pendingCalls)) {
        if (id !== callId) pendingCalls[id] = t;
      }
      const next: SessionStatsState = { ...base, pendingCalls };
      const time = frameTime(event.time);
      if (time !== null) {
        next.toolMs += Math.max(0, time - dispatched);
      }
      return next;
    }
    case "step/end": {
      const turn = num(data?.turn);
      if (turn === null) return undefined;
      return {
        ...base,
        turns: base.lastTurn === turn ? base.turns : base.turns + 1,
        steps: base.steps + 1,
        lastTurn: turn,
        openStep: null,
      };
    }
    case "turn/end":
      // A call whose result never landed belongs to a cancelled or failed turn;
      // results always land within their turn, so drop the leftovers instead of
      // growing state forever.
      return Object.keys(base.pendingCalls).length === 0 ? undefined : { ...base, pendingCalls: {} };
    default:
      return undefined;
  }
}
