import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type {
  ProviderConfigState,
  ProviderEvent,
  ProviderPermissionResponse,
  ProviderPrompt,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import {
  assistantMessageItem,
  reasoningItem,
  toolCallItem,
  toolResultItem,
  type Json,
  type ToolRecord,
} from "./timeline.js";
import { DshError } from "./wire.js";

/**
 * SEAM-06 — ACP transport adapter (docs/roadmap-full-coverage-2026-11-15.md).
 *
 * Speaks the client side of the Agent Client Protocol to a spawned
 * `dsh --profile acp` over stdio NDJSON, where a loopback HTTP host cannot
 * bind. Wire shapes verified against the installed 0.2.2-rc.3 harness
 * (@deepseek-ai/dsh-acp/lib/index.js, extracted from the app.asar 2026-11-17):
 * requests initialize / session/new / session/prompt / session/cancel /
 * session/set_config_option / session/list / session/resume / session/close;
 * the client-bound `session/update` notification and the client-bound
 * `session/request_permission` request.
 *
 * ACCEPTED LOSSES against the dsh web host surface (the roadmap's SEAM-06
 * list) — the ACP bridge is automation-only and exposes none of these, so no
 * honest wire call exists:
 * - commands (composer commands, real /goal and /plan)
 * - uploads (fileUploads/upload and image-limit negotiation)
 * - skills-as-commands
 * - steer (mid-turn message injection)
 * - presets (agentPresets)
 * Anything the wire carries that this adapter cannot map is degraded LOUDLY:
 * a `session.notice` (warning) naming the unmapped value, never silence — the
 * repo's S-02/S-04 pattern. Capability advertising stays with the provider
 * connection (provider.ts), which this module does not touch.
 */

/** The ACP surface this adapter maps onto the Paseo seam. */
export interface AcpTransportOptions {
  /** The Paseo session id every emitted event carries. */
  sessionId: string;
  /** Sink for ProviderEvents (timeline items, notices, usage, config). */
  emit: (event: ProviderEvent) => void;
  /** Spawn command; defaults to the shipped ACP profile. */
  command?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Test seam: pre-connected streams instead of a spawned child. `input` is
   * what the adapter writes to (the agent's stdin), `output` what it reads
   * (the agent's stdout).
   */
  streams?: { input: Writable; output: Readable };
}

interface AcpAgentInfo {
  protocolVersion: number;
  agentCapabilities?: {
    promptCapabilities?: { image?: boolean };
    sessionCapabilities?: Record<string, unknown>;
  };
}

interface AcpConfigOptions {
  options?: Array<{
    id?: string;
    name?: string;
    category?: string;
    type?: string;
    currentValue?: Json;
    options?: Array<{ value?: Json; name?: string; description?: string }>;
  }>;
}

interface AcpUpdate {
  sessionUpdate?: string;
  content?: { type?: string; text?: string };
  toolCallId?: string;
  title?: string;
  status?: string;
  rawInput?: Json;
  used?: number;
  size?: number;
  configOptions?: AcpConfigOptions;
}

interface PendingPermission {
  permissionId: string;
  /** ACP option ids by behavior, for mapping a Paseo answer back. */
  allowOption?: string;
  denyOption?: string;
  options: Array<{ optionId?: string; name?: string; kind?: string }>;
  resolve: (outcome: { outcome: string; optionId?: string }) => void;
}

const ACP_METHODS = {
  initialize: "initialize",
  sessionNew: "session/new",
  sessionList: "session/list",
  sessionResume: "session/resume",
  sessionClose: "session/close",
  sessionSetConfigOption: "session/set_config_option",
  sessionPrompt: "session/prompt",
  sessionCancel: "session/cancel",
  sessionRequestPermission: "session/request_permission",
  sessionUpdate: "session/update",
} as const;

export class AcpTransport {
  private readonly options: AcpTransportOptions;
  private child: ChildProcess | undefined;
  private input: Writable | undefined;
  private nextId = 1;
  private rowSeq = 0;
  private readonly pending = new Map<
    number,
    { resolve: (value: Json) => void; reject: (error: Error) => void }
  >();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly toolRecords = new Map<string, ToolRecord>();
  private readonly unmapped = new Set<string>();
  private agentInfo: AcpAgentInfo | undefined;
  /** The one DSH session this adapter owns over the ACP wire. */
  acpSessionId: string | undefined;
  private settled = false;

  constructor(options: AcpTransportOptions) {
    this.options = options;
  }

  /** Spawn (or adopt) the ACP agent and complete the initialize handshake. */
  async start(): Promise<AcpAgentInfo> {
    let output: Readable | undefined;
    if (this.options.streams !== undefined) {
      this.input = this.options.streams.input;
      output = this.options.streams.output;
    } else {
      const command = this.options.command ?? ["dsh", "--profile", "acp"];
      this.child = spawn(command[0]!, command.slice(1), {
        cwd: this.options.cwd,
        env: this.options.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.child.stderr?.on("data", (chunk: Buffer) => {
        /* The ACP profile logs to stderr; surface anomalies loudly rather
           than letting them vanish inside a pipe. */
        const text = chunk.toString("utf8").trim();
        if (text !== "") console.error(`[dsh-acp] agent stderr: ${text}`);
      });
      this.child.on("error", (error) =>
        this.fail(new DshError(`ACP agent failed to spawn: ${error.message}`, "ACP_SPAWN_FAILED")),
      );
      this.child.on("exit", (code) => {
        if (!this.settled) {
          this.fail(
            new DshError(
              `ACP agent exited (code ${code}) before the handshake completed`,
              "ACP_AGENT_EXITED",
            ),
          );
        }
      });
      this.input = this.child.stdin ?? undefined;
      output = this.child.stdout ?? undefined;
    }
    if (this.input === undefined || output === undefined) {
      throw new DshError("ACP agent streams are unavailable", "ACP_NO_STREAMS");
    }
    createInterface({ input: output }).on("line", (line) => this.onLine(line));
    this.agentInfo = (await this.request(ACP_METHODS.initialize, {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    })) as unknown as AcpAgentInfo;
    return this.agentInfo;
  }

  /** Whether the agent advertised image prompt admission at initialize. */
  get imagePromptsAdvertised(): boolean {
    return this.agentInfo?.agentCapabilities?.promptCapabilities?.image === true;
  }

  /** Mint a fresh DSH session under `cwd` and adopt its model config. */
  async newSession(cwd: string, mcpServers: Json = []): Promise<string> {
    const result = (await this.request(ACP_METHODS.sessionNew, {
      cwd,
      mcpServers,
    })) as { sessionId?: string; configOptions?: AcpConfigOptions };
    if (typeof result.sessionId !== "string" || result.sessionId === "") {
      throw new DshError("session/new returned no sessionId", "ACP_BAD_REPLY", result);
    }
    this.acpSessionId = result.sessionId;
    this.emitConfig(result.configOptions);
    return result.sessionId;
  }

  /** Adopt a persisted DSH session (must live under `cwd`). */
  async resumeSession(dshSessionId: string, cwd: string): Promise<void> {
    const result = (await this.request(ACP_METHODS.sessionResume, {
      sessionId: dshSessionId,
      cwd,
      mcpServers: [],
    })) as { configOptions?: AcpConfigOptions };
    this.acpSessionId = dshSessionId;
    this.emitConfig(result.configOptions);
  }

  /** List persisted sessions, optionally scoped to one directory. */
  async listSessions(cwd?: string): Promise<Array<{ sessionId: string; cwd?: string }>> {
    const result = (await this.request(ACP_METHODS.sessionList, {
      ...(cwd === undefined ? {} : { cwd }),
    })) as { sessions?: Array<{ sessionId?: string; cwd?: string }> };
    return (result.sessions ?? []).filter(
      (entry): entry is { sessionId: string; cwd?: string } =>
        typeof entry.sessionId === "string",
    );
  }

  /**
   * Run one prompt turn. Only text and image content map; the ACP wire has no
   * command plane (accepted loss), so a command input is refused loudly.
   */
  async prompt(input: ProviderPrompt["input"]): Promise<{ stopReason: string }> {
    const sessionId = this.requireSession();
    if (input.type === "command") {
      throw new DshError(
        `Composer command /${input.name} cannot run over the ACP transport: the ACP surface has no command plane (SEAM-06 accepted loss). Send the instruction as a message instead.`,
        "ACP_NO_COMMANDS",
      );
    }
    const prompt: Json = input.content.map((block): Json => {
      if (block.type === "text") return { type: "text", text: block.text };
      if (block.type === "image") {
        if (!this.imagePromptsAdvertised) {
          throw new DshError(
            "The ACP agent did not advertise image prompt support at initialize; refusing to send an image it would reject.",
            "ACP_NO_IMAGE_PROMPTS",
          );
        }
        return { type: "image", data: block.data, mimeType: block.mimeType };
      }
      throw new DshError(
        `Content block type ${JSON.stringify(block.type)} has no ACP representation (SEAM-06 accepted loss: uploads/attachments).`,
        "ACP_UNMAPPABLE_CONTENT",
      );
    });
    const result = (await this.request(ACP_METHODS.sessionPrompt, {
      sessionId,
      prompt,
    })) as { stopReason?: string };
    return { stopReason: result.stopReason ?? "end_turn" };
  }

  /** Cancel the in-flight turn (a no-op notification when idle). */
  cancel(): void {
    if (this.acpSessionId === undefined) return;
    this.notify(ACP_METHODS.sessionCancel, { sessionId: this.acpSessionId });
  }

  /** Apply one advertised config option (model / reasoning effort). */
  async setConfigOption(configId: string, value: Json): Promise<void> {
    const sessionId = this.requireSession();
    const result = (await this.request(ACP_METHODS.sessionSetConfigOption, {
      sessionId,
      configId,
      value,
    })) as { configOptions?: AcpConfigOptions };
    this.emitConfig(result.configOptions);
  }

  /** Close the DSH session on the ACP wire. */
  async closeSession(): Promise<void> {
    if (this.acpSessionId === undefined) return;
    await this.request(ACP_METHODS.sessionClose, { sessionId: this.acpSessionId });
    this.acpSessionId = undefined;
  }

  /**
   * Answer a pending `session/request_permission`. A Paseo `allow` maps to the
   * first advertised allow option, `deny` to the first deny option; when the
   * agent advertised no matching option the request is cancelled and the
   * degradation is announced.
   */
  answerPermission(permissionId: string, response: ProviderPermissionResponse): void {
    const pending = this.pendingPermissions.get(permissionId);
    if (pending === undefined) return;
    this.pendingPermissions.delete(permissionId);
    const optionId =
      response.behavior === "allow"
        ? response.selectedActionId !== undefined &&
            pending.options.some((option) => option.optionId === response.selectedActionId)
          ? response.selectedActionId
          : pending.allowOption
        : pending.denyOption;
    if (optionId === undefined) {
      this.options.emit({
        type: "session.notice",
        sessionId: this.options.sessionId,
        notice: {
          id: `acp-permission-unanswerable-${permissionId}`,
          severity: "warning",
          title: "Permission answer dropped",
          description: `The ACP agent advertised no option matching a ${response.behavior} answer for ${permissionId}; the request was cancelled instead.`,
        },
      });
      pending.resolve({ outcome: "cancelled" });
      return;
    }
    pending.resolve({ outcome: "selected", optionId });
    this.options.emit({
      type: "session.permission_resolved",
      sessionId: this.options.sessionId,
      permissionId,
    });
  }

  /** Tear the agent down; pending requests reject. */
  dispose(): void {
    this.settled = true;
    for (const entry of this.pending.values()) {
      entry.reject(new DshError("ACP transport disposed", "ACP_DISPOSED"));
    }
    this.pending.clear();
    for (const pending of this.pendingPermissions.values()) {
      pending.resolve({ outcome: "cancelled" });
    }
    this.pendingPermissions.clear();
    this.child?.kill();
    this.input?.end();
  }

  private requireSession(): string {
    if (this.acpSessionId === undefined) {
      throw new DshError(
        "No ACP session is open; call newSession or resumeSession first",
        "ACP_NO_SESSION",
      );
    }
    return this.acpSessionId;
  }

  private request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++;
    const promise = new Promise<Json>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.write({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  private notify(method: string, params: Json): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: Json): void {
    if (this.input === undefined) {
      throw new DshError("ACP transport is not started", "ACP_NOT_STARTED");
    }
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(line: string): void {
    if (line.trim() === "") return;
    let message: Record<string, Json>;
    try {
      message = JSON.parse(line) as Record<string, Json>;
    } catch (error) {
      console.error(
        `[dsh-acp] dropping unparseable agent line: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    if (
      typeof message.id === "number" &&
      (message.result !== undefined || message.error !== undefined)
    ) {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) {
        const error = message.error as { message?: string };
        pending.reject(
          new DshError(error.message ?? "ACP request failed", "ACP_REQUEST_FAILED", error),
        );
      } else {
        pending.resolve((message.result ?? {}) as Json);
      }
      return;
    }
    if (typeof message.method === "string") {
      if (message.method === ACP_METHODS.sessionUpdate) {
        this.onUpdate((message.params ?? {}) as { update?: AcpUpdate });
      } else if (message.method === ACP_METHODS.sessionRequestPermission) {
        this.onPermissionRequest(
          message.id as number,
          (message.params ?? {}) as {
            toolCall?: { toolCallId?: string };
            options?: PendingPermission["options"];
          },
        );
      } else {
        this.noticeUnmapped(`agent request ${message.method}`);
      }
    }
  }

  private onUpdate(params: { update?: AcpUpdate }): void {
    const update = params.update;
    if (update === undefined || typeof update.sessionUpdate !== "string") {
      this.noticeUnmapped("session/update without a sessionUpdate value");
      return;
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = update.content?.text ?? "";
        if (text !== "") {
          this.emitItem(assistantMessageItem(`acp-msg-${this.nextRowId()}`, text));
        }
        return;
      }
      case "agent_thought_chunk": {
        const text = update.content?.text ?? "";
        if (text !== "") {
          this.emitItem(reasoningItem(`acp-thought-${this.nextRowId()}`, text));
        }
        return;
      }
      case "tool_call": {
        const callId = update.toolCallId ?? `acp-tool-${this.nextRowId()}`;
        const record = toolCallItem({
          id: `acp-call-${callId}`,
          callId,
          tool: update.title ?? "unknown_tool",
          input: (update.rawInput ?? {}) as Json,
        });
        this.toolRecords.set(callId, record);
        this.emitItem(record.item);
        return;
      }
      case "tool_call_update": {
        const record =
          update.toolCallId === undefined ? undefined : this.toolRecords.get(update.toolCallId);
        if (record === undefined) {
          this.noticeUnmapped("tool_call_update for an unknown toolCallId");
          return;
        }
        const output = update.content?.text;
        const failed = update.status === "failed";
        const next = toolResultItem(record, {
          status: failed ? "failed" : update.status === "pending" ? "running" : "completed",
          ...(output === undefined ? {} : { output }),
          ...(failed ? { error: output ?? "ACP tool call failed" } : {}),
        });
        this.toolRecords.set(next.item.callId, next);
        this.emitItem(next.item);
        return;
      }
      case "usage_update": {
        this.options.emit({
          type: "session.usage",
          sessionId: this.options.sessionId,
          usage: {
            ...(typeof update.used === "number" ? { contextWindowUsedTokens: update.used } : {}),
            ...(typeof update.size === "number" ? { contextWindowMaxTokens: update.size } : {}),
          },
        });
        return;
      }
      case "config_option_update": {
        this.emitConfig(update.configOptions);
        return;
      }
      default:
        this.noticeUnmapped(`session/update ${update.sessionUpdate}`);
    }
  }

  private onPermissionRequest(
    requestId: number,
    params: { toolCall?: { toolCallId?: string }; options?: PendingPermission["options"] },
  ): void {
    const permissionId = `acp-perm-${this.nextRowId()}`;
    const options = params.options ?? [];
    const pending: PendingPermission = {
      permissionId,
      options,
      allowOption: options.find((option) => option.kind?.startsWith("allow"))?.optionId,
      denyOption: options.find(
        (option) => option.kind?.startsWith("reject") || option.kind?.startsWith("deny"),
      )?.optionId,
      resolve: (outcome) => {
        this.write({ jsonrpc: "2.0", id: requestId, result: { outcome } });
      },
    };
    this.pendingPermissions.set(permissionId, pending);
    this.options.emit({
      type: "session.permission",
      sessionId: this.options.sessionId,
      request: {
        id: permissionId,
        name: "acp_tool_permission",
        kind: "tool",
        title: "DSH asks for permission",
        description: `The ACP agent requested a permission decision (tool call ${JSON.stringify(params.toolCall?.toolCallId)}).`,
        actions: options.map((option) => ({
          id: option.optionId ?? "",
          label: option.name ?? option.optionId ?? "Choose",
          behavior: option.kind?.startsWith("allow") ? ("allow" as const) : ("deny" as const),
        })),
        metadata: { options: options as unknown as Json },
      },
    });
  }

  private emitConfig(configOptions: AcpConfigOptions | undefined): void {
    const entries = configOptions?.options ?? [];
    const modelEntry = entries.find((entry) => entry.id === "model");
    const reasoningEntry = entries.find((entry) => entry.id === "reasoning_effort");
    const config: ProviderConfigState = {
      models: (modelEntry?.options ?? []).map((option) => ({
        id: String(option.value ?? ""),
        label: option.name ?? String(option.value ?? ""),
        ...(option.description === undefined ? {} : { description: option.description }),
      })),
      modes: [],
      thinkingOptions: (reasoningEntry?.options ?? []).map((option) => ({
        id: String(option.value ?? ""),
        label: option.name ?? String(option.value ?? ""),
        ...(option.description === undefined ? {} : { description: option.description }),
      })),
      ...(modelEntry?.currentValue === undefined ? {} : { model: String(modelEntry.currentValue) }),
      ...(reasoningEntry?.currentValue === undefined
        ? {}
        : { thinkingOption: String(reasoningEntry.currentValue) }),
    };
    this.options.emit({
      type: "session.config",
      sessionId: this.options.sessionId,
      config,
    });
  }

  private nextRowId(): number {
    this.rowSeq += 1;
    return this.rowSeq;
  }

  private emitItem(item: ProviderTimelineItem): void {
    this.options.emit({ type: "timeline.item", sessionId: this.options.sessionId, item });
  }

  private noticeUnmapped(detail: string): void {
    if (this.unmapped.has(detail)) return;
    this.unmapped.add(detail);
    console.warn(`[dsh-acp] unmapped wire value: ${detail}`);
    this.options.emit({
      type: "session.notice",
      sessionId: this.options.sessionId,
      notice: {
        id: `acp-unmapped-${detail.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`,
        severity: "warning",
        title: "ACP feature not projected",
        description: `The ACP agent sent ${detail}; this adapter has no Paseo mapping for it (SEAM-06 accepted losses: commands, uploads, skills-as-commands, steer, presets).`,
      },
    });
  }

  private fail(error: DshError): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    console.error(`[dsh-acp] ${error.message}`);
  }
}
