import { describe, expect, it } from "vitest";
import { AssistantStreamFold, expandBaselineStream } from "./assistant-stream.js";

/** A chunk frame the way the wire carries it. */
function chunk(index: number, c: unknown): Record<string, any> {
  return { type: "chunk", attemptId: "a1", revision: 0, index, time: 0, chunk: c };
}

describe("assistant stream fold", () => {
  it("renders text and reasoning deltas incrementally under provisional ids", () => {
    const fold = new AssistantStreamFold();
    fold.start({ type: "start", attemptId: "a1", startedAfterSeq: 5, turn: 1, step: 1 });
    const r1 = fold.chunk(chunk(0, { type: "reasoning-delta", index: 0, text: "think" }));
    expect(r1).toHaveLength(1);
    expect(r1[0]).toMatchObject({ type: "reasoning", text: "think" });
    const r2 = fold.chunk(chunk(1, { type: "reasoning-delta", index: 1, text: "ing" }));
    expect(r2[0]).toMatchObject({ type: "reasoning", text: "thinking" });
    const t1 = fold.chunk(chunk(2, { type: "text-delta", index: 0, text: "hel" }));
    expect(t1[0]).toMatchObject({ type: "assistant_message", text: "hel" });
    const t2 = fold.chunk(chunk(3, { type: "text-delta", index: 1, text: "lo" }));
    expect(t2[0]).toMatchObject({ type: "assistant_message", text: "hello" });
    expect(fold.active).toBe(true);
  });

  it("settles a committed end frame into the provisional rows and maps the seq", () => {
    const fold = new AssistantStreamFold();
    fold.start({ type: "start", attemptId: "a1", startedAfterSeq: 5, turn: 1, step: 1 });
    fold.chunk(chunk(0, { type: "text-delta", index: 0, text: "hel" }));
    const end = fold.end({
      type: "end",
      attemptId: "a1",
      revision: 0,
      index: 1,
      outcome: { kind: "committed", eventType: "assistant/message", seq: 42 },
    });
    expect(end[0]).toMatchObject({ type: "assistant_message", text: "hel" });
    // The durable event at that seq upserts the same row instead of msg-<seq>.
    const ids = fold.idsForDurable(42, { turn: 1 }, false);
    expect(ids).not.toBeNull();
    expect(end[0]).toMatchObject({ id: ids?.textId });
    expect(fold.active).toBe(false);
    // ...and a later replay of that event keeps upserting, never duplicating.
    expect(fold.idsForDurable(42, { turn: 1 }, true)).toEqual(ids);
  });

  it("settles a durable event whose end frame was lost, by turn match", () => {
    const fold = new AssistantStreamFold();
    fold.start({ type: "start", attemptId: "a1", startedAfterSeq: 5, turn: 3, step: 1 });
    fold.chunk(chunk(0, { type: "text-delta", index: 0, text: "partial" }));
    const ids = fold.idsForDurable(9, { turn: 3 }, false);
    expect(ids).not.toBeNull();
    expect(fold.active).toBe(false);
  });

  it("marks a broken index gap and lets the durable settlement repair the rows", () => {
    const fold = new AssistantStreamFold();
    fold.start({ type: "start", attemptId: "a1", startedAfterSeq: 5, turn: 1, step: 1 });
    fold.chunk(chunk(0, { type: "text-delta", index: 0, text: "par" }));
    expect(fold.chunk(chunk(2, { type: "text-delta", index: 2, text: "tial" }))).toEqual([]);
    // No more updates after the gap...
    expect(fold.chunk(chunk(3, { type: "text-delta", index: 3, text: "x" }))).toEqual([]);
    // ...but the durable event still settles into the provisional ids.
    const ids = fold.idsForDurable(7, { turn: 1 }, false);
    expect(ids).not.toBeNull();
  });

  it("drops live state on an abandoned attempt without mapping a seq", () => {
    const fold = new AssistantStreamFold();
    fold.start({ type: "start", attemptId: "a1", startedAfterSeq: 5, turn: 1, step: 1 });
    fold.chunk(chunk(0, { type: "text-delta", index: 0, text: "partial" }));
    expect(
      fold.end({
        type: "end",
        attemptId: "a1",
        revision: 0,
        index: 1,
        outcome: { kind: "abandoned" },
      }),
    ).toEqual([]);
    expect(fold.active).toBe(false);
    expect(fold.idsForDurable(11, { turn: 1 }, false)).toBeNull();
  });

  it("ignores frames from other attempts and malformed payloads", () => {
    const fold = new AssistantStreamFold();
    fold.start({ type: "start", attemptId: "a1", startedAfterSeq: 5, turn: 1, step: 1 });
    expect(fold.chunk(chunk(0, { type: "text-delta", index: 0, text: "x" }))).toHaveLength(1);
    const stale = fold.chunk({ ...chunk(1, { type: "text-delta", index: 1, text: "y" }), attemptId: "a0" });
    expect(stale).toEqual([]);
    expect(fold.chunk(null)).toEqual([]);
    expect(fold.end(null)).toEqual([]);
    fold.start({ type: "start", attemptId: 3, turn: "x" });
    expect(fold.active).toBe(true); // malformed start ignored, a1 still live
  });

  it("reconstructs streamed rows from a reconnect baseline", () => {
    const fold = new AssistantStreamFold();
    const items = fold.adoptBaseline({
      attemptId: "a2",
      startedAfterSeq: 20,
      turn: 4,
      step: 2,
      nextIndex: 3,
      stream: [
        { type: "text-chunks", time0: 0, index: 0, dt: [1], texts: ["hello ", "world"] },
        { type: "reasoning-chunks", time0: 0, index: 0, dt: [1], texts: ["why"] },
        { type: "tool-call-chunks", time0: 0, index: 0, dt: [1], id: "t1", args: ["{}"] },
      ],
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ type: "assistant_message", text: "hello world" });
    expect(items[1]).toMatchObject({ type: "reasoning", text: "why" });
    // Live frames continue from the baseline's nextIndex.
    const next = fold.chunk({
      type: "chunk",
      attemptId: "a2",
      revision: 0,
      index: 3,
      time: 0,
      chunk: { type: "text-delta", index: 3, text: "!" },
    });
    expect(next[0]).toMatchObject({ type: "assistant_message", text: "hello world!" });
  });

  it("reuses the live attempt's ids when a reconnect baseline describes the same attempt", () => {
    const fold = new AssistantStreamFold();
    fold.start({ type: "start", attemptId: "a1", startedAfterSeq: 0, turn: 1, step: 1 });
    const before = fold.chunk(chunk(0, { type: "text-delta", index: 0, text: "hel" }));
    const baseline = fold.adoptBaseline({
      attemptId: "a1",
      startedAfterSeq: 0,
      turn: 1,
      nextIndex: 1,
      stream: [{ type: "chunk", time: 0, chunk: { type: "text-delta", text: "hel" } }],
    });
    expect(baseline).toHaveLength(1);
    expect(baseline[0]).toMatchObject({ type: "assistant_message", id: before[0]?.id, text: "hel" });
    const next = fold.chunk({
      type: "chunk",
      attemptId: "a1",
      revision: 0,
      index: 1,
      time: 0,
      chunk: { type: "text-delta", index: 1, text: "lo" },
    });
    expect(next[0]).toMatchObject({ id: before[0]?.id, text: "hello" });
  });

  it("settles a matching unresolved live attempt during replay and remembers the mapping", () => {
    const fold = new AssistantStreamFold();
    fold.start({ type: "start", attemptId: "a1", startedAfterSeq: 0, turn: 3, step: 1 });
    const before = fold.chunk(chunk(0, { type: "text-delta", index: 0, text: "par" }));
    const ids = fold.idsForDurable(9, { turn: 3 }, true);
    expect(ids).not.toBeNull();
    expect(before[0]).toMatchObject({ id: ids?.textId });
    expect(fold.active).toBe(false);
    // A second replay of the same durable message upserts the same ids.
    expect(fold.idsForDurable(9, { turn: 3 }, true)).toEqual(ids);
    // A durable message from another turn never settles a live attempt.
    fold.start({ type: "start", attemptId: "a2", startedAfterSeq: 10, turn: 4, step: 1 });
    expect(fold.idsForDurable(11, { turn: 3 }, true)).toBeNull();
    expect(fold.active).toBe(true);
  });

  it("expands a baseline up to nextIndex members only", () => {
    const full = expandBaselineStream(
      [
        { type: "text-chunks", time0: 0, index: 0, dt: [], texts: ["a"] },
        { type: "text-chunks", time0: 0, index: 0, dt: [], texts: ["b"] },
      ],
      1,
    );
    expect(full).toEqual({ text: "a", reasoning: "" });
    expect(expandBaselineStream([{ type: "text-chunks", time0: 0, index: 0, dt: [], texts: ["a"] }], 0)).toEqual({
      text: "",
      reasoning: "",
    });
  });
});
