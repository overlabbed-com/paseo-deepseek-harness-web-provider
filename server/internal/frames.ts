import { z } from "zod";
import { jsonObject } from "./inbound.js";
import {
  ACTION_CARD_ITEM_DATA,
  FORGE_RECORD_ITEM_DATA,
  TOOL_IMAGE_ITEM_DATA,
} from "../../shared/timeline.js";

export { ACTION_CARD_ITEM_DATA, FORGE_RECORD_ITEM_DATA, TOOL_IMAGE_ITEM_DATA };

/**
 * The frames contract (PC-18): the shapes the provider PUSHES to Paseo and the
 * frames it consumes out of the DSH host's streams. Sibling of inbound.ts, and
 * the same rule applies — it declares what THIS layer dereferences and leaves
 * the other layer's authority opaque, because a restated copy of another
 * layer's schema drifts the moment that layer grows a field.
 *
 * Why it exists. inbound.ts made the inbound verbs a contract; the outbound
 * direction had none. Every emitted event is typed against Paseo's ProviderEvent
 * union, so a member there cannot drift silently — but a plugin timeline item's
 * `data` is `JsonValue` in that union (node_modules/@getpaseo/plugin/dist/
 * server/provider.d.ts L540-L549), which is an untyped hole, and the frames the
 * provider consumes are `unknown` off the wire by construction. Both holes take
 * a shape only this module knows. DSH 0.3.0-rc.1's rename of the action-card
 * identity (0.2.2-rc.5's `callId` to `cardId`, session.ts:2171-2177) went
 * through one of them: the card still rendered, its buttons answered to nobody,
 * and no verb had changed.
 *
 * What is deliberately NOT declared here:
 * - The event envelopes the provider emits (`session.notice`, `timeline.item`,
 *   `request.completed`, …). They are members of Paseo's typed ProviderEvent
 *   union, so `tsc --noEmit` refuses a missing or misspelled member, and the
 *   provider's own test harness parses every emitted event through Paseo's
 *   `ProviderEventSchema`. A second zod mirror of that union would be a second
 *   parser for data another layer already parses.
 * - The `event.data` payloads on the follow stream (`turn/end`, `tool/call`,
 *   `assistant/message`, …). They are DSH's SessionEvent payloads, read field by
 *   field in session.ts`project` (session.ts:1942-2100) with a documented silent
 *   skip for anything it does not recognize. The frame ENVELOPE — what the
 *   provider dispatches on before it looks inside — is declared below.
 */

/*
 * ------------------------------------------------------------------- emitted
 */

/**
 * The three emitted plugin timeline item shapes live in shared/timeline.ts
 * (ACTION_CARD_ITEM_DATA, TOOL_IMAGE_ITEM_DATA, FORGE_RECORD_ITEM_DATA) and
 * are re-exported here for the frames contract. The client renderers validate
 * item.data with the same schemas Paseo's addTimelineRenderer registers.
 */

/*
 * ------------------------------------------------------------------ consumed
 */

/**
 * One proposal inside the actionCards projection (session.ts:2179-2198). Three
 * fields are what the read site needs: `cardId` (the identity), `action` and
 * `title` (without them asCardProposal drops the card entirely). `brief`,
 * `turn` and `details` are filled with defaults when the host omits them.
 */
const ACTION_CARD_PROPOSAL = z.looseObject({
  cardId: z.string().min(1),
  action: z.string(),
  title: z.string(),
  brief: z.string().optional(),
  turn: z.number().optional(),
  details: jsonObject.optional(),
});

/**
 * The actionCards projection, whole-value: proposals and decisions keyed by the
 * ActionCardId (dsh-action-cards src/projection.ts, stateVersion 4; it arrives
 * on the follow snapshot's `projections.values.actionCards`,
 * session.ts:1896-1898, and again as a projection frame). This is the shape that
 * actually broke card buttons, which is why it is declared and why the read site
 * warns instead of falling back to the record key.
 */
export const ACTION_CARDS_PROJECTION = z.looseObject({
  proposals: z.record(z.string(), ACTION_CARD_PROPOSAL),
  decisions: z.record(z.string(), z.looseObject({ phase: z.string() })).optional(),
});

/**
 * The follow stream's durable event frame (session.ts:1824-1828). The envelope
 * is what the provider dispatches on; `event.data` is DSH's and read field by
 * field downstream (see this module's header). `event.type` is the key
 * session.ts`project` switches on and `event.seq` is the replay/fork anchor, so
 * both are part of the envelope.
 */
export const FOLLOW_EVENT_FRAME = z.looseObject({
  type: z.literal("event"),
  event: z.looseObject({ type: z.string(), seq: z.number() }),
});

/**
 * The follow stream's opening snapshot (session.ts:1813-1823, adopted at
 * session.ts:1858-1906). Only the parts the provider reads are named: the
 * replayed `records`, the `projections` map, and the live `assistantStream`
 * baseline a reconnect carries. The projection map's own members are DSH's and
 * are adopted field by field — the one member with a declared shape is
 * ACTION_CARDS_PROJECTION above.
 */
export const FOLLOW_SNAPSHOT_FRAME = z.looseObject({
  type: z.literal("snapshot"),
  // Required by the host's own snapshot schema (lib/typert.host.js:468-500) and
  // the baseline the provider replays, so a rename here loses the history
  // silently: the session opens blank instead of failing.
  records: z.array(z.looseObject({ type: z.string(), event: z.unknown().optional() })),
  projections: z.looseObject({ values: jsonObject.optional() }).optional(),
  assistantStream: z.looseObject({ activeAttempt: jsonObject.optional() }).optional(),
});

/**
 * The follow stream's live assistant-presentation frame (session.ts:1832-1836,
 * folded by internal/assistant-stream.ts). `frame.type` is start/chunk/end and
 * is what the fold switches on; the chunk payload is DSH's
 * (dsh-api-session-controller lib/typert.host.js:835-863), validated there and
 * folded defensively here.
 */
export const FOLLOW_ASSISTANT_STREAM_FRAME = z.looseObject({
  type: z.literal("assistant-stream"),
  frame: z.looseObject({ type: z.string() }),
});

/**
 * The `$events` interaction stream's opening frame (provider.ts:449-452,
 * dsh-api-gateway lib/index.js:1057). `clientId` is the credential every answer
 * rides back on ($events/result, provider.ts:545); without it a permission card
 * is display-only.
 */
export const MANAGER_READY_FRAME = z.looseObject({
  type: z.literal("ready"),
  clientId: z.string().min(1),
});

/**
 * One host question/approval riding the `$events` stream (provider.ts:453-463,
 * dsh-api-gateway lib/index.js:1129-1135). All four fields are read: `eventId`
 * addresses the answer, `agentId` picks the session, `event` names the
 * interaction, `request` is forwarded as the card's payload.
 */
export const MANAGER_WATERFALL_FRAME = z.looseObject({
  type: z.literal("waterfall"),
  event: z.string(),
  eventId: z.string().min(1),
  agentId: z.string().min(1),
  request: jsonObject.optional(),
});

/**
 * The settlement of an interaction nobody can answer any more (provider.ts:464-470,
 * dsh-api-gateway lib/index.js:1190-1192). `eventId` is the only field: it
 * withdraws the card.
 */
export const MANAGER_CANCEL_FRAME = z.looseObject({
  type: z.literal("cancel"),
  eventId: z.string().min(1),
});

/**
 * A broadcast Remote event on the `$events` stream (provider.ts:471-477,
 * dsh-api-gateway lib/index.js:1079-1083). `event` is the name the provider
 * matches (`schedule/changed`); `args` is the event's own payload, unread.
 */
export const MANAGER_EMIT_FRAME = z.looseObject({
  type: z.literal("emit"),
  event: z.string().min(1),
});

/**
 * The workspace/follow baseline (provider.ts:1205-1214) — the only honest source
 * of the archive set the session picker filters on, measured live 2026-11-17.
 * DSH 0.4.1-alpha.2 adds `value.capabilities.sessionDelete` to both result
 * variants. The provider reads only `archivedSessionIds`, so `capabilities`
 * stays optional and loose for older and newer hosts.
 */
export const WORKSPACE_BASELINE_FRAME = z.looseObject({
  type: z.literal("baseline"),
  value: z.looseObject({
    archivedSessionIds: z.array(z.string()),
    capabilities: z.looseObject({ sessionDelete: z.boolean() }).optional(),
  }),
});

/**
 * One terminal/watch item: the whole WebTerminalInfo set (provider.ts:992-996,
 * summarised at :1029-1043). The row shape is the host's
 * (dsh-api-terminal-controller lib/typert.host.js:535-583, where id, title and
 * state are required); the provider reads `state` to count the running ones and
 * `title` to name them.
 */
export const TERMINAL_SET_FRAME = z.array(
  z.looseObject({ id: z.string(), title: z.string(), state: z.string() }),
);

/*
 * --------------------------------------------------------------- the table
 */

/** One declared shape: what it is, where the provider touches it, its weak spot. */
export interface FrameContract {
  /** The name the tests and the report use. */
  name: string;
  /** Pushed to Paseo, or consumed from the DSH host. */
  direction: "emitted" | "consumed";
  /** The code that builds (emitted) or reads (consumed) it. */
  site: string;
  /** The field whose rename degrades the feature instead of failing it. */
  loadBearing: string;
  /**
   * The plugin item kind, for an emitted item only: Paseo resolves a renderer by
   * `kind` (timeline.ts:9-16), so a kind with no declaration renders nothing.
   */
  kind?: string;
  schema: z.ZodType;
}

/** The plugin timeline item data this provider defines — Paseo leaves it untyped. */
export const EMITTED_FRAMES: readonly FrameContract[] = [
  {
    name: "dsh-action-card item data",
    direction: "emitted",
    kind: "dsh-action-card",
    site: "server/internal/timeline.ts:362-382 (actionCardItem)",
    loadBearing: "cardId",
    schema: ACTION_CARD_ITEM_DATA,
  },
  {
    name: "tool-image item data",
    direction: "emitted",
    kind: "tool-image",
    site: "server/internal/timeline.ts:390-403 (toolImageItem)",
    loadBearing: "callId",
    schema: TOOL_IMAGE_ITEM_DATA,
  },
  {
    name: "forge-record item data",
    direction: "emitted",
    kind: "forge-record",
    site: "server/internal/timeline.ts:430-445 (forgeRecordItem)",
    loadBearing: "recordType",
    schema: FORGE_RECORD_ITEM_DATA,
  },
];

/** Every frame the provider parses out of a DSH stream. */
export const CONSUMED_FRAMES: readonly FrameContract[] = [
  {
    name: "actionCards projection",
    direction: "consumed",
    site: "server/internal/session.ts:2179-2198 (adoptActionCards)",
    loadBearing: "cardId",
    schema: ACTION_CARDS_PROJECTION,
  },
  {
    name: "follow event frame",
    direction: "consumed",
    site: "server/internal/session.ts:1824-1828 (acceptFrame)",
    loadBearing: "event",
    schema: FOLLOW_EVENT_FRAME,
  },
  {
    name: "follow snapshot frame",
    direction: "consumed",
    site: "server/internal/session.ts:1813-1823, 1858-1906",
    loadBearing: "records",
    schema: FOLLOW_SNAPSHOT_FRAME,
  },
  {
    name: "follow assistant-stream frame",
    direction: "consumed",
    site: "server/internal/session.ts:1832-1836",
    loadBearing: "frame",
    schema: FOLLOW_ASSISTANT_STREAM_FRAME,
  },
  {
    name: "$events ready frame",
    direction: "consumed",
    site: "server/provider.ts:449-452 (acceptEventFrame)",
    loadBearing: "clientId",
    schema: MANAGER_READY_FRAME,
  },
  {
    name: "$events waterfall frame",
    direction: "consumed",
    site: "server/provider.ts:453-463 (acceptEventFrame)",
    loadBearing: "eventId",
    schema: MANAGER_WATERFALL_FRAME,
  },
  {
    name: "$events cancel frame",
    direction: "consumed",
    site: "server/provider.ts:464-470 (acceptEventFrame)",
    loadBearing: "eventId",
    schema: MANAGER_CANCEL_FRAME,
  },
  {
    name: "$events emit frame",
    direction: "consumed",
    site: "server/provider.ts:471-477 (acceptEventFrame)",
    loadBearing: "event",
    schema: MANAGER_EMIT_FRAME,
  },
  {
    name: "workspace/follow baseline frame",
    direction: "consumed",
    site: "server/provider.ts:1205-1214 (archivedSessionIds)",
    loadBearing: "value",
    schema: WORKSPACE_BASELINE_FRAME,
  },
  {
    name: "terminal/watch set",
    direction: "consumed",
    site: "server/provider.ts:992-996, 1029-1043",
    loadBearing: "state",
    schema: TERMINAL_SET_FRAME,
  },
];

/** Every declared shape, emitted then consumed. */
export const FRAMES: readonly FrameContract[] = [...EMITTED_FRAMES, ...CONSUMED_FRAMES];

/**
 * Every field of `value` that violates `schema`, as `path: problem` lines.
 *
 * A frame is not a verb: the provider cannot refuse one, only name it. So this
 * returns text for a log line rather than throwing, and the conformance tests
 * read the same text to prove a renamed field is caught by name.
 */
export function frameIssues(schema: z.ZodType, value: unknown): string[] {
  const parsed = schema.safeParse(value);
  if (parsed.success) return [];
  return parsed.error.issues.map(
    (issue) => `${issue.path.map((part) => String(part)).join(".") || "(frame)"}: ${issue.message}`,
  );
}

/**
 * The actionCards projection issue for one proposal, or undefined when the frame
 * matches. The read site uses it to warn by field name instead of falling back
 * to the record key: a renamed identity renders a card that answers to nobody,
 * which is exactly what shipped once (0.2.2-rc.5's `callId` → `cardId`).
 */
export function actionCardFrameIssue(proposal: unknown): string | undefined {
  const issues = frameIssues(ACTION_CARD_PROPOSAL, proposal);
  return issues.length === 0 ? undefined : issues.join("; ");
}
