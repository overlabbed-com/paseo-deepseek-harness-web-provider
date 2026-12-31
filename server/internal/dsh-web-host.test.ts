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


function writePlist(bundle: string, version: string): void {
  mkdirSync(join(bundle, "Contents"), { recursive: true });
  writeFileSync(
    join(bundle, "Contents", "Info.plist"),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      "<key>CFBundleShortVersionString</key>",
      `<string>${version}</string>`,
      "</dict></plist>",
      "",
    ].join("\n"),
  );
}

function makeManagedBundle(root: string, version: string): string {
  const bundle = join(
    root,
    "plugin-data",
    "dsh-web-provider",
    "runtimes",
    version,
    "DeepSeek Harness.app",
  );
  writePlist(bundle, version);
  mkdirSync(join(bundle, "Contents", "Resources"), { recursive: true });
  writeFileSync(join(bundle, "Contents", "Resources", "app.asar"), "asar", "utf8");
  return bundle;
}

const hasDefaults =
  spawnSync("sh", ["-c", "command -v defaults"], { encoding: "utf8" }).status === 0;

describe("dsh-web-host.sh managed runtime precedence", () => {
  it("prefers a valid managed current pointer over an explicit unset bundle and the Desktop app", () => {
    if (!hasDefaults) return; // `defaults` is macOS-only; plist --version is proven there
    const dir = tempDir();
    makeManagedBundle(join(dir, ".paseo"), "9.9.9");
    writeFileSync(
      join(dir, ".paseo", "plugin-data", "dsh-web-provider", "runtimes", "current"),
      "9.9.9\n",
      "utf8",
    );
    const result = probe({
      HOME: join(dir, "unused-home"),
      PASEO_HOME: join(dir, ".paseo"),
      DSH_BIN: join(dir, "missing-dsh"),
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("9.9.9");
  });

  it("lets an explicit DSH_APP_BUNDLE override win over the managed pointer", () => {
    if (!hasDefaults) return; // `defaults` is macOS-only; plist --version is proven there
    const dir = tempDir();
    makeManagedBundle(join(dir, ".paseo"), "9.9.9");
    writeFileSync(
      join(dir, ".paseo", "plugin-data", "dsh-web-provider", "runtimes", "current"),
      "9.9.9\n",
      "utf8",
    );
    const override = join(dir, "Override.app");
    writePlist(override, "7.7.7");
    const result = probe({
      HOME: join(dir, "unused-home"),
      PASEO_HOME: join(dir, ".paseo"),
      DSH_APP_BUNDLE: override,
      DSH_BIN: join(dir, "missing-dsh"),
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("7.7.7");
  });

  it("uses Paseo's explicit plugin data directory for the managed runtime store", () => {
    if (!hasDefaults) return; // `defaults` is macOS-only; plist --version is proven there
    const dir = tempDir();
    const dataDir = join(dir, "explicit", "dsh-web-provider");
    const bundle = join(dataDir, "runtimes", "8.8.8", "DeepSeek Harness.app");
    writePlist(bundle, "8.8.8");
    mkdirSync(join(bundle, "Contents", "Resources"), { recursive: true });
    writeFileSync(join(bundle, "Contents", "Resources", "app.asar"), "asar", "utf8");
    writeFileSync(join(dataDir, "runtimes", "current"), "8.8.8\n", "utf8");
    const result = probe({
      HOME: join(dir, "unused-home"),
      PASEO_HOME: join(dir, ".other-paseo"),
      DSH_WEB_PLUGIN_DATA_DIR: dataDir,
      DSH_BIN: join(dir, "missing-dsh"),
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("8.8.8");
  });

  it("warns and falls through when the managed pointer is invalid or names a missing bundle", () => {
    const dir = tempDir();
    const runtimeRoot = join(dir, ".paseo", "plugin-data", "dsh-web-provider", "runtimes");
    mkdirSync(runtimeRoot, { recursive: true });
    for (const pointer of ["../../evil", "9.9.9\n"]) {
      writeFileSync(join(runtimeRoot, "current"), pointer, "utf8");
      const result = probe({
        HOME: join(dir, "unused-home"),
        PASEO_HOME: join(dir, ".paseo"),
        DSH_BIN: join(dir, "missing-dsh"),
      });
      expect(result.stderr).toContain("ignoring invalid managed runtime pointer");
      // On this host the hardcoded Desktop app exists; on a host without it
      // the warning path ends with the documented failure. Either way the
      // launcher must not report the invalid managed version.
      expect(result.stdout.trim()).not.toContain("evil");
      expect(result.stdout.trim()).not.toBe("9.9.9");
    }
  });

  it("falls back to dsh on PATH for boot when the explicit bundle has no app.asar", () => {
    const dir = tempDir();
    const bin = join(dir, "dsh");
    writeFileSync(bin, '#!/bin/sh\necho "booted:$*"\n', { mode: 0o755 });
    chmodSync(bin, 0o755);
    const result = spawnSync(script, ["web", "--profile", "web"], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: dir,
        PASEO_HOME: join(dir, ".paseo"),
        DSH_APP_BUNDLE: join(dir, "No App.app"),
        DSH_BIN: bin,
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("booted:web --profile web");
  });
});
