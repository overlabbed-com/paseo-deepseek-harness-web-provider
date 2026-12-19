import { describe, expect, it } from "vitest";
import { foldSessionStats, type SessionStatsState, type WireEvent } from "./session-stats.js";

function ev(type: string, time: number | undefined, data: unknown): WireEvent {
  return time === undefined ? { type, data } : { type, time, data };
}

function fold(state: SessionStatsState | undefined, ...events: WireEvent[]): SessionStatsState | undefined {
  let next = state;
  for (const event of events) {
    // undefined = no change: the caller skips, keeping the previous state.
    const folded = foldSessionStats(next, event);
    if (folded !== undefined) next = folded;
  }
  return next;
}

function started(time = 1000, turn = 1, step = 0): SessionStatsState | undefined {
  return fold(undefined, ev("step/start", time, { turn, step }));
}

describe("foldSessionStats", () => {
  it("no-ops on uninteresting events and preserves the skipped (undefined) state", () => {
    expect(foldSessionStats(undefined, ev("user/message", 5, {}))).toBeUndefined();
    const open = started();
    expect(foldSessionStats(open, ev("tool/result", 1100, { message: { source: { callId: "x" } } }))).toBeUndefined();
  });

  it("runs the full step lifecycle: start → message closes with llm/ttft/decode", () => {
    const state = fold(
      undefined,
      ev("step/start", 1000, { turn: 1, step: 0 }),
      ev(
        "assistant/message",
        3000,
        { turn: 1, step: 0, usage: { inputTokens: 10, outputTokens: 42 } },
      ),
    );
    expect(state).toEqual({
      turns: 0,
      steps: 0,
      llmMs: 2000,
      toolMs: 0,
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
      lastTurn: null,
      openStep: null,
      pendingCalls: {},
    });
  });

  it("counts ttft/decode from the attempt's first token time", () => {
    const state = fold(
      undefined,
      ev("step/start", 1000, { turn: 1, step: 0 }),
      ev("assistant/attempt", 1500, {
        turn: 1,
        step: 0,
        stream: [{ type: "chunk", time: 1200, chunk: { type: "text-delta", text: "hi" } }],
      }),
      ev(
        "assistant/message",
        3000,
        { turn: 1, step: 0, usage: { inputTokens: 10, outputTokens: 42 } },
      ),
    );
    expect(state?.ttftMs).toBe(200); // first token 1200 − start 1000
    expect(state?.ttftSteps).toBe(1);
    expect(state?.decodeMs).toBe(1800); // message 3000 − first token 1200
    expect(state?.decodeTokens).toBe(42);
    expect(state?.llmMs).toBe(2000);
  });

  it("falls back to the message's own stream when no attempt reported a first token", () => {
    const state = fold(
      undefined,
      ev("step/start", 1000, { turn: 1, step: 0 }),
      ev(
        "assistant/message",
        3000,
        {
          turn: 1,
          step: 0,
          usage: { outputTokens: 7 },
          stream: [
            { type: "text-chunks", time0: 1100, index: 0, dt: [50, 50], texts: ["", "abc"] },
            { type: "chunk", time: 2000, chunk: { type: "text-delta", text: "" } },
          ],
        },
      ),
    );
    // First token = time0 1100 + dt[0] 50 = 1150 (first non-empty fragment of the run);
    // the empty text-delta chunk at 2000 never counts.
    expect(state?.ttftMs).toBe(150);
    expect(state?.ttftSteps).toBe(1);
    expect(state?.decodeMs).toBe(1850);
    expect(state?.decodeTokens).toBe(7);
  });

  it("never resets an already-recorded firstTokenTime from a second attempt", () => {
    const state = fold(
      undefined,
      ev("step/start", 1000, { turn: 1, step: 0 }),
      ev("assistant/attempt", 1500, {
        turn: 1,
        step: 0,
        stream: [{ type: "chunk", time: 1200, chunk: { type: "text-delta", text: "a" } }],
      }),
      // A retry attempt with an earlier-looking first token must not win.
      ev("assistant/attempt", 1500, {
        turn: 1,
        step: 0,
        stream: [{ type: "chunk", time: 1100, chunk: { type: "text-delta", text: "b" } }],
      }),
      ev("assistant/message", 3000, { turn: 1, step: 0, usage: { outputTokens: 3 } }),
    );
    expect(state?.ttftMs).toBe(200);
  });

  it("ignores attempt/message frames whose turn/step do not match the open step", () => {
    const open = started(1000, 1, 0);
    expect(
      foldSessionStats(open, ev("assistant/attempt", 1200, {
        turn: 1,
        step: 1,
        stream: [{ type: "chunk", time: 1150, chunk: { type: "text-delta", text: "x" } }],
      })),
    ).toBeUndefined();
    expect(
      foldSessionStats(open, ev("assistant/message", 2000, { turn: 2, step: 0, usage: { outputTokens: 1 } })),
    ).toBeUndefined();
  });

  it("times tool call→result pairs by callId, handling both source shapes", () => {
    const state = fold(
      undefined,
      ev("step/start", 1000, { turn: 1, step: 0 }),
      ev("tool/call", 1100, { turn: 1, step: 0, callId: "call-a", name: "ls", arguments: "{}" }),
      ev("tool/result", 1400, { turn: 1, step: 0, message: { toolCallId: "call-a", source: { callId: "call-a" }, content: "" } }),
      ev("tool/call", 1500, { turn: 1, step: 0, callId: "call-b", name: "cat", arguments: "{}" }),
      ev("tool/result", 1800, {
        turn: 1,
        step: 0,
        message: { toolCallId: "call-b", source: { kind: "tool", callId: "call-b" }, isError: false, content: "" },
      }),
    );
    expect(state?.toolMs).toBe(600); // (1400−1100) + (1800−1500)
    expect(state?.pendingCalls).toEqual({});
  });

  it("ignores a result whose callId was never dispatched, including prototype names", () => {
    const open = started();
    const withCall = foldSessionStats(open, ev("tool/call", 1100, { callId: "call-a" }));
    // Unmatched real callId.
    expect(
      foldSessionStats(withCall, ev("tool/result", 1400, { message: { source: { callId: "call-z" } } })),
    ).toBeUndefined();
    // Prototype property name with no recorded call: own-key semantics must treat it
    // as unmatched, not inherit Object.prototype.constructor.
    expect(
      foldSessionStats(open, ev("tool/result", 1400, { message: { source: { callId: "constructor" } } })),
    ).toBeUndefined();
    expect(foldSessionStats(open, ev("tool/result", 1400, { message: { source: { callId: "toString" } } }))).toBeUndefined();
    // And the real recorded call still resolves afterwards.
    const settled = foldSessionStats(withCall, ev("tool/result", 1400, { message: { source: { kind: "tool", callId: "call-a" } } }));
    expect(settled?.toolMs).toBe(300);
    expect(settled?.pendingCalls).toEqual({});
  });

  it("counts one turn per new turn at step/end, and every closed step", () => {
    const state = fold(
      undefined,
      ev("step/start", 1000, { turn: 1, step: 0 }),
      ev("step/end", 1100, { turn: 1 }),
      ev("step/start", 1200, { turn: 1, step: 1 }),
      ev("step/end", 1300, { turn: 1 }),
      ev("step/start", 1400, { turn: 2, step: 0 }),
      ev("step/end", 1500, { turn: 2 }),
    );
    expect(state?.turns).toBe(2);
    expect(state?.steps).toBe(3);
    expect(state?.lastTurn).toBe(2);
    expect(state?.openStep).toBeNull();
  });

  it("clears leftover pending calls at turn/end, and no-ops when none are pending", () => {
    const state = fold(
      undefined,
      ev("tool/call", 1000, { callId: "orphan" }),
      ev("turn/end", 2000, { turn: 1 }),
    );
    expect(state?.pendingCalls).toEqual({});
    expect(foldSessionStats(state, ev("turn/end", 3000, { turn: 2 }))).toBeUndefined();
  });

  it("skips time-derived accumulation when a frame carries no time", () => {
    // step/start without time: the step never opens, so the whole event is skipped.
    expect(foldSessionStats(undefined, ev("step/start", undefined, { turn: 1, step: 0 }))).toBeUndefined();
    // tool/call without time: no dispatch record to pair against.
    const open = started();
    expect(foldSessionStats(open, ev("tool/call", undefined, { callId: "call-a" }))).toBeUndefined();
    // tool/result without time: the pending entry is still consumed, toolMs uncounted.
    const withCall = foldSessionStats(open, ev("tool/call", 1100, { callId: "call-a" }));
    const settled = foldSessionStats(withCall, ev("tool/result", undefined, { message: { source: { callId: "call-a" } } }));
    expect(settled?.toolMs).toBe(0);
    expect(settled?.pendingCalls).toEqual({});
    // assistant/message without time: the step still closes (no double-close), ttft
    // still accrues from the step's own clocks, llm/decode stay uncounted.
    const ttftOnly = fold(
      open,
      ev("assistant/attempt", 1100, {
        turn: 1,
        step: 0,
        stream: [{ type: "chunk", time: 1200, chunk: { type: "text-delta", text: "a" } }],
      }),
      ev("assistant/message", undefined, { turn: 1, step: 0, usage: { outputTokens: 5 } }),
    );
    expect(ttftOnly?.openStep).toBeNull();
    expect(ttftOnly?.ttftMs).toBe(200);
    expect(ttftOnly?.ttftSteps).toBe(1);
    expect(ttftOnly?.llmMs).toBe(0);
    expect(ttftOnly?.decodeMs).toBe(0);
    expect(ttftOnly?.decodeTokens).toBe(0);
  });

  it("is pure: folding never mutates the input state", () => {
    const open = started(1000, 1, 0);
    const snapshot = structuredClone(open);
    foldSessionStats(open, ev("tool/call", 1100, { callId: "call-a" }));
    expect(open).toEqual(snapshot);
  });
});
