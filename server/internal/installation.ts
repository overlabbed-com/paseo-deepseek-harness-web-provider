import { homedir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderInstallationContext,
  ProviderInspection,
  ProviderUpdateCheck,
  ProviderUpdateCheckContext,
  ProviderUpdateContext,
  ProviderUpdateResult,
} from "@getpaseo/plugin/server/provider";
import {
  compareSemVer,
  feedUrlFor,
  isValidSemVer,
  parseFeedYaml,
  readDesktopChannel,
  withTimeout,
  type ExecFileLike,
  type FetchLike,
} from "./dsh-feed.js";
import { launcherCommand } from "./launcher.js";
import { withPluginDataDir } from "./version.js";
import {
  DEFAULT_APP_BUNDLE,
  bundleHasAsar,
  isProviderLauncher,
  performRuntimeUpdate,
  resolveActiveBundle,
  type RuntimeDependencies,
  type RuntimeUpdateRequest,
} from "./runtime-manager.js";

/** Official DeepSeek Harness download/documentation page. */
export const DSH_INSTALL_URL = "https://deepseek.com/harness";
export const DSH_UPDATE_URL = "https://deepseek.com/harness";

const INSPECT_TIMEOUT_MS = 10_000;
const FEED_TIMEOUT_MS = 10_000;

export interface InstallationOverrides extends RuntimeDependencies {
  inspectTimeoutMs?: number;
  /** Test seam: replaces the runtime manager wiring behind installation.update. */
  updateImpl?: (request: RuntimeUpdateRequest) => Promise<ProviderUpdateResult>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runtimeDependencies(overrides: InstallationOverrides | undefined): RuntimeDependencies {
  if (overrides === undefined) return {};
  const deps: RuntimeDependencies = {};
  if (overrides.platform !== undefined) deps.platform = overrides.platform;
  if (overrides.arch !== undefined) deps.arch = overrides.arch;
  if (overrides.home !== undefined) deps.home = overrides.home;
  if (overrides.env !== undefined) deps.env = overrides.env;
  if (overrides.paseoHome !== undefined) deps.paseoHome = overrides.paseoHome;
  if (overrides.dataDir !== undefined) deps.dataDir = overrides.dataDir;
  if (overrides.settingsPath !== undefined) deps.settingsPath = overrides.settingsPath;
  if (overrides.appBundlePath !== undefined) deps.appBundlePath = overrides.appBundlePath;
  if (overrides.launcherPath !== undefined) deps.launcherPath = overrides.launcherPath;
  if (overrides.fetchImpl !== undefined) deps.fetchImpl = overrides.fetchImpl;
  if (overrides.exec !== undefined) deps.exec = overrides.exec;
  if (overrides.probeActiveVersion !== undefined) deps.probeActiveVersion = overrides.probeActiveVersion;
  if (overrides.listArchiveEntries !== undefined) deps.listArchiveEntries = overrides.listArchiveEntries;
  if (overrides.extractArchive !== undefined) deps.extractArchive = overrides.extractArchive;
  if (overrides.readBundleVersion !== undefined) deps.readBundleVersion = overrides.readBundleVersion;
  if (overrides.feedTimeoutMs !== undefined) deps.feedTimeoutMs = overrides.feedTimeoutMs;
  if (overrides.downloadTimeoutMs !== undefined) deps.downloadTimeoutMs = overrides.downloadTimeoutMs;
  if (overrides.hooks !== undefined) deps.hooks = overrides.hooks;
  return deps;
}

/**
 * Paseo's Installation contract for the dsh-web provider: reports the
 * installed version, checks the official DSH release feed for the active
 * channel, and performs provider-owned runtime updates without touching the
 * system Desktop app or restarting running hosts.
 */
export function createDshInstallation(overrides: InstallationOverrides = {}): ProviderInstallation {
  const platform = overrides.platform ?? process.platform;
  const arch = overrides.arch ?? process.arch;
  const home = overrides.home ?? homedir();
  const env = overrides.env ?? process.env;
  const paseoHome = overrides.paseoHome ?? env.PASEO_HOME ?? join(home, ".paseo");
  const dataDir = overrides.dataDir ?? join(paseoHome, "plugin-data", "dsh-web-provider");
  const launcherPath =
    overrides.launcherPath ??
    (overrides.dataDir === undefined ? launcherCommand() : launcherCommand(dataDir));
  const appBundlePath = overrides.appBundlePath ?? DEFAULT_APP_BUNDLE;
  const inspectTimeoutMs = overrides.inspectTimeoutMs ?? INSPECT_TIMEOUT_MS;
  const feedTimeoutMs = overrides.feedTimeoutMs ?? FEED_TIMEOUT_MS;
  const exec: ExecFileLike =
    overrides.exec ??
    ((command, args, options) =>
      execCommand(command, args, {
        env: options?.env,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        ...(options?.timeout === undefined ? {} : { timeout: options.timeout }),
      }));

  async function inspect(context: ProviderInstallationContext): Promise<ProviderInspection> {
    const launch = context.launch;
    if (launch === undefined || launch.resolved !== true) {
      return { status: "not_installed" };
    }
    let stdout: string;
    try {
      const result = await exec(launch.command, [...launch.args, "--version"], {
        env: withPluginDataDir(launch.env, dataDir),
        signal: context.signal,
        timeout: inspectTimeoutMs,
      });
      stdout = result.stdout;
    } catch (error) {
      throw new Error(`dsh --version probe failed: ${errorMessage(error)}`);
    }
    const version = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "");
    if (version === undefined) {
      throw new Error("dsh --version probe returned no version output");
    }
    return { status: "installed", version };
  }

  async function checkForUpdates(
    context: ProviderUpdateCheckContext,
  ): Promise<ProviderUpdateCheck> {
    const installedVersion = context.installedVersion;
    if (typeof installedVersion !== "string" || !isValidSemVer(installedVersion)) {
      return {
        status: "unknown",
        message: "Cannot check the DSH release feed without a valid installed version.",
      };
    }
    const launch = context.launch;
    if (!isProviderLauncher(launch, launcherPath)) {
      return {
        status: "unknown",
        message:
          "The DSH release feed covers DSH Desktop app-bundle launches only; the configured launch is not the provider launcher.",
      };
    }
    const active = resolveActiveBundle(launch, paseoHome, appBundlePath, dataDir);
    if (!bundleHasAsar(active.bundlePath)) {
      return {
        status: "unknown",
        message:
          "The DSH release feed covers DSH Desktop app-bundle launches only; the active launch does not use a DSH app bundle.",
      };
    }
    const channelRead = readDesktopChannel({
      platform,
      env,
      home,
      ...(overrides.settingsPath === undefined ? {} : { settingsPath: overrides.settingsPath }),
    });
    if (channelRead.status !== "ok") {
      return { status: "unknown", message: channelRead.message };
    }
    const feedUrl = feedUrlFor(platform, arch, channelRead.channel);
    if (feedUrl === undefined) {
      return {
        status: "unknown",
        message: `No DSH release feed is available for ${platform}/${arch}.`,
      };
    }
    const fetchImpl: FetchLike =
      overrides.fetchImpl ?? ((url, init) => fetch(url, init));
    const timeout = withTimeout(context.signal, feedTimeoutMs, "DSH release feed request timed out");
    let text: string;
    try {
      const response = await fetchImpl(feedUrl, { signal: timeout.signal });
      if (!response.ok) {
        return {
          status: "unknown",
          message: `DSH release feed request failed with HTTP ${String(response.status)}.`,
        };
      }
      text = await response.text();
    } catch (error) {
      const message = timeout.didTimeout()
        ? "DSH release feed request timed out."
        : `Could not read the DSH release feed: ${errorMessage(error)}`;
      return { status: "unknown", message };
    } finally {
      timeout.cleanup();
    }
    const feed = parseFeedYaml(text);
    if (feed.version === null || !isValidSemVer(feed.version)) {
      return { status: "unknown", message: "DSH release feed has no valid version." };
    }
    const order = compareSemVer(feed.version, installedVersion);
    if (order === undefined) {
      return { status: "unknown", message: "Could not compare DSH versions." };
    }
    if (order > 0) return { status: "available", versions: [feed.version] };
    return { status: "current" };
  }

  async function update(context: ProviderUpdateContext): Promise<ProviderUpdateResult> {
    const request: RuntimeUpdateRequest = {
      ...runtimeDependencies(overrides),
      dataDir,
      launcherPath,
      ...(context.launch === undefined
        ? {}
        : {
            launch: {
              ...context.launch,
              env: withPluginDataDir(context.launch.env, dataDir),
            },
          }),
      signal: context.signal,
      report: context.report,
    };
    if (overrides.updateImpl !== undefined) return overrides.updateImpl(request);
    return performRuntimeUpdate(request);
  }

  return {
    installUrl: DSH_INSTALL_URL,
    updateUrl: DSH_UPDATE_URL,
    inspect,
    checkForUpdates,
    update,
  };
}
