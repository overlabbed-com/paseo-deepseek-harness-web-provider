import { describe, expect, it } from "vitest";
import {
  INITIAL_TERMINAL_PANEL_CONTROL,
  panelAgentChanged,
  panelAttached,
  panelHandBackResult,
} from "./terminal-model.js";

describe("terminal panel control state", () => {
  it("clears the hand-back confirmation when attaching a different terminal (finding 15)", () => {
    let state = panelAttached(INITIAL_TERMINAL_PANEL_CONTROL, "terminal-a");
    state = panelHandBackResult(state, "needs-confirmation");
    expect(state.confirmHandBack).toBe(true);
    state = panelAttached(state, "terminal-b");
    expect(state.active).toBe("terminal-b");
    expect(state.confirmHandBack).toBe(false);
    expect(state.notice).toBeNull();
  });

  it("keeps the pending confirmation when the same terminal is reattached", () => {
    let state = panelAttached(INITIAL_TERMINAL_PANEL_CONTROL, "terminal-a");
    state = panelHandBackResult(state, "needs-confirmation");
    state = panelAttached(state, "terminal-a");
    expect(state.confirmHandBack).toBe(true);
  });

  it("settles the confirmation and surfaces returned/unavailable outcomes", () => {
    let state = panelAttached(INITIAL_TERMINAL_PANEL_CONTROL, "terminal-a");
    state = panelHandBackResult(state, "needs-confirmation");
    const returned = panelHandBackResult(state, "returned");
    expect(returned.confirmHandBack).toBe(false);
    expect(returned.notice).toContain("returned to the agent");
    const unavailable = panelHandBackResult(state, "unavailable");
    expect(unavailable.confirmHandBack).toBe(false);
    expect(unavailable.notice).toContain("unavailable");
  });

  it("resets control state when the agent changes", () => {
    expect(panelAgentChanged()).toEqual({
      active: null,
      confirmHandBack: false,
      notice: null,
    });
  });
});
