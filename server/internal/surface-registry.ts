import type { Json } from "./timeline.js";

/**
 * PC-10/D-16/C-03 + D-24: the Paseo-side entry points for the surfaces this
 * provider projects as plugin timeline items.
 *
 * A Paseo client plugin presses a card button or asks for attachment bytes via
 * a plugin RPC (PluginServerContext.handle in index.server.ts); the handler
 * routes to the open session here. Keyed by the Paseo session id — the daemon
 * mints those per provider connection, and the plugin RPC carries only the
 * session id the client sees.
 */

export interface SessionSurface {
  /** Apply one user action to a DSH action card (actionCards/act). */
  act(input: { cardId: string; verb: string; payload?: Json }): Promise<Json>;
  /** Read one attachment's bytes from the host (session/attachment). */
  attachment(attachment: Json): Promise<Json>;
  /** The stable DSH session id this surface serves; undefined until the host names it. */
  dshSessionId?: () => string | undefined;
}

const registry = new Map<string, SessionSurface>();

export function registerSurface(sessionId: string, surface: SessionSurface): void {
  registry.set(sessionId, surface);
}

export function unregisterSurface(sessionId: string): void {
  registry.delete(sessionId);
}

function surfaceOf(sessionId: string): SessionSurface {
  const direct = registry.get(sessionId);
  if (direct !== undefined) return direct;
  // Renderers address a session by its stable DSH session id (carried in the
  // persisted item data) so an item still routes after a provider reload
  // minted a new Paseo provider session id (the registry key).
  for (const surface of registry.values()) {
    if (surface.dshSessionId?.() === sessionId) return surface;
  }
  throw new Error(`No open DSH session ${JSON.stringify(sessionId)} serves this surface`);
}

export async function actActionCard(input: {
  sessionId: string;
  cardId: string;
  verb: string;
  payload?: Json;
}): Promise<Json> {
  return surfaceOf(input.sessionId).act({
    cardId: input.cardId,
    verb: input.verb,
    ...(input.payload === undefined ? {} : { payload: input.payload }),
  });
}

export async function fetchAttachment(sessionId: string, attachment: Json): Promise<Json> {
  return surfaceOf(sessionId).attachment(attachment);
}
