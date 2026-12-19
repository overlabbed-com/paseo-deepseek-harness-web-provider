import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import { DshHost } from "./internal/host.js";

/**
 * Live probe: the dsh web host's session/fork contract (PC-02/03/04 + D-09).
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-fork.test.ts
 *
 * Boots one real host, runs one real turn, then forks the session two ways:
 * the documented default (no atSeq — latest completed-turn prefix) and an
 * out-of-range boundary (session/fork-unavailable). A follow on the child
 * must report isSeeded and replay the inherited prefix — the seed the
 * provider's revert rebind replays. Wire shapes are the ones read from the
 * 0.2.2-rc.3 asar (dsh-api-session-controller lib/typert.host.js 'session/fork');
 * this probe proves them against the running host.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 300_000;

async function dshBinary(): Promise<string> {
  const { stdout } = await execCommand("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

live("dsh web host session/fork contract", () => {
  let home: string;
  let cwd: string;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "dsh-fork-"));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-fork-cwd-"));
  }, TIMEOUT);

  afterAll(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it(
    "forks a real session into a seeded child and refuses a bad boundary",
    async () => {
      const host = await DshHost.start({
        command: [await dshBinary()],
        env: { ...process.env, DSH_HOME: home } as Record<string, string>,
        cwd,
      });
      try {
        const created = await host.wire.call("session/create", { request: { cwd } });
        if (!created.ok) throw new Error(`create failed: ${JSON.stringify(created.error)}`);
        const sessionId = (created.value as { sessionId: string }).sessionId;
        console.log(`PROBE session=${sessionId}`);

        // One real turn so the log holds a completed-turn prefix to fork from.
        const prompt = await host.wire.call("session/prompt", {
          request: {
            requestId: "probe-fork-turn-1",
            sessionId,
            mode: "queue",
            content: [{ type: "text", text: "Reply with the single word: forked." }],
          },
        });
        console.log(`PROBE prompt ok=${String(prompt.ok)}`);
        if (prompt.ok) {
          const waited = await host.wire.call(
            "session/wait",
            { request: { sessionId } },
            AbortSignal.timeout(180_000),
          );
          console.log(`PROBE wait ok=${String(waited.ok)}`);
        }

        // The documented default: no atSeq — latest completed-turn prefix.
        const forked = await host.wire.call("session/fork", { request: { sessionId } });
        console.log(
          `PROBE fork ok=${String(forked.ok)} value=${JSON.stringify(forked.value)?.slice(0, 120) ?? JSON.stringify(forked.error).slice(0, 200)}`,
        );
        expect(forked.ok).toBe(true);
        const childId = (forked.value as { sessionId?: unknown }).sessionId;
        expect(typeof childId).toBe("string");
        expect(childId).toMatch(/^session-/);
        expect(childId).not.toBe(sessionId);

        // An exact boundary the log cannot have: the host's own refusal.
        const badBoundary = await host.wire.call("session/fork", {
          request: { sessionId, atSeq: 999_999 },
        });
        console.log(
          `PROBE fork-bad ok=${String(badBoundary.ok)} code=${badBoundary.ok ? "" : String(badBoundary.error.code)}`,
        );
        expect(badBoundary.ok).toBe(false);
        if (!badBoundary.ok) {
          expect(badBoundary.error.code).toBe("session/fork-unavailable");
        }

        // The child is a seeded session: its follow baseline replays the
        // inherited prefix under the original seqs.
        const childIdValue = childId as string;
        const childState = await host.wire.call("session/state", {
          request: { sessionId: childIdValue },
        });
        console.log(`PROBE child-state ok=${String(childState.ok)}`);
        expect(childState.ok).toBe(true);

        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("child follow timed out")), 30_000);
          const stream = host.wire.open(
            "session/follow",
            { request: { address: { kind: "session", sessionId: childIdValue } } },
            {
              item: (value) => {
                const frame = value as { type?: string; header?: { isSeeded?: boolean }; records?: unknown[] };
                if (frame.type !== "snapshot") return;
                clearTimeout(timer);
                console.log(
                  `PROBE child-snapshot isSeeded=${String(frame.header?.isSeeded)} records=${String(frame.records?.length ?? 0)}`,
                );
                expect(frame.header?.isSeeded).toBe(true);
                stream.cancel();
                resolve();
              },
              end: () => {},
              error: (error) => {
                clearTimeout(timer);
                reject(new Error(`child follow failed: ${error.message}`));
              },
            },
          );
        });
      } finally {
        await host.close().catch(() => undefined);
      }
    },
    TIMEOUT,
  );
});
