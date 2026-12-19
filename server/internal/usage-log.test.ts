import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { appendUsageRow, usageLogWriter } from "./usage-log.js";

let dir: string;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined as unknown as string;
});

describe("usage log", () => {
  it("writes one JSONL row per turn, carrying DSH's figures verbatim", async () => {
    dir = await mkdtemp(join(tmpdir(), "dsh-usage-"));
    const stats = { turns: 1, steps: 1, llmMs: 1500, toolMs: 200, ttftMs: 120, ttftSteps: 1, decodeMs: 400, decodeTokens: 7 };
    await appendUsageRow(dir, "session-a", {
      time: "t",
      turnId: "turn-1",
      inputTokens: 11,
      cachedInputTokens: 5,
      outputTokens: 7,
      sessionStats: stats,
    });
    await appendUsageRow(dir, "session-a", {
      time: "t2",
      turnId: "turn-2",
      inputTokens: 11,
      cachedInputTokens: 5,
      outputTokens: 7,
    });
    const lines = (await readFile(join(dir, "session-a.jsonl"), "utf8")).split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual({
      time: "t",
      turnId: "turn-1",
      inputTokens: 11,
      cachedInputTokens: 5,
      outputTokens: 7,
      sessionStats: stats,
    });
    // No rate-table cost anywhere: the row carries DSH's numbers only.
    expect(lines.some((line) => line.includes("costUsd"))).toBe(false);
  });

  it("survives a failed append without an unhandled rejection", async () => {
    // 2026-11-21: a full disk (ENOSPC) made the append reject, and the
    // bookkeeping promise derived from it rejected unhandled — Node 24 exits on
    // that, so the whole provider plugin died and the DSH provider vanished.
    // A logging failure must cost the row, never the process.
    dir = await mkdtemp(join(tmpdir(), "dsh-usage-"));
    const fileAsDir = join(dir, "not-a-directory");
    await writeFile(fileAsDir, "");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      // The append itself must reject (it cannot create the file under a
      // regular file); the point is what the writer's bookkeeping does with it.
      await appendUsageRow(fileAsDir, "session-a", {
        time: "t",
        turnId: "turn-1",
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 1,
      }).catch(() => undefined);
      // `unhandledRejection` is emitted once the microtask queue drains, so
      // yield one macrotask (no wall-clock duration) and let it surface.
      await setImmediate();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it("refuses session ids that could escape the directory", async () => {
    dir = await mkdtemp(join(tmpdir(), "dsh-usage-"));
    const write = usageLogWriter(dir);
    write("../escape", { time: "t", turnId: "x", inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 });
    write("a/b", { time: "t", turnId: "x", inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 });
    // Give the fire-and-forget appends a tick, then confirm nothing landed.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(readFile(join(dir, "escape.jsonl"))).rejects.toThrow();
    await expect(readFile(join(dir, "b.jsonl"))).rejects.toThrow();
  });
});
