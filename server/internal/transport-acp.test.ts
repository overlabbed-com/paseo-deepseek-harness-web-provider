import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { AcpTransport } from "./transport-acp.js";

/**
 * Unit tests for the SEAM-06 ACP transport adapter. The agent side is faked
 * over in-memory streams with the exact wire shapes read out of the installed
 * 0.2.2-rc.3 app.asar (@deepseek-ai/dsh-acp/lib/index.js); the live binary is
 * probed separately in server/live-acp.test.ts behind DSH_WEB_LIVE=1.
 */

interface RecordedRequest {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
}

const MODEL_VALUE = JSON.stringify(["deepseek", "deepseek-chat"]);
const CONFIG_OPTIONS = {
  options: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: MODEL_VALUE,
      options: [{ value: MODEL_VALUE, name: "DeepSeek Chat" }],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
      ],
    },
  ],
};

class FakeAcpAgent {
  readonly toAgent = new PassThrough();
  readonly fromAgent = new PassThrough();
  readonly requests: RecordedRequest[] = [];
  readonly responses: Array<Record<string, unknown>> = [];
  /** Raw lines sent to the transport before the session/prompt reply. */
  promptScript: Array<Record<string, unknown>> = [];
  /** Methods the agent never answers, to hold a request in flight. */
  hold: string[] = [];
  private buffer = "";

  constructor() {
    this.toAgent.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim() !== "") this.onLine(JSON.parse(line) as RecordedRequest);
      }
    });
  }

  private onLine(message: RecordedRequest): void {
    this.requests.push(message);
    if (message.id === undefined) return;
    if (this.hold.includes(message.method ?? "")) return;
    switch (message.method) {
      case "initialize":
        this.reply(message.id, {
          protocolVersion: 1,
          agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
          agentCapabilities: {
            promptCapabilities: { image: true, audio: false, embeddedContext: false },
            sessionCapabilities: { close: {}, list: {}, resume: {} },
          },
          authMethods: [],
        });
        return;
      case "session/new":
        this.reply(message.id, { sessionId: "dsh-1", configOptions: CONFIG_OPTIONS });
        return;
      case "session/resume":
        this.reply(message.id, { configOptions: CONFIG_OPTIONS });
        return;
      case "session/list":
        this.reply(message.id, { sessions: [{ sessionId: "dsh-0", cwd: "/tmp" }] });
        return;
      case "session/set_config_option":
        this.reply(message.id, { configOptions: CONFIG_OPTIONS });
        return;
      case "session/close":
        this.reply(message.id, {});
        return;
      case "session/prompt": {
        for (const entry of this.promptScript) this.fromAgent.write(`${JSON.stringify(entry)}\n`);
        this.reply(message.id, { stopReason: "end_turn" });
        return;
      }
      default:
        return;
    }
  }

  reply(id: number, result: unknown): void {
    this.fromAgent.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  send(message: Record<string, unknown>): void {
    this.fromAgent.write(`${JSON.stringify(message)}\n`);
  }

  /** The response the transport wrote for a client-bound request id. */
  responseFor(id: number): Record<string, unknown> | undefined {
    return this.responses.find((entry) => entry.id === id);
  }
}

function makeTransport(agent: FakeAcpAgent, sessionId = "paseo-1") {
  const events: ProviderEvent[] = [];
  const transport = new AcpTransport({
    sessionId,
    emit: (event) => events.push(event),
    streams: { input: agent.toAgent, output: agent.fromAgent },
  });
  return { transport, events };
}

function items(events: ProviderEvent[]): ProviderTimelineItem[] {
  return events
    .filter((event): event is Extract<ProviderEvent, { type: "timeline.item" }> => event.type === "timeline.item")
    .map((event) => event.item);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SEAM-06 AcpTransport", () => {
  it("completes the initialize handshake against the agent", async () => {
    const agent = new FakeAcpAgent();
    const { transport } = makeTransport(agent);
    const info = await transport.start();
    expect(info.protocolVersion).toBe(1);
    expect(info.agentCapabilities?.sessionCapabilities).toHaveProperty("list");
    expect(transport.imagePromptsAdvertised).toBe(true);
    expect(agent.requests[0]?.method).toBe("initialize");
    transport.dispose();
  });

  it("mints a session and projects configOptions as a session.config event", async () => {
    const agent = new FakeAcpAgent();
    const { transport, events } = makeTransport(agent);
    await transport.start();
    const sessionId = await transport.newSession("/tmp");
    expect(sessionId).toBe("dsh-1");
    expect(transport.acpSessionId).toBe("dsh-1");
    const config = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.config" }> => event.type === "session.config",
    );
    expect(config).toBeDefined();
    expect(config?.config.models).toEqual([
      { id: MODEL_VALUE, label: "DeepSeek Chat" },
    ]);
    expect(config?.config.thinkingOptions.map((option) => option.id)).toEqual(["low", "medium"]);
    expect(config?.config.model).toBe(MODEL_VALUE);
    expect(config?.config.thinkingOption).toBe("medium");
    expect(config?.config.modes).toEqual([]);
    transport.dispose();
  });

  it("projects session/update chunks, tool lifecycle and usage during a prompt", async () => {
    const agent = new FakeAcpAgent();
    agent.promptScript = [
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "dsh-1",
          update: {
            sessionUpdate: "agent_thought_chunk",
            messageId: "m1",
            content: { type: "text", text: "thinking" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "dsh-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "Hello" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "dsh-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-1",
            title: "bash",
            status: "in_progress",
            rawInput: { command: "ls" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "dsh-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "file.txt" } }],
          },
        },
      },
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "dsh-1",
          update: { sessionUpdate: "usage_update", used: 4321, size: 65536 },
        },
      },
    ];
    const { transport, events } = makeTransport(agent);
    await transport.start();
    await transport.newSession("/tmp");
    const result = await transport.prompt({
      type: "message",
      content: [{ type: "text", text: "hi" }],
    });
    expect(result.stopReason).toBe("end_turn");
    const promptRequest = agent.requests.find((entry) => entry.method === "session/prompt");
    expect(promptRequest?.params).toEqual({
      sessionId: "dsh-1",
      prompt: [{ type: "text", text: "hi" }],
    });
    const rows = items(events);
    expect(rows.map((row) => row.type)).toEqual([
      "reasoning",
      "assistant_message",
      "tool_call",
      "tool_call",
    ]);
    expect((rows[3] as { id: string }).id).toBe((rows[2] as { id: string }).id);
    const calls = rows.filter((row) => row.type === "tool_call") as Array<
      Extract<ProviderTimelineItem, { type: "tool_call" }>
    >;
    expect(calls[0]?.callId).toBe("call-1");
    expect(calls[0]?.status).toBe("running");
    expect(calls[1]?.id).toBe(calls[0]?.id);
    expect(calls[1]?.status).toBe("completed");
    expect(calls[1]?.error).toBeNull();
    const usage = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.usage" }> => event.type === "session.usage",
    );
    expect(usage?.usage).toEqual({ contextWindowUsedTokens: 4321, contextWindowMaxTokens: 65536 });
    transport.dispose();
  });

  it("maps session/request_permission to a permission request and answers allow", async () => {
    const agent = new FakeAcpAgent();
    agent.promptScript = [
      {
        jsonrpc: "2.0",
        id: 900,
        method: "session/request_permission",
        params: {
          sessionId: "dsh-1",
          toolCall: { toolCallId: "call-9" },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      },
    ];
    const agentLines: Array<Record<string, unknown>> = [];
    const originalWrite = agent.toAgent.write.bind(agent.toAgent);
    agent.toAgent.write = ((chunk: unknown) => {
      const text = typeof chunk === "string" ? chunk : String(chunk);
      if (text.includes('"id":900') && text.includes('"result"')) agentLines.push(JSON.parse(text) as Record<string, unknown>);
      return originalWrite(chunk as never);
    }) as typeof agent.toAgent.write;
    const { transport, events } = makeTransport(agent);
    await transport.start();
    await transport.newSession("/tmp");
    const promptPromise = transport.prompt({
      type: "message",
      content: [{ type: "text", text: "run it" }],
    });
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "session.permission")) {
        throw new Error("no permission event yet");
      }
    });
    const permission = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.permission" }> =>
        event.type === "session.permission",
    );
    expect(permission?.request.kind).toBe("tool");
    expect(permission?.request.actions).toEqual([
      { id: "allow-once", label: "Allow once", behavior: "allow" },
      { id: "reject-once", label: "Reject", behavior: "deny" },
    ]);
    transport.answerPermission(permission!.request.id, { behavior: "allow" });
    await vi.waitFor(() => {
      if (agentLines.length === 0) throw new Error("no answer written yet");
    });
    expect(agentLines[0]).toEqual({
      jsonrpc: "2.0",
      id: 900,
      result: { outcome: { outcome: "selected", optionId: "allow-once" } },
    });
    expect(events.some((event) => event.type === "session.permission_resolved")).toBe(true);
    await promptPromise;
    transport.dispose();
  });

  it("degrades loudly: a deny with no matching option cancels and emits a notice", async () => {
    const agent = new FakeAcpAgent();
    agent.promptScript = [
      {
        jsonrpc: "2.0",
        id: 901,
        method: "session/request_permission",
        params: {
          sessionId: "dsh-1",
          toolCall: { toolCallId: "call-9" },
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        },
      },
    ];
    const agentLines: Array<Record<string, unknown>> = [];
    const originalWrite = agent.toAgent.write.bind(agent.toAgent);
    agent.toAgent.write = ((chunk: unknown) => {
      const text = typeof chunk === "string" ? chunk : String(chunk);
      if (text.includes('"id":901') && text.includes('"result"')) agentLines.push(JSON.parse(text) as Record<string, unknown>);
      return originalWrite(chunk as never);
    }) as typeof agent.toAgent.write;
    const { transport, events } = makeTransport(agent);
    await transport.start();
    await transport.newSession("/tmp");
    const promptPromise = transport.prompt({
      type: "message",
      content: [{ type: "text", text: "run it" }],
    });
    await vi.waitFor(() => {
      if (!events.some((event) => event.type === "session.permission")) {
        throw new Error("no permission event yet");
      }
    });
    const permission = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.permission" }> =>
        event.type === "session.permission",
    )!;
    transport.answerPermission(permission.request.id, { behavior: "deny" });
    await vi.waitFor(() => {
      if (agentLines.length === 0) throw new Error("no answer written yet");
    });
    expect(agentLines[0]).toEqual({
      jsonrpc: "2.0",
      id: 901,
      result: { outcome: { outcome: "cancelled" } },
    });
    const notice = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.notice" }> => event.type === "session.notice",
    );
    expect(notice?.notice.severity).toBe("warning");
    expect(notice?.notice.title).toBe("Permission answer dropped");
    await promptPromise;
    transport.dispose();
  });

  it("announces unmapped update kinds instead of swallowing them", async () => {
    const agent = new FakeAcpAgent();
    agent.promptScript = [
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "dsh-1", update: { sessionUpdate: "plan" } },
      },
    ];
    const { transport, events } = makeTransport(agent);
    await transport.start();
    await transport.newSession("/tmp");
    await transport.prompt({ type: "message", content: [{ type: "text", text: "hi" }] });
    const notice = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.notice" }> => event.type === "session.notice",
    );
    expect(notice?.notice.severity).toBe("warning");
    expect(notice?.notice.description).toContain("commands, uploads, skills-as-commands, steer, presets");
    transport.dispose();
  });

  it("refuses command prompts and unmappable content loudly", async () => {
    const agent = new FakeAcpAgent();
    const { transport } = makeTransport(agent);
    await transport.start();
    await transport.newSession("/tmp");
    await expect(
      transport.prompt({ type: "command", name: "goal", arguments: "" }),
    ).rejects.toThrow(/no command plane/);
    await expect(
      transport.prompt({
        type: "message",
        content: [{ type: "uploaded_file", id: "f", fileName: "x", mimeType: "text/plain", size: 1, path: "/x" }],
      }),
    ).rejects.toThrow(/no ACP representation/);
    transport.dispose();
  });

  it("lists, resumes and closes; dispose rejects in-flight requests", async () => {
    const agent = new FakeAcpAgent();
    const { transport } = makeTransport(agent);
    await transport.start();
    expect(await transport.listSessions()).toEqual([{ sessionId: "dsh-0", cwd: "/tmp" }]);
    await transport.resumeSession("dsh-0", "/tmp");
    expect(transport.acpSessionId).toBe("dsh-0");
    await transport.closeSession();
    expect(transport.acpSessionId).toBeUndefined();
    agent.hold = ["session/list"];
    const hanging = transport.listSessions();
    transport.dispose();
    await expect(hanging).rejects.toThrow(/disposed/);
  });
});
