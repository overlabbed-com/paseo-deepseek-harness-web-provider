import { describe, expect, it, vi } from "vitest";
import { latestRemoteSnapshot } from "./remote-baseline.mjs";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const repo = "overlabbed-com/paseo-deepseek-harness-web-provider";

describe("latestRemoteSnapshot", () => {
  it("lists surface/ on main and reads the highest version", async () => {
    const rc5 = Buffer.from(JSON.stringify({ version: "0.2.2-rc.5", packages: {} }), "utf8").toString(
      "base64",
    );
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/contents/surface?")) {
        return json([
          { name: "surface-0.2.2-rc.3.json", path: "surface/surface-0.2.2-rc.3.json" },
          { name: "surface-0.2.2-rc.5.json", path: "surface/surface-0.2.2-rc.5.json" },
          { name: "report-0.2.2-rc.5.md", path: "surface/report-0.2.2-rc.5.md" },
        ]);
      }
      if (url.includes("surface-0.2.2-rc.5.json")) return json({ content: rc5, encoding: "base64" });
      throw new Error(`unexpected URL ${url}`);
    });

    await expect(latestRemoteSnapshot({ repo, token: "t", fetchImpl })).resolves.toMatchObject({
      version: "0.2.2-rc.5",
      surface: { version: "0.2.2-rc.5" },
      filePath: "surface/surface-0.2.2-rc.5.json",
    });
  });

  it("returns null when main has no snapshots", async () => {
    const fetchImpl = vi.fn(async () => json([]));
    await expect(latestRemoteSnapshot({ repo, token: "t", fetchImpl })).resolves.toBeNull();
  });
});
