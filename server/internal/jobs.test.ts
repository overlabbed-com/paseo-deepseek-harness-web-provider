import { describe, expect, it } from "vitest";
import { appendBoundedTail, followJob, JOB_OUTPUT_TAIL_CHARS } from "./jobs.js";
import type { DshWire, StreamSink } from "./wire.js";

describe("appendBoundedTail", () => {
  it("keeps only the trailing window", () => {
    expect(appendBoundedTail("abc", "def", 4)).toBe("cdef");
    expect(appendBoundedTail("abc", "def", 10)).toBe("abcdef");
    expect(appendBoundedTail("", "0123456789", 4)).toBe("6789");
  });
});

describe("followJob", () => {
  it("retains only a bounded tail of a noisy job's output (finding 16)", async () => {
    let sink: StreamSink | undefined;
    let cancelled = false;
    const wire = {
      open: (_endpoint: string, _args: unknown, next: StreamSink) => {
        sink = next;
        return {
          item: () => undefined,
          end: () => undefined,
          cancel: () => {
            cancelled = true;
          },
        };
      },
    } as unknown as DshWire;
    const chunksSeen: string[] = [];
    const promise = followJob(wire, { jobId: "job-16" }, (frame) => {
      if (frame.type === "output" && frame.text !== undefined) chunksSeen.push(frame.text);
    });
    const flood = "x".repeat(JOB_OUTPUT_TAIL_CHARS);
    sink?.item({ type: "output", chunks: [{ text: flood }, { text: "END-OF-JOB" }] });
    sink?.item({
      type: "status",
      job: {
        id: "job-16",
        kind: "bash",
        label: "noisy",
        status: "completed",
        startedAt: 1,
        output: { total: 2, earliest: 0 },
      },
    });
    const outcome = await promise;
    expect(outcome.text.length).toBeLessThanOrEqual(JOB_OUTPUT_TAIL_CHARS);
    expect(outcome.text.endsWith("END-OF-JOB")).toBe(true);
    expect(outcome.text.startsWith("x")).toBe(true);
    expect(chunksSeen).toHaveLength(1);
    expect(cancelled).toBe(true);
  });
});
