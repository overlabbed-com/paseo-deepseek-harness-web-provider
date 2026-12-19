import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { assistantMessageItem, reasoningItem } from "./timeline.js";

/**
 * The client-side fold that joins DSH `session/follow` assistant-stream frames
 * (start/chunk/end, wire types in dsh-api-session-controller) onto Paseo's
 * timeline. Paseo has no item removal — a repeated `timeline.item` with the
 * same id updates in place — so streamed deltas render under provisional ids
 * and the durable `assistant/message` settlement UPSERTS the same rows instead
 * of emitting a second message. That upsert is also what repairs a reconnect
 * (index gap → `broken`): the settlement's full text overwrites the partial
 * rows, and the seq→ids map keeps a later replay from duplicating them.
 */

/** One in-flight streamed attempt and its provisional timeline rows. */
export interface LiveAttempt {
  attemptId: string;
  startedAfterSeq: number;
  turn: number;
  /** Ordinal of the next expected chunk frame; a gap marks the attempt broken. */
  nextIndex: number;
  /** An index gap was seen: stop updating, let the durable settlement repair. */
  broken: boolean;
  textId: string;
  reasoningId: string;
  text: string;
  reasoning: string;
  /** Committed seq awaiting its durable event; null while still streaming. */
  settled: number | null;
}

/** Provisional row ids a streamed message settled into. */
export interface StreamedIds {
  textId: string;
  reasoningId: string;
}

export class AssistantStreamFold {
  private live: LiveAttempt | null = null;
  /** Durable seq → provisional row ids, kept so replays upsert instead of duplicating. */
  private readonly streamed = new Map<number, StreamedIds>();
  private counter = 0;

  /** Whether an attempt is being streamed right now. */
  get active(): boolean {
    return this.live !== null;
  }

  /**
   * PC-03: drop an in-flight attempt without settling it (session rebind on
   * revert). The `streamed` seq map is kept: the forked child re-serves the
   * inherited prefix at the same seqs and must upsert the same provisional ids.
   */
  discardLive(): void {
    this.live = null;
  }

  /**
   * Row ids the durable assistant/message at `seq` must upsert into, or null
   * when it was never streamed and takes the plain `msg-<seq>` path.
   */
  idsForDurable(
    seq: number,
    data: { turn?: unknown; interrupted?: unknown },
    replay: boolean,
  ): StreamedIds | null {
    const live = this.live;
    if (live !== null && live.settled === seq) return this.settleLive();
    const mapped = this.streamed.get(seq);
    if (mapped !== undefined) return mapped;
    // End frame lost: settle a live attempt whose turn matches (the host's own
    // fold matches settlements to attempts by turn; see ClientAssistantStream).
    // A broken attempt matches too — the settlement's full text is the repair.
    // This also runs on reconnect replay: the durable settlement in the
    // snapshot may be the only end signal an interrupted stream ever gets, and
    // settling into the provisional ids overwrites the partial rows instead of
    // emitting a second durable row beside them. The mapping is remembered so
    // a later replay of the same seq keeps upserting the same ids.
    if (
      live !== null &&
      live.settled === null &&
      seq > live.startedAfterSeq &&
      typeof data.turn === "number" &&
      data.turn === live.turn
    ) {
      const ids = this.settleLive();
      this.streamed.set(seq, ids);
      return ids;
    }
    return null;
  }

  /** `start` frame: adopt the attempt. Malformed frames are ignored. */
  start(frame: unknown): void {
    const f = frame as { attemptId?: unknown; startedAfterSeq?: unknown; turn?: unknown } | null;
    if (f === null || typeof f !== "object") return;
    if (typeof f.attemptId !== "string" || typeof f.turn !== "number") return;
    this.counter += 1;
    this.live = {
      attemptId: f.attemptId,
      startedAfterSeq: typeof f.startedAfterSeq === "number" ? f.startedAfterSeq : 0,
      turn: f.turn,
      nextIndex: 0,
      broken: false,
      textId: `msg-live-${this.counter}`,
      reasoningId: `reasoning-live-${this.counter}`,
      text: "",
      reasoning: "",
      settled: null,
    };
  }

  /**
   * `chunk` frame: returns the timeline items to emit for the accumulated
   * text/reasoning (empty when the frame is stale, malformed, or not rendered
   * here — tool calls arrive via their own durable events).
   */
  chunk(frame: unknown): ProviderTimelineItem[] {
    const live = this.live;
    if (live === null || live.broken) return [];
    const f = frame as { attemptId?: unknown; index?: unknown; chunk?: unknown } | null;
    if (f === null || typeof f !== "object") return [];
    if (f.attemptId !== live.attemptId) return [];
    if (typeof f.index !== "number" || f.index !== live.nextIndex) {
      live.broken = true;
      return [];
    }
    live.nextIndex += 1;
    const chunk = f.chunk as { type?: unknown; text?: unknown } | null;
    if (chunk === null || typeof chunk !== "object") return [];
    if (chunk.type === "text-delta" && typeof chunk.text === "string" && chunk.text !== "") {
      live.text += chunk.text;
      return [assistantMessageItem(live.textId, live.text)];
    }
    if (
      chunk.type === "reasoning-delta" &&
      typeof chunk.text === "string" &&
      chunk.text !== ""
    ) {
      live.reasoning += chunk.text;
      return [reasoningItem(live.reasoningId, live.reasoning)];
    }
    return [];
  }

  /**
   * `end` frame: committed outcomes record the seq→ids map and return the
   * final rows (the durable event settles into them later); abandoned
   * attempts drop the live state — their partial rows stay, and no durable
   * message follows, so nothing duplicates.
   */
  end(frame: unknown): ProviderTimelineItem[] {
    const live = this.live;
    if (live === null) return [];
    const f = frame as { attemptId?: unknown; outcome?: unknown } | null;
    if (f === null || typeof f !== "object") return [];
    if (f.attemptId !== live.attemptId) return [];
    const outcome = f.outcome as { kind?: unknown; seq?: unknown } | null;
    if (outcome === null || typeof outcome !== "object" || outcome.kind !== "committed") {
      this.live = null;
      return [];
    }
    const items: ProviderTimelineItem[] = [];
    if (live.text !== "") items.push(assistantMessageItem(live.textId, live.text));
    if (live.reasoning !== "") items.push(reasoningItem(live.reasoningId, live.reasoning));
    if (typeof outcome.seq === "number") {
      this.streamed.set(outcome.seq, { textId: live.textId, reasoningId: live.reasoningId });
      live.settled = outcome.seq;
    } else {
      this.live = null;
    }
    return items;
  }

  /**
   * Adopt a reconnect baseline (`snapshot.assistantStream.activeAttempt`):
   * reconstruct the streamed text/reasoning seen so far and emit the rows.
   */
  adoptBaseline(attempt: unknown): ProviderTimelineItem[] {
    const a = attempt as
      | {
          attemptId?: unknown;
          startedAfterSeq?: unknown;
          turn?: unknown;
          nextIndex?: unknown;
          stream?: unknown;
        }
      | null;
    if (a === null || typeof a !== "object") return [];
    if (typeof a.attemptId !== "string" || typeof a.turn !== "number") return [];
    const nextIndex = typeof a.nextIndex === "number" ? a.nextIndex : 0;
    const expanded = expandBaselineStream(
      Array.isArray(a.stream) ? a.stream : [],
      nextIndex,
    );
    // A reconnect while the same attempt is streaming describes the attempt we
    // already rendered under provisional ids. Reuse those ids (and increment
    // nothing) so the baseline and every later frame upsert the existing rows;
    // fresh ids would leave the earlier partial row beside the new one forever.
    const existing = this.live;
    const reuse = existing !== null && existing.attemptId === a.attemptId;
    if (!reuse) this.counter += 1;
    const textId = reuse ? existing.textId : `msg-live-${this.counter}`;
    const reasoningId = reuse ? existing.reasoningId : `reasoning-live-${this.counter}`;
    this.live = {
      attemptId: a.attemptId,
      startedAfterSeq: typeof a.startedAfterSeq === "number" ? a.startedAfterSeq : 0,
      turn: a.turn,
      nextIndex,
      broken: false,
      textId,
      reasoningId,
      text: expanded.text,
      reasoning: expanded.reasoning,
      settled: null,
    };
    const live = this.live;
    const items: ProviderTimelineItem[] = [];
    if (expanded.text !== "") items.push(assistantMessageItem(live.textId, expanded.text));
    if (expanded.reasoning !== "") {
      items.push(reasoningItem(live.reasoningId, expanded.reasoning));
    }
    return items;
  }

  private settleLive(): StreamedIds {
    const live = this.live;
    if (live === null) throw new Error("settleLive with no live attempt");
    this.live = null;
    return { textId: live.textId, reasoningId: live.reasoningId };
  }
}

/**
 * Reconstruct the streamed text/reasoning from a baseline's compact stream
 * records (dsh-llm AssistantStreamAccumulator shapes: text-chunks /
 * reasoning-chunks runs and raw chunks), up to `nextIndex` members. Tool-call
 * runs and unknown records are ignored — tool calls render from their durable
 * events.
 */
export function expandBaselineStream(
  records: readonly unknown[],
  nextIndex: number,
): { text: string; reasoning: string } {
  if (nextIndex <= 0) return { text: "", reasoning: "" };
  let text = "";
  let reasoning = "";
  let members = 0;
  for (const record of records) {
    if (members >= nextIndex) break;
    members += 1;
    if (typeof record !== "object" || record === null) continue;
    const r = record as { type?: unknown; texts?: unknown; chunk?: unknown };
    if (r.type === "text-chunks" && Array.isArray(r.texts)) {
      text += r.texts.filter((t): t is string => typeof t === "string").join("");
    } else if (r.type === "reasoning-chunks" && Array.isArray(r.texts)) {
      reasoning += r.texts.filter((t): t is string => typeof t === "string").join("");
    } else if (r.type === "chunk" && typeof r.chunk === "object" && r.chunk !== null) {
      const c = r.chunk as { type?: unknown; text?: unknown };
      if (c.type === "text-delta" && typeof c.text === "string") text += c.text;
      else if (c.type === "reasoning-delta" && typeof c.text === "string") reasoning += c.text;
    }
  }
  return { text, reasoning };
}
