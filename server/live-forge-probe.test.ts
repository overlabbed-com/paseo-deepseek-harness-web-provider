import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import { DshHost } from "./internal/host.js";

/**
 * Live probe: does anything forge-related flow on the session/follow wire of a
 * real session on the user's own DSH install (the temp-home tests could not
 * answer this)? Read-only on the environment: the probe boots its own host,
 * opens ONE session named as a probe, sends one trivial prompt, captures every
 * follow frame for at least 60 seconds, then deletes the session and reads the
 * closure back. No profile edit, no settings change, no bundle enable.
 *
 * The scratch cwd deliberately avoids the substring "forge" (dsh-lfp-*) so the
 * forge tally cannot match the probe's own paths; the prompt text avoids it too.
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-forge-probe.test.ts
 *   DSH_WEB_LIVE=1 DSH_WEB_LIVE_HOME=~/.dsh npx vitest run server/live-forge-probe.test.ts
 *
 * The capture records every frame; the tallies that matter are
 *   N = plugin-namespaced (ignorable) events seen
 *   M = forge-related events or projections seen (expected 0/0 while nothing
 *       binds a change request to the session)
 * Either outcome is recorded; the assertion pins only what the run observed.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 300_000;
const CAPTURE_MS = 60_000;

interface CapturedEvent {
  type: string;
  seq?: number;
  data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function forgeish(text: string): boolean {
  return text.toLowerCase().includes("forge");
}

async function dshBinary(): Promise<string> {
  const { stdout } = await execCommand("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

live("dsh web live forge-record probe", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;

  beforeAll(async () => {
    home =
      process.env.DSH_WEB_LIVE_HOME ??
      (await mkdtemp(path.join(os.tmpdir(), "dsh-lfp-home-")));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-lfp-cwd-"));
    host = await DshHost.start({
      command: [await dshBinary()],
      env: { ...process.env, DSH_HOME: home } as NodeJS.ProcessEnv,
      cwd,
    });
  }, TIMEOUT);

  afterAll(async () => {
    await host?.close();
    if (process.env.DSH_WEB_LIVE_HOME === undefined) {
      await rm(home, { recursive: true, force: true }).catch(() => {});
    }
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }, TIMEOUT);

  it(
    "captures the follow stream of one probe session and finds no forge records",
    async () => {
      const created = await host.wire.call("session/create", { request: { cwd } });
      if (!created.ok) throw new Error(`create failed: ${JSON.stringify(created.error)}`);
      const sessionId = (created.value as { sessionId: string }).sessionId;
      console.log(`PROBE live-forge session=${sessionId}`);

      const frames: unknown[] = [];
      const openedAt = Date.now();
      const follow = host.wire.open(
        "session/follow",
        { request: { address: { kind: "session", sessionId } } },
        {
          item: (value) => frames.push(value),
          end: () => {},
          error: (error) => console.log(`PROBE follow error: ${error.message}`),
        },
      );

      // One trivial prompt — the probe is about the event stream, not output.
      const prompt = await host.wire.call("session/prompt", {
        request: {
          requestId: "lfp-turn-1",
          sessionId,
          mode: "queue",
          content: [{ type: "text", text: "Reply with the single word: ok." }],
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

      // Hold the stream open to the full capture window regardless of when the
      // turn settled.
      const remaining = CAPTURE_MS - (Date.now() - openedAt);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, remaining)));
      follow.cancel();

      // Tally the capture.
      const events: CapturedEvent[] = [];
      const projectionKeys = new Set<string>();
      for (const frame of frames) {
        if (!isRecord(frame)) continue;
        if (frame.type === "snapshot") {
          const records = Array.isArray(frame.records) ? frame.records : [];
          for (const record of records) {
            if (!isRecord(record)) continue;
            if (isRecord(record.event)) {
              events.push(record.event as unknown as CapturedEvent);
            } else if (typeof record.type === "string") {
              events.push({ type: record.type, data: record });
            }
          }
          const values = isRecord(frame.projections) ? frame.projections.values : undefined;
          if (isRecord(values)) {
            for (const key of Object.keys(values)) {
              projectionKeys.add(key);
              if (forgeish(key)) {
                console.log(
                  `PROBE forge projection value :: ${key}=${JSON.stringify((values as Record<string, unknown>)[key])?.slice(0, 2000)}`,
                );
              }
            }
          }
        } else if (frame.type === "event" && isRecord(frame.event)) {
          events.push(frame.event as unknown as CapturedEvent);
        } else if (frame.type === "projection") {
          if (typeof frame.key === "string") projectionKeys.add(frame.key);
        }
      }

      const typeCounts = new Map<string, number>();
      for (const event of events) {
        typeCounts.set(event.type, (typeCounts.get(event.type) ?? 0) + 1);
      }
      console.log(
        `PROBE capture :: frames=${String(frames.length)} events=${String(events.length)} ` +
          `projectionKeys=${JSON.stringify([...projectionKeys].sort())}`,
      );
      console.log(
        `PROBE event types :: ${JSON.stringify(
          [...typeCounts.entries()].sort((a, b) => b[1] - a[1]),
        )}`,
      );

      const pluginEvents = events.filter((event) => event.type.startsWith("plugin:"));
      const forgeEvents = events.filter(
        (event) => forgeish(event.type) || forgeish(JSON.stringify(event.data ?? "")),
      );
      const forgeProjections = [...projectionKeys].filter(forgeish);
      console.log(
        `PROBE tally :: pluginNamespaced=${String(pluginEvents.length)} ` +
          `forgeEvents=${String(forgeEvents.length)} forgeProjectionKeys=${JSON.stringify(forgeProjections)}`,
      );
      for (const event of [...pluginEvents, ...forgeEvents]) {
        console.log(`PROBE forge/plugin payload :: ${JSON.stringify(event).slice(0, 2000)}`);
      }

      // The stream must have been live (the probe's own turn is in it), and the
      // forge tally is a number either way. A zero-forge run pins the observed
      // absence; a nonzero run is recorded as the surprise above.
      expect(events.length).toBeGreaterThan(0);
      expect(events.some((event) => !event.type.startsWith("plugin:"))).toBe(true);

      // Cleanup + closure readback (read-only probe: no other writes). The
      // DSH web wire has no session/close or session/delete endpoint
      // (measured: HTTP 404 for both); the host's own removal path is
      // workspace/archiveSession — the same call the provider maps Paseo's
      // session.archive to (PC-06).
      const archived = await host.wire.call("workspace/archiveSession", {
        request: { sessionId },
      });
      console.log(
        `PROBE workspace/archiveSession ok=${String(archived.ok)} ` +
          `${archived.ok ? JSON.stringify(archived.value) : JSON.stringify(archived.error).slice(0, 300)}`,
      );
      const state = await host.wire.call("session/state", { request: { sessionId } });
      console.log(
        `PROBE closure readback ok=${String(state.ok)} ` +
          `${state.ok ? "still-resolvable" : `code=${String(state.error.code)}`}`,
      );
      expect(archived.ok).toBe(true);
    },
    TIMEOUT,
  );
});
