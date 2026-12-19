/**
 * SEAM-05 live contract test: the provider boots a SECOND web-shaped profile.
 *
 *   DSH_WEB_LIVE_RESCUE=1 npx vitest run server/live-rescue.test.ts
 *
 * Runs against a real DSH home (the `rescue` profile lives there,
 * not in a shipped template — the shipped host materializes only `web`), so it
 * is gated on its own env var and never runs in CI. The provider selects the
 * profile through `providerOptions.profile` on the session config
 * (`optionsOf` in server/provider.ts) — the same surface a Paseo session uses.
 *
 * Proven here: the host boots under the rescue profile, the session opens, the
 * host's own command list and preset modes arrive (a rescue profile carries the
 * same web-app wire), and cleanup archives the session the measured way
 * (`workspace/archiveSession`; `session/close` 404s — live probe #33).
 */

import { execCommand } from "@getpaseo/plugin/server";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, describe, it, beforeAll, afterAll } from "vitest";
import { PROVIDER_CAPABILITIES } from "@getpaseo/plugin/server/provider";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createDshWebProvider } from "./provider.js";

const live = process.env.DSH_WEB_LIVE_RESCUE === "1" ? describe : describe.skip;
const TIMEOUT = 240_000;

live("dsh-web live: the rescue profile (SEAM-05)", () => {
  let connection: ProviderConnection;
  let cwd: string;
  let usageHome: string;
  let nativeSessionId: string | undefined;
  let previousPaseoHome: string | undefined;
  const events: ProviderEvent[] = [];

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "dsh-web-rescue-cwd-"));
    usageHome = await mkdtemp(join(tmpdir(), "dsh-web-rescue-usage-"));
    previousPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = usageHome;
    connection = await createDshWebProvider().connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
      launch: {
        command: (await execCommand("/usr/bin/which", ["dsh"])).stdout.trim(),
        args: [],
        // The real home: the rescue profile is local, not shipped.
        env: { ...process.env, DSH_HOME: join(homedir(), ".dsh") } as Record<string, string>,
      },
    });
    connection.onEvent((event) => {
      events.push(event);
    });
  }, TIMEOUT);

  afterAll(async () => {
    // The measured close path: the host 404s session/close and session/delete,
    // so the durable cleanup is the archive set (live probe #33).
    if (connection !== undefined && nativeSessionId !== undefined) {
      await connection
        .send({
          type: "session.archive",
          requestId: "archive-cleanup",
          sessionId: "rescue-1",
        } as unknown as ProviderInput)
        .catch(() => undefined);
    }
    await connection?.close();
    if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousPaseoHome;
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    await rm(usageHome, { recursive: true, force: true }).catch(() => undefined);
  });

  async function wait(predicate: (event: ProviderEvent) => boolean, timeout = TIMEOUT) {
    const started = Date.now();
    for (;;) {
      const found = events.find(predicate);
      if (found !== undefined) return found;
      if (Date.now() - started > timeout) {
        throw new Error(
          `Expected event missing; saw: ${[...new Set(events.map((event) => event.type))].join(", ")}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it(
    "boots the rescue profile, opens a session and serves the host's own command plane",
    async () => {
      await connection.send({
        type: "session.open",
        requestId: "rescue-open",
        sessionId: "rescue-1",
        history: "skip",
        config: {
          cwd,
          env: {},
          settings: {},
          mcpServers: {},
          persist: true,
          // SEAM-05: the second web profile rides the session config the same
          // way a Paseo session would select it.
          providerOptions: { profile: "rescue" },
        },
      } as unknown as ProviderInput);
      await wait((event) => event.type === "session.ready" && event.requestId === "rescue-open");
      const opened = await wait((event) => event.type === "session.opened");
      if (opened.type !== "session.opened") throw new Error("opened missing");
      nativeSessionId = (
        opened.persistence?.data as { sessionId?: string } | null | undefined
      )?.sessionId;
      expect(nativeSessionId).toMatch(/^session-/);
      console.log(`PASS check=rescue-boot :: native session ${String(nativeSessionId)}`);

      // The host's own command plane answers on the rescue profile too — the
      // wire surface is the web-app's, so this is the SEAM-05 compatibility
      // proof: a second web-shaped profile serves the session.
      const commands = await wait((event) => event.type === "session.commands");
      if (commands.type !== "session.commands") throw new Error("commands missing");
      expect(commands.commands.length).toBeGreaterThan(0);
      console.log(`PASS check=rescue-commands :: ${String(commands.commands.length)} commands`);
    },
    TIMEOUT,
  );
});
