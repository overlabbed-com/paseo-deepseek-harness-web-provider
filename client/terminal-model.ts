/** Pure state transitions for the terminal panel's control state. */

export type HandBackOutcome = "returned" | "unavailable" | "needs-confirmation";

export interface TerminalPanelControl {
  active: string | null;
  confirmHandBack: boolean;
  notice: string | null;
}

export const INITIAL_TERMINAL_PANEL_CONTROL: TerminalPanelControl = {
  active: null,
  confirmHandBack: false,
  notice: null,
};

/**
 * Attaching a terminal: the host's hand-back confirmation belongs to the
 * terminal it was requested for, so switching terminals clears it. Reattaching
 * the same terminal keeps the pending confirmation (finding 15).
 */
export function panelAttached(
  state: TerminalPanelControl,
  terminalId: string,
): TerminalPanelControl {
  if (state.active === terminalId) return { ...state, active: terminalId };
  return { active: terminalId, confirmHandBack: false, notice: null };
}

/** Map a hand-back outcome to the button's confirmation state and a visible notice. */
export function panelHandBackResult(
  state: TerminalPanelControl,
  outcome: HandBackOutcome,
): TerminalPanelControl {
  return {
    active: state.active,
    confirmHandBack: outcome === "needs-confirmation",
    notice:
      outcome === "returned"
        ? "Input control returned to the agent."
        : outcome === "unavailable"
          ? "The host reports terminal hand-back is unavailable."
          : null,
  };
}

/** A new agent starts with no attached terminal, pending confirmation or stale notice. */
export function panelAgentChanged(): TerminalPanelControl {
  return { ...INITIAL_TERMINAL_PANEL_CONTROL };
}
