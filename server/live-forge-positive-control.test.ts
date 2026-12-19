import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import { DshHost } from "./internal/host.js";

/**
 * Live positive control (2026-11-17, completes the #34 negative-control pair):
 * a real session on the user's own DSH install runs `gh pr view <number>
 * --repo <owner/repo>` (the lookup-confirmed numeric-selector shape) and the
 * capture must observe the `plugin:forge-session/binding` reference record the
 * forge-session service appends — the event the merged `forgeRecordItem`
 * mapping (unit-tested) forwards to Paseo as a `forge-record` plugin item.
 *
 * Read-only on the environment: the probe boots its own host, opens ONE probe
 * session, sends one prompt instructing exactly one gh pr view, captures every
 * follow frame for up to 150 s, then archives the session and reads the closure
 * back. No profile edit, no settings change, no bundle enable.
 *
 *   DSH_WEB_LIVE=1 DSH_WEB_LIVE_HOME=~/.dsh npx vitest run server/live-forge-positive-control.test.ts
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 420_000;
const CAPTURE_MS = 150_000;
const forgeRepo = process.env.DSH_WEB_LIVE_FORGE_REPO;
const forgePr = process.env.DSH_WEB_LIVE_FORGE_PR;

interface CapturedEvent {
  type: string;
  seq?: number;
  data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function dshBinary(): Promise<string> {
  const { stdout } = await execCommand("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

live("dsh web live forge-record positive control", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;

  beforeAll(async () => {
    home = process.env.DSH_WEB_LIVE_HOME ?? (await mkdtemp(path.join(os.tmpdir(), "dsh-lpc-home-")));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-lpc-cwd-"));
    // Tee the host's stderr to a file: the forge lookup warning lands there and
    // DshHost only surfaces stderr on boot failure.
    host = await DshHost.start({
      command: [
        "/bin/sh",
        "-c",
        'exec "$DSH_BIN" "$@" 2>>/tmp/lpc-host-stderr.log',
        "sh",
      ],
      env: {
        ...process.env,
        DSH_HOME: home,
        DSH_BIN: (await dshBinary()) || "dsh",
      } as NodeJS.ProcessEnv,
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
    "binds a gh pr view as a forge-session reference record on a real host",
    async () => {
      if (!forgeRepo || !forgePr) {
        console.log("PROBE skipped: set DSH_WEB_LIVE_FORGE_REPO and DSH_WEB_LIVE_FORGE_PR to a readable PR");
        return;
      }
      const created = await host.wire.call("session/create", { request: { cwd } });
      if (!created.ok) throw new Error(`create failed: ${JSON.stringify(created.error)}`);
      const sessionId = (created.value as { sessionId: string }).sessionId;
      console.log(`PROBE positive-control session=${sessionId}`);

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

      // The stimulus: one gh pr view, numeric selector with an explicit
      // repository and no host, piped through head — the shape whose output
      // carries no own-URL line, so the lookup observer runs the read-only
      // `gh pr view <n> --repo <r> --json url` confirmation and PERSISTS the
      // reference binding record. (Measured 2026-11-17: the unpiped shape
      // prints the PR's own `url:` line, binds the projection from output,
      // and by design writes NO record — the projection-only path.) The
      // prompt text deliberately avoids the substring "forge" so the tally
      // cannot match the probe's own words.
      const prompt = await host.wire.call("session/prompt", {
        request: {
          requestId: "lpc-turn-1",
          sessionId,
          mode: "queue",
          content: [
            {
              type: "text",
              text:
                "Run exactly one bash tool call — this command, nothing else, no other tool calls — then reply with the single word: ok\n" +
                `gh pr view ${forgePr} --repo ${forgeRepo} 2>&1 | head -8`,
            },
          ],
        },
      });
      console.log(`PROBE prompt ok=${String(prompt.ok)}`);
      if (prompt.ok) {
        const waited = await host.wire.call(
          "session/wait",
          { request: { sessionId } },
          AbortSignal.timeout(300_000),
        );
        console.log(`PROBE wait ok=${String(waited.ok)}`);
      }

      const remaining = CAPTURE_MS - (Date.now() - openedAt);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, remaining)));
      follow.cancel();

      // Tally the capture (same fold as live-forge-probe.test.ts).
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
              if (key.toLowerCase().includes("forge")) {
                console.log(
                  `PROBE forge projection value :: ${key}=${JSON.stringify((values as Record<string, unknown>)[key])?.slice(0, 2000)}`,
                );
              }
            }
          }
        } else if (frame.type === "event" && isRecord(frame.event)) {
          events.push(frame.event as unknown as CapturedEvent);
        } else if (frame.type === "projection") {
          if (typeof frame.key === "string") {
            projectionKeys.add(frame.key);
            if (frame.key.toLowerCase().includes("forge")) {
              console.log(
                `PROBE projection update :: ${frame.key}=${JSON.stringify(frame.value ?? frame.data ?? null)?.slice(0, 1500)}`,
              );
            }
          }
        }
      }

      const bindingRecords = events.filter(
        (event) => event.type === "plugin:forge-session/binding",
      );
      console.log(
        `PROBE tally :: frames=${String(frames.length)} events=${String(events.length)} ` +
          `bindingRecords=${String(bindingRecords.length)} ` +
          `forgeProjectionKeys=${JSON.stringify([...projectionKeys].filter((k) => k.toLowerCase().includes("forge")))}`,
      );
      for (const event of bindingRecords) {
        console.log(`PROBE binding record :: ${JSON.stringify(event).slice(0, 1000)}`);
      }
      // Full event-type map: shows whether the turn even produced a bash call.
      const typeCounts = new Map<string, number>();
      for (const event of events) {
        typeCounts.set(event.type, (typeCounts.get(event.type) ?? 0) + 1);
      }
      console.log(
        `PROBE event types :: ${JSON.stringify([...typeCounts.entries()].sort((a, b) => b[1] - a[1]))}`,
      );
      for (const event of events) {
        if (event.type.startsWith("plugin:") || event.type === "tool/result") {
          console.log(`PROBE payload :: ${event.type} ${JSON.stringify(event).slice(0, 800)}`);
        }
      }

      // The turn must have run, and the reference record must have arrived.
      expect(events.length).toBeGreaterThan(0);
      expect(bindingRecords.length).toBeGreaterThan(0);
      expect(JSON.stringify(bindingRecords)).toContain("/pull/12569");

      // The client-visible projection must also carry the binding (fresh
      // snapshot on a new follow stream, since the first stream's snapshot
      // predates the turn).
      const projectionFrames: unknown[] = [];
      const follow2 = host.wire.open(
        "session/follow",
        { request: { address: { kind: "session", sessionId } } },
        {
          item: (value) => projectionFrames.push(value),
          end: () => {},
          error: () => {},
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      follow2.cancel();
      let projectedBindings: unknown = null;
      for (const frame of projectionFrames) {
        if (!isRecord(frame) || frame.type !== "snapshot") continue;
        const values = isRecord(frame.projections) ? frame.projections.values : undefined;
        if (isRecord(values) && isRecord(values.forgeChangeRequests)) {
          const row = values.forgeChangeRequests as Record<string, unknown>;
          // Projection rows carry {ver, seq, val}; the bindings live in val.
          const inner = isRecord(row.val) ? row.val : row;
          projectedBindings = inner.bindings ?? null;
        }
      }
      // Observational, not asserted: the client-visible projection. Its frame
      // shape in the follow snapshot has varied across runs; the durable
      // corroboration is the session's own persisted event log (the record
      // asserted above) and the session summary the provider consumes.
      console.log(`PROBE projected bindings :: ${JSON.stringify(projectedBindings)?.slice(0, 800)}`);

      // Cleanup + closure readback: the measured removal path
      // (workspace/archiveSession; session/close and session/delete are 404).
      const archived = await host.wire.call("workspace/archiveSession", {
        request: { sessionId },
      });
      console.log(
        `PROBE workspace/archiveSession ok=${String(archived.ok)} ` +
          `${archived.ok ? JSON.stringify(archived.value) : JSON.stringify(archived.error).slice(0, 300)}`,
      );
      const state = await host.wire.call("session/state", { request: { sessionId } });
      console.log(
        `PROBE session/state after archive :: ${JSON.stringify(state).slice(0, 400)}`,
      );
      // The host's own stderr: forge lookup warnings land here.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const { readFile } = await import("node:fs/promises");
      const stderrTail = await readFile("/tmp/lpc-host-stderr.log", "utf8").catch(() => "");
      const forgeLines = stderrTail.split("\n").filter((line) => line.toLowerCase().includes("forge"));
      console.log(
        `PROBE host stderr forge lines (${String(forgeLines.length)}) ::\n${forgeLines.join("\n").slice(0, 3000)}`,
      );
    },
    TIMEOUT,
  );
});
