import { describe, expect, it } from "vitest";
import { appendBoundedTail, followJob, isJobRow, jobRows, JOB_OUTPUT_TAIL_CHARS } from "./jobs.js";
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


describe("job rows with DSH 0.4.0-alpha.1 additive fields", () => {
  const baseRow = {
    id: "job-1",
    kind: "pty-send",
    label: "fallback label",
    status: "running",
    startedAt: 1,
    output: { total: 0, earliest: 0 },
  };

  it("accepts attached and description without dropping the row", () => {
    expect(isJobRow({ ...baseRow, attached: true, description: "Human heading" })).toBe(true);
    expect(isJobRow({ ...baseRow, attached: true })).toBe(true);
    expect(isJobRow({ ...baseRow, description: "" })).toBe(true);
    expect(isJobRow(baseRow)).toBe(true);
  });

  it("preserves attached and description from job/list rows frames", async () => {
    const row = { ...baseRow, attached: true, description: "Seeded heading" };
    const wire = {
      open: (_endpoint: string, _args: unknown, sink: StreamSink) => {
        sink.item({ type: "rows", jobs: [row, { ...baseRow, id: "job-2", attached: true }] });
        return { item: () => undefined, end: () => undefined, cancel: () => undefined };
      },
    } as unknown as DshWire;
    const rows = await jobRows(wire, "session-1");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: "job-1",
      attached: true,
      description: "Seeded heading",
      label: "fallback label",
    });
    expect(rows[1]).toMatchObject({ id: "job-2", attached: true });
  });

  it("preserves attached and description on job/follow status rows", async () => {
    let sink: StreamSink | undefined;
    const wire = {
      open: (_endpoint: string, _args: unknown, next: StreamSink) => {
        sink = next;
        return { item: () => undefined, end: () => undefined, cancel: () => undefined };
      },
    } as unknown as DshWire;
    const frames: unknown[] = [];
    const promise = followJob(wire, { jobId: "job-1" }, (frame) => frames.push(frame));
    const row = {
      ...baseRow,
      status: "completed",
      attached: true,
      description: "Done heading",
    };
    sink?.item({ type: "status", job: row });
    const outcome = await promise;
    expect(outcome.row).toMatchObject({
      attached: true,
      description: "Done heading",
      status: "completed",
    });
    expect(frames).toHaveLength(1);
  });
});
