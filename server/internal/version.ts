import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

type Run = (command: string, args: string[]) => string;

/** This plugin's id in paseo-plugin.json / the daemon config. */
export const PLUGIN_ID = "dsh-web-provider";

/**
 * Provider-private launch variable: the daemon's explicit plugin data
 * directory, which the tracked launcher prefers over the PASEO_HOME
 * convention when selecting the managed runtime store.
 */
export const PLUGIN_DATA_DIR_ENV = "DSH_WEB_PLUGIN_DATA_DIR";

export function paseoHome(): string {
  return process.env.PASEO_HOME ?? join(homedir(), ".paseo");
}

/** The plugin's writable data directory under the daemon's PASEO_HOME. */
export function defaultPluginDataDir(base = paseoHome()): string {
  return join(base, "plugin-data", PLUGIN_ID);
}

/** Add the provider-private data directory to a host launch environment. */
export function withPluginDataDir(
  env: Readonly<Record<string, string>>,
  dataDir: string | undefined,
): Record<string, string> {
  return dataDir === undefined ? { ...env } : { ...env, [PLUGIN_DATA_DIR_ENV]: dataDir };
}

/**
 * The directory the daemon loads this plugin from: the config.json "plugins"
 * entry first, else the daemon's convention path
 * `~/.paseo/plugin-installs/<id>` when it exists. The
 * bundle cannot see its own path: esbuild replaces `import.meta` with an empty
 * object in the eval'd bundle, so `import.meta.url` is undefined inside
 * contribute() (root cause of the identity line silently skipping under every
 * reload on 2026-11-07). The resolved path is the user-facing answer to
 * "which code is installed"; it coincides with the loaded path after a reload.
 */
export function pluginDirectory(base = paseoHome()): string | undefined {
  try {
    const config = JSON.parse(readFileSync(join(base, "config.json"), "utf8"));
    const entry = config?.plugins?.[PLUGIN_ID];
    const path = entry?.path;
    if (typeof path === "string" && path.length > 0) return path;
  } catch {
    // config unreadable: fall through to the convention path
  }
  const convention = join(base, "plugin-installs", PLUGIN_ID);
  try {
    if (existsSync(convention)) return convention;
  } catch {
    // stat failed: no answer
  }
  return undefined;
}

/**
 * One-line identity of the code actually loaded: `<sha>` from
 * `git describe --always --dirty` in the resolved plugin directory; when the
 * directory carries no git metadata (the packaged install), a `.deployed-commit`
 * stamp when present; or `unknown` when neither answers. Directory-sourced
 * plugins show '-' in `paseo plugin ls`, so this line is the only record of
 * which commit a running install serves.
 */
export function providerCode(dir: string, run: Run = defaultRun): string {
  try {
    return run("git", ["-C", dir, "describe", "--always", "--dirty"]).trim() || "unknown";
  } catch {
    try {
      return readFileSync(join(dir, ".deployed-commit"), "utf8").trim() || "unknown";
    } catch {
      return "unknown";
    }
  }
}

/**
 * Best-effort startup log; a missing line must never block plugin load. Two
 * sinks: stdout (the daemon forwards plugin stdout for other plugins) and an
 * overwritten one-line file under `<PASEO_HOME>/plugin-data/<id>/`, which no
 * log pipeline can swallow.
 */
export function logProviderCode(dataDir?: string): void {
  try {
    const dir = pluginDirectory();
    const code = dir ? providerCode(dir) : "unknown";
    const line = `[dsh-web] provider code: ${code}${dir ? ` at ${dir}` : ""}`;
    console.log(line);
    const base = paseoHome();
    void writeServedCommitFile(line, base, dataDir).catch(() => undefined);
  } catch {
    // Nothing to say about the code's origin; skip the line.
  }
}

/**
 * Overwrites the one-line identity file. `dataDir` is Paseo's explicit plugin
 * data directory; when absent, keep the `<base>/plugin-data/<id>` convention.
 */
export async function writeServedCommitFile(
  line: string,
  base = paseoHome(),
  dataDir?: string,
): Promise<void> {
  const file = join(dataDir ?? join(base, "plugin-data", PLUGIN_ID), "served-commit.txt");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${line}\n`);
}

function defaultRun(command: string, args: string[]): string {
  return execFileSync(command, args, { timeout: 5_000 }).toString();
}
