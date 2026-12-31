import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isRegularFileIgnoringAsar, withAsarInterceptionDisabled } from "./asar-fs.js";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-asar-fs-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Electron ASAR filesystem checks", () => {
  it("sets process.noAsar only while the check runs and restores the prior value", () => {
    const target = process as NodeJS.Process & { noAsar?: boolean };
    const previous = target.noAsar;
    target.noAsar = false;
    try {
      const during = withAsarInterceptionDisabled(() => target.noAsar);
      expect(during).toBe(true);
      expect(target.noAsar).toBe(false);
    } finally {
      target.noAsar = previous;
    }
  });

  it("recognises a regular app.asar file and rejects directories or missing paths", () => {
    const bundle = tempDir();
    const resources = join(bundle, "Contents", "Resources");
    mkdirSync(resources, { recursive: true });
    const archive = join(resources, "app.asar");

    writeFileSync(archive, "asar", "utf8");
    expect(isRegularFileIgnoringAsar(archive)).toBe(true);

    rmSync(archive);
    mkdirSync(archive);
    expect(isRegularFileIgnoringAsar(archive)).toBe(false);

    expect(isRegularFileIgnoringAsar(join(resources, "missing.asar"))).toBe(false);
  });
});
