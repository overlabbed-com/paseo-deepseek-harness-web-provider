import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AcpTransport } from "./internal/transport-acp.js";

/**
 * SEAM-06 live probe against the real `dsh --profile acp` binary. Gated behind
 * DSH_WEB_LIVE=1 exactly like the other live tests in this repo:
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-acp.test.ts
 *
 * Proves the SEAM-06 done-when at the handshake level: the ACP agent answers
 * initialize over stdio NDJSON where no loopback HTTP host is involved.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;

live("live dsh --profile acp", () => {
  it(
    "answers initialize with a protocol version and capabilities",
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), "dsh-acp-live-"));
      const events: unknown[] = [];
      const transport = new AcpTransport({
        sessionId: "live-acp-probe",
        emit: (event) => events.push(event),
        cwd,
      });
      try {
        const info = await transport.start();
        expect(typeof info.protocolVersion).toBe("number");
        expect(info.agentCapabilities?.sessionCapabilities).toBeDefined();
        const sessions = await transport.listSessions();
        expect(Array.isArray(sessions)).toBe(true);
      } finally {
        transport.dispose();
      }
    },
    120_000,
  );
});
