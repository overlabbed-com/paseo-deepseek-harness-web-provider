import { DshError, type DshWire } from "./wire.js";

/**
 * The terminal-panel bridge: how the plugin RPC handlers (server/terminal-panel.ts,
 * registered outside the provider closure) reach the provider's ONE DshHost for a
 * session. Keyed by the Paseo session id, the same key the surface registry uses —
 * registered where a session is adopted, unregistered where it is dropped, so the
 * handlers never spawn a second host and never outlive the connection.
 */
export interface TerminalBridge {
  wire: DshWire;
  /** The DSH session id this Paseo session drives; undefined until it resolves. */
  agentId(): string | undefined;
}

const bridges = new Map<string, TerminalBridge>();

export function registerTerminalBridge(sessionId: string, bridge: TerminalBridge): void {
  bridges.set(sessionId, bridge);
}

export function unregisterTerminalBridge(sessionId: string): void {
  bridges.delete(sessionId);
}

export function clearTerminalBridges(): void {
  bridges.clear();
}

export function terminalBridgeOf(sessionId: string): TerminalBridge {
  const bridge = bridges.get(sessionId);
  if (bridge === undefined) {
    throw new DshError(`Unknown DSH session: ${sessionId}`, "UNKNOWN_SESSION");
  }
  return bridge;
}

/** The DSH session id a panel RPC addresses, or the not-open refusal. */
export function dshAgentIdOf(sessionId: string): string {
  const agentId = terminalBridgeOf(sessionId).agentId();
  if (agentId === undefined) {
    throw new DshError(
      `Session ${sessionId} has not resolved its DSH session id yet`,
      "SESSION_NOT_OPEN",
    );
  }
  return agentId;
}
