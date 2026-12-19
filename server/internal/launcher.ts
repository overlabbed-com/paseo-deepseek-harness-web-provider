import { existsSync } from "node:fs";
import { join } from "node:path";
import { pluginDirectory } from "./version.js";

/**
 * The command the provider launches the host with.
 *
 * Prefer the tracked launcher script beside this package. It boots the host on
 * the harness's own Node with a 10 GB heap ceiling, because the vendor `dsh` CLI
 * runs Electron-as-node, whose V8 cage caps the heap at 4192 MB and aborted the
 * shared host before (measurement and history in scripts/dsh-web-host.sh).
 *
 * Falls back to `dsh` on PATH when the script is not present — a tree deployed
 * without it, or a host that has no app bundle — or when the plugin directory
 * cannot be resolved.
 */
export function launcherCommand(dir: string | undefined = pluginDirectory()): string {
  if (dir !== undefined) {
    const script = join(dir, "scripts", "dsh-web-host.sh");
    if (existsSync(script)) return script;
  }
  return "dsh";
}
