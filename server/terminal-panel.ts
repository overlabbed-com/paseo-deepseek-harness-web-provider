import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  dshAgentIdOf,
  terminalBridgeOf,
} from "./internal/terminal-bridge.js";
import { DshError, type DshFailure, type DshWire, type StreamHandle } from "./internal/wire.js";
import {
  terminalPanelClose,
  terminalPanelHandBack,
  terminalPanelList,
  terminalPanelOpen,
  terminalPanelSend,
  terminalPanelSnapshot,
} from "../shared/terminal-panel.js";

/**
 * The terminal-panel RPC handlers (the stopgap that needs no Paseo host
 * change): the server half of the contracts in shared/terminal-panel.ts. Each
 * handler resolves the Paseo session through the provider's own DshHost bridge
 * (internal/terminal-bridge.ts — never a second host), opens the
 * `terminal/attach` duplex stream on the shared wire, and buffers downlink
 * output into one ring buffer per attached terminal.
 *
 * Attach frame shapes are the ones the live probe measured
 * (server/live-terminal.test.ts): the stream opens with FLAT args
 * `{ agentId, id }` (measured 2026-11-16: the host refuses a wrapped
 * `{request:…}` envelope for the terminal streams, gateway/arguments-invalid);
 * the downlink carries `{type:"snapshot", sequence, screen, writable, info,
 * inputWindow}` then `{type:"output", sequence, data}` (and `ack` frames,
 * ignored here); the uplink carries `{type:"write", sequence, data}`.
 */

/** The ring buffer cap: 64 KiB of terminal output, oldest bytes dropped first. */
const BUFFER_CAP_BYTES = 64 * 1024;
/** How long `open` waits for the first downlink frame before giving up. */
const ATTACH_FIRST_FRAME_TIMEOUT_MS = 5_000;

/** The tail of one terminal's output, capped at BUFFER_CAP_BYTES. */
export class TerminalBuffer {
  private bytes = Buffer.alloc(0);
  private dropped = false;

  /** Appends one output chunk, dropping the oldest bytes past the cap. */
  append(chunk: string): void {
    const merged = Buffer.concat([this.bytes, Buffer.from(chunk, "utf8")]);
    if (merged.length > BUFFER_CAP_BYTES) {
      // shortcut: a dropped boundary can cut a UTF-8 sequence in half, so the
      // snapshot's first char may render as U+FFFD; upgrade to a line-aware
      // trim if that ever matters to a reader.
      this.bytes = merged.subarray(merged.length - BUFFER_CAP_BYTES);
      this.dropped = true;
    } else {
      this.bytes = merged;
    }
  }

  /** Replaces the content wholesale (a fresh attach snapshot). */
  replace(chunk: string): void {
    this.bytes = Buffer.alloc(0);
    this.dropped = false;
    this.append(chunk);
  }

  snapshot(): { text: string; truncated: boolean } {
    return { text: this.bytes.toString("utf8"), truncated: this.dropped };
  }
}

/** One open attach stream plus its buffer, keyed by DSH session and terminal. */
interface Attach {
  handle: StreamHandle;
  buffer: TerminalBuffer;
  /** The next uplink `write` sequence (the probe starts at 1). */
  writeSeq: number;
  /** Set when the stream ended or the host sent an error frame. */
  failure: DshFailure | undefined;
}

const attaches = new Map<string, Attach>();
/** Opens currently waiting for their first frame, keyed like `attaches`. */
const openingAttaches = new Map<string, Promise<Attach>>();

function attachKey(agentId: string, terminalId: string): string {
  return `${agentId}\u0000${terminalId}`;
}

/** Test/ops introspection: how many attach streams are open right now. */
export function openAttachCount(): number {
  return attaches.size;
}

/**
 * Stop one attach's stream and forget its buffer. A stale stream's late
 * end/error carries the attach it belongs to, so it can never delete a newer
 * attach that has since taken the same key.
 */
function dropAttach(key: string, expected?: Attach): void {
  const attach = attaches.get(key);
  if (attach === undefined) return;
  if (expected !== undefined && attach !== expected) return;
  attaches.delete(key);
  attach.handle.cancel();
}

/** Detach one terminal (its stream is cancelled; the terminal keeps running on the host). */
export function dropTerminalAttach(agentId: string, terminalId: string): void {
  dropAttach(attachKey(agentId, terminalId));
}

/** Drop every attach belonging to one DSH agent session (session closed / host exited). */
export function dropTerminalAttachesForAgent(agentId: string): void {
  const prefix = `${agentId}\u0000`;
  for (const key of [...attaches.keys()]) {
    if (key.startsWith(prefix)) dropAttach(key);
  }
}

/** Drop every attach owned by this plugin process (connection close / plugin unload). */
export function clearTerminalAttaches(): void {
  for (const key of [...attaches.keys()]) dropAttach(key);
}

interface AttachFrame {
  type?: unknown;
  screen?: unknown;
  data?: unknown;
}

function isFrame(value: unknown): value is AttachFrame {
  return typeof value === "object" && value !== null;
}

/**
 * Opens the attach duplex stream and resolves once the host's first frame
 * lands (a refusal surfaces as the rejection, never swallowed). The attach is
 * registered only after the first frame, so a refused open leaves no state.
 */
async function openAttachOnce(
  wire: DshWire,
  agentId: string,
  terminalId: string,
  key: string,
): Promise<Attach> {
  const attach: Attach = {
    handle: undefined as unknown as StreamHandle,
    buffer: new TerminalBuffer(),
    writeSeq: 0,
    failure: undefined,
  };
  let settled = false;
  const firstFrame = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new DshError(
          `terminal/attach did not answer in ${String(ATTACH_FIRST_FRAME_TIMEOUT_MS)}ms`,
          "ATTACH_TIMEOUT",
        ),
      );
    }, ATTACH_FIRST_FRAME_TIMEOUT_MS);
    timer.unref?.();
    const settle = (error: DshError | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error === undefined) resolve();
      else reject(error);
    };
    attach.handle = wire.open(
      "terminal/attach",
      // Flat args, the measured shape (see the module comment).
      { agentId, id: terminalId },
      {
        item: (value) => {
          if (!isFrame(value)) return;
          if (attach.failure !== undefined) return;
          settle(undefined);
          if (value.type === "snapshot" && typeof value.screen === "string") {
            attach.buffer.replace(value.screen);
            return;
          }
          if (value.type === "output" && typeof value.data === "string") {
            attach.buffer.append(value.data);
            return;
          }
          // ack and anything else the host adds later: buffered text is the
          // only thing the panel reads, so unknown frames are not an error.
        },
        end: () => {
          attach.failure = {
            code: "upstream-lost",
            message: "the attach stream ended",
            details: {},
          };
          settle(new DshError(`${attach.failure.code}: ${attach.failure.message}`, attach.failure.code));
          dropAttach(key, attach);
        },
        error: (failure) => {
          attach.failure = failure;
          settle(new DshError(`${failure.code}: ${failure.message}`, failure.code));
          dropAttach(key, attach);
        },
      },
    );
  });
  return firstFrame.then(
    () => {
      // The first frame and an end/error can arrive in the same tick. The
      // promise already resolved from the frame, so check the recorded
      // failure before registering: a dead stream must never look open.
      if (attach.failure !== undefined) {
        attach.handle.cancel();
        throw new DshError(
          `${attach.failure.code}: ${attach.failure.message}`,
          attach.failure.code,
        );
      }
      attaches.set(key, attach);
      return attach;
    },
    (error: unknown) => {
      attach.handle.cancel();
      throw error;
    },
  );
}

/**
 * Open (or reuse) the attach stream for one terminal. Concurrent opens share
 * one in-flight attempt, so two panels opening the same terminal can never
 * leak the first stream or race over the map entry.
 */
export async function openAttach(
  wire: DshWire,
  agentId: string,
  terminalId: string,
): Promise<Attach> {
  const key = attachKey(agentId, terminalId);
  const existing = attaches.get(key);
  if (existing !== undefined) return existing;
  const pending = openingAttaches.get(key);
  if (pending !== undefined) return pending;
  const attempt = openAttachOnce(wire, agentId, terminalId, key);
  openingAttaches.set(key, attempt);
  try {
    return await attempt;
  } finally {
    if (openingAttaches.get(key) === attempt) openingAttaches.delete(key);
  }
}

function attachOf(agentId: string, terminalId: string): Attach {
  const attach = attaches.get(attachKey(agentId, terminalId));
  if (attach === undefined) {
    throw new DshError(
      `Terminal ${terminalId} is not attached; open it first`,
      "TERMINAL_NOT_ATTACHED",
    );
  }
  return attach;
}

/** Registers the five RPC handlers; the returned cleanup tears every attach down. */
export function registerTerminalPanelHandlers(server: PluginServerContext): () => void {
  server.handle(terminalPanelList, async (input) => {
    const agentId = dshAgentIdOf(input.agentId);
    const result = await terminalBridgeOf(input.agentId).wire.call("terminal/list", {
      sessionId: agentId,
    });
    if (!result.ok) {
      // The refusal code rides the message so it survives RPC serialization.
      throw new DshError(`${result.error.code}: ${result.error.message}`, result.error.code);
    }
    const rows = Array.isArray(result.value) ? result.value : [];
    const terminals = rows.flatMap((row) => {
      const info = row as { id?: unknown; title?: unknown };
      if (typeof info.id !== "string") return [];
      return [{ id: info.id, title: typeof info.title === "string" ? info.title : info.id }];
    });
    return { terminals };
  });

  server.handle(terminalPanelOpen, async (input) => {
    const agentId = dshAgentIdOf(input.agentId);
    const wire = terminalBridgeOf(input.agentId).wire;
    let terminalId = input.terminalId;
    if (terminalId === undefined) {
      // The host commits (or returns) the terminal and answers its WebTerminalInfo.
      // The host validates TerminalCreateRequest and requires id, cols and rows: a
      // bare {} fails gateway/input-invalid (measured live against 0.3.0-rc.2).
      const created = await wire.call("terminal/create", {
        agentId,
        request: { id: randomUUID(), cols: 80, rows: 24 },
      });
      if (!created.ok) {
        throw new DshError(
          `${created.error.code}: ${created.error.message}`,
          created.error.code,
        );
      }
      const id = (created.value as { id?: unknown } | null)?.id;
      if (typeof id !== "string") {
        throw new DshError("terminal/create answered no terminal id", "TERMINAL_UNAVAILABLE");
      }
      terminalId = id;
    }
    await openAttach(wire, agentId, terminalId);
    return { ok: true as const, terminalId };
  });

  server.handle(terminalPanelSnapshot, (input) => {
    const agentId = dshAgentIdOf(input.agentId);
    const attach = attachOf(agentId, input.terminalId);
    return attach.buffer.snapshot();
  });

  server.handle(terminalPanelSend, (input) => {
    const agentId = dshAgentIdOf(input.agentId);
    const attach = attachOf(agentId, input.terminalId);
    if (attach.failure !== undefined) {
      throw new DshError(
        `The attach stream is gone (${attach.failure.code}): ${attach.failure.message}`,
        attach.failure.code,
      );
    }
    attach.writeSeq += 1;
    attach.handle.item({ type: "write", sequence: attach.writeSeq, data: input.data });
    return { ok: true as const };
  });

  server.handle(terminalPanelHandBack, async (input) => {
    const agentId = dshAgentIdOf(input.agentId);
    // Flat args; the lookup field is `agentId` on the wire — measured live against
    // 0.3.0-rc.2: missing "agentId"; unexpected "agent" (gateway/arguments-invalid).
    const result = await terminalBridgeOf(input.agentId).wire.call("terminal/handBack", {
      agentId,
      id: input.terminalId,
      confirmed: input.confirmed === true,
    });
    if (!result.ok) {
      throw new DshError(`${result.error.code}: ${result.error.message}`, result.error.code);
    }
    // Anything but the two known outcomes is treated as the confirmation prompt, so a
    // host that grows a fourth value never reads as a successful hand-back.
    const raw = typeof result.value === "string" ? result.value : "";
    const outcome: "returned" | "unavailable" | "needs-confirmation" =
      raw === "returned" || raw === "unavailable" ? raw : "needs-confirmation";
    return { outcome };
  });
  server.handle(terminalPanelClose, (input) => {
    const agentId = dshAgentIdOf(input.agentId);
    // Detach only: the terminal keeps running on the host.
    dropTerminalAttach(agentId, input.terminalId);
    return { ok: true as const };
  });

  return () => {
    clearTerminalAttaches();
  };
}
