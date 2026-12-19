import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import { DshHost, type HostOptions } from "./internal/host.js";

/**
 * Live V1 probe (SPEC-review-2026-11-14 step 0): settle the wire details the
 * alignment work depends on, against the real installed host.
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-v1-probe.test.ts
 *
 * Checks (each prints PROBE lines so the evidence survives the run):
 *   steer      — session/prompt accepts `mode:"steer"` (a bogus mode must be
 *                refused, so the check can fail);
 *   env        — session/create accepts a per-session `env`;
 *   upload     — fileUploads/upload shape and a `file` content block admission;
 *   limits     — where the host exposes the imageLimits namespace.
 *
 * With no model credentials a prompt turn ends at the adapter; the probes
 * assert wire admission, not model output.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 240_000;

async function dshBinary(): Promise<string> {
  const { stdout } = await execCommand("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

live("dsh-web live v1 probe", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "dsh-web-probe-home-"));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-web-probe-cwd-"));
    const options: HostOptions = {
      command: [await dshBinary()],
      env: { ...process.env, DSH_HOME: home } as NodeJS.ProcessEnv,
      cwd,
    };
    host = await DshHost.start(options);
    console.log(`PROBE boot :: host on :${String(host.port)} home=${home}`);
  }, TIMEOUT);

  afterAll(async () => {
    await host?.close();
    await rm(home, { recursive: true, force: true }).catch(() => {});
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }, TIMEOUT);

  it("accepts mode:steer on session/prompt and refuses a bogus mode", async () => {
    const created = await host.wire.call("session/create", {
      request: { cwd },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.message);
    const sessionId = (created.value as { sessionId: string }).sessionId;

    const steer = await host.wire.call("session/prompt", {
      request: {
        requestId: "probe-steer",
        sessionId,
        mode: "steer",
        content: [{ type: "text", text: "probe" }],
      },
    });
    console.log(`PROBE steer :: ${JSON.stringify(steer).slice(0, 300)}`);
    // Admitted wire shape: the refusal must be about turn state (no active
    // turn to steer), never about an unknown field or bad request.
    if (!steer.ok) {
      expect(String(steer.error.code).toLowerCase()).not.toContain("bad-request");
      expect(JSON.stringify(steer.error).toLowerCase()).not.toContain("mode");
    }

    const bogus = await host.wire.call("session/prompt", {
      request: {
        requestId: "probe-bogus",
        sessionId,
        mode: "definitely-not-a-mode",
        content: [{ type: "text", text: "probe" }],
      },
    });
    console.log(`PROBE bogus-mode :: ${JSON.stringify(bogus).slice(0, 300)}`);
    // The control: a mode the host cannot name must be refused, or this check
    // proves nothing about shape acceptance.
    expect(bogus.ok).toBe(false);
  }, TIMEOUT);

  it("accepts a per-session env on session/create", async () => {
    // S-01 note: acceptance is not delivery — the schema has no env field and
    // the host drops it (measured 2026-11-15, server/live-env-probe.test.ts).
    // This check only pins that sending env is not refused.
    const created = await host.wire.call("session/create", {
      request: { cwd, env: { DSH_WEB_PROBE_ENV: "1" } },
    });
    console.log(`PROBE env :: ok=${String(created.ok)} ${created.ok ? "" : JSON.stringify(created.error).slice(0, 200)}`);
    expect(created.ok).toBe(true);
  }, TIMEOUT);

  it("uploads a file and admits a file content block", async () => {
    const created = await host.wire.call("session/create", {
      request: { cwd },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.message);
    const sessionId = (created.value as { sessionId: string }).sessionId;

    // The png's 8-byte signature is enough to prove the pipeline; the host
    // validates the receipt, not the image bytes, at admission time.
    const png = Buffer.from("89504e470d0a1a0a00000000", "hex").toString("base64");
    // fileUploads: agentId rides the top-level args, the payload under request.
    const upload = await host.wire.call("fileUploads/upload", {
      agentId: sessionId,
      request: { name: "probe.png", mediaType: "image/png", data: png },
    });
    console.log(`PROBE upload :: ${JSON.stringify(upload).slice(0, 300)}`);
    expect(upload.ok).toBe(true);
    if (!upload.ok) throw new Error(upload.error.message);
    const receiptId = (upload.value as { receiptId?: string }).receiptId;
    expect(typeof receiptId).toBe("string");

    const prompt = await host.wire.call("session/prompt", {
      request: {
        requestId: "probe-file-block",
        sessionId,
        mode: "queue",
        content: [{ type: "file", receiptId: receiptId as string }],
      },
    });
    console.log(`PROBE file-block :: ok=${String(prompt.ok)} ${prompt.ok ? "" : JSON.stringify(prompt.error).slice(0, 200)}`);
    expect(prompt.ok).toBe(true);
  }, TIMEOUT);

  it("locates the imageLimits namespace", async () => {
    const described = await host.wire.call("settings/describe", {});
    if (!described.ok) throw new Error(described.error.message);
    const namespaces = (described.value as { namespaces?: Array<{ ns: string }> })?.namespaces ?? [];
    console.log(`PROBE namespaces :: ${namespaces.map((n) => n.ns).join(",")}`);
    // The session-attachment surface may carry limits per session.
    const created = await host.wire.call("session/create", { request: { cwd } });
    if (!created.ok) throw new Error(created.error.message);
    const sessionId = (created.value as { sessionId: string }).sessionId;
    const attach = await host.wire.call("session/attachment", { request: { sessionId } });
    console.log(`PROBE session-attachment :: ${JSON.stringify(attach).slice(0, 400)}`);
    // The follow snapshot may carry the limits in its config block.
    const seen: string[] = [];
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 4000);
      const handle = host.wire.open(
        "session/follow",
        { request: { address: { kind: "session", sessionId } } },
        {
          item: (value: unknown) => {
            const text = JSON.stringify(value);
            if (text.includes("imageLimits") && !seen.includes("imageLimits")) {
              seen.push("imageLimits");
              const i = text.indexOf("imageLimits");
              console.log(`PROBE imageLimits-in-follow :: ${text.slice(Math.max(0, i - 60), i + 260)}`);
              clearTimeout(timer);
              resolve();
            }
          },
          end: () => {
            clearTimeout(timer);
            resolve();
          },
          error: () => {
            clearTimeout(timer);
            resolve();
          },
        },
      );
      void handle;
    });
    console.log(`PROBE imageLimits-found :: ${seen.includes("imageLimits") ? "yes (session/follow)" : "no"}`);
  }, TIMEOUT);
});
