import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createDshWebProvider } from "./server/provider.js";
import { registerTerminalPanelHandlers } from "./server/terminal-panel.js";
import { actActionCard, fetchAttachment } from "./server/internal/surface-registry.js";
import { logProviderCode } from "./server/internal/version.js";
import { installStableLauncher } from "./server/internal/launcher.js";
import { startDeadProjectSweep } from "./server/internal/dead-projects.js";
import { ACT_CARD_RPC, ATTACHMENT_RPC } from "./shared/timeline.js";

export default function contribute(server: PluginServerContext) {
  const dataDir = server.dataDir;
  // `paseo plugin ls` shows '-' for directory installs; this line is the only
  // record of which commit the running plugin serves. It reads the daemon
  // config because the bundle cannot see its own path (esbuild empties
  // import.meta). Synchronous so the stdout line lands in load-time capture.
  logProviderCode(dataDir);
  // For a managed checkout, write/refresh the stable launcher stub before the
  // provider registers its command: during an in-place update the config still
  // names the previous checkout, which the daemon deletes afterwards
  // (internal/launcher.ts has the measurement).
  installStableLauncher(undefined, dataDir);
  server.handle(ACT_CARD_RPC, async (input) =>
    ACT_CARD_RPC.output.parse(await actActionCard(input)),
  );
  server.handle(ATTACHMENT_RPC, async (input) =>
    ATTACHMENT_RPC.output.parse(await fetchAttachment(input.sessionId, input.attachment)),
  );
  // The terminal panel's RPCs: the server half of the client workspace panel
  // (index.client.tsx). Every attach stream and buffer this registers is torn
  // down by the returned cleanup, so the plugin lifetime bounds them all.
  const stopTerminalPanel = registerTerminalPanelHandlers(server);
  server.registerProvider(createDshWebProvider({ dataDir }));
  // Self-heal the project registry: Paseo auto-registers a Project for a
  // Workspace whose cwd is a deleted directory (a DSH-web e2e test's mkdtemp
  // scratch dir). Sweep on load and on a modest interval so the registry
  // accumulates no orphans no matter where the leak comes from.
  const stopDeadProjectSweep = startDeadProjectSweep();
  return () => {
    stopDeadProjectSweep();
    stopTerminalPanel();
  };
}
