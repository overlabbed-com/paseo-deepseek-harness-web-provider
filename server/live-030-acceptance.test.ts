import { mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DshHost } from "./internal/host.js";

/**
 * Phase 1 acceptance against the installed host: the three wired 0.3.0 endpoints
 * called with real arguments, not the empty probe object that reports
 * gateway/arguments-invalid.
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-030-acceptance.test.ts
 *
 * Each case asserts the host reached its own domain answer (a value or a domain
 * refusal), never method-unavailable, arguments-invalid or signature-invalid —
 * which only prove the call was shaped wrong.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 300_000;
const execFileAsync = promisify(execFile);

interface WireResult {
  ok: boolean;
  value?: unknown;
  error?: { code?: string; message?: string };
}

async function dshBinary(): Promise<string> {
  const { stdout } = await execFileAsync("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

const SHAPE_CODES = new Set(["gateway/method-unavailable", "gateway/arguments-invalid", "gateway/signature-invalid"]);

function shapeRefusal(result: WireResult): string | undefined {
  if (result.ok) return undefined;
  const code = result.error?.code ?? "";
  return SHAPE_CODES.has(code) ? `${code}: ${result.error?.message ?? ""}` : undefined;
}

live("0.3.0 wired endpoint acceptance", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "dsh-accept-home-"));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-accept-cwd-"));
    host = await DshHost.start({
      command: [await dshBinary()],
      env: { ...process.env, DSH_HOME: home } as Record<string, string>,
      cwd,
    });
  }, TIMEOUT);

  afterAll(async () => {
    await host?.close();
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it(
    "accepts real arguments for permissionPresets/set, terminal/handBack and subagents/selectModelByUser",
    async () => {
      const call = (method: string, args: unknown): Promise<WireResult> =>
        host.wire.call(method, args) as Promise<WireResult>;

      const created = await call("session/create", { request: { cwd } });
      expect(shapeRefusal(created)).toBeUndefined();
      expect(created.ok).toBe(true);
      const sessionId = (created.value as { sessionId?: string } | null)?.sessionId;
      expect(typeof sessionId).toBe("string");

      // 1. permissionPresets/set with a catalog option on the real session.
      const catalog = await call("permissionPresets/catalog", {});
      expect(catalog.ok).toBe(true);
      const option = (catalog.value as { options?: Array<{ value?: string }> } | null)?.options?.[0];
      expect(typeof option?.value).toBe("string");
      const permission = await call("permissionPresets/set", {
        request: { sessionId, preset: option?.value },
      });
      expect(shapeRefusal(permission)).toBeUndefined();
      expect(permission.ok).toBe(true);
      console.log("ACCEPT permissionPresets/set :: " + JSON.stringify(permission.value).slice(0, 160));

      // 2. terminal/handBack on a terminal created for the session.
      const term = await call("terminal/create", { agentId: sessionId, request: { id: "accept-1", cols: 80, rows: 24 } });
      const terminalId = (term.value as { id?: string } | null)?.id;
      expect(typeof terminalId).toBe("string");
      const unconfirmed = await call("terminal/handBack", {
        agentId: sessionId,
        id: terminalId,
        confirmed: false,
      });
      expect(shapeRefusal(unconfirmed)).toBeUndefined();
      expect(["returned", "unavailable", "needs-confirmation"]).toContain(unconfirmed.value);
      console.log("ACCEPT terminal/handBack(unconfirmed) :: " + String(unconfirmed.value));
      if (unconfirmed.value === "needs-confirmation") {
        const confirmed = await call("terminal/handBack", {
          agentId: sessionId,
          id: terminalId,
          confirmed: true,
        });
        expect(shapeRefusal(confirmed)).toBeUndefined();
        expect(["returned", "unavailable"]).toContain(confirmed.value);
        console.log("ACCEPT terminal/handBack(confirmed) :: " + String(confirmed.value));
      }

      // 3. subagents/selectModelByUser: there is no real child session here, so a
      // domain refusal naming the child is the answer we want — never a shape error.
      const subagent = await call("subagents/selectModelByUser", {
        request: { childSessionId: "no-such-child", provider: "fake", model: "fake" },
      });
      expect(shapeRefusal(subagent)).toBeUndefined();
      console.log("ACCEPT subagents/selectModelByUser :: ok=" + String(subagent.ok) + " code=" + String(subagent.error?.code ?? ""));
    },
    TIMEOUT,
  );
});
