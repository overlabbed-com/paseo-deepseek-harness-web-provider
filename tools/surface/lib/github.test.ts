import { describe, expect, it, vi } from "vitest";
import {
  createOrReusePullRequest,
  fileExistsOnBranch,
  findOpenPullRequest,
  listDirectoryOnBranch,
  readFileFromBranch,
} from "./github.mjs";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const repo = "overlabbed-com/paseo-deepseek-harness-web-provider";
const branch = "surface/auto-0.2.2-rc.5";

describe("findOpenPullRequest", () => {
  it("queries the owner-qualified branch and returns the first open PR", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      expect(url).toContain("/pulls?");
      expect(url).toContain("head=overlabbed-com%3Asurface%2Fauto-0.2.2-rc.5");
      expect(url).toContain("state=open");
      return json([{ number: 7, html_url: "https://example.test/pr/7" }]);
    });

    await expect(findOpenPullRequest({ repo, token: "t", branch, fetchImpl })).resolves.toMatchObject({
      number: 7,
    });
  });

  it("returns null when no PR is open", async () => {
    const fetchImpl = vi.fn(async () => json([]));
    await expect(findOpenPullRequest({ repo, token: "t", branch, fetchImpl })).resolves.toBeNull();
  });
});

describe("fileExistsOnBranch", () => {
  it("returns true for a 200 and false for a 404", async () => {
    const found = vi.fn(async () => json({ sha: "abc" }));
    const missing = vi.fn(async () => json({ message: "Not Found" }, 404));

    await expect(
      fileExistsOnBranch({ repo, token: "t", filePath: "surface/surface-0.2.2-rc.5.json", fetchImpl: found }),
    ).resolves.toBe(true);
    await expect(
      fileExistsOnBranch({ repo, token: "t", filePath: "surface/surface-0.2.2-rc.5.json", fetchImpl: missing }),
    ).resolves.toBe(false);
  });

  it("does not treat a 500 as a missing file", async () => {
    const fetchImpl = vi.fn(async () => json({ message: "boom" }, 500));
    await expect(
      fileExistsOnBranch({ repo, token: "t", filePath: "surface/x.json", fetchImpl }),
    ).rejects.toThrow(/500/);
  });
});

describe("listDirectoryOnBranch", () => {
  it("returns the entries GitHub reports for a directory", async () => {
    const fetchImpl = vi.fn(async () =>
      json([
        { name: "surface-0.2.2-rc.3.json", path: "surface/surface-0.2.2-rc.3.json" },
        { name: "report-0.2.2-rc.3.md", path: "surface/report-0.2.2-rc.3.md" },
      ]),
    );

    await expect(
      listDirectoryOnBranch({ repo, token: "t", directory: "surface", fetchImpl }),
    ).resolves.toEqual([
      { name: "surface-0.2.2-rc.3.json", path: "surface/surface-0.2.2-rc.3.json" },
      { name: "report-0.2.2-rc.3.md", path: "surface/report-0.2.2-rc.3.md" },
    ]);
  });
});

describe("readFileFromBranch", () => {
  it("decodes the contents API base64 body", async () => {
    const content = Buffer.from('{"version":"0.2.2-rc.5"}', "utf8").toString("base64");
    const fetchImpl = vi.fn(async () => json({ content, encoding: "base64" }));

    await expect(
      readFileFromBranch({
        repo,
        token: "t",
        filePath: "surface/surface-0.2.2-rc.5.json",
        fetchImpl,
      }),
    ).resolves.toBe('{"version":"0.2.2-rc.5"}');
  });

  it("falls back to the blob API when the contents API omits a large file", async () => {
    const payload = '{"version":"0.3.0-rc.2"}';
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/git/blobs/bigsha")) {
        return json({ content: Buffer.from(payload, "utf8").toString("base64"), encoding: "base64" });
      }
      return json({ content: "", encoding: "none", sha: "bigsha", size: 1387940 });
    });
    await expect(
      readFileFromBranch({ repo, token: "t", filePath: "surface/surface-0.3.0-rc.2.json", fetchImpl }),
    ).resolves.toBe(payload);
    expect(String(fetchImpl.mock.calls[1]?.[0])).toContain("/git/blobs/bigsha");
  });

  it("still errors when content is empty and no sha is offered", async () => {
    const fetchImpl = vi.fn(async () => json({ content: "", encoding: "none" }));
    await expect(
      readFileFromBranch({ repo, token: "t", filePath: "surface/x.json", fetchImpl }),
    ).rejects.toThrow(/no content and no sha/);
  });

  it("returns null for a missing file", async () => {
    const fetchImpl = vi.fn(async () => json({ message: "Not Found" }, 404));
    await expect(
      readFileFromBranch({ repo, token: "t", filePath: "surface/missing.json", fetchImpl }),
    ).resolves.toBeNull();
  });
});

describe("createOrReusePullRequest", () => {
  it("returns the existing PR instead of failing on GitHub's 422", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("/pulls?")
        ? json([{ number: 7, html_url: "https://example.test/pr/7" }])
        : json({ message: "A pull request already exists" }, 422),
    );

    await expect(
      createOrReusePullRequest({
        repo,
        token: "t",
        branch,
        title: "title",
        body: "body",
        fetchImpl,
      }),
    ).resolves.toMatchObject({ created: false, pr: { number: 7 } });
  });

  it("throws the real GitHub error when the 422 is not an existing PR", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("/pulls?") ? json([]) : json({ message: "Validation Failed" }, 422),
    );

    await expect(
      createOrReusePullRequest({
        repo,
        token: "t",
        branch,
        title: "title",
        body: "body",
        fetchImpl,
      }),
    ).rejects.toThrow(/422.*Validation Failed/);
  });
});
