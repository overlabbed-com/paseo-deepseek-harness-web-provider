import { describe, expect, it } from "vitest";
import { CUA_OP_LABELS, NAMED_TOOLS, toolDetail, type Json } from "./timeline.js";

describe("toolDetail named mappings (C-02)", () => {
  it("maps todo_write to a task-list summary", () => {
    const detail = toolDetail("todo_write", {
      todos: [
        { content: "a", status: "completed" },
        { content: "b", status: "in_progress" },
        { content: "c", status: "pending" },
      ],
    });
    expect(detail).toEqual({
      type: "plain_text",
      label: "Task list",
      text: "3 tasks — 1 completed, 1 in progress, 1 pending",
      icon: "sparkles",
    });
  });

  it("maps the session-query family", () => {
    const search = toolDetail("session_search", { query: "deploy" }, "hits");
    expect(search).toEqual({
      type: "search",
      query: "deploy",
      toolName: "search",
      content: "hits",
    });
    const eventRead = toolDetail("session_event_read", { session_id: "s1", seq: 42 });
    expect(eventRead).toMatchObject({ type: "plain_text", label: "Session history" });
    expect((eventRead as { text?: string }).text).toContain("event 42");
    expect(toolDetail("session_trace", { session_id: "s1" })).toMatchObject({
      type: "plain_text",
      label: "Session history",
    });
    expect(toolDetail("session_event_search", { query: "q" })).toMatchObject({
      type: "search",
    });
  });

  it("maps MCP memory tools to memory labels", () => {
    const retain = toolDetail("mcp__core__mcp-hindsight__retain", {
      content: "The user prefers local models",
    });
    expect(retain).toEqual({
      type: "plain_text",
      label: "Memory saved",
      text: "The user prefers local models",
      icon: "brain",
    });
    const recall = toolDetail("mcp__core__mcp-hindsight__recall", { query: "model prefs" });
    expect(recall).toMatchObject({ type: "plain_text", label: "Memory recall", icon: "brain" });
  });

  it("parses generic mcp__<server>__<tool> names", () => {
    const detail = toolDetail("mcp__github__create_issue", {
      repo_name: "example/repo",
    });
    expect(detail).toMatchObject({ type: "plain_text", label: "MCP github" });
    expect((detail as { text?: string }).text).toContain("create_issue");
  });

  it("fixes str_replace_editor (was rendered as shell) and covers apply_patch", () => {
    expect(toolDetail("str_replace_editor", { command: "view", path: "/a.py" })).toEqual({
      type: "read",
      filePath: "/a.py",
    });
    expect(toolDetail("str_replace_editor", { command: "str_replace", path: "/a.py" })).toEqual({
      type: "edit",
      filePath: "/a.py",
      oldString: undefined,
      newString: undefined,
    });
    expect(toolDetail("apply_patch", { input: "*** Begin Patch" })).toMatchObject({
      type: "plain_text",
      label: "Applied patch",
    });
  });

  it("spot-checks other native families", () => {
    expect(toolDetail("ask_user_question", { questions: [{ question: "Proceed?" }] })).toEqual({
      type: "plain_text",
      label: "Question for you",
      text: "Proceed?",
    });
    expect(toolDetail("present", { files: [{ path: "/x.pdf" }, { path: "/y.xlsx" }] })).toEqual({
      type: "plain_text",
      label: "Presented deliverables",
      text: "/x.pdf, /y.xlsx",
      icon: "eye",
    });
    expect(toolDetail("create_goal", { objective: "ship C-02" })).toEqual({
      type: "plain_text",
      label: "Created goal",
      text: "ship C-02",
      icon: "sparkles",
    });
    expect(toolDetail("job_output", { job_id: "j1" })).toMatchObject({
      type: "plain_text",
      label: "Read job output",
    });
    expect(toolDetail("skill", { name: "ponytail" })).toEqual({
      type: "plain_text",
      label: "Loaded skill",
      text: "ponytail",
      icon: "brain",
    });
    expect(toolDetail("terminal_send", { sessionId: "t1", text: "ls -la" })).toMatchObject({
      type: "plain_text",
      label: "Terminal input",
      icon: "square_terminal",
    });
    expect(toolDetail("mcp__core__mcp-hindsight", {})).toMatchObject({
      type: "plain_text",
      label: "MCP core",
    });
  });

  it("renders every named tool as something other than unknown, even with garbage input", () => {
    for (const name of Object.keys(NAMED_TOOLS)) {
      const detail = toolDetail(name, {});
      expect(detail.type, name).not.toBe("unknown");
      if (detail.type === "plain_text") expect((detail.label ?? "").length, name).toBeGreaterThan(0);
    }
    // Non-object input must fall back without crashing, for every tool.
    for (const name of Object.keys(NAMED_TOOLS)) {
      expect(toolDetail(name, "not-an-object" as unknown as Json).type).toBe("unknown");
    }
  });

  it("explains the cua tool's measured 22-op catalog (D-23e)", () => {
    // The op set the installed asar declares (dsh-cua src/protocol.ts,
    // 0.2.2-rc.3): exactly 22 model operations.
    expect(Object.keys(CUA_OP_LABELS).sort()).toEqual(
      [
        "activate", "click", "drag", "findApps", "getApp", "getCapabilities",
        "getState", "invoke", "listActions", "listApps", "listWindows",
        "mouseMove", "paste", "performAction", "pressKey", "scroll",
        "selectText", "sendKeyEvent", "setValue", "show", "screenshot",
        "typeText",
      ].sort(),
    );
    // Input is one {method, params} operation; the label names the op and the
    // text names its primary target when one exists.
    const shot = toolDetail("cua", {
      method: "screenshot",
      params: { appHandle: "app-1", windowId: 3 },
    });
    expect(shot).toEqual({
      type: "plain_text",
      label: "Captured screenshot",
      text: "app-1",
      icon: "eye",
    });
    const find = toolDetail("cua", { method: "findApps", params: { query: "Safari" } });
    expect(find).toEqual({
      type: "plain_text",
      label: "Searched installed apps",
      text: "Safari",
      icon: "eye",
    });
    expect(
      toolDetail("cua", { method: "click", params: { appHandle: "a", x: 1, y: 2 } }),
    ).toEqual({ type: "plain_text", label: "Clicked", text: "a", icon: "eye" });
  });

  it("keeps the field-guessing fallbacks working", () => {
    expect(toolDetail("bash", { command: "ls" })).toEqual({ type: "shell", command: "ls" });
    expect(toolDetail("write", { file_path: "/a.ts", content: "x" })).toEqual({
      type: "write",
      filePath: "/a.ts",
    });
    expect(toolDetail("web_fetch", { url: "https://x" })).toEqual({
      type: "fetch",
      url: "https://x",
    });
    expect(toolDetail("totally_unknown_tool", { anything: 1 })).toEqual({
      type: "unknown",
      input: { anything: 1 },
      output: "",
    });
    // Prototype-chain names must not be treated as table entries.
    expect(toolDetail("constructor", {}).type).toBe("unknown");
  });
});
