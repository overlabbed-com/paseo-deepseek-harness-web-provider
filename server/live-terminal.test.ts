import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import { DshHost } from "./internal/host.js";
import type { DshFailure } from "./internal/wire.js";

/**
 * Live probe: the dsh web host's terminal/* wire contract (D-04).
 *
 *   DSH_WEB_LIVE=1 DSH_WEB_LIVE_HOME=~/.dsh npx vitest run server/live-terminal.test.ts
 *
 * Boots one real host (the installed binary; DSH_WEB_LIVE_HOME points it at the
 * user's real home) and drives the nine `terminal/*` methods the 0.2.2-rc.3
 * asar declares (dsh-api-terminal-controller lib/typert.host.js L229-672):
 * create/list/watch/rename/environment/shells as request/response, attach and
 * retain as the duplex/read-only frame streams the provider currently refuses
 * client-side (TERMINAL_STREAM_UNSUPPORTED). Everything here is measured, not
 * assumed: each step logs the real wire response, the attach stream is driven
 * with a real uplink write, and cleanup (terminal close + list readback +
 * host close) runs even when an assertion fails. The probe session is its own
 * session/create; no other session is touched.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 300_000;

interface TerminalInfo {
  id?: unknown;
  title?: unknown;
  shell?: { path?: unknown; args?: unknown[]; name?: unknown };
  cwd?: unknown;
  cols?: unknown;
  rows?: unknown;
  state?: unknown;
  exitCode?: unknown;
  origin?: unknown;
  control?: unknown;
  sandboxMode?: unknown;
}

/** One collected stream frame: the decoded value, or a synthetic failure marker. */
interface Frame {
  value?: unknown;
  failure?: DshFailure;
  ended?: true;
}

async function dshBinary(): Promise<string> {
  const { stdout } = await execCommand("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function summarize(frame: Frame): string {
  if (frame.failure !== undefined)
    return `error ${frame.failure.code}: ${frame.failure.message.slice(0, 160)}`;
  if (frame.ended === true) return "end";
  const value = frame.value as
    | { type?: string; sequence?: number; screen?: string; data?: string; info?: TerminalInfo; writable?: boolean; inputWindow?: unknown }
    | TerminalInfo[]
    | undefined;
  if (Array.isArray(value)) return `set[${String(value.length)}] ${JSON.stringify(value).slice(0, 240)}`;
  if (value === undefined || value === null) return String(value);
  if (value.type === "snapshot")
    return `snapshot seq=${String(value.sequence)} writable=${String(value.writable)} screenLen=${String(value.screen?.length ?? 0)} info=${JSON.stringify(value.info)} inputWindow=${JSON.stringify(value.inputWindow)}`;
  if (value.type === "output")
    return `output seq=${String(value.sequence)} data=${JSON.stringify(value.data?.slice(0, 120))}`;
  return JSON.stringify(value).slice(0, 240);
}

live("dsh web host terminal/* wire contract", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;

  beforeAll(async () => {
    home = process.env.DSH_WEB_LIVE_HOME ?? (await mkdtemp(path.join(os.tmpdir(), "dsh-term-")));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-term-cwd-"));
    host = await DshHost.start({
      command: [await dshBinary()],
      env: { ...process.env, DSH_HOME: home } as Record<string, string>,
      cwd,
    });
  }, TIMEOUT);

  afterAll(async () => {
    await host?.close().catch(() => undefined);
    if (process.env.DSH_WEB_LIVE_HOME === undefined) {
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }, TIMEOUT);

  it(
    "creates, lists, watches, renames, attaches, retains and closes one terminal",
    async () => {
      const created = await host.wire.call("session/create", { request: { cwd } });
      if (!created.ok) throw new Error(`create failed: ${JSON.stringify(created.error)}`);
      const sessionId = (created.value as { sessionId: string }).sessionId;
      console.log(`PROBE session=${sessionId}`);

      let terminalId: string | undefined;
      try {
        // --- terminal/shells -------------------------------------------------
        const shells = await host.wire.call("terminal/shells", { agentId: sessionId });
        console.log(
          `PROBE shells ok=${String(shells.ok)} value=${shells.ok ? JSON.stringify(shells.value)?.slice(0, 240) : JSON.stringify(shells.error)}`,
        );
        expect(shells.ok).toBe(true);
        if (shells.ok) expect(Array.isArray(shells.value)).toBe(true);

        // --- terminal/environment -------------------------------------------
        const environment = await host.wire.call("terminal/environment", { agentId: sessionId });
        console.log(
          `PROBE environment ok=${String(environment.ok)} value=${environment.ok ? JSON.stringify(environment.value) : JSON.stringify(environment.error)}`,
        );
        expect(environment.ok).toBe(true);

        // --- terminal/create --------------------------------------------------
        terminalId = "live-probe-1";
        const create = await host.wire.call("terminal/create", {
          agentId: sessionId,
          request: { id: terminalId, cols: 120, rows: 40 },
        });
        console.log(
          `PROBE create ok=${String(create.ok)} value=${create.ok ? JSON.stringify(create.value) : JSON.stringify(create.error)}`,
        );
        expect(create.ok).toBe(true);
        if (create.ok) {
          const info = create.value as TerminalInfo;
          expect(info.id).toBe(terminalId);
          expect(info.state).toBe("running");
          // Measured 2026-11-16 against the live host: a terminal created
          // through the agent wire arrives as a USER terminal — origin and
          // control are "user", no sandboxMode (user terminals omit it).
          expect(info.origin).toBe("user");
          expect(info.control).toBe("user");
          expect(info.cols).toBe(120);
          expect(info.rows).toBe(40);
          expect(typeof info.shell).toBe("object");
          expect(typeof info.cwd).toBe("string");
        }

        // --- terminal/list ----------------------------------------------------
        const list = await host.wire.call("terminal/list", { sessionId });
        console.log(
          `PROBE list ok=${String(list.ok)} value=${list.ok ? JSON.stringify(list.value)?.slice(0, 300) : JSON.stringify(list.error)}`,
        );
        expect(list.ok).toBe(true);
        if (list.ok) {
          const rows = list.value as TerminalInfo[];
          expect(rows.some((row) => row.id === terminalId)).toBe(true);
        }

        // --- terminal/watch ---------------------------------------------------
        // Stream argument envelopes are parameter-named, not always wrapped:
        // session/follow's parameter IS `request` (so {request:…} works there),
        // while terminal/watch's parameter is `sessionId`. The probe measures
        // which shape the host accepts and logs it.
        const watchFrames: Frame[] = [];
        const watch = await openStreamAuto(
          "terminal/watch",
          { request: { sessionId } },
          { sessionId },
          watchFrames,
          "watch",
        );
        await waitFor(
          () => watchFrames.some((frame) => Array.isArray(frame.value)),
          "the watch set frame",
        );
        const watchSet = watchFrames.find((frame) => Array.isArray(frame.value))
          ?.value as TerminalInfo[];
        console.log(`PROBE watch shape=${watch.shape} set=${JSON.stringify(watchSet)?.slice(0, 300)}`);
        expect(watchSet.some((row) => row.id === terminalId)).toBe(true);
        watch.handle.cancel();

        // --- terminal/rename --------------------------------------------------
        const rename = await host.wire.call("terminal/rename", {
          agentId: sessionId,
          id: terminalId,
          title: "live-probe renamed",
        });
        console.log(
          `PROBE rename ok=${String(rename.ok)} value=${rename.ok ? JSON.stringify(rename.value) : JSON.stringify(rename.error)}`,
        );
        expect(rename.ok).toBe(true);

        // --- terminal/attach (the key gap: duplex frame stream) ---------------
        const attachFrames: Frame[] = [];
        const attach = await openStreamAuto(
          "terminal/attach",
          { request: { agentId: sessionId, id: terminalId } },
          { agentId: sessionId, id: terminalId },
          attachFrames,
          "attach",
        );
        console.log(
          `PROBE attach shape=${attach.shape} first frame: ${summarize(attachFrames[0] ?? {})}`,
        );
        const snapshot = attachFrames.find(
          (frame) =>
            frame.failure === undefined &&
            (frame.value as { type?: string } | undefined)?.type === "snapshot",
        );
        expect(snapshot).toBeDefined();
        const snapshotValue = snapshot?.value as {
          sequence: number;
          screen: string;
          writable: boolean;
          inputWindow?: { maxBytes: number; frameOverheadBytes: number };
        };
        expect(snapshotValue.writable).toBe(true);

        // Drive the terminal through the uplink: one real write.
        const marker = "live-probe-attach-ok";
        attach.handle.item({ type: "write", sequence: 1, data: `echo ${marker}\n` });
        await waitFor(
          () =>
            attachFrames.some(
              (frame) =>
                (frame.value as { type?: string; data?: string } | undefined)?.type === "output" &&
                String((frame.value as { data?: string }).data).includes(marker),
            ),
          "the echo output frame",
          20_000,
        );
        const output = attachFrames.filter(
          (frame) => (frame.value as { type?: string } | undefined)?.type === "output",
        );
        console.log(
          `PROBE attach output frames=${String(output.length)} sample=${summarize(output[output.length - 1] ?? {})}`,
        );
        const acks = attachFrames.filter(
          (frame) => (frame.value as { type?: string } | undefined)?.type === "ack",
        );
        console.log(`PROBE attach acks=${JSON.stringify(acks.map((frame) => frame.value))}`);
        attach.handle.cancel();
        await sleep(300);

        // --- terminal/retain (read-only hold stream) ---------------------------
        const retainFrames: Frame[] = [];
        const retain = await openStreamAuto(
          "terminal/retain",
          { request: { sessionId, id: terminalId } },
          { sessionId, id: terminalId },
          retainFrames,
          "retain",
        );
        console.log(
          `PROBE retain shape=${retain.shape} first frame: ${summarize(retainFrames[0] ?? {})}`,
        );
        expect((retainFrames[0]?.value as { type?: string } | undefined)?.type).toBe("retained");
        await sleep(500);
        console.log(`PROBE retain frames after 500ms idle=${String(retainFrames.length)}`);
        retain.handle.cancel();

        // --- cleanup: terminal/close + list readback ---------------------------
      } finally {
        if (terminalId !== undefined) {
          const closed = await host.wire.call("terminal/close", {
            agentId: sessionId,
            id: terminalId,
          });
          console.log(
            `PROBE close ok=${String(closed.ok)} ${closed.ok ? "" : JSON.stringify(closed.error)}`,
          );
          const after = await host.wire.call("terminal/list", { sessionId });
          const rows = after.ok ? (after.value as TerminalInfo[]) : undefined;
          console.log(
            `PROBE list-after-close ok=${String(after.ok)} rows=${JSON.stringify(rows)?.slice(0, 200)}`,
          );
          expect(after.ok).toBe(true);
          expect(rows?.some((row) => row.id === terminalId) ?? true).toBe(false);
        }
      }
    },
    TIMEOUT,
  );

  function openStream(endpoint: string, args: unknown, frames: Frame[]) {
    return host.wire.open(endpoint, args, {
      item: (value) => frames.push({ value }),
      end: () => frames.push({ ended: true }),
      error: (error) => frames.push({ failure: error }),
    });
  }

  /**
   * Opens a stream with the wrapped envelope; if the host refuses that argument
   * shape, retries flat. Returns which shape the host accepted. Throws if
   * neither shape yields a frame (the caller's waitFor covers that).
   */
  async function openStreamAuto(
    endpoint: string,
    wrapped: unknown,
    flat: unknown,
    frames: Frame[],
    what: string,
  ): Promise<{ shape: "wrapped" | "flat"; handle: ReturnType<typeof openStream> }> {
    let handle = openStream(endpoint, wrapped, frames);
    await waitFor(() => frames.length > 0, `the first ${what} frame`);
    if (frames[0]?.failure !== undefined) {
      console.log(
        `PROBE ${what} wrapped-args refused (${frames[0].failure.code}); retrying flat args`,
      );
      handle.cancel();
      frames.length = 0;
      handle = openStream(endpoint, flat, frames);
      await waitFor(() => frames.length > 0, `the first flat-args ${what} frame`);
      return { shape: "flat", handle };
    }
    return { shape: "wrapped", handle };
  }

  async function waitFor(
    predicate: () => boolean,
    what: string,
    timeout = 15_000,
  ): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeout) {
        throw new Error(`timed out waiting for ${what}`);
      }
      await sleep(25);
    }
  }
});
