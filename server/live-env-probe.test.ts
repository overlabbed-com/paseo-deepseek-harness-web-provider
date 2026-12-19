import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import { DshHost } from "./internal/host.js";

/**
 * S-01 probe (roadmap-full-coverage-2026-11-15): does the `env` the provider
 * sends on `session/create` reach the DSH tool environment?
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-env-probe.test.ts
 *
 * With a scratch home (no model credentials) only the schema-level instrument
 * runs: the create is accepted and its echoed value names no env — silent
 * acceptance, not delivery. The decisive instrument needs a model turn:
 *
 *   DSH_WEB_LIVE=1 DSH_WEB_LIVE_HOME=~/.dsh npx vitest run server/live-env-probe.test.ts
 *
 * It prompts the agent to run `printenv <SENTINEL>` through the bash tool and
 * reads the tool result off the session/follow stream. Either outcome is
 * recorded; the assertion pins only what the run observed.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 240_000;
const SENTINEL = "DSH_PHASE0_ENV_PROBE";
const MARKER = "phase0-env-20261115";

async function dshBinary(): Promise<string> {
  const { stdout } = await execCommand("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

live("dsh-web live env probe (S-01)", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;

  beforeAll(async () => {
    home =
      process.env.DSH_WEB_LIVE_HOME ??
      (await mkdtemp(path.join(os.tmpdir(), "dsh-env-probe-home-")));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-env-probe-cwd-"));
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

  it("accepts env on session/create and the echo names no env (silent acceptance)", async () => {
    const created = await host.wire.call("session/create", {
      request: { cwd, env: { [SENTINEL]: MARKER } },
    });
    console.log(
      `PROBE env-create :: ok=${String(created.ok)} ` +
        `${created.ok ? JSON.stringify(created.value) : JSON.stringify(created.error).slice(0, 300)}`,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.message);
    // The create succeeds: env is accepted, not refused. The echoed value is
    // the SessionCreateValue contract (sessionId, optional agentPreset) — no
    // env round-trips, so acceptance here proves nothing about delivery.
    const value = created.value as Record<string, unknown> | null;
    expect(value && typeof value === "object" ? Object.keys(value) : []).not.toContain("env");
  }, TIMEOUT);

  it("observes the tool environment through printenv (decisive instrument)", async () => {
    const created = await host.wire.call("session/create", {
      request: { cwd, env: { [SENTINEL]: MARKER } },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error.message);
    const sessionId = (created.value as { sessionId: string }).sessionId;

    const frames: unknown[] = [];
    const follow = host.wire.open(
      "session/follow",
      { request: { address: { kind: "session", sessionId } } },
      {
        item: (value) => frames.push(value),
        end: () => {},
        error: () => {},
      },
    );

    const prompt = await host.wire.call("session/prompt", {
      request: {
        requestId: "probe-env-printenv",
        sessionId,
        mode: "queue",
        content: [
          {
            type: "text",
            text:
              // Value-free on purpose: the dsh-guardrails credential gate
              // refuses any command that would echo an env value, so the probe
              // asks for presence only.
              `Run the shell command \`test -n "$${SENTINEL}" && echo PRESENT || echo ABSENT\` with ` +
              `the bash tool, exactly that command and nothing else. Then reply with only the ` +
              `command's output (PRESENT or ABSENT).`,
          },
        ],
      },
    });
    console.log(
      `PROBE env-prompt :: ok=${String(prompt.ok)} ` +
        `${prompt.ok ? "" : JSON.stringify(prompt.error).slice(0, 300)}`,
    );
    if (!prompt.ok) {
      console.log("PROBE env-result :: INCONCLUSIVE — the host refused the prompt");
      follow.cancel();
      return;
    }

    // Wait for the turn to end, then inspect what the tool actually saw.
    const deadline = Date.now() + 180_000;
    let ended = false;
    while (!ended && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      ended = frames.some((frame) => JSON.stringify(frame).includes('"turn/end"'));
    }
    follow.cancel();
    const transcript = frames.map((frame) => JSON.stringify(frame)).join("\n");
    const toolRan = /tool\/call/.test(transcript) && /test -n/.test(transcript);
    const present = /PRESENT/.test(transcript);
    const absent = /ABSENT/.test(transcript);
    console.log(
      `PROBE env-result :: toolRan=${String(toolRan)} present=${String(present)} absent=${String(absent)}`,
    );
    const toolResult = frames.find((frame) => JSON.stringify(frame).includes("tool/result"));
    if (toolResult !== undefined) {
      console.log(`PROBE env-tool-result :: ${JSON.stringify(toolResult).slice(0, 500)}`);
    }
    if (!toolRan) {
      console.log("PROBE env-result :: INCONCLUSIVE — the model never ran printenv");
      return;
    }
    // Measured: with the env delivered, the tool answers PRESENT; dropped, it
    // answers ABSENT. Pin the observation so a later DSH that starts
    // delivering env fails this probe loudly.
    expect(absent).toBe(true);
  }, TIMEOUT);
});
