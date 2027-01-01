import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderRegistration,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import type { Json } from "./internal/timeline.js";
import {
  catalogFromHost,
  modesFromPresets,
  presetsFromHost,
  type CatalogValue,
  type PresetEntry,
} from "./internal/catalog.js";
import { DshHost } from "./internal/host.js";
import { assertInbound, inboundContractReport } from "./internal/inbound.js";
import { createDshInstallation } from "./internal/installation.js";
import {
  createDshInstanceHooks,
  instanceDefaultsFromEnv,
} from "./internal/instances.js";
import { launcherCommand } from "./internal/launcher.js";
import { scheduleWirePayload, summarizeScheduleCatalog } from "./internal/schedules.js";
import { Session, persistenceSchema, type SubagentEntry } from "./internal/session.js";
import { registerSurface, unregisterSurface, type SessionSurface } from "./internal/surface-registry.js";
import {
  clearTerminalBridges,
  registerTerminalBridge,
  unregisterTerminalBridge,
} from "./internal/terminal-bridge.js";
import { clearTerminalAttaches, dropTerminalAttachesForAgent } from "./terminal-panel.js";
import { usageLogWriter } from "./internal/usage-log.js";
import { withPluginDataDir } from "./internal/version.js";
import { DshError, type DshResult, type DshWire, type StreamHandle } from "./internal/wire.js";

/**
 * DSH's native provider: one owned `dsh web` host, driven over the same wire the
 * browser uses. The one-shot `dsh-provider` cannot carry DSH's command plane;
 * this one can, so `/goal` and `/plan` are the host's own commands.
 */

const CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.steer",
  // Host questions (ask_user_question, exit_plan_mode) surface as permission
  // cards, so the daemon may send the answer back.
  "permission",
  // The host's prompt accepts image content parts and its own limit report
  // governs them; `encodeContent` maps Paseo images to DSH image blocks.
  "prompt.image",
  // DSH has no native schema mode: `sendMessage` wraps the JSON Schema into the
  // message text and the caller's own parse path enforces it (Flowly summaries,
  // observatory suggestions treat outputSchema as a constraint aid).
  "prompt.output_schema",
  "session.configure",
  "session.persistence",
  // PC-08 (measured 2026-11-15, dsh-api-session-controller lib/typert.host.js
  // L2547): session/state reports running/queue/pendingInput, so the idle
  // runtime sweep's safety question has an honest wire answer.
  "session.can_stop_runtime",
  // PC-09 (measured 2026-11-15): the DSH runtime has no tool-policy surface
  // (zero `toolPolicy` tokens in the extracted 0.2.2-rc.3 asar), so
  // tool_policy is accepted and ignored with a notice rather than thrown.
  "permission.tool_policy",
  // The picker/history surface: session.list answers the daemon's `sessions`
  // request from DSH's session/list + session/search; archive/unarchive map
  // onto the workspace controller's archive set (PC-01, D-06, PC-06/07).
  "session.list",
  "session.archive",
  "session.unarchive",
  // PC-02/03/04: rewind rides DSH's session/fork, which cuts the conversation
  // at an event boundary. The wire has no workspace file restore, so only the
  // conversation scope is offered; files/both are refused with a clear error.
  "session.revert.conversation",
  // PC-05/D-05: DSH subagent children surface as Paseo subsessions
  // (`session.opened` with parentSessionId/toolCallId) under a parent agent.
  "session.subsession",
  // PC-10/D-16/C-03 + D-24: DSH action cards and tool-result image blocks are
  // projected as native plugin timeline items (kind dsh-action-card /
  // tool-image, pluginId "dsh-web-provider"); card buttons and attachment
  // bytes route back through the plugin's own RPC handlers.
  "timeline.plugin",
] as const;

/**
 * D-11 (measured 2026-11-17 against the extracted 0.2.2-rc.3 asar and Paseo's
 * provider contract): of the workspace-file and session-organization methods the
 * host exposes, exactly one is reachable — session/rename, applied at
 * session.open from ProviderSessionConfig.title (internal/session.ts). The rest
 * are measured host-side gaps: Paseo's capability enum (PROVIDER_CAPABILITIES)
 * and ProviderInput union carry no file-panel, file-mention, directory-picker,
 * attachment-read, open-path, pin, reorder, workspace-rename or session-delete
 * request, so no honest wire call exists for:
 *
 * - workspaceFiles/changes|list|read|readBytes|writeBytes|search|stat
 *   (dsh-api-workspace-files lib/typert.host.js:187-535) — Paseo's file panel
 *   reads its own filesystem; the plugin contract has no browse channel.
 *   DSH 0.4.1-alpha.2 adds writeBytes; no Paseo request carries a file write.
 * - fileReferences/list (dsh-api-session-controller lib/typert.host.js:1870) —
 *   `@`-mention completion; no input carries a mention query.
 * - directoryPicker/list|pick|createDirectory (dsh-api-workspace-controller
 *   lib/typert.host.js:245-344) — `pick` opens the host's own OS chooser; a
 *   provider cannot drive a native dialog.
 * - session/attachment (lib/typert.host.js:1926) — image read-back for DSH's
 *   renderer; Paseo already receives images as prompt content.
 * - session/openWorkspacePath (lib/typert.host.js:2318) — native desktop opener
 *   on the host Mac; no input.
 * - workspace/pinSession|unpinSession (lib/typert.host.js:537,633),
 *   workspace/insertBefore|insertSessionBefore (473,505), workspace/rename (569),
 *   workspace/delete (408) — session-organization writes with no input type;
 *   Paseo cannot even send the refusal case. DSH 0.4.1-alpha.2 adds
 *   workspace/deleteSession; Paseo still has no session-delete request, so it
 *   stays unadopted along with the workspace/follow capabilities.sessionDelete
 *   capability flag.
 *
 * workspace/archiveSession|unarchiveSession are already mapped (PC-06/07, PR
 * #16) and are not touched here.
 */

/**
 * Rows a Paseo-owned host must not run: they dial out or expose a control plane
 * that belongs to the user's own surfaces, not to a headless child. Only rows
 * present in the profile are disabled (a patch naming a missing row is an error).
 */
const OUTWARD_ROWS = [
  "bridle-plugin",
  "remote-config",
  "dsh-remote-config",
  "plugin-market",
  "plugin-market-index",
];

/**
 * Row identities that ARE a profile's connectivity (S-03): a profile mounting
 * a relay/remote transport row reaches its wire through that row, so the
 * outward rows may be part of the transport rather than an extra channel.
 * Detected from the profile's composed row declarations — the `id:`/`name:`
 * values of its cordis patch.
 */
const CONNECTIVITY_ROW = /multihost|remote-access|remoteaccess|relay/i;

function connectivityDependent(patchText: string): boolean {
  const values = [
    ...patchText.matchAll(/(?:^|\n)\s*-?\s*(?:id|name):\s*['"]?([^\s'"\n]+)/gu),
  ].map((match) => match[1] ?? "");
  return values.some((value) => CONNECTIVITY_ROW.test(value));
}

interface DshWebOptions {
  /** DSH profile to boot. Default `web` (the only shipped HTTP surface). */
  profile?: string;
  /** Extra patch-list overlay applied after the profile layer. */
  patch?: string;
  /**
   * Disable the outward-facing rows the profile mounts. `true`/`false`
   * override; `"auto"` (the default) disables them only when the booted
   * profile is not connectivity-dependent — on a relay/multihost profile the
   * disabled rows ARE the transport.
   */
  isolate?: boolean | "auto";
}

/**
 * D-04: a provider-side terminal verb input. `sessionId` is the Paseo provider
 * session id (resolved to the DSH session here); `request` carries the
 * verb-specific fields the typert schema declares (create: id/cols/rows/
 * shellPath; close: id; rename: id/title; list/watch/environment/shells: none).
 *
 * This type says what MAY arrive; `server/internal/inbound.ts` is what must, and
 * it is enforced at the case block below. A new terminal verb is declared in
 * both, and the conformance probe fails if only one moved.
 */
interface TerminalVerbInput {
  type: `terminal.${string}`;
  requestId: string;
  sessionId: string;
  request?: unknown;
}

/**
 * D-07: the provider-side schedule verbs, shaped the same way. As with
 * TerminalVerbInput, the required fields are declared and enforced in
 * `server/internal/inbound.ts`.
 */
interface ScheduleVerbInput {
  type: `schedule.${string}`;
  requestId: string;
  request?: unknown;
}

export function createDshWebProvider(options: { dataDir?: string } = {}): ProviderRegistration {
  return {
    // Dev split (2026-11-07) reserved "dsh-web-dev" for a separate dev install,
    // but this path IS the production install: config.json's plugins entry and
    // every persisted agent reference provider id "dsh-web" (measured 2026-11-18:
    // serving "dsh-web-dev" here made every existing agent fail with
    // "references unavailable provider 'dsh-web'"). Register the production id
    // until a separate production install actually exists.
    id: "dsh-web",
    label: "Deepseek Harness",
    icon: "icon.svg",
    // The tracked launcher boots the host on the harness's own Node with a
    // 10 GB heap ceiling; the vendor `dsh` CLI is Electron-as-node, capped at
    // 4192 MB, which aborted the shared host and every attached session.
    command: [launcherCommand(options.dataDir)],
    instance: createDshInstanceHooks(),
    installation: createDshInstallation({
      ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    }),
    description:
      "DeepSeek Harness over a local dsh web host — native /goal, /plan and the host's command list",
    async getCatalogCacheKey({ launch }) {
      if (!launch) return undefined;
      const env = Object.entries(launch.env).sort(([left], [right]) => left.localeCompare(right));
      return createHash("sha256")
        .update(JSON.stringify([launch.command, launch.args, env]))
        .digest("hex");
    },
    async status({ launch }) {
      if (!launch) {
        return {
          available: false,
          diagnostic:
            "dsh not found on PATH. Install the DeepSeek Harness CLI, then run `dsh --version`.",
        };
      }
      try {
        await runVersion(launch, options.dataDir);
        return { available: true };
      } catch (error) {
        return {
          available: false,
          diagnostic: `dsh did not answer --version: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new DshError("Provider protocol version 1 is required", "UNSUPPORTED_PROTOCOL");
      }
      if (!request.launch) throw new DshError("The daemon must supply the DSH launch", "NO_LAUNCH");
      const negotiated = negotiateProviderCapabilities(request.capabilities, CAPABILITIES);
      return createConnection(request.launch, negotiated, options.dataDir);
    },
  };
}

interface SharedHost {
  readonly key: string;
  readonly host: DshHost;
  readonly patchDirectory?: string;
  refs: number;
  closed: boolean;
}

/**
 * One DSH host per launch identity for the whole plugin process.
 *
 * Paseo rebuilds a provider client when provider configuration changes and
 * keeps the previous client alive for running agents. A host owned by one
 * connection therefore survives while a new connection opens the same
 * persisted session; sharing the host keeps that session's resident agent and
 * single-writer lock on the host the new connection reaches. Per-connection
 * streams still cancel on connection close; only the last holder stops the host.
 */
const sharedHosts = new Map<string, SharedHost>();
const pendingHosts = new Map<string, Promise<SharedHost>>();
const closingHosts = new Map<string, Promise<void>>();

/**
 * The identity of the host a connection needs: identical launch, environment
 * and provider options share one host. A config change that alters any of
 * them is a different launch, so existing agents still need Paseo to keep
 * them bound to their owning client or DSH to expose per-session close.
 */
function hostKey(launch: ProviderLaunch, options: DshWebOptions, profile: string): string {
  const env = Object.entries(launch.env).sort(([left], [right]) => left.localeCompare(right));
  return createHash("sha256")
    .update(
      JSON.stringify([
        launch.command,
        launch.args,
        env,
        profile,
        options.patch ?? null,
        options.isolate ?? "auto",
      ]),
    )
    .digest("hex");
}

async function acquireSharedHost(
  key: string,
  start: () => Promise<{ host: DshHost; patchDirectory?: string }>,
): Promise<SharedHost> {
  for (;;) {
    const existing = sharedHosts.get(key);
    if (existing !== undefined && existing.host.alive && !existing.closed) {
      existing.refs += 1;
      return existing;
    }
    // A last holder may still be shutting its host down. Wait for that child
    // to exit before starting another host for the same session lock.
    const closing = closingHosts.get(key);
    if (closing !== undefined) {
      await closing.catch(() => undefined);
      continue;
    }
    let pending = pendingHosts.get(key);
    if (pending === undefined) {
      pending = (async () => {
        try {
          const { host, patchDirectory } = await start();
          const entry: SharedHost = {
            key,
            host,
            ...(patchDirectory === undefined ? {} : { patchDirectory }),
            refs: 0,
            closed: false,
          };
          sharedHosts.set(key, entry);
          host.onExit(() => {
            if (sharedHosts.get(key) === entry) sharedHosts.delete(key);
            entry.closed = true;
            if (entry.patchDirectory !== undefined) {
              void rm(entry.patchDirectory, { recursive: true, force: true }).catch(() => undefined);
            }
          });
          return entry;
        } finally {
          pendingHosts.delete(key);
        }
      })();
      pendingHosts.set(key, pending);
    }
    const entry = await pending;
    if (entry.closed || !entry.host.alive) {
      const closingNow = closingHosts.get(key);
      if (closingNow !== undefined) {
        await closingNow.catch(() => undefined);
        continue;
      }
      throw new DshError("The dsh web host exited during startup", "HOST_EXITED");
    }
    entry.refs += 1;
    return entry;
  }
}

function releaseSharedHost(entry: SharedHost): Promise<void> {
  if (entry.closed) return Promise.resolve();
  entry.refs -= 1;
  if (entry.refs > 0) return Promise.resolve();
  entry.closed = true;
  if (sharedHosts.get(entry.key) === entry) sharedHosts.delete(entry.key);
  const directory = entry.patchDirectory;
  const closing = entry.host
    .close()
    .catch(() => undefined)
    .then(async () => {
      if (directory !== undefined) {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  closingHosts.set(entry.key, closing);
  void closing.finally(() => {
    if (closingHosts.get(entry.key) === closing) closingHosts.delete(entry.key);
  });
  return closing;
}

function createConnection(
  launch: ProviderLaunch,
  negotiated: readonly string[],
  dataDir?: string,
): ProviderConnection {
  const sessions = new Map<string, Session>();
  // Per-turn usage rows for the Flowly dsh-web parser. Paseo's explicit data
  // directory wins; the PASEO_HOME convention remains the fallback.
  const paseoHome = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  const usageDir = join(
    dataDir ?? join(paseoHome, "plugin-data", "dsh-web-provider"),
    "usage",
  );
  const usageLog = usageLogWriter(usageDir);
  // Paseo 0.23.2 instances carry the parity profile/isolation defaults in the
  // launch environment. Session providerOptions merge over them below.
  const instanceDefaults = instanceDefaultsFromEnv(launch.env);
  const instanceOptions: DshWebOptions = {
    ...(instanceDefaults.profile === undefined ? {} : { profile: instanceDefaults.profile }),
    ...(instanceDefaults.isolate === undefined ? {} : { isolate: instanceDefaults.isolate }),
  };
  const listeners = new Set<(event: ProviderEvent) => void>();
  let closed = false;
  let host: DshHost | undefined;
  let hostProfile: string | undefined;
  let hostIdentity: string | undefined;
  let hostLease: SharedHost | undefined;
  let catalog: CatalogValue | null = null;
  let catalogRead: Promise<CatalogValue | null> | undefined;
  /** Host-level operations (catalog, sessions, schedule.*, terminal.*) stay in order with each other. */
  let hostQueue = Promise.resolve();
  /** Per-session chains: one session's slow call must never block another session. */
  const sessionQueues = new Map<string, Promise<void>>();
  /** Configure requests queued or running per session, for deferred permission clears. */
  const queuedConfigures = new Map<string, number>();
  /**
   * S-04: the connection-level optional endpoints (probed when the catalog
   * loads). Same collected inventory as the session-level one: no optional
   * endpoint vanishes without a log line. Per connection — two hosts must
   * not share an inventory.
   */
  const hostEndpointOutcomes = new Map<string, string>();
  function noteHostEndpoint(endpoint: string, result: DshResult): void {
    const status =
      result.ok === true
        ? "ok"
        : result.error.code === "gateway/method-unavailable"
          ? "method-unavailable"
          : "error";
    if (hostEndpointOutcomes.get(endpoint) === status) return;
    hostEndpointOutcomes.set(endpoint, status);
    const summary = [...hostEndpointOutcomes]
      .map(([name, state]) => `${name}=${state}`)
      .join(" ");
    console.log(`[dsh-web] host optional endpoints: ${summary}`);
  }

  let eventsStream: StreamHandle | undefined;
  let eventsReconnectStop: (() => void) | undefined;
  let eventsClientId: string | undefined;
  let eventsBlocked = false;
  /** S-02: the degradation message, so sessions opened after the block see it too. */
  let eventsBlockedMessage: string | undefined;
  const eventSessions = new Map<string, Session>();

  function emit(event: ProviderEvent): void {
    if (closed) return;
    for (const listener of listeners) listener(event);
  }

  /**
   * Every patch overlay the boot needs, in order: the caller's custom overlay
   * first, then (unless `isolate: false`) the isolation overlay that disables
   * outward-facing rows. The custom overlay is ADDITIVE — it must never switch
   * the isolation control off.
   */
  async function isolationPatches(
    options: DshWebOptions,
    profile: string,
  ): Promise<{ patches: string[]; patchDirectory?: string }> {
    const patches: string[] = [];
    if (options.patch !== undefined) patches.push(options.patch);
    const isolate = options.isolate ?? "auto";
    if (isolate === false) return { patches };
    const home = launch.env.DSH_HOME ?? join(homedir(), ".dsh");
    let text: string;
    try {
      text = await readFile(join(home, "profiles", profile, "cordis.patch.yml"), "utf8");
    } catch {
      return { patches };
    }
    const rows = OUTWARD_ROWS.filter((id) =>
      new RegExp(`(?:^|\\s)id:\\s*['"]?${id}['"]?\\s*$`, "mu").test(text),
    );
    if (rows.length === 0) return { patches };
    if (isolate === "auto" && connectivityDependent(text)) {
      // Surface-aware (S-03): on a relay/remote-transport profile the outward
      // rows can be the transport itself, so auto leaves them intact.
      console.info(
        `[dsh-web] profile ${JSON.stringify(profile)} mounts a relay/remote transport row; ` +
          `outward rows left intact (isolate: auto)`,
      );
      return { patches };
    }
    const patchDirectory = await mkdtemp(join(tmpdir(), "paseo-dsh-web-"));
    const file = join(patchDirectory, "isolate.yml");
    try {
      await writeFile(file, rows.map((id) => `- id: ${id}\n  disabled: true\n`).join(""), "utf8");
    } catch (error) {
      await rm(patchDirectory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    patches.push(file);
    return { patches, patchDirectory };
  }

  let hostLane: Promise<void> = Promise.resolve();
  const hostStarts = new Map<string, Promise<DshHost>>();

  /**
   * Single-flight per host identity: the eager warm and a request with the
   * same launch share one boot, but an option-bearing open never joins the
   * optionless warm promise (it queues behind it and replaces the host).
   */
  function ensureHost(options: DshWebOptions): Promise<DshHost> {
    const profile = options.profile ?? "web";
    const key = hostKey(launch, options, profile);
    const existing = hostStarts.get(key);
    if (existing !== undefined) return existing;
    const start = hostLane.then(() => ensureHostOnce(options));
    hostLane = start.then(
      () => undefined,
      () => undefined,
    );
    hostStarts.set(key, start);
    const settle = (): void => {
      if (hostStarts.get(key) === start) hostStarts.delete(key);
    };
    void start.then(settle, settle);
    return start;
  }

  /**
   * Host-level calls must reuse the running host. A fresh host starts with the
   * provider instance's defaults, never with an optionless launch that would
   * disagree with a host started with --patch or a custom profile.
   */
  async function ensureLiveHost(): Promise<DshHost> {
    return host !== undefined && host.alive ? host : await ensureHost(instanceOptions);
  }

  /**
   * PC-17: drift is visible, not discovered. One line at host start states the
   * inbound contract this provider asserts, so a Paseo release that renames a
   * verb or a field arrives as this line rather than as a half-working feature
   * (internal/inbound.ts owns the numbers and the version).
   *
   * Best effort on purpose: it reads one package.json and must never throw, so a
   * boot line about the contract cannot become the reason a host start fails.
   */
  function logInboundContract(): void {
    try {
      const report = inboundContractReport();
      if (report.level === "warn") console.warn(report.line);
      else console.log(report.line);
    } catch {
      // Nothing to say about the contract; the host is up either way.
    }
  }

  async function ensureHostOnce(options: DshWebOptions): Promise<DshHost> {
    const profile = options.profile ?? "web";
    const key = hostKey(launch, options, profile);
    if (host !== undefined) {
      if (host.alive && hostIdentity === key) return host;
      if (sessions.size > 0) {
        if (hostProfile !== profile) {
          throw new DshError(
            `This connection already runs the DSH host with profile ${JSON.stringify(hostProfile)}; ` +
              `changing to ${JSON.stringify(profile)} needs a new agent connection`,
            "PROFILE_LOCKED",
          );
        }
        throw new DshError(
          `This connection already runs the DSH host for profile ${JSON.stringify(hostProfile)} ` +
            "with different provider options; changing them needs a new agent connection",
          "PROFILE_LOCKED",
        );
      }
      // A provider-option open is about to replace the warm host. Let its
      // in-flight catalog read finish first: releasing the host aborts the
      // wire call, and the snapshot manager turns an aborted read into a
      // successful empty catalog that stays cached until a manual refresh.
      // The read normally takes a few hundred milliseconds; bound the wait so
      // a wedged host cannot delay session creation for the wire timeout.
      const read = catalogRead;
      if (read !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            read.then(
              () => undefined,
              () => undefined,
            ),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 5_000);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      detachEvents();
      catalog = null;
      catalogRead = undefined;
      const previousLease = hostLease;
      host = undefined;
      hostProfile = undefined;
      hostIdentity = undefined;
      hostLease = undefined;
      if (previousLease !== undefined) await releaseSharedHost(previousLease);
    }
    const startedLease = await acquireSharedHost(key, async () => {
      const isolation = await isolationPatches(options, profile);
      try {
        const started = await DshHost.start({
          command: [launch.command, ...launch.args],
          env: withPluginDataDir(launch.env, dataDir),
          profile,
          patches: isolation.patches,
        });
        return {
          host: started,
          ...(isolation.patchDirectory === undefined
            ? {}
            : { patchDirectory: isolation.patchDirectory }),
        };
      } catch (error) {
        if (isolation.patchDirectory !== undefined) {
          await rm(isolation.patchDirectory, { recursive: true, force: true }).catch(() => undefined);
        }
        throw error;
      }
    });
    if (closed) {
      // The connection closed while the host was booting: do not leak the child.
      await releaseSharedHost(startedLease);
      throw new DshError("DSH connection is closed", "CONNECTION_CLOSED");
    }
    host = startedLease.host;
    hostProfile = profile;
    hostIdentity = key;
    hostLease = startedLease;
    logInboundContract();
    openEvents(startedLease.host);
    startedLease.host.onExit(() => {
      if (host !== startedLease.host) return;
      detachEvents();
      host = undefined;
      hostProfile = undefined;
      hostIdentity = undefined;
      hostLease = undefined;
      catalog = null;
      catalogRead = undefined;
      for (const session of sessions.values()) {
        session.hostFailed("The dsh web host exited");
      }
      sessions.clear();
      clearTerminalBridges();
      clearTerminalAttaches();
    });
    return startedLease.host;
  }

  /** Drop this connection's interaction stream and reconnect state for the current host. */
  function detachEvents(): void {
    eventsReconnectStop?.();
    eventsReconnectStop = undefined;
    eventsStream?.cancel();
    eventsStream = undefined;
    eventsClientId = undefined;
    eventSessions.clear();
  }

  /** The host's human-interaction channel: questions, plan review, approvals. */
  function openEvents(target: DshHost): void {
    if (closed || eventsBlocked || eventsStream !== undefined || target !== host) return;
    eventsClientId = undefined;
    const handle = target.wire.open(
      "$events",
      {},
      {
        item: (value) => acceptEventFrame(value),
        end: () => {
          if (eventsStream !== handle) return;
          eventsStream = undefined;
          if (target === host && target.alive) reopenEventsWhenConnected(target);
        },
        error: (error) => {
          if (eventsStream !== handle) return;
          eventsStream = undefined;
          if (target !== host || !target.alive) return;
          // A peer without the answer interaction can never use this stream; a
          // reopen would just loop. The provider degrades to notices-only —
          // loudly (S-02): a silent degradation here reads as a dead
          // permission plane with no cause anywhere.
          if (error.code === "gateway/interactions-forbidden") {
            eventsBlocked = true;
            eventsBlockedMessage =
              "Permission cards are unavailable: the DSH host refused the answer-interaction " +
              "channel (gateway/interactions-forbidden). Questions, plan reviews and approvals " +
              "will not surface; the session continues notices-only.";
            console.error(`[dsh-web] ${eventsBlockedMessage}`);
            for (const session of sessions.values()) {
              session.noticeBlockedInteractions(eventsBlockedMessage);
            }
            return;
          }
          reopenEventsWhenConnected(target);
        },
      },
    );
    eventsStream = handle;
  }

  function reopenEventsWhenConnected(target: DshHost): void {
    if (closed || target !== host || !target.alive) return;
    eventsReconnectStop?.();
    eventsReconnectStop = undefined;
    const stop = target.wire.onConnection((state) => {
      if (!state.connected) return;
      stop();
      eventsReconnectStop = undefined;
      openEvents(target);
    });
    eventsReconnectStop = stop;
    if (target.wire.connection.connected) {
      stop();
      eventsReconnectStop = undefined;
      setTimeout(() => openEvents(target), 250).unref?.();
    }
  }

  function acceptEventFrame(value: unknown): void {
    if (typeof value !== "object" || value === null) return;
    const frame = value as {
      type?: unknown;
      clientId?: unknown;
      event?: unknown;
      eventId?: unknown;
      agentId?: unknown;
      request?: unknown;
    };
    if (frame.type === "ready") {
      if (typeof frame.clientId === "string") eventsClientId = frame.clientId;
      return;
    }
    if (frame.type === "waterfall") {
      const eventId = typeof frame.eventId === "string" ? frame.eventId : undefined;
      const agentId = typeof frame.agentId === "string" ? frame.agentId : undefined;
      const event = typeof frame.event === "string" ? frame.event : undefined;
      if (eventId === undefined || agentId === undefined || event === undefined) return;
      const session = [...sessions.values()].find((entry) => entry.dshSessionId === agentId);
      if (session === undefined) return;
      eventSessions.set(eventId, session);
      session.acceptWaterfall(event, eventId, (frame.request ?? {}) as Record<string, unknown>);
      return;
    }
    if (frame.type === "cancel") {
      const eventId = typeof frame.eventId === "string" ? frame.eventId : undefined;
      if (eventId === undefined) return;
      eventSessions.get(eventId)?.onWaterfallCancel(eventId);
      eventSessions.delete(eventId);
      return;
    }
    if (frame.type === "emit") {
      // D-07: broadcast Remote events ride the interaction stream as
      // `{type:"emit", event, args}` frames (dsh-api-gateway
      // broadcastRemoteEvent). Only the schedule one is provider-visible.
      if (frame.event === "schedule/changed") noteScheduleChanged();
      return;
    }
  }

  /** Coalesces a burst of schedule/changed events into one catalog read. */
  let scheduleChangePending = false;

  /**
   * D-07: schedule/changed carries no payload — clients refetch the catalog
   * (typert.host.js L2453). The refreshed state reflects on every open session
   * as an info notice; a failed read logs and skips rather than fabricating.
   */
  function noteScheduleChanged(): void {
    if (scheduleChangePending || closed || host === undefined) return;
    scheduleChangePending = true;
    void (async () => {
      // The wire emits the event after every mutation and delivery; a short
      // window folds a burst into one read.
      await new Promise((resolve) => setTimeout(resolve, 50));
      scheduleChangePending = false;
      if (closed || host === undefined) return;
      const result = await host.wire.call("schedule/catalog", {});
      if (!result.ok) {
        console.warn(
          `[dsh-web] schedule/changed could not read the catalog: ${result.error.message}`,
        );
        return;
      }
      const summary = summarizeScheduleCatalog(result.value);
      if (summary === null) return;
      const description =
        `${summary.total} task(s), ${summary.active} active` +
        (summary.nextAt === undefined ? "" : `; next fires ${summary.nextAt}`) +
        (summary.titles.length === 0 ? "" : ` — ${summary.titles.join(", ")}`);
      for (const session of sessions.values()) {
        emit({
          type: "session.notice",
          sessionId: session.id,
          notice: {
            id: `schedule-change-${randomUUID()}`,
            severity: "info",
            title: "DSH schedules changed",
            description,
          },
        });
      }
    })();
  }

  async function answerWaterfall(eventId: string, outcome: Json): Promise<DshResult> {
    if (host === undefined) {
      return {
        ok: false,
        error: { code: "HOST_GONE", message: "The dsh web host is not running", details: {} },
      };
    }
    if (eventsClientId === undefined) {
      return {
        ok: false,
        error: {
          code: "EVENTS_NOT_READY",
          message: "The dsh event stream has not delivered its client id",
          details: {},
        },
      };
    }
    eventSessions.delete(eventId);
    // `call` wraps its argument object in the payload's `args`, so the result
    // method takes the three fields directly (a nested `args` would be rejected).
    return host.wire.call("$events/result", { clientId: eventsClientId, eventId, outcome });
  }

  /**
   * Read the host model catalog. DSH 0.3.0-rc.1 serves it as `models/catalog`
   * (modelController). The name used before that release, `session/modelCatalog`,
   * was declared in 0.2.2-rc.5's client bundle but mounted by no host, so the
   * fallback below is defensive, not a rollback guarantee: it pays off only if a
   * host answers that name with the payload `catalogFromHost` reads (default,
   * routableProviders, groups, failures).
   */
  async function readCatalog(target: DshHost): Promise<DshResult> {
    const current = await target.wire.call("models/catalog", {});
    noteHostEndpoint("models/catalog", current);
    if (current.ok) return current;
    // A host without the new name answers `carrier` (HTTP 404) or
    // `gateway/method-unavailable` (a mock host): either way, try the old name.
    if (current.error.code !== "carrier" && current.error.code !== "gateway/method-unavailable") {
      return current;
    }
    // seam-fallback: pre-0.3.0 catalog name, mounted by no host; tried only when
    // models/catalog fails.
    const legacy = await target.wire.call("session/modelCatalog", {});
    noteHostEndpoint("session/modelCatalog", legacy);
    // When neither name works the new name's failure is the informative one.
    return legacy.ok ? legacy : current;
  }

  async function loadCatalog(target: DshHost): Promise<CatalogValue | null> {
    if (catalog !== null) return catalog;
    if (catalogRead !== undefined) return catalogRead;
    const read = (async (): Promise<CatalogValue | null> => {
      const result = await readCatalog(target);
      if (!result.ok) throw new DshError(result.error.message, result.error.code);
      const value = catalogFromHost(result.value);
      if (value === null) return null;
      // The agent presets are the provider's modes, and the create screen reads
      // them from this catalog — not only from a session's config.
      const presets = await presetsOfHost(target.wire);
      if (presets.length > 0) {
        const { modes, mode } = modesFromPresets(presets, undefined);
        value.catalog = {
          ...value.catalog,
          modes,
          ...(mode === undefined ? {} : { defaultMode: mode }),
        };
      }
      // A read that finishes after its host was replaced belongs to the old
      // host. Return it to its own caller, but never install it as the
      // replacement host's catalog.
      if (host === target && host.alive) catalog = value;
      return value;
    })();
    catalogRead = read;
    try {
      return await read;
    } finally {
      if (catalogRead === read) catalogRead = undefined;
    }
  }

  async function presetsOfHost(wire: DshWire): Promise<PresetEntry[]> {
    const result = await wire.call("agentPresets/list", {});
    noteHostEndpoint("agentPresets/list", result);
    return result.ok ? presetsFromHost(result.value) : [];
  }

  type ConnectionInput = ProviderInput | TerminalVerbInput | ScheduleVerbInput;

  async function dispatch(
    // D-04/D-07: the schedule.* and terminal.* verbs are provider-side and not
    // in Paseo's ProviderInput union yet; the widened union restores the
    // discriminant narrowing those future-verb case labels need.
    input: ConnectionInput,
  ): Promise<void> {
    switch (input.type) {
      case "catalog": {
        // A catalog request carries no provider options. When this connection
        // already runs a host for open sessions (after a plugin reload Paseo
        // can reopen sessions before its catalog warm), use that host:
        // A fresh host uses the instance defaults; an existing host is reused
        // even when its session-specific options differ.
        const started = await ensureLiveHost();
        const value = await loadCatalog(started);
        if (value === null) {
          throw new DshError(
            "The DSH model catalog is empty or unavailable",
            "CATALOG_UNAVAILABLE",
          );
        }
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: value.catalog,
        });
        return;
      }
      case "session.open": {
        if (sessions.has(input.sessionId)) {
          throw new DshError(`Session already exists: ${input.sessionId}`, "SESSION_EXISTS");
        }
        // Launch diagnostic (2026-11-29): what did the daemon actually hand over?
        // Paseo records a model per agent, and the composed DSH profile has its own
        // agent-default-model; which of the two reaches this call decides what the
        // agent really runs, and that is invisible from both sides' logs. Model names
        // only — never a value that could carry a credential.
        console.log(
          `[dsh-web] session.open ${input.sessionId.slice(0, 8)} model=${input.config.model ?? "none"} thinking=${input.config.thinkingOption ?? "none"}`,
        );
        const options = optionsOf(input.config, instanceOptions);
        const started = await ensureHost(options);
        const value = await loadCatalog(started);
        // PC-05/D-05: one DSH child per `subagent/catalog` event (or snapshot
        // catalog projection). The parent's timeline gets the native sub_agent
        // tool-call card; the child session announces parentSessionId so the
        // daemon adopts it as a subsession under this agent.
        const childrenOfParent = new Map<string, Session>();
        const adoptSubagent = (parent: Session, entry: SubagentEntry): void => {
          if (sessions.has(entry.childId)) return;
          // External tasks have no child DSH session to mirror (their catalog
          // mode is "external"); there is nothing to adopt — DSH's own client
          // skips them the same way.
          if (entry.mode === "external") return;
          const parentDshId = parent.dshSessionId;
          if (parentDshId === undefined) {
            console.error(
              `[dsh-web] subagent ${entry.childId} could not be adopted: the parent's DSH session id is not known yet`,
            );
            return;
          }
          const toolCallId = `subagent-${entry.childId}`;
          const label = entry.label ?? entry.name;
          parent.noteSubagent(entry.childId, entry.mode, label);
          const child = new Session({
            id: entry.childId,
            config: input.config,
            wire: started.wire,
            capabilities: negotiated,
            catalog: () => value,
            emit,
            answerWaterfall,
            usageSink: usageLog,
            onClosed: () => {
              sessions.delete(entry.childId);
              childrenOfParent.delete(entry.childId);
              unregisterSurface(entry.childId);
              unregisterTerminalBridge(entry.childId);
              dropTerminalAttachesForAgent(entry.childId);
            },
            subagent: {
              dshSessionId: entry.childId,
              // Paseo's contract: the direct parent in the provider session-ID
              // namespace — the daemon resolves it against providerSessions.
              parentSessionId: parent.id,
              // The durable subagent address the host validates on every
              // session/follow of a child (session/agent-busy otherwise).
              dshParentSessionId: parentDshId,
              dshMode:
                entry.mode === "one-shot" || entry.mode === "continuable" ? entry.mode : "unknown",
              toolCallId,
              ...(entry.label === undefined ? {} : { catalogLabel: entry.label }),
              ...(entry.name === undefined ? {} : { name: entry.name }),
            },
            adoptSubagent: (grandchild) => adoptSubagent(child, grandchild),
            subagentSettled: (timing) => parent.completeSubagent(entry.childId, timing),
          });
          sessions.set(entry.childId, child);
          childrenOfParent.set(entry.childId, child);
          registerSurface(entry.childId, surfaceOf(child));
          registerTerminalBridge(entry.childId, { wire: started.wire, agentId: () => child.dshSessionId });
          void child.open(`subagent-${entry.childId}`, undefined, "replay").catch(
            (error: unknown) => {
              console.error(
                `[dsh-web] subagent ${entry.childId} could not be adopted:`,
                asError(error).message,
              );
              sessions.delete(entry.childId);
              childrenOfParent.delete(entry.childId);
            },
          );
        };
        const session = new Session({
          id: input.sessionId,
          config: input.config,
          wire: started.wire,
          capabilities: negotiated,
          catalog: () => value,
          emit,
          answerWaterfall,
          usageSink: usageLog,
          adoptSubagent: (entry) => adoptSubagent(session, entry),
          onClosed: () => {
            // A closed parent takes its mirror subsessions with it; each child
            // emits its own session.closed so the daemon removes the agents.
            for (const child of childrenOfParent.values()) {
              void child.close().catch(() => {});
            }
            childrenOfParent.clear();
            sessions.delete(input.sessionId);
            unregisterSurface(input.sessionId);
            unregisterTerminalBridge(input.sessionId);
            if (session.dshSessionId !== undefined) {
              dropTerminalAttachesForAgent(session.dshSessionId);
            }
          },
        });
        sessions.set(input.sessionId, session);
        registerSurface(input.sessionId, surfaceOf(session));
        registerTerminalBridge(input.sessionId, { wire: started.wire, agentId: () => session.dshSessionId });
        // S-02: a session opened after the interaction block must see the
        // degradation too, not inherit it silently.
        if (eventsBlocked && eventsBlockedMessage !== undefined) {
          session.noticeBlockedInteractions(eventsBlockedMessage);
        }
        try {
          await session.open(input.requestId, input.persistence, input.history);
        } catch (error) {
          sessions.delete(input.sessionId);
          await session.close().catch(() => {});
          throw error;
        }
        return;
      }
      case "session.prompt":
        await sessionOf(input.sessionId).prompt(input.prompt);
        return;
      case "session.configure":
        try {
          await sessionOf(input.sessionId).configure(input.changes);
          emit({ type: "request.completed", requestId: input.requestId });
        } finally {
          const remaining = (queuedConfigures.get(input.sessionId) ?? 0) - 1;
          if (remaining > 0) queuedConfigures.set(input.sessionId, remaining);
          else {
            queuedConfigures.delete(input.sessionId);
            sessions.get(input.sessionId)?.clearDeferredAcknowledgement();
          }
        }
        return;
      case "session.permission":
        await sessionOf(input.sessionId).answerPermission(input.permissionId, input.response);
        return;
      case "session.revert":
        await sessionOf(input.sessionId).revert(input.token, input.scope);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.interrupt":
        await sessionOf(input.sessionId).interrupt();
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.can_stop_runtime":
        // PC-08: the idle-runtime sweep asks whether tearing this provider
        // runtime down is safe; the Session answers from the wire, not hope.
        emit({
          type: "session.can_stop_runtime",
          requestId: input.requestId,
          sessionId: input.sessionId,
          canStop: await sessionOf(input.sessionId).canStopRuntime(),
        });
        return;
      case "sessions": {
        // PC-01/D-06: the picker/history read. DSH session/list returns every
        // visible row (archived ones included — measured live 2026-11-17), so
        // the workspace archive set is read fresh per request from the
        // workspace/follow baseline and the rows are filtered here.
        const started = await ensureLiveHost();
        const listed = await started.wire.call("session/list", { _request: {} });
        if (!listed.ok) throw new DshError(listed.error.message, listed.error.code);
        const rows = (
          listed.value as { items?: Array<Record<string, unknown>> } | undefined
        )?.items?.filter(
          (row) =>
            typeof row.sessionId === "string" &&
            row.sessionId !== "" &&
            // Subagent sessions are not importable conversations.
            row.origin !== "subagent" &&
            // The Paseo sessions event requires cwd; a cwd-less row cannot be
            // opened into a workspace, so it is not offered.
            typeof row.cwd === "string" &&
            row.cwd !== "",
        );
        if (rows === undefined) {
          throw new DshError("session/list returned no items", "LIST_MALFORMED");
        }
        const archived = await archivedSessionIds(started.wire);
        // Keep the visible-row list separate: searchSummaries maps matches
        // back through it, so an archived row can never reappear via search.
        const visibleRows = rows.filter((row) => !archived.has(row.sessionId as string));
        let summaries = visibleRows.map((row) => summarizeRow(row));
        const query = typeof input.query === "string" ? input.query : undefined;
        if (query !== undefined && query !== "") {
          summaries = await searchSummaries(started.wire, summaries, visibleRows, query);
        }
        if (typeof input.cwd === "string" && input.cwd !== "") {
          summaries = summaries.filter((summary) => summary.cwd === input.cwd);
        }
        if (typeof input.limit === "number" && input.limit > 0) {
          summaries = summaries.slice(0, Math.trunc(input.limit));
        }
        emit({ type: "sessions", requestId: input.requestId, sessions: summaries });
        return;
      }
      case "session.archive":
      case "session.unarchive": {
        // PC-06/07: archive set membership on the workspace controller. The
        // wire's refusals (workspace/session-active, session/not-found) are
        // rethrown, so Paseo sees request.failed instead of a pretend success.
        const sessionId = persistenceSchema.parse(input.persistence).data.sessionId;
        const started = await ensureLiveHost();
        const result = await started.wire.call(
          input.type === "session.archive"
            ? "workspace/archiveSession"
            : "workspace/unarchiveSession",
          // No stopActivity: the DSH client's default also refuses running
          // work and asks first — stopping a live turn is not ours to decide.
          { request: { sessionId } },
        );
        if (!result.ok) throw new DshError(result.error.message, result.error.code);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.close": {
        const session = sessions.get(input.sessionId);
        if (session !== undefined) await session.close();
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "request.cancel": {
        // SDK 0.23.2 declares this verb; the provider does not advertise the
        // `request.cancel` capability, so Paseo does not send it. If one
        // arrives anyway, Paseo already stopped waiting and ignores late
        // events for the request; there is no tracked work to abort here.
        return;
      }
      case "schedule.catalog":
      case "schedule.create":
      case "schedule.deleteInactive":
      case "schedule.deliveryLimits":
      case "schedule.edit":
      case "schedule.history":
      case "schedule.list":
      case "schedule.run":
      case "schedule.view": {
        // D-07: the measured schedule/* verbs, wire-shaped (dsh-schedule
        // lib/typert.host.js L1893-L2117). Paseo's own ProviderInput union has
        // no schedule surface yet, so the daemon cannot send these today; the
        // provider accepts them so the verbs exist the moment its union grows.
        assertInbound(input);
        const started = await ensureLiveHost();
        const method = input.type.replace(".", "/");
        const result = await started.wire.call(
          method,
          scheduleWirePayload(method, input as unknown as { request?: Json }),
        );
        if (!result.ok) {
          // Wire refusals (schedule/input-invalid, schedule_conflict,
          // schedule/target-archived, schedule_execution_pending, ...) surface
          // as request.failed, never as a pretend success.
          throw new DshError(result.error.message, result.error.code);
        }
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "terminal.create":
      case "terminal.close":
      case "terminal.environment":
      case "terminal.list":
      case "terminal.rename":
      case "terminal.shells":
      case "terminal.watch":
      case "terminal.attach":
      case "terminal.retain": {
        // D-04: the Session-level terminal surface, provider-side like the
        // schedule.* verbs (Paseo's union cannot send them yet).
        assertInbound(input);
        const started = await ensureLiveHost();
        await dispatchTerminal(started, input as TerminalVerbInput);
        return;
      }
      default:
        throw new DshError(`Unsupported DSH operation: ${input.type}`, "UNSUPPORTED_OPERATION");
    }
  }

  /**
   * D-04 (measured 2026-11-18 against the extracted 0.2.2-rc.3 asar and
   * Paseo's provider contract): the Session-level terminal surface. The host
   * exposes exactly nine `terminal/*` wire methods (dsh-api-terminal-controller
   * lib/typert.host.js L227-672, $remote.methods): attach, close, create,
   * environment, list, rename, retain, shells, watch.
   *
   * Paseo's ProviderInput union (packages/plugin/src/server/provider.ts
   * L247-290) carries no terminal case, and its timeline has no terminal panel
   * kind — a plugin timeline item renders TimelineItemUnavailable without a
   * client renderer (packages/app/src/plugins/timeline/view.tsx L38-79) — so
   * the daemon cannot send any of these verbs today and cannot render a live
   * terminal panel. Following the D-07 schedule pattern, the provider accepts
   * them so the verbs exist the moment its union grows: the six
   * request/response verbs dispatch onto the wire with the payload shapes
   * typert declares (agentId for the agent-scoped verbs, sessionId for
   * list/watch); terminal/watch reads the current set through the stream and
   * reflects it as a session.notice, the only state channel the contract
   * supports; terminal/attach and terminal/retain are duplex frame streams
   * (attach's uplink carries write/resize frames, typert.host.js L277-283)
   * with no consumer in the contract, so they are refused with a named reason
   * rather than opened and abandoned.
   *
   * The tool-level terminal_open/send/read/close/signal/list calls already
   * render as square_terminal tool cards (C-02, internal/timeline.ts) and are
   * untouched. terminal/list against offline history (the wire also accepts a
   * DSH session id with no live session) is not addressable here: the input
   * resolves through this connection's open sessions.
   */
  async function dispatchTerminal(target: DshHost, input: TerminalVerbInput): Promise<void> {
    const session = sessionOf(input.sessionId);
    if (session.dshSessionId === undefined) {
      throw new DshError(
        `Session ${input.sessionId} has not resolved its DSH session id yet`,
        "SESSION_NOT_OPEN",
      );
    }
    const agentId = session.dshSessionId;
    const request = (input.request ?? {}) as Record<string, unknown>;
    if (input.type === "terminal.attach" || input.type === "terminal.retain") {
      throw new DshError(
        `${input.type} is a terminal frame stream; the Paseo plugin contract has no channel ` +
          "to carry terminal input/output frames, so it is refused instead of opened and abandoned",
        "TERMINAL_STREAM_UNSUPPORTED",
      );
    }
    if (input.type === "terminal.watch") {
      const terminals = await watchTerminals(target, agentId);
      const summary = terminalSummary(terminals);
      emit({
        type: "session.notice",
        sessionId: input.sessionId,
        notice: {
          id: `terminal-watch-${randomUUID()}`,
          severity: "info",
          title: "DSH terminals",
          description: summary,
        },
      });
      emit({ type: "request.completed", requestId: input.requestId });
      return;
    }
    const method = input.type.replace(".", "/");
    const payload =
      method === "terminal/list"
        ? { sessionId: agentId }
        : method === "terminal/create"
          ? { agentId, request }
          : method === "terminal/environment" || method === "terminal/shells"
            ? { agentId }
            : { agentId, id: request.id, ...(method === "terminal/rename" ? { title: request.title } : {}) };
    const result = await target.wire.call(method, payload);
    if (!result.ok) {
      // Wire refusals (terminal/unavailable, terminal/limit-reached, ...)
      // surface as request.failed, never as a pretend success.
      throw new DshError(result.error.message, result.error.code);
    }
    // create/close/rename change the reflected set; the state channel is a
    // fresh read plus a notice, the schedule/changed analog (D-07).
    if (method !== "terminal/environment" && method !== "terminal/shells" && method !== "terminal/list") {
      await reflectTerminals(target, input.sessionId, agentId);
    }
    emit({ type: "request.completed", requestId: input.requestId });
  }

  /** Reads the current terminal set through the watch stream (first frame). */
  function watchTerminals(target: DshHost, agentId: string): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
      let handle: StreamHandle | undefined;
      let settled = false;
      const timer = setTimeout(
        () => settle(new DshError("terminal/watch did not answer in 5s", "WATCH_TIMEOUT")),
        5_000,
      );
      timer.unref?.();
      function settle(next: unknown[] | Error): void {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        handle?.cancel();
        if (next instanceof Error) reject(next);
        else resolve(next);
      }
      handle = target.wire.open(
        "terminal/watch",
        // Measured live 2026-11-16: the host refuses a wrapped {request:…}
        // envelope with gateway/arguments-invalid — the envelope key is the
        // parameter NAME (session/follow's parameter IS `request`; this one is
        // `sessionId`), so the args go flat.
        { sessionId: agentId },
        {
          item: (value) => {
            // The watch stream yields whole WebTerminalInfo sets
            // (typert.host.js L662-668).
            if (Array.isArray(value)) settle(value);
          },
          end: () => settle([]),
          error: (error) => settle(new DshError(error.message, error.code)),
        },
      );
    });
  }

  /** Reflects the set after a mutating verb: one fresh list read, one notice. */
  async function reflectTerminals(
    target: DshHost,
    paseoSessionId: string,
    agentId: string,
  ): Promise<void> {
    const listed = await target.wire.call("terminal/list", { sessionId: agentId });
    if (!listed.ok) {
      console.warn(`[dsh-web] terminal state could not be read: ${listed.error.message}`);
      return;
    }
    const summary = terminalSummary(listed.value);
    emit({
      type: "session.notice",
      sessionId: paseoSessionId,
      notice: {
        id: `terminal-change-${randomUUID()}`,
        severity: "info",
        title: "DSH terminals changed",
        description: summary,
      },
    });
  }

  /** The notice line for a WebTerminalInfo set; always a sentence. */
  function terminalSummary(value: unknown): string {
    const rows = Array.isArray(value) ? value : [];
    const running = rows.filter(
      (row) => (row as { state?: unknown })?.state === "running",
    ).length;
    const titles = rows
      .map((row) => {
        const info = row as { title?: unknown; state?: unknown };
        return typeof info?.title === "string" ? `${info.title} (${String(info.state)})` : null;
      })
      .filter((title): title is string => title !== null);
    return (
      `${rows.length} terminal(s), ${running} running` +
      (titles.length === 0 ? "" : ` — ${titles.join(", ")}`)
    );
  }

  // The create screen reads models from the provider snapshot, which warms
  // lazily per workspace. Booting the host now means the first snapshot for a
  // new workspace finds the catalog cached instead of showing a model-less
  // provider while a host boots.
  void (async () => {
    try {
      const started = await ensureHost(instanceOptions);
      await loadCatalog(started);
    } catch {
      // The lazy path retries on the next catalog request.
    }
  })();

  function sessionOf(id: string): Session {
    const found = sessions.get(id);
    if (found === undefined) throw new DshError(`Unknown DSH session: ${id}`, "UNKNOWN_SESSION");
    return found;
  }

  /** The card-act/attachment surface one session serves (PC-10/D-16/C-03, D-24). */
  function surfaceOf(session: Session): SessionSurface {
    return {
      act: (input) => session.actActionCard(input.cardId, input.verb, input.payload),
      attachment: (attachment) => session.attachment(attachment),
      dshSessionId: () => session.dshSessionId,
    };
  }

  /** Turn one request's failure into the event Paseo expects. */
  function reportFailure(input: ConnectionInput, error: unknown): void {
    const failure = asError(error);
    if (input.type === "session.prompt") {
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "failed", error: failure },
      });
    } else if ("requestId" in input) {
      emit({ type: "request.failed", requestId: input.requestId, error: failure });
    } else {
      // No request id to address: the envelope is malformed enough that
      // Paseo cannot be told, so the refusal must not vanish. This is the
      // only channel left for a named seam violation (internal/inbound.ts).
      console.error(
        `[dsh-web] ${input.type} failed with no requestId to report to: ${failure.message}`,
      );
    }
  }

  /** Dispatch one request and route its failure to Paseo. Never rejects. */
  function runSafely(input: ConnectionInput): Promise<void> {
    return dispatch(input).catch((error: unknown) => {
      reportFailure(input, error);
    });
  }

  /** Chain one agent-scoped request behind the rest of THAT session's work. */
  function enqueueSession(sessionId: string, input: ConnectionInput): void {
    const previous = sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = previous.then(() => (closed ? undefined : runSafely(input)));
    sessionQueues.set(sessionId, next);
    void next.finally(() => {
      if (sessionQueues.get(sessionId) === next) sessionQueues.delete(sessionId);
    });
  }

  /** Host-level work stays ordered with other host-level work, never with sessions. */
  function enqueueHost(input: ConnectionInput): void {
    hostQueue = hostQueue.then(() => (closed ? undefined : runSafely(input)));
  }

  return {
    version: 1,
    capabilities: negotiated,
    async send(input) {
      if (closed) throw new DshError("DSH connection is closed", "CONNECTION_CLOSED");
      // D-07: schedule.* verbs are provider-side; Paseo's
      // requiredProviderCapabilities returns nothing iterable for input types
      // outside its union, so gate only the ones it knows. D-04: terminal.*
      // verbs are provider-side the same way.
      if (!input.type.startsWith("schedule.") && !input.type.startsWith("terminal.")) {
        requireProviderCapabilities(negotiated, input);
      }
      // A steering prompt can supersede pending approvals. Cancel any open
      // permission-preset acknowledgement before queueing, so a superseded card
      // cannot apply later and the prompt can run.
      if (
        input.type === "session.prompt" &&
        input.prompt.clearPendingPermissions === true
      ) {
        const target = sessions.get(input.sessionId);
        if ((queuedConfigures.get(input.sessionId) ?? 0) > 0) {
          target?.requestClearPendingPermissions();
        } else {
          target?.cancelPendingAcknowledgements();
        }
      }
      if (input.type === "session.configure") {
        queuedConfigures.set(
          input.sessionId,
          (queuedConfigures.get(input.sessionId) ?? 0) + 1,
        );
      }
      // Control verbs must never wait behind a slow read, prompt admission or
      // another session: Stop and permission answers have to arrive while the
      // host or another request is busy.
      if (
        input.type === "session.interrupt" ||
        input.type === "session.permission" ||
        input.type === "session.close" ||
        input.type === "session.can_stop_runtime"
      ) {
        void runSafely(input);
        return;
      }
      if (
        input.type === "session.open" ||
        input.type === "session.prompt" ||
        input.type === "session.configure" ||
        input.type === "session.revert"
      ) {
        enqueueSession(input.sessionId, input);
        return;
      }
      // catalog, sessions, archive/unarchive, schedule.*, terminal.* and
      // unknown verbs share the host chain. They never block an interrupt, a
      // permission answer or another session's prompt.
      enqueueHost(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      detachEvents();
      // Release the shared host before draining queues. The last holder's
      // wire.stop() aborts every in-flight unary call and terminates the
      // child, so a request wedged on the host cannot hold daemon shutdown
      // hostage for the full 120s wire timeout. Queued work then settles
      // quickly; the short cap covers a handler stuck in a host-boot wait that
      // the abort cannot reach.
      const hostClosing =
        hostLease !== undefined ? releaseSharedHost(hostLease) : Promise.resolve();
      const queues = Promise.allSettled([...sessionQueues.values(), hostQueue]);
      await Promise.race([
        queues,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          timer.unref?.();
        }),
      ]);
      await hostClosing;
      await Promise.all([...sessions.values()].map((session) => session.close().catch(() => {})));
      sessions.clear();
      eventSessions.clear();
      clearTerminalBridges();
      clearTerminalAttaches();
      listeners.clear();
      host = undefined;
      hostProfile = undefined;
      hostIdentity = undefined;
      hostLease = undefined;
    },
  };
}

function optionsOf(
  config: ProviderSessionConfig,
  defaults: DshWebOptions = {},
): DshWebOptions {
  const raw = config.providerOptions;
  if (raw === undefined || typeof raw !== "object" || raw === null) {
    return { ...defaults };
  }
  const value = raw as Record<string, unknown>;
  return {
    ...defaults,
    ...(typeof value.profile === "string" && value.profile !== ""
      ? { profile: value.profile }
      : {}),
    ...(typeof value.patch === "string" && value.patch !== "" ? { patch: value.patch } : {}),
    ...(typeof value.isolate === "boolean" || value.isolate === "auto"
      ? { isolate: value.isolate }
      : {}),
  };
}

/** One DSH session/list row mapped onto the Paseo sessions event row. */
function summarizeRow(
  row: Record<string, unknown>,
  description?: string,
): {
  persistence: { version: number; data: { sessionId: string } };
  cwd: string;
  title?: string;
  description?: string;
  updatedAt?: string;
} {
  const values = (row.projections as { values?: { title?: unknown } } | undefined)?.values;
  const rawTitle = typeof values?.title === "string" ? values.title : undefined;
  const title = rawTitle === "" ? undefined : rawTitle;
  const updatedAt =
    typeof row.updatedAt === "number" ? new Date(row.updatedAt).toISOString() : undefined;
  return {
    persistence: { version: 1, data: { sessionId: row.sessionId as string } },
    cwd: row.cwd as string,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

/**
 * The workspace archive set, read fresh from a workspace/follow baseline
 * (measured live 2026-11-17: the stream's incremental `archived` frame never
 * arrived within 8s, but the baseline is reliable — so one short-lived stream
 * per read, never a cached set). An unreadable baseline degrades to an empty
 * set with a log line: the picker then shows archived rows rather than none.
 */
async function archivedSessionIds(wire: DshWire): Promise<Set<string>> {
  const value = await new Promise<Set<string>>((resolve) => {
    const items: unknown[] = [];
    let settled = false;
    const timer = setTimeout(() => settle(new Set()), 2_500);
    timer.unref?.();
    function settle(next: Set<string>): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(drain);
      handle.cancel();
      resolve(next);
    }
    const handle = wire.open(
      "workspace/follow",
      {},
      {
        item: (frame) => items.push(frame),
        end: () => settle(new Set()),
        error: () => settle(new Set()),
      },
    );
    const drain = setInterval(() => {
      const baseline = items.find(
        (frame) =>
          typeof frame === "object" &&
          frame !== null &&
          (frame as { type?: unknown }).type === "baseline",
      ) as { value?: { archivedSessionIds?: unknown } } | undefined;
      const ids = baseline?.value?.archivedSessionIds;
      if (Array.isArray(ids)) {
        settle(new Set(ids.filter((id): id is string => typeof id === "string")));
      }
    }, 25);
    drain.unref?.();
  });
  if (value.size === 0) {
    // Ambiguous with a genuinely empty set; the log line is the honest tell.
    console.log("[dsh-web] workspace/follow baseline read for the picker archive filter");
  }
  return value;
}

/**
 * DSH 0.4.0-alpha.2 replaced the unary `session/search` with this stream:
 * `matches` batches followed by one `done` frame. Collect the batches, and
 * fall back to a title-substring filter when the host has no search index
 * (`available: false`), lacks the method, or cannot finish the stream.
 */
function streamSearchMatches(
  wire: DshWire,
  query: string,
  timeoutMs = 10_000,
): Promise<{
  available: boolean;
  items: Array<{ sessionId: string; snippet?: string }>;
}> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let handle: StreamHandle | undefined;
    let available = false;
    let sawDone = false;
    const items: Array<{ sessionId: string; snippet?: string }> = [];
    const finish = (error?: DshError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      handle?.cancel();
      if (error !== undefined) reject(error);
      else if (!sawDone) {
        reject(new DshError("session/searchStream ended without a done frame", "SEARCH_INCOMPLETE"));
      } else resolve({ available, items });
    };
    const timer = setTimeout(() => {
      finish(new DshError("session/searchStream did not finish in time", "SEARCH_TIMEOUT"));
    }, timeoutMs);
    timer.unref?.();
    handle = wire.open(
      "session/searchStream",
      { request: { query } },
      {
        item: (value) => {
          if (typeof value !== "object" || value === null) return;
          const frame = value as { type?: unknown; items?: unknown; available?: unknown };
          if (frame.type === "matches" && Array.isArray(frame.items)) {
            for (const item of frame.items) {
              if (typeof item !== "object" || item === null) continue;
              const hit = item as { sessionId?: unknown; snippet?: unknown };
              if (typeof hit.sessionId !== "string") continue;
              items.push({
                sessionId: hit.sessionId,
                ...(typeof hit.snippet === "string" ? { snippet: hit.snippet } : {}),
              });
            }
          } else if (frame.type === "done") {
            sawDone = true;
            available = frame.available === true;
            finish();
          }
        },
        end: () => finish(),
        error: (error) => {
          finish(new DshError(error.message, error.code));
        },
      },
    );
    // A very fast host may complete before open() returns the handle.
    if (settled) handle.cancel();
  });
}

/**
 * PC-01 query path. DSH's `session/searchStream` matches message content; a
 * host without an index reports `available: false`, and an older host lacks
 * the method. Both degrade to a title-substring filter over the listed rows —
 * loudly, on every failure.
 */
async function searchSummaries(
  wire: DshWire,
  summaries: ReturnType<typeof summarizeRow>[],
  rows: Array<Record<string, unknown>>,
  query: string,
): Promise<ReturnType<typeof summarizeRow>[]> {
  let search: Awaited<ReturnType<typeof streamSearchMatches>>;
  try {
    search = await streamSearchMatches(wire, query);
  } catch (error) {
    console.warn(
      `[dsh-web] session/searchStream refused (${asError(error).code ?? "error"}); ` +
        `falling back to title match: ${asError(error).message}`,
    );
    search = { available: false, items: [] };
  }
  if (search.available) {
    const byId = new Map(rows.map((row) => [row.sessionId as string, row]));
    const matched: ReturnType<typeof summarizeRow>[] = [];
    for (const item of search.items) {
      const row = byId.get(item.sessionId);
      if (row === undefined) continue; // archived, cwd-less or unknown: not offered
      matched.push(
        summarizeRow(row, typeof item.snippet === "string" ? item.snippet : undefined),
      );
    }
    return matched;
  }
  const needle = query.toLowerCase();
  return summaries.filter(
    (summary) => summary.title !== undefined && summary.title.toLowerCase().includes(needle),
  );
}

function emptyCatalog(): ProviderCatalog {
  return { models: [], modes: [], thinkingOptions: [] };
}



function asError(error: unknown): { message: string; code?: string } {
  if (error instanceof DshError) return { message: error.message, code: error.code };
  return { message: error instanceof Error ? error.message : String(error) };
}

async function runVersion(launch: ProviderLaunch, dataDir?: string): Promise<void> {
  await execCommand(launch.command, [...launch.args, "--version"], {
    env: withPluginDataDir(launch.env, dataDir),
    timeout: 10_000,
  });
}
