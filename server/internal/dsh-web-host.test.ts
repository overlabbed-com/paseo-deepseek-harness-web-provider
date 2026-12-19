import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/dsh-web-host.sh", import.meta.url));
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-web-host-version-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function probe(env: Record<string, string>) {
  return spawnSync(script, ["--version"], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    encoding: "utf8",
  });
}

describe("dsh-web-host.sh --version (finding 17)", () => {
  it("fails when neither the app bundle nor dsh exists", () => {
    const dir = tempDir();
    const result = probe({
      HOME: dir,
      DSH_APP_BUNDLE: join(dir, "No App.app"),
      DSH_BIN: join(dir, "missing-dsh"),
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no DSH app bundle");
  });

  it("answers with the fallback dsh version when the binary works", () => {
    const dir = tempDir();
    const bin = join(dir, "dsh");
    writeFileSync(
      bin,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi\nexit 2\n',
    );
    chmodSync(bin, 0o755);
    const result = probe({
      HOME: dir,
      DSH_APP_BUNDLE: join(dir, "No App.app"),
      DSH_BIN: bin,
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("9.9.9");
  });

  it("fails when the fallback binary exists but rejects --version", () => {
    const dir = tempDir();
    const bin = join(dir, "dsh-broken");
    writeFileSync(bin, "#!/bin/sh\necho broken >&2\nexit 3\n");
    chmodSync(bin, 0o755);
    const result = probe({
      HOME: dir,
      DSH_APP_BUNDLE: join(dir, "No App.app"),
      DSH_BIN: bin,
    });
    expect(result.status).toBe(3);
  });

  it("answers with the app version when the bundle's plist names one", () => {
    const hasDefaults = spawnSync("sh", ["-c", "command -v defaults"], { encoding: "utf8" });
    if (hasDefaults.status !== 0) return; // `defaults` is macOS-only
    const dir = tempDir();
    mkdirSync(join(dir, "Test.app", "Contents"), { recursive: true });
    writeFileSync(
      join(dir, "Test.app", "Contents", "Info.plist"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        "<key>CFBundleShortVersionString</key><string>1.2.3</string>",
        "</dict></plist>",
        "",
      ].join("\n"),
    );
    const result = probe({
      HOME: dir,
      DSH_APP_BUNDLE: join(dir, "Test.app"),
      DSH_BIN: join(dir, "missing-dsh"),
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("1.2.3");
  });
});
