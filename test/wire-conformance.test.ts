import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PROVIDER_CAPABILITIES,
  ProviderEventSchema,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { createDshWebProvider } from "../server/provider.js";
import { DshHost } from "../server/internal/host.js";

/**
 * Downlink frame conformance against the fake host: the shapes a real dsh host
 * never produces but a future one could — an item above 64 KiB (64-bit length
 * header), one message split over continuation frames, and one frame split
 * across socket reads. Each must reassemble into the same value; surviving the
 * frame while losing its content is the failure this catches.
 */

const fake = fileURLToPath(new URL("./fake-host.mjs", import.meta.url));
const TIMEOUT = 60_000;

interface FrameValue {
  mode?: string;
  marker?: string;
}

describe("mux downlink conformance (fake host)", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "dsh-wire-frames-home-"));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-wire-frames-cwd-"));
    host = await DshHost.start({
      command: [process.execPath, fake],
      env: { ...process.env, DSH_HOME: home } as NodeJS.ProcessEnv,
      cwd,
    });
    const started = Date.now();
    while (!host.wire.connection.connected) {
      if (Date.now() - started > 15_000) {
        throw new Error(`mux never connected: ${host.wire.connection.detail ?? "no detail"}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }, TIMEOUT);

  afterAll(async () => {
    await host?.close();
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }, TIMEOUT);

  /** The first item on `$frames` for one mode; rejects on an error frame or silence. */
  function item(mode: string): Promise<FrameValue> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`$frames ${mode}: no frame arrived`));
      }, 10_000);
      host.wire.open(
        "$frames",
        { mode },
        {
          item: (value) => {
            clearTimeout(timer);
            resolve(value as FrameValue);
          },
          end: () => {},
          error: (error) => {
            clearTimeout(timer);
            reject(new Error(`$frames ${mode}: error frame ${error.code}`));
          },
        },
      );
    });
  }

  it("reassembles an item above 64 KiB (64-bit length header)", async () => {
    const value = await item("long");
    expect(value.mode).toBe("long");
    expect(value.marker).toHaveLength(70_000);
    expect(host.wire.connection.connected).toBe(true);
  }, TIMEOUT);

  it("reassembles an item in the 16-bit length range", async () => {
    const value = await item("medium");
    expect(value.mode).toBe("medium");
    expect(value.marker).toHaveLength(2_000);
    expect(host.wire.connection.connected).toBe(true);
  }, TIMEOUT);

  it("reassembles one message split over continuation frames", async () => {
    const value = await item("fragmented");
    expect(value.mode).toBe("fragmented");
    expect(value.marker).toHaveLength(8);
    expect(host.wire.connection.connected).toBe(true);
  }, TIMEOUT);

  it("reassembles one frame split across socket reads", async () => {
    const value = await item("split");
    expect(value.mode).toBe("split");
    expect(value.marker).toHaveLength(8);
    expect(host.wire.connection.connected).toBe(true);
  }, TIMEOUT);
});

/**
 * D-01 conformance: the provider requests `assistantStream: true` on
 * session/follow and renders the streamed deltas incrementally — several
 * timeline updates for one row before the turn settles, then ONE final row
 * (the durable message upserts the streamed rows; Paseo has no item removal,
 * so a second id would duplicate the message). A host that rejects the flag
 * outright must fall back to a flagless follow, not fail the session.
 */
describe("assistant stream conformance (fake host)", () => {
  const TIMEOUT = 60_000;

  /** A provider connection against the fake host with one scratch home. */
  async function harness(env: Record<string, string> = {}): Promise<{
    connection: ProviderConnection;
    events: ProviderEvent[];
    home: string;
    cwd: string;
    wait: (predicate: (event: ProviderEvent) => boolean, timeout?: number) => Promise<ProviderEvent>;
    open: () => Promise<void>;
    prompt: (text: string) => Promise<void>;
    cleanup: () => Promise<void>;
  }> {
    const home = await mkdtemp(path.join(os.tmpdir(), "dsh-stream-home-"));
    const cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-stream-cwd-"));
    const previousPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const connection = await createDshWebProvider().connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
      launch: {
        command: process.execPath,
        args: [fake],
        env: { DSH_HOME: home, ...env },
      },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => {
      ProviderEventSchema.parse(event);
      events.push(event);
    });
    const wait = async (
      predicate: (event: ProviderEvent) => boolean,
      timeout = 10_000,
    ): Promise<ProviderEvent> => {
      const started = Date.now();
      for (;;) {
        const found = events.find(predicate);
        if (found !== undefined) return found;
        if (Date.now() - started > timeout) {
          throw new Error(
            `Expected event missing; saw: ${events.map((event) => event.type).join(", ")}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const open = async (): Promise<void> => {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "s",
        history: "skip",
        config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true },
      } satisfies ProviderInput);
      await wait((event) => event.type === "session.opened" && event.sessionId === "s");
    };
    const prompt = async (text: string): Promise<void> => {
      await connection.send({
        type: "session.prompt",
        sessionId: "s",
        prompt: {
          clientMessageId: `prompt-${String(events.length)}`,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text }] },
        },
      } satisfies ProviderInput);
    };
    const cleanup = async (): Promise<void> => {
      await connection.close();
      process.env.PASEO_HOME = previousPaseoHome;
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
      await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    };
    return { connection, events, home, cwd, wait, open, prompt, cleanup };
  }

  it(
    "streams assistant deltas incrementally and settles into one row",
    async () => {
      const session = await harness();
      try {
        await session.open();
        await session.prompt("stream-me please");
        await session.wait((event) => event.type === "session.turn" && event.state === "completed");

        // The wire: the follow request carried the flag (host-recorded).
        const log = await readFile(path.join(session.home, "fake-requests.jsonl"), "utf8");
        const follows = log
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as { method: string; assistantStream?: boolean })
          .filter((row) => row.method === "session/follow");
        expect(follows.length).toBeGreaterThan(0);
        expect(follows[0]?.assistantStream).toBe(true);

        // The rendering: one streamed assistant row updated several times
        // before the turn completed, ending at the full text; the durable
        // message must NOT add a second row.
        const items = session.events.filter(
          (event) => event.type === "timeline.item" && event.item.type === "assistant_message",
        );
        if (items.every((event) => event.type !== "timeline.item")) throw new Error("no items");
        const streamed = items.filter(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "assistant_message" &&
            event.item.id.startsWith("msg-live-"),
        );
        expect(streamed.length).toBeGreaterThanOrEqual(2);
        const first = streamed[0];
        if (first?.type !== "timeline.item" || first.item.type !== "assistant_message") {
          throw new Error("unreachable");
        }
        expect(first.item.text).toBe("streamed ");
        const last = streamed[streamed.length - 1];
        if (last?.type !== "timeline.item" || last.item.type !== "assistant_message") {
          throw new Error("unreachable");
        }
        // The chunk accumulation reaches the streamed text, then the durable
        // settlement UPSERTS its full message into the same row.
        const settled = streamed[streamed.length - 2];
        if (settled?.type !== "timeline.item" || settled.item.type !== "assistant_message") {
          throw new Error("unreachable");
        }
        expect(settled.item.text).toBe("streamed reply");
        expect(last.item.text).toBe("fake reply to: stream-me please");
        expect(last.item.id).toBe(first.item.id);
        expect(settled.item.id).toBe(first.item.id);
        // Exactly one streamed row; no msg-<seq> duplicate for this message.
        expect(
          new Set(
            items.map((event) =>
              event.type === "timeline.item" && event.item.type === "assistant_message"
                ? event.item.id
                : "",
            ),
          ),
        ).toEqual(new Set([first.item.id]));

        // Mid-turn reasoning streamed under its own row, twice.
        const reasoning = session.events.filter(
          (event) => event.type === "timeline.item" && event.item.type === "reasoning",
        );
        expect(reasoning.length).toBeGreaterThanOrEqual(2);
        const reasoningLast = reasoning[reasoning.length - 1];
        if (reasoningLast?.type !== "timeline.item" || reasoningLast.item.type !== "reasoning") {
          throw new Error("unreachable");
        }
        expect(reasoningLast.item.text).toBe("thinking hard");

        // Incrementality: streamed rows landed BEFORE the turn completed.
        const completedIndex = session.events.findIndex(
          (event) => event.type === "session.turn" && event.state === "completed",
        );
        const firstStreamedIndex = session.events.indexOf(first);
        expect(firstStreamedIndex).toBeGreaterThanOrEqual(0);
        expect(firstStreamedIndex).toBeLessThan(completedIndex);
      } finally {
        await session.cleanup();
      }
    },
    TIMEOUT,
  );

  it(
    "falls back to a flagless follow when the host rejects the flag",
    async () => {
      const session = await harness({ FAKE_HOST_REJECT_ASSISTANT_STREAM: "1" });
      try {
        await session.open();
        await session.prompt("hello there");
        await session.wait((event) => event.type === "session.turn" && event.state === "completed");
        // The turn rendered through the durable path, exactly as before D-01.
        const assistant = session.events.find(
          (event) => event.type === "timeline.item" && event.item.type === "assistant_message",
        );
        if (assistant?.type !== "timeline.item" || assistant.item.type !== "assistant_message") {
          throw new Error("assistant message missing");
        }
        expect(assistant.item.text).toBe("fake reply to: hello there");
        expect(assistant.item.id).toMatch(/^msg-\d+$/);
        // The wire: one rejected flagged follow, then the flagless retry.
        const log = await readFile(path.join(session.home, "fake-requests.jsonl"), "utf8");
        const follows = log
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as { method: string; assistantStream?: boolean })
          .filter((row) => row.method === "session/follow");
        expect(follows.map((row) => row.assistantStream)).toEqual([true, false]);
      } finally {
        await session.cleanup();
      }
    },
    TIMEOUT,
  );
});
