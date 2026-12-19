import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The terminal-panel RPC contracts (the stopgap that needs no Paseo host
 * change): a client workspace panel drives a live DSH terminal through plugin
 * RPCs whose server handlers open the `terminal/attach` duplex stream on the
 * provider's own DshHost connection. Names carry the `dsh-web-provider.`
 * prefix, the repo's RPC naming convention (index.server.ts).
 */

const agentId = z.string().min(1);
const terminalId = z.string().min(1);

/**
 * What one Send action writes to the terminal: the draft plus the newline a
 * shell needs to execute it. Without the newline the text is only typed at the
 * prompt (audit finding 10).
 */
export function terminalSendPayload(draft: string): string {
  return `${draft}\n`;
}

/** `terminal/list` on the wire for the resolved DSH session. */
export const terminalPanelList = defineRpc({
  name: "dsh-web-provider.terminal-panel.list",
  input: z.object({ agentId }),
  output: z.object({
    terminals: z.array(z.object({ id: z.string(), title: z.string() })),
  }),
});

/**
 * Opens (or reuses) the attach duplex stream for one terminal, creating a
 * terminal via `terminal/create` when no id is given, and starts buffering
 * downlink output into the server-side ring buffer. `terminalId` rides the
 * answer because the caller cannot know the host-minted id otherwise.
 */
export const terminalPanelOpen = defineRpc({
  name: "dsh-web-provider.terminal-panel.open",
  input: z.object({ agentId, terminalId: terminalId.optional() }),
  output: z.object({ ok: z.literal(true), terminalId }),
});

/** The tail of the ring buffer for one attached terminal. */
export const terminalPanelSnapshot = defineRpc({
  name: "dsh-web-provider.terminal-panel.snapshot",
  input: z.object({ agentId, terminalId }),
  output: z.object({ text: z.string(), truncated: z.boolean() }),
});

/** Writes to the attach uplink (a `write` frame). */
export const terminalPanelSend = defineRpc({
  name: "dsh-web-provider.terminal-panel.send",
  input: z.object({ agentId, terminalId, data: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

/** Tears the attach stream and buffer down; the terminal itself is not killed. */
export const terminalPanelClose = defineRpc({
  name: "dsh-web-provider.terminal-panel.close",
  input: z.object({ agentId, terminalId }),
  output: z.object({ ok: z.literal(true) }),
});

/**
 * Returns input control of an Agent terminal to its Agent at the person request.
 * The host answers needs-confirmation first when it wants a second, explicit yes, so
 * the caller sends confirmed: true only after the person has seen that prompt.
 */
export const terminalPanelHandBack = defineRpc({
  name: "dsh-web-provider.terminal-panel.hand-back",
  input: z.object({ agentId, terminalId, confirmed: z.boolean().optional() }),
  output: z.object({
    outcome: z.enum(["unavailable", "returned", "needs-confirmation"]),
  }),
});
