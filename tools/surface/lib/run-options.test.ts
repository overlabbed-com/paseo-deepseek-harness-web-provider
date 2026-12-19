import { describe, expect, it } from "vitest";
import { parseRunArgs, resolveDryRun, resolveRunOptions } from "./run-options.mjs";

describe("DRY_RUN", () => {
  it.each(["true", "TRUE", "1", "yes", "on", " true "])(
    "treats %s as a dry run",
    (value) => {
      expect(resolveDryRun(value)).toBe(true);
    },
  );

  it.each([undefined, "", "false", "FALSE", "0", "no", "off", " false "])(
    "treats %s as a live run",
    (value) => {
      expect(resolveDryRun(value)).toBe(false);
    },
  );

  it("rejects an unknown value instead of silently going live", () => {
    expect(() => resolveDryRun("ture")).toThrow(/DRY_RUN/);
  });

  it("combines the CLI flag with the environment without changing either", () => {
    expect(resolveRunOptions({ argv: ["--dry-run"], env: { DRY_RUN: "false" } }).dryRun).toBe(true);
    expect(resolveRunOptions({ argv: [], env: { DRY_RUN: "true" } }).dryRun).toBe(true);
    expect(resolveRunOptions({ argv: [], env: { DRY_RUN: "false" } }).dryRun).toBe(false);
    expect(resolveRunOptions({ argv: [], env: {} }).dryRun).toBe(false);
  });
});

describe("parseRunArgs", () => {
  it("keeps the existing --no-pr, --feed, and --work-dir contract", () => {
    expect(
      parseRunArgs(["--no-pr", "--feed", "https://example.test/feed.yml", "--work-dir", "/work"]),
    ).toMatchObject({
      noPr: true,
      feed: "https://example.test/feed.yml",
      workDir: "/work",
    });
  });
});
