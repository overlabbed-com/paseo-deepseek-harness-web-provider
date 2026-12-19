import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import { DshHost } from "./internal/host.js";

/**
 * Live probe: the dsh web host's cold-session contract across a restart.
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-resume.test.ts
 *   (DSH_WEB_LIVE_HOME=~/.dsh runs it against the real, credentialed home)
 *
 * Phase 1 boots a host, creates a session, runs one real turn, and closes the
 * host GRACEFULLY (SIGTERM — the path DshHost.close gives it). Phase 2 boots a
 * fresh host on the same home and asks, in order: does session/state know the
 * id, and does session/prompt admit a turn for it. The PROBE lines document
 * the contract the provider's reopen path must be written against.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 300_000;

async function dshBinary(): Promise<string> {
  const { stdout } = await execCommand("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

live("dsh web host cold-session contract", () => {
  let home: string;
  let cwd: string;
  let sessionId = "";

  beforeAll(async () => {
    home = process.env.DSH_WEB_LIVE_HOME ?? (await mkdtemp(path.join(os.tmpdir(), "dsh-resume-")));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-resume-cwd-"));
  }, TIMEOUT);

  afterAll(async () => {
    // Never delete a caller-supplied home (DSH_WEB_LIVE_HOME=~/.dsh is the real one).
    if (process.env.DSH_WEB_LIVE_HOME === undefined) {
      await rm(home, { recursive: true, force: true });
    }
    await rm(cwd, { recursive: true, force: true });
  });

  it(
    "answers state and prompt for a session persisted by a closed host",
    async () => {
      // Phase 1 — host A: create, one real turn, graceful close.
      const hostA = await DshHost.start({
        command: [await dshBinary()],
        env: { ...process.env, DSH_HOME: home } as Record<string, string>,
        cwd,
      });
      try {
        const created = await hostA.wire.call("session/create", { request: { cwd } });
        if (!created.ok) throw new Error(`create failed: ${JSON.stringify(created.error)}`);
        sessionId = (created.value as { sessionId: string }).sessionId;
        console.log(`PROBE phase1 session=${sessionId}`);

        const prompt = await hostA.wire.call("session/prompt", {
          request: {
            requestId: "probe-turn-1",
            sessionId,
            mode: "queue",
            content: [{ type: "text", text: "Reply with the single word: remembered." }],
          },
        });
        console.log(`PROBE phase1 prompt ok=${String(prompt.ok)}`);
        if (prompt.ok) {
          const waited = await hostA.wire.call(
            "session/wait",
            { request: { sessionId } },
            AbortSignal.timeout(180_000),
          );
          console.log(`PROBE phase1 wait ok=${String(waited.ok)}`);
        }
      } finally {
        // Graceful close: SIGTERM, the flush path.
        await hostA.close();
        console.log("PROBE phase1 host closed (SIGTERM)");
      }

      // Phase 2 — host B: a brand-new process on the same home.
      const hostB = await DshHost.start({
        command: [await dshBinary()],
        env: { ...process.env, DSH_HOME: home } as Record<string, string>,
        cwd,
      });
      try {
        // The discriminator the provider relies on: an unknown id must fail.
        const bogus = await hostB.wire.call("session/state", {
          request: { sessionId: "session-bogus-00000000" },
        });
        console.log(`PROBE phase2 bogus-state ok=${String(bogus.ok)} (expected false)`);

        const state = await hostB.wire.call("session/state", { request: { sessionId } });
        console.log(
          `PROBE phase2 state ok=${String(state.ok)} ${
            state.ok
              ? `value=${JSON.stringify(state.value)?.slice(0, 200)}`
              : `error=${JSON.stringify(state.error).slice(0, 200)}`
          }`,
        );

        const prompt2 = await hostB.wire.call("session/prompt", {
          request: {
            requestId: "probe-turn-2",
            sessionId,
            mode: "queue",
            content: [{ type: "text", text: "What did I ask you to reply with?" }],
          },
        });
        console.log(
          `PROBE phase2 prompt ok=${String(prompt2.ok)} error=${prompt2.ok ? "" : JSON.stringify(prompt2.error).slice(0, 200)}`,
        );
        if (prompt2.ok) {
          await hostB.wire.call(
            "session/wait",
            { request: { sessionId } },
            AbortSignal.timeout(180_000),
          );
        }
        // The verdict is read from the PROBE lines, not asserted: this run
        // documents what the host does before the provider fix pins it.
        expect(sessionId).toMatch(/^session-/);
      } finally {
        await hostB.close().catch(() => undefined);
      }
    },
    TIMEOUT,
  );
});
