import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ProviderInstallationLaunch,
  ProviderUpdateReport,
} from "@getpaseo/plugin/server/provider";
import {
  compareSemVer,
  desktopSettingsPath,
  feedTargetFor,
  feedUrlFor,
  isAllowedArtifactUrl,
  isSafeVersion,
  isValidSemVer,
  normalizeSha512,
  parseFeedYaml,
  parseSemVer,
  readDesktopChannel,
} from "./dsh-feed.js";
import {
  DSH_INSTALL_URL,
  DSH_UPDATE_URL,
  createDshInstallation,
  type InstallationOverrides,
} from "./installation.js";
import type { ExecFileLike, FetchLike } from "./dsh-feed.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-installation-"));
  roots.push(dir);
  return dir;
}

function makeLauncher(dir: string): string {
  const launcher = join(dir, "dsh-web-host.sh");
  writeFileSync(launcher, "#!/bin/sh\necho launcher\n", { mode: 0o755 });
  return launcher;
}

function makeAppBundle(dir: string, withAsar = true): string {
  const bundle = join(dir, "DeepSeek Harness.app");
  mkdirSync(join(bundle, "Contents", "Resources"), { recursive: true });
  writeFileSync(join(bundle, "Contents", "Info.plist"), "<plist/>", "utf8");
  if (withAsar) writeFileSync(join(bundle, "Contents", "Resources", "app.asar"), "asar", "utf8");
  return bundle;
}

function writeSettings(home: string, platform: NodeJS.Platform, doc: unknown): string {
  const path = desktopSettingsPath({ platform, home, env: {} });
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof doc === "string" ? doc : JSON.stringify(doc), "utf8");
  return path;
}

function feedText(version: string): string {
  return [
    `version: ${version}`,
    "files:",
    "  - url: >-",
    "      https://download.deepseek.com/dsh-desk/bin/mac-arm64/develop/deepseek-harness-test.zip",
    "    sha512: >-",
    "      kSRPxDN8lPXCYyqspz/lVPg1ix3BiCfPWoK6x2bjFXh0y9+O6rzLPz5XKGcHK2chCjo8T3SoMCUEfEXNQZK0Qg==",
    "    size: 10",
    "",
  ].join("\n");
}

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(response: { ok?: boolean; status?: number; body: string }): {
  fetchImpl: FetchLike;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      headers: { get: () => null },
      body: null,
      text: async () => response.body,
    } as unknown as Response;
  }) as unknown as FetchLike;
  return { fetchImpl, calls };
}

function fixture(overrides: InstallationOverrides = {}): {
  dir: string;
  launcher: string;
  bundle: string;
  launch: ProviderInstallationLaunch;
  deps: InstallationOverrides;
  calls: FetchCall[];
} {
  const dir = scratch();
  const launcher = makeLauncher(dir);
  const bundle = makeAppBundle(dir);
  writeSettings(dir, "darwin", { version: "1", updates: { channel: "develop" } });
  const launch: ProviderInstallationLaunch = {
    command: launcher,
    args: [],
    env: {},
    resolved: true,
  };
  const { fetchImpl, calls } = fakeFetch({ body: feedText("0.4.0-alpha.1") });
  const deps: InstallationOverrides = {
    platform: "darwin",
    arch: "arm64",
    home: dir,
    env: {},
    paseoHome: join(dir, ".paseo"),
    appBundlePath: bundle,
    launcherPath: launcher,
    fetchImpl,
    ...overrides,
  };
  return { dir, launcher, bundle, launch, deps, calls };
}

describe("SemVer parsing and precedence", () => {
  it("orders prereleases and release versions with SemVer precedence", () => {
    const ordered = ["0.3.0-rc.4", "0.3.0-rc.5", "0.3.0-rc.10", "0.3.0", "0.4.0-alpha.1", "1.0.0"];
    for (let i = 0; i < ordered.length; i += 1) {
      for (let j = 0; j < ordered.length; j += 1) {
        const order = compareSemVer(ordered[i] as string, ordered[j] as string);
        expect(order, `${ordered[i]} vs ${ordered[j]}`).toBe(i === j ? 0 : i < j ? -1 : 1);
      }
    }
    expect(compareSemVer("0.3.0", "0.3.0")).toBe(0);
    expect(compareSemVer("0.3.0+build.1", "0.3.0+build.2")).toBe(0);
    expect(compareSemVer("0.3.0-alpha", "0.3.0-alpha.1")).toBe(-1);
    expect(compareSemVer("0.3.0-alpha.1", "0.3.0-alpha.beta")).toBe(-1);
  });

  it("rejects invalid version input", () => {
    for (const value of ["", "v0.3.0", "0.3", "0.3.0.1", "01.2.3", "0.3.0-", "not-a-version"]) {
      expect(isValidSemVer(value), value).toBe(false);
      expect(parseSemVer(value), value).toBeUndefined();
    }
    expect(compareSemVer("0.3.0", "unknown")).toBeUndefined();
    expect(compareSemVer("unknown", "0.3.0")).toBeUndefined();
    expect(isValidSemVer("0.3.0-rc.4")).toBe(true);
    expect(parseSemVer("0.4.0-alpha.1+sha.abc")).toMatchObject({
      major: 0,
      minor: 4,
      patch: 0,
      prerelease: ["alpha", "1"],
      build: "sha.abc",
    });
  });
});

describe("DSH feed parsing and URL helpers", () => {
  it("parses the folded YAML feed and normalizes base64/hex sha512", () => {
    const parsed = parseFeedYaml(feedText("0.4.0-alpha.1"));
    expect(parsed.version).toBe("0.4.0-alpha.1");
    expect(parsed.url).toBe(
      "https://download.deepseek.com/dsh-desk/bin/mac-arm64/develop/deepseek-harness-test.zip",
    );
    expect(parsed.size).toBe(10);
    const hex = normalizeSha512(parsed.sha512 as string);
    expect(hex).toMatch(/^[0-9a-f]{128}$/);
    expect(normalizeSha512(hex as string)).toBe(hex);
    expect(normalizeSha512("not-a-hash")).toBeUndefined();
  });

  it("maps platforms to feed targets and filenames", () => {
    expect(feedTargetFor("darwin", "arm64")).toEqual({
      target: "mac-arm64",
      feed: expect.any(Function),
    });
    expect(feedTargetFor("darwin", "arm64")?.feed("develop")).toBe("develop-mac.yml");
    expect(feedTargetFor("darwin", "x64")?.feed("stable")).toBe("stable-mac.yml");
    expect(feedTargetFor("win32", "x64")?.feed("nightly")).toBe("nightly.yml");
    expect(feedTargetFor("win32", "arm64")?.feed("develop")).toBe("develop.yml");
    expect(feedTargetFor("linux", "x64")).toBeUndefined();
    expect(feedUrlFor("darwin", "arm64", "develop")).toBe(
      "https://download.deepseek.com/dsh-desk/feeds/mac-arm64/develop-mac.yml",
    );
    expect(feedUrlFor("darwin", "x64", "stable")).toBe(
      "https://download.deepseek.com/dsh-desk/feeds/mac-x64/stable-mac.yml",
    );
    expect(feedUrlFor("win32", "x64", "stable")).toBe(
      "https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml",
    );
    expect(feedUrlFor("win32", "arm64", "nightly")).toBe(
      "https://download.deepseek.com/dsh-desk/feeds/win-arm64/nightly.yml",
    );
    expect(feedUrlFor("linux", "x64", "stable")).toBeUndefined();
  });

  it("allowlists only HTTPS download.deepseek.com artifact URLs", () => {
    expect(
      isAllowedArtifactUrl("https://download.deepseek.com/dsh-desk/bin/mac-arm64/develop/x.zip"),
    ).toBe(true);
    for (const url of [
      "http://download.deepseek.com/x.zip",
      "https://download.deepseek.com.evil.test/x.zip",
      "https://evil.test/x.zip",
      "https://user:pass@download.deepseek.com/x.zip",
      "not a url",
    ]) {
      expect(isAllowedArtifactUrl(url), url).toBe(false);
    }
  });

  it("accepts only safe SemVer version directory names", () => {
    for (const value of [
      "0.4.0-alpha.1",
      "0.3.0-rc.4",
      "1.2.3",
      "../../etc",
      "1.2.3/../../x",
      "1.2.3/evil",
      "..",
      "",
      null,
      "v1.2.3",
    ]) {
      expect(isSafeVersion(value), String(value)).toBe(value === "0.4.0-alpha.1" || value === "0.3.0-rc.4" || value === "1.2.3");
    }
  });
});

describe("DSH Desktop channel resolution", () => {
  it("uses platform-specific settings paths on macOS, Windows and Linux", () => {
    const home = "/home/tester";
    expect(desktopSettingsPath({ platform: "darwin", home, env: {} })).toBe(
      "/home/tester/Library/Application Support/@deepseek-ai/dsh-desktop/desktop/settings.json",
    );
    expect(
      desktopSettingsPath({ platform: "win32", home, env: { APPDATA: "C:\\Users\\tester\\AppData\\Roaming" } }),
    ).toBe(join("C:\\Users\\tester\\AppData\\Roaming", "@deepseek-ai", "dsh-desktop", "desktop", "settings.json"));
    expect(
      desktopSettingsPath({ platform: "linux", home, env: { XDG_CONFIG_HOME: "/x/config" } }),
    ).toBe("/x/config/@deepseek-ai/dsh-desktop/desktop/settings.json");
    expect(desktopSettingsPath({ platform: "linux", home, env: {} })).toBe(
      "/home/tester/.config/@deepseek-ai/dsh-desktop/desktop/settings.json",
    );
  });

  it("defaults to stable and honors stable, develop and unlocked nightly", () => {
    const home = scratch();
    expect(readDesktopChannel({ platform: "darwin", home, env: {} })).toMatchObject({
      status: "ok",
      channel: "stable",
    });
    writeSettings(home, "darwin", { version: "1", updates: {} });
    expect(readDesktopChannel({ platform: "darwin", home, env: {} })).toMatchObject({
      status: "ok",
      channel: "stable",
    });
    writeSettings(home, "darwin", { version: "1", updates: { channel: "stable" } });
    expect(readDesktopChannel({ platform: "darwin", home, env: {} })).toMatchObject({
      status: "ok",
      channel: "stable",
    });
    writeSettings(home, "darwin", { version: "1", updates: { channel: "develop" } });
    expect(readDesktopChannel({ platform: "darwin", home, env: {} })).toMatchObject({
      status: "ok",
      channel: "develop",
    });
    writeSettings(home, "darwin", {
      version: "1",
      updates: { channel: "nightly", channelUnlocked: true },
    });
    expect(readDesktopChannel({ platform: "darwin", home, env: {} })).toMatchObject({
      status: "ok",
      channel: "nightly",
    });
  });

  it("resolves locked or legacy nightly to stable", () => {
    const home = scratch();
    writeSettings(home, "darwin", { version: "1", updates: { channel: "nightly", channelUnlocked: false } });
    expect(readDesktopChannel({ platform: "darwin", home, env: {} })).toMatchObject({
      status: "ok",
      channel: "stable",
    });
    writeSettings(home, "darwin", { updates: { channel: "nightly" } });
    expect(readDesktopChannel({ platform: "darwin", home, env: {} })).toMatchObject({
      status: "ok",
      channel: "stable",
    });
    writeSettings(home, "darwin", { version: 1, updates: { channel: "nightly", channelUnlocked: true } });
    expect(readDesktopChannel({ platform: "darwin", home, env: {} })).toMatchObject({
      status: "ok",
      channel: "stable",
    });
  });

  it("reads Windows settings via APPDATA", () => {
    const home = scratch();
    const appData = join(home, "Roaming");
    const path = join(appData, "@deepseek-ai", "dsh-desktop", "desktop", "settings.json");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: "1", updates: { channel: "develop" } }), "utf8");
    expect(
      readDesktopChannel({ platform: "win32", home, env: { APPDATA: appData } }),
    ).toMatchObject({ status: "ok", channel: "develop", settingsPath: path });
  });

  it("returns unknown for malformed settings or unknown channels", () => {
    const home = scratch();
    writeSettings(home, "darwin", "{not json");
    expect(readDesktopChannel({ platform: "darwin", home, env: {} }).status).toBe("unknown");
    writeSettings(home, "darwin", { version: "1", updates: { channel: "beta" } });
    expect(readDesktopChannel({ platform: "darwin", home, env: {} })).toMatchObject({
      status: "unknown",
      message: expect.stringContaining("Unknown DSH update channel"),
    });
    writeSettings(home, "darwin", { version: "1", updates: 7 });
    expect(readDesktopChannel({ platform: "darwin", home, env: {} }).status).toBe("unknown");
    writeSettings(home, "darwin", "[]");
    expect(readDesktopChannel({ platform: "darwin", home, env: {} }).status).toBe("unknown");
  });
});

describe("installation contract: inspect", () => {
  it("returns not_installed without running anything when the launch is absent or unresolved", async () => {
    let ran = 0;
    const exec: ExecFileLike = async () => {
      ran += 1;
      return { stdout: "0.3.0\n", stderr: "" };
    };
    const installation = createDshInstallation({ exec, launcherPath: "/x/launcher.sh" });
    expect(await installation.inspect?.({ signal: new AbortController().signal })).toEqual({
      status: "not_installed",
    });
    expect(
      await installation.inspect?.({
        signal: new AbortController().signal,
        launch: { command: "dsh", args: [], env: {}, resolved: false },
      }),
    ).toEqual({ status: "not_installed" });
    expect(ran).toBe(0);
  });

  it("runs the launch with --version, preserves args/env, and returns the first non-empty line", async () => {
    let seen: { command: string; args: string[]; options: unknown } | undefined;
    const exec: ExecFileLike = async (command, args, options) => {
      seen = { command, args, options };
      return { stdout: "\n  0.4.0-alpha.1  \nsecond\n", stderr: "" };
    };
    const installation = createDshInstallation({
      exec,
      launcherPath: "/x/launcher.sh",
      dataDir: "/tmp/plugin-data",
      inspectTimeoutMs: 4321,
    });
    const controller = new AbortController();
    const launch: ProviderInstallationLaunch = {
      command: "/x/launcher.sh",
      args: ["--profile", "web"],
      env: { DSH_APP_BUNDLE: "/tmp/App.app" },
      resolved: true,
    };
    expect(
      await installation.inspect?.({ launch, signal: controller.signal }),
    ).toEqual({ status: "installed", version: "0.4.0-alpha.1" });
    expect(seen).toEqual({
      command: "/x/launcher.sh",
      args: ["--profile", "web", "--version"],
      options: {
        env: {
          DSH_APP_BUNDLE: "/tmp/App.app",
          DSH_WEB_PLUGIN_DATA_DIR: "/tmp/plugin-data",
        },
        signal: controller.signal,
        timeout: 4321,
      },
    });
  });

  it("fails with a descriptive error on probe failure or empty output", async () => {
    const installation = createDshInstallation({
      exec: async () => {
        throw new Error("exit code 2");
      },
      launcherPath: "/x/launcher.sh",
    });
    const launch: ProviderInstallationLaunch = {
      command: "/x/launcher.sh",
      args: [],
      env: {},
      resolved: true,
    };
    await expect(
      installation.inspect?.({ launch, signal: new AbortController().signal }),
    ).rejects.toThrow(/probe failed.*exit code 2/);
    const empty = createDshInstallation({
      exec: async () => ({ stdout: "\n \n", stderr: "" }),
      launcherPath: "/x/launcher.sh",
    });
    await expect(
      empty.inspect?.({ launch, signal: new AbortController().signal }),
    ).rejects.toThrow(/probe returned no version/);
  });

  it("runs a real temporary executable for inspect", async () => {
    const dir = scratch();
    const script = join(dir, "fake-dsh.sh");
    writeFileSync(script, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.8.7; fi\n');
    chmodSync(script, 0o755);
    const installation = createDshInstallation({ launcherPath: script });
    const result = await installation.inspect?.({
      signal: new AbortController().signal,
      launch: { command: script, args: [], env: {}, resolved: true },
    });
    expect(result).toEqual({ status: "installed", version: "9.8.7" });
  });
});

describe("installation contract: checkForUpdates", () => {
  it("reports a newer prerelease, rc.10 ordering and a release superseding a prerelease", async () => {
    for (const [installed, feed, expected] of [
      ["0.3.0-rc.4", "0.3.0-rc.5", "available"],
      ["0.3.0-rc.4", "0.3.0-rc.10", "available"],
      ["0.3.0-rc.5", "0.3.0", "available"],
      ["0.4.0-alpha.1", "0.4.0-alpha.1", "current"],
      ["0.3.0", "0.3.0-rc.5", "current"],
    ] as const) {
      const f = fixture();
      const installation = createDshInstallation({
        ...f.deps,
        fetchImpl: fakeFetch({ body: feedText(feed) }).fetchImpl,
      });
      const result = await installation.checkForUpdates?.({
        launch: f.launch,
        installedVersion: installed,
        signal: new AbortController().signal,
      });
      if (expected === "available") {
        expect(result, `${installed} -> ${feed}`).toEqual({
          status: "available",
          versions: [feed],
        });
      } else {
        expect(result, `${installed} -> ${feed}`).toEqual({ status: "current" });
      }
    }
  });

  it("returns unknown for absent or invalid installedVersion without running anything", async () => {
    let ran = 0;
    const f = fixture({
      exec: async () => {
        ran += 1;
        return { stdout: "0.3.0\n", stderr: "" };
      },
    });
    const installation = createDshInstallation(f.deps);
    for (const installedVersion of [undefined, "", "unknown", "v0.3.0"]) {
      const result = await installation.checkForUpdates?.({
        launch: f.launch,
        ...(installedVersion === undefined ? {} : { installedVersion }),
        signal: new AbortController().signal,
      });
      expect(result?.status, String(installedVersion)).toBe("unknown");
    }
    expect(ran).toBe(0);
    expect(f.calls).toHaveLength(0);
  });

  it("selects the feed from DSH Desktop settings and platform target", async () => {
    const cases: Array<{
      platform: NodeJS.Platform;
      arch: string;
      settings: unknown;
      expected: string;
    }> = [
      {
        platform: "darwin",
        arch: "arm64",
        settings: { version: "1", updates: { channel: "stable" } },
        expected: "https://download.deepseek.com/dsh-desk/feeds/mac-arm64/stable-mac.yml",
      },
      {
        platform: "darwin",
        arch: "arm64",
        settings: { version: "1", updates: { channel: "develop" } },
        expected: "https://download.deepseek.com/dsh-desk/feeds/mac-arm64/develop-mac.yml",
      },
      {
        platform: "darwin",
        arch: "arm64",
        settings: { version: "1", updates: { channel: "nightly", channelUnlocked: true } },
        expected: "https://download.deepseek.com/dsh-desk/feeds/mac-arm64/nightly-mac.yml",
      },
      {
        platform: "darwin",
        arch: "arm64",
        settings: { version: "1", updates: { channel: "nightly", channelUnlocked: false } },
        expected: "https://download.deepseek.com/dsh-desk/feeds/mac-arm64/stable-mac.yml",
      },
      {
        platform: "darwin",
        arch: "x64",
        settings: { updates: {} },
        expected: "https://download.deepseek.com/dsh-desk/feeds/mac-x64/stable-mac.yml",
      },
      {
        platform: "win32",
        arch: "x64",
        settings: { version: "1", updates: { channel: "develop" } },
        expected: "https://download.deepseek.com/dsh-desk/feeds/win-x64/develop.yml",
      },
      {
        platform: "win32",
        arch: "arm64",
        settings: { version: "1", updates: { channel: "stable" } },
        expected: "https://download.deepseek.com/dsh-desk/feeds/win-arm64/stable.yml",
      },
    ];
    for (const entry of cases) {
      const dir = scratch();
      const launcher = makeLauncher(dir);
      // The app bundle sits next to the launcher; Windows path construction is
      // still exercised via the platform override.
      const bundle = makeAppBundle(dir);
      writeSettings(dir, entry.platform, entry.settings);
      const { fetchImpl, calls } = fakeFetch({ body: feedText("0.4.0-alpha.1") });
      const installation = createDshInstallation({
        platform: entry.platform,
        arch: entry.arch,
        home: dir,
        env: {},
        paseoHome: join(dir, ".paseo"),
        appBundlePath: bundle,
        launcherPath: launcher,
        fetchImpl,
      });
      const result = await installation.checkForUpdates?.({
        launch: { command: launcher, args: [], env: {}, resolved: true },
        installedVersion: "0.3.0-rc.4",
        signal: new AbortController().signal,
      });
      expect(result, entry.expected).toEqual({ status: "available", versions: ["0.4.0-alpha.1"] });
      expect(calls.map((call) => call.url)).toEqual([entry.expected]);
    }
  });

  it("does not fetch for PATH, overridden, unresolved or non-bundle launches", async () => {
    const f = fixture();
    const installation = createDshInstallation(f.deps);
    const cases: ProviderInstallationLaunch[] = [
      { command: "dsh", args: [], env: {}, resolved: true },
      { command: "/some/other/command", args: [], env: {}, resolved: true },
      { command: f.launcher, args: [], env: {}, resolved: false },
      { command: f.launcher, args: [], env: { DSH_APP_BUNDLE: "/missing/App.app" }, resolved: true },
    ];
    for (const launch of cases) {
      const result = await installation.checkForUpdates?.({
        launch,
        installedVersion: "0.3.0-rc.4",
        signal: new AbortController().signal,
      });
      expect(result?.status, JSON.stringify(launch)).toBe("unknown");
      expect(result?.status === "unknown" ? result.message : "").toContain("DSH Desktop");
    }
    expect(f.calls).toHaveLength(0);
  });

  it("returns unknown for malformed settings, malformed feed and HTTP/network/timeout failures", async () => {
    const dir = scratch();
    const launcher = makeLauncher(dir);
    const bundle = makeAppBundle(dir);
    const launch: ProviderInstallationLaunch = {
      command: launcher,
      args: [],
      env: {},
      resolved: true,
    };
    const base = {
      platform: "darwin" as const,
      arch: "arm64",
      home: dir,
      env: {},
      paseoHome: join(dir, ".paseo"),
      appBundlePath: bundle,
      launcherPath: launcher,
    };
    writeSettings(dir, "darwin", "{bad json");
    let installation = createDshInstallation(base);
    expect(
      (
        await installation.checkForUpdates?.({
          launch,
          installedVersion: "0.3.0-rc.4",
          signal: new AbortController().signal,
        })
      )?.status,
    ).toBe("unknown");

    writeSettings(dir, "darwin", { version: "1", updates: { channel: "develop" } });
    installation = createDshInstallation({
      ...base,
      fetchImpl: fakeFetch({ ok: false, status: 503, body: "" }).fetchImpl,
    });
    let result = await installation.checkForUpdates?.({
      launch,
      installedVersion: "0.3.0-rc.4",
      signal: new AbortController().signal,
    });
    expect(result?.status).toBe("unknown");
    expect(result?.status === "unknown" ? result.message : "").toContain("503");

    installation = createDshInstallation({
      ...base,
      fetchImpl: fakeFetch({ body: "files: []\n" }).fetchImpl,
    });
    result = await installation.checkForUpdates?.({
      launch,
      installedVersion: "0.3.0-rc.4",
      signal: new AbortController().signal,
    });
    expect(result?.status).toBe("unknown");

    installation = createDshInstallation({
      ...base,
      fetchImpl: fakeFetch({ body: "version: not-semver\n" }).fetchImpl,
    });
    result = await installation.checkForUpdates?.({
      launch,
      installedVersion: "0.3.0-rc.4",
      signal: new AbortController().signal,
    });
    expect(result?.status).toBe("unknown");

    installation = createDshInstallation({
      ...base,
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as FetchLike,
    });
    result = await installation.checkForUpdates?.({
      launch,
      installedVersion: "0.3.0-rc.4",
      signal: new AbortController().signal,
    });
    expect(result?.status).toBe("unknown");
    expect(result?.status === "unknown" ? result.message : "").toContain("network down");

    installation = createDshInstallation({
      ...base,
      feedTimeoutMs: 25,
      fetchImpl: ((_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as unknown as FetchLike,
    });
    result = await installation.checkForUpdates?.({
      launch,
      installedVersion: "0.3.0-rc.4",
      signal: new AbortController().signal,
    });
    expect(result?.status).toBe("unknown");
    expect(result?.status === "unknown" ? result.message : "").toContain("timed out");
  });

  it("sends no credentials/device headers and never downloads a release package", async () => {
    const f = fixture();
    const installation = createDshInstallation(f.deps);
    const result = await installation.checkForUpdates?.({
      launch: f.launch,
      installedVersion: "0.3.0-rc.4",
      signal: new AbortController().signal,
    });
    expect(result?.status).toBe("available");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toContain("/feeds/mac-arm64/develop-mac.yml");
    const init = f.calls[0]?.init as Record<string, unknown> | undefined;
    expect(init?.headers).toBeUndefined();
    expect(init?.credentials).toBeUndefined();
    expect(init?.body).toBeUndefined();
    expect(Object.keys(init ?? {})).toEqual(["signal"]);
  });

  it("accepts a valid provider-managed runtime as the active bundle", async () => {
    const f = fixture({ appBundlePath: "/nonexistent/DeepSeek Harness.app" });
    const runtimeRoot = join(f.deps.paseoHome as string, "plugin-data", "dsh-web-provider", "runtimes");
    const version = "0.4.0-alpha.1";
    const bundle = join(runtimeRoot, version, "DeepSeek Harness.app");
    mkdirSync(join(bundle, "Contents", "Resources"), { recursive: true });
    writeFileSync(join(bundle, "Contents", "Info.plist"), "<plist/>", "utf8");
    writeFileSync(join(bundle, "Contents", "Resources", "app.asar"), "asar", "utf8");
    mkdirSync(runtimeRoot, { recursive: true });
    writeFileSync(join(runtimeRoot, "current"), `${version}\n`, "utf8");
    const installation = createDshInstallation(f.deps);
    const result = await installation.checkForUpdates?.({
      launch: f.launch,
      installedVersion: version,
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ status: "current" });
    expect(f.calls).toHaveLength(1);
  });

  it("resolves the active managed runtime from Paseo's explicit plugin data directory", async () => {
    const f = fixture({ appBundlePath: "/nonexistent/DeepSeek Harness.app" });
    const dataDir = join(f.dir, "explicit-data");
    const runtimeRoot = join(dataDir, "runtimes");
    const version = "0.4.0-alpha.1";
    const bundle = join(runtimeRoot, version, "DeepSeek Harness.app");
    mkdirSync(join(bundle, "Contents", "Resources"), { recursive: true });
    writeFileSync(join(bundle, "Contents", "Info.plist"), "<plist/>", "utf8");
    writeFileSync(join(bundle, "Contents", "Resources", "app.asar"), "asar", "utf8");
    mkdirSync(runtimeRoot, { recursive: true });
    writeFileSync(join(runtimeRoot, "current"), `${version}\n`, "utf8");
    const installation = createDshInstallation({ ...f.deps, dataDir });
    const result = await installation.checkForUpdates?.({
      launch: f.launch,
      installedVersion: version,
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ status: "current" });
  });
});

describe("installation contract shape and update wiring", () => {
  it("exposes official URLs, inspect, checkForUpdates and update", () => {
    const installation = createDshInstallation({ launcherPath: "/x/launcher.sh" });
    expect(installation.installUrl).toBe(DSH_INSTALL_URL);
    expect(installation.updateUrl).toBe(DSH_UPDATE_URL);
    expect(installation.installUrl).toBe("https://deepseek.com/harness");
    expect(installation.updateUrl).toBe("https://deepseek.com/harness");
    expect(typeof installation.inspect).toBe("function");
    expect(typeof installation.checkForUpdates).toBe("function");
    expect(typeof installation.update).toBe("function");
  });

  it("forwards progress and succeeds through installation.update, then inspect reports the new version", async () => {
    const dir = scratch();
    const launcher = makeLauncher(dir);
    const paseoHome = join(dir, ".paseo");
    writeSettings(dir, "darwin", { version: "1", updates: { channel: "develop" } });
    const artifact = Buffer.from("official-artifact-bytes");
    const sha512Base64 = (
      await import("node:crypto")
    )
      .createHash("sha512")
      .update(artifact)
      .digest("base64");
    const feed = [
      "version: 0.4.0-alpha.1",
      "files:",
      "  - url: >-",
      "      https://download.deepseek.com/dsh-desk/bin/mac-arm64/develop/test.zip",
      `    sha512: >-`,
      `      ${sha512Base64}`,
      `    size: ${String(artifact.length)}`,
      "",
    ].join("\n");
    const fetchUrls: string[] = [];
    const fetchImpl = (async (url: string) => {
      fetchUrls.push(url);
      if (url.includes("/feeds/")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: null,
          text: async () => feed,
        } as unknown as Response;
      }
      return new Response(artifact, { status: 200 });
    }) as unknown as FetchLike;
    const exec: ExecFileLike = async (command, args) => {
      if (args.includes("--version")) {
        try {
          const current = readFileSync(
            join(paseoHome, "plugin-data", "dsh-web-provider", "runtimes", "current"),
            "utf8",
          ).trim();
          return { stdout: `${current}\n`, stderr: "" };
        } catch {
          return { stdout: "0.4.0-alpha.1\n", stderr: "" };
        }
      }
      return { stdout: "", stderr: "" };
    };
    const installation = createDshInstallation({
      platform: "darwin",
      arch: "arm64",
      home: dir,
      env: {},
      paseoHome,
      settingsPath: desktopSettingsPath({ platform: "darwin", home: dir, env: {} }),
      appBundlePath: join(dir, "No Desktop.app"),
      launcherPath: launcher,
      fetchImpl,
      exec,
      probeActiveVersion: async () => "0.4.0-alpha.1",
      listArchiveEntries: async () => ["DeepSeek Harness.app/Contents/Info.plist"],
      extractArchive: async (_archive, destination) => {
        const bundle = join(destination, "DeepSeek Harness.app");
        mkdirSync(join(bundle, "Contents", "Resources", "runtime"), { recursive: true });
        writeFileSync(join(bundle, "Contents", "Info.plist"), "<plist/>", "utf8");
        writeFileSync(join(bundle, "Contents", "Resources", "app.asar"), "asar", "utf8");
      },
      readBundleVersion: async () => "0.4.0-alpha.1",
    });
    const reports: ProviderUpdateReport[] = [];
    const launch: ProviderInstallationLaunch = {
      command: launcher,
      args: [],
      env: {},
      resolved: true,
    };
    const result = await installation.update?.({
      launch,
      signal: new AbortController().signal,
      report: (event) => reports.push(event),
    });
    expect(result?.status).toBe("succeeded");
    expect(result?.message).toContain("Updated provider-owned DSH runtime to 0.4.0-alpha.1");
    expect(result?.message).toContain("Running sessions keep their current host");
    expect(result?.message).toContain("new host starts use 0.4.0-alpha.1");
    const texts = reports.map((event) => event.text).join("\n");
    expect(texts).toContain("Downloading DSH runtime 0.4.0-alpha.1");
    expect(texts).toContain("Verifying DSH runtime 0.4.0-alpha.1");
    expect(texts).toContain("Extracting DSH runtime 0.4.0-alpha.1");
    expect(texts).toContain("Activating DSH runtime 0.4.0-alpha.1");
    const runtimeRoot = join(paseoHome, "plugin-data", "dsh-web-provider", "runtimes");
    expect(readFileSync(join(runtimeRoot, "current"), "utf8").trim()).toBe("0.4.0-alpha.1");
    expect(
      readFileSync(join(runtimeRoot, "0.4.0-alpha.1", "DeepSeek Harness.app", "Contents", "Resources", "app.asar"), "utf8"),
    ).toBe("asar");
    expect(fetchUrls).toEqual([
      "https://download.deepseek.com/dsh-desk/feeds/mac-arm64/develop-mac.yml",
      "https://download.deepseek.com/dsh-desk/bin/mac-arm64/develop/test.zip",
    ]);
    const inspected = await installation.inspect?.({
      launch,
      signal: new AbortController().signal,
    });
    expect(inspected).toEqual({ status: "installed", version: "0.4.0-alpha.1" });
    const checked = await installation.checkForUpdates?.({
      launch,
      installedVersion: "0.4.0-alpha.1",
      signal: new AbortController().signal,
    });
    expect(checked).toEqual({ status: "current" });
  });

  it("fails through installation.update under an explicit DSH_APP_BUNDLE override", async () => {
    const f = fixture();
    const installation = createDshInstallation(f.deps);
    const result = await installation.update?.({
      launch: { ...f.launch, env: { DSH_APP_BUNDLE: "/tmp/Explicit.app" } },
      signal: new AbortController().signal,
      report: () => undefined,
    });
    expect(result?.status).toBe("failed");
    expect(result?.status === "failed" ? result.message : "").toContain("DSH_APP_BUNDLE override");
    expect(f.calls).toHaveLength(0);
  });

  it("fails through installation.update on an overridden launcher and leaves the pointer untouched", async () => {
    const f = fixture();
    const runtimeRoot = join(f.deps.paseoHome as string, "plugin-data", "dsh-web-provider", "runtimes");
    mkdirSync(runtimeRoot, { recursive: true });
    writeFileSync(join(runtimeRoot, "current"), "0.4.0-alpha.1\n", "utf8");
    const installation = createDshInstallation({
      ...f.deps,
      probeActiveVersion: async () => "0.4.0-alpha.1",
      listArchiveEntries: async () => ["DeepSeek Harness.app/Contents/Info.plist"],
      extractArchive: async () => undefined,
      readBundleVersion: async () => "0.4.0-alpha.1",
    });
    const reports: ProviderUpdateReport[] = [];
    const result = await installation.update?.({
      launch: { command: "/operator/overridden-dsh", args: [], env: {}, resolved: true },
      signal: new AbortController().signal,
      report: (event) => reports.push(event),
    });
    // An operator-overridden command is not the provider launcher and must
    // fail before fetching or changing anything.
    expect(result?.status).toBe("failed");
    expect(result?.status === "failed" ? result.message : "").toContain("launcher");
    expect(readFileSync(join(runtimeRoot, "current"), "utf8").trim()).toBe("0.4.0-alpha.1");
    expect(f.calls).toHaveLength(0);
  });
});
