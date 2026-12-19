import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";

/** JSON value as the provider contract models it. */
export type Json = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

/**
 * PC-10/D-16/C-03 + D-24: the Paseo plugin id every plugin timeline item names.
 * The Paseo app resolves a renderer by `useInstalledPlugin(serverId, pluginId)`
 * (packages/app/src/plugins/timeline/view.tsx), so the id must be this plugin's
 * own manifest id (paseo-plugin.json), and a Paseo client plugin with matching
 * `addTimelineRenderer({kind, version})` must be installed for the row to draw.
 */
export const PLUGIN_ID = "dsh-web-provider";

export type ToolCallItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

export interface ToolRecord {
  item: ToolCallItem;
  tool: string;
  input: Json;
}

export function userMessageItem(options: {
  id: string;
  clientMessageId: string;
  text: string;
  /**
   * PC-02: the rewind anchor the daemon stores opaquely and sends back on
   * session.revert — here the inclusive DSH event seq to cut the fork at
   * (the event just before this message). Omitted when no earlier boundary
   * exists (the message opens the log).
   */
  revertToken?: number;
}): ProviderTimelineItem {
  return {
    type: "user_message",
    id: options.id,
    clientMessageId: options.clientMessageId,
    text: options.text,
    ...(options.revertToken === undefined ? {} : { revertToken: options.revertToken }),
  };
}

export function assistantMessageItem(id: string, text: string): ProviderTimelineItem {
  return { type: "assistant_message", id, messageId: id, text };
}

export function reasoningItem(id: string, text: string): ProviderTimelineItem {
  return { type: "reasoning", id, text };
}

export function errorItem(id: string, message: string): ProviderTimelineItem {
  return { type: "error", id, message };
}

export function toolCallItem(options: {
  id: string;
  callId: string;
  tool: string;
  input: Json;
}): ToolRecord {
  return {
    tool: options.tool,
    input: options.input,
    item: {
      type: "tool_call",
      id: options.id,
      callId: options.callId,
      name: options.tool,
      detail: toolDetail(options.tool, options.input),
      status: "running",
      error: null,
    },
  };
}

export function toolResultItem(
  record: ToolRecord,
  // "running" is a legal outcome for an in-flight update (SEAM-06's ACP
  // tool_call_update carries pending): the item stays un-settled.
  options: { status: "completed" | "failed" | "canceled" | "running"; output?: string; error?: string },
): ToolRecord {
  const detail = toolDetail(record.tool, record.input, options.output);
  const base = { ...record.item, detail };
  if (options.status === "failed")
    return {
      ...record,
      item: {
        ...base,
        status: "failed",
        error: options.error ?? options.output ?? "DSH tool failed",
      },
    };
  return { ...record, item: { ...base, status: options.status, error: null } };
}

type PlainIcon = NonNullable<
  Extract<ProviderToolCallDetail, { type: "plain_text" }>["icon"]
>;

function plainText(label: string, text?: string, icon?: PlainIcon): ProviderToolCallDetail {
  return {
    type: "plain_text",
    label,
    ...(text ? { text } : {}),
    ...(icon ? { icon } : {}),
  };
}

/** C-02: named mapping for every DSH native tool the field-guessing heuristic
 * cannot explain. Names and input fields verified against the tool catalog in
 * the DSH app.asar (dsh-tool-* packages, 2026-11-15). */
export const NAMED_TOOLS: Record<
  string,
  (fields: Record<string, Json>, output?: string) => ProviderToolCallDetail
> = {
  todo_write: (fields) => plainText("Task list", todoSummary(fields), "sparkles"),
  session_search: (fields, output) =>
    searchDetail(fields, output, "Searched past sessions"),
  session_event_search: (fields, output) =>
    searchDetail(fields, output, "Searched session events"),
  session_event_read: (fields) =>
    plainText(
      "Session history",
      `Read event ${scalar(fields, ["seq"]) ?? "?"} of session ${scalar(fields, ["session_id", "sessionId"]) ?? "…"}`,
      "eye",
    ),
  session_trace: () => plainText("Session history", "Traced session lineage", "eye"),
  session_event_trace: () => plainText("Session history", "Traced event lineage", "eye"),
  ask_user_question: (fields) => plainText("Question for you", listSummary(fields, "questions")),
  present: (fields) => plainText("Presented deliverables", listSummary(fields, "files"), "eye"),
  create_goal: (fields) => plainText("Created goal", scalar(fields, ["objective"]), "sparkles"),
  update_goal: (fields) =>
    plainText("Updated goal", scalar(fields, ["action", "objective"]), "sparkles"),
  get_goal: () => plainText("Read goal", undefined, "sparkles"),
  job_list: () => plainText("Listed background jobs", undefined, "square_terminal"),
  job_output: (fields) =>
    plainText("Read job output", scalar(fields, ["job_id"]), "square_terminal"),
  job_kill: (fields) =>
    plainText("Stopped background job", scalar(fields, ["job_id"]), "square_terminal"),
  // D-03: the session-level job card — synthesized from job/registered|settled
  // events (not a host tool call), keyed on the registry's job id. `output`
  // carries the settled terminal reason ("exit code: 3", a kill reason).
  background_job: (fields, output) => {
    const label = scalar(fields, ["label"]) ?? "…";
    const settled = output === undefined || output === "" ? undefined : preview(output);
    return plainText(
      "Background job",
      settled === undefined ? label : `${label} — ${settled}`,
      "square_terminal",
    );
  },
  skill: (fields) => plainText("Loaded skill", scalar(fields, ["name"]), "brain"),
  workflow: (fields) =>
    plainText("Ran workflow", workflowSummary(fields), "wrench"),
  ralph: (fields) => plainText("Started Ralph loop", scalar(fields, ["objective"]), "bot"),
  terminal_open: (fields) =>
    plainText("Opened terminal", scalar(fields, ["cwd", "name"]), "square_terminal"),
  terminal_send: (fields) =>
    plainText("Terminal input", preview(scalar(fields, ["text"])), "square_terminal"),
  terminal_read: (fields) =>
    plainText("Terminal output", scalar(fields, ["sessionId"]), "square_terminal"),
  terminal_close: (fields) =>
    plainText("Closed terminal", scalar(fields, ["sessionId"]), "square_terminal"),
  terminal_signal: (fields) =>
    plainText(
      "Signaled terminal",
      [scalar(fields, ["sessionId"]), scalar(fields, ["signal"])].filter(Boolean).join(" "),
      "square_terminal",
    ),
  terminal_list: () => plainText("Listed terminals", undefined, "square_terminal"),
  working_directory: (fields) =>
    plainText("Working directory", scalar(fields, ["cd"]) ?? "(current)", "square_terminal"),
  send_message: (fields) =>
    plainText(
      "Message to agent",
      [scalar(fields, ["agent"]), preview(scalar(fields, ["message"]))]
        .filter(Boolean)
        .join(" — "),
      "bot",
    ),
  wait_agent: () => plainText("Waiting for agent input", undefined, "bot"),
  list_agents: () => plainText("Listed agents", undefined, "bot"),
  interrupt_agent: (fields) =>
    plainText("Interrupted agent", scalar(fields, ["agent"]), "bot"),
  team_task_create: (fields) =>
    plainText("Created team task", scalar(fields, ["title"]), "bot"),
  team_task_get: (fields) => plainText("Read team task", scalar(fields, ["id"]), "bot"),
  team_task_list: () => plainText("Listed team tasks", undefined, "bot"),
  team_task_update: (fields) => plainText("Updated team task", scalar(fields, ["id"]), "bot"),
  schedule_create: (fields) => plainText("Created schedule", scalar(fields, ["name"])),
  schedule_edit: (fields) => plainText("Edited schedule", scalar(fields, ["name"])),
  schedule_list: () => plainText("Listed schedules"),
  schedule_view: (fields) => plainText("Viewed schedule", scalar(fields, ["name"])),
  office_render: () => plainText("Rendered document", undefined, "pencil"),
  office_convert: () => plainText("Converted document", undefined, "pencil"),
  office_recalculate: () => plainText("Recalculated workbook", undefined, "pencil"),
  cordis_inspect_list: () => plainText("Inspected cordis tree", undefined, "eye"),
  cordis_inspect_query: () => plainText("Queried cordis", undefined, "eye"),
  list_subagent_models: () => plainText("Listed subagent models", undefined, "bot"),
  load_workspace_dependencies: () =>
    plainText("Loaded workspace dependencies", undefined, "wrench"),
  // str_replace_editor's `command` field made the generic heuristic render it
  // as a shell call; map it to the file details it actually performs.
  str_replace_editor: (fields) => {
    const filePath = scalar(fields, ["path"]) ?? "";
    const command = scalar(fields, ["command"]);
    if (command === "view") return { type: "read", filePath };
    if (command === "create")
      return { type: "write", filePath, content: scalar(fields, ["file_text"]) };
    return {
      type: "edit",
      filePath,
      oldString: scalar(fields, ["old_str"]),
      newString: scalar(fields, ["new_str"]),
    };
  },
  apply_patch: (fields) =>
    plainText("Applied patch", preview(scalar(fields, ["input"])), "pencil"),
  // D-23e: the cua tool's input is one {method, params} operation of the
  // 22-op model catalog measured in the installed app.asar (dsh-cua
  // src/protocol.ts, 0.2.2-rc.3). The macOS/PTC-only dsh-cua-bundle is an
  // optional bundle that ships off, so this row only appears where the
  // operator enabled computer use.
  cua: (fields) => {
    const params = asObject(fields["params"] as Json) ?? {};
    const primary = preview(
      scalar(params, ["selector", "query", "text", "key", "action", "value"]) ??
        stringField(params, ["appHandle"]),
    );
    return plainText(
      CUA_OP_LABELS[scalar(fields, ["method"]) ?? ""] ?? "Computer use",
      primary,
      "eye",
    );
  },
};

/** Human label per cua model operation (dsh-cua src/protocol.ts, asar 0.2.2-rc.3). */
export const CUA_OP_LABELS: Record<string, string> = {
  getCapabilities: "Read computer-use capabilities",
  listApps: "Listed running apps",
  findApps: "Searched installed apps",
  getApp: "Selected app",
  activate: "Activated app",
  show: "Showed window",
  listWindows: "Listed windows",
  getState: "Read accessibility tree",
  listActions: "Listed UI actions",
  performAction: "Performed UI action",
  invoke: "Invoked UI element",
  mouseMove: "Moved pointer",
  click: "Clicked",
  setValue: "Set field value",
  selectText: "Selected text",
  typeText: "Typed text",
  paste: "Pasted text",
  pressKey: "Pressed key",
  sendKeyEvent: "Sent key event",
  scroll: "Scrolled",
  drag: "Dragged",
  screenshot: "Captured screenshot",
};

/** Memory tools are MCP tools (hindsight et al.), keyed on their final path
 * segment — DSH registers no native memory tool. */
const MEMORY_LABELS: Record<string, string> = {
  retain: "Memory saved",
  sync_retain: "Memory saved",
  update_memory: "Memory updated",
  invalidate_memory: "Memory retired",
  recall: "Memory recall",
  reflect: "Memory reflection",
  get_memory: "Memory read",
  list_memories: "Memory list",
  search_knowledge: "Knowledge search",
  search_knowledge_base: "Knowledge search",
};

/** Parse `mcp__<server>__<tool path>` (DSH MCP naming, dsh-mcp-client) into a
 * readable detail; memory-shaped verbs get their own label. */
function mcpDetail(
  tool: string,
  fields: Record<string, Json>,
): ProviderToolCallDetail | undefined {
  if (!tool.startsWith("mcp__")) return undefined;
  const parts = tool.split("__");
  if (parts.length < 3) return undefined;
  const server = parts[1] ?? "";
  const toolPath = parts.slice(2).join("__");
  const verb = parts[parts.length - 1] ?? "";
  const primary = preview(
    stringField(fields, ["query", "content", "question", "text", "url", "path", "name", "objective"]),
  );
  const memory = MEMORY_LABELS[verb];
  if (memory) return plainText(memory, primary ?? toolPath, "brain");
  return plainText(`MCP ${server}`, primary ? `${toolPath} — ${primary}` : toolPath, "wrench");
}

/** Map a DSH tool call onto the richest detail Paseo knows how to render. */
export function toolDetail(tool: string, input: Json, output?: string): ProviderToolCallDetail {
  const fields = asObject(input);
  if (!fields) return { type: "unknown", input, output: output ?? "" };
  const named = Object.hasOwn(NAMED_TOOLS, tool) ? NAMED_TOOLS[tool] : undefined;
  if (named) return named(fields, output);
  const mcp = mcpDetail(tool, fields);
  if (mcp) return mcp;
  const name = tool.toLowerCase();
  const command = stringField(fields, ["command", "cmd", "script"]);
  if (command) {
    const cwd = stringField(fields, ["cwd", "workdir", "workingDirectory"]);
    return cwd === undefined
      ? { type: "shell", command, output }
      : { type: "shell", command, cwd, output };
  }
  const filePath = stringField(fields, [
    "filePath",
    "file_path",
    "path",
    "target_file",
    "filename",
  ]);
  if (filePath) {
    if (/write|create|save/.test(name)) return { type: "write", filePath, content: output };
    if (/edit|patch|replace|apply/.test(name)) return { type: "edit", filePath };
    if (/read|view|cat|open|show/.test(name)) return { type: "read", filePath, content: output };
  }
  const query = stringField(fields, ["query", "pattern", "search", "q"]);
  if (query) {
    return { type: "search", query, toolName: searchToolName(name), content: output };
  }
  const url = stringField(fields, ["url", "uri", "href"]);
  if (url) return { type: "fetch", url, result: output };
  return { type: "unknown", input, output: output ?? "" };
}

/** Which search affordance the composer row shows for a provider tool name. */
function searchToolName(name: string): "grep" | "glob" | "web_search" | "search" {
  if (/grep/.test(name)) return "grep";
  if (/glob/.test(name)) return "glob";
  if (/web|http/.test(name)) return "web_search";
  return "search";
}

export function resultText(value: Json | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/**
 * PC-10/D-16/C-03: one DSH action card as a native Paseo plugin timeline item.
 * `data` mirrors the `actionCards` projection's proposal for the card plus the
 * decision once one exists, so a renderer draws the interactive card and its
 * settled state from one item (upserted by the stable id). The id is DSH's
 * `ActionCardId`: the id of the assistant message whose answer carried the
 * card's `action-card` block (dsh-action-cards types.ts, 0.3.0-rc.1).
 */
export function actionCardItem(
  dshSessionId: string,
  cardId: string,
  data: {
    cardId: string;
    action: string;
    title: string;
    brief: string;
    turn: number;
    details: Record<string, Json>;
    decision?: { phase: string; data?: Record<string, Json> };
  },
): ProviderTimelineItem {
  return {
    type: "plugin",
    id: `card-${cardId}`,
    pluginId: PLUGIN_ID,
    kind: "dsh-action-card",
    version: 1,
    data: { dshSessionId, ...data },
  };
}

/**
 * D-24: the image blocks of one tool result, forwarded as attachment refs (the
 * projection keeps text only, so screenshots and office renders would drop).
 * The refs are enough to render once a client plugin fetches bytes through the
 * `dsh-web-provider.attachment` RPC (session/attachment on the wire).
 */
export function toolImageItem(
  dshSessionId: string,
  callId: string,
  tool: string,
  images: Json[],
): ProviderTimelineItem {
  return {
    type: "plugin",
    id: `tool-image-${callId}`,
    pluginId: PLUGIN_ID,
    kind: "tool-image",
    version: 1,
    data: { dshSessionId, callId, tool, images },
  };
}

/** The image attachment refs of a tool-result content block list, if any. */
export function imageAttachmentBlocks(content: unknown): Json[] {
  if (!Array.isArray(content)) return [];
  const images: Json[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const value = block as { type?: unknown; attachment?: unknown };
    if (value.type !== "image") continue;
    if (typeof value.attachment !== "object" || value.attachment === null) continue;
    images.push(value.attachment as Json);
  }
  return images;
}

/**
 * D-23d: one DSH forge plugin record (ignorable `plugin:`-namespaced event)
 * as a plugin timeline item. Measured on the installed asar (0.2.2-rc.3):
 * the records reach a client on the session/follow wire as ignorable events
 * (dsh-api-session-controller session-wire-event.ts) and via the
 * client-visible projections forgeChangeRequests (bindings) and forgeWorktree
 * (created worktree) — but only when the optional forge bundle is enabled, so
 * the provider maps whatever arrives and emits nothing on its own.
 * `data` carries the record payload verbatim plus its record type; the id is
 * keyed on the event seq so replay upserts the same row.
 */
export function forgeRecordItem(
  seq: number,
  recordType: string,
  data: Record<string, Json>,
  /** D-23d fallback: overrides the seq-keyed id (the projection carries no seq). */
  id?: string,
): ProviderTimelineItem {
  return {
    type: "plugin",
    id: id ?? `forge-record-${seq}`,
    pluginId: PLUGIN_ID,
    kind: "forge-record",
    version: 1,
    data: { recordType, ...data },
  };
}

/**
 * D-23d fallback: the stable id of one binding surfaced from the
 * forgeChangeRequests projection. The projection carries no event seq, so the
 * row keys on the binding URL (trailing slash normalized, matching both the
 * record schema and the projection's own URL parser) and replay upserts it.
 */
export function forgeBindingItemId(url: string): string {
  return `forge-record-binding-${url.replace(/\/+$/, "")}`;
}

/**
 * D-23d fallback: one forgeChangeRequests binding that no
 * `plugin:forge-session/binding` record event accounted for. Measured on the
 * installed asar (0.2.2-rc.3): the reference lookup persists a record only
 * when the tool output prints no own URL, so an unpiped `gh pr view` binds the
 * projection from its own output and writes no record. Same item shape as the
 * record path; `origin` is the projection's own binding vocabulary, carried
 * because no record payload exists to adopt verbatim.
 */
export function forgeProjectionItem(
  url: string,
  origin: string | undefined,
): ProviderTimelineItem {
  return forgeRecordItem(
    0,
    "plugin:forge-session/binding",
    { url, ...(origin === undefined ? {} : { origin }) },
    forgeBindingItemId(url),
  );
}

function asObject(value: Json): Record<string, Json> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value;
}

function stringField(fields: Record<string, Json>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = fields[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/** First string-or-number field value, stringified. */
function scalar(fields: Record<string, Json>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = fields[name];
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

function searchDetail(
  fields: Record<string, Json>,
  output: string | undefined,
  fallbackLabel: string,
): ProviderToolCallDetail {
  const query = scalar(fields, ["query"]);
  if (query) return { type: "search", query, toolName: "search", content: output };
  return plainText(fallbackLabel, undefined, "search");
}

/** One-line preview, bounded so a huge tool input cannot bloat the timeline. */
function preview(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length <= 96 ? oneLine : `${oneLine.slice(0, 93)}…`;
}

function todoSummary(fields: Record<string, Json>): string | undefined {
  const todos = fields["todos"];
  if (!Array.isArray(todos) || todos.length === 0) return undefined;
  let completed = 0;
  let inProgress = 0;
  for (const entry of todos) {
    const record = asObject(entry as Json);
    const status = record?.["status"];
    if (status === "completed") completed++;
    else if (status === "in_progress") inProgress++;
  }
  const pending = todos.length - completed - inProgress;
  const noun = todos.length === 1 ? "task" : "tasks";
  return `${todos.length} ${noun} — ${completed} completed, ${inProgress} in progress, ${pending} pending`;
}

/** Label list for array-valued inputs (questions, files): first few labels. */
function listSummary(
  fields: Record<string, Json>,
  key: string,
): string | undefined {
  const items = fields[key];
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const labels = items
    .map((item) =>
      typeof item === "string"
        ? item
        : stringField(asObject(item as Json) ?? {}, ["question", "path", "name", "title"]) ?? "",
    )
    .filter((label) => label.length > 0);
  if (labels.length === 0) return undefined;
  const shown = labels.slice(0, 3).join(", ");
  return labels.length > 3 ? `${labels.length}: ${shown}, …` : shown;
}

function workflowSummary(fields: Record<string, Json>): string | undefined {
  const meta = asObject(fields["meta"] as Json);
  const name = meta ? scalar(meta, ["name"]) : undefined;
  return name ?? preview(scalar(fields, ["script"]));
}
