import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Plugin timeline item contracts and the Paseo-side RPCs behind them.
 * Shared by the provider (server/internal/timeline.ts, frames.ts, index.server.ts)
 * and the Paseo client renderers (client/TimelineItems.tsx) so both sides agree
 * on the data shape Paseo validates before drawing a row.
 *
 * `dshSessionId` is the stable DSH session id of the open session the item was
 * emitted for; the plugin's RPC handlers resolve open sessions by it
 * (surface-registry), including after a provider reload that mints a new Paseo
 * provider session id. The renderer receives only the Paseo agent id (a
 * different, unstable-to-DSH id), so item kinds whose renderer calls an RPC
 * carry the routing key themselves. `paseoSessionId` is kept only for items
 * persisted by the first renderer build before the stable key replaced it.
 */

export type TimelineJson =
  | string
  | number
  | boolean
  | null
  | TimelineJson[]
  | { [key: string]: TimelineJson };

export const ATTACHMENT_REF = z.looseObject({
  attachmentId: z.string().min(1),
  mediaType: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  name: z.string().optional(),
});
export type AttachmentRef = z.infer<typeof ATTACHMENT_REF>;

export const TOOL_IMAGE_ITEM_DATA = z.looseObject({
  dshSessionId: z.string().min(1).optional(),
  // Interim routing key (deprecated): items persisted before dshSessionId.
  paseoSessionId: z.string().min(1).optional(),
  callId: z.string().min(1),
  tool: z.string(),
  images: z.array(z.json()),
});
export type ToolImageItemData = z.infer<typeof TOOL_IMAGE_ITEM_DATA>;

export const ACTION_CARD_DECISION = z.looseObject({
  phase: z.string(),
  data: z.record(z.string(), z.json()).optional(),
});
export type ActionCardDecision = z.infer<typeof ACTION_CARD_DECISION>;

export const ACTION_CARD_ITEM_DATA = z.looseObject({
  dshSessionId: z.string().min(1).optional(),
  paseoSessionId: z.string().min(1).optional(),
  cardId: z.string().min(1),
  action: z.string(),
  title: z.string(),
  brief: z.string(),
  turn: z.number(),
  details: z.record(z.string(), z.json()),
  decision: ACTION_CARD_DECISION.optional(),
});
export type ActionCardItemData = z.infer<typeof ACTION_CARD_ITEM_DATA>;

export const FORGE_RECORD_ITEM_DATA = z.looseObject({ recordType: z.string().min(1) });
export type ForgeRecordItemData = z.infer<typeof FORGE_RECORD_ITEM_DATA>;

/**
 * `dsh-web-provider.act-card`: press a card verb on the open session. The
 * response is the host's own verdict: accepted, settled (with the decision now
 * in effect — the provider also re-emits the card item), refused or unconfirmed.
 */
export const ACT_CARD_RPC = defineRpc({
  name: "dsh-web-provider.act-card",
  input: z.object({
    sessionId: z.string().min(1),
    // DSH's `ActionCardId` — the id of the assistant message that carried the
    // card's `action-card` block — not a tool-call id (0.3.0-rc.1 renamed it).
    cardId: z.string().min(1),
    verb: z.string().min(1),
    payload: z.record(z.string(), z.json()).optional(),
  }),
  output: z.looseObject({
    status: z.string(),
    reason: z.string().optional(),
    decision: z
      .looseObject({
        phase: z.string(),
        data: z.record(z.string(), z.json()).optional(),
      })
      .optional(),
  }),
});

/**
 * `dsh-web-provider.attachment`: read one attachment ref's bytes from the host
 * (`session/attachment` on the wire). `data` is base64; the host also returns
 * the verified attachment ref.
 */
export const ATTACHMENT_RPC = defineRpc({
  name: "dsh-web-provider.attachment",
  input: z.object({
    sessionId: z.string().min(1),
    attachment: z.record(z.string(), z.json()),
  }),
  output: z.looseObject({ data: z.string() }),
});
