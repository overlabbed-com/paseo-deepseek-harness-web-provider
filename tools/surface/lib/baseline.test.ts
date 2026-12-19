import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSnapshotProvenance, compareVersions, latestSnapshot } from "./baseline.mjs";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function snapshotDir(files: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "dsh-baseline-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    await writeFile(path.join(dir, name), JSON.stringify(body));
  }
  return dir;
}

describe("compareVersions", () => {
  it("orders prerelease numbers numerically, not lexically", () => {
    expect(compareVersions("0.2.2-rc.10", "0.2.2-rc.9")).toBeGreaterThan(0);
    expect(compareVersions("0.2.2-rc.9", "0.2.2-rc.10")).toBeLessThan(0);
  });

  it("orders a release above its prereleases and tolerates a v prefix", () => {
    expect(compareVersions("0.2.2", "0.2.2-rc.5")).toBeGreaterThan(0);
    expect(compareVersions("v0.2.2-rc.5", "0.2.2-rc.5")).toBe(0);
  });
});

describe("latestSnapshot", () => {
  it("selects rc.5 by version even when its releaseDate is null", async () => {
    const dir = await snapshotDir({
      "surface-0.2.2-rc.3.json": {
        version: "0.2.2-rc.3",
        releaseDate: "2026-11-13T07:40:14.455Z",
        packages: {},
      },
      "surface-0.2.2-rc.5.json": { version: "0.2.2-rc.5", releaseDate: null, packages: {} },
    });

    await expect(latestSnapshot(dir)).resolves.toMatchObject({
      version: "0.2.2-rc.5",
      file: path.join(dir, "surface-0.2.2-rc.5.json"),
    });
  });

  it("fails closed with the offending filename when a snapshot is corrupt", async () => {
    const dir = await snapshotDir({
      "surface-0.2.2-rc.3.json": { version: "0.2.2-rc.3", packages: {} },
    });
    await writeFile(path.join(dir, "surface-0.2.2-rc.4.json"), "{not json");

    await expect(latestSnapshot(dir)).rejects.toThrow(/surface-0\.2\.2-rc\.4\.json/);
  });

  it("rejects a snapshot whose declared version does not match its filename", async () => {
    const dir = await snapshotDir({
      "surface-0.2.2-rc.5.json": { version: "0.2.2-rc.3", packages: {} },
    });

    await expect(latestSnapshot(dir)).rejects.toThrow(/declares version 0\.2\.2-rc\.3/);
  });
});

describe("buildSnapshotProvenance", () => {
  it("records the release, zip, asar, seams, and extractor inputs", () => {
    expect(
      buildSnapshotProvenance({
        feedUrl: "https://example.test/feed.yml",
        version: "0.2.2-rc.5",
        releaseDate: null,
        feedSha512: "feed-sha",
        zipSha512: "zip-sha",
        zipSha256: "zip-sha256",
        asarSha256: "asar-sha256",
        seamsSha256: "seams-sha256",
        seamsSource: "committed",
        extractor: "tools/surface/extract-surface.mjs",
        extractorVersion: "1",
      }),
    ).toEqual({
      feedUrl: "https://example.test/feed.yml",
      version: "0.2.2-rc.5",
      releaseDate: null,
      feedSha512: "feed-sha",
      zipSha512: "zip-sha",
      zipSha256: "zip-sha256",
      asarSha256: "asar-sha256",
      seamsSha256: "seams-sha256",
      seamsSource: "committed",
      extractor: "tools/surface/extract-surface.mjs",
      extractorVersion: "1",
    });
  });
});
