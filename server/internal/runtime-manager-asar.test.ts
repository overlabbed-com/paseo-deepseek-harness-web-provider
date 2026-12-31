import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Emulate Electron's patched node:fs, which reports every `.asar` path as a
// virtual directory unless process.noAsar is set. Paseo hosts this provider in
// an Electron Node helper, so the bundle checks must disable that interception.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statSync: ((path: Parameters<typeof actual.statSync>[0], options?: never) => {
      if (
        typeof path === "string" &&
        path.endsWith(".asar") &&
        !(process as NodeJS.Process & { noAsar?: boolean }).noAsar
      ) {
        return {
          isFile: () => false,
          isDirectory: () => true,
          size: 0,
        } as ReturnType<typeof actual.statSync>;
      }
      return actual.statSync(path, options);
    }) as typeof actual.statSync,
  };
});

import { bundleHasAsar, isValidAppBundle } from "./runtime-manager.js";

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("DSH bundle checks under Electron ASAR interception", () => {
  it("treats app.asar as a regular file while the check runs", () => {
    const bundle = mkdtempSync(join(tmpdir(), "dsh-bundle-asar-"));
    roots.push(bundle);
    const resources = join(bundle, "Contents", "Resources");
    mkdirSync(resources, { recursive: true });
    writeFileSync(join(bundle, "Contents", "Info.plist"), "plist", "utf8");
    const archive = join(resources, "app.asar");
    writeFileSync(archive, "asar", "utf8");

    expect(statSync(archive).isDirectory()).toBe(true);
    expect(statSync(archive).isFile()).toBe(false);
    expect(bundleHasAsar(bundle)).toBe(true);
    expect(isValidAppBundle(bundle)).toBe(true);
    expect(statSync(archive).isDirectory()).toBe(true);
  });
});
