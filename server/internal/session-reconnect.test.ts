import { describe, expect, it } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { Session } from "./session.js";
import type { DshResult, DshWire, StreamHandle, StreamSink } from "./wire.js";

/**
 * Reconnect and rewind state-machine regressions (audit findings 3-6).
 *
 * These tests drive a real Session over a scripted wire instead of the fake
 * host's timers: the snapshot, live events and stream lifecycle are delivered
 * in the exact order each race needs, so the assertions are deterministic.
 */

type Handler = (args: unknown) => DshResult | Promise<DshResult>;

interface StreamRecord {
  endpoint: string;
  args: unknown;
  sink: StreamSink;
  cancelled: boolean;
}

class ScriptedWire {
  readonly connection = { connected: true };
  readonly calls: Array<{ endpoint: string; args: unknown }> = [];
  readonly streams: StreamRecord[] = [];
  private readonly handlers = new Map<string, Handler>();

  handle(endpoint: string, handler: Handler): void {
    this.handlers.set(endpoint, handler);
  }

  async call(endpoint: string, args: unknown): Promise<DshResult> {
    this.calls.push({ endpoint, args });
    const handler = this.handlers.get(endpoint);
    if (handler !== undefined) return await handler(args);
    if (endpoint === "session/create") {
      return { ok: true, value: { sessionId: "session-scripted" } };
    }
    if (endpoint === "session/fork") {
      return { ok: true, value: { sessionId: "session-child" } };
    }
    if (endpoint === "session/prompt") {
      return { ok: true, value: { accepted: true } };
    }
    if (endpoint === "agentPresets/list") {
      return {
        ok: true,
        value: { presets: [{ id: "standard", isDefault: true, name: "Standard" }] },
      };
    }
    if (endpoint === "permissionPresets/catalog") {
      return {
        ok: true,
        value: {
          options: [
            { value: "workspace-write", name: "Workspace write" },
            { value: "read-only", name: "Read only" },
          ],
        },
      };
    }
    if (endpoint === "commands/list") return { ok: true, value: [] };
    if (endpoint === "skills/list") return { ok: true, value: { skills: [] } };
    return { ok: true, value: {} };
  }

  open(endpoint: string, args: unknown, sink: StreamSink): StreamHandle {
    const record: StreamRecord = { endpoint, args, sink, cancelled: false };
    this.streams.push(record);
    return {
      item: () => undefined,
      end: () => undefined,
      cancel: () => {
        record.cancelled = true;
      },
    };
  }

  onConnection(): () => void {
    return () => undefined;
  }

  streamCount(endpoint: string): number {
    return this.streams.filter((entry) => entry.endpoint === endpoint).length;
  }

  stream(endpoint: string, index = 0): StreamRecord {
    const found = this.streams.filter((entry) => entry.endpoint === endpoint);
    const record = found[index];
    if (record === undefined) throw new Error(`No ${endpoint} stream at index ${String(index)}`);
    return record;
  }
}

type Emitted = ProviderEvent & { type: string; [key: string]: unknown };

function sessionWith(wire: ScriptedWire) {
  const events: Emitted[] = [];
  const session = new Session({
    id: "paseo-1",
    config: { cwd: "/tmp", env: {}, settings: {}, mcpServers: {}, persist: true },
    wire: wire as unknown as DshWire,
    capabilities: [],
    catalog: () => null,
    emit: (event: ProviderEvent) => {
      events.push(event as unknown as Emitted);
    },
    onClosed: () => undefined,
    answerWaterfall: async () => ({ ok: true, value: null }),
  });
  return { session, events };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${message}`);
}

async function openScripted(
  wire: ScriptedWire,
  session: Session,
  history: "replay" | "skip" = "skip",
): Promise<void> {
  const opening = session.open("open-req", undefined, history);
  await waitFor(() => wire.streamCount("session/follow") === 1, "follow stream");
  wire.stream("session/follow", 0).sink.item({
    type: "snapshot",
    projections: { values: {} },
    records: [],
  });
  await opening;
}

async function promptText(
  session: Session,
  events: Emitted[],
  text: string,
  clientMessageId: string,
): Promise<string> {
  await session.prompt({
    clientMessageId,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text }] },
  });
  const result = events.find(
    (event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
  );
  const body = result?.result as { type?: unknown; turnId?: unknown } | undefined;
  if (body?.type !== "turn" || typeof body.turnId !== "string") {
    throw new Error("prompt was not admitted as a turn");
  }
  return body.turnId;
}

describe("Session reconnect replay (findings 3-6)", () => {
  it("keeps live turn ids and the pending turn queue across a snapshot replay (finding 3)", async () => {
    const wire = new ScriptedWire();
    const { session, events } = sessionWith(wire);
    await openScripted(wire, session);
    const follow = wire.stream("session/follow");
    const idA = await promptText(session, events, "turn a", "prompt-a");
    follow.sink.item({
      type: "event",
      event: { type: "turn/start", data: { turn: 1 }, seq: 0, time: 1 },
    });
    const startedA = events.find((event) => event.type === "session.turn" && event.state === "started");
    expect(startedA?.turnId).toBe(idA);

    const idB = await promptText(session, events, "turn b", "prompt-b");
    expect(idB).not.toBe(idA);

    // Reconnect: the snapshot replays durable history while A is live and B is queued.
    follow.sink.item({
      type: "snapshot",
      projections: { values: {} },
      records: [
        {
          type: "event",
          event: {
            type: "user/message",
            data: {
              source: { kind: "user", rpcId: "prompt-a" },
              content: [{ type: "text", text: "turn a" }],
            },
            seq: 0,
            time: 1,
          },
        },
        { type: "event", event: { type: "turn/start", data: { turn: 1 }, seq: 1, time: 2 } },
      ],
    });

    // The live turn still ends under the id Paseo was told at its start.
    follow.sink.item({
      type: "event",
      event: { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } }, seq: 2, time: 3 },
    });
    const completedA = events.find(
      (event) => event.type === "session.turn" && event.state === "completed",
    );
    expect(completedA?.turnId).toBe(idA);

    // B's turn/start adopts B's original prompt id, not a random one.
    follow.sink.item({
      type: "event",
      event: { type: "turn/start", data: { turn: 2 }, seq: 3, time: 4 },
    });
    const started = events.filter(
      (event) => event.type === "session.turn" && event.state === "started",
    );
    expect(started.at(-1)?.turnId).toBe(idB);
  });

  it("reuses provisional stream ids across a mid-stream reconnect and settles once (finding 4)", async () => {
    const wire = new ScriptedWire();
    const { session, events } = sessionWith(wire);
    await openScripted(wire, session);
    const follow = wire.stream("session/follow");
    follow.sink.item({
      type: "assistant-stream",
      frame: { type: "start", attemptId: "attempt-1", startedAfterSeq: 0, turn: 1, step: 1 },
    });
    follow.sink.item({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "attempt-1",
        revision: 0,
        index: 0,
        time: 1,
        chunk: { type: "text-delta", text: "hel" },
      },
    });
    const firstRow = events.find(
      (event) =>
        event.type === "timeline.item" &&
        (event.item as { type?: unknown }).type === "assistant_message",
    );
    const rowId = (firstRow?.item as { id?: unknown } | undefined)?.id;
    expect(typeof rowId).toBe("string");

    // Socket drops and the host reconnects mid-attempt: the new snapshot carries the baseline.
    follow.sink.item({
      type: "snapshot",
      projections: { values: {} },
      records: [],
      assistantStream: {
        activeAttempt: {
          attemptId: "attempt-1",
          startedAfterSeq: 0,
          turn: 1,
          nextIndex: 1,
          stream: [{ type: "chunk", time: 1, chunk: { type: "text-delta", text: "hel" } }],
        },
      },
    });
    follow.sink.item({
      type: "assistant-stream",
      frame: {
        type: "chunk",
        attemptId: "attempt-1",
        revision: 0,
        index: 1,
        time: 2,
        chunk: { type: "text-delta", text: "lo" },
      },
    });
    follow.sink.item({
      type: "event",
      event: {
        type: "assistant/message",
        seq: 7,
        time: 3,
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: "text", text: "hello" }] },
        },
      },
    });
    // A later replay of the same durable message must upsert the same provisional row.
    follow.sink.item({
      type: "snapshot",
      projections: { values: {} },
      records: [
        {
          type: "event",
          event: {
            type: "assistant/message",
            seq: 7,
            time: 3,
            data: {
              turn: 1,
              step: 1,
              message: { content: [{ type: "text", text: "hello" }] },
            },
          },
        },
      ],
    });

    const rows = new Map<string, { id: string; text?: string }>();
    for (const event of events) {
      if (event.type !== "timeline.item") continue;
      const item = event.item as { type?: unknown; id?: unknown; text?: unknown };
      if (item.type === "assistant_message" && typeof item.id === "string") {
        rows.set(item.id, { id: item.id, text: typeof item.text === "string" ? item.text : "" });
      }
    }
    expect([...rows.keys()]).toEqual([rowId]);
    expect(rows.get(rowId as string)?.text).toBe("hello");
  });

  it("moves the projection stream to the forked child on rewind (finding 5)", async () => {
    const wire = new ScriptedWire();
    const { session, events } = sessionWith(wire);
    await openScripted(wire, session);
    const oldProjection = wire.stream("session/observeProjections", 0);
    expect(oldProjection.args).toEqual({ request: { sessionId: "session-scripted" } });

    const reverting = session.revert(0, "conversation");
    await waitFor(() => wire.streamCount("session/follow") === 2, "fork follow stream");
    wire.stream("session/follow", 1).sink.item({
      type: "snapshot",
      projections: { values: {} },
      records: [],
    });
    await reverting;

    expect(oldProjection.cancelled).toBe(true);
    expect(wire.streamCount("session/observeProjections")).toBe(2);
    const newProjection = wire.stream("session/observeProjections", 1);
    expect(newProjection.args).toEqual({ request: { sessionId: "session-child" } });
    newProjection.sink.item({
      type: "projection",
      changes: [{ key: "permissions", val: { currentValue: "read-only" } }],
    });
    const config = events.findLast((event) => event.type === "session.config");
    const settings = (config?.config as { settings?: Array<{ id?: string; value?: unknown }> })
      ?.settings;
    expect(settings?.find((setting) => setting.id === "permission_preset")?.value).toBe(
      "read-only",
    );
  });

  it("buffers live frames until the resumed snapshot has been replayed (finding 6)", async () => {
    const wire = new ScriptedWire();
    let presetsRequested = false;
    let releasePresets: (() => void) | undefined;
    wire.handle("agentPresets/list", () => {
      presetsRequested = true;
      return new Promise<DshResult>((resolve) => {
        releasePresets = () =>
          resolve({
            ok: true,
            value: { presets: [{ id: "standard", isDefault: true, name: "Standard" }] },
          });
      });
    });
    const { session, events } = sessionWith(wire);
    const opening = session.open("open-6", undefined, "replay");
    await waitFor(() => wire.streamCount("session/follow") === 1, "follow stream");
    const follow = wire.stream("session/follow", 0);
    follow.sink.item({
      type: "snapshot",
      projections: { values: {} },
      records: [{ type: "event", event: { type: "turn/start", data: { turn: 1 }, seq: 0, time: 1 } }],
    });
    await waitFor(() => presetsRequested, "open to reach the preset call after the snapshot");

    // The turn ends live while open() is still before replay.
    follow.sink.item({
      type: "event",
      event: { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } }, seq: 1, time: 2 },
    });
    releasePresets?.();
    await opening;

    // No live turn was started for Paseo by this resume, so no stale current turn may block a rewind.
    expect(events.some((event) => event.type === "session.turn")).toBe(false);
    let revertError: unknown;
    const reverting = session.revert(0, "conversation").catch((error: unknown) => {
      revertError = error;
    });
    await waitFor(
      () => wire.streamCount("session/follow") === 2 || revertError !== undefined,
      "rewind to proceed",
    );
    if (revertError === undefined) {
      wire.stream("session/follow", 1).sink.item({
        type: "snapshot",
        projections: { values: {} },
        records: [],
      });
    }
    await reverting;
    expect(revertError).toBeUndefined();
    expect(wire.calls.some((call) => call.endpoint === "session/fork")).toBe(true);
  });
});
