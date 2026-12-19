import { afterEach, describe, expect, it } from "vitest";
import {
  clearTerminalAttaches,
  dropTerminalAttach,
  openAttach,
  openAttachCount,
} from "./terminal-panel.js";
import type { DshWire, StreamSink } from "./internal/wire.js";

interface OpenedStream {
  endpoint: string;
  args: unknown;
  sink: StreamSink;
  cancelled: boolean;
}

function fakeWire(): { wire: DshWire; opened: OpenedStream[] } {
  const opened: OpenedStream[] = [];
  const wire = {
    open(endpoint: string, args: unknown, sink: StreamSink) {
      const record: OpenedStream = { endpoint, args, sink, cancelled: false };
      opened.push(record);
      return {
        item: () => undefined,
        end: () => undefined,
        cancel: () => {
          record.cancelled = true;
        },
      };
    },
  } as unknown as DshWire;
  return { wire, opened };
}

afterEach(() => {
  clearTerminalAttaches();
});

describe("terminal attach races (finding 14)", () => {
  it("rejects an attach whose stream ends right after its first frame", async () => {
    const { wire, opened } = fakeWire();
    const opening = openAttach(wire, "agent-1", "term-1");
    const stream = opened[0];
    if (stream === undefined) throw new Error("attach stream was not opened");
    // First frame and end arrive in the same tick, before the promise resumes.
    stream.sink.item({ type: "snapshot", screen: "hello", writable: true });
    stream.sink.end();
    await expect(opening).rejects.toThrow(/attach stream ended/);
    expect(openAttachCount()).toBe(0);
    expect(stream.cancelled).toBe(true);
  });

  it("rejects an attach whose stream errors before its first frame", async () => {
    const { wire, opened } = fakeWire();
    const opening = openAttach(wire, "agent-1", "term-1");
    opened[0]?.sink.error({ code: "terminal/unavailable", message: "gone", details: {} });
    await expect(opening).rejects.toThrow(/terminal\/unavailable/);
    expect(openAttachCount()).toBe(0);
    expect(opened[0]?.cancelled).toBe(true);
  });

  it("shares one attach stream between concurrent opens for the same terminal", async () => {
    const { wire, opened } = fakeWire();
    const first = openAttach(wire, "agent-1", "term-1");
    const second = openAttach(wire, "agent-1", "term-1");
    expect(opened).toHaveLength(1);
    opened[0]?.sink.item({ type: "snapshot", screen: "hi", writable: true });
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(opened).toHaveLength(1);
    expect(openAttachCount()).toBe(1);
  });

  it("a stale stream's end never deletes a newer attach for the same terminal", async () => {
    const { wire, opened } = fakeWire();
    const first = openAttach(wire, "agent-1", "term-1");
    opened[0]?.sink.item({ type: "snapshot", screen: "one", writable: true });
    await first;
    // Detach and reattach while the old stream's sink still fires its end.
    dropTerminalAttach("agent-1", "term-1");
    const second = openAttach(wire, "agent-1", "term-1");
    opened[1]?.sink.item({ type: "snapshot", screen: "two", writable: true });
    const attach = await second;
    opened[0]?.sink.end();
    expect(openAttachCount()).toBe(1);
    expect(await openAttach(wire, "agent-1", "term-1")).toBe(attach);
  });

  it("drops only the one agent's attaches when asked", async () => {
    const { wire, opened } = fakeWire();
    const a = openAttach(wire, "agent-1", "term-a");
    const b = openAttach(wire, "agent-2", "term-b");
    opened[0]?.sink.item({ type: "snapshot", screen: "a", writable: true });
    opened[1]?.sink.item({ type: "snapshot", screen: "b", writable: true });
    await Promise.all([a, b]);
    expect(openAttachCount()).toBe(2);
    const { dropTerminalAttachesForAgent } = await import("./terminal-panel.js");
    dropTerminalAttachesForAgent("agent-1");
    expect(openAttachCount()).toBe(1);
    expect(opened[0]?.cancelled).toBe(true);
    expect(opened[1]?.cancelled).toBe(false);
  });
});
