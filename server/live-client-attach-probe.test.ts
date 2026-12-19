import { mkdtemp, rm, writeFile, unlink } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DshWire } from "./internal/wire.js";

/**
 * Phase 0c: the same ten streams, with a browser attached.
 *
 * Phase 0 read each of the ten client-exported streams and got
 * gateway/invocation-unavailable. The vendor source says that code means "no active
 * Remote method exports this endpoint" and that the client-ui packages export those
 * methods from their remote-client module. So the gate is whether a client peer is
 * attached. This probe boots a host, hands its browser URL to the orchestrator,
 * waits for the go marker that a browser has loaded the page, and reads the streams
 * again.
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-client-attach-probe.test.ts
 *
 * The orchestrator opens the URL from /tmp/dsh-attach.json, then touches
 * /tmp/dsh-attach-go.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const READY_LINE = new RegExp("dsh web:[ ]+(\\S+)");
const TIMEOUT = 300_000;
const STREAM_WINDOW_MS = 8_000;
const HANDSHAKE = "/tmp/dsh-attach.json";
const GO = "/tmp/dsh-attach-go";

const PROBES = [
  "execHostOption/state",
  "sessionAutoResume/watch",
  "connectors/scanImports",
  "readAloud/plan",
  "forgePanel/hostReadiness",
  "officePreview/availability",
  "frameForwarding/viewport",
  "cuaAccess/previewAvailable",
  "appCast/events",
  "liveshareShares/setPrimarySession",
];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

interface StreamSinkShape {
  item: (value: unknown) => void;
  end: () => void;
  error: (error: { code?: string; message?: string }) => void;
}

async function readStream(
  wire: { open: (endpoint: string, args: unknown, sink: StreamSinkShape) => { cancel: () => void } },
  endpoint: string,
  windowMs: number,
): Promise<string> {
  let firstFrame: unknown;
  let failure: string | undefined;
  const handle = wire.open(endpoint, {}, {
    item: (value) => {
      if (firstFrame === undefined) firstFrame = value;
    },
    end: () => undefined,
    error: (error) => {
      failure = error.code ?? error.message ?? "stream error";
    },
  });
  const started = Date.now();
  while (Date.now() - started < windowMs && firstFrame === undefined && failure === undefined) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  handle.cancel();
  if (firstFrame !== undefined) return "streamed: " + JSON.stringify(firstFrame).slice(0, 120);
  if (failure !== undefined) return "stream-error: " + failure;
  return "stream-empty";
}

live("client-attached probe", () => {
  it(
    "reads the ten client-exported streams with a browser attached",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "dsh-attach-home-"));
      const port = await freePort();
      const child: ChildProcess = spawn(
        "dsh",
        ["--profile", "web", "--no-open", "--host", "127.0.0.1", "--port", String(port)],
        { env: { ...process.env, DSH_HOME: home }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      try {
        const url = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("no ready line: " + stderr.slice(-400))), 120_000);
          const onChunk = (chunk: Buffer): void => {
            const text = chunk.toString("utf8");
            stderr = (stderr + text).slice(-2000);
            const match = READY_LINE.exec(text);
            if (match?.[1] !== undefined) {
              clearTimeout(timer);
              resolve(match[1]);
            }
          };
          child.stderr?.on("data", onChunk);
          child.stdout?.on("data", onChunk);
        });
        const token = new URL(url).searchParams.get("token");
        expect(token).toBeTruthy();
        const exchange = await fetch("http://127.0.0.1:" + String(port) + "/?token=" + String(token), {
          redirect: "manual",
        });
        const cookie = exchange.headers
          .getSetCookie()
          .map((header) => header.split(";")[0]?.trim() ?? "")
          .find((pair) => pair.startsWith("dsh-auth-"));
        expect(cookie).toBeTruthy();

        await unlink(GO).catch(() => undefined);
        await writeFile(HANDSHAKE, JSON.stringify({ url, port }));
        // Wait for the orchestrator to load the page in a browser, then touch GO.
        const waitStart = Date.now();
        for (;;) {
          const ready = await import("node:fs").then((mod) => mod.existsSync(GO));
          if (ready) break;
          if (Date.now() - waitStart > 180_000) throw new Error("no browser attached marker " + GO);
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        // Let the page load, connect, and register its remote-client methods.
        await new Promise((resolve) => setTimeout(resolve, 8_000));

        const wire = new DshWire("http://127.0.0.1:" + String(port));
        wire.setCookie(cookie ?? "");
        wire.start();
        const answers: Record<string, string> = {};
        for (const method of PROBES) {
          answers[method] = await readStream(wire, method, STREAM_WINDOW_MS);
          console.log("ATTACHED " + method + " :: " + answers[method]);
        }
        expect(Object.keys(answers)).toHaveLength(PROBES.length);
      } finally {
        child.kill("SIGTERM");
        await rm(home, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );
});
