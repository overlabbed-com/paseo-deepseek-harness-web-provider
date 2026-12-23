import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ProviderEvent,
  ProviderPersistence,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { Session } from "./session.js";
import type { DshResult, DshWire, StreamHandle, StreamSink } from "./wire.js";

type Handler = (args: unknown) => DshResult | Promise<DshResult>;
type Emitted = ProviderEvent & { type: string; [key: string]: unknown };

interface StreamRecord {
  endpoint: string;
  args: unknown;
  sink: StreamSink;
  cancelled: boolean;
}

class ScriptedWire {
  readonly connection = { connected: true };
  readonly calls: Array<{ endpoint: string; args: unknown }> = [];
  readonly streams: StreamRecord[] = [];
  readonly jobs: unknown[] = [];
  private readonly handlers = new Map<string, Handler>();

  handle(endpoint: string, handler: Handler): void {
    this.handlers.set(endpoint, handler);
  }

  async call(endpoint: string, args: unknown): Promise<DshResult> {
    this.calls.push({ endpoint, args });
    const handler = this.handlers.get(endpoint);
    if (handler !== undefined) return await handler(args);
    if (endpoint === "session/create") return { ok: true, value: { sessionId: "session-scripted" } };
    if (endpoint === "session/state") {
      return { ok: true, value: { running: false, active: false, queue: [], pendingInput: [] } };
    }
    if (endpoint === "session/resumeQueue") return { ok: true, value: { accepted: true } };
    if (endpoint === "agentPresets/list") {
      return {
        ok: true,
        value: { presets: [{ id: "standard", isDefault: true, name: "Standard" }] },
      };
    }
    if (endpoint === "agentPresets/label") return { ok: true, value: null };
    if (endpoint === "agentPresets/composed") return { ok: true, value: "standard" };
    if (endpoint === "permissionPresets/catalog") {
      return { ok: true, value: { options: [] } };
    }
    if (endpoint === "commands/list") return { ok: true, value: [] };
    if (endpoint === "skills/list") return { ok: true, value: { skills: [] } };
    if (endpoint === "session/fork") return { ok: true, value: { sessionId: "session-child" } };
    return { ok: true, value: {} };
  }

  open(endpoint: string, args: unknown, sink: StreamSink): StreamHandle {
    const record: StreamRecord = { endpoint, args, sink, cancelled: false };
    this.streams.push(record);
    if (endpoint === "job/list") {
      sink.item({ type: "rows", jobs: this.jobs });
      sink.end();
    }
    return {
      item: () => undefined,
      end: () => undefined,
      cancel: () => {
        record.cancelled = true;
      },
    };
  }

  onConnection(): () => void {
    return () => undefined;
  }

  stream(endpoint: string, index = 0): StreamRecord {
    const found = this.streams.filter((entry) => entry.endpoint === endpoint);
    const record = found[index];
    if (record === undefined) throw new Error(`No ${endpoint} stream at index ${String(index)}`);
    return record;
  }

  callCount(endpoint: string): number {
    return this.calls.filter((call) => call.endpoint === endpoint).length;
  }

  callsTo(endpoint: string): Array<{ endpoint: string; args: unknown }> {
    return this.calls.filter((call) => call.endpoint === endpoint);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

function makeSession(
  wire: ScriptedWire,
  options: {
    config?: Partial<ProviderSessionConfig>;
    subagent?: {
      dshSessionId: string;
      parentSessionId: string;
      dshParentSessionId: string;
    };
  } = {},
) {
  const events: Emitted[] = [];
  const session = new Session({
    id: "paseo-1",
    config: {
      cwd: "/tmp",
      env: {},
      settings: {},
      mcpServers: {},
      persist: true,
      ...(options.config ?? {}),
    },
    wire: wire as unknown as DshWire,
    capabilities: [],
    catalog: () => null,
    emit: (event) => {
      events.push(event as unknown as Emitted);
    },
    onClosed: () => undefined,
    answerWaterfall: async () => ({ ok: true, value: null }),
    ...(options.subagent === undefined ? {} : { subagent: options.subagent }),
  });
  return { session, events };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 3_000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${message}`);
}

async function openWithSnapshot(
  wire: ScriptedWire,
  session: Session,
  options: {
    persistence?: ProviderPersistence;
    history?: "replay" | "skip";
    records?: unknown[];
    projections?: Record<string, unknown>;
  } = {},
): Promise<void> {
  const opening = session.open(
    "open-req",
    options.persistence,
    options.history ?? "skip",
  );
  await waitFor(
    () => wire.streams.filter((entry) => entry.endpoint === "session/follow").length === 1,
    "session/follow stream",
  );
  wire.stream("session/follow", 0).sink.item({
    type: "snapshot",
    projections: { values: options.projections ?? {} },
    records: options.records ?? [],
  });
  await opening;
}

function configEvents(events: Emitted[]): Emitted[] {
  return events.filter((event) => event.type === "session.config");
}

function lastConfig(events: Emitted[]): Record<string, any> {
  const configs = configEvents(events);
  const last = configs.at(-1);
  if (last === undefined) throw new Error("no session.config emitted");
  return last.config as Record<string, any>;
}

describe("DSH 0.4.0-alpha.1: recorded preset label fallback", () => {
  it("uses agentPresets/label for a recorded preset absent from the filtered roster", async () => {
    const wire = new ScriptedWire();
    wire.handle("session/create", () => ({
      ok: true,
      value: { sessionId: "session-scripted", agentPreset: "hidden-role" },
    }));
    wire.handle("agentPresets/label", () => ({
      ok: true,
      value: {
        id: "hidden-role",
        name: "Hidden Role",
        description: "Recorded but filtered from the picker",
      },
    }));
    const { session, events } = makeSession(wire);
    await openWithSnapshot(wire, session);
    const calls = wire.callsTo("agentPresets/label");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual({ agentId: "session-scripted" });
    const config = lastConfig(events);
    expect(config.mode).toBe("hidden-role");
    expect(config.modes).toContainEqual({
      id: "hidden-role",
      label: "Hidden Role",
      description: "Recorded but filtered from the picker",
    });
    expect(config.modes).toContainEqual({ id: "plan", label: "Plan", description: expect.any(String) });
  });

  it("falls back to the recorded id when agentPresets/label returns null", async () => {
    const wire = new ScriptedWire();
    wire.handle("session/create", () => ({
      ok: true,
      value: { sessionId: "session-scripted", agentPreset: "hidden-role" },
    }));
    wire.handle("agentPresets/label", () => ({ ok: true, value: null }));
    const { session, events } = makeSession(wire);
    await openWithSnapshot(wire, session);
    const config = lastConfig(events);
    expect(config.mode).toBe("hidden-role");
    expect(config.modes).toContainEqual({ id: "hidden-role", label: "hidden-role" });
  });

  it("falls back to the recorded id when the host lacks agentPresets/label", async () => {
    const wire = new ScriptedWire();
    wire.handle("session/create", () => ({
      ok: true,
      value: { sessionId: "session-scripted", agentPreset: "hidden-role" },
    }));
    wire.handle("agentPresets/label", () => ({
      ok: false,
      error: { code: "gateway/method-unavailable", message: "no such method", details: {} },
    }));
    const { session, events } = makeSession(wire);
    await openWithSnapshot(wire, session);
    const config = lastConfig(events);
    expect(config.mode).toBe("hidden-role");
    expect(config.modes).toContainEqual({ id: "hidden-role", label: "hidden-role" });
  });

  it("keeps the default-roster behavior and does not call label for a listed preset", async () => {
    const wire = new ScriptedWire();
    let labels = 0;
    wire.handle("agentPresets/label", () => {
      labels += 1;
      return { ok: true, value: { id: "standard", name: "Should not be used" } };
    });
    const { session, events } = makeSession(wire);
    await openWithSnapshot(wire, session, { projections: { agentPreset: "standard" } });
    expect(labels).toBe(0);
    const config = lastConfig(events);
    expect(config.mode).toBe("standard");
    expect(config.modes.map((mode: any) => mode.id)).toEqual(["standard", "plan"]);
  });

  it("caches labels per session and refreshes when the recorded preset changes", async () => {
    const wire = new ScriptedWire();
    let recorded = "hidden-role";
    wire.handle("session/create", () => ({
      ok: true,
      value: { sessionId: "session-scripted", agentPreset: "hidden-role" },
    }));
    wire.handle("agentPresets/label", () => ({
      ok: true,
      value:
        recorded === "hidden-role"
          ? { id: "hidden-role", name: "Hidden Role" }
          : { id: "other-hidden", name: "Other Hidden" },
    }));
    const { session, events } = makeSession(wire);
    await openWithSnapshot(wire, session);
    expect(wire.callCount("agentPresets/label")).toBe(1);
    expect(lastConfig(events).modes).toContainEqual({ id: "hidden-role", label: "Hidden Role" });

    const projections = wire.stream("session/observeProjections");
    recorded = "other-hidden";
    projections.sink.item({
      type: "projection",
      seq: 1,
      changes: [{ key: "agentPreset", val: "other-hidden" }],
    });
    await waitFor(
      () =>
        configEvents(events).some(
          (event) =>
            (event.config as any).mode === "other-hidden" &&
            JSON.stringify((event.config as any).modes).includes("Other Hidden"),
        ),
      "label refresh for changed preset",
    );
    expect(wire.callCount("agentPresets/label")).toBe(2);

    // Switching back to the first recorded preset uses the per-session cache.
    recorded = "hidden-role";
    projections.sink.item({
      type: "projection",
      seq: 2,
      changes: [{ key: "agentPreset", val: "hidden-role" }],
    });
    await waitFor(
      () =>
        configEvents(events).some(
          (event) =>
            (event.config as any).mode === "hidden-role" &&
            Array.isArray((event.config as any).modes) &&
            (event.config as any).modes.some(
              (mode: any) => mode.id === "hidden-role" && mode.label === "Hidden Role",
            ),
        ),
      "cached label reuse",
    );
    expect(wire.callCount("agentPresets/label")).toBe(2);
  });
});

describe("DSH 0.4.0-alpha.1: session/resumeQueue on adopted idle Sessions", () => {
  const persisted: ProviderPersistence = { version: 1, data: { sessionId: "existing-session" } };

  it("resumes an idle adopted Session with queued input exactly once", async () => {
    const wire = new ScriptedWire();
    wire.handle("session/state", () => ({
      ok: true,
      value: {
        running: false,
        active: false,
        queue: [{ id: "q1", placement: "queued", content: [] }],
        pendingInput: [],
      },
    }));
    const { session } = makeSession(wire);
    await openWithSnapshot(wire, session, { persistence: persisted });
    const calls = wire.callsTo("session/resumeQueue");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual({ request: { sessionId: "existing-session" } });
  });

  it("resumes an idle adopted Session with pendingInput", async () => {
    const wire = new ScriptedWire();
    wire.handle("session/state", () => ({
      ok: true,
      value: { running: false, active: false, queue: null, pendingInput: ["question"] },
    }));
    const { session } = makeSession(wire);
    await openWithSnapshot(wire, session, { persistence: persisted });
    expect(wire.callsTo("session/resumeQueue")).toHaveLength(1);
  });

  it("resumes an idle warm Session (active true, running false) with queued input", async () => {
    // DSH 0.4 readState reports active: true whenever the Agent is loaded in
    // memory; that is the branch that carries the non-null queue.
    const wire = new ScriptedWire();
    wire.handle("session/state", () => ({
      ok: true,
      value: { running: false, active: true, queue: [{ id: "q1" }], pendingInput: [] },
    }));
    const { session } = makeSession(wire);
    await openWithSnapshot(wire, session, { persistence: persisted });
    expect(wire.callsTo("session/resumeQueue")).toHaveLength(1);
  });

  it("does not resume while a turn is running or when the inbox is empty", async () => {
    for (const state of [
      { running: true, active: true, queue: [{ id: "q1" }], pendingInput: [] },
      { running: false, active: false, queue: [], pendingInput: [] },
      { running: false, active: false, queue: null, pendingInput: [] },
      { running: false, active: true, queue: [], pendingInput: [] },
    ]) {
      const wire = new ScriptedWire();
      wire.handle("session/state", () => ({ ok: true, value: state }));
      const { session } = makeSession(wire);
      await openWithSnapshot(wire, session, { persistence: persisted });
      expect(wire.callsTo("session/resumeQueue"), JSON.stringify(state)).toHaveLength(0);
    }
  });

  it("does not call session/resumeQueue for fresh or subagent Sessions", async () => {
    const freshWire = new ScriptedWire();
    freshWire.handle("session/state", () => ({
      ok: true,
      value: { running: false, queue: [{ id: "q1" }], pendingInput: [] },
    }));
    const fresh = makeSession(freshWire);
    await openWithSnapshot(freshWire, fresh.session);
    expect(freshWire.callsTo("session/resumeQueue")).toHaveLength(0);
    expect(freshWire.callCount("session/state")).toBe(0);

    const subagentWire = new ScriptedWire();
    subagentWire.handle("session/state", () => ({
      ok: true,
      value: { running: false, queue: [{ id: "q1" }], pendingInput: [] },
    }));
    const subagent = makeSession(subagentWire, {
      subagent: {
        dshSessionId: "child-session",
        parentSessionId: "parent-session",
        dshParentSessionId: "parent-dsh",
      },
    });
    await openWithSnapshot(subagentWire, subagent.session, { persistence: persisted });
    expect(subagentWire.callsTo("session/resumeQueue")).toHaveLength(0);
  });

  it("ignores gateway/method-unavailable on older hosts and records the missing endpoint", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
    });
    const wire = new ScriptedWire();
    wire.handle("session/state", () => ({
      ok: true,
      value: { running: false, active: false, queue: [{ id: "q1" }], pendingInput: [] },
    }));
    wire.handle("session/resumeQueue", () => ({
      ok: false,
      error: { code: "gateway/method-unavailable", message: "no such method", details: {} },
    }));
    const { session } = makeSession(wire);
    await openWithSnapshot(wire, session, { persistence: persisted });
    expect(wire.callsTo("session/resumeQueue")).toHaveLength(1);
    expect(logs.join("\n")).toContain("session/resumeQueue=method-unavailable");
  });

  it("logs other refusals without failing the Session open", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
    });
    const wire = new ScriptedWire();
    wire.handle("session/state", () => ({
      ok: true,
      value: { running: false, active: false, queue: [{ id: "q1" }], pendingInput: [] },
    }));
    wire.handle("session/resumeQueue", () => ({
      ok: false,
      error: { code: "session/not-found", message: "gone", details: {} },
    }));
    const { session } = makeSession(wire);
    await openWithSnapshot(wire, session, { persistence: persisted });
    expect(wire.callsTo("session/resumeQueue")).toHaveLength(1);
    expect(logs.join("\n")).toContain("session/resumeQueue");
    expect(logs.join("\n")).toContain("session/not-found");
  });
});

describe("DSH 0.4.0-alpha.1: unknown events and seeded job headings", () => {
  it("ignores environment/change during replay and still projects later events", async () => {
    const wire = new ScriptedWire();
    const { session, events } = makeSession(wire);
    await openWithSnapshot(wire, session, {
      history: "replay",
      records: [
        {
          type: "event",
          event: {
            type: "environment/change",
            data: { id: "env-123" },
            seq: 0,
            time: 1,
          },
        },
        {
          type: "event",
          event: {
            type: "user/message",
            data: {
              source: { kind: "user", rpcId: "prompt-after-env" },
              content: [{ type: "text", text: "after environment change" }],
            },
            seq: 1,
            time: 2,
          },
        },
      ],
    });
    const user = events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "user_message" &&
        event.item.text === "after environment change",
    );
    expect(user).toBeDefined();
  });

  it("seeds job cards with description as the heading and label as fallback, keeping attached rows", async () => {
    const wire = new ScriptedWire();
    wire.jobs.push(
      {
        id: "job-described",
        kind: "pty-send",
        label: "fallback label",
        description: "Description heading",
        status: "running",
        startedAt: 1,
        output: { total: 0, earliest: 0 },
      },
      {
        id: "job-attached",
        kind: "pty-send",
        label: "fallback attached label",
        attached: true,
        status: "running",
        startedAt: 2,
        output: { total: 0, earliest: 0 },
      },
    );
    const { session, events } = makeSession(wire);
    await openWithSnapshot(wire, session);
    await waitFor(
      () =>
        events.filter(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "tool_call" &&
            event.item.name === "background_job",
        ).length >= 2,
      "seeded job cards",
    );
    const described = events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.id === "job-job-described",
    );
    const attached = events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.id === "job-job-attached",
    );
    expect(described, "described job card").toBeDefined();
    expect(attached, "attached job card").toBeDefined();
    if (described?.type === "timeline.item" && described.item.type === "tool_call") {
      expect(described.item.detail).toMatchObject({
        type: "plain_text",
        label: "Background job",
        text: "Description heading",
      });
    }
    if (attached?.type === "timeline.item" && attached.item.type === "tool_call") {
      expect(attached.item.detail).toMatchObject({
        type: "plain_text",
        label: "Background job",
        text: "fallback attached label",
      });
    }
  });
});
