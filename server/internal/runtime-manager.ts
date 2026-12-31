import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderInstallationLaunch,
  ProviderUpdateReport,
  ProviderUpdateResult,
} from "@getpaseo/plugin/server/provider";
import {
  compareSemVer,
  feedUrlFor,
  isAllowedArtifactUrl,
  isSafeVersion,
  normalizeSha512,
  parseFeedYaml,
  readDesktopChannel,
  withTimeout,
  type ExecFileLike,
  type FetchLike,
} from "./dsh-feed.js";
import { launcherCommand } from "./launcher.js";

export const DEFAULT_APP_BUNDLE = "/Applications/DeepSeek Harness.app";
const PLUGIN_ID = "dsh-web-provider";
const APP_NAME = "DeepSeek Harness.app";

/** `<PASEO_HOME>/plugin-data/dsh-web-provider/runtimes/` */
export function runtimeRootFor(paseoHome: string): string {
  return runtimeRootForDataDir(join(paseoHome, "plugin-data", PLUGIN_ID));
}

/** Paseo's explicit plugin data directory, already resolved for this plugin. */
export function runtimeRootForDataDir(dataDir: string): string {
  return join(dataDir, "runtimes");
}

export function managedBundlePath(root: string, version: string): string {
  return join(root, version, APP_NAME);
}

export function readPointer(root: string, name: "current" | "previous"): string | undefined {
  try {
    const raw = readFileSync(join(root, name), "utf8").trim();
    return raw === "" ? undefined : raw;
  } catch {
    return undefined;
  }
}

export type ManagedRuntime =
  | { status: "valid"; version: string; bundlePath: string }
  | { status: "missing"; reason: string }
  | { status: "invalid"; reason: string; raw?: string };

/** True when the bundle carries the two files the launcher requires. */
export function isValidAppBundle(bundlePath: string): boolean {
  try {
    if (!statSync(join(bundlePath, "Contents", "Info.plist")).isFile()) return false;
    return statSync(join(bundlePath, "Contents", "Resources", "app.asar")).isFile();
  } catch {
    return false;
  }
}

export function bundleHasAsar(bundlePath: string): boolean {
  try {
    return statSync(join(bundlePath, "Contents", "Resources", "app.asar")).isFile();
  } catch {
    return false;
  }
}

/** Validate the pointer named `pointer` (default `current`) against the store. */
export function getManagedRuntime(
  root: string,
  pointer: "current" | "previous" = "current",
): ManagedRuntime {
  let raw: string;
  try {
    raw = readFileSync(join(root, pointer), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing", reason: `${pointer} pointer is absent` };
    }
    return { status: "missing", reason: `${pointer} pointer is unreadable` };
  }
  const version = raw.trim();
  if (version === "") return { status: "invalid", reason: `${pointer} pointer is empty`, raw: version };
  if (!isSafeVersion(version)) {
    return { status: "invalid", reason: `${pointer} pointer names an unsafe version`, raw: version };
  }
  const bundlePath = managedBundlePath(root, version);
  if (!isValidAppBundle(bundlePath)) {
    return {
      status: "invalid",
      reason: `managed bundle for ${version} is missing Contents/Info.plist or Contents/Resources/app.asar`,
      raw: version,
    };
  }
  return { status: "valid", version, bundlePath };
}

function resolvedPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The launcher identity gate: the configured launch must resolve to the
 * provider's own launcher, never the bare `dsh` PATH fallback or an operator
 * override.
 */
export function isProviderLauncher(
  launch: ProviderInstallationLaunch | undefined,
  expectedLauncher: string,
): boolean {
  if (launch === undefined || launch.resolved !== true) return false;
  if (expectedLauncher === "" || expectedLauncher === "dsh") return false;
  if (launch.command === "dsh") return false;
  return resolvedPath(launch.command) === resolvedPath(expectedLauncher);
}

export interface ActiveBundle {
  kind: "explicit" | "managed" | "desktop";
  bundlePath: string;
  /** Set for a valid managed runtime. */
  version?: string;
}

/**
 * The bundle the tracked launcher selects, in the same precedence:
 * explicit DSH_APP_BUNDLE, valid managed `current` pointer, Desktop app.
 */
export function resolveActiveBundle(
  launch: { env?: Record<string, string> } | undefined,
  paseoHome: string,
  appBundlePath: string = DEFAULT_APP_BUNDLE,
  dataDir?: string,
): ActiveBundle {
  const explicit = launch?.env?.DSH_APP_BUNDLE;
  if (typeof explicit === "string" && explicit !== "") {
    return { kind: "explicit", bundlePath: explicit };
  }
  const managed = getManagedRuntime(
    dataDir === undefined ? runtimeRootFor(paseoHome) : runtimeRootForDataDir(dataDir),
    "current",
  );
  if (managed.status === "valid") {
    return { kind: "managed", bundlePath: managed.bundlePath, version: managed.version };
  }
  return { kind: "desktop", bundlePath: appBundlePath };
}

export interface RuntimeHooks {
  /** Test seam: runs after `previous` is written and before `current` swaps. */
  beforeActivateCurrent?: () => void | Promise<void>;
}

export interface RuntimeDependencies {
  platform?: NodeJS.Platform;
  arch?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  paseoHome?: string;
  /** Paseo's explicit plugin data directory; the source of truth when set. */
  dataDir?: string;
  settingsPath?: string;
  appBundlePath?: string;
  launcherPath?: string;
  fetchImpl?: FetchLike;
  exec?: ExecFileLike;
  probeActiveVersion?: (
    launch: ProviderInstallationLaunch,
    signal?: AbortSignal,
  ) => Promise<string>;
  listArchiveEntries?: (archivePath: string, signal?: AbortSignal) => Promise<string[]>;
  extractArchive?: (
    archivePath: string,
    destination: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  readBundleVersion?: (bundlePath: string, signal?: AbortSignal) => Promise<string>;
  feedTimeoutMs?: number;
  downloadTimeoutMs?: number;
  hooks?: RuntimeHooks;
}

export interface RuntimeUpdateRequest extends RuntimeDependencies {
  launch?: ProviderInstallationLaunch;
  signal?: AbortSignal;
  report?: (event: ProviderUpdateReport) => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message !== "" && !error.message.includes(cause.message)) {
      return `${error.message}: ${cause.message}`;
    }
    return error.message;
  }
  return String(error);
}

function failed(message: string): ProviderUpdateResult {
  return { status: "failed", message };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const reason = signal.reason;
    throw reason instanceof Error ? reason : new Error("update aborted");
  }
}

const defaultExecFile: ExecFileLike = (command, args, options) =>
  new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        env: options?.env,
        timeout: options?.timeout,
        signal: options?.signal,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail =
            typeof stderr === "string" && stderr.trim() !== ""
              ? `${error.message} (${stderr.trim()})`
              : error.message;
          rejectPromise(new Error(detail));
          return;
        }
        resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

async function defaultProbeActiveVersion(
  launch: ProviderInstallationLaunch,
  signal?: AbortSignal,
): Promise<string> {
  const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], {
    env: launch.env,
    signal,
    timeout: 10_000,
  });
  const line = stdout
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value !== "");
  if (line === undefined) throw new Error("--version printed no version");
  return line;
}

async function defaultListArchiveEntries(
  exec: ExecFileLike,
  archivePath: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const { stdout } = await exec("/usr/bin/unzip", ["-Z1", archivePath], { signal });
  return stdout
    .split(/\r?\n/)
    .filter((line) => line !== "");
}

async function defaultExtractArchive(
  exec: ExecFileLike,
  archivePath: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  await exec("/usr/bin/ditto", ["-x", "-k", archivePath, destination], { signal });
}

async function defaultReadBundleVersion(
  exec: ExecFileLike,
  bundlePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const plist = join(bundlePath, "Contents", "Info.plist");
  const { stdout } = await exec(
    "/usr/bin/plutil",
    ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist],
    { signal },
  );
  return stdout.trim();
}

/**
 * Reject archive entries that are absolute, drive-qualified, contain parent
 * traversal segments, or make up an empty archive.
 */
export function validateArchiveEntries(entries: readonly string[]): void {
  if (entries.length === 0) throw new Error("archive is empty");
  for (const entry of entries) {
    if (entry === "" || entry.includes("\0")) {
      throw new Error("archive contains an invalid empty entry");
    }
    if (
      entry.startsWith("/") ||
      entry.startsWith("\\") ||
      /^[A-Za-z]:[\\/]/.test(entry) ||
      /^[A-Za-z]:$/.test(entry)
    ) {
      throw new Error(`unsafe archive path (absolute): ${entry}`);
    }
    if (entry.split(/[\\/]/).includes("..")) {
      throw new Error(`unsafe archive path (parent traversal): ${entry}`);
    }
  }
}

async function requireRegularFile(path: string, label: string): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (info === undefined || !info.isFile()) throw new Error(`missing ${label}`);
}

async function validateExtractedBundle(
  bundlePath: string,
  feedVersion: string,
  deps: RuntimeUpdateRequest,
  signal: AbortSignal | undefined,
): Promise<void> {
  const info = await stat(bundlePath).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) {
    throw new Error(`missing ${APP_NAME} directory`);
  }
  await requireRegularFile(join(bundlePath, "Contents", "Info.plist"), "Contents/Info.plist");
  await requireRegularFile(
    join(bundlePath, "Contents", "Resources", "app.asar"),
    "Contents/Resources/app.asar",
  );
  const runtimeInfo = await stat(join(bundlePath, "Contents", "Resources", "runtime")).catch(
    () => undefined,
  );
  if (runtimeInfo === undefined) throw new Error("missing Contents/Resources/runtime");
  const reader =
    deps.readBundleVersion ??
    ((bundle: string, readSignal?: AbortSignal) =>
      defaultReadBundleVersion(deps.exec ?? defaultExecFile, bundle, readSignal));
  const version = (await reader(bundlePath, signal)).trim();
  if (version !== feedVersion) {
    throw new Error(
      `bundle version ${JSON.stringify(version)} does not match feed version ${feedVersion}`,
    );
  }
}

async function downloadArtifact(options: {
  url: string;
  destination: string;
  expectedSize: number;
  signal: AbortSignal | undefined;
  fetchImpl: FetchLike;
  report: (text: string) => void;
  version: string;
  timeoutMs: number;
}): Promise<{ bytes: number; sha512Hex: string }> {
  const { url, destination, expectedSize, signal, fetchImpl, report, version, timeoutMs } = options;
  const timeout = withTimeout(signal, timeoutMs, "artifact download timed out");
  const fetchSignal = timeout.signal;
  try {
    let currentUrl = url;
    let response: Response | undefined;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      if (!isAllowedArtifactUrl(currentUrl)) {
        throw new Error(`disallowed artifact URL: ${currentUrl}`);
      }
      throwIfAborted(fetchSignal);
      const candidate = await fetchImpl(currentUrl, {
        signal: fetchSignal,
        redirect: "manual",
      });
      if (
        candidate.status === 301 ||
        candidate.status === 302 ||
        candidate.status === 303 ||
        candidate.status === 307 ||
        candidate.status === 308
      ) {
        const location = candidate.headers.get("location");
        if (location === null || location === "") {
          throw new Error(`HTTP ${String(candidate.status)} redirect had no Location`);
        }
        const next = new URL(location, currentUrl).href;
        if (!isAllowedArtifactUrl(next)) {
          throw new Error(`disallowed redirect target: ${next}`);
        }
        currentUrl = next;
        continue;
      }
      response = candidate;
      break;
    }
    if (response === undefined) throw new Error("artifact request exceeded the redirect limit");
    if (!response.ok) {
      throw new Error(`artifact request failed with HTTP ${String(response.status)}`);
    }
    // Redirects are handled manually above, so the only URL fetched here is
    // one already validated against the official HTTPS host allowlist.
    if (response.body === null) throw new Error("artifact response has no body");
    const hash = createHash("sha512");
    let bytes = 0;
    let nextThreshold = 25;
    const out = createWriteStream(destination, { mode: 0o600 });
    const iterator = (response.body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    try {
      for (;;) {
        throwIfAborted(fetchSignal);
        const next = await iterator.next();
        if (next.done === true) break;
        const chunk = Buffer.from(next.value);
        bytes += chunk.length;
        if (bytes > expectedSize) {
          throw new Error(`downloaded size exceeds feed size ${String(expectedSize)}`);
        }
        hash.update(chunk);
        if (!out.write(chunk)) await once(out, "drain");
        const percent = Math.min(100, Math.floor((bytes / expectedSize) * 100));
        while (percent >= nextThreshold && nextThreshold <= 100) {
          report(`Downloading DSH runtime ${version}: ${String(nextThreshold)}%`);
          nextThreshold += 25;
        }
      }
      await new Promise<void>((resolvePromise, rejectPromise) => {
        out.once("error", rejectPromise);
        out.end(() => resolvePromise());
      });
    } catch (error) {
      out.destroy();
      try {
        await iterator.return?.();
      } catch {
        // The body is already failing; the original error is the one to report.
      }
      throw error;
    }
    return { bytes, sha512Hex: hash.digest("hex") };
  } finally {
    timeout.cleanup();
  }
}

async function writePointerAtomic(
  root: string,
  name: "current" | "previous",
  value: string,
): Promise<void> {
  const temp = join(root, `.${name}.tmp-${randomUUID()}`);
  await writeFile(temp, `${value}\n`, { mode: 0o600 });
  try {
    await rename(temp, join(root, name));
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function pruneRuntimes(root: string): Promise<void> {
  const keep = new Set<string>();
  const current = readPointer(root, "current");
  const previous = readPointer(root, "previous");
  if (current !== undefined && isSafeVersion(current)) keep.add(current);
  if (previous !== undefined && isSafeVersion(previous)) keep.add(previous);
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".staging-")) {
      await rm(join(root, entry.name), { recursive: true, force: true });
      continue;
    }
    if (isSafeVersion(entry.name) && !keep.has(entry.name)) {
      await rm(join(root, entry.name), { recursive: true, force: true });
    }
  }
}

/**
 * Install/adopt/activate a provider-owned DSH runtime from the official feed.
 * Never stops or restarts a running DSH host and never writes outside the
 * provider's runtime store.
 */
export async function performRuntimeUpdate(
  request: RuntimeUpdateRequest,
): Promise<ProviderUpdateResult> {
  const platform = request.platform ?? process.platform;
  const arch = request.arch ?? process.arch;
  const home = request.home ?? homedir();
  const env = request.env ?? process.env;
  const paseoHome = request.paseoHome ?? env.PASEO_HOME ?? join(home, ".paseo");
  // An explicit plugin data directory selects the stable stub the provider
  // registered; resolving without it would compare against the old
  // PASEO_HOME-convention stub (or `dsh`) and refuse every update.
  const launcherPath = request.launcherPath ?? launcherCommand(request.dataDir);
  const signal = request.signal;
  const report = (text: string): void => {
    try {
      request.report?.({ type: "message", text });
    } catch {
      // Reporting is best effort; it must never abort an update.
    }
  };

  if (platform !== "darwin" || (arch !== "arm64" && arch !== "x64")) {
    return failed(
      `platform: provider-owned runtime updates support macOS arm64/x64 only (host is ${platform}/${arch})`,
    );
  }
  if (!isProviderLauncher(request.launch, launcherPath)) {
    return failed(
      "launcher: provider-owned updates require the provider's own launcher; the configured launch is overridden or unresolved",
    );
  }
  const launch = request.launch as ProviderInstallationLaunch;
  const explicitOverride = launch.env?.DSH_APP_BUNDLE;
  if (typeof explicitOverride === "string" && explicitOverride !== "") {
    return failed(
      "launcher: an explicit DSH_APP_BUNDLE override bypasses the provider-managed runtime pointer; remove the override to use provider-owned updates",
    );
  }
  const channelRead = readDesktopChannel({
    platform,
    env,
    home,
    ...(request.settingsPath === undefined ? {} : { settingsPath: request.settingsPath }),
  });
  if (channelRead.status !== "ok") {
    return failed(`settings: ${channelRead.message}`);
  }
  const feedUrl = feedUrlFor(platform, arch, channelRead.channel);
  if (feedUrl === undefined) {
    return failed(`platform: no DSH release feed for ${platform}/${arch}`);
  }

  const dataDir = request.dataDir ?? join(paseoHome, "plugin-data", PLUGIN_ID);
  const root = runtimeRootForDataDir(dataDir);
  let lockAcquired = false;
  let stagingDir: string | undefined;
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const lockPath = join(root, ".update.lock");
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${String(process.pid)} ${new Date().toISOString()}\n`);
      await handle.close();
      lockAcquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return failed("lock: An update is already in progress");
      }
      throw error;
    }
    throwIfAborted(signal);

    const fetchImpl: FetchLike = request.fetchImpl ?? ((url, init) => fetch(url, init));
    const feedTimeout = withTimeout(signal, request.feedTimeoutMs ?? 10_000, "feed request timed out");
    let feedText: string;
    try {
      const response = await fetchImpl(feedUrl, { signal: feedTimeout.signal });
      if (!response.ok) {
        return failed(
          `feed: request to ${feedUrl} returned HTTP ${String(response.status)}`,
        );
      }
      feedText = await response.text();
    } catch (error) {
      if (signal?.aborted) return failed(`aborted: ${errorMessage(error)}`);
      return failed(`feed: ${errorMessage(error)}`);
    } finally {
      feedTimeout.cleanup();
    }
    const feed = parseFeedYaml(feedText);
    if (feed.version === null || !isSafeVersion(feed.version)) {
      return failed("feed: missing or invalid version");
    }
    const feedVersion = feed.version;
    if (feed.url === null || !isAllowedArtifactUrl(feed.url)) {
      return failed(
        "feed: artifact URL is not an allowed https://download.deepseek.com/ URL",
      );
    }
    const expectedSha512 = feed.sha512 === null ? undefined : normalizeSha512(feed.sha512);
    if (expectedSha512 === undefined) return failed("feed: missing or invalid sha512");
    if (feed.size === null || !Number.isSafeInteger(feed.size) || feed.size <= 0) {
      return failed("feed: missing or invalid size");
    }
    const expectedSize = feed.size;

    let activeVersion: string;
    let activeManaged = false;
    const managed = getManagedRuntime(root, "current");
    if (managed.status === "valid") {
      activeVersion = managed.version;
      activeManaged = true;
    } else {
      try {
        activeVersion = await (request.probeActiveVersion ?? defaultProbeActiveVersion)(
          launch,
          signal,
        );
      } catch (error) {
        return failed(`active: could not determine the active DSH runtime version: ${errorMessage(error)}`);
      }
    }
    if (!isSafeVersion(activeVersion)) {
      return failed(
        `active: could not determine the active DSH runtime version (${JSON.stringify(activeVersion)})`,
      );
    }
    const order = compareSemVer(feedVersion, activeVersion);
    if (order === undefined) {
      return failed(`version: could not compare ${feedVersion} with ${activeVersion}`);
    }
    if (order < 0) {
      return {
        status: "succeeded",
        message: `DSH runtime ${activeVersion} is already current or newer than feed ${feedVersion}; nothing changed.`,
      };
    }
    if (order === 0 && activeManaged) {
      return {
        status: "succeeded",
        message: `Provider-owned DSH runtime ${feedVersion} is already current. Running sessions keep their current host; new host starts use ${feedVersion}.`,
      };
    }

    stagingDir = join(root, `.staging-${feedVersion}-${randomUUID()}`);
    await mkdir(stagingDir, { recursive: false, mode: 0o700 });
    const archivePath = join(stagingDir, "archive.zip");
    report(`Downloading DSH runtime ${feedVersion}...`);
    const download = await downloadArtifact({
      url: feed.url,
      destination: archivePath,
      expectedSize,
      signal,
      fetchImpl,
      report,
      version: feedVersion,
      timeoutMs: request.downloadTimeoutMs ?? 10 * 60_000,
    });
    report(`Verifying DSH runtime ${feedVersion} (size and sha512)...`);
    if (download.bytes !== expectedSize) {
      return failed(
        `verify: size mismatch (expected ${String(expectedSize)}, got ${String(download.bytes)})`,
      );
    }
    if (download.sha512Hex !== expectedSha512) {
      return failed("verify: sha512 mismatch");
    }
    throwIfAborted(signal);
    report(`Extracting DSH runtime ${feedVersion}...`);
    const exec = request.exec ?? defaultExecFile;
    const entries = await (
      request.listArchiveEntries ??
      ((archive: string, readSignal?: AbortSignal) =>
        defaultListArchiveEntries(exec, archive, readSignal))
    )(archivePath, signal);
    validateArchiveEntries(entries);
    await (
      request.extractArchive ??
      ((archive: string, destination: string, extractSignal?: AbortSignal) =>
        defaultExtractArchive(exec, archive, destination, extractSignal))
    )(archivePath, stagingDir, signal);
    throwIfAborted(signal);

    report(`Validating DSH runtime ${feedVersion} bundle...`);
    const stagedBundle = join(stagingDir, APP_NAME);
    await validateExtractedBundle(stagedBundle, feedVersion, request, signal);

    report(`Activating DSH runtime ${feedVersion}...`);
    const targetDir = join(root, feedVersion);
    const targetBundle = managedBundlePath(root, feedVersion);
    if (existsSync(targetDir)) {
      try {
        await validateExtractedBundle(targetBundle, feedVersion, request, signal);
      } catch (error) {
        return failed(
          `activate: target version directory exists and is invalid: ${errorMessage(error)}`,
        );
      }
    } else {
      await mkdir(targetDir, { recursive: false, mode: 0o700 });
      try {
        await rename(stagedBundle, targetBundle);
      } catch (error) {
        await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }

    const oldCurrent = readPointer(root, "current");
    const oldCurrentValid =
      oldCurrent !== undefined && isSafeVersion(oldCurrent) ? oldCurrent : undefined;
    if (oldCurrentValid !== undefined && oldCurrentValid !== feedVersion) {
      await writePointerAtomic(root, "previous", oldCurrentValid);
    }
    await request.hooks?.beforeActivateCurrent?.();
    await writePointerAtomic(root, "current", feedVersion);
    try {
      await pruneRuntimes(root);
    } catch (error) {
      console.log(`[dsh-web] runtime prune skipped: ${errorMessage(error)}`);
    }
    return {
      status: "succeeded",
      message: `Updated provider-owned DSH runtime to ${feedVersion}. Running sessions keep their current host; new host starts use ${feedVersion}.`,
    };
  } catch (error) {
    if (signal?.aborted) {
      return failed(`aborted: ${errorMessage(error)}`);
    }
    return failed(`update: ${errorMessage(error)}`);
  } finally {
    if (stagingDir !== undefined) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (lockAcquired) {
      await rm(join(root, ".update.lock"), { force: true }).catch(() => undefined);
    }
  }
}

/** Swap the validated `current` and `previous` pointers for rollback. */
export async function rollbackManagedRuntime(
  paseoHome: string,
  dataDir?: string,
): Promise<{ current: string; previous: string }> {
  const root =
    dataDir === undefined ? runtimeRootFor(paseoHome) : runtimeRootForDataDir(dataDir);
  const current = getManagedRuntime(root, "current");
  if (current.status !== "valid") {
    throw new Error(`current managed runtime is not valid: ${current.reason}`);
  }
  const previous = getManagedRuntime(root, "previous");
  if (previous.status !== "valid") {
    throw new Error(`previous managed runtime is not valid: ${previous.reason}`);
  }
  if (previous.version !== current.version) {
    // Write previous first, current last: a crash before the current swap
    // leaves the previously-active runtime current.
    await writePointerAtomic(root, "previous", current.version);
    await writePointerAtomic(root, "current", previous.version);
  }
  return { current: previous.version, previous: current.version };
}
