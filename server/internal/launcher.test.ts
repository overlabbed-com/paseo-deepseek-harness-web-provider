import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { launcherCommand } from "./launcher.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pluginRoot(withScript: boolean): string {
  const root = mkdtempSync(join(tmpdir(), "launcher-"));
  roots.push(root);
  if (withScript) {
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "dsh-web-host.sh"), "#!/bin/sh\n", "utf8");
  }
  return root;
}

describe("launcherCommand", () => {
  it("prefers the tracked launcher when the script is present", () => {
    const root = pluginRoot(true);
    expect(launcherCommand(root)).toBe(join(root, "scripts", "dsh-web-host.sh"));
  });

  it("falls back to dsh on PATH when the script is absent", () => {
    const root = pluginRoot(false);
    expect(launcherCommand(root)).toBe("dsh");
  });

  it("falls back to dsh on PATH when the plugin directory is unknown", () => {
    // An empty PASEO_HOME is what an unknown plugin directory looks like; the
    // real ~/.paseo on a developer machine would otherwise leak into the test.
    const emptyHome = mkdtempSync(join(tmpdir(), "launcher-home-"));
    roots.push(emptyHome);
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = emptyHome;
    try {
      expect(launcherCommand(undefined)).toBe("dsh");
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
  });
});
