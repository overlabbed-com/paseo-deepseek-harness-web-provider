import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderInstallationLaunch, ProviderUpdateReport } from "@getpaseo/plugin/server/provider";
import type { FetchLike } from "./dsh-feed.js";
import {
  bundleHasAsar,
  getManagedRuntime,
  isProviderLauncher,
  isValidAppBundle,
  managedBundlePath,
  performRuntimeUpdate,
  readPointer,
  resolveActiveBundle,
  rollbackManagedRuntime,
  runtimeRootFor,
  runtimeRootForDataDir,
  validateArchiveEntries,
  type RuntimeDependencies,
} from "./runtime-manager.js";
import { installStableLauncher, stableLauncherPath } from "./launcher.js";

const roots: string[] = [];
const servers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of servers.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-runtime-manager-"));
  roots.push(dir);
  return dir;
}

function makeLauncher(dir: string): string {
  const launcher = join(dir, "dsh-web-host.sh");
  writeFileSync(launcher, "#!/bin/sh\necho launcher\n", { mode: 0o755 });
  return launcher;
}

function writeSettings(dir: string, doc: unknown): string {
  const path = join(dir, "settings.json");
  writeFileSync(path, typeof doc === "string" ? doc : JSON.stringify(doc), "utf8");
  return path;
}

function makeValidBundle(bundlePath: string): void {
  mkdirSync(join(bundlePath, "Contents", "Resources", "runtime"), { recursive: true });
  writeFileSync(join(bundlePath, "Contents", "Info.plist"), "<plist/>", "utf8");
  writeFileSync(join(bundlePath, "Contents", "Resources", "app.asar"), "asar", "utf8");
}

function createManaged(root: string, version: string): string {
  const bundle = managedBundlePath(root, version);
  makeValidBundle(bundle);
  return bundle;
}

function writeManifest(dir: string, current: string | undefined, previous?: string): string {
  const root = runtimeRootFor(join(dir, ".paseo"));
  mkdirSync(root, { recursive: true });
  if (current !== undefined) writeFileSync(join(root, "current"), `${current}\n`, "utf8");
  if (previous !== undefined) writeFileSync(join(root, "previous"), `${previous}\n`, "utf8");
  return root;
}

function sha512Base64(bytes: Buffer): string {
  return createHash("sha512").update(bytes).digest("base64");
}

function feedYaml(options: {
  version: string;
  url: string;
  size: number;
  sha512: string;
}): string {
  return [
    `version: ${options.version}`,
    "files:",
    "  - url: >-",
    `      ${options.url}`,
    "    sha512: >-",
    `      ${options.sha512}`,
    `    size: ${String(options.size)}`,
    "",
  ].join("\n");
}

interface LocalServer {
  port: number;
  requests: string[];
  close: () => Promise<void>;
}

async function localServer(
  handler: (req: IncomingMessage, res: ServerResponse, requests: string[]) => void,
): Promise<LocalServer> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "/");
    handler(req, res, requests);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server port");
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  servers.push(close);
  return { port: address.port, requests, close };
}

/** Rewrite the official host to the local HTTP fixture so the allowlist stays real. */
function rewritingFetch(port: number, calls: string[]): FetchLike {
  return (async (url: string, init?: RequestInit) => {
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.hostname !== "download.deepseek.com") {
      throw new Error(`unexpected host in fetch: ${parsed.hostname}`);
    }
    const local = `http://127.0.0.1:${String(port)}${parsed.pathname}${parsed.search}`;
    const response = await fetch(local, init);
    return new Response(response.body, { status: response.status, headers: response.headers });
  }) as unknown as FetchLike;
}

const DEFAULT_VERSION = "0.4.0-alpha.1";

interface Fixture {
  dir: string;
  launcher: string;
  paseoHome: string;
  runtimeRoot: string;
  launch: ProviderInstallationLaunch;
  deps: RuntimeDependencies;
  fetchCalls: string[];
  serverRequests: string[];
  server: LocalServer;
  report: ProviderUpdateReport[];
  artifactBytes: Buffer;
}

interface FixtureOptions {
  version?: string;
  activeVersion?: string;
  bytes?: Buffer;
  sizeOverride?: number;
  sha512Override?: string;
  artifactStatus?: number;
  artifactUrl?: string;
  feedBody?: string;
  feedStatus?: number;
  settings?: unknown | string;
  platform?: NodeJS.Platform;
  arch?: string;
  launcherCommand?: string;
  resolved?: boolean;
  managedCurrent?: string;
  managedPrevious?: string;
  managedVersions?: string[];
  lock?: boolean;
  redirectLocation?: string;
  readBundleVersion?: string;
  extractBundle?: boolean;
  probeThrows?: boolean;
  hooks?: RuntimeDependencies["hooks"];
  slowArtifact?: boolean;
}

async function setupFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const dir = scratch();
  const launcher = join(dir, "dsh-web-host.sh");
  if (options.launcherCommand === undefined) makeLauncher(dir);
  else {
    writeFileSync(launcher, "#!/bin/sh\necho launcher\n", { mode: 0o755 });
  }
  const version = options.version ?? DEFAULT_VERSION;
  const bytes = options.bytes ?? Buffer.from(`artifact-${version}`);
  const artifactUrl =
    options.artifactUrl ??
    `https://download.deepseek.com/dsh-desk/bin/mac-arm64/develop/test-${version}.zip`;
  const size = options.sizeOverride ?? bytes.length;
  const sha512 = options.sha512Override ?? sha512Base64(bytes);
  const feed = options.feedBody ?? feedYaml({ version, url: artifactUrl, size, sha512 });
  const server = await localServer((req, res) => {
    const path = req.url ?? "/";
    if (path.includes("/feeds/")) {
      if (options.feedStatus !== undefined && options.feedStatus !== 200) {
        res.statusCode = options.feedStatus;
        res.end("feed error");
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "text/yaml");
      res.end(feed);
      return;
    }
    if (path === "/dsh-desk/bin/redirect.zip") {
      res.statusCode = 302;
      res.setHeader("location", options.redirectLocation ?? artifactUrl);
      res.end();
      return;
    }
    if (path === "/dsh-desk/bin/slow.zip") {
      res.statusCode = 200;
      res.write(Buffer.from("first-chunk-"));
      // Keep the response open until the client aborts; the caller's abort
      // signal must tear the download down and clean staging.
      const timer = setTimeout(() => {
        try {
          res.end(Buffer.from("late-chunk"));
        } catch {
          // Already closed by abort.
        }
      }, 5_000);
      res.on("close", () => clearTimeout(timer));
      return;
    }
    if (path === "/dsh-desk/bin/fail.zip" || (options.artifactStatus !== undefined && options.artifactStatus !== 200)) {
      res.statusCode = options.artifactStatus ?? 500;
      res.end("artifact error");
      return;
    }
    res.statusCode = 200;
    res.end(bytes);
  });
  const settingsPath =
    options.settings === undefined
      ? writeSettings(dir, { version: "1", updates: { channel: "develop" } })
      : typeof options.settings === "string"
        ? (writeFileSync(join(dir, "settings.json"), options.settings, "utf8"), join(dir, "settings.json"))
        : (writeFileSync(join(dir, "settings.json"), JSON.stringify(options.settings), "utf8"), join(dir, "settings.json"));
  const paseoHome = join(dir, ".paseo");
  const runtimeRoot = runtimeRootFor(paseoHome);
  if (options.managedVersions !== undefined) {
    mkdirSync(runtimeRoot, { recursive: true });
    for (const installed of options.managedVersions) createManaged(runtimeRoot, installed);
  }
  if (options.managedCurrent !== undefined || options.managedPrevious !== undefined) {
    writeManifest(dir, options.managedCurrent, options.managedPrevious);
  }
  if (options.lock === true) {
    mkdirSync(runtimeRoot, { recursive: true });
    writeFileSync(join(runtimeRoot, ".update.lock"), "other-process\n", "utf8");
  }
  const fetchCalls: string[] = [];
  const report: ProviderUpdateReport[] = [];
  const deps: RuntimeDependencies = {
    platform: options.platform ?? "darwin",
    arch: options.arch ?? "arm64",
    home: dir,
    env: {},
    paseoHome,
    settingsPath,
    appBundlePath: join(dir, "No Desktop.app"),
    launcherPath: launcher,
    fetchImpl: rewritingFetch(server.port, fetchCalls),
    probeActiveVersion: async () => {
      if (options.probeThrows === true) throw new Error("probe unavailable");
      return options.activeVersion ?? "0.4.0-alpha.1";
    },
    listArchiveEntries: async () => ["DeepSeek Harness.app/Contents/Info.plist"],
    extractArchive: async (_archive, destination) => {
      if (options.extractBundle !== false) {
        makeValidBundle(join(destination, "DeepSeek Harness.app"));
      }
    },
    readBundleVersion: async () => options.readBundleVersion ?? version,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
  };
  const launch: ProviderInstallationLaunch = {
    command: options.launcherCommand ?? launcher,
    args: [],
    env: {},
    resolved: options.resolved ?? true,
  };
  return {
    dir,
    launcher,
    paseoHome,
    runtimeRoot,
    launch,
    deps,
    fetchCalls,
    serverRequests: server.requests,
    server,
    report,
    artifactBytes: bytes,
  };
}

describe("runtime store and pointer helpers", () => {
  it("builds the provider-owned store path and validates bundles", () => {
    const dir = scratch();
    const root = runtimeRootFor(join(dir, ".paseo"));
    expect(root).toBe(join(dir, ".paseo", "plugin-data", "dsh-web-provider", "runtimes"));
    const bundle = managedBundlePath(root, "0.4.0-alpha.1");
    expect(bundle).toBe(join(root, "0.4.0-alpha.1", "DeepSeek Harness.app"));
    expect(isValidAppBundle(bundle)).toBe(false);
    expect(bundleHasAsar(bundle)).toBe(false);
    makeValidBundle(bundle);
    expect(isValidAppBundle(bundle)).toBe(true);
    expect(bundleHasAsar(bundle)).toBe(true);
    rmSync(join(bundle, "Contents", "Resources", "app.asar"));
    expect(isValidAppBundle(bundle)).toBe(false);
    expect(bundleHasAsar(bundle)).toBe(false);
  });

  it("uses Paseo's explicit plugin data directory for the active managed runtime", () => {
    const dir = scratch();
    const dataDir = join(dir, "explicit", "dsh-web-provider");
    const root = runtimeRootForDataDir(dataDir);
    expect(root).toBe(join(dataDir, "runtimes"));
    expect(runtimeRootForDataDir(join(dir, ".paseo", "plugin-data", "dsh-web-provider"))).toBe(
      runtimeRootFor(join(dir, ".paseo")),
    );
    mkdirSync(root, { recursive: true });
    createManaged(root, "0.4.0-alpha.1");
    writeFileSync(join(root, "current"), "0.4.0-alpha.1\n", "utf8");
    expect(
      resolveActiveBundle({ env: {} }, join(dir, ".paseo"), "/nonexistent/Desktop.app", dataDir),
    ).toMatchObject({ kind: "managed", version: "0.4.0-alpha.1" });
  });

  it("resolves the default update launcher from the explicit data directory", async () => {
    const base = scratch();
    const dataDir = join(base, "explicit", "dsh-web-provider");
    const checkout = join(base, "plugins", "dsh-web-provider", "uuid", "checkout");
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    writeFileSync(join(checkout, "scripts", "dsh-web-host.sh"), "#!/bin/sh\n", "utf8");
    writeFileSync(
      join(base, "config.json"),
      JSON.stringify({
        plugins: { "dsh-web-provider": { source: "directory", path: checkout } },
      }),
      "utf8",
    );
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = base;
    try {
      expect(installStableLauncher(base, dataDir)).toBe(stableLauncherPath(base, dataDir));
      const settingsPath = join(base, "settings.json");
      writeFileSync(
        settingsPath,
        JSON.stringify({ version: "1", updates: { channel: "develop" } }),
        "utf8",
      );
      const launcher = stableLauncherPath(base, dataDir);
      const result = await performRuntimeUpdate({
        platform: "darwin",
        arch: "arm64",
        home: base,
        env: {},
        dataDir,
        settingsPath,
        launch: { command: launcher, args: [], env: {}, resolved: true },
        fetchImpl: async () => {
          throw new Error("offline");
        },
      });
      expect(result.status).toBe("failed");
      expect(result.status === "failed" ? result.message : "").toMatch(/^feed:/);
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
  });

  it("validates current/previous pointers and rejects unsafe version names", () => {
    const dir = scratch();
    const root = writeManifest(dir, undefined, undefined);
    expect(getManagedRuntime(root, "current")).toMatchObject({ status: "missing" });
    expect(readPointer(root, "current")).toBeUndefined();
    writeFileSync(join(root, "current"), "  \n", "utf8");
    expect(getManagedRuntime(root, "current")).toMatchObject({ status: "invalid" });
    writeFileSync(join(root, "current"), "../../evil\n", "utf8");
    expect(getManagedRuntime(root, "current")).toMatchObject({ status: "invalid" });
    writeFileSync(join(root, "current"), "0.4.0-alpha.1\n", "utf8");
    expect(getManagedRuntime(root, "current")).toMatchObject({ status: "invalid" });
    createManaged(root, "0.4.0-alpha.1");
    expect(getManagedRuntime(root, "current")).toEqual({
      status: "valid",
      version: "0.4.0-alpha.1",
      bundlePath: managedBundlePath(root, "0.4.0-alpha.1"),
    });
    writeFileSync(join(root, "previous"), "0.3.0-rc.5\n", "utf8");
    expect(getManagedRuntime(root, "previous")).toMatchObject({ status: "invalid" });
    createManaged(root, "0.3.0-rc.5");
    expect(getManagedRuntime(root, "previous")).toEqual({
      status: "valid",
      version: "0.3.0-rc.5",
      bundlePath: managedBundlePath(root, "0.3.0-rc.5"),
    });
  });

  it("identifies the provider launcher by resolved path, never bare dsh or an override", () => {
    const dir = scratch();
    const launcher = makeLauncher(dir);
    const link = join(dir, "launcher-link.sh");
    symlinkSync(launcher, link);
    expect(
      isProviderLauncher({ command: launcher, args: [], env: {}, resolved: true }, launcher),
    ).toBe(true);
    expect(
      isProviderLauncher({ command: link, args: [], env: {}, resolved: true }, launcher),
    ).toBe(true);
    expect(
      isProviderLauncher({ command: "dsh", args: [], env: {}, resolved: true }, "dsh"),
    ).toBe(false);
    expect(
      isProviderLauncher({ command: launcher, args: [], env: {}, resolved: true }, "dsh"),
    ).toBe(false);
    expect(
      isProviderLauncher(
        { command: launcher, args: [], env: {}, resolved: true },
        join(dir, "other-launcher.sh"),
      ),
    ).toBe(false);
    expect(
      isProviderLauncher({ command: launcher, args: [], env: {}, resolved: false }, launcher),
    ).toBe(false);
  });

  it("rejects absolute, traversal and empty archive entry sets", () => {
    expect(() => validateArchiveEntries([])).toThrow(/empty/);
    expect(() => validateArchiveEntries(["DeepSeek Harness.app/Contents/Info.plist"])).not.toThrow();
    expect(() => validateArchiveEntries(["../evil"])).toThrow(/parent traversal/);
    expect(() => validateArchiveEntries(["DeepSeek Harness.app/../../evil"])).toThrow(/parent traversal/);
    expect(() => validateArchiveEntries(["/etc/passwd"])).toThrow(/absolute/);
    expect(() => validateArchiveEntries(["C:\\evil\\x"])).toThrow(/absolute/);
  });
});

describe("runtime manager preconditions and version selection", () => {
  it("fails unsupported platforms and overridden/unresolved launchers without writing", async () => {
    const linux = await setupFixture({ platform: "linux", arch: "x64" });
    let result = await performRuntimeUpdate({
      ...linux.deps,
      launch: linux.launch,
      signal: new AbortController().signal,
      report: (event) => linux.report.push(event),
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("macOS arm64/x64");
    expect(existsSync(linux.runtimeRoot)).toBe(false);
    expect(linux.fetchCalls).toHaveLength(0);

    const overridden = await setupFixture();
    result = await performRuntimeUpdate({
      ...overridden.deps,
      launch: { command: "/operator/override", args: [], env: {}, resolved: true },
      signal: new AbortController().signal,
      report: (event) => overridden.report.push(event),
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("launcher");
    expect(existsSync(overridden.runtimeRoot)).toBe(false);
    expect(overridden.fetchCalls).toHaveLength(0);

    const unresolved = await setupFixture({ resolved: false });
    result = await performRuntimeUpdate({
      ...unresolved.deps,
      launch: unresolved.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(existsSync(unresolved.runtimeRoot)).toBe(false);
  });

  it("fails an explicit DSH_APP_BUNDLE override without writing or fetching", async () => {
    const f = await setupFixture({ version: "0.5.0", activeVersion: "0.4.0-alpha.1" });
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: { ...f.launch, env: { DSH_APP_BUNDLE: "/tmp/Explicit.app" } },
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("DSH_APP_BUNDLE override");
    expect(existsSync(f.runtimeRoot)).toBe(false);
    expect(f.fetchCalls).toHaveLength(0);
  });

  it("fails malformed settings without writing or fetching", async () => {
    const f = await setupFixture({ settings: "{bad json" });
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("settings");
    expect(existsSync(f.runtimeRoot)).toBe(false);
    expect(f.fetchCalls).toHaveLength(0);
  });

  it("reports an update already in progress without touching staging or pointers", async () => {
    const f = await setupFixture({
      lock: true,
      managedVersions: ["0.4.0-alpha.1"],
      managedCurrent: "0.4.0-alpha.1",
      version: "0.5.0",
    });
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("already in progress");
    expect(readFileSync(join(f.runtimeRoot, "current"), "utf8").trim()).toBe("0.4.0-alpha.1");
    expect(readFileSync(join(f.runtimeRoot, ".update.lock"), "utf8")).toContain("other-process");
    expect(f.fetchCalls).toHaveLength(0);
  });

  it("refuses a downgrade with an already-current-or-newer success and changes nothing", async () => {
    const f = await setupFixture({
      version: "0.3.0-rc.5",
      managedVersions: ["0.4.0-alpha.1"],
      managedCurrent: "0.4.0-alpha.1",
    });
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: new AbortController().signal,
      report: (event) => f.report.push(event),
    });
    expect(result.status).toBe("succeeded");
    expect(result.status === "succeeded" ? (result.message ?? "") : "").toMatch(
      /already current or newer/,
    );
    expect(readFileSync(join(f.runtimeRoot, "current"), "utf8").trim()).toBe("0.4.0-alpha.1");
    expect(f.fetchCalls).toHaveLength(1);
    expect(f.report).toHaveLength(0);
    expect(existsSync(join(f.runtimeRoot, ".update.lock"))).toBe(false);
  });

  it("is idempotent without downloading when feed equals the active valid managed runtime", async () => {
    const f = await setupFixture({
      version: "0.4.0-alpha.1",
      managedVersions: ["0.4.0-alpha.1"],
      managedCurrent: "0.4.0-alpha.1",
      probeThrows: true,
    });
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("succeeded");
    expect(result.status === "succeeded" ? (result.message ?? "") : "").toContain("already current");
    expect(f.fetchCalls).toHaveLength(1);
    expect(readFileSync(join(f.runtimeRoot, "current"), "utf8").trim()).toBe("0.4.0-alpha.1");
  });

  it("adopts an equal Desktop version into the provider store", async () => {
    const f = await setupFixture({ version: "0.4.0-alpha.1", activeVersion: "0.4.0-alpha.1" });
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: new AbortController().signal,
      report: (event) => f.report.push(event),
    });
    expect(result.status).toBe("succeeded");
    expect(readFileSync(join(f.runtimeRoot, "current"), "utf8").trim()).toBe("0.4.0-alpha.1");
    expect(existsSync(managedBundlePath(f.runtimeRoot, "0.4.0-alpha.1"))).toBe(true);
    expect(getManagedRuntime(f.runtimeRoot, "current").status).toBe("valid");
    expect(f.report.some((event) => event.text.includes("Downloading DSH runtime"))).toBe(true);
  });

  it("uses the mac-x64 feed on a Darwin x64 host", async () => {
    const f = await setupFixture({ arch: "x64", version: "0.4.0-alpha.1", activeVersion: "0.3.0-rc.4" });
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("succeeded");
    expect(f.serverRequests[0]).toBe("/dsh-desk/feeds/mac-x64/develop-mac.yml");
  });

  it("fails feed HTTP errors and invalid feeds without downloading or writing pointers", async () => {
    const httpFail = await setupFixture({
      version: "0.4.0-alpha.1",
      activeVersion: "0.3.0-rc.4",
      feedStatus: 500,
    });
    let result = await performRuntimeUpdate({
      ...httpFail.deps,
      launch: httpFail.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("feed");
    expect(existsSync(join(httpFail.runtimeRoot, "current"))).toBe(false);
    expect(existsSync(join(httpFail.runtimeRoot, ".update.lock"))).toBe(false);

    const badFeed = await setupFixture({
      version: "0.4.0-alpha.1",
      activeVersion: "0.3.0-rc.4",
      feedBody: "version: not-semver\nfiles: []\n",
    });
    result = await performRuntimeUpdate({
      ...badFeed.deps,
      launch: badFeed.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("feed");
    expect(existsSync(join(badFeed.runtimeRoot, "current"))).toBe(false);

    const badUrl = await setupFixture({
      version: "0.4.0-alpha.1",
      activeVersion: "0.3.0-rc.4",
      artifactUrl: "https://evil.example/a.zip",
    });
    result = await performRuntimeUpdate({
      ...badUrl.deps,
      launch: badUrl.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("feed");
    expect(badUrl.fetchCalls).toHaveLength(1);
  });
});

describe("runtime manager download verification, extraction and activation", () => {
  it("downloads a newer version with progress, verifies sha512/size, validates and retains previous", async () => {
    const f = await setupFixture({
      version: "0.5.0",
      managedVersions: ["0.3.0", "0.4.0-alpha.1", "0.2.0"],
      managedCurrent: "0.4.0-alpha.1",
      managedPrevious: "0.3.0",
      hooks: undefined,
    });
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: new AbortController().signal,
      report: (event) => f.report.push(event),
    });
    expect(result.status).toBe("succeeded");
    expect(result.status === "succeeded" ? (result.message ?? "") : "").toContain(
      "Updated provider-owned DSH runtime to 0.5.0. Running sessions keep their current host; new host starts use 0.5.0.",
    );
    const texts = f.report.map((event) => event.text);
    expect(texts.some((text) => text.startsWith("Downloading DSH runtime 0.5.0"))).toBe(true);
    expect(texts.some((text) => text.includes("Downloading DSH runtime 0.5.0: 100%"))).toBe(true);
    expect(texts.some((text) => text.startsWith("Verifying DSH runtime 0.5.0"))).toBe(true);
    expect(texts.some((text) => text.startsWith("Extracting DSH runtime 0.5.0"))).toBe(true);
    expect(texts.some((text) => text.startsWith("Validating DSH runtime 0.5.0"))).toBe(true);
    expect(texts.some((text) => text.startsWith("Activating DSH runtime 0.5.0"))).toBe(true);
    expect(readPointer(f.runtimeRoot, "current")).toBe("0.5.0");
    expect(readPointer(f.runtimeRoot, "previous")).toBe("0.4.0-alpha.1");
    // current + previous retained; the older 0.3.0/0.2.0 directories pruned.
    expect(existsSync(managedBundlePath(f.runtimeRoot, "0.5.0"))).toBe(true);
    expect(existsSync(managedBundlePath(f.runtimeRoot, "0.4.0-alpha.1"))).toBe(true);
    expect(existsSync(managedBundlePath(f.runtimeRoot, "0.3.0"))).toBe(false);
    expect(existsSync(managedBundlePath(f.runtimeRoot, "0.2.0"))).toBe(false);
    const leftovers = readdirSync(f.runtimeRoot).filter((name) => name.startsWith(".staging-"));
    expect(leftovers).toEqual([]);
    expect(existsSync(join(f.runtimeRoot, ".update.lock"))).toBe(false);
    expect(getManagedRuntime(f.runtimeRoot, "current")).toMatchObject({
      status: "valid",
      version: "0.5.0",
    });
  });

  it("fails size mismatch, checksum mismatch and non-2xx without changing the pointer or leaving staging", async () => {
    const cases: Array<{ label: string; options: FixtureOptions; match: RegExp }> = [
      {
        label: "size too large",
        options: { version: "0.5.0", sizeOverride: 3 },
        match: /size/,
      },
      {
        label: "size too small",
        options: { version: "0.5.0", sizeOverride: 9999 },
        match: /size/,
      },
      {
        label: "checksum mismatch",
        options: { version: "0.5.0", sha512Override: sha512Base64(Buffer.from("other")) },
        match: /sha512/,
      },
      {
        label: "non-2xx",
        options: { version: "0.5.0", artifactStatus: 500 },
        match: /HTTP 500/,
      },
    ];
    for (const entry of cases) {
      const f = await setupFixture({
        ...entry.options,
        managedVersions: ["0.4.0-alpha.1"],
        managedCurrent: "0.4.0-alpha.1",
      });
      const result = await performRuntimeUpdate({
        ...f.deps,
        launch: f.launch,
        signal: new AbortController().signal,
      });
      expect(result.status, entry.label).toBe("failed");
      expect(result.status === "failed" ? result.message : "", entry.label).toMatch(entry.match);
      expect(readPointer(f.runtimeRoot, "current"), entry.label).toBe("0.4.0-alpha.1");
      expect(readdirSync(f.runtimeRoot).filter((name) => name.startsWith(".staging-")), entry.label).toEqual([]);
      expect(existsSync(join(f.runtimeRoot, ".update.lock")), entry.label).toBe(false);
    }
  });

  it("rejects archive path traversal, version mismatch and invalid bundles without activation", async () => {
    const traverse = await setupFixture({
      version: "0.5.0",
      managedVersions: ["0.4.0-alpha.1"],
      managedCurrent: "0.4.0-alpha.1",
    });
    traverse.deps.listArchiveEntries = async () => ["../evil", "DeepSeek Harness.app/Contents/Info.plist"];
    let result = await performRuntimeUpdate({
      ...traverse.deps,
      launch: traverse.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toMatch(/traversal|unsafe/);
    expect(readPointer(traverse.runtimeRoot, "current")).toBe("0.4.0-alpha.1");

    const mismatch = await setupFixture({
      version: "0.5.0",
      managedVersions: ["0.4.0-alpha.1"],
      managedCurrent: "0.4.0-alpha.1",
      readBundleVersion: "9.9.9",
    });
    result = await performRuntimeUpdate({
      ...mismatch.deps,
      launch: mismatch.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("does not match feed version");
    expect(readPointer(mismatch.runtimeRoot, "current")).toBe("0.4.0-alpha.1");
    expect(readdirSync(mismatch.runtimeRoot).filter((name) => name.startsWith(".staging-"))).toEqual([]);

    const missingBundle = await setupFixture({
      version: "0.5.0",
      managedVersions: ["0.4.0-alpha.1"],
      managedCurrent: "0.4.0-alpha.1",
      extractBundle: false,
    });
    result = await performRuntimeUpdate({
      ...missingBundle.deps,
      launch: missingBundle.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("DeepSeek Harness.app");
    expect(readPointer(missingBundle.runtimeRoot, "current")).toBe("0.4.0-alpha.1");
  });

  it("fails an existing invalid target version directory without touching the active pointer", async () => {
    const f = await setupFixture({
      version: "0.5.0",
      managedVersions: ["0.4.0-alpha.1"],
      managedCurrent: "0.4.0-alpha.1",
    });
    mkdirSync(join(f.runtimeRoot, "0.5.0"), { recursive: true });
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("exists and is invalid");
    expect(readPointer(f.runtimeRoot, "current")).toBe("0.4.0-alpha.1");
  });

  it("handles redirects only to the official host and fails network errors cleanly", async () => {
    const allowed = await setupFixture({
      version: "0.5.0",
      activeVersion: "0.4.0-alpha.1",
      artifactUrl: "https://download.deepseek.com/dsh-desk/bin/redirect.zip",
      redirectLocation:
        "https://download.deepseek.com/dsh-desk/bin/mac-arm64/develop/test-0.5.0.zip",
    });
    // The feed URL points at redirect.zip; serve it as the redirecting route.
    const resultAllowed = await performRuntimeUpdate({
      ...allowed.deps,
      launch: allowed.launch,
      signal: new AbortController().signal,
    });
    expect(resultAllowed.status).toBe("succeeded");

    const disallowed = await setupFixture({
      version: "0.5.0",
      activeVersion: "0.4.0-alpha.1",
      artifactUrl: "https://download.deepseek.com/dsh-desk/bin/redirect.zip",
      redirectLocation: "https://evil.example/x.zip",
    });
    const resultDisallowed = await performRuntimeUpdate({
      ...disallowed.deps,
      launch: disallowed.launch,
      signal: new AbortController().signal,
    });
    expect(resultDisallowed.status).toBe("failed");
    expect(resultDisallowed.status === "failed" ? resultDisallowed.message : "").toContain(
      "disallowed redirect",
    );
    expect(readPointer(disallowed.runtimeRoot, "current")).toBeUndefined();

    const network = await setupFixture({ version: "0.5.0", activeVersion: "0.4.0-alpha.1" });
    network.deps.fetchImpl = (async (url: string) => {
      if (url.includes("/feeds/")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: null,
          text: async () =>
            feedYaml({
              version: "0.5.0",
              url: "https://download.deepseek.com/dsh-desk/bin/x.zip",
              size: 10,
              sha512: sha512Base64(Buffer.from("0123456789")),
            }),
        } as unknown as Response;
      }
      throw new Error("connect ECONNREFUSED");
    }) as unknown as FetchLike;
    const resultNetwork = await performRuntimeUpdate({
      ...network.deps,
      launch: network.launch,
      signal: new AbortController().signal,
    });
    expect(resultNetwork.status).toBe("failed");
    expect(resultNetwork.status === "failed" ? resultNetwork.message : "").toContain("ECONNREFUSED");
    expect(readPointer(network.runtimeRoot, "current")).toBeUndefined();
    expect(readdirSync(network.runtimeRoot).filter((name) => name.startsWith(".staging-"))).toEqual([]);
  });

  it("aborts a slow download, cleans staging and leaves the active runtime unchanged", async () => {
    const f = await setupFixture({
      version: "0.5.0",
      activeVersion: "0.4.0-alpha.1",
      artifactUrl: "https://download.deepseek.com/dsh-desk/bin/slow.zip",
      sizeOverride: 100_000,
    });
    const controller = new AbortController();
    const update = performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 60);
    const result = await update;
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("abort");
    expect(existsSync(join(f.runtimeRoot, "current"))).toBe(false);
    expect(readdirSync(f.runtimeRoot).filter((name) => name.startsWith(".staging-"))).toEqual([]);
    expect(existsSync(join(f.runtimeRoot, ".update.lock"))).toBe(false);
  });

  it("writes previous before current: a failure after previous leaves the active pointer unchanged", async () => {
    let hookRan = false;
    const f = await setupFixture({
      version: "0.5.0",
      managedVersions: ["0.4.0-alpha.1"],
      managedCurrent: "0.4.0-alpha.1",
      managedPrevious: "0.3.0",
      hooks: {
        beforeActivateCurrent: () => {
          hookRan = true;
          throw new Error("simulated crash before current swap");
        },
      },
    });
    // Keep the previous bundle valid so it could be pointed at; the hook runs
    // after the previous pointer is rewritten and before current is touched.
    createManaged(f.runtimeRoot, "0.3.0");
    const result = await performRuntimeUpdate({
      ...f.deps,
      launch: f.launch,
      signal: new AbortController().signal,
    });
    expect(hookRan).toBe(true);
    expect(result.status).toBe("failed");
    expect(result.status === "failed" ? result.message : "").toContain("simulated crash");
    expect(readPointer(f.runtimeRoot, "current")).toBe("0.4.0-alpha.1");
    expect(getManagedRuntime(f.runtimeRoot, "current")).toMatchObject({ status: "valid", version: "0.4.0-alpha.1" });
    expect(existsSync(join(f.runtimeRoot, ".update.lock"))).toBe(false);
    expect(readdirSync(f.runtimeRoot).filter((name) => name.startsWith(".staging-"))).toEqual([]);
  });

  it("rolls back by swapping validated current and previous pointers", async () => {
    const f = await setupFixture({
      managedVersions: ["0.4.0-alpha.1", "0.5.0"],
      managedCurrent: "0.5.0",
      managedPrevious: "0.4.0-alpha.1",
    });
    const swapped = await rollbackManagedRuntime(f.paseoHome);
    expect(swapped).toEqual({ current: "0.4.0-alpha.1", previous: "0.5.0" });
    expect(readPointer(f.runtimeRoot, "current")).toBe("0.4.0-alpha.1");
    expect(readPointer(f.runtimeRoot, "previous")).toBe("0.5.0");
    expect(getManagedRuntime(f.runtimeRoot, "current")).toMatchObject({
      status: "valid",
      version: "0.4.0-alpha.1",
    });
    // Both managed directories remain after rollback.
    expect(existsSync(managedBundlePath(f.runtimeRoot, "0.4.0-alpha.1"))).toBe(true);
    expect(existsSync(managedBundlePath(f.runtimeRoot, "0.5.0"))).toBe(true);
  });

  it("refuses rollback when either pointer is missing or its bundle is invalid", async () => {
    const dir = scratch();
    const paseoHome = join(dir, ".paseo");
    const root = runtimeRootFor(paseoHome);
    mkdirSync(root, { recursive: true });
    await expect(rollbackManagedRuntime(paseoHome)).rejects.toThrow(/current/);
    createManaged(root, "0.4.0-alpha.1");
    writeFileSync(join(root, "current"), "0.4.0-alpha.1\n", "utf8");
    await expect(rollbackManagedRuntime(paseoHome)).rejects.toThrow(/previous/);
    writeFileSync(join(root, "previous"), "0.5.0\n", "utf8");
    await expect(rollbackManagedRuntime(paseoHome)).rejects.toThrow(/previous/);
    expect(readPointer(root, "current")).toBe("0.4.0-alpha.1");
  });
});
