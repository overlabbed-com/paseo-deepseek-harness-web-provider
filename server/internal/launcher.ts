import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { paseoHome, pluginDirectory } from "./version.js";

/** This plugin's id in paseo-plugin.json / the daemon config. */
const PLUGIN_ID = "dsh-web-provider";

/**
 * The command the provider launches the host with.
 *
 * Prefer the tracked launcher script beside this package. It boots the host on
 * the harness's own Node with a 10 GB heap ceiling, because the vendor `dsh` CLI
 * runs Electron-as-node, whose V8 cage caps the heap at 4192 MB and aborted the
 * shared host before (measurement and history in scripts/dsh-web-host.sh).
 *
 * For a managed install (a checkout under <PASEO_HOME>/plugins/<id>/<uuid>) the
 * script's absolute path is NOT a safe thing to register. Measured 2026-12-19:
 * `paseo plugin update` starts the new build BEFORE the daemon rewrites
 * config.json to the new checkout and then deletes the previous checkout. The
 * new build read the stale config path (pluginDirectory reads config.json),
 * registered the old checkout's script as the provider command, and the
 * launcher vanished with the deleted tree: Paseo reported the provider "not
 * available" until the plugin was reloaded by hand. So managed installs
 * register a stable stub under <PASEO_HOME>/plugin-data/<id>/bin instead
 * (installStableLauncher, called from contribute() before the provider
 * registers). The stub survives updates and resolves the configured checkout
 * at exec time, which by then is the new tree. This lookup is read-only: it
 * returns the stub only once it exists, so importing the provider has no
 * filesystem side effects.
 *
 * Falls back to `dsh` on PATH when no script can be resolved — a tree deployed
 * without it, or a host that has no app bundle.
 */
export function launcherCommand(dataDir?: string, base = paseoHome()): string {
  return launcherCommandFor(pluginDirectory(base), base, dataDir);
}

/** The testable form: `dir` undefined means no config entry was found. */
export function launcherCommandFor(
  dir: string | undefined,
  base: string,
  dataDir?: string,
): string {
  if (dir === undefined) return "dsh";
  const direct = join(dir, "scripts", "dsh-web-host.sh");
  const directUsable = existsSync(direct);
  // A plain directory install keeps its path across updates: use the script
  // beside it, as before.
  if (!isManagedCheckout(dir, base)) {
    return directUsable ? direct : "dsh";
  }
  // Managed checkout: prefer the stable stub when it has been installed.
  const stable = stableLauncherPath(base, dataDir);
  if (existsSync(stable)) return stable;
  return directUsable ? direct : "dsh";
}

/**
 * Plugin-load step (contribute()): for a managed checkout, write or refresh
 * the stable launcher stub before the provider registers its command. Best
 * effort — a stub that cannot be written leaves the lookup on its old path.
 */
export function installStableLauncher(
  base: string = paseoHome(),
  dataDir?: string,
): string | undefined {
  const dir = pluginDirectory(base);
  if (dir === undefined || !isManagedCheckout(dir, base)) return undefined;
  return ensureStableLauncher(base, dataDir);
}

/** True when `dir` lies inside the daemon's managed plugin root for this plugin. */
export function isManagedCheckout(dir: string, base: string = paseoHome()): boolean {
  const root = resolve(base, "plugins", PLUGIN_ID) + sep;
  return resolve(dir).startsWith(root);
}

/** Where the stable launcher stub lives: under plugin-data, which updates never touch. */
export function stableLauncherPath(base: string = paseoHome(), dataDir?: string): string {
  return join(dataDir ?? join(base, "plugin-data", PLUGIN_ID), "bin", "dsh-web-host.sh");
}

/**
 * Writes the stable launcher stub when it is missing or changed, and returns
 * its path. Undefined when the file cannot be written: the caller falls back.
 */
export function ensureStableLauncher(
  base: string = paseoHome(),
  dataDir?: string,
): string | undefined {
  const file = stableLauncherPath(base, dataDir);
  try {
    let current: string | undefined;
    try {
      current = readFileSync(file, "utf8");
    } catch {
      // Missing: write it below.
    }
    if (current !== STABLE_LAUNCHER) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, STABLE_LAUNCHER, { mode: 0o755 });
    }
    chmodSync(file, 0o755);
    return file;
  } catch {
    return undefined;
  }
}

/**
 * POSIX sh stub, written verbatim. Resolves `plugins.dsh-web-provider.path`
 * from the daemon config at exec time and delegates to that checkout's tracked
 * launcher; falls back to `dsh` on PATH exactly like the tracked script does
 * when there is no app bundle. Kept dependency-light on purpose: plutil (macOS),
 * node (the harness runtime's own), or python3 parse the config; whichever is
 * present wins.
 */
const STABLE_LAUNCHER = `#!/bin/sh
# dsh-web-provider launcher registered with Paseo. Written by the plugin; do
# not edit — the next plugin load rewrites it.
#
# WHY THIS STUB EXISTS: Paseo records a provider's command when the plugin
# loads. During an in-place plugin update the new build starts BEFORE the
# daemon rewrites config.json to the new checkout, and the daemon then deletes
# the previous checkout. A command naming that checkout becomes a dead path and
# the provider drops to "not available" until it is reloaded by hand.
# This stub lives under <PASEO_HOME>/plugin-data, which survives updates, and
# resolves the configured checkout at exec time.
set -eu

if [ -z "\${HOME:-}" ]; then
  HOME="$(eval echo "~$(id -un)")"
  export HOME
fi

PASEO_HOME="\${PASEO_HOME:-$HOME/.paseo}"
export PASEO_HOME
CONFIG="$PASEO_HOME/config.json"

configured_dir() {
  [ -f "$CONFIG" ] || return 1
  value=""
  if command -v plutil >/dev/null 2>&1; then
    value="$(plutil -extract plugins.dsh-web-provider.path raw -o - "$CONFIG" 2>/dev/null || true)"
  fi
  if [ -z "$value" ]; then
    NODE=""
    if command -v node >/dev/null 2>&1; then
      NODE="node"
    elif [ -x "$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node" ]; then
      NODE="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node"
    fi
    if [ -n "$NODE" ]; then
      value="$("$NODE" -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const p=c&&c.plugins&&c.plugins["dsh-web-provider"]&&c.plugins["dsh-web-provider"].path;if(typeof p==="string")process.stdout.write(p)}catch(e){}' "$CONFIG" 2>/dev/null || true)"
    fi
  fi
  if [ -z "$value" ] && command -v python3 >/dev/null 2>&1; then
    value="$(python3 -c 'import json,sys
try:
    p = (json.load(open(sys.argv[1])).get("plugins") or {}).get("dsh-web-provider", {}).get("path")
    if isinstance(p, str):
        sys.stdout.write(p)
except Exception:
    pass' "$CONFIG" 2>/dev/null || true)"
  fi
  [ -n "$value" ] || return 1
  printf '%s' "$value"
}

dir="$(configured_dir || true)"
if [ -n "\${dir:-}" ] && [ -x "$dir/scripts/dsh-web-host.sh" ]; then
  exec "$dir/scripts/dsh-web-host.sh" "$@"
fi

if command -v "\${DSH_BIN:-dsh}" >/dev/null 2>&1; then
  exec "\${DSH_BIN:-dsh}" "$@"
fi

echo "dsh-web-host: no checkout resolved from $CONFIG (plugins.dsh-web-provider.path) and dsh is not on PATH" >&2
exit 1
`;
