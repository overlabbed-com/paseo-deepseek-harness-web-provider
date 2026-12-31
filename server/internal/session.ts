import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { toHostMcpServers } from "./paseo-mcp.js";
import type { UsageRow } from "./usage-log.js";
import {
  foldSessionStats,
  type SessionStatsState,
} from "./folds/session-stats.js";
import type {
  ProviderCommand,
  ProviderContent,
  ProviderPermissionResponse,
  ProviderConfigChanges,
  ProviderError,
  ProviderEvent,
  ProviderOptionControl,
  ProviderPersistence,
  ProviderPrompt,
  ProviderSessionConfig,
  ProviderTimelineItem,
  ProviderToolCallDetail,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import {
  PLAN_MODE_ID,
  PLAN_SETTING_ID,
  modesFromPresets,
  parseModelId,
  presetLabelFromHost,
  presetRosterFromHost,
  type CatalogValue,
  type PresetEntry,
} from "./catalog.js";
import { encodeContent } from "./prompt.js";
import {
  buildPermissionAcknowledgementRequest,
  permissionNeedsAcknowledgement,
  type PermissionOption,
} from "./permission-ack.js";
import { AssistantStreamFold } from "./assistant-stream.js";
import { actionCardFrameIssue } from "./frames.js";
import { appendBoundedTail, followJob, isJobRow, jobRows, type JobRow } from "./jobs.js";
import {
  actionCardItem,
  assistantMessageItem,
  forgeBindingItemId,
  forgeProjectionItem,
  forgeRecordItem,
  imageAttachmentBlocks,
  reasoningItem,
  toolCallItem,
  toolImageItem,
  toolResultItem,
  userMessageItem,
  type Json,
  type ToolCallItem,
  type ToolRecord,
} from "./timeline.js";
import {
  DshError,
  type DshFailure,
  type DshResult,
  type DshWire,
  type StreamHandle,
} from "./wire.js";

/**
 * One Paseo session backed by one DSH session in the owned `dsh web` host.
 *
 * The host is the same one the DSH browser client drives, so everything native
 * lives here: the command plane (`commands/list` → Paseo's composer,
 * `commands/execute` → real `/goal` and `/plan`), the goal and plan
 * projections, and the durable session log.
 */

/**
 * The persistence shape this provider mints and adopts: the DSH session id is
 * the only durable handle. Exported so archive/unarchive can read the same
 * handle out of a Paseo persistence object.
 */
export const persistenceSchema = z
  .object({ version: z.literal(1), data: z.object({ sessionId: z.string().min(1) }).strict() })
  .strict();

interface SessionEvent {
  type: string;
  seq: number;
  time: number;
  data?: Record<string, unknown>;
}

interface SnapshotProjections {
  values?: {
    title?: string | null;
    /** The child's own descriptor identity; wire view of the `subagent` projection. */
    subagent?: { mode?: string; label?: string; seq?: number } | null;
    /** The child's durable turn timing; absent on ordinary sessions. */
    subagentTiming?: {
      settledMs?: number;
      active?: { since?: number; through?: number } | null;
      lastTurnCompleted?: boolean;
      lastTurnEndedAt?: number;
    } | null;
    /** DSH's durable turn boundary; tells a snapshot whether a turn is still open. */
    turnBoundary?: { openTurnStartSeq?: number | null; lastTurn?: number } | null;
    agentPreset?: string | null;
    sessionListMetadata?: { blank?: boolean; lastPromptAt?: number | null };
    imageLimits?: {
      maxImageBytes?: number;
      maxImagesPerMessage?: number;
      maxMessageImageBytes?: number;
      /** Upload-admission-only: not derivable from base64 without a decode. */
      maxImagePixels?: number;
      maxImageDimension?: number;
      mediaTypes?: string[];
    };
    plan?: { active?: boolean; pending?: boolean };
    permissions?: { currentValue?: string };
    modelSelection?: {
      lastUsed?: { provider?: string; model?: string; reasoningEffort?: string } | null;
      next?: { provider?: string; model?: string; reasoningEffort?: string } | null;
    };
    goal?: {
      goal?: { objective?: string; phase?: string; roundsStarted?: number };
    } | null;
    /**
     * D-14: DSH's own token accounting (dsh-token-meter / dsh-session-stats in
     * 0.2.2-rc.3). tokenUsage folds per-(turn,step) usage buckets into whole-log
     * totals; sessionStats folds turn/step counts and wall times. Adopted
     * verbatim — the provider computes no figures of its own.
     */
    tokenUsage?: TokenBuckets;
    sessionStats?: DshSessionStats;
    contextPressure?: { pressureTokens?: number; projectedTokens?: number; contextWindow?: number };
    /** PC-05/D-05: the Team selection (agentTeams service) — absent when the host composes none. */
    agentTeam?: { enabled?: boolean } | null;
    /** PC-05/D-05: direct DSH children in parent catalog event order (snapshot recovery). */
    subagentCatalog?: Array<{
      id?: unknown;
      mode?: unknown;
      label?: unknown;
      name?: unknown;
    }>;
    /**
     * PC-10/D-16/C-03: the actionCards projection (dsh-action-cards, 0.2.2-rc.3)
     * — proposals and decisions keyed by the `propose_action` call id.
     */
    actionCards?: {
      proposals?: Record<string, unknown>;
      decisions?: Record<string, unknown>;
    } | null;
    /**
     * D-23d fallback: the forge-session bindings projection
     * (dsh-experimental-forge-session 0.2.2-rc.3). The snapshot carries the
     * host state ({bindings: [...]}) while wire projection frames carry the
     * bare-array view; both rows are {url, origin, dismissed}.
     */
    forgeChangeRequests?: unknown;
  };
}

interface FollowSnapshot {
  type: "snapshot";
  header?: { id?: string; cwd?: string };
  cursor?: number;
  records?: Array<{ type: string; event?: SessionEvent }>;
  projections?: SnapshotProjections;
  /** Present on reconnect while an assistant attempt is still live (0.2.2+). */
  assistantStream?: {
    activeAttempt?: {
      attemptId?: unknown;
      startedAfterSeq?: unknown;
      turn?: unknown;
      nextIndex?: unknown;
      stream?: unknown;
    };
  };
}

interface SessionOptions {
  id: string;
  config: ProviderSessionConfig;
  wire: DshWire;
  capabilities: readonly string[];
  catalog: () => CatalogValue | null;
  emit: (event: ProviderEvent) => void;
  onClosed: () => void;
  /** Answer a `$events` waterfall (the host's human-interaction channel). */
  answerWaterfall: (eventId: string, outcome: Json) => Promise<DshResult>;
  /** Best-effort per-turn usage log (see usage-log.ts); absent in most tests. */
  usageSink?: (sessionId: string, row: UsageRow) => void;
  /**
   * PC-05/D-05: when set, this Session mirrors an existing DSH child session
   * (a subagent) instead of creating one; `session.opened` carries the parent
   * linkage Paseo's daemon needs to adopt it as a subsession.
   */
  subagent?: {
    dshSessionId: string;
    /** Direct parent in the provider session-ID namespace (Paseo's contract). */
    parentSessionId: string;
    /**
     * The parent's DSH session id: half of the durable subagent address the
     * host demands for any child whose header says origin:"subagent" (a
     * plain {kind:"session"} address is refused with session/agent-busy).
     */
    dshParentSessionId: string;
    /** The child's catalog mode on the subagent address; "unknown" always validates. */
    dshMode?: "one-shot" | "continuable" | "unknown";
    /** The parent timeline's tool_call item id (detail.type "sub_agent"). */
    toolCallId?: string;
    /** Raw catalog task label; absent on historical entries. */
    catalogLabel?: string;
    /** Raw DSH child name; may be auto-generated (`agent-N`) or absent. */
    name?: string;
  };
  /** One `subagent/catalog` child (parent log event or parent snapshot projection). */
  adoptSubagent?: (entry: SubagentEntry) => void;
  /** The child's `subagentTiming` projection cut (settled active-turn time). */
  subagentSettled?: (timing: {
    settledMs?: unknown;
    lastTurnCompleted?: unknown;
    active?: unknown;
  }) => void;
}

/** One direct DSH child session, in the shapes `subagent/catalog` and the parent's `subagentCatalog` projection carry. */
export interface SubagentEntry {
  childId: string;
  mode?: string;
  label?: string;
  name?: string;
}

export interface SubagentDisplayIdentityInput {
  catalogLabel?: unknown;
  catalogName?: unknown;
  snapshotTitle?: unknown;
  descriptorLabel?: unknown;
  childId: string;
}

export interface SubagentDisplayIdentity {
  description: string;
  title?: string;
}

/**
 * Paseo rejects empty labels and its `new agent` placeholder as unnamed. Mirror
 * that rule so an adopted child always clears the Subagents track loading state.
 */
function usableDisplayLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "new agent") return undefined;
  return trimmed;
}

/**
 * Resolve a DSH child's Paseo display identity. Durable task labels outrank a
 * snapshot title because DSH titles include auto-generated and fork-inherited
 * values that do not identify the child's task.
 */
export function resolveSubagentDisplayIdentity(
  input: SubagentDisplayIdentityInput,
): SubagentDisplayIdentity {
  const childId = usableDisplayLabel(input.childId) ?? input.childId;
  const description =
    usableDisplayLabel(input.catalogLabel) ??
    usableDisplayLabel(input.descriptorLabel) ??
    usableDisplayLabel(input.snapshotTitle) ??
    usableDisplayLabel(input.catalogName) ??
    childId;
  const name = usableDisplayLabel(input.catalogName);
  return {
    description,
    ...(name !== undefined && name !== description ? { title: name } : {}),
  };
}

/** One host question call waiting for a human answer. */
interface PendingQuestion {
  permissionId: string;
  eventId: string;
  questions: Array<{
    id: string;
    question: string;
    header?: string;
    detail?: string;
    options?: Array<{ label: string; description?: string }>;
    multiSelect?: boolean;
  }>;
}

const SNAPSHOT_TIMEOUT_MS = 30_000;
/** The Paseo settings id for DSH's permission preset. */
const PERMISSION_SETTING_ID = "permission_preset";
/** The Paseo settings id for DSH's Agent Teams dropdown (D-23a, agentTeams/setEnabled). */
const AGENT_TEAM_SETTING_ID = "agent_team";
/** The dropdown sends "on"/"off"; earlier callers sent the underlying boolean. */
function teamSelection(value: unknown): boolean | undefined {
  if (value === "on" || value === true) return true;
  if (value === "off" || value === false) return false;
  return undefined;
}
/**
 * The three options a Paseo session can change while it is open. DSH boot
 * options (`profile`, `patch`, `isolate`) also ride `providerOptions`, but
 * they are read once by `optionsOf` and are not session settings.
 */
const LIVE_SETTING_IDS = [
  PLAN_SETTING_ID,
  PERMISSION_SETTING_ID,
  AGENT_TEAM_SETTING_ID,
] as const;

/**
 * The session-scoped options carried by an open request's two option
 * channels. Paseo currently sends the same map as `providerOptions` and as
 * the deprecated `settings` alias; take either, with the current name
 * winning. An explicit `mode: "plan"` is authoritative over a stale
 * `plan_mode` option remembered by the draft: the mode's own path applies it.
 * In the other direction a `plan_mode` option stays authoritative while mode
 * names a preset: Paseo's draft Plan-mode toggle changes only the option and
 * leaves the preset mode field at `standard`, so `plan_mode: true` there is
 * the user's Plan selection, not a conflict.
 */
function initialSessionSettings(
  config: Pick<ProviderSessionConfig, "settings" | "providerOptions" | "mode">,
): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  for (const key of LIVE_SETTING_IDS) {
    const fromProvider =
      config.providerOptions !== undefined && Object.hasOwn(config.providerOptions, key)
        ? config.providerOptions[key]
        : undefined;
    const value =
      fromProvider !== undefined ? fromProvider : config.settings?.[key];
    if (value !== undefined) settings[key] = value;
  }
  if (config.mode === PLAN_MODE_ID) delete settings[PLAN_SETTING_ID];
  return settings;
}
const INTERRUPT_SETTLE_MS = 10_000;
/** Capped exponential backoff for streams that fail for a non-transient reason. */
const STREAM_RETRY_BASE_MS = 1_000;
const STREAM_RETRY_MAX_MS = 30_000;
const STREAM_RETRY_MAX_ATTEMPTS = 5;
/**
 * Refusal codes that mean the host genuinely does not know a persisted session.
 * Any other failure of `session/state` (timeout, carrier error, 5xx) is
 * transient and must fail the open, never fall through to `session/create`
 * under the same id: that can replace the saved conversation the user asked
 * to reopen with an empty one.
 */
const RESUME_NOT_FOUND_CODES = new Set([
  "session/unknown",
  "session/not-found",
  "session-not-found",
]);
/**
 * Commands Paseo cannot present as a result (a ZIP download); the host still
 * lists them. D-12 measured the hiding reason against the installed 0.2.2-rc.3
 * host and it still holds: `/export`'s handler returns only "Session log
 * download requested." (dsh-session-log-export lib/index.js L855-883) — the ZIP
 * itself rides an authenticated GET /api/session.export route that only the
 * DSH web client renders as a download. Un-hiding would advertise a command
 * whose entire effect Paseo cannot deliver.
 */
const HIDDEN_COMMANDS = new Set(["export"]);

/**
 * The optional endpoints a session probes at open (S-04). Each may vanish in
 * a host update without the session failing; every outcome is collected here
 * so no degradation is silent.
 */
const OPTIONAL_ENDPOINTS = [
  "commands/list",
  "skills/list",
  "agentPresets/list",
  "permissionPresets/catalog",
  "fileUploads/upload",
] as const;

type CapabilityStatus = "ok" | "method-unavailable" | "error" | "unprobed";

/**
 * D-08/C-01: the host's durable goal snapshot (dsh-goal GoalSnapshot,
 * 0.2.2-rc.3 `dsh-api-session-controller/lib/typert.host.js:269-277`), adopted
 * verbatim — the provider derives nothing.
 */
interface GoalSnapshot {
  objective: string;
  phase: "active" | "paused" | "blocked" | "complete";
  blockedReason?: { code: string; message: string };
  maxGoalRounds: number;
  id: string;
  revision: number;
}

/** The `goal` projection value: the snapshot plus its counters, or the clear tombstone. */
interface GoalProjection {
  goal: GoalSnapshot | null;
  roundsStarted: number;
  createdAt?: number;
  updatedAt?: number;
}

/** The wire view the mutating goals/* verbs return (dsh-goal GoalView). */
type GoalView = GoalSnapshot & {
  roundsStarted: number;
  createdAt?: number;
  updatedAt?: number;
  activation?: "armed" | "disarmed";
};

function parseGoalSnapshot(value: unknown): GoalSnapshot | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.objective !== "string" ||
    typeof raw.phase !== "string" ||
    typeof raw.id !== "string" ||
    typeof raw.revision !== "number" ||
    typeof raw.maxGoalRounds !== "number"
  ) {
    return undefined;
  }
  const blockedReason =
    typeof raw.blockedReason === "object" &&
    raw.blockedReason !== null &&
    typeof (raw.blockedReason as { code?: unknown }).code === "string" &&
    typeof (raw.blockedReason as { message?: unknown }).message === "string"
      ? {
          code: (raw.blockedReason as { code: string }).code,
          message: (raw.blockedReason as { message: string }).message,
        }
      : undefined;
  return {
    objective: raw.objective,
    phase: raw.phase as GoalSnapshot["phase"],
    ...(blockedReason === undefined ? {} : { blockedReason }),
    maxGoalRounds: raw.maxGoalRounds,
    id: raw.id,
    revision: raw.revision,
  };
}

function parseGoalProjection(value: unknown): GoalProjection | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.goal === null) {
    return {
      goal: null,
      roundsStarted: typeof raw.roundsStarted === "number" ? raw.roundsStarted : 0,
      ...(typeof raw.updatedAt === "number" ? { updatedAt: raw.updatedAt } : {}),
    };
  }
  const goal = parseGoalSnapshot(raw.goal);
  if (goal === undefined) return undefined;
  return {
    goal,
    roundsStarted: typeof raw.roundsStarted === "number" ? raw.roundsStarted : 0,
    ...(typeof raw.createdAt === "number" ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.updatedAt === "number" ? { updatedAt: raw.updatedAt } : {}),
  };
}

function goalProjectionOfView(view: GoalView): GoalProjection {
  return {
    goal: {
      objective: view.objective,
      phase: view.phase,
      ...(view.blockedReason === undefined ? {} : { blockedReason: view.blockedReason }),
      maxGoalRounds: view.maxGoalRounds,
      id: view.id,
      revision: view.revision,
    },
    roundsStarted: view.roundsStarted,
    ...(view.createdAt === undefined ? {} : { createdAt: view.createdAt }),
    ...(view.updatedAt === undefined ? {} : { updatedAt: view.updatedAt }),
  };
}

/** One human-readable line that carries the goal state (phase, objective, rounds). */
function goalMessage(operation: string, projection: GoalProjection): string {
  const goal = projection.goal;
  if (operation === "clear" || goal === null) return "Goal cleared";
  const rounds = `rounds ${String(projection.roundsStarted)}/${String(goal.maxGoalRounds)}`;
  const blocker =
    goal.phase === "blocked" && goal.blockedReason !== undefined
      ? ` — ${goal.blockedReason.code}: ${goal.blockedReason.message}`
      : "";
  // The verbs read the way the host's own /goal command renders them
  // (dsh-command-goal renderGoal); the wire operation is the stem.
  const labels: Record<string, string> = {
    show: "Goal",
    create: "Goal created",
    edit: "Goal updated",
    pause: "Goal paused",
    resume: "Goal resumed",
    complete: "Goal complete",
    block: "Goal blocked",
  };
  return `${labels[operation] ?? `Goal ${operation}`} — ${goal.phase}: "${goal.objective}" (${rounds})${blocker}`;
}

function describeGoalError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Session {
  private readonly options: SessionOptions;
  private config: ProviderSessionConfig;
  private nativeId: string;
  private follow: StreamHandle | null = null;
  /**
   * Issue-class fix (2026-11-25): the live projection channel. DSH 0.2.2-rc.5's
   * session/follow carries no projection frames (frame union is snapshot |
   * event | assistant-stream); the host publishes whole-value projection
   * updates on the dedicated `session/observeProjections` stream instead —
   * `{type:'ready'}` then `{type:'projection', seq, changes:[{key, val}]}`.
   * Opened after the follow snapshot baseline is adopted; reopens with the mux.
   */
  private projections: StreamHandle | null = null;
  /** The last subagentTiming view this session surfaced, keyed on the fields
   * the parent card renders — `active.through` moves on every child event and
   * must not re-render the card. */
  private lastSubagentTiming: string | undefined;
  /** Last lifecycle state announced to Paseo for a mirrored subagent child. */
  private subagentAnnouncedState: "running" | "completed" | "failed" | "canceled" = "running";
  /** Turn id of the child `session.turn` started event Paseo still holds open. */
  private subagentOpenTurnId: string | undefined;
  /** Last terminal child turn state, used when timing carries only the boolean. */
  private lastSubagentTurnEndState: "completed" | "failed" | "canceled" | undefined;
  /** One-shot log gate: the first projection frame's keys, then quiet. */
  private sawProjectionFrame = false;
  /** Downgraded (2026-11-25, diagnosis done): the per-session open and
   * first-frame lines are debug-only; the error line stays unconditional —
   * it is the one that caught nothing when it was missing. */
  private readonly debugProjectionStream =
    process.env.DSH_WEB_DEBUG_PROJECTION_STREAM === "1";
  /**
   * sessionStats fold state (audit fix 2026-11-25): the projection rides
   * durable events on the follow stream, and the per-turn usage-log row needs
   * same-stream ordering with `turn/end` — so this folds the host's own
   * semantics from live events instead of waiting for a projection frame that
   * never comes. Seeded from the follow-open snapshot baseline; replay is
   * skipped (the baseline already carries the replayed history).
   */
  private statsFold: SessionStatsState | undefined;
  private opened = false;
  private closed = false;
  private replayDone = false;
  /**
   * D-23d fallback: binding urls a `plugin:forge-session/binding` record event
   * covered, trailing slash normalized (the record schema and the projection's
   * URL parser disagree on it).
   */
  private forgeRecordUrls = new Set<string>();
  /** D-23d fallback: binding urls already surfaced from the projection. */
  private forgeFallbackUrls = new Set<string>();
  /**
   * D-23a follow-up: team state already surfaced, so re-snapshots of the same
   * member/task/message do not re-notify. Keys: `member:<id>:<phase>`,
   * `task:<id>:<revision>`, `message:<id>`.
   */
  private teamSurfaced = new Set<string>();
  private planActive = false;

  /** The DSH session id this Paseo session drives (waterfall routing). */
  get dshSessionId(): string | undefined {
    return this.nativeId;
  }

  private presets: PresetEntry[] = [];
  /** Hidden/legacy preset metadata keyed by the recorded id (DSH 0.4.1 roster). */
  private unavailablePresets: Readonly<Record<string, PresetEntry>> = {};
  /** True once agentPresets/list succeeded for this open (the filtered roster is known). */
  private presetsAvailable = false;
  private currentPreset: string | undefined;
  /** agentPresets/label results cached per session for recorded presets absent from the filtered roster. */
  private readonly presetLabelCache = new Map<string, PresetEntry>();
  private readonly presetLabelInFlight = new Set<string>();
  /** Set only when an existing ordinary Session was adopted via a successful session/state. */
  private adoptedState: unknown;
  private adoptedExisting = false;
  private resumeQueueCalled = false;
  /** The host's attachment limits, reported on the follow snapshot (0.2.2+). */
  private imageLimits:
    | {
        maxImageBytes?: number;
        maxImagesPerMessage?: number;
        maxMessageImageBytes?: number;
        maxImagePixels?: number;
        maxImageDimension?: number;
        mediaTypes?: string[];
      }
    | undefined;
  private permissionPreset: string | undefined;
  /** The host's own default preset; Paseo's `null` option reset returns here. */
  private permissionDefaultPreset: string | undefined;
  private permissionOptions: PermissionOption[] = [];
  /**
   * One-shot prefix for a Flowly-managed session: the flowly skill text plus
   * the session context path, prepended to the session's first message
   * prompt. Flowly injects the paths as session env (agent.session_open);
   * Paseo delivers them in config.env — a channel the CLI-based providers
   * never read, so the provider consumes it here instead.
   */
  /** Standing instructions carried into the first prompt (PC-11 prepend channel). */
  private systemPromptPrefix: string | undefined;
  /**
   * The same standing instructions retained for timeline projection. The send
   * path clears systemPromptPrefix after the first prompt; the first user/message
   * event arrives later (and replays on reopen), so hiding the synthetic prefix
   * from the Paseo transcript needs a copy that outlives the one-shot send.
   */
  private injectedSystemPrompt: string | undefined;
  private flowlyPrefix: string | undefined;
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  /** Pending `approval/request` waterfalls (tool approvals), keyed by Paseo permission id. */
  private readonly pendingApprovals = new Map<
    string,
    { permissionId: string; eventId: string }
  >();
  /**
   * Provider-owned risk acknowledgements for confirmation-gated permission
   * presets. Paseo's answer never goes to the DSH host on its own: an Allow
   * applies the preset after the configure request has already settled, and a
   * late Allow after cancellation finds no entry here and writes nothing.
   */
  private readonly pendingAcknowledgements = new Map<
    string,
    { preset: string; option: PermissionOption }
  >();
  /** Serials allowed acknowledgements in answer order after configure settled. */
  private acknowledgementApplyTail: Promise<void> = Promise.resolve();
  /**
   * A clearPendingPermissions prompt arrived while a configure was queued
   * behind other session work, before it could raise its card. The next
   * acknowledgement request declines immediately instead of showing a card the
   * prompt already superseded.
   */
  private clearAcknowledgementDeferred = false;
  /**
   * S-04: every optional endpoint's outcome for this session, collected in
   * one place and summarized on one log line. `unprobed` endpoints (only
   * fileUploads/upload — probing it would stage a real file) record their
   * outcome at first use.
   */
  private readonly capabilityOutcomes = new Map<string, CapabilityStatus>(
    OPTIONAL_ENDPOINTS.map((endpoint) => [endpoint, "unprobed"]),
  );
  /** Skills the host resolves from a `/name` token in a user message. */
  private readonly skillNames = new Set<string>();
  /** DSH fixes the agent preset at the first turn; until then it can be selected. */
  private blank = true;
  private selectedModel: string | undefined;
  private thinkingOption: string | undefined;
  /** D-10: the DSH session title, from the snapshot projection and session/title events. */
  private title: string | undefined;
  /** D-13 conversation-compaction state by compactionId (start → summary → end). */
  private readonly compactions = new Map<string, { summarized: boolean; completed: boolean }>();
  /**
   * D-14: DSH's own accounting, adopted verbatim from the `tokenUsage`,
   * `sessionStats`, and `contextPressure` projections (follow snapshot and
   * projection frames) and folded live from the settlements the follow stream
   * already delivers (DSH 0.2.2-rc.5 sends no projection frames on
   * session/follow — the frame union is snapshot | event | assistant-stream).
   * The provider derives nothing: emission maps DSH's totals onto Paseo's
   * three token fields, and the per-turn usage log writes deltas of the same
   * totals plus sessionStats verbatim.
   */
  private tokenUsage: TokenBuckets | undefined;
  private sessionStats: DshSessionStats | undefined;
  /** DSH's prompt-side pressure of the newest request (contextPressure). */
  private pressureTokens: number | undefined;
  private lastEmittedUsage: string | undefined;
  /** dsh-token-meter's fold slot: the newest settled (turn, step) and its
   * buckets, so a revised settlement replaces instead of stacks
   * (usage-projection.ts addReplacing). */
  private usageSlot: { turn: number; step: number; buckets: TokenBuckets } | null = null;
  private commands: ProviderCommand[] = [];
  private readonly tools = new Map<string, ToolRecord>();
  /** PC-05/D-05: the parent-side sub_agent card per adopted child, by child DSH id. */
  private readonly subagentItems = new Map<string, ToolCallItem>();
  /**
   * PC-10/D-16/C-03: the serialized action-card item data per call id, so a
   * repeated projection (whole-value frames, snapshot re-adopt) only upserts
   * items whose content actually changed.
   */
  private readonly actionCards = new Map<string, string>();
  /** PC-18: card keys whose projection has already failed the declared frame. */
  private readonly cardDriftWarned = new Set<string>();
  /**
   * D-03: the session-level background-job surface. `jobCards` holds the
   * timeline card per registry job id; `jobOutput` the text `job/follow`
   * accumulated for a live job, used as the settled card's detail when the
   * settled event carries no terminal reason. Jobs are timeline-only: no
   * permission plane, so no per-job notifications (measured firehose
   * 2026-11-18 — see the comment in projectJobRegistered).
   */
  private readonly jobCards = new Map<string, ToolRecord>();
  private readonly jobOutput = new Map<string, string>();
  /** D-23a: the Team selection; undefined = the host publishes no agentTeam projection. */
  private teamEnabled: boolean | undefined;
  /**
   * D-08/C-01: the session's goal, folded from the `goal` projection (snapshot,
   * projection frames) and `goal/change` events. `undefined` = the host has
   * published no goal state yet; `goal: null` is the clear tombstone.
   */
  private goal: GoalProjection | undefined;
  /** Turn ids minted at prompt admission, adopted by the next `turn/start`. */
  private readonly pendingTurns: string[] = [];
  private currentTurn: {
    id: string;
    dshTurn: number;
    /** DSH tokenUsage totals captured at turn start; the usage log row is the delta. */
    startTotals: TokenBuckets | undefined;
    startedAt: string;
  } | null = null;
  private snapshotWaiters: Array<{
    resolve: (snapshot: FollowSnapshot) => void;
    reject: (error: Error) => void;
  }> = [];
  /**
   * Finding 6: from the start of the open handshake's follow stream until
   * `open()` has replayed its snapshot, live frames are queued here in arrival
   * order. The snapshot is a point-in-time baseline; a live turn/end processed
   * before its history is replayed would see no current turn and be dropped,
   * after which replay would resurrect a turn whose end already arrived.
   */
  private followBuffering = false;
  private readonly bufferedFollowFrames: unknown[] = [];
  private interruptTimer: NodeJS.Timeout | undefined;
  /**
   * D-01: the client-side fold joining assistant-stream frames onto the
   * timeline (see assistant-stream.ts). The flag is requested on every follow;
   * `assistantStreamWanted` latches off if a host rejects the open outright.
   */
  private readonly streamFold = new AssistantStreamFold();
  private assistantStreamWanted = true;
  /** Consecutive non-transient follow/projection failures and their retry timers. */
  private followRetryAttempt = 0;
  private followRetryTimer: NodeJS.Timeout | undefined;
  private projectionRetryAttempt = 0;
  private projectionRetryTimer: NodeJS.Timeout | undefined;

  constructor(options: SessionOptions) {
    this.options = options;
    this.config = { ...options.config };
    this.nativeId = "";
  }

  get id(): string {
    return this.options.id;
  }

  get persistence(): ProviderPersistence {
    return { version: 1, data: { sessionId: this.nativeId } };
  }

  /** Open or resume the DSH session and finish Paseo's fixed open sequence. */
  async open(
    requestId: string,
    persistence: ProviderPersistence | undefined,
    history: "replay" | "skip",
  ): Promise<void> {
    const adopted =
      persistence === undefined ? undefined : persistenceSchema.parse(persistence).data.sessionId;
    // Refresh the per-session label cache on every open; labels are re-read
    // for a recorded preset missing from the filtered roster.
    this.presetLabelCache.clear();
    this.presetLabelInFlight.clear();
    this.adoptedState = undefined;
    this.adoptedExisting = false;
    this.resumeQueueCalled = false;
    let nativeId: string | undefined;
    let preset: unknown;
    // D-11: true when this open mints a session (create path), so Paseo's title
    // may be applied; an adopted session keeps the host's own title projection.
    let createdFresh = false;
    if (this.options.subagent !== undefined) {
      // PC-05/D-05: a subsession mirrors an existing DSH child; there is
      // nothing to create and nothing for the user to persist.
      nativeId = this.options.subagent.dshSessionId;
    } else if (adopted !== undefined) {
      // A named session with history is not "reusable", so session/create would
      // mint a replacement. The host addresses persisted sessions by id across
      // restarts — state and prompt warm them from disk — so adopt the id and
      // let the follow stream serve its history.
      const state = await this.options.wire.call("session/state", {
        request: { sessionId: adopted },
      });
      if (state.ok) {
        nativeId = adopted;
        this.adoptedState = state.value;
        this.adoptedExisting = true;
      } else if (RESUME_NOT_FOUND_CODES.has(state.error.code)) {
        console.warn(
          `[dsh-web] session ${adopted} is unknown to the host (${state.error.code}); opening a fresh session`,
        );
      } else {
        throw new DshError(
          `dsh could not check the saved session ${adopted}: ${state.error.message}`,
          state.error.code,
        );
      }
    }
    if (nativeId === undefined) {
      createdFresh = true;
      // Paseo hands every provider the servers the daemon wants this Session to have,
      // including the per-agent `paseo` tool server that carries the agent identity and
      // its bearer token. The host's json-source codec strips unknown keys today, so
      // this rides along inert and begins mounting the day the host reads the field —
      // the shape (name, stdio without `type`, `{name,value}` pairs) is the ACP bridge's.
      const sessionMcpServers = toHostMcpServers(this.config.mcpServers);
      if (sessionMcpServers !== undefined) {
        // Names only: header values carry the daemon's bearer token.
        console.log(
          `[dsh-web] carrying ${String(sessionMcpServers.length)} MCP server(s) into session/create: ${sessionMcpServers
            .map((server) => server.name)
            .join(", ")}`,
        );
      }
      const created = await this.options.wire.call("session/create", {
        request: {
          cwd: this.config.cwd,
          ...(adopted === undefined ? {} : { sessionId: adopted }),
          // Plan is not a preset: a plan-mode session opens on the host's default
          // preset and the plan switch is applied below, before the first turn.
          ...(this.config.mode === undefined || this.config.mode === PLAN_MODE_ID
            ? {}
            : { agentPreset: this.config.mode }),
          // S-01 (measured 2026-11-15, live probe against 0.2.2-rc.3): the
          // session/create schema carries only workspaceId|cwd, sessionId,
          // agentPreset — no env — and the handler reads only those fields, so
          // env is silently dropped. The probe observed a tool environment
          // without the sentinel (`server/live-env-probe.test.ts`). The
          // provider's own consumers (FLOWLY_*) read config.env here, client
          // side, so nothing else depends on the host receiving it. Do not
          // send it: an unvalidated extra field advertises a channel that
          // does not exist. Re-add only if a DSH release documents env.
          //
          // S-01's rule is amended for `mcpServers` alone, deliberately: the
          // route's json-source codec strips unknown keys (non-strict zod, so the
          // request cannot fail), which makes sending it inert rather than
          // misleading, and the host change that reads it is in flight upstream.
          // Carrying it now removes a second client release from the path.
          ...(sessionMcpServers === undefined ? {} : { mcpServers: sessionMcpServers }),
        },
      });
      if (!created.ok) throw new DshError(created.error.message, created.error.code);
      const value = created.value as { sessionId?: unknown; agentPreset?: unknown };
      if (typeof value.sessionId !== "string" || value.sessionId === "") {
        throw new DshError("dsh did not name the created Session", "SESSION_UNNAMED");
      }
      nativeId = value.sessionId;
      if (typeof value.agentPreset === "string") preset = value.agentPreset;
    }
    this.nativeId = nativeId;
    if (typeof preset === "string") this.currentPreset = preset;
    this.noticeUnappliedConfig();
    await this.loadFlowlyPrefix();
    // D-10: the follow snapshot lands before `session.opened` so a reopened
    // session's title projection rides the opened event. The open flow already
    // awaited the snapshot; Paseo keys its UI on session.ready, not on opened.
    this.followBuffering = true;
    const snapshot = await this.startFollow();
    if (this.options.subagent !== undefined) {
      // PC-05/D-05: the child announces its parent linkage BEFORE adopting its
      // own children — Paseo's daemon registers a subsession on its
      // `session.opened`, so a grandchild's opened must not outrun its parent's.
      const subagent = this.options.subagent;
      const identity = resolveSubagentDisplayIdentity({
        catalogLabel: subagent.catalogLabel,
        catalogName: subagent.name,
        snapshotTitle: snapshot.projections?.values?.title,
        descriptorLabel: snapshot.projections?.values?.subagent?.label,
        childId: subagent.dshSessionId,
      });
      this.options.emit({
        type: "session.opened",
        sessionId: this.options.id,
        parentSessionId: subagent.parentSessionId,
        ...(subagent.toolCallId === undefined ? {} : { toolCallId: subagent.toolCallId }),
        capabilities: this.options.capabilities,
        restoration: "parent",
        cwd: this.config.cwd,
        description: identity.description,
        ...(identity.title === undefined ? {} : { title: identity.title }),
      });
      this.adoptSnapshot(snapshot);
      // The live projection channel opens after the snapshot baseline: a
      // whole-value update must never be overwritten by the older snapshot.
      this.openProjectionStream();
      if (history === "replay") this.replay(snapshot);
      this.replayDone = true;
      this.opened = true;
      this.flushBufferedFollowFrames();
      this.options.emit({ type: "session.ready", sessionId: this.options.id });
      return;
    }
    this.adoptSnapshot(snapshot);
    // The live projection channel opens after the snapshot baseline (same rule
    // as the mirror branch above).
    this.openProjectionStream();
    // D-11: apply Paseo's title through session/rename (measured 2026-11-17,
    // dsh-api-session-controller lib/typert.host.js:2450 — "Rename one Session
    // after explicitly resuming it"). Only a session this open created: an
    // adopted one carries the host's own title projection, which a DSH-side
    // rename may have changed, and clobbering it is not ours to decide. A wire
    // refusal (session/not-found, session/title-invalid,
    // gateway/method-unavailable) throws, so the open surfaces request.failed
    // instead of a session that silently disagrees about its name.
    const requestedTitle = this.config.title?.trim();
    if (
      createdFresh &&
      requestedTitle !== undefined &&
      requestedTitle !== "" &&
      requestedTitle !== this.title
    ) {
      const renamed = await this.options.wire.call("session/rename", {
        request: { sessionId: nativeId, title: requestedTitle },
      });
      if (!renamed.ok) throw new DshError(renamed.error.message, renamed.error.code);
      const accepted = (renamed.value as { title?: unknown } | undefined)?.title;
      if (typeof accepted === "string" && accepted !== "") this.title = accepted;
    }
    this.options.emit({
      type: "session.opened",
      requestId,
      sessionId: this.options.id,
      capabilities: this.options.capabilities,
      restoration: "core",
      persistence: this.config.persist ? this.persistence : undefined,
      cwd: this.config.cwd,
      ...(this.title === undefined ? {} : { title: this.title }),
    });
    await this.loadPresets();
    if (this.config.mode === PLAN_MODE_ID && !this.planActive) {
      await this.runLine("/plan");
      this.setPlan(true, true);
    }
    // Paseo's own model selection has to be pushed here: session/create carries no
    // model field, so without this the session opens on the profile's
    // agent-default-model and runs a different model than Paseo records for the agent
    // (measured 2026-11-29: 41 of 44 live sessions ran a model their agent config did
    // not name). It runs AFTER adoptSnapshot above, because the snapshot adopts the
    // host's own selection and would otherwise overwrite what we just set.
    await this.applyRequestedModel();
    await this.loadPermissionCatalog();
    if (createdFresh) {
      // Paseo's create screen sends the selected Plan mode, Agent teams and
      // Permissions as option values in the new-session request. Apply them
      // before the first config echo; configure is not called for a new agent.
      // A resumed session adopts the host's durable state instead: reapplying
      // stored options could override that snapshot (and replay /plan notices).
      await this.applyCreateRequestSettings();
    }
    this.emitConfig();
    await this.loadCommands();
    this.logCapabilitySummary();
    if (history === "replay") this.replay(snapshot);
    this.replayDone = true;
    this.opened = true;
    this.flushBufferedFollowFrames();
    // D-03: the live-job roster seeds the timeline after replay — jobs the
    // log's registered events did not card (unowned rows) appear here.
    void this.seedJobs();
    this.options.emit({ type: "session.ready", requestId, sessionId: this.options.id });
    await this.maybeResumeQueue();
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    if (this.closed) throw new DshError("DSH session is closed", "SESSION_CLOSED");
    if (prompt.input.type === "command") {
      // D-08/C-01: the goal command plane maps onto the host's goals/* methods
      // directly — the CAS verbs and structured state live on this wire, not in
      // free-text command results.
      if (prompt.input.name === "goal") {
        await this.goalCommand(prompt);
        return;
      }
      // dsh injects a skill when a user message carries a whitespace-bounded
      // `/name`; it has no command surface for skills, so they ride the message
      // path while real commands go to `commands/execute`.
      if (this.skillNames.has(prompt.input.name)) {
        await this.sendMessage({
          ...prompt,
          input: {
            type: "message",
            content: [
              {
                type: "text",
                text: `/${prompt.input.name} ${prompt.input.arguments}`.trim(),
              },
            ],
          },
        });
        return;
      }
      await this.executeCommand(prompt);
      return;
    }
    await this.sendMessage(prompt);
  }

  async configure(changes: ProviderConfigChanges): Promise<void> {
    if (this.closed) throw new DshError("DSH session is closed", "SESSION_CLOSED");
    // Paseo's current SDK names the live option map `providerOptions`; older
    // Paseo sends the deprecated `settings` alias (usually both). Merge them
    // so either channel applies, with the current name winning.
    const settings: Record<string, unknown> = {
      ...(changes.settings ?? {}),
      ...(changes.providerOptions ?? {}),
    };
    if (Object.hasOwn(settings, PERMISSION_SETTING_ID)) {
      const before = JSON.stringify([this.permissionOptions, this.permissionDefaultPreset]);
      // Re-read before validating: a preset can acquire or lose the host's
      // confirmation flag while this session is open, and a live change must
      // decide against the catalog the host serves now.
      await this.loadPermissionCatalog(true);
      if (
        this.opened &&
        before !== JSON.stringify([this.permissionOptions, this.permissionDefaultPreset])
      ) {
        this.emitConfig();
      }
    }
    await this.applySessionSettings(settings, "live");
    if (changes.mode !== undefined && changes.mode !== null) {
      if (changes.mode === PLAN_MODE_ID) {
        // Plan is a switch, not a preset: toggling it must not trip the
        // preset lock (presets fix at the session's first turn).
        if (!this.planActive) {
          await this.runLine("/plan");
          this.setPlan(true, false);
        }
      } else if (this.planActive) {
        // Leaving Plan from the mode picker targets the recorded preset.
        // selectPreset refuses after the first turn, so only call it for a
        // genuinely different preset; the recorded one is just plan off.
        if (changes.mode !== this.currentPreset) await this.selectPreset(changes.mode);
        await this.runLine("/plan off");
        this.setPlan(false, false);
      } else {
        await this.selectPreset(changes.mode);
      }
    }
    await this.applyModelSelection(changes);
    this.emitConfig();
  }

  /**
   * Validate one session-settings patch and map Paseo's `null` reset marker to
   * the provider default for that key. Nothing is written here, so an invalid
   * value cannot leave an earlier setting applied. DSH's own defaults are Plan
   * off and Agent teams off; the permission default is the host catalog's
   * `defaultPreset`.
   */
  private normalizeSessionSettings(settings: Record<string, unknown>): {
    planMode?: boolean;
    agentTeam?: boolean;
    permissionPreset?: string;
  } {
    for (const key of Object.keys(settings)) {
      if (key !== PLAN_SETTING_ID && key !== PERMISSION_SETTING_ID && key !== AGENT_TEAM_SETTING_ID) {
        throw new DshError(`DSH has no setting ${JSON.stringify(key)}`, "UNSUPPORTED_SETTING");
      }
    }
    const rawPlan = settings[PLAN_SETTING_ID];
    let planMode: boolean | undefined;
    if (rawPlan === null) planMode = false;
    else if (rawPlan !== undefined) {
      if (typeof rawPlan !== "boolean") {
        throw new DshError("The plan_mode setting must be a boolean", "INVALID_SETTING");
      }
      planMode = rawPlan;
    }
    const rawTeam = settings[AGENT_TEAM_SETTING_ID];
    let agentTeam: boolean | undefined;
    if (rawTeam === null) agentTeam = false;
    else if (rawTeam !== undefined) {
      agentTeam = teamSelection(rawTeam);
      if (agentTeam === undefined) {
        throw new DshError('The agent_team setting must be "on" or "off"', "INVALID_SETTING");
      }
    }
    const rawPermission = settings[PERMISSION_SETTING_ID];
    let permissionPreset: string | undefined;
    if (rawPermission === null) {
      permissionPreset = this.permissionDefaultPreset;
    } else if (rawPermission !== undefined) {
      if (typeof rawPermission !== "string") {
        throw new DshError("The permission preset must be a string", "INVALID_SETTING");
      }
      if (!this.permissionOptions.some((option) => option.value === rawPermission)) {
        throw new DshError(
          `DSH has no permission preset ${JSON.stringify(rawPermission)}`,
          "INVALID_SETTING",
        );
      }
      permissionPreset = rawPermission;
    }
    return {
      ...(planMode === undefined ? {} : { planMode }),
      ...(agentTeam === undefined ? {} : { agentTeam }),
      ...(permissionPreset === undefined ? {} : { permissionPreset }),
    };
  }

  /**
   * Apply the three session-scoped options: Plan mode, Agent teams and the
   * permission preset. `configure` calls this for a live change; `open` calls
   * it once for the options Paseo supplied with the open request. All values
   * are validated before the first host write.
   *
   * A live change to a confirmation-gated permission preset raises Paseo's
   * permission prompt and settles the configure without writing: Paseo holds
   * its agent lifecycle lock until configure returns, so waiting here would
   * block a message send or agent close behind the open card. The allowed
   * write runs after the answer and publishes the new config. Stored
   * create-time options are advisory — a gated value is skipped with a notice
   * rather than blocking the open on a prompt the user did not request.
   */
  private async applySessionSettings(
    settings: Record<string, unknown>,
    source: "live" | "stored",
  ): Promise<void> {
    const next = this.normalizeSessionSettings(settings);
    let pendingAcknowledgement: PermissionOption | undefined;
    let skipPermissionWrite = false;
    if (next.permissionPreset !== undefined) {
      const option = this.permissionOptions.find(
        (candidate) => candidate.value === next.permissionPreset,
      );
      if (option !== undefined && permissionNeedsAcknowledgement(option)) {
        if (next.permissionPreset !== this.permissionPreset) {
          if (source === "stored") {
            this.options.emit({
              type: "session.notice",
              sessionId: this.options.id,
              notice: {
                id: `permission-ack-stored-${option.value}`,
                severity: "warning",
                title: "Stored permission preset not applied",
                description:
                  `The stored permission preset "${option.name}" requires an explicit risk acknowledgement. ` +
                  "Select it in Paseo to confirm it.",
              },
            });
            next.permissionPreset = undefined;
          } else {
            if (this.clearAcknowledgementDeferred) {
              this.clearAcknowledgementDeferred = false;
              throw new DshError(
                "Permission preset not changed: the risk acknowledgement was declined.",
                "PERMISSION_ACKNOWLEDGEMENT_DECLINED",
              );
            }
            if (this.pendingAcknowledgements.size > 0) {
              throw new DshError(
                "Permission preset not changed: another risk acknowledgement is already pending for this session",
                "PERMISSION_ACKNOWLEDGEMENT_PENDING",
              );
            }
            // The write waits for the answer. Clear the value so the normal
            // write path skips it, and raise the card after the other settings
            // apply, so a refused Plan or teams write leaves no open card.
            pendingAcknowledgement = option;
            next.permissionPreset = undefined;
          }
        } else {
          // Already the effective preset: re-applying it is not a new risk
          // decision, and no host write is needed on every config echo.
          skipPermissionWrite = true;
        }
      }
    }
    // Apply the risk-bearing setting first: if the host refuses it after a
    // successful acknowledgement, neither Plan nor Agent teams is left changed.
    if (next.permissionPreset !== undefined && !skipPermissionWrite) {
      await this.applyPermissionSetting(next.permissionPreset, false);
    }
    if (next.planMode !== undefined && next.planMode !== this.planActive) {
      const active = next.planMode;
      await this.runLine(active ? "/plan" : "/plan off");
      this.planActive = active;
    }
    if (next.agentTeam !== undefined) {
      // D-23a: the real host method; the `team/mode` event on the follow
      // confirms the selection and re-emits the config echo.
      const result = await this.options.wire.call("agentTeams/setEnabled", {
        agentId: this.nativeId,
        enabled: next.agentTeam,
      });
      if (!result.ok) throw new DshError(result.error.message, result.error.code);
      this.teamEnabled = next.agentTeam;
    }
    if (pendingAcknowledgement !== undefined) {
      this.raisePermissionAcknowledgement(pendingAcknowledgement);
    }
  }

  /**
   * Apply the options Paseo's create request carried. Creation is the only
   * time stored options are applied: a resumed session keeps the durable host
   * state the snapshot just adopted. A remembered preference can outlive the
   * host catalog (for example a retired permission preset), so a value this
   * host cannot accept is skipped here instead of failing the create.
   */
  private async applyCreateRequestSettings(): Promise<void> {
    const accepted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(initialSessionSettings(this.config))) {
      try {
        this.normalizeSessionSettings({ [key]: value });
        accepted[key] = value;
      } catch (error) {
        console.log(`[dsh-web] ignoring stored ${key} option on create: ${asErrorMessage(error)}`);
      }
    }
    await this.applySessionSettings(accepted, "stored");
  }

  async interrupt(): Promise<void> {
    if (this.closed) return;
    // Paseo resolves its pending permission cards locally on Stop; a pending
    // risk acknowledgement must drop too, so a late Allow cannot apply it.
    this.cancelPendingAcknowledgements();
    // Capture the turn before awaiting the cancel reply: the host may abort
    // this turn and start the next queued one before the reply is processed.
    // The fallback timer must only ever target the turn captured here.
    const turn = this.currentTurn;
    const result = await this.options.wire.call("session/cancel", {
      request: { sessionId: this.nativeId },
    });
    if (!result.ok) throw new DshError(result.error.message, result.error.code);
    if (turn === null || this.currentTurn?.id !== turn.id) return;
    // A host that acknowledges the cancel but never closes the turn would leave
    // the daemon waiting forever; settle it ourselves after a bounded grace.
    if (this.interruptTimer !== undefined) clearTimeout(this.interruptTimer);
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = undefined;
      if (this.currentTurn?.id === turn.id) this.finishTurn(turn, "canceled", undefined);
    }, INTERRUPT_SETTLE_MS);
    this.interruptTimer.unref?.();
  }

  /**
   * PC-11 / PC-09 (measured 2026-11-15 against 0.2.2-rc.3, extracted asar):
   * - `session/create` (dsh-api-session-controller lib/typert.host.js:2022)
   *   accepts only workspaceId|cwd, sessionId, agentPreset — strict
   *   additionalProperties:false — and the handler (lib/index.js:229) reads
   *   only those, so a system prompt has no create-time channel, and presets
   *   are read-only over the wire (agent-preset-registry typert.host.js:
   *   list, read, select — no create). The applied channel is therefore the
   *   provider-side prepend (the same path the Flowly prefix uses): the
   *   daemon's pre-combined systemPrompt rides the first prompt's text.
   * - No tool-policy surface exists anywhere in the runtime (zero `toolPolicy`
   *   tokens in the extracted asar), so `permission.tool_policy` is accepted
   *   per the capability contract and ignored, with this notice.
   */
  private noticeUnappliedConfig(): void {
    const systemPrompt = this.config.systemPrompt;
    if (typeof systemPrompt === "string" && systemPrompt.trim() !== "") {
      this.systemPromptPrefix = systemPrompt.trim();
      this.injectedSystemPrompt = this.systemPromptPrefix;
    }
    if (this.config.toolPolicy !== undefined) {
      this.options.emit({
        type: "session.notice",
        sessionId: this.options.id,
        notice: {
          id: "tool-policy-unapplied",
          severity: "warning",
          title: "Tool policy not applied",
          description:
            "DSH has no tool-policy surface (measured: no toolPolicy field anywhere in the 0.2.2-rc.3 runtime), so the preapproved tool list is ignored and the session runs on the host's own permission preset.",
        },
      });
    }
  }

  /**
   * PC-08: the daemon's idle-runtime sweep asks whether tearing this runtime
   * down is safe. Honest from the wire (session/state, typert.host.js:2547):
   * unsafe while a turn is running, the queue holds pending prompts, or an
   * approval/question awaits an answer — stopping would drop them. Session
   * logs are durable, so an idle session survives. Any wire failure reads as
   * unsafe: safety claimed without evidence is not safety.
   */
  async canStopRuntime(): Promise<boolean> {
    if (this.closed || this.nativeId === "") return false;
    const state = await this.options.wire.call("session/state", {
      request: { sessionId: this.nativeId },
    });
    if (!state.ok) return false;
    const value = state.value as {
      running?: unknown;
      queue?: unknown;
      pendingInput?: unknown;
    };
    if (value.running === true) return false;
    if (Array.isArray(value.queue) && value.queue.length > 0) return false;
    if (Array.isArray(value.pendingInput) && value.pendingInput.length > 0) return false;
    return true;
  }

  /**
   * D-21: thumbs up/down and session remarks, mapped onto DSH's feedback
   * remotes. Wire shapes measured in the installed 0.2.2-rc.3 host:
   * messageFeedback/{list,put,delete} (dsh-message-feedback lib/typert.host.js
   * L134-215) and sessionFeedback/record (dsh-command-feedback lib/typert.host.js
   * L7-63). Paseo's ProviderInput union carries no feedback verb (paseo plugin
   * provider.ts L247-282 — the host-side gap), so nothing in the daemon calls
   * these yet; they are the mapping seam for when it does. A caller that passes
   * a requestId gets Paseo's request.completed / request.failed verdict, so a
   * refusal (session-not-found, version-conflict, …) is never a silent no-op.
   */

  /** List the session's persisted message-feedback items. */
  async messageFeedbackList(requestId?: string): Promise<DshResult> {
    return this.feedbackCall(requestId, "messageFeedback/list", {
      request: { sessionId: this.nativeId },
    });
  }

  /**
   * Rate one assistant message. `ifVersion: null` requires that no item exists;
   * a stale version comes back as the host's `version-conflict` refusal.
   */
  async messageFeedbackPut(
    args: { messageId: string; rating: "positive" | "negative"; note?: string; category?: string; ifVersion: string | null },
    requestId?: string,
  ): Promise<DshResult> {
    return this.feedbackCall(requestId, "messageFeedback/put", {
      request: { sessionId: this.nativeId, ...args },
    });
  }

  /** Retract one rating; absence succeeds without an event. */
  async messageFeedbackDelete(
    args: { messageId: string; ifVersion: string },
    requestId?: string,
  ): Promise<DshResult> {
    return this.feedbackCall(requestId, "messageFeedback/delete", {
      request: { sessionId: this.nativeId, ...args },
    });
  }

  /** Record one free-text session remark (the `/feedback` decoration's target). */
  async sessionFeedbackRecord(
    args: { text?: string; category?: string } = {},
    requestId?: string,
  ): Promise<DshResult> {
    return this.feedbackCall(requestId, "sessionFeedback/record", {
      request: { sessionId: this.nativeId, ...args },
    });
  }

  private async feedbackCall(
    requestId: string | undefined,
    method: string,
    args: unknown,
  ): Promise<DshResult> {
    const result = await this.options.wire.call(method, args);
    if (requestId === undefined) return result;
    this.options.emit(
      result.ok
        ? { type: "request.completed", requestId }
        : {
            type: "request.failed",
            requestId,
            error: { message: result.error.message, code: result.error.code },
          },
    );
    return result;
  }

  /**
   * PC-02/03/04 + D-09: rewind the conversation by forking the DSH session at
   * the token boundary and continuing on the forked child. DSH's session/fork
   * (dsh-api-session-controller, 0.2.2-rc.3) mints a NEW session seeded with an
   * exact inclusive event prefix — it does not rewind in place — so the child
   * supersedes the old session here and in Paseo's persistence.
   *
   * The wire carries no workspace file restore (the fork attaches the child to
   * the same workspace), so `files` and `both` are refused outright and the
   * provider negotiates only `session.revert.conversation`.
   */
  async revert(token: unknown, scope: string): Promise<void> {
    if (this.closed) throw new DshError("DSH session is closed", "SESSION_CLOSED");
    if (scope !== "conversation") {
      throw new DshError(
        "DSH can rewind the conversation only: session/fork has no workspace file restore, " +
          "so file and both reverts are not offered",
        "REVERT_SCOPE_UNSUPPORTED",
      );
    }
    if (
      typeof token !== "number" ||
      !Number.isSafeInteger(token) ||
      token < 0
    ) {
      throw new DshError("The revert token is not a DSH fork boundary", "INVALID_REVERT_TOKEN");
    }
    if (this.currentTurn !== null) {
      throw new DshError("Cannot rewind while a turn is running", "TURN_ACTIVE");
    }
    const forked = await this.options.wire.call("session/fork", {
      request: { sessionId: this.nativeId, atSeq: token },
    });
    if (!forked.ok) throw new DshError(forked.error.message, forked.error.code);
    const childId = (forked.value as { sessionId?: unknown }).sessionId;
    if (typeof childId !== "string" || childId === "") {
      throw new DshError("dsh did not name the forked Session", "SESSION_UNNAMED");
    }
    if (this.interruptTimer !== undefined) {
      clearTimeout(this.interruptTimer);
      this.interruptTimer = undefined;
    }
    // Stop the old session's stream before rebinding: its frames must not be
    // projected against the child's state. The fold keeps its streamed-seq map
    // (the child replays the inherited prefix at the same seqs) and drops any
    // in-flight attempt.
    this.follow?.cancel();
    this.follow = null;
    // The projection stream carries the old session id, so it must be torn
    // down too: left non-null, openProjectionStream() below would return early
    // and the forked child would never get a projection stream of its own.
    this.projections?.cancel();
    this.projections = null;
    this.sawProjectionFrame = false;
    this.lastSubagentTiming = undefined;
    this.subagentAnnouncedState = "running";
    this.subagentOpenTurnId = undefined;
    this.lastSubagentTurnEndState = undefined;
    this.clearStreamRetries();
    this.streamFold.discardLive();
    this.pendingTurns.length = 0;
    this.currentTurn = null;
    this.compactions.clear();
    this.tools.clear();
    this.nativeId = childId;
    const snapshot = await this.startFollow();
    this.adoptSnapshot(snapshot);
    this.openProjectionStream();
    this.replay(snapshot);
    // Lineage: the forked child replaces the old DSH session in the daemon's
    // persistence view (plugin-provider stores this event on the bridge), so a
    // reopen lands on the child, not the pre-revert session.
    this.options.emit({
      type: "session.persistence",
      sessionId: this.options.id,
      persistence: this.persistence,
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.cancelPendingAcknowledgements();
    this.closed = true;
    if (this.interruptTimer !== undefined) clearTimeout(this.interruptTimer);
    this.follow?.cancel();
    this.follow = null;
    this.projections?.cancel();
    this.projections = null;
    this.dropBufferedFollowFrames();
    this.clearStreamRetries();
    this.options.emit({ type: "session.closed", sessionId: this.options.id });
    this.options.onClosed();
  }

  /** The host process died: every session it owned is unusable. */
  hostFailed(message: string): void {
    if (this.closed) return;
    this.cancelPendingAcknowledgements();
    this.closed = true;
    if (this.interruptTimer !== undefined) clearTimeout(this.interruptTimer);
    this.projections?.cancel();
    this.projections = null;
    this.dropBufferedFollowFrames();
    this.clearStreamRetries();
    this.options.emit({
      type: "session.runtime_failed",
      sessionId: this.options.id,
      error: { message, code: "HOST_EXITED" },
    });
    this.options.onClosed();
  }

  /**
   * S-02: the host refused the answer-interaction channel, so permission
   * cards cannot surface. Degrade loudly — the user sees one notice naming
   * the cause instead of a permission plane that silently never appears.
   */
  noticeBlockedInteractions(message: string): void {
    this.options.emit({
      type: "session.notice",
      sessionId: this.options.id,
      notice: {
        id: "interactions-forbidden",
        severity: "warning",
        title: "Permission cards unavailable",
        description: message,
      },
    });
  }

  /** Record one optional endpoint's outcome (S-04); log after open, once per change. */
  private noteCapability(endpoint: string, result: DshResult): void {
    const status: CapabilityStatus = result.ok
      ? "ok"
      : result.error.code === "gateway/method-unavailable"
        ? "method-unavailable"
        : "error";
    if (this.capabilityOutcomes.get(endpoint) === status) return;
    this.capabilityOutcomes.set(endpoint, status);
    // During open every probe changes state; the open path logs the summary
    // once when it finishes. After open, each change is worth its own line.
    if (this.opened) this.logCapabilitySummary();
  }

  /** The one-line inventory: what the host answered for each optional endpoint. */
  private logCapabilitySummary(): void {
    const summary = [...this.capabilityOutcomes]
      .map(([endpoint, status]) => `${endpoint}=${status}`)
      .join(" ");
    console.log(`[dsh-web] session ${this.options.id} optional endpoints: ${summary}`);
  }

  /**
   * Read the Flowly skill once at session open, if this session carries the
   * Flowly session env. Missing files degrade silently — a card session
   * without the skill is today's behavior, not a new failure.
   */
  private async loadFlowlyPrefix(): Promise<void> {
    const env = this.config.env ?? {};
    const skillPath = env.FLOWLY_SKILL;
    const contextPath = env.FLOWLY_CONTEXT_FILE;
    const cliPath = env.FLOWLY_CLI;
    if (skillPath === undefined || contextPath === undefined) return;
    try {
      const skill = await readFile(skillPath, "utf8");
      this.flowlyPrefix = flowlyPrefixOf(skill, contextPath, cliPath);
    } catch (error) {
      console.error(
        `[dsh-web] flowly skill unavailable for ${this.options.id}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async sendMessage(prompt: ProviderPrompt): Promise<void> {
    if (prompt.input.type !== "message") return;
    const steering = prompt.delivery === "steer";
    const active = this.currentTurn;
    if (steering && active === null) {
      this.failPrompt(prompt.clientMessageId, "There is no active turn to steer", "NO_ACTIVE_TURN");
      return;
    }
    const imageRefusal = this.imageRefusal(prompt);
    if (imageRefusal !== undefined) {
      this.failPrompt(prompt.clientMessageId, imageRefusal, "IMAGE_LIMIT");
      return;
    }
    // S-05: file attachments have no read-only probe (probing stages a real
    // file), so the first attachment is the probe and falls back to its text
    // description. Once the host has answered gateway/method-unavailable, stop
    // offering the surface: refuse up front instead of silently degrading
    // every attachment the composer lets the user attach.
    if (
      prompt.input.content.some((part) => part.type === "uploaded_file") &&
      this.capabilityOutcomes.get("fileUploads/upload") === "method-unavailable"
    ) {
      this.failPrompt(
        prompt.clientMessageId,
        "this DSH host does not accept file uploads, so the attachment cannot be sent",
        "UPLOAD_UNAVAILABLE",
      );
      return;
    }
    const content = await encodeContent(prompt, (part) => this.uploadFile(part));
    // PC-11: standing instructions prepend to the first prompt's text — the
    // system prompt first, then the Flowly card context, then the user text.
    // A prompt with no text block (image-only) leaves both pending for the
    // next message rather than dropping them.
    const prefix = [this.systemPromptPrefix, this.flowlyPrefix]
      .filter((entry): entry is string => typeof entry === "string")
      .join("\n\n");
    let appliedPrefix = false;
    if (prefix !== "") {
      const firstText = content.findIndex((block) => block.type === "text");
      if (firstText !== -1) {
        const block = content[firstText] as { type: "text"; text: string };
        content[firstText] = {
          type: "text",
          text: `${prefix}\n\n${block.text}`,
        };
        appliedPrefix = true;
      }
    }
    if (prompt.outputSchema !== undefined) {
      // DSH has no native schema mode; the schema rides in the message and the
      // caller's parse path (which validates and retries per model) enforces it.
      content.push({
        type: "text",
        text:
          "\n\nReply with a single JSON value that validates against this JSON Schema. " +
          "No markdown fences, no text before or after it.\n" +
          JSON.stringify(prompt.outputSchema, null, 2),
      });
    }
    if (content.length === 0) {
      this.failPrompt(
        prompt.clientMessageId,
        "The prompt has no content DSH can receive",
        "EMPTY_PROMPT",
      );
      return;
    }
    const turnId = steering && active !== null ? active.id : randomUUID();
    // dsh may start the turn before this call returns; the id must be queued
    // first or `turn/start` mints a second one and the daemon waits forever.
    if (!steering) this.pendingTurns.push(turnId);
    const result = await this.options.wire.call("session/prompt", {
      request: {
        requestId: prompt.clientMessageId,
        sessionId: this.nativeId,
        mode: steering ? "steer" : "queue",
        content,
      },
    });
    if (!result.ok) {
      if (!steering) this.forgetPendingTurn(turnId);
      this.failPrompt(prompt.clientMessageId, result.error.message, result.error.code);
      return;
    }
    const receipt = result.value as { admitted?: unknown } | null | undefined;
    const admitted =
      typeof receipt?.admitted === "boolean" ? String(receipt.admitted) : "unreported";
    console.log(
      `[dsh-web] prompt accepted session=${this.nativeId.slice(0, 8)} ` +
        `mode=${steering ? "steer" : "queue"} admitted=${admitted}`,
    );
    if (appliedPrefix) {
      // The standing instructions rode the prompt the host accepted; clear
      // them only now so a refused first prompt leaves them pending for retry.
      this.systemPromptPrefix = undefined;
      this.flowlyPrefix = undefined;
    }
    this.options.emit({
      type: "session.prompt_result",
      sessionId: this.options.id,
      clientMessageId: prompt.clientMessageId,
      result: steering ? { type: "steer", turnId } : { type: "turn", turnId },
    });
  }

  /**
   * Stage one Paseo `uploaded_file` through the host's upload flow and return
   * its receipt id, or undefined when the upload fails (the caller falls back
   * to the text description instead of dropping the attachment).
   */
  private async uploadFile(
    part: Extract<ProviderContent, { type: "uploaded_file" }>,
  ): Promise<string | undefined> {
    const data = (await readFile(part.path)).toString("base64");
    const result = await this.options.wire.call("fileUploads/upload", {
      agentId: this.nativeId,
      request: { name: part.fileName, mediaType: part.mimeType, data },
    });
    // S-04: there is no read-only probe for uploads, so the first real use is
    // the probe — either way the outcome lands in the inventory.
    this.noteCapability("fileUploads/upload", result);
    if (!result.ok) return undefined;
    const receiptId = (result.value as { receiptId?: unknown }).receiptId;
    return typeof receiptId === "string" ? receiptId : undefined;
  }

  /**
   * The host reports its attachment limits on the follow snapshot; refusing
   * here gives a clear Paseo error instead of a silent host boundary failure.
   */
  private imageRefusal(prompt: ProviderPrompt): string | undefined {
    if (prompt.input.type !== "message") return undefined;
    const images = prompt.input.content.filter(
      (part): part is Extract<ProviderContent, { type: "image" }> => part.type === "image",
    );
    if (images.length === 0) return undefined;
    const limits = this.imageLimits;
    if (limits === undefined) return undefined;
    const allowed = limits.mediaTypes;
    if (Array.isArray(allowed) && allowed.length > 0) {
      const unsupported = images.find((image) => !allowed.includes(image.mimeType));
      if (unsupported !== undefined) {
        return `DSH accepts ${allowed.join(", ")} images, not ${unsupported.mimeType}`;
      }
    }
    if (typeof limits.maxImagesPerMessage === "number" && images.length > limits.maxImagesPerMessage) {
      return `DSH accepts at most ${String(limits.maxImagesPerMessage)} images per message (got ${String(images.length)})`;
    }
    if (typeof limits.maxImageBytes === "number") {
      const maxImageBytes = limits.maxImageBytes;
      // The content is base64: 4 chars encode 3 bytes.
      const oversized = images.find((image) => image.data.length * 0.75 > maxImageBytes);
      if (oversized !== undefined) {
        return `image exceeds DSH's ${String(Math.round(maxImageBytes / 1024))} KiB per-image limit`;
      }
    }
    if (typeof limits.maxMessageImageBytes === "number") {
      const total = images.reduce((sum, image) => sum + image.data.length * 0.75, 0);
      if (total > limits.maxMessageImageBytes) {
        return `images exceed DSH's ${String(Math.round(limits.maxMessageImageBytes / (1024 * 1024)))} MiB per-message limit (got ${String(Math.round(total / (1024 * 1024)))} MiB)`;
      }
    }
    // maxImagePixels / maxImageDimension are enforced at upload admission with
    // the decoded raster; they are not derivable from base64 without a decode,
    // so the provider cannot pre-check them (the host still refuses them).
    return undefined;
  }

  private async executeCommand(prompt: ProviderPrompt): Promise<void> {
    if (prompt.input.type !== "command") return;
    const line = `/${prompt.input.name}${prompt.input.arguments === "" ? "" : ` ${prompt.input.arguments}`}`;
    const result = await this.options.wire.call("commands/execute", {
      agentId: this.nativeId,
      line,
      submittedAttachments: [],
    });
    if (!result.ok) {
      this.failPrompt(prompt.clientMessageId, result.error.message, result.error.code);
      return;
    }
    const value = result.value as
      | { commandId?: unknown; result?: { kind?: unknown; text?: unknown } }
      | undefined;
    if (value === undefined) {
      this.failPrompt(
        prompt.clientMessageId,
        `Unknown or malformed command: ${line}`,
        "UNKNOWN_COMMAND",
      );
      return;
    }
    if (value.result?.kind === "error") {
      this.failPrompt(
        prompt.clientMessageId,
        typeof value.result.text === "string" ? value.result.text : `${line} failed`,
        "COMMAND_FAILED",
      );
      return;
    }
    // Handled without a model turn: the daemon synthesizes start/complete and the
    // command's own lifecycle events carry the visible result.
    this.options.emit({
      type: "session.prompt_result",
      sessionId: this.options.id,
      clientMessageId: prompt.clientMessageId,
      result: { type: "completed" },
    });
  }

  /** Run a command line as a control action (mode switches), not as a prompt. */
  private async runLine(line: string): Promise<void> {
    const result = await this.options.wire.call("commands/execute", {
      agentId: this.nativeId,
      line,
      submittedAttachments: [],
    });
    if (!result.ok) throw new DshError(result.error.message, result.error.code);
    const value = result.value as { result?: { kind?: unknown; text?: unknown } } | undefined;
    if (value === undefined) throw new DshError(`Unknown command: ${line}`, "UNKNOWN_COMMAND");
    if (value.result?.kind === "error") {
      throw new DshError(
        typeof value.result.text === "string" ? value.result.text : `${line} failed`,
        "COMMAND_FAILED",
      );
    }
  }

  /** Drop a turn id whose prompt never reached the host. */
  private forgetPendingTurn(turnId: string): void {
    const index = this.pendingTurns.indexOf(turnId);
    if (index >= 0) this.pendingTurns.splice(index, 1);
  }

  private failPrompt(clientMessageId: string, message: string, code?: string): void {
    this.options.emit({
      type: "session.prompt_result",
      sessionId: this.options.id,
      clientMessageId,
      result: { type: "failed", error: code === undefined ? { message } : { message, code } },
    });
  }

  private async loadCommands(): Promise<void> {
    const result = await this.options.wire.call("commands/list", { agentId: this.nativeId });
    this.noteCapability("commands/list", result);
    if (!result.ok) {
      // S-04: the command plane failed, but the skill catalog is probed
      // independently — a missing commands/list must not hide skills/list.
      await this.loadSkills([]);
      return;
    }
    const list = Array.isArray(result.value) ? result.value : [];
    const commands: ProviderCommand[] = [];
    for (const entry of list) {
      if (typeof entry !== "object" || entry === null) continue;
      const value = entry as { name?: unknown; description?: unknown; input?: { hint?: unknown } };
      if (typeof value.name !== "string" || value.name === "") continue;
      if (HIDDEN_COMMANDS.has(value.name)) continue;
      commands.push({
        name: value.name,
        description:
          typeof value.description === "string" && value.description !== ""
            ? value.description
            : value.name,
        ...(typeof value.input?.hint === "string" ? { argumentHint: value.input.hint } : {}),
      });
    }
    for (const skill of await this.loadSkills(commands)) commands.push(skill);
    this.commands = commands;
    this.options.emit({ type: "session.commands", sessionId: this.options.id, commands });
  }

  /** User-invocable skills, advertised as commands but executed as message text. */
  private async loadSkills(commands: readonly ProviderCommand[]): Promise<ProviderCommand[]> {
    const result = await this.options.wire.call("skills/list", {
      request: { sessionId: this.nativeId },
    });
    this.noteCapability("skills/list", result);
    if (!result.ok) return [];
    const value = result.value as { skills?: unknown } | null;
    const skills = Array.isArray(value?.skills) ? value.skills : [];
    const taken = new Set(commands.map((command) => command.name));
    const loaded: ProviderCommand[] = [];
    for (const entry of skills) {
      if (typeof entry !== "object" || entry === null) continue;
      const skill = entry as { name?: unknown; description?: unknown };
      if (typeof skill.name !== "string" || skill.name === "") continue;
      if (taken.has(skill.name)) continue;
      this.skillNames.add(skill.name);
      loaded.push({
        name: skill.name,
        description:
          typeof skill.description === "string" && skill.description !== ""
            ? skill.description
            : skill.name,
      });
    }
    return loaded;
  }

  private async startFollow(): Promise<FollowSnapshot> {
    const snapshot = new Promise<FollowSnapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new DshError("dsh did not send the session baseline in time", "SNAPSHOT_TIMEOUT"));
      }, SNAPSHOT_TIMEOUT_MS);
      timer.unref?.();
      this.snapshotWaiters.push({
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    this.openFollowStream();
    return snapshot;
  }

  /** Apply the live frames that arrived while the snapshot was being replayed. */
  private flushBufferedFollowFrames(): void {
    this.followBuffering = false;
    while (this.bufferedFollowFrames.length > 0) {
      this.acceptFrame(this.bufferedFollowFrames.shift());
    }
  }

  private dropBufferedFollowFrames(): void {
    this.followBuffering = false;
    this.bufferedFollowFrames.length = 0;
  }

  private openFollowStream(): void {
    if (this.followRetryTimer !== undefined) {
      clearTimeout(this.followRetryTimer);
      this.followRetryTimer = undefined;
    }
    // D-01: ask for the process-local assistant presentation frames so text
    // and reasoning render token-by-token. The flag is optional on the wire
    // (SessionFollowRequest.assistantStream?: true); a host that rejects the
    // open outright falls back to a flagless follow below.
    //
    // Address union (2026-11-25, issue #64): an adopted subagent mirror must
    // carry the durable subagent address — {kind:"subagent", parentSessionId,
    // childSessionId, mode} — because the host refuses a plain session-kind
    // address for any child whose header records origin:"subagent"
    // (dsh-api-session-controller validateAddress → session/agent-busy).
    // The parent's DSH id rides the subagent options since adopt time.
    const subagent = this.options.subagent;
    const request: Record<string, unknown> = {
      address:
        subagent === undefined
          ? { kind: "session", sessionId: this.nativeId }
          : {
              kind: "subagent",
              parentSessionId: subagent.dshParentSessionId,
              childSessionId: subagent.dshSessionId,
              mode: subagent.dshMode ?? "unknown",
            },
    };
    if (this.assistantStreamWanted) request.assistantStream = true;
    this.follow = this.options.wire.open(
      "session/follow",
      { request },
      {
        item: (value) => {
          this.acceptFrame(value);
        },
        end: () => {
          this.follow = null;
          if (this.closed) return;
          if (!this.opened) {
            const waiter = this.snapshotWaiters.shift();
            waiter?.reject(
              new DshError("dsh ended the follow stream before its snapshot", "stream-ended"),
            );
            return;
          }
          this.scheduleFollowRetry({
            code: "stream-ended",
            message: "dsh ended the follow stream",
            details: {},
          });
        },
        error: (error) => {
          this.follow = null;
          if (!this.opened && this.assistantStreamWanted) {
            // The host may predate the flag and refuse the whole open; retry
            // once without it rather than failing the session. Any follow
            // failure here latches the flag off for this session's lifetime.
            this.assistantStreamWanted = false;
            this.openFollowStream();
            return;
          }
          if (!this.opened) {
            const waiter = this.snapshotWaiters.shift();
            waiter?.reject(new DshError(error.message, error.code));
            return;
          }
          if (this.closed) return;
          if (error.code === "upstream-lost") {
            this.reopenFollow();
            return;
          }
          this.scheduleFollowRetry(error);
        },
      },
    );
  }

  /** A frame arrived on the follow stream: it is healthy, reset the failure run. */
  private noteFollowHealthy(): void {
    this.followRetryAttempt = 0;
    if (this.followRetryTimer !== undefined) {
      clearTimeout(this.followRetryTimer);
      this.followRetryTimer = undefined;
    }
  }

  private clearStreamRetries(): void {
    this.noteFollowHealthy();
    this.projectionRetryAttempt = 0;
    if (this.projectionRetryTimer !== undefined) {
      clearTimeout(this.projectionRetryTimer);
      this.projectionRetryTimer = undefined;
    }
  }

  private streamRetryDelay(attempt: number): number {
    return Math.min(
      STREAM_RETRY_MAX_MS,
      STREAM_RETRY_BASE_MS * 2 ** (Math.max(1, attempt) - 1),
    );
  }

  /**
   * Reopen a follow stream after a non-transient refusal (unsupported stream,
   * wrong address, clean close) on capped exponential backoff. Reopening
   * immediately on a connected mux turned one bad request into a hot loop of
   * failed opens (finding 12). The warning notice is emitted once per run.
   */
  private scheduleFollowRetry(error: DshFailure): void {
    if (this.closed || this.followRetryTimer !== undefined) return;
    this.followRetryAttempt += 1;
    if (this.followRetryAttempt === 1) {
      this.options.emit({
        type: "session.notice",
        sessionId: this.options.id,
        notice: {
          id: `follow-${randomUUID()}`,
          severity: "warning",
          title: "Lost the DSH session stream",
          description: error.message,
        },
      });
    }
    if (this.followRetryAttempt > STREAM_RETRY_MAX_ATTEMPTS) {
      console.error(
        `[dsh-web] session ${this.options.id} follow stream failed ${String(STREAM_RETRY_MAX_ATTEMPTS)} retries in a row; giving up (${error.code} ${error.message})`,
      );
      return;
    }
    this.followRetryTimer = setTimeout(() => {
      this.followRetryTimer = undefined;
      if (!this.closed) this.openFollowStream();
    }, this.streamRetryDelay(this.followRetryAttempt));
    this.followRetryTimer.unref?.();
  }

  private scheduleProjectionRetry(error: DshFailure, nativeId: string): void {
    if (
      this.closed ||
      this.nativeId !== nativeId ||
      this.projectionRetryTimer !== undefined
    ) {
      return;
    }
    this.projectionRetryAttempt += 1;
    if (this.projectionRetryAttempt === 1) {
      console.error(
        `[dsh-web] session ${nativeId} projection stream error: ${error.code} ${error.message}`,
      );
    }
    if (this.projectionRetryAttempt > STREAM_RETRY_MAX_ATTEMPTS) {
      console.error(
        `[dsh-web] session ${nativeId} projection stream failed ${String(STREAM_RETRY_MAX_ATTEMPTS)} retries in a row; giving up`,
      );
      return;
    }
    this.projectionRetryTimer = setTimeout(() => {
      this.projectionRetryTimer = undefined;
      if (!this.closed && this.nativeId === nativeId) this.openProjectionStream();
    }, this.streamRetryDelay(this.projectionRetryAttempt));
    this.projectionRetryTimer.unref?.();
  }

  private reopenFollow(): void {
    // dsh has no stream resumption; the mux redials and the reopened follow gets
    // a fresh baseline. Timeline ids are stable, so the replay updates instead of
    // duplicating.
    const retry = (): void => {
      if (this.closed) return;
      this.openFollowStream();
      this.openProjectionStream();
    };
    const stop = this.options.wire.onConnection((state) => {
      if (!state.connected) return;
      stop();
      retry();
    });
    if (this.options.wire.connection.connected) {
      stop();
      retry();
    }
  }

  /**
   * The live projection channel (see the `projections` field note): one
   * `session/observeProjections` stream per session, opened after the follow
   * snapshot baseline is adopted so a whole-value update can never be
   * overwritten by the older snapshot. Whole-value frames converge with the
   * snapshot re-adopt on reopen — the same value twice is a no-op per adopter.
   */
  private openProjectionStream(): void {
    if (this.nativeId === undefined || this.projections !== null) return;
    if (this.projectionRetryTimer !== undefined) {
      clearTimeout(this.projectionRetryTimer);
      this.projectionRetryTimer = undefined;
    }
    const nativeId = this.nativeId;
    this.projections = this.options.wire.open(
      "session/observeProjections",
      { request: { sessionId: nativeId } },
      {
        item: (value) => {
          // Any frame proves the stream is working; reset the failure run.
          this.projectionRetryAttempt = 0;
          if (this.projectionRetryTimer !== undefined) {
            clearTimeout(this.projectionRetryTimer);
            this.projectionRetryTimer = undefined;
          }
          if (typeof value !== "object" || value === null) return;
          const frame = value as { type?: unknown; changes?: unknown };
          if (frame.type !== "projection" || !Array.isArray(frame.changes)) return;
          if (!this.sawProjectionFrame) {
            this.sawProjectionFrame = true;
            const keys = frame.changes
              .map((change) => (typeof change === "object" && change !== null ? (change as { key?: unknown }).key : undefined))
              .filter((key): key is string => typeof key === "string");
            if (this.debugProjectionStream)
              console.log(`[dsh-web] session ${nativeId} projection stream first frame: keys=[${keys.join(",")}]`);
          }
          for (const change of frame.changes) {
            if (typeof change !== "object" || change === null) continue;
            const { key, val } = change as { key?: unknown; val?: unknown };
            if (typeof key !== "string") continue;
            this.adoptProjectionChange(key, val);
          }
        },
        end: () => {
          this.projections = null;
          if (!this.closed) {
            this.scheduleProjectionRetry(
              { code: "stream-ended", message: "dsh ended the projection stream", details: {} },
              nativeId,
            );
          }
        },
        error: (error) => {
          this.projections = null;
          if (this.closed) return;
          if (error.code === "upstream-lost") {
            console.error(
              `[dsh-web] session ${nativeId} projection stream error: ${error.code} ${error.message}`,
            );
            this.reopenProjections();
            return;
          }
          this.scheduleProjectionRetry(error, nativeId);
        },
      },
    );
    if (this.debugProjectionStream) console.log(`[dsh-web] session ${nativeId} projection stream open`);
  }

  private reopenProjections(): void {
    const retry = (): void => {
      if (this.closed) return;
      this.openProjectionStream();
    };
    const stop = this.options.wire.onConnection((state) => {
      if (!state.connected) return;
      stop();
      retry();
    });
    if (this.options.wire.connection.connected) {
      stop();
      retry();
    }
  }

  /**
   * Adopt one whole-value projection update from the `session/observeProjections`
   * stream. Allowlist on purpose: tokenUsage and sessionStats are folded from
   * the follow stream's durable events (same-stream ordering with `turn/end`
   * keeps the per-turn usage-log rows exact — a projection-stream frame could
   * race the row write), and goal/agentTeam/catalog/title/model/plan ride
   * their own durable events in `project()`. Everything else here has no
   * event path and was frozen at the snapshot baseline before this stream.
   */
  private adoptProjectionChange(key: string, val: unknown): void {
    switch (key) {
      case "contextPressure": {
        // D-14: the pill's context-occupancy numerator; a change re-emits the
        // usage snapshot so Paseo's lastUsage carries the fresh figure.
        if (this.adoptContextPressure(val) && this.opened) this.emitUsage();
        return;
      }
      case "agentPreset": {
        // The host records the preset at the first turn; adopting its selection
        // keeps the lock check and the config event on the host's truth.
        if (typeof val !== "string") return;
        if (this.currentPreset === val) return;
        this.currentPreset = val;
        if (this.opened) this.emitConfig();
        void this.resolveRecordedPresetLabel();
        return;
      }
      case "actionCards":
        // PC-10/D-16/C-03: whole-value frames — every proposal/decision change
        // re-projects the full maps (dsh-action-cards), so re-adopt wholesale.
        this.adoptActionCards(val);
        return;
      case "forgeChangeRequests":
        // D-23d fallback: bindings can move without a record event (an unpiped
        // `gh pr view` binds the projection from its own output, PR #39); diff it.
        this.adoptForgeBindings(val);
        return;
      case "subagentTiming": {
        this.adoptSubagentTiming(val, true);
        return;
      }
      case "permissions": {
        const value = val as { currentValue?: unknown } | null | undefined;
        if (typeof value?.currentValue !== "string") return;
        if (this.permissionPreset === value.currentValue) return;
        this.permissionPreset = value.currentValue;
        if (this.opened) this.emitConfig();
        return;
      }
      default:
        return;
    }
  }

  /** A `$events` waterfall for this session: the host needs a human answer. */
  acceptWaterfall(event: string, eventId: string, request: Record<string, unknown>): void {
    if (event === "approval/request") {
      const toolName =
        typeof request.toolName === "string" && request.toolName.trim() !== ""
          ? request.toolName
          : "tool";
      const displayReason =
        typeof request.displayReason === "object" && request.displayReason !== null
          ? (request.displayReason as { en?: unknown }).en
          : undefined;
      const reason =
        typeof request.reason === "string" && request.reason !== ""
          ? request.reason
          : typeof displayReason === "string" && displayReason !== ""
            ? displayReason
            : undefined;
      const permissionId = `dsh-approval-${eventId}`;
      this.pendingApprovals.set(permissionId, { permissionId, eventId });
      this.options.emit({
        type: "session.permission",
        sessionId: this.options.id,
        request: {
          id: permissionId,
          name: "tool-approval",
          kind: "tool",
          title: `Approve ${toolName}?`,
          ...(reason === undefined ? {} : { description: reason }),
          metadata: {
            toolName,
            ...(typeof request.callId === "string" ? { callId: request.callId } : {}),
          },
          actions: [
            {
              id: "allow",
              label: "Allow once",
              behavior: "allow",
              variant: "primary",
            },
            { id: "reject", label: "Reject", behavior: "deny", variant: "danger" },
          ],
        },
      });
      return;
    }
    if (event !== "user-questions/request") return;
    const questions = Array.isArray(request.questions)
      ? (request.questions as PendingQuestion["questions"])
      : [];
    // `ask_user_question` carries `wait.callId`; `exit_plan_mode` does not, and
    // the waterfall eventId is the identity either way.
    if (questions.length === 0) return;
    const permissionId = `dsh-question-${eventId}`;
    this.pendingQuestions.set(permissionId, {
      permissionId,
      eventId,
      questions,
    });
    const plan = questions.find((question) => question.id === "plan-review");
    if (plan !== undefined) {
      const planText = plan.detail ?? plan.question;
      this.options.emit({
        type: "session.permission",
        sessionId: this.options.id,
        request: {
          id: permissionId,
          name: "plan-review",
          kind: "plan",
          title: "Plan ready for review",
          description: planText,
          metadata: { planText },
          actions: [
            {
              id: "implement",
              label: "Implement",
              behavior: "allow",
              variant: "primary",
              intent: "implement",
            },
            {
              id: "dismiss",
              label: "Keep planning",
              behavior: "deny",
              variant: "secondary",
              intent: "dismiss",
            },
          ],
        },
      });
      return;
    }
    this.options.emit({
      type: "session.permission",
      sessionId: this.options.id,
      request: {
        id: permissionId,
        name: "user-question",
        kind: "question",
        title: questions[0]?.header ?? "Question",
        input: {
          questions: questions.map((question) => ({
            question: question.question,
            header: question.header ?? question.id,
            options: question.options ?? [],
            multiSelect: question.multiSelect === true,
            allowOther: true,
          })),
        },
      },
    });
  }

  /** The waterfall was settled elsewhere (the DSH browser answered it) or cancelled. */
  onWaterfallCancel(eventId: string): void {
    const questionId = `dsh-question-${eventId}`;
    const approvalId = `dsh-approval-${eventId}`;
    const permissionId = this.pendingQuestions.delete(questionId)
      ? questionId
      : this.pendingApprovals.delete(approvalId)
        ? approvalId
        : undefined;
    if (permissionId === undefined) return;
    this.options.emit({
      type: "session.permission_resolved",
      sessionId: this.options.id,
      permissionId,
    });
  }

  /** A Paseo permission response for one pending host question. */
  async answerPermission(
    permissionId: string,
    response: ProviderPermissionResponse,
  ): Promise<void> {
    const acknowledgement = this.pendingAcknowledgements.get(permissionId);
    if (acknowledgement !== undefined) {
      this.pendingAcknowledgements.delete(permissionId);
      this.options.emit({
        type: "session.permission_resolved",
        sessionId: this.options.id,
        permissionId,
      });
      if (response.behavior === "allow") {
        // The configure request has already settled; apply in answer order.
        this.acknowledgementApplyTail = this.acknowledgementApplyTail
          .then(() => this.applyAcknowledgedPreset(acknowledgement))
          .catch(() => undefined);
      }
      return;
    }
    const approval = this.pendingApprovals.get(permissionId);
    if (approval !== undefined) {
      // DSH's approval/request waterfall resolves to one closed outcome string;
      // this card grants one call only, and any non-allow answer is a rejection.
      const outcome = response.behavior === "allow" ? "allowed-once" : "rejected";
      const result = await this.options.answerWaterfall(approval.eventId, {
        kind: "result",
        value: outcome,
      });
      if (!result.ok) {
        this.options.emit({
          type: "session.notice",
          sessionId: this.options.id,
          notice: {
            id: `permission-${permissionId}`,
            severity: "warning",
            title: "Could not answer the host's approval request",
            description: result.error.message,
          },
        });
        throw new DshError(result.error.message, result.error.code);
      }
      this.pendingApprovals.delete(permissionId);
      this.options.emit({
        type: "session.permission_resolved",
        sessionId: this.options.id,
        permissionId,
      });
      return;
    }
    const pending = this.pendingQuestions.get(permissionId);
    if (pending === undefined) return;
    const answers = this.answersFor(pending, response);
    const result = await this.options.answerWaterfall(pending.eventId, {
      kind: "result",
      value: { answers },
    });
    if (!result.ok) {
      // The daemon has no request id to fail for a permission answer, so the
      // failure is surfaced as a notice instead of a silent drop.
      this.options.emit({
        type: "session.notice",
        sessionId: this.options.id,
        notice: {
          id: `permission-${permissionId}`,
          severity: "warning",
          title: "Could not answer the host's question",
          description: result.error.message,
        },
      });
      throw new DshError(result.error.message, result.error.code);
    }
    this.pendingQuestions.delete(permissionId);
    this.options.emit({
      type: "session.permission_resolved",
      sessionId: this.options.id,
      permissionId,
    });
  }

  private answersFor(
    pending: PendingQuestion,
    response: ProviderPermissionResponse,
  ): Array<{ id: string; selected: string[]; custom?: string }> {
    if (pending.questions.some((question) => question.id === "plan-review")) {
      return [
        {
          id: "plan-review",
          selected: [response.behavior === "allow" ? "Approve" : "Keep planning"],
          ...(response.behavior === "deny" && response.message !== undefined
            ? { custom: response.message }
            : {}),
        },
      ];
    }
    const provided =
      response.behavior === "allow" && typeof response.updatedInput === "object"
        ? (response.updatedInput.answers as Record<string, unknown> | undefined)
        : undefined;
    return pending.questions.map((question) => {
      const key = question.header ?? question.id;
      const value = provided?.[key];
      if (typeof value !== "string" || value.trim() === "") {
        return { id: question.id, selected: [] };
      }
      const labels = new Set((question.options ?? []).map((option) => option.label));
      const selected: string[] = [];
      const custom: string[] = [];
      for (const token of value
        .split(", ")
        .map((part) => part.trim())
        .filter(Boolean)) {
        if (labels.has(token)) selected.push(token);
        else custom.push(token);
      }
      return {
        id: question.id,
        selected,
        ...(custom.length === 0 ? {} : { custom: custom.join(", ") }),
      };
    });
  }

  private acceptFrame(value: unknown): void {
    if (typeof value !== "object" || value === null) return;
    const frame = value as { type?: unknown };
    if (this.followBuffering) {
      // The snapshot answering an open waiter settles the handshake; every
      // other frame (live events, assistant-stream frames) waits until the
      // open flow has adopted and replayed the snapshot, then drains in order.
      const settlesOpenWaiter = frame.type === "snapshot" && this.snapshotWaiters.length > 0;
      if (!settlesOpenWaiter) {
        this.bufferedFollowFrames.push(value);
        return;
      }
    }
    this.noteFollowHealthy();
    if (frame.type === "snapshot") {
      const snapshot = value as FollowSnapshot;
      const waiter = this.snapshotWaiters.shift();
      if (waiter !== undefined) {
        waiter.resolve(snapshot);
        return;
      }
      this.adoptSnapshot(snapshot);
      if (this.opened && this.replayDone) this.replay(snapshot);
      return;
    }
    if (frame.type === "event") {
      const event = (value as { event?: SessionEvent }).event;
      if (event !== undefined) this.project(event, false);
      return;
    }
    // No "projection" branch: DSH 0.2.2-rc.5's follow frame union has no
    // projection member (verified in the #63 audit) — live projection updates
    // ride the dedicated session/observeProjections stream instead.
    if (frame.type === "assistant-stream") {
      const streamFrame = (value as { frame?: unknown }).frame;
      if (streamFrame !== undefined) this.acceptAssistantStreamFrame(streamFrame);
      return;
    }
  }

  /** D-01: fold one assistant-stream frame into timeline items. */
  private acceptAssistantStreamFrame(streamFrame: unknown): void {
    if (typeof streamFrame !== "object" || streamFrame === null) return;
    const frame = streamFrame as { type?: unknown };
    switch (frame.type) {
      case "start":
        this.streamFold.start(streamFrame);
        return;
      case "chunk":
        for (const item of this.streamFold.chunk(streamFrame)) this.item(item);
        return;
      case "end":
        for (const item of this.streamFold.end(streamFrame)) this.item(item);
        return;
      default:
        return;
    }
  }

  private adoptSnapshot(snapshot: FollowSnapshot): void {
    const values = snapshot.projections?.values;
    if (typeof values?.agentPreset === "string") this.currentPreset = values.agentPreset;
    // D-10: the projection map carries the normalized title (last-wins); it was
    // declared in the snapshot type but never read before.
    if (typeof values?.title === "string" && values.title !== "") this.title = values.title;
    if (values?.imageLimits !== undefined && values.imageLimits !== null)
      this.imageLimits = values.imageLimits;
    if (values?.sessionListMetadata?.blank === false) this.blank = false;
    this.planActive = values?.plan?.active === true;
    this.adoptPermission(values?.permissions);
    this.adoptSelection(values?.modelSelection?.next ?? values?.modelSelection?.lastUsed);
    if (values?.goal !== undefined) this.adoptGoalProjectionFrame(values.goal);
    // D-14: DSH's own accounting rides the snapshot too — adopt silently so a
    // reopened session starts from the host's accumulated totals; the next
    // projection frame emits from them.
    this.adoptTokenUsage(values?.tokenUsage, false);
    this.adoptSessionStats(values?.sessionStats);
    // Re-seed the sessionStats fold from the fresh snapshot baseline: the
    // adopted totals are the host's whole-log truth, and the fold continues
    // from them (lazy seed on the next live event).
    this.statsFold = undefined;
    this.adoptContextPressure(values?.contextPressure);
    // D-23a: the Team selection rides the snapshot on reopen.
    if (typeof values?.agentTeam?.enabled === "boolean") this.teamEnabled = values.agentTeam.enabled;
    // PC-05/D-05: a reopened child's snapshot is authoritative for both its
    // parent card and its own Paseo lifecycle status. DSH already folded the
    // turn timing, so a completed child does not need a new turn event.
    if (this.options.subagent !== undefined) {
      const timing = values?.subagentTiming;
      const boundary = values?.turnBoundary;
      const timingActive = timing?.active !== undefined && timing.active !== null;
      const boundaryOpen =
        boundary?.openTurnStartSeq !== undefined && boundary.openTurnStartSeq !== null;
      const activeTurn =
        boundaryOpen && typeof boundary?.lastTurn === "number" ? boundary.lastTurn : undefined;
      const timingSettled =
        timing?.lastTurnCompleted === true || timing?.lastTurnCompleted === false;
      if (timingActive || boundaryOpen) this.lastSubagentTurnEndState = undefined;
      if (this.currentTurn !== null) {
        const superseded =
          timingSettled ||
          (boundary !== undefined && boundary !== null && !boundaryOpen) ||
          (activeTurn !== undefined && activeTurn !== this.currentTurn.dshTurn);
        if (superseded) {
          const staleTurn = this.currentTurn;
          this.currentTurn = null;
          const staleOutcome = this.recordedTurnEndOutcome(snapshot, staleTurn.dshTurn);
          // Settle the superseded turn through the normal finish path so its
          // usage row is not lost; the snapshot announcement follows and wins
          // the final Paseo status.
          this.finishTurn(staleTurn, staleOutcome?.state ?? "completed", staleOutcome?.error);
        }
      }
    }
    if (values?.subagentTiming !== undefined) {
      this.adoptSubagentTiming(values.subagentTiming, false);
    }
    if (this.options.subagent !== undefined) {
      this.announceSnapshotSubagentState(snapshot);
    }
    // PC-05/D-05: recovery — children recorded in the parent's catalog
    // projection adopt exactly like live `subagent/catalog` events.
    for (const entry of values?.subagentCatalog ?? []) {
      if (typeof entry.id !== "string" || entry.id === "") continue;
      this.options.adoptSubagent?.({
        childId: entry.id,
        ...(typeof entry.mode === "string" ? { mode: entry.mode } : {}),
        ...(typeof entry.label === "string" ? { label: entry.label } : {}),
        ...(typeof entry.name === "string" ? { name: entry.name } : {}),
      });
    }
    // PC-10/D-16/C-03: open cards ride the baseline, so a reopened session
    // re-adopts (and re-renders) them instead of losing the interactive row.
    if (values?.actionCards !== undefined && values.actionCards !== null) {
      this.adoptActionCards(values.actionCards);
    }
    // D-23d fallback: bindings can predate the stream (an unpiped `gh pr view`
    // bound the projection with no record); adopt them like live frames. The
    // log replay that follows marks the urls its records covered, and a record
    // arriving for an already-adopted binding upgrades that row in place.
    if (values?.forgeChangeRequests !== undefined && values.forgeChangeRequests !== null) {
      this.adoptForgeBindings(values.forgeChangeRequests);
    }
  }

  private adoptPermission(permission: { currentValue?: string } | null | undefined): void {
    if (typeof permission?.currentValue === "string") {
      this.permissionPreset = permission.currentValue;
    }
  }

  private adoptSelection(
    selection: { provider?: string; model?: string; reasoningEffort?: string } | null | undefined,
  ): boolean {
    let changed = false;
    if (typeof selection?.provider === "string" && typeof selection.model === "string") {
      const next = `${selection.provider}/${selection.model}`;
      changed = next !== this.selectedModel;
      this.selectedModel = next;
    }
    if (typeof selection?.reasoningEffort === "string") {
      changed = changed || selection.reasoningEffort !== this.thinkingOption;
      this.thinkingOption = selection.reasoningEffort;
    }
    return changed;
  }

  private replay(snapshot: FollowSnapshot): void {
    for (const record of snapshot.records ?? []) {
      if (record.type === "event" && record.event !== undefined) this.project(record.event, true);
    }
    // A reconnect while an attempt is live carries the streamed prefix in the
    // snapshot baseline; the rows land after the durable replay, in order.
    const baseline = snapshot.assistantStream?.activeAttempt;
    if (baseline !== undefined) {
      for (const item of this.streamFold.adoptBaseline(baseline)) this.item(item);
    } else {
      // The snapshot is authoritative for in-flight attempts: with no active
      // attempt, a locally tracked partial is stale and must not keep consuming
      // frames or capture a later settlement under its provisional ids.
      this.streamFold.discardLive();
    }
  }

  private project(event: SessionEvent, replay: boolean): void {
    const data = (event.data ?? {}) as Record<string, unknown>;
    switch (event.type) {
      case "user/message":
        this.projectUserMessage(event, data);
        return;
      case "assistant/message":
        this.projectAssistantMessage(event, data, replay);
        return;
      case "assistant/attempt":
        // D-14: a settled attempt whose stream carried usage folds like a
        // settlement (dsh-token-meter usageOf's second arm). Live only: a
        // replayed log is already inside the snapshot baseline.
        if (!replay) {
          this.foldUsageSample(data.turn, data.step, usageSampleOf(data));
          this.foldStatsEvent(event, replay);
        }
        return;
      case "llm/retry-started":
        // dsh-token-meter: a retry closes the replacement slot so the retried
        // attempt's usage stacks instead of replacing the failed one.
        if (
          this.usageSlot !== null &&
          this.usageSlot.turn === data.turn &&
          this.usageSlot.step === data.step
        ) {
          this.usageSlot = null;
        }
        return;
      case "tool/call":
        this.projectToolCall(event, data);
        this.foldStatsEvent(event, replay);
        return;
      case "tool/result":
        this.projectToolResult(data);
        this.foldStatsEvent(event, replay);
        return;
      case "step/start":
      case "step/end":
        // sessionStats fold anchors (dsh-session-stats): the step boundaries
        // the provider's timeline does not consume but its usage rows report.
        this.foldStatsEvent(event, replay);
        return;
      case "turn/start":
        this.acceptTurnStart(data, replay);
        return;
      case "turn/end":
        this.acceptTurnEnd(data, replay);
        return;
      case "command/done":
        if (!replay) {
          this.options.emit({
            type: "session.notice",
            sessionId: this.options.id,
            notice: {
              id: `command-${String(data.commandId ?? event.seq)}`,
              severity: data.kind === "error" ? "error" : "info",
              title: "DSH command",
              description: typeof data.text === "string" ? data.text : undefined,
            },
          });
        }
        return;
      case "goal/change": {
        // D-08/C-01: the durable goal lifecycle event (dsh-goal GoalSnapshotChangeMeta
        // / GoalClearChangeMeta, dsh-api-session-controller lib/typert.host.js L3167/L3199)
        // folds into goal state and one structured timeline row — live changes only;
        // a replayed log adopts state silently (the snapshot baseline already carries it).
        const meta = this.parseGoalChangeMeta(data);
        if (meta === undefined) return;
        if (this.adoptGoalProjection(meta.projection) && !replay) {
          this.emitGoalItem(meta.operation, meta.projection, meta.cleared);
        }
        return;
      }
      case "plan/mode":
        this.setPlan(data.active === true, replay);
        return;
      case "agent-preset/selected":
        this.acceptPresetSelection(data, replay);
        return;
      case "model/selection":
        this.acceptModelSelection(data, replay);
        return;
      case "todo/write":
        this.projectTodoWrite(event, data);
        return;
      case "session/title":
        this.acceptTitle(data);
        return;
      case "compaction/start":
        this.projectCompactionStart(data);
        return;
      case "compaction/summary":
        this.projectCompactionSummary(data);
        return;
      case "compaction/end":
        this.projectCompactionEnd(data, replay);
        return;
      case "deliverables/presented":
        this.projectDeliverables(event, data, replay);
        return;
      case "subagent/catalog":
        // PC-05/D-05: one direct DSH child; the connection adopts it as a
        // Paseo subsession (deduplicated there by session id).
        this.projectSubagentCatalog(data);
        return;
      case "team/mode":
        // D-23a: the Team selection is a settings toggle, not a timeline row.
        this.setTeam(data.enabled === true, replay);
        return;
      case "team/member":
      case "team/task":
      case "team/message/queued":
        // D-23a follow-up: the team wire events the toggle's delivery left
        // unmapped (measured contract: dsh-agent-team/lib/typert.host.js —
        // SessionEventMap carries team/member, team/task,
        // team/message/queued and team/message/delivered). Paseo has no
        // team-board surface, so the honest mapping is notices.
        this.projectTeamEvent(event.type, data, replay);
        return;
      // `team/message/delivered` is deliberately unmapped: it is the transport
      // receipt for a queued row the timeline already carries — an item per
      // receipt is noise (same trade as `command/done`).
      case "job/registered":
        this.projectJobRegistered(data, replay);
        return;
      case "job/settled":
        this.projectJobSettled(data);
        return;
      case "plugin:forge-session/binding":
      case "plugin:client-ui-forge/worktree":
        this.projectForgeRecord(event);
        return;
      // `compaction/prune` is deliberately unmapped: it is the tool-result
      // shadow-price protocol (dsh-compaction-tool-result-pruner appends one per
      // pruned node, adjacent to each tool/result replacement), not a
      // conversation compaction — an item per prune would flood the timeline.
      default:
        return;
    }
  }

  /**
   * DSH records the preset a Session runs under on selection and, at the first
   * turn of an initially unrecorded Session, at composition time. Follow the
   * event so Paseo's mode names the effective preset even when the host changed
   * it outside Paseo's own `agentPresets/select` call.
   */
  private acceptPresetSelection(data: Record<string, unknown>, replay: boolean): void {
    const id = typeof data.agentPreset === "string" ? data.agentPreset : "";
    if (id === "" || id === this.currentPreset) return;
    this.currentPreset = id;
    if (replay || !this.opened) return;
    const cached = this.presetLabelCache.get(id);
    if (cached !== undefined && this.unavailablePresets[id] === undefined) {
      if (cached.id !== id && cached.id !== "") this.currentPreset = cached.id;
      this.emitConfig();
      return;
    }
    if (this.presets.some((preset) => preset.id === id)) {
      this.emitConfig();
      return;
    }
    void this.resolveRecordedPresetLabel().catch((error: unknown) => {
      console.log(`[dsh-web] resolving selected preset ${id} failed: ${asErrorMessage(error)}`);
    });
  }

  private projectUserMessage(event: SessionEvent, data: Record<string, unknown>): void {
    const source = data.source as
      | { kind?: unknown; rpcId?: unknown; worst?: unknown; notes?: unknown }
      | undefined;
    if (typeof source?.kind === "string" && source.kind.startsWith("advisor/")) {
      this.projectAdvisorNote(event, data, source);
      return;
    }
    // Injected context (runtime snapshot, skills, time) is a user/message too;
    // only the human's own prompt is a transcript entry.
    if (source?.kind !== "user") return;
    const rawText = textOf(data.content);
    if (rawText === null) return;
    const text = stripInjectedSystemPrompt(rawText, this.injectedSystemPrompt);
    if (text === null) return;
    const clientMessageId =
      typeof source.rpcId === "string" ? source.rpcId : `msg-${String(event.seq)}`;
    this.item(
      userMessageItem({
        id: `msg-${String(event.seq)}`,
        clientMessageId,
        text,
        // PC-02: the rewind anchor — the fork cut just before this message.
        // A message that opens the log has no earlier boundary to cut at.
        ...(event.seq > 0 ? { revertToken: event.seq - 1 } : {}),
      }),
    );
  }

  /**
   * dsh-advisor delivers notes as user/message with an `advisor/<slug>` source.
   * Paseo's timeline must show them even though they are not human prompts;
   * key on the durable event seq so a history replay upserts the same row.
   */
  private projectAdvisorNote(
    event: SessionEvent,
    data: Record<string, unknown>,
    source: { worst?: unknown; notes?: unknown },
  ): void {
    const severityOf = (value: unknown): "blocker" | "concern" | "nit" =>
      value === "blocker" || value === "concern" ? value : "nit";
    const rank = { nit: 1, concern: 2, blocker: 3 } as const;
    const notes = Array.isArray(source.notes) ? source.notes : [];
    let worst = severityOf(source.worst);
    const lines: string[] = [];
    for (const candidate of notes) {
      if (typeof candidate !== "object" || candidate === null) continue;
      const note = candidate as Record<string, unknown>;
      if (typeof note.note !== "string" || note.note.trim() === "") continue;
      const severity = severityOf(note.severity);
      if (rank[severity] > rank[worst]) worst = severity;
      const advisor =
        typeof note.advisorName === "string" && note.advisorName.trim() !== ""
          ? note.advisorName
          : typeof note.advisor === "string" && note.advisor.trim() !== ""
            ? note.advisor
            : "advisor";
      const evidence =
        typeof note.evidence === "string" && note.evidence.trim() !== ""
          ? `\nEvidence: ${note.evidence}`
          : "";
      const label = severity[0].toUpperCase() + severity.slice(1);
      lines.push(`${label} · ${advisor}: ${note.note}${evidence}`);
    }
    const rawText = textOf(data.content);
    const message =
      lines.length > 0
        ? `Advisor notes are advice, not instructions: verify before acting.\n\n${lines.join("\n\n")}`
        : rawText;
    if (message === null) return;
    this.item({
      id: `advisor-${String(event.seq)}`,
      type: "notification",
      level: worst === "blocker" ? "error" : worst === "concern" ? "warning" : "info",
      message,
    });
  }

  private projectAssistantMessage(
    event: SessionEvent,
    data: Record<string, unknown>,
    replay: boolean,
  ): void {
    const message = data.message as { content?: unknown } | undefined;
    const blocks = Array.isArray(message?.content)
      ? (message.content as Array<Record<string, unknown>>)
      : [];
    const text = blocks
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text as string)
      .join("");
    const reasoning = blocks
      .filter((block) => block.type === "reasoning" && typeof block.text === "string")
      .map((block) => block.text as string)
      .join("");
    // D-01: a streamed message settles into its provisional rows (upsert by
    // id) instead of emitting a second item under msg-<seq>.
    const streamedIds = this.streamFold.idsForDurable(
      Number(event.seq),
      data,
      replay,
    );
    if (streamedIds !== null) {
      if (text.trim().length > 0) this.item(assistantMessageItem(streamedIds.textId, text));
      if (reasoning.trim().length > 0)
        this.item(reasoningItem(streamedIds.reasoningId, reasoning));
    } else {
      if (text.trim().length > 0) this.item(assistantMessageItem(`msg-${String(event.seq)}`, text));
      if (reasoning.trim().length > 0)
        this.item(reasoningItem(`reasoning-${String(event.seq)}`, reasoning));
    }
    // D-14 (corrected 2026-11-25): DSH 0.2.2-rc.5's session/follow carries no
    // projection frames (dsh-api-session-controller SessionFollowFrame is
    // snapshot | event | assistant-stream; the "projection frame follows this
    // event" premise was false on the real wire), so the settlement's usage
    // figures are folded here from the event itself — the same sample the
    // host's own tokenUsage projection reads. A projection frame that does
    // arrive (the fake host, a future host) carries the same whole-log totals
    // and converges: the slot replacement makes the duplicate adoption a
    // no-op. The D-01 streamed-settlement seam above is untouched.
    if (!replay) {
      this.foldUsageSample(data.turn, data.step, usageSampleOf(data));
      this.foldStatsEvent(event, replay);
    }
  }

  private projectToolCall(event: SessionEvent, data: Record<string, unknown>): void {
    const callId = typeof data.callId === "string" ? data.callId : undefined;
    const name = typeof data.name === "string" ? data.name : undefined;
    if (callId === undefined || name === undefined) return;
    const record = toolCallItem({
      id: `tool-${String(event.seq)}`,
      callId,
      tool: name,
      input: parseArguments(data.arguments),
    });
    this.tools.set(callId, record);
    this.item(record.item);
  }

  /**
   * PC-10/D-16/C-03: adopt the actionCards projection (snapshot or frame).
   * One proposal = one plugin timeline item, upserted by its stable id; a
   * decision for the card settles the same item's data. Items whose serialized
   * data did not change are not re-emitted.
   *
   * DSH 0.3.0-rc.1 renames the card identity from the `propose_action` tool-call
   * id to `ActionCardId` — the id of the assistant message whose answer carried
   * the `action-card` block (dsh-action-cards src/projection.ts, stateVersion 4;
   * src/types.ts). The view is keyed by that id and the proposal/decision carry
   * it as `cardId`; the 0.2.2-rc.5 view carries `callId` instead. Reading a
   * 0.2.2-rc.5 view is not supported: a rollback needs the revert named in the
   * actActionCard comment below.
   */
  private adoptActionCards(value: unknown): void {
    if (typeof value !== "object" || value === null) return;
    const cards = value as { proposals?: unknown; decisions?: unknown };
    if (typeof cards.proposals !== "object" || cards.proposals === null) return;
    const decisions =
      typeof cards.decisions === "object" && cards.decisions !== null
        ? (cards.decisions as Record<string, unknown>)
        : {};
    for (const [key, raw] of Object.entries(cards.proposals as Record<string, unknown>)) {
      // PC-18: a projection is a FRAME, not a verb — it cannot be refused, only
      // named. A renamed field here is how card buttons died once (0.2.2-rc.5's
      // callId → 0.3.0-rc.1's cardId), so say which field instead of degrading
      // silently and rendering a card that answers to nobody.
      const drift = actionCardFrameIssue(raw);
      if (drift !== undefined && !this.cardDriftWarned.has(key)) {
        this.cardDriftWarned.add(key);
        console.warn(
          `[dsh-web] actionCards frame for ${key} does not match the declared shape: ${drift}`,
        );
      }
      const proposal = asCardProposal(raw, key);
      if (proposal === undefined) continue;
      const cardId = proposal.cardId;
      const decision = asCardDecision(decisions[cardId]);
      const data = { ...proposal, ...(decision === undefined ? {} : { decision }) };
      const serialized = JSON.stringify(data);
      if (this.actionCards.get(cardId) === serialized) continue;
      this.actionCards.set(cardId, serialized);
      this.item(actionCardItem(this.nativeId, cardId, data));
    }
  }

  /**
   * PC-10/D-16/C-03: apply a user action to one logged card — the round trip a
   * card button rides (Paseo plugin RPC → here → actionCards/act). The result
   * is the host's own verdict (accepted / settled+decision / refused /
   * unconfirmed); the settled decision also arrives as an actionCards
   * projection frame, which upserts the card item above.
   *
   * The wire parameter is `cardId` in 0.3.0-rc.1 (dsh-action-cards
   * lib/typert.host.js, actionCards/act parameter 1; it was `callId` typing
   * ToolCallId in 0.2.2-rc.5). A rollback to 0.2.2-rc.5 needs this one key
   * reverted.
   */
  async actActionCard(cardId: string, verb: string, payload?: Json): Promise<Json> {
    if (this.closed) throw new DshError("DSH session is closed", "SESSION_CLOSED");
    const result = await this.options.wire.call("actionCards/act", {
      agentId: this.nativeId,
      cardId,
      verb,
      ...(payload === undefined ? {} : { payload }),
    });
    if (!result.ok) throw new DshError(result.error.message, result.error.code);
    return result.value as Json;
  }

  /**
   * D-24: read one attachment's bytes back from the host's store
   * (session/attachment) — how a renderer turns a forwarded attachment ref
   * (tool-image item) into drawable data.
   */
  async attachment(attachment: Json): Promise<Json> {
    if (this.closed) throw new DshError("DSH session is closed", "SESSION_CLOSED");
    const result = await this.options.wire.call("session/attachment", {
      request: { sessionId: this.nativeId, attachment },
    });
    if (!result.ok) throw new DshError(result.error.message, result.error.code);
    return result.value as Json;
  }

  private projectToolResult(data: Record<string, unknown>): void {
    const message = data.message as
      | {
          toolCallId?: unknown;
          callId?: unknown;
          content?: unknown;
          isError?: unknown;
          source?: { callId?: unknown };
        }
      | undefined;
    let callId: string | undefined;
    if (typeof message?.toolCallId === "string") callId = message.toolCallId;
    else if (typeof message?.callId === "string") callId = message.callId;
    else if (typeof message?.source?.callId === "string") callId = message.source.callId;
    if (callId === undefined) return;
    const record = this.tools.get(callId);
    if (record === undefined) return;
    const output = textOf(message?.content) ?? undefined;
    const failed = message?.isError === true || data.error !== undefined;
    const updated = toolResultItem(record, {
      status: failed ? "failed" : "completed",
      ...(output === undefined ? {} : { output }),
      ...(failed ? { error: output ?? "DSH tool failed" } : {}),
    });
    this.tools.set(callId, updated);
    this.item(updated.item);
    // D-24: image blocks (screenshots, office renders) are attachment refs the
    // text-only projection drops — forward them as a plugin item so they are
    // visible to a renderer instead of vanishing with the result text.
    const images = imageAttachmentBlocks(message?.content);
    if (images.length > 0) this.item(toolImageItem(this.nativeId, callId, record.tool, images));
  }

  /**
   * D-02: every `todo/write` carries the complete replacement list
   * (whole-value rule, dsh-api-session-controller typert.host.js), so it maps
   * straight onto Paseo's native todo checklist; last write wins by emit order.
   */
  private projectTodoWrite(event: SessionEvent, data: Record<string, unknown>): void {
    if (!Array.isArray(data.todos)) return;
    const items = data.todos
      .filter((todo): todo is Record<string, unknown> => typeof todo === "object" && todo !== null)
      .filter((todo) => typeof todo.content === "string")
      .map((todo) => {
        const status =
          todo.status === "in_progress" || todo.status === "completed" ? todo.status : "pending";
        return {
          text: todo.content as string,
          completed: status === "completed",
          status: status as "pending" | "in_progress" | "completed",
        };
      });
    if (items.length === 0) return;
    this.item({ type: "todo", id: `todo-${String(event.seq)}`, items });
  }

  /**
   * D-12: `deliverables/presented` (the `present` tool) — data is
   * {turn, callId, files:[{path, description?}]}, measured in the installed
   * 0.2.2-rc.3 host (dsh-tool-present lib/index.js L98). Paseo's timeline has
   * no deliverable item type (ProviderTimelineItem, paseo plugin provider.ts
   * L516-536) and plugin cards are another stream's region, so the visible
   * reflection is a structured notice naming the presented paths. Replayed
   * history is skipped: a reopened session would otherwise surface one notice
   * per historical present, the same trade `command/done` makes.
   */
  /**
   * D-23a follow-up: one notice per new team member phase, task revision, or
   * queued team message. Replayed events are historical state — the summary at
   * open already carried them — so they stay silent (deliverables' trade).
   * Shapes are shape-checked against dsh-agent-team/lib/typert.host.js
   * (measured 2026-11-17): member {id, name, description, provider, context,
   * phase, error?}, task {id, revision, subject, description, status,
   * ownerId?, ownerName?, blockedBy[]}, message {id, senderId, senderName,
   * targetId, content}.
   */
  private projectTeamEvent(
    type: string,
    data: Record<string, unknown>,
    replay: boolean,
  ): void {
    if (replay) return;
    if (type === "team/member") {
      const member = (data.member ?? null) as Record<string, unknown> | null;
      const id = typeof member?.id === "string" ? member.id : undefined;
      const name = typeof member?.name === "string" ? member.name : undefined;
      const phase = typeof member?.phase === "string" ? member.phase : undefined;
      if (id === undefined || phase === undefined) return;
      const key = `member:${id}:${phase}`;
      if (this.teamSurfaced.has(key)) return;
      this.teamSurfaced.add(key);
      const error = typeof member?.error === "string" ? member.error : undefined;
      this.options.emit({
        type: "session.notice",
        sessionId: this.options.id,
        notice: {
          id: `team-member-${key}`,
          severity: phase === "failed" ? "warning" : "info",
          title: `Team member ${name ?? id} is ${phase}`,
          description: [
            typeof member?.description === "string" && member.description !== ""
              ? member.description
              : undefined,
            error,
          ]
            .filter((entry): entry is string => entry !== undefined)
            .join(" — "),
        },
      });
      return;
    }
    if (type === "team/task") {
      const task = (data.task ?? null) as Record<string, unknown> | null;
      const id = typeof task?.id === "string" ? task.id : undefined;
      const revision = typeof task?.revision === "number" ? task.revision : undefined;
      const subject = typeof task?.subject === "string" ? task.subject : undefined;
      const status = typeof task?.status === "string" ? task.status : undefined;
      if (id === undefined || revision === undefined || subject === undefined) return;
      const key = `task:${id}:${String(revision)}`;
      if (this.teamSurfaced.has(key)) return;
      this.teamSurfaced.add(key);
      const owner = typeof task?.ownerName === "string" ? task.ownerName : undefined;
      const blockedBy = Array.isArray(task?.blockedBy) ? task.blockedBy.length : 0;
      this.options.emit({
        type: "session.notice",
        sessionId: this.options.id,
        notice: {
          id: `team-task-${key}`,
          severity: status === "deleted" ? "info" : "info",
          title: `Team task: ${subject} — ${status ?? "unknown"}`,
          description: [
            typeof task?.description === "string" && task.description !== ""
              ? task.description
              : undefined,
            owner === undefined ? undefined : `owner: ${owner}`,
            blockedBy > 0 ? `blocked by ${String(blockedBy)} task(s)` : undefined,
          ]
            .filter((entry): entry is string => entry !== undefined)
            .join("\n"),
        },
      });
      return;
    }
    if (type === "team/message/queued") {
      const message = (data.message ?? null) as Record<string, unknown> | null;
      const id = typeof message?.id === "string" ? message.id : undefined;
      if (id === undefined) return;
      const key = `message:${id}`;
      if (this.teamSurfaced.has(key)) return;
      this.teamSurfaced.add(key);
      const sender = typeof message?.senderName === "string" ? message.senderName : undefined;
      const target = typeof message?.targetId === "string" ? message.targetId : undefined;
      const body = textOf(message?.content);
      this.options.emit({
        type: "session.notice",
        sessionId: this.options.id,
        notice: {
          id: `team-message-${key}`,
          severity: "info",
          title: `Team message from ${sender ?? "unknown"}`,
          description: [
            target === undefined ? undefined : `to ${target}`,
            body,
          ]
            .filter((entry): entry is string => entry !== undefined)
            .join("\n"),
        },
      });
    }
  }

  private projectDeliverables(
    event: SessionEvent,
    data: Record<string, unknown>,
    replay: boolean,
  ): void {
    if (replay) return;
    const files = Array.isArray(data.files) ? data.files : [];
    const paths: string[] = [];
    for (const file of files) {
      const path = (file as { path?: unknown } | null)?.path;
      if (typeof path === "string" && path !== "") paths.push(path);
    }
    if (paths.length === 0) return;
    this.options.emit({
      type: "session.notice",
      sessionId: this.options.id,
      notice: {
        id: `deliverable-${String(event.seq)}`,
        severity: "info",
        title: paths.length === 1 ? `Delivered ${basename(paths[0])}` : `Delivered ${paths.length} files`,
        description: paths.join("\n"),
      },
    });
  }

  /**
   * PC-05/D-05: one `subagent/catalog` event = one direct DSH child. Paseo's
   * provider contract has no subagent list surface, so the honest mapping is
   * the native one: a `tool_call` item with `detail.type: "sub_agent"` on this
   * session's timeline plus a subsession (`session.opened` with
   * `parentSessionId`/`toolCallId`) the daemon adopts under this agent.
   */
  private projectSubagentCatalog(data: Record<string, unknown>): void {
    const childId = typeof data.childId === "string" ? data.childId : undefined;
    if (childId === undefined) return;
    this.options.adoptSubagent?.({
      childId,
      ...(typeof data.mode === "string" ? { mode: data.mode } : {}),
      ...(typeof data.label === "string" ? { label: data.label } : {}),
      ...(typeof data.name === "string" ? { name: data.name } : {}),
    });
  }

  /**
   * The parent-side card for one adopted child: native `sub_agent` tool-call
   * detail carrying `childSessionId`, the id Paseo links the subsession to.
   */
  noteSubagent(childId: string, mode: string | undefined, label: string | undefined): void {
    if (this.subagentItems.has(childId)) return;
    const id = `subagent-${childId}`;
    const detail: ToolCallItem["detail"] = {
      type: "sub_agent",
      childSessionId: childId,
      log: `DSH subagent ${mode ?? "child"}${label === undefined ? "" : ` "${label}"`} started`,
      ...(mode === undefined ? {} : { subAgentType: mode }),
      ...(label === undefined ? {} : { description: label }),
    };
    const item: ToolCallItem = {
      type: "tool_call",
      id,
      callId: id,
      name: "subagent",
      detail,
      status: "running",
      error: null,
    };
    this.subagentItems.set(childId, item);
    this.item(item);
  }

  /**
   * The child's `subagentTiming` projection cut settles the card: a completed
   * last turn flips the row to completed with the accumulated active-turn time.
   */
  completeSubagent(
    childId: string,
    timing: { settledMs?: unknown; lastTurnCompleted?: unknown; active?: unknown },
  ): void {
    const record = this.subagentItems.get(childId);
    if (record === undefined || record.status !== "running") return;
    if (timing.active !== undefined && timing.active !== null) return;
    if (timing.lastTurnCompleted !== true) return;
    const settled =
      typeof timing.settledMs === "number"
        ? ` — ${(Math.round(timing.settledMs / 100) / 10).toFixed(1)}s active-turn time`
        : "";
    const item: ToolCallItem = {
      ...record,
      status: "completed",
      // The internal ToolCallItem detail union is wider than the SDK's
      // projection type; the emitted shape is the SDK's, so the cast names it.
      detail: { ...record.detail, log: `DSH subagent finished${settled}` } as ProviderToolCallDetail,
    };
    this.subagentItems.set(childId, item);
    this.item(item);
  }

  /** D-23a: adopt the Team selection from the `team/mode` event or projection. */
  private setTeam(enabled: boolean, replay: boolean): void {
    if (this.teamEnabled === enabled) return;
    this.teamEnabled = enabled;
    if (!replay && this.opened) this.emitConfig();
  }

  /**
   * D-03: the `job/registered` session event (dsh-jobs-local
   * recordSessionEvent: jobId, owner, kind, label, startedAt, toolCall?). The
   * card is a synthesized tool_call row keyed on the registry job id — not a
   * host tool call, so it never collides with the C-02 job_list/job_kill
   * toolDetail mappings. A live (non-replay) job also gets the Stop question
   * card and a `job/follow` stream that carries its output and a terminal
   * backstop.
   */
  private projectJobRegistered(data: Record<string, unknown>, replay: boolean): void {
    const jobId = typeof data.jobId === "string" ? data.jobId : undefined;
    const label = typeof data.label === "string" ? data.label : undefined;
    if (jobId === undefined || label === undefined) return;
    if (this.jobCards.has(jobId)) return;
    const description =
      typeof data.description === "string" && data.description.trim() !== ""
        ? data.description
        : undefined;
    const record = toolCallItem({
      id: `job-${jobId}`,
      callId: `job-${jobId}`,
      tool: "background_job",
      input: {
        label,
        ...(description === undefined ? {} : { description }),
        ...(typeof data.kind === "string" ? { kind: data.kind } : {}),
        ...(typeof data.startedAt === "number" ? { startedAt: data.startedAt } : {}),
      },
    });
    this.jobCards.set(jobId, record);
    this.item(record.item);
    if (replay) return;
    this.followLiveJob(jobId);
    // D-03/notification-flood (2026-11-18): the job's Stop affordance used to
    // be a permission request raised per live job, and every permission
    // request notifies every subscribed client. Kanban sessions register most
    // bash work as background jobs — 275 registrations across four sessions
    // in ~25 minutes (measured 2026-11-18) — and many run past any liveness
    // window (a 30s window still produced 6 permission requests per 30s), so
    // per-job permission cards are a notification firehose by construction.
    // The timeline card above already shows every job and its output;
    // stopping happens in the session (agents hold job/kill), not through
    // Paseo's permission plane.
  }

  /**
   * D-03: the `job/settled` session event (finishedAt, status, cause,
   * producerReported, detail?). Terminal statuses finalize the card;
   * `detail` is the host's terminal reason ("exit code: 3", a kill reason).
   */
  private projectJobSettled(data: Record<string, unknown>): void {
    const jobId = typeof data.jobId === "string" ? data.jobId : undefined;
    if (jobId === undefined) return;
    const status = data.status;
    const terminal =
      status === "completed" ? "completed" : status === "killed" ? "canceled" : status === "failed" ? "failed" : undefined;
    if (terminal === undefined) return;
    const detail = typeof data.detail === "string" ? data.detail : undefined;
    this.settleJobCard(jobId, terminal, detail ?? this.jobOutput.get(jobId));
    this.jobOutput.delete(jobId);
  }

  /**
   * D-23d: forward one forge plugin record (an ignorable `plugin:`-namespaced
   * event on the session/follow wire — measured in the installed asar
   * 0.2.2-rc.3; the optional forge bundle must be enabled for any to exist).
   * The payload is owner-defined JSON (BindingRecord / WorktreeRecord) adopted
   * verbatim into one forge-record plugin item; replay upserts the same row by
   * its seq-keyed id.
   */
  private projectForgeRecord(event: SessionEvent): void {
    const data = (event.data ?? {}) as Record<string, Json>;
    // D-23d fallback: a binding record accounts for its url — the projection
    // fallback must not re-surface it. When the fallback row already went out
    // (snapshot adoption precedes log replay), upgrade that row in place with
    // the record payload instead of emitting a duplicate.
    const url =
      event.type === "plugin:forge-session/binding" && typeof data.url === "string"
        ? data.url.replace(/\/+$/, "") // same normalization forgeBindingItemId keys ids on
        : undefined;
    if (url !== undefined) {
      this.forgeRecordUrls.add(url);
      if (this.forgeFallbackUrls.has(url)) {
        // `url` is data.url narrowed to string and normalized exactly the way
        // forgeBindingItemId keys ids on (same replace), so it is the argument.
        this.item(forgeRecordItem(event.seq, event.type, data, forgeBindingItemId(url)));
        return;
      }
    }
    this.item(forgeRecordItem(event.seq, event.type, data));
  }

  /**
   * D-23d fallback: surface forgeChangeRequests bindings the record path
   * missed. Measured (PR #39): an unpiped `gh pr view` binds the projection
   * from its own URL output and the host writes no binding record, so the
   * record-only mapping forwarded nothing. Both wire shapes carry rows of
   * {url, origin, dismissed}; dismissed bindings stay hidden.
   */
  private adoptForgeBindings(value: unknown): void {
    const bindings = Array.isArray(value)
      ? value
      : Array.isArray((value as { bindings?: unknown } | null | undefined)?.bindings)
        ? (value as { bindings: unknown[] }).bindings
        : [];
    for (const binding of bindings) {
      if (typeof binding !== "object" || binding === null) continue;
      const { url, origin, dismissed } = binding as {
        url?: unknown;
        origin?: unknown;
        dismissed?: unknown;
      };
      if (typeof url !== "string" || url === "" || dismissed === true) continue;
      const key = url.replace(/\/+$/, ""); // same normalization forgeBindingItemId keys ids on
      if (this.forgeRecordUrls.has(key) || this.forgeFallbackUrls.has(key)) continue;
      this.forgeFallbackUrls.add(key);
      this.item(forgeProjectionItem(url, typeof origin === "string" ? origin : undefined));
    }
  }

  /** Terminal backstop: a `job/follow` status frame when the settled event has not landed. */
  private settleJobCard(jobId: string, status: "completed" | "canceled" | "failed", output?: string): void {
    const record = this.jobCards.get(jobId);
    if (record === undefined || record.item.status !== "running") return;
    const updated = toolResultItem(record, {
      status,
      ...(output === undefined ? {} : { output }),
      ...(status === "failed" ? { error: output ?? "background job failed" } : {}),
    });
    this.jobCards.set(jobId, updated);
    this.item(updated.item);
  }

  /** `job/follow` one live job: accumulate output, settle the card on the terminal frame. */
  private followLiveJob(jobId: string): void {
    void followJob(
      this.options.wire,
      { jobId, ...(this.nativeId === "" ? {} : { sessionId: this.nativeId }) },
      (frame) => {
        if (frame.type === "output" && frame.text !== undefined) {
          this.jobOutput.set(
            jobId,
            appendBoundedTail(this.jobOutput.get(jobId) ?? "", frame.text),
          );
          return;
        }
        if (frame.type === "status" && isJobRow(frame.row)) {
          const row: JobRow = frame.row;
          const terminal =
            row.status === "completed"
              ? "completed"
              : row.status === "killed"
                ? "canceled"
                : row.status === "failed"
                  ? "failed"
                  : undefined;
          if (terminal !== undefined) {
            this.settleJobCard(jobId, terminal, row.detail ?? this.jobOutput.get(jobId));
            this.jobOutput.delete(jobId);
          }
        }
      },
    ).catch((error: unknown) => {
      // The follow is a live-view convenience; its loss must not touch the
      // session. The settled event is the durable terminal signal either way.
      console.log(`[dsh-web] job/follow for ${jobId} ended: ${asErrorMessage(error)}`);
    });
  }

  /**
   * D-03 seed: the job roster at attach. Registry rows the replay did not
   * card (unowned jobs are visible to every session and carry no
   * `job/registered` event in this log) appear here; rows already carded are
   * skipped. A refused or timed-out read degrades with a log line — the
   * settled events still drive every card that replayed.
   */
  private async seedJobs(): Promise<void> {
    if (this.closed || this.nativeId === "") return;
    try {
      const rows = await jobRows(this.options.wire, this.nativeId);
      for (const row of rows) {
        if (this.jobCards.has(row.id)) continue;
        if (row.status !== "running" && row.status !== "stopping") continue;
        this.projectJobRegistered(
          {
            jobId: row.id,
            kind: row.kind,
            label: row.label,
            ...(row.description === undefined ? {} : { description: row.description }),
            startedAt: row.startedAt,
          },
          false,
        );
      }
    } catch (error) {
      console.log(`[dsh-web] job/list seed skipped: ${asErrorMessage(error)}`);
    }
  }

  /**
   * D-10: store the host's title. Paseo's contract has no mid-session title
   * update, so a title minted mid-session surfaces on the next `session.opened`
   * (the reopen flow); a resumed session's title comes from the projection.
   */
  private acceptTitle(data: Record<string, unknown>): void {
    if (typeof data.title === "string" && data.title !== "") this.title = data.title;
  }

  /** D-13 conversation-compaction state by compactionId (start → summary → end). */
  private projectCompactionStart(data: Record<string, unknown>): void {
    const compactionId = typeof data.compactionId === "string" ? data.compactionId : undefined;
    if (compactionId === undefined) return;
    this.compactions.set(compactionId, { summarized: false, completed: false });
    this.item({
      type: "compaction",
      id: `compaction-${compactionId}`,
      status: "loading",
      // A /compact command carries sourceCommandId; automatic compaction does not.
      trigger: typeof data.sourceCommandId === "string" ? "manual" : "auto",
    });
  }

  private projectCompactionSummary(data: Record<string, unknown>): void {
    const compactionId = typeof data.compactionId === "string" ? data.compactionId : undefined;
    if (compactionId === undefined) return;
    const state = this.compactions.get(compactionId);
    if (state === undefined) this.compactions.set(compactionId, { summarized: true, completed: true });
    else {
      state.summarized = true;
      state.completed = true;
    }
    const preTokens =
      typeof data.shadowedTokenCount === "number" ? data.shadowedTokenCount : undefined;
    this.item({
      type: "compaction",
      id: `compaction-${compactionId}`,
      status: "completed",
      ...(preTokens === undefined ? {} : { preTokens }),
    });
  }

  private projectCompactionEnd(data: Record<string, unknown>, replay: boolean): void {
    const compactionId = typeof data.compactionId === "string" ? data.compactionId : undefined;
    if (compactionId === undefined) return;
    const state = this.compactions.get(compactionId);
    if (state !== undefined) state.completed = true;
    if (typeof data.error === "string" && data.error !== "") {
      if (!replay) {
        this.options.emit({
          type: "session.notice",
          sessionId: this.options.id,
          notice: {
            id: `compaction-${compactionId}`,
            severity: "warning",
            title: "Compaction failed",
            description: data.error,
          },
        });
      }
      return;
    }
    // An end without a summary: settle the loading item so it does not dangle.
    if (state === undefined || !state.summarized) {
      this.item({ type: "compaction", id: `compaction-${compactionId}`, status: "completed" });
    }
  }

  private acceptTurnStart(data: Record<string, unknown>, replay: boolean): void {
    this.blank = false;
    // Replay rebuilds the durable projection only. It must never take an id
    // from pendingTurns or replace the live currentTurn: snapshot history holds
    // every past turn/start, and shifting queued-prompt ids into that history
    // leaves the queued prompt starting later under a random id Paseo never saw.
    if (replay) return;
    const dshTurn = typeof data.turn === "number" ? data.turn : 0;
    let id = this.pendingTurns.shift() ?? `turn-${String(dshTurn)}-${randomUUID()}`;
    if (this.options.subagent !== undefined) {
      this.subagentAnnouncedState = "running";
      this.lastSubagentTurnEndState = undefined;
      if (this.subagentOpenTurnId !== undefined) id = this.subagentOpenTurnId;
      this.subagentOpenTurnId = id;
    }
    this.currentTurn = {
      id,
      dshTurn,
      startTotals: this.tokenUsage ? { ...this.tokenUsage } : undefined,
      startedAt: new Date().toISOString(),
    };
    this.options.emit({
      type: "session.turn",
      sessionId: this.options.id,
      turnId: id,
      state: "started",
    });
  }

  private acceptTurnEnd(data: Record<string, unknown>, replay: boolean): void {
    const turn = this.currentTurn;
    if (turn === null) {
      if (replay || this.options.subagent === undefined) return;
      const outcome = this.turnEndOutcome(data);
      this.lastSubagentTurnEndState = outcome.state;
      this.announceSubagentTurn(outcome.state, outcome.turnId, outcome.error);
      return;
    }
    if (replay) {
      // Reconnect reconciliation: the snapshot's history may contain the end of
      // the turn THIS connection is still tracking (it finished while the
      // socket was down). Settle that live turn — never a historical turn
      // Paseo never saw start — and ignore every other replayed turn/end.
      const dshTurn = typeof data.turn === "number" ? data.turn : undefined;
      if (dshTurn === undefined || dshTurn !== turn.dshTurn) return;
    }
    if (this.interruptTimer !== undefined) {
      clearTimeout(this.interruptTimer);
      this.interruptTimer = undefined;
    }
    const outcome = this.turnEndOutcome(data);
    if (this.options.subagent !== undefined) this.lastSubagentTurnEndState = outcome.state;
    this.finishTurn(turn, outcome.state, outcome.error);
  }

  private turnEndOutcome(data: Record<string, unknown>): {
    state: "completed" | "failed" | "canceled";
    error?: ProviderError;
    turnId: string;
  } {
    const reason = data.reason as
      | { kind?: unknown; error?: { message?: unknown; code?: unknown } }
      | undefined;
    const kind = typeof reason?.kind === "string" ? reason.kind : "completed";
    let state: "completed" | "failed" | "canceled" = "failed";
    if (kind === "completed") state = "completed";
    else if (kind === "aborted") state = "canceled";
    const error: ProviderError | undefined =
      state === "failed"
        ? {
            message:
              typeof reason?.error?.message === "string"
                ? reason.error.message
                : `DSH ended the turn with ${kind}`,
            ...(typeof reason?.error?.code === "string" ? { code: reason.error.code } : {}),
          }
        : undefined;
    const turn = typeof data.turn === "number" ? `turn-${String(data.turn)}` : "turn-settled";
    return { state, turnId: turn, ...(error === undefined ? {} : { error }) };
  }

  private adoptSubagentTiming(value: unknown, live: boolean): void {
    if (typeof value !== "object" || value === null) return;
    const timing = value as {
      settledMs?: unknown;
      active?: unknown;
      lastTurnCompleted?: unknown;
    };
    const rendered = JSON.stringify({
      settledMs: timing.settledMs ?? null,
      lastTurnCompleted: timing.lastTurnCompleted ?? null,
      active: timing.active !== undefined && timing.active !== null,
    });
    if (rendered !== this.lastSubagentTiming) {
      this.lastSubagentTiming = rendered;
      this.options.subagentSettled?.(timing);
    }
    if (live && this.options.subagent !== undefined) {
      if (timing.active !== undefined && timing.active !== null) {
        this.lastSubagentTurnEndState = undefined;
        this.announceSubagentTurn("running", "turn-active");
      } else if (timing.lastTurnCompleted === true) {
        this.announceSubagentTurn("completed", "turn-settled");
      } else if (
        timing.lastTurnCompleted === false &&
        this.lastSubagentTurnEndState !== undefined
      ) {
        this.announceSubagentTurn(this.lastSubagentTurnEndState, "turn-settled");
      }
    }
  }

  private recordedTurnEndOutcome(
    snapshot: FollowSnapshot,
    dshTurn?: number,
  ): { state: "completed" | "failed" | "canceled"; turnId: string; error?: ProviderError } | undefined {
    const records = snapshot.records;
    if (!Array.isArray(records)) return undefined;
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index];
      if (record?.type !== "event" || record.event?.type !== "turn/end") continue;
      const data = record.event.data ?? {};
      if (dshTurn !== undefined && data.turn !== dshTurn) continue;
      return this.turnEndOutcome(data);
    }
    return undefined;
  }

  private announceSnapshotSubagentState(snapshot: FollowSnapshot): void {
    const values = snapshot.projections?.values;
    const timing = values?.subagentTiming;
    const boundary = values?.turnBoundary;
    const boundaryTurn =
      typeof boundary?.lastTurn === "number" && boundary.lastTurn > 0
        ? `turn-${String(boundary.lastTurn)}`
        : undefined;
    if (timing !== undefined && timing !== null) {
      if (timing.active !== undefined && timing.active !== null) {
        this.lastSubagentTurnEndState = undefined;
        this.announceSubagentTurn("running", boundaryTurn ?? "turn-active");
        return;
      }
      if (timing.lastTurnCompleted === true) {
        const end = this.recordedTurnEndOutcome(snapshot);
        this.announceSubagentTurn("completed", end?.turnId ?? "turn-settled");
        return;
      }
      if (timing.lastTurnCompleted === false) {
        const end = this.recordedTurnEndOutcome(snapshot);
        this.announceSubagentTurn(end?.state ?? "failed", end?.turnId ?? "turn-settled");
        return;
      }
    }
    if (boundary === undefined || boundary === null) return;
    const turnId = boundaryTurn ?? "turn-snapshot";
    if (boundary.openTurnStartSeq !== undefined && boundary.openTurnStartSeq !== null) {
      this.lastSubagentTurnEndState = undefined;
      this.announceSubagentTurn("running", turnId);
      return;
    }
    if (typeof boundary.lastTurn === "number" && boundary.lastTurn > 0) {
      const end = this.recordedTurnEndOutcome(snapshot);
      this.announceSubagentTurn(end?.state ?? "completed", end?.turnId ?? turnId);
    }
  }

  private announceSubagentTurn(
    state: "running" | "completed" | "failed" | "canceled",
    turnId: string,
    error?: ProviderError,
  ): void {
    if (this.options.subagent === undefined) return;
    if (state === "running") {
      if (this.subagentAnnouncedState === "running") return;
      this.subagentAnnouncedState = "running";
      this.subagentOpenTurnId = turnId;
      this.options.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId,
        state: "started",
      });
      return;
    }
    if (this.subagentAnnouncedState === state) {
      this.subagentOpenTurnId = undefined;
      return;
    }
    const emitTurnId = this.subagentOpenTurnId ?? turnId;
    this.subagentAnnouncedState = state;
    this.subagentOpenTurnId = undefined;
    this.options.emit({
      type: "session.turn",
      sessionId: this.options.id,
      turnId: emitTurnId,
      state,
      ...(error === undefined ? {} : { error }),
    });
  }

  private finishTurn(
    turn: { id: string; dshTurn: number; startTotals: TokenBuckets | undefined; startedAt: string },
    state: "completed" | "failed" | "canceled",
    error: ProviderError | undefined,
  ): void {
    // A failed or canceled turn clears Paseo's pending permission cards
    // locally. Drop any open risk acknowledgement too, so a late Allow cannot
    // apply a preset the turn no longer has in front of the user.
    if (state !== "completed") this.cancelPendingAcknowledgements();
    this.currentTurn = null;
    // D-14: usage emission is projection-driven (the tokenUsage frame for the
    // last settlement already landed); finishTurn writes no figures of its own.
    // The per-session usage log the Flowly parser reads: one row per finished
    // turn carrying DSH's own numbers — the turn's delta of the tokenUsage
    // totals plus the sessionStats projection verbatim. Keyed by the DSH
    // session id — stable across resumes. A host that serves no tokenUsage
    // projection (no DSH figures available) writes no row rather than a
    // self-derived one.
    if (this.nativeId !== undefined && this.tokenUsage !== undefined) {
      const start = turn.startTotals ?? zeroBuckets();
      const now = this.tokenUsage;
      this.options.usageSink?.(this.nativeId, {
        time: new Date().toISOString(),
        turnId: turn.id,
        inputTokens: now.uncachedInputTokens - start.uncachedInputTokens,
        cachedInputTokens:
          now.cacheReadTokens + now.cacheWriteTokens - (start.cacheReadTokens + start.cacheWriteTokens),
        outputTokens: now.outputTokens - start.outputTokens,
        ...(this.sessionStats === undefined ? {} : { sessionStats: { ...this.sessionStats } }),
        startedAt: turn.startedAt,
        endedAt: new Date().toISOString(),
      });
    }
    const duplicateSubagentState =
      this.options.subagent !== undefined && this.subagentAnnouncedState === state;
    const emitTurnId = this.subagentOpenTurnId ?? turn.id;
    if (this.options.subagent !== undefined) {
      this.subagentAnnouncedState = state;
      this.subagentOpenTurnId = undefined;
    }
    if (!duplicateSubagentState) {
      this.options.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId: emitTurnId,
        state,
        ...(error === undefined ? {} : { error }),
      });
    }
  }

  /**
   * D-14: adopt DSH's tokenUsage totals verbatim and emit Paseo's session.usage
   * from them. Mapping onto ProviderUsage: inputTokens ← uncachedInputTokens,
   * cachedInputTokens ← cacheReadTokens + cacheWriteTokens (DSH splits the two
   * cache arms because pricing differs; its own prompt-side pressure sums them —
   * dsh-token-meter pressureFrom), outputTokens ← outputTokens. DSH 0.2.2-rc.3
   * publishes no cost figure on any surface, so totalCostUsd is never emitted.
   * Emissions are whole-log running totals (Paseo treats usage as a
   * last-write-wins snapshot), so no turnId is attached.
   */
  /**
   * D-14: fold one settlement's usage sample into the whole-log totals with
   * dsh-token-meter's own semantics (usage-projection.ts apply): the newest
   * (turn, step) sample replaces its predecessor, and a cleared slot (the
   * retry case) stacks. Live settlements only — the replayed log is already
   * inside the snapshot baseline this fold starts from, so replaying it would
   * count the same tokens twice.
   */
  private foldUsageSample(turn: unknown, step: unknown, sample: TokenBuckets | undefined): void {
    if (sample === undefined) return;
    if (typeof turn !== "number" || !Number.isFinite(turn)) return;
    if (typeof step !== "number" || !Number.isFinite(step)) return;
    const previous =
      this.usageSlot !== null && this.usageSlot.turn === turn && this.usageSlot.step === step
        ? this.usageSlot.buckets
        : undefined;
    if (previous !== undefined && tokenBucketsEqual(previous, sample)) return;
    const base = this.tokenUsage ?? zeroBuckets();
    this.tokenUsage = {
      uncachedInputTokens: base.uncachedInputTokens - (previous?.uncachedInputTokens ?? 0) + sample.uncachedInputTokens,
      outputTokens: base.outputTokens - (previous?.outputTokens ?? 0) + sample.outputTokens,
      cacheReadTokens: base.cacheReadTokens - (previous?.cacheReadTokens ?? 0) + sample.cacheReadTokens,
      cacheWriteTokens: base.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0) + sample.cacheWriteTokens,
    };
    this.usageSlot = { turn, step, buckets: sample };
    if (this.opened) this.emitUsage();
  }

  /**
   * Fold one durable event into the sessionStats state (audit fix: the
   * projection rides durable events; the frame channel does not exist). Live
   * events only — the snapshot baseline already carries the replayed history,
   * and the fold state re-seeds from it on every snapshot adoption.
   */
  private foldStatsEvent(event: SessionEvent, replay: boolean): void {
    if (replay) return;
    if (this.statsFold === undefined) {
      const s = this.sessionStats;
      this.statsFold = {
        turns: s?.turns ?? 0,
        steps: s?.steps ?? 0,
        llmMs: s?.llmMs ?? 0,
        toolMs: s?.toolMs ?? 0,
        ttftMs: s?.ttftMs ?? 0,
        ttftSteps: s?.ttftSteps ?? 0,
        decodeMs: s?.decodeMs ?? 0,
        decodeTokens: s?.decodeTokens ?? 0,
        lastTurn: typeof s?.lastTurn === "number" ? s.lastTurn : null,
        openStep: null,
        pendingCalls: {},
      };
    }
    const next = foldSessionStats(this.statsFold, {
      type: event.type,
      seq: event.seq,
      time: event.time,
      data: event.data,
    });
    if (next === undefined) return;
    this.statsFold = next;
    // The row-facing view stays the host's own shape: flat totals plus the
    // turn-end invariants (openStep null, pendingCalls empty — rows are
    // written at turn end, where the fold has already closed both).
    this.sessionStats = {
      turns: next.turns,
      steps: next.steps,
      llmMs: next.llmMs,
      toolMs: next.toolMs,
      ttftMs: next.ttftMs,
      ttftSteps: next.ttftSteps,
      decodeMs: next.decodeMs,
      decodeTokens: next.decodeTokens,
      ...(next.lastTurn === null ? {} : { lastTurn: next.lastTurn }),
    };
  }

  private adoptTokenUsage(value: unknown, emit: boolean): void {
    if (!isTokenBuckets(value)) return;
    const next = { ...value };
    const previous = this.tokenUsage;
    if (
      previous !== undefined &&
      previous.uncachedInputTokens === next.uncachedInputTokens &&
      previous.outputTokens === next.outputTokens &&
      previous.cacheReadTokens === next.cacheReadTokens &&
      previous.cacheWriteTokens === next.cacheWriteTokens
    ) {
      return;
    }
    this.tokenUsage = next;
    if (emit && this.opened) this.emitUsage();
  }

  /** DSH's sessionStats projection, verbatim; no Paseo field exists for it. */
  private adoptSessionStats(value: unknown): void {
    if (typeof value !== "object" || value === null) return;
    const stats = value as Record<string, unknown>;
    const numeric: DshSessionStats = {};
    for (const [key, entry] of Object.entries(stats)) {
      if (typeof entry === "number" && Number.isFinite(entry)) numeric[key] = entry;
    }
    this.sessionStats = numeric;
  }

  /** DSH's contextPressure: its prompt-size figure becomes contextWindowUsedTokens. */
  private adoptContextPressure(value: unknown): boolean {
    if (typeof value !== "object" || value === null) return false;
    const pressure = (value as { pressureTokens?: unknown }).pressureTokens;
    if (typeof pressure === "number" && Number.isFinite(pressure) && pressure >= 0) {
      if (this.pressureTokens === pressure) return false;
      this.pressureTokens = pressure;
      return true;
    }
    return false;
  }

  private usageOf(): ProviderUsage {
    const totals = this.tokenUsage;
    if (totals === undefined) throw new DshError("no DSH tokenUsage projection", "NO_USAGE");
    const model =
      this.selectedModel === undefined
        ? undefined
        : this.options.catalog()?.catalog.models.find((entry) => entry.id === this.selectedModel);
    return {
      inputTokens: totals.uncachedInputTokens,
      cachedInputTokens: totals.cacheReadTokens + totals.cacheWriteTokens,
      outputTokens: totals.outputTokens,
      ...(this.pressureTokens === undefined ? {} : { contextWindowUsedTokens: this.pressureTokens }),
      ...(model?.contextWindowMaxTokens === undefined
        ? {}
        : { contextWindowMaxTokens: model.contextWindowMaxTokens }),
    };
  }

  private emitUsage(): void {
    if (this.tokenUsage === undefined) return;
    const usage = this.usageOf();
    const key = JSON.stringify(usage);
    if (key === this.lastEmittedUsage) return;
    this.lastEmittedUsage = key;
    this.options.emit({ type: "session.usage", sessionId: this.options.id, usage });
  }

  private acceptModelSelection(data: Record<string, unknown>, replay: boolean): void {
    const changed = this.adoptSelection({
      provider: typeof data.provider === "string" ? data.provider : undefined,
      model: typeof data.model === "string" ? data.model : undefined,
      reasoningEffort: typeof data.reasoningEffort === "string" ? data.reasoningEffort : undefined,
    });
    if (changed && !replay && this.opened) this.emitConfig();
  }

  private setPlan(active: boolean, replay: boolean): void {
    if (this.planActive === active) return;
    this.planActive = active;
    if (!replay && this.opened) this.emitConfig();
  }

  /**
   * D-08/C-01: the goal domain. State folds from the `goal` projection (follow
   * snapshot, projection frames) and `goal/change` events; the seven verbs map
   * onto the host's `goals/*` methods (dsh-goal/lib/typert.host.js L200-L596).
   * Mutating verbs are compare-and-set on the adopted {id, revision}; a host
   * refusal surfaces as a failed prompt result, never a silent no-op.
   */

  /** Adopt one `goal` projection value; true when the visible state changed. */
  private adoptGoalProjectionFrame(value: unknown): boolean {
    const projection = parseGoalProjection(value);
    if (projection === undefined) return false;
    return this.adoptGoalProjection(projection);
  }

  private adoptGoalProjection(next: GoalProjection): boolean {
    const key = JSON.stringify([next.goal, next.roundsStarted]);
    const previous =
      this.goal === undefined
        ? undefined
        : JSON.stringify([this.goal.goal, this.goal.roundsStarted]);
    this.goal = next;
    return key !== previous;
  }

  /** Parse one `goal/change` event payload into a projection plus its verb. */
  private parseGoalChangeMeta(
    data: Record<string, unknown>,
  ): { operation: string; projection: GoalProjection; cleared?: { id: string; revision: number } } | undefined {
    if (data.operation === "clear") {
      const cleared = data.cleared as { id?: unknown; revision?: unknown } | undefined;
      if (typeof cleared?.id !== "string" || typeof cleared.revision !== "number") return undefined;
      return {
        operation: "clear",
        cleared: { id: cleared.id, revision: cleared.revision },
        projection: {
          goal: null,
          roundsStarted: this.goal?.roundsStarted ?? 0,
          ...(typeof data.clearedAt === "number" ? { updatedAt: data.clearedAt } : {}),
        },
      };
    }
    const goal = parseGoalSnapshot(data.goal);
    if (goal === undefined) return undefined;
    return {
      operation: typeof data.operation === "string" ? data.operation : "unknown",
      projection: {
        goal,
        roundsStarted: typeof data.roundsStarted === "number" ? data.roundsStarted : 0,
        ...(typeof data.createdAt === "number" ? { createdAt: data.createdAt } : {}),
        ...(typeof data.updatedAt === "number" ? { updatedAt: data.updatedAt } : {}),
      },
    };
  }

  /** One structured timeline row per live goal-state change. */
  private emitGoalItem(
    operation: string,
    projection: GoalProjection,
    cleared?: { id: string; revision: number },
  ): void {
    const goal = projection.goal;
    const id =
      goal === null
        ? `goal-cleared-${cleared?.id ?? "unknown"}-${String(cleared?.revision ?? 0)}`
        : `goal-${goal.id}-${operation}-${String(goal.revision)}`;
    this.item({
      id,
      type: "notification",
      level: goal?.phase === "blocked" ? "warning" : "info",
      message: goalMessage(operation, projection),
    });
  }

  /** The current compare-and-set ref, fetched from the host when state is unknown. */
  private async goalRef(): Promise<{ id: string; revision: number } | undefined> {
    if (this.goal !== undefined && this.goal.goal !== null) {
      return { id: this.goal.goal.id, revision: this.goal.goal.revision };
    }
    const view = await this.goalGet();
    if (view === undefined || view === null) return undefined;
    this.adoptGoalProjection(goalProjectionOfView(view));
    return { id: view.id, revision: view.revision };
  }

  private async goalGet(): Promise<GoalView | undefined> {
    const result = await this.options.wire.call("goals/get", { agentId: this.nativeId });
    if (!result.ok) throw new DshError(result.error.message, result.error.code);
    if (result.value === undefined || result.value === null) return undefined;
    return result.value as GoalView;
  }

  private async goalMutation(
    method: "goals/clear" | "goals/pause" | "goals/resume" | "goals/complete",
    ref: { id: string; revision: number },
  ): Promise<void> {
    const result = await this.options.wire.call(method, { agentId: this.nativeId, ref });
    if (!result.ok) throw new DshError(result.error.message, result.error.code);
  }

  /**
   * The `/goal` command plane mapped onto the host's goals/* methods. The parse
   * mirrors the host command grammar (dsh-command-goal parseGoalCommand); the
   * one extension is `complete`, the wire verb the host grammar does not name.
   */
  private async goalCommand(prompt: ProviderPrompt): Promise<void> {
    const raw = prompt.input.type === "command" ? prompt.input.arguments.trim() : "";
    try {
      const text = await this.runGoalCommand(raw);
      // Read-only and no-op outcomes carry their text as a timeline row; the
      // mutating verbs' rows come from the host's own `goal/change` events.
      if (text !== undefined) {
        this.item({ id: `goal-cmd-${prompt.clientMessageId}`, type: "notification", level: "info", message: text });
      }
      this.options.emit({
        type: "session.prompt_result",
        sessionId: this.options.id,
        clientMessageId: prompt.clientMessageId,
        result: { type: "completed" },
      });
    } catch (error) {
      const dsh = error instanceof DshError ? error : new DshError(describeGoalError(error), "internal");
      this.failPrompt(prompt.clientMessageId, dsh.message, dsh.code);
    }
  }

  private async runGoalCommand(raw: string): Promise<string | undefined> {
    if (raw === "") {
      const view = await this.goalGet();
      if (view === undefined) return "No goal is currently set.";
      const projection = goalProjectionOfView(view);
      this.adoptGoalProjection(projection);
      return goalMessage("show", projection);
    }
    const control = raw.toLowerCase();
    if (control === "clear") {
      const ref = await this.goalRef();
      if (ref === undefined) return "No goal to clear.";
      await this.goalMutation("goals/clear", ref);
      return undefined;
    }
    if (control === "pause" || control === "resume" || control === "complete") {
      const method = control === "pause" ? "goals/pause" : control === "resume" ? "goals/resume" : "goals/complete";
      const ref = await this.goalRef();
      if (ref === undefined) {
        throw new DshError(`No goal is currently set; /goal ${control} requires one.`, "GOAL_NOT_FOUND");
      }
      // State and its timeline row come from the host's durable `goal/change`
      // event; adopting the call result here as well would swallow the row
      // (the event would then fold into an unchanged key).
      await this.goalMutation(method, ref);
      return undefined;
    }
    if (control === "edit") {
      throw new DshError(
        "Goal editing requires a replacement objective. Usage: /goal [<objective>|clear|edit <objective>|pause|resume]",
        "GOAL_INVALID_EDIT",
      );
    }
    if (/^edit(?=\s)/iu.test(raw)) {
      const objective = raw.slice(4).trim();
      const ref = await this.goalRef();
      if (ref === undefined) {
        throw new DshError("No goal is currently set; /goal edit requires one.", "GOAL_NOT_FOUND");
      }
      const current = this.goal?.goal;
      // goal.goal is null until the host's first goal snapshot lands; treating
      // null like unset keeps the edit branch on goals/edit instead of crashing
      // on a null phase read (found by the typecheck, not by a run).
      if (current !== undefined && current !== null && current.phase === "complete") {
        // The host replaces a complete goal with a fresh one (dsh-command-goal edit branch).
        await this.goalCreate(objective);
      } else {
        await this.goalWireCall("goals/edit", { agentId: this.nativeId, ref, request: { objective } });
      }
      return undefined;
    }
    // Anything else is an objective (the host grammar: arbitrary input creates).
    await this.goalCreate(raw);
    return undefined;
  }

  private async goalCreate(objective: string): Promise<void> {
    await this.goalWireCall("goals/create", {
      agentId: this.nativeId,
      request: { objective },
    });
  }

  private async goalWireCall(endpoint: string, args: unknown): Promise<unknown> {
    const result = await this.options.wire.call(endpoint, args);
    if (!result.ok) throw new DshError(result.error.message, result.error.code);
    return result.value;
  }

  private async loadPermissionCatalog(required = false): Promise<void> {
    const result = await this.options.wire.call("permissionPresets/catalog", {});
    this.noteCapability("permissionPresets/catalog", result);
    if (!result.ok) {
      if (required && result.error.code !== "gateway/method-unavailable") {
        throw new DshError(
          `DSH could not refresh the permission catalog: ${result.error.message}`,
          result.error.code,
        );
      }
      return;
    }
    const value = result.value as { options?: unknown; defaultPreset?: unknown } | null;
    if (!Array.isArray(value?.options)) {
      if (required) {
        throw new DshError(
          "DSH returned a malformed permission catalog",
          "PERMISSION_CATALOG_MALFORMED",
        );
      }
      return;
    }
    const options: PermissionOption[] = [];
    for (const entry of value.options) {
      if (typeof entry !== "object" || entry === null) continue;
      const option = entry as {
        value?: unknown;
        name?: unknown;
        description?: unknown;
        requiresConfirmation?: unknown;
      };
      if (typeof option.value !== "string" || typeof option.name !== "string") continue;
      options.push({
        value: option.value,
        name: option.name,
        ...(typeof option.description === "string" ? { description: option.description } : {}),
        ...(option.requiresConfirmation === true ? { requiresConfirmation: true as const } : {}),
      });
    }
    this.permissionOptions = options;
    this.permissionDefaultPreset =
      typeof value.defaultPreset === "string" && value.defaultPreset !== ""
        ? value.defaultPreset
        : undefined;
  }

  private async loadPresets(): Promise<void> {
    const result = await this.options.wire.call("agentPresets/list", {});
    this.noteCapability("agentPresets/list", result);
    this.presetsAvailable = result.ok;
    if (result.ok) {
      const roster = presetRosterFromHost(result.value);
      this.presets = roster.presets;
      this.unavailablePresets = roster.unavailable;
    }
    await this.resolveRecordedPresetLabel();
  }

  /**
   * DSH 0.4.0-alpha.1: when a Session records a preset id absent from the
   * filtered `agentPresets/list` roster (for example a preset hidden from the
   * picker), ask `agentPresets/label` for its display metadata instead of
   * silently showing the default preset. Cached per session and refreshed when
   * the recorded preset changes or the session opens. Older hosts without the
   * endpoint fall back to the recorded id.
   */
  private async resolveRecordedPresetLabel(): Promise<void> {
    if (!this.presetsAvailable) return;
    // DSH 0.4.1 returns effective display metadata for hidden/legacy ids in
    // `agentPresets/list` (its `unavailable` map), and the label endpoint now
    // names the Session's effective preset. Follow the effective id when it is
    // offered, so a legacy alias (cordis -> standard) reports the mode DSH
    // actually runs. Older hosts fall back to the label endpoint or the id.
    for (let hop = 0; hop < 4; hop++) {
      const id = this.currentPreset;
      if (id === undefined || id === "" || id === PLAN_MODE_ID) return;
      if (this.presets.some((preset) => preset.id === id)) return;
      const hidden = this.unavailablePresets[id];
      if (hidden !== undefined) {
        this.presetLabelCache.set(id, hidden);
        if (hidden.id !== id && hidden.id !== "") {
          this.presetLabelCache.set(hidden.id, hidden);
          this.currentPreset = hidden.id;
          if (this.opened) this.emitConfig();
          continue;
        }
        if (this.opened) this.emitConfig();
        return;
      }
      if (this.presetLabelCache.has(id) || this.presetLabelInFlight.has(id)) return;
      if (this.nativeId === "") return;
      this.presetLabelInFlight.add(id);
      let entry: PresetEntry;
      try {
        const result = await this.options.wire.call("agentPresets/label", { agentId: this.nativeId });
        this.noteCapability("agentPresets/label", result);
        if (result.ok) {
          entry = presetLabelFromHost(id, result.value) ?? { id, label: id, isDefault: false };
        } else {
          if (result.error.code !== "gateway/method-unavailable") {
            console.log(
              `[dsh-web] agentPresets/label for ${id} refused: ${result.error.message} (${result.error.code})`,
            );
          }
          entry = { id, label: id, isDefault: false };
        }
      } catch (error) {
        console.log(`[dsh-web] agentPresets/label for ${id} failed: ${asErrorMessage(error)}`);
        entry = { id, label: id, isDefault: false };
      } finally {
        this.presetLabelInFlight.delete(id);
      }
      this.presetLabelCache.set(id, entry);
      if (entry.id !== id && entry.id !== "") {
        this.presetLabelCache.set(entry.id, entry);
        if (this.currentPreset === id) {
          this.currentPreset = entry.id;
          if (this.opened) this.emitConfig();
        }
      } else if (this.currentPreset === id && this.opened) {
        this.emitConfig();
      }
      return;
    }
  }

  /** The mode entry for a recorded preset missing from the filtered roster. */
  private recordedPresetFallback(): PresetEntry | undefined {
    if (!this.presetsAvailable) return undefined;
    const id = this.currentPreset;
    if (id === undefined || id === "" || id === PLAN_MODE_ID) return undefined;
    if (this.presets.some((preset) => preset.id === id)) return undefined;
    return (
      this.unavailablePresets[id] ??
      this.presetLabelCache.get(id) ?? { id, label: id, isDefault: false }
    );
  }

  /**
   * DSH 0.4.0-alpha.1 recovery: an idle adopted ordinary Session whose state
   * still carries queued or pending input is woken once so the host consumes
   * it in order. The 0.4 readState reports `active: true` for any agent loaded
   * in memory (that is where a non-empty queue lives), so only `running: true`
   * means an active turn. Running-turn, empty, fresh and subagent Sessions are
   * skipped; an older host without the endpoint records method-unavailable and
   * continues.
   */
  private async maybeResumeQueue(): Promise<void> {
    if (!this.adoptedExisting || this.resumeQueueCalled) return;
    if (this.options.subagent !== undefined) return;
    if (this.nativeId === "") return;
    const value = this.adoptedState as
      | { running?: unknown; active?: unknown; queue?: unknown; pendingInput?: unknown }
      | null
      | undefined;
    if (typeof value !== "object" || value === null) return;
    if (value.running === true) return;
    const queued = Array.isArray(value.queue) && value.queue.length > 0;
    const pending = Array.isArray(value.pendingInput) && value.pendingInput.length > 0;
    if (!queued && !pending) return;
    this.resumeQueueCalled = true;
    try {
      const result = await this.options.wire.call("session/resumeQueue", {
        request: { sessionId: this.nativeId },
      });
      this.noteCapability("session/resumeQueue", result);
      if (!result.ok && result.error.code !== "gateway/method-unavailable") {
        console.log(
          `[dsh-web] session/resumeQueue for ${this.nativeId} refused: ${result.error.message} (${result.error.code})`,
        );
      }
    } catch (error) {
      console.log(`[dsh-web] session/resumeQueue for ${this.nativeId} failed: ${asErrorMessage(error)}`);
    }
  }

  /**
   * Select one agent preset. DSH records the preset on the Session's first turn
   * and then keeps that composition, so this is a pre-first-turn action; after
   * that the provider refuses instead of silently doing nothing.
   */
  private async applyModelSelection(changes: ProviderConfigChanges): Promise<void> {
    if (changes.model === undefined && changes.thinkingOption === undefined) return;
    const model = changes.model === null ? undefined : (changes.model ?? this.selectedModel);
    const effort =
      changes.thinkingOption === null ? undefined : (changes.thinkingOption ?? this.thinkingOption);
    const parsed = model === undefined ? undefined : parseModelId(model);
    if (parsed === undefined) {
      throw new DshError("Choose a model before changing effort", "NO_MODEL");
    }
    // A subagent child cannot be addressed by a plain session id: the host refuses
    // that with session/agent-busy ("subagent Sessions require their durable parent
    // address"), so 0.3.0 serves child model selection on its own endpoint.
    const subagent = this.options.subagent;
    const selected =
      subagent === undefined
        ? await this.options.wire.call("session/selectModel", {
            request: {
              sessionId: this.nativeId,
              provider: parsed.provider,
              model: parsed.model,
              ...(effort === undefined ? {} : { reasoningEffort: effort }),
            },
          })
        : await this.options.wire.call("subagents/selectModelByUser", {
            request: {
              childSessionId: subagent.dshSessionId,
              provider: parsed.provider,
              model: parsed.model,
              ...(effort === undefined ? {} : { reasoningEffort: effort }),
            },
          });
    if (!selected.ok) throw new DshError(selected.error.message, selected.error.code);
    this.selectedModel = model;
    this.thinkingOption = effort;
  }

  /**
   * Push Paseo's requested model onto the session before its first turn.
   *
   * session/create accepts no model (see the PC-11 note on open), so a session
   * otherwise runs whatever the composed profile's agent-default-model says and
   * silently disagrees with the model Paseo records. The host's own selection is
   * adopted by startFollow, so this must run after it or the adoption wins.
   *
   * A host refusal is a notice, never a throw: the agent must still get a working
   * session, but the divergence is announced rather than hidden — hiding it is the
   * defect this method exists to fix. Absent config.model means Paseo expressed no
   * preference, so the host default stands untouched.
   */
  private async applyRequestedModel(): Promise<void> {
    const requested = this.config.model;
    if (typeof requested !== "string" || requested === "") return;
    const effort = this.config.thinkingOption;
    if (
      requested === this.selectedModel &&
      (effort === undefined || effort === this.thinkingOption)
    ) {
      return;
    }
    // session/selectModel's doc says it selects "after explicitly resuming the
    // Session", and an earlier build tried a separate resume call first. That
    // call never existed on this HTTP API: `session/resume` is absent from the
    // session-controller descriptor table in BOTH 0.2.2-rc.5 and 0.3.0-rc.1 (it
    // exists only on the JSON-RPC SDK surface), so every open logged
    // `resume=refused:carrier` against a 404. No resume call is needed: the
    // selectModel handler resolves the Agent itself, resuming a Session that is
    // not live (dsh-api-session-controller src/commands.ts selectModel ->
    // resolveAgent -> agent.ts resolve()), and a Session this open just created is
    // already live. The follow snapshot above still adopts the host's own
    // selection first, so this call is what makes Paseo's choice win.
    //
    // A refusal is information, not failure: the agent must still open, so the
    // outcome is reported on one line either way.
    let selectState = "unrun";
    try {
      await this.applyModelSelection({
        model: requested,
        ...(effort === undefined ? {} : { thinkingOption: effort }),
      });
      selectState = "ok";
    } catch (error) {
      selectState = error instanceof DshError ? `refused:${error.code}` : "refused:error";
      this.options.emit({
        type: "session.notice",
        sessionId: this.options.id,
        notice: {
          id: "model-selection-unapplied",
          severity: "warning",
          title: "Requested model not applied",
          description: `DSH rejected the requested model ${requested} (${
            error instanceof Error ? error.message : String(error)
          }), so this agent runs ${this.selectedModel ?? "the host default"} instead.`,
        },
      });
    }
    console.log(
      `[dsh-web] model.apply ${this.nativeId.slice(0, 8)} requested=${requested} select=${selectState} selected=${this.selectedModel ?? "none"}`,
    );
  }

  private async applyPermissionSetting(
    value: unknown,
    acknowledged = false,
  ): Promise<void> {
    if (value === undefined) return;
    if (typeof value !== "string") {
      throw new DshError("The permission preset must be a string", "INVALID_SETTING");
    }
    const option = this.permissionOptions.find((candidate) => candidate.value === value);
    if (option === undefined) {
      throw new DshError(
        `DSH has no permission preset ${JSON.stringify(value)}`,
        "INVALID_SETTING",
      );
    }
    if (permissionNeedsAcknowledgement(option) && !acknowledged) {
      throw new DshError(
        `DSH requires an explicit risk acknowledgement before "${option.name}" can be applied`,
        "PERMISSION_ACKNOWLEDGEMENT_REQUIRED",
      );
    }
    // DSH 0.3.0 serves the switch as a Remote call; the slash command was a text
    // proxy for it and still works on an older host. Prefer the call, and only fall
    // back when the host does not offer it — a refused preset must surface as a
    // refusal rather than be retried as a command line.
    const set = await this.options.wire.call("permissionPresets/set", {
      request: { sessionId: this.nativeId, preset: value },
    });
    if (set.ok) {
      // The host answers with the effective selection, which can differ from the
      // request (a configured key, or `custom`), so adopt its answer.
      const effective = (set.value as { currentValue?: unknown } | null)?.currentValue;
      this.permissionPreset = typeof effective === "string" ? effective : value;
      return;
    }
    if (set.error.code !== "gateway/method-unavailable") {
      throw new DshError(set.error.message, set.error.code);
    }
    await this.runLine(`/permission ${value}`);
    this.permissionPreset = value;
  }

  /**
   * Raise Paseo's own permission card for one gated preset. The configure
   * request settles before the user answers; the answer arrives on the control
   * path and an Allow runs `applyAcknowledgedPreset` after it.
   */
  private raisePermissionAcknowledgement(option: PermissionOption): void {
    const id = `dsh-permission-ack-${randomUUID()}`;
    const request = buildPermissionAcknowledgementRequest(option, id);
    this.pendingAcknowledgements.set(id, { preset: option.value, option });
    try {
      this.options.emit({
        type: "session.permission",
        sessionId: this.options.id,
        request,
      });
    } catch (error) {
      this.pendingAcknowledgements.delete(id);
      throw error;
    }
  }

  /**
   * Finish an allowed acknowledgement after the configure already settled. The
   * catalog is re-read so a preset the host withdrew while the card was open is
   * never written. A withdrawal or refusal becomes a warning notice because no
   * configure request is left to fail.
   */
  private async applyAcknowledgedPreset(entry: {
    preset: string;
    option: PermissionOption;
  }): Promise<void> {
    try {
      if (this.closed || entry.preset === this.permissionPreset) return;
      await this.loadPermissionCatalog(true);
      if (this.closed) return;
      if (!this.permissionOptions.some((candidate) => candidate.value === entry.preset)) {
        this.options.emit({
          type: "session.notice",
          sessionId: this.options.id,
          notice: {
            id: `permission-ack-withdrawn-${entry.preset}`,
            severity: "warning",
            title: "Permission preset not applied",
            description: `DSH no longer offers the permission preset "${entry.option.name}".`,
          },
        });
        this.emitConfig();
        return;
      }
      await this.applyPermissionSetting(entry.preset, true);
      if (this.closed) return;
      this.emitConfig();
    } catch (error) {
      if (this.closed) return;
      this.options.emit({
        type: "session.notice",
        sessionId: this.options.id,
        notice: {
          id: `permission-ack-failed-${entry.preset}`,
          severity: "warning",
          title: "Permission preset not applied",
          description: `DSH could not apply the permission preset "${entry.option.name}": ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      });
    }
  }

  /**
   * Drop pending risk acknowledgements without applying anything. Paseo's
   * `clearPendingPermissions` prompt flag and every close path come through
   * here, so a late Allow can never change a closed or superseded session.
   */
  cancelPendingAcknowledgements(): void {
    if (this.pendingAcknowledgements.size === 0) return;
    const pending = [...this.pendingAcknowledgements.keys()];
    this.pendingAcknowledgements.clear();
    for (const permissionId of pending) {
      this.options.emit({
        type: "session.permission_resolved",
        sessionId: this.options.id,
        permissionId,
      });
    }
  }

  /**
   * Paseo sent a prompt carrying clearPendingPermissions while earlier session
   * work is still queued. Cancel what is pending now and make the next
   * acknowledgement request decline instead of raising a superseded card.
   */
  requestClearPendingPermissions(): void {
    this.cancelPendingAcknowledgements();
    this.clearAcknowledgementDeferred = true;
  }

  /** The queued configure finished without consuming the deferred clear. */
  clearDeferredAcknowledgement(): void {
    this.clearAcknowledgementDeferred = false;
  }

  private async selectPreset(id: string): Promise<void> {
    if (!this.blank) {
      throw new DshError(
        "DSH fixes the agent preset at the session's first turn — start a new agent to change it",
        "PRESET_LOCKED",
      );
    }
    if (this.presets.length > 0 && !this.presets.some((preset) => preset.id === id)) {
      throw new DshError(`DSH has no agent preset ${JSON.stringify(id)}`, "INVALID_MODE");
    }
    const selected = await this.options.wire.call("agentPresets/select", {
      agentId: this.nativeId,
      agentPreset: id,
    });
    if (!selected.ok) throw new DshError(selected.error.message, selected.error.code);
    // DSH 0.3.0 adds agentPresets/composed: what the live agent is composed
    // under, which is the registry's answer rather than our request — an alias
    // or a default can differ from the id we asked for. Asking costs one call and
    // keeps the mode the UI shows honest; when the host cannot answer, the
    // requested id stands.
    const composed = await this.options.wire.call("agentPresets/composed", {
      agentId: this.nativeId,
    });
    this.currentPreset =
      composed.ok && typeof composed.value === "string" ? composed.value : id;
    await this.resolveRecordedPresetLabel();
  }

  private emitConfig(): void {
    const catalog = this.options.catalog()?.catalog;
    const { modes, mode: presetMode } = modesFromPresets(
      this.presets,
      this.currentPreset,
      this.recordedPresetFallback(),
    );
    // Plan is a switch rather than a preset, but it is still the session's
    // current mode: Paseo's mode picker reads this field, and reporting the
    // underlying preset here made a Plan selection snap straight back.
    const mode = this.planActive ? PLAN_MODE_ID : presetMode;
    const controls: ProviderOptionControl[] = [
      {
        type: "toggle",
        key: PLAN_SETTING_ID,
        label: "Plan",
        description: "Explore and design before implementing",
        defaultValue: false,
      },
      ...(this.teamEnabled === undefined
        ? []
        : [
            {
              type: "select" as const,
              key: AGENT_TEAM_SETTING_ID,
              label: "Agent teams",
              description:
                "DSH Agent Teams: shared task board for delegated teammates (higher token cost)",
              defaultValue: "off",
              choices: [
                { value: "off", label: "Off" },
                { value: "on", label: "On" },
              ],
            },
          ]),
      ...(this.permissionOptions.length === 0
        ? []
        : [
            {
              type: "select" as const,
              key: PERMISSION_SETTING_ID,
              label: "Permissions",
              description: "Sandbox and approval policy for this session",
              ...(this.permissionDefaultPreset === undefined
                ? {}
                : { defaultValue: this.permissionDefaultPreset }),
              choices: this.permissionOptions.map((option) => ({
                value: option.value,
                label: option.name,
                ...(option.description === undefined ? {} : { description: option.description }),
              })),
            },
          ]),
    ];
    // Publish only what the host reports as the current selection. The
    // catalog's defaultPreset is a default, not evidence that a Session with
    // no permission projection is running it (it could be `custom`).
    const committedPermission = this.permissionPreset;
    this.options.emit({
      type: "session.config",
      sessionId: this.options.id,
      config: {
        ...(this.selectedModel === undefined ? {} : { model: this.selectedModel }),
        ...(mode === undefined ? {} : { mode }),
        ...(this.thinkingOption === undefined ? {} : { thinkingOption: this.thinkingOption }),
        models: catalog?.models ?? [],
        modes,
        thinkingOptions: catalog?.thinkingOptions ?? [],
        controls,
        providerOptions: {
          [PLAN_SETTING_ID]: this.planActive,
          ...(this.teamEnabled === undefined
            ? {}
            : { [AGENT_TEAM_SETTING_ID]: this.teamEnabled ? "on" : "off" }),
          ...(committedPermission === undefined
            ? {}
            : { [PERMISSION_SETTING_ID]: committedPermission }),
        },
      },
    });
  }

  private item(item: ProviderTimelineItem): void {
    this.options.emit({ type: "timeline.item", sessionId: this.options.id, item });
  }
}

/**
 * DSH's tokenUsage bucket shape (dsh-token-meter projectionSchema, 0.2.2-rc.3):
 * one per-(turn,step) usage sample or the whole-log totals view.
 */
interface TokenBuckets {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** DSH's sessionStats projection view (dsh-session-stats, 0.2.2-rc.3). */
type DshSessionStats = Record<string, number>;

function zeroBuckets(): TokenBuckets {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

function isTokenBuckets(value: unknown): value is TokenBuckets {
  if (typeof value !== "object" || value === null) return false;
  const buckets = value as Record<string, unknown>;
  // Tightened 2026-11-25: DSH's own projection schema is .strict() on exactly
  // these four keys (dsh-token-meter usage-projection.ts projectionSchema), so
  // a misrouted sessionStats-shaped object must not adopt as tokenUsage.
  return (
    TOKEN_BUCKET_KEYS.every((key) => {
      const entry = buckets[key];
      return typeof entry === "number" && Number.isFinite(entry) && entry >= 0;
    }) && Object.keys(buckets).length === TOKEN_BUCKET_KEYS.length
  );
}

const TOKEN_BUCKET_KEYS = [
  "uncachedInputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
] as const;

function tokenBucketsEqual(left: TokenBuckets, right: TokenBuckets): boolean {
  return TOKEN_BUCKET_KEYS.every((key) => left[key] === right[key]);
}

/** The usage sample one durable settlement reports (dsh-token-meter
 * usage-projection.ts usageOf): the message's own usage, or the last usage
 * chunk of a settled attempt's stream. The wire usage carries DSH's
 * TokenUsage field names (`inputTokens`, optional cache arms, `totalTokens`),
 * not the bucket view's. */
function usageSampleOf(data: Record<string, unknown>): TokenBuckets | undefined {
  const sample = isTokenUsage(data.usage) ? data.usage : lastAttemptUsage(data.stream);
  if (sample === undefined) return undefined;
  return {
    uncachedInputTokens: sample.inputTokens,
    outputTokens: sample.outputTokens,
    cacheReadTokens: sample.cacheReadTokens ?? 0,
    cacheWriteTokens: sample.cacheWriteTokens ?? 0,
  };
}

function isTokenUsage(value: unknown): value is {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
} {
  if (typeof value !== "object" || value === null) return false;
  const usage = value as Record<string, unknown>;
  return (
    typeof usage.inputTokens === "number" &&
    Number.isFinite(usage.inputTokens) &&
    usage.inputTokens >= 0 &&
    typeof usage.outputTokens === "number" &&
    Number.isFinite(usage.outputTokens) &&
    usage.outputTokens >= 0
  );
}

function lastAttemptUsage(stream: unknown): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
} | undefined {
  if (!Array.isArray(stream)) return undefined;
  let sample: unknown;
  for (const chunk of stream) {
    const inner = (chunk as { chunk?: { type?: unknown; usage?: unknown } }).chunk;
    if (inner !== undefined && inner.type === "usage") sample = inner.usage;
  }
  return isTokenUsage(sample) ? sample : undefined;
}

function textOf(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const value = block as { type?: unknown; text?: unknown };
    if (value.type === "text" && typeof value.text === "string") parts.push(value.text);
  }
  const text = parts.join("");
  return text.trim().length === 0 ? null : text;
}

/**
 * DSH has no create-time system-prompt field, so the provider prepends Paseo's
 * systemPrompt to the first prompt's text (PC-11). That text is still stored in
 * DSH's user/message event, but it is instructions, not something the user
 * wrote. Hide the synthetic prefix when projecting the event back to Paseo.
 */
export function stripInjectedSystemPrompt(
  text: string,
  prefix: string | undefined,
): string | null {
  if (prefix === undefined || prefix === "" || !text.startsWith(prefix)) return text;
  if (text === prefix) return null;
  const separator = `${prefix}\n\n`;
  if (!text.startsWith(separator)) return text;
  const body = text.slice(separator.length);
  return body.trim() === "" ? null : body;
}

/** One actionCards proposal, shape-checked against the projection schema. */
function asCardProposal(
  raw: unknown,
  key: string,
):
  | {
      cardId: string;
      action: string;
      title: string;
      brief: string;
      turn: number;
      details: Record<string, Json>;
    }
  | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.action !== "string" || typeof value.title !== "string") return undefined;
  // 0.3.0-rc.1 carries the identity in `cardId` and keys the view by it; the
  // record key is the fallback so a view that omits the field still renders.
  const reported = typeof value.cardId === "string" && value.cardId !== "" ? value.cardId : key;
  return {
    cardId: reported,
    action: value.action,
    title: value.title,
    brief: typeof value.brief === "string" ? value.brief : "",
    turn: typeof value.turn === "number" ? value.turn : 0,
    details:
      typeof value.details === "object" && value.details !== null
        ? (value.details as Record<string, Json>)
        : {},
  };
}

/** One actionCards decision (phase + kind-defined data), or undefined. */
function asCardDecision(
  raw: unknown,
): { phase: string; data?: Record<string, Json> } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.phase !== "string") return undefined;
  return {
    phase: value.phase,
    ...(typeof value.data === "object" && value.data !== null
      ? { data: value.data as Record<string, Json> }
      : {}),
  };
}

function parseArguments(raw: unknown): Json {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Json;
    } catch {
      return { arguments: raw };
    }
  }
  return (raw ?? {}) as Json;
}

/**
 * The one-shot prefix that makes a dsh session Flowly-aware: the skill text
 * plus the two paths the session needs. The context file carries the
 * per-session tool credential — its PATH travels here, never its content.
 */
function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function flowlyPrefixOf(
  skill: string,
  contextPath: string,
  cliPath: string | undefined,
): string {
  const cli =
    cliPath === undefined
      ? ""
      : `\nTool CLI: FLOWLY_CONTEXT_FILE='${contextPath}' node '${cliPath}' <command> (run through bash; the CLI speaks for your card).`;
  return (
    "<flowly-session>\n" +
    "You are working on a Flowly-managed card in Paseo. Read and follow the " +
    "flowly skill below, starting this turn.\n" +
    `Session context (your card identity and tool credential): read this file first — FLOWLY_CONTEXT_FILE='${contextPath}'.` +
    cli +
    "\n\n--- flowly skill ---\n" +
    skill +
    "\n--- end flowly skill ---\n" +
    "</flowly-session>"
  );
}
