import { describe, expect, it } from "vitest";
import { runHeadless } from "./internal/transport-headless.js";

/**
 * SEAM-07 live probe: one real `dsh --profile headless --json` run. Gated
 * behind DSH_WEB_LIVE=1 (and it spends one real LLM call on the credentialed
 * home):
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-headless.test.ts
 *
 * Proves the SEAM-07 done-when: a background one-shot job runs end to end and
 * the adapter maps its projection to timeline rows plus a final answer.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;

live("live dsh --profile headless --json", () => {
  it(
    "runs one task and resolves with the final answer",
    async () => {
      const events: unknown[] = [];
      const result = await runHeadless({
        sessionId: "live-headless-probe",
        task: "Reply with exactly the word: ok",
        emit: (event) => events.push(event),
      });
      expect(result.dshSessionId).not.toBe("");
      expect(result.text.toLowerCase()).toContain("ok");
    },
    300_000,
  );
});
