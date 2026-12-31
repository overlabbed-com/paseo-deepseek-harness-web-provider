#!/usr/bin/env node
// A fake `dsh web` host for the provider suite. It speaks the real wire shape —
// the launch-token handshake, the `client-request` unary envelope, and the
// `/api/remote.mux` stream frames — so the provider is exercised through its
// real transport, not a mock.
//
//   node fake-host.mjs --profile web --no-open --host 127.0.0.1 --port 0
//
// Prints the one `dsh web:` line the provider waits for, then serves until
// killed. Every session it creates is `session-fake-1`.

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const TOKEN = "fake-token";
const COOKIE = "dsh-auth-fake=1";
const eventStreams = new Set();

/**
 * Test observation channel: append one JSON line per recorded host request to
 * `<DSH_HOME>/fake-requests.jsonl` so the suite can assert on the payloads the
 * provider actually sent (session/create env, session/prompt text). Silent
 * when DSH_HOME is unset — recording is a test-only affordance.
 */
// Synchronous on purpose: callers fire-and-forget (`void record(...)`), and the
// suite reads the log right after prompt_result — an async append raced the
// reader and flaked ~2 of 5 full-suite runs.
function record(method, data) {
  const home = process.env.DSH_HOME;
  if (home === undefined) return;
  try {
    mkdirSync(home, { recursive: true });
    appendFileSync(
      join(home, "fake-requests.jsonl"),
      JSON.stringify({ method, ...data }) + "\n",
    );
  } catch {
    // Recording must never break the fake host.
  }
}

const argv = process.argv.slice(2);
// Test observation channel: the host's own launch argv, so the suite can assert
// what the provider passed at boot (e.g. the isolation --patch, S-03).
void record("host-argv", { argv, pluginDataDir: process.env.DSH_WEB_PLUGIN_DATA_DIR ?? null });
const portFlag = argv.indexOf("--port");
const port = portFlag >= 0 ? Number(argv[portFlag + 1] ?? "0") : 0;

/** sessionId → { follows:Set<stream>, planActive, turn } */
const sessions = new Map();
/** Active child sessions waiting for an explicit finish trigger in tests. */
const activeSubagents = new Map();

/**
 * D-03: the fake host's background-job registry (the dsh-jobs-local shapes:
 * registry row, `job/registered`/`job/settled` session events, `job/list`
 * whole-set rows frames, `job/follow` opened/output/status frames).
 */
const jobs = new Map();
let jobCounter = 0;

function jobRowOf(job) {
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    ...(job.owner === undefined ? {} : { owner: job.owner }),
    status: job.status,
    ...(job.detail === undefined ? {} : { detail: job.detail }),
    startedAt: job.startedAt,
    ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
    output: { total: job.outputTotal, earliest: 0 },
  };
}

function registerJob(session, options) {
  jobCounter += 1;
  const job = {
    id: `pty-send-${String(jobCounter).padStart(2, "0")}fake0000`,
    kind: "pty-send",
    label: options.label,
    owner: session.id ?? "session-fake-1",
    status: "running",
    startedAt: Date.now(),
    finishedAt: undefined,
    detail: undefined,
    outputTotal: 0,
    follows: new Set(),
    refuseKill: options.refuseKill === true,
    // A job that settles only through its follow stream's status frame (the
    // provider's terminal backstop) — no `job/settled` event is broadcast.
    statusOnlyRow: options.statusOnlyRow === true,
  };
  jobs.set(job.id, job);
  broadcast(session, {
    type: "job/registered",
    data: {
      jobId: job.id,
      owner: job.owner,
      kind: job.kind,
      label: job.label,
      startedAt: job.startedAt,
    },
  });
  if (options.autoSettleMs !== undefined) {
    setTimeout(() => {
      pushJobOutput(job, options.outputText ?? "");
      settleJob(session, job, options.settleStatus ?? "completed", options.settleDetail ?? "exit code: 0");
    }, options.autoSettleMs);
  }
  return job;
}

function pushJobOutput(job, text) {
  if (text === "") return;
  const chunks = [{ at: job.outputTotal, text }];
  job.outputTotal += text.length;
  for (const stream of job.follows)
    send(stream, { type: "output", chunks, next: job.outputTotal });
}

function settleJob(session, job, status, detail) {
  if (job.status !== "running" && job.status !== "stopping") return;
  job.status = status;
  job.detail = detail;
  job.finishedAt = Date.now();
  broadcast(session, {
    type: "job/settled",
    data: {
      jobId: job.id,
      owner: job.owner,
      kind: job.kind,
      label: job.label,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      status,
      cause: "producer",
      producerReported: true,
      ...(detail === undefined ? {} : { detail }),
    },
  });
  const row = jobRowOf(job);
  for (const stream of job.follows) send(stream, { type: "status", job: row });
}

/**
 * Persisted-session fixture for the picker surface (PC-01/D-06): the rows
 * session/list returns verbatim — the real host does NOT filter archived rows
 * (live probe 2026-11-17) and carries the title in projections.values.title.
 * `session-active` refuses workspace/archiveSession (live host refuses running
 * work as workspace/session-active); `session-archived` starts archived.
 */
const LIST_ROWS = [
  {
    sessionId: "session-alpha",
    updatedAt: 1_700_000_001_000,
    agentAvailable: false,
    formatStatus: "current",
    running: false,
    blank: false,
    cwd: "/tmp/alpha",
    projections: { kind: "cached", asOfSeq: 3, values: { title: "Alpha conversation" } },
  },
  {
    sessionId: "session-beta",
    updatedAt: 1_700_000_002_000,
    agentAvailable: false,
    formatStatus: "current",
    running: false,
    blank: false,
    cwd: "/tmp/beta",
    projections: { kind: "cached", asOfSeq: 5, values: { title: "Beta migration" } },
  },
  {
    // Untitled row: the provider offers it without a title.
    sessionId: "session-gamma",
    updatedAt: 1_700_000_003_000,
    agentAvailable: false,
    running: false,
    blank: true,
    cwd: "/tmp/gamma",
    projections: { kind: "cached", asOfSeq: 1, values: { title: null } },
  },
  {
    // Subagent rows are not importable conversations.
    sessionId: "session-sub",
    updatedAt: 1_700_000_004_000,
    agentAvailable: false,
    running: false,
    blank: false,
    origin: "subagent",
    cwd: "/tmp/alpha",
    projections: { kind: "cached", asOfSeq: 2, values: { title: "Subagent of Alpha" } },
  },
  {
    // cwd-less rows cannot be imported into a workspace.
    sessionId: "session-nocwd",
    updatedAt: 1_700_000_005_000,
    agentAvailable: false,
    running: false,
    blank: false,
    projections: { kind: "cached", asOfSeq: 2, values: { title: "No cwd" } },
  },
  {
    sessionId: "session-archived",
    updatedAt: 1_700_000_006_000,
    agentAvailable: false,
    running: false,
    blank: false,
    cwd: "/tmp/archived",
    projections: { kind: "cached", asOfSeq: 4, values: { title: "Archived one" } },
  },
  {
    sessionId: "session-active",
    updatedAt: 1_700_000_007_000,
    agentAvailable: true,
    running: true,
    blank: false,
    cwd: "/tmp/active",
    projections: { kind: "cached", asOfSeq: 9, values: { title: "Active one" } },
  },
];
const archivedIds = new Set(["session-archived"]);
/** session/search content index: sessionId → matching snippet. */
const SEARCH_INDEX = new Map([
  ["session-alpha", "the deploy pipeline ships nightly"],
  ["session-beta", "migrate the registry before Friday"],
  // Archived content matches search too — the provider must filter it after
  // the host answers (audit finding 9).
  ["session-archived", "archived deploy notes that must stay hidden"],
]);

function sessionOf(id) {
  let session = sessions.get(id);
  if (session === undefined) {
    session = {
      follows: new Set(),
      planActive: false,
      turn: 0,
      preset: "standard",
      permission: "workspace-write",
      title: null,
      // D-14: the host's own token accounting — what the tokenUsage projection
      // folds (dsh-token-meter) and what sessionStats folds (dsh-session-stats).
      // Each turn settles one usage sample; totals accumulate whole-log.
      usageTotals: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      sessionStats: { turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 },
      // PC-02: the durable event log a fork cuts from — one entry per
      // broadcast event, with the per-session seq the wire carries.
      events: [],
      seeded: false,
      // Phase 2 (PC-05/D-05/D-23a): subagent catalog + Team mode state.
      catalog: [],
      teamEnabled: false,
      // D-21: persisted message feedback, one item per messageId with the
      // equality-only version token every material change replaces.
      feedback: new Map(),
      // Phase 3 (PC-10/D-16/C-03): the actionCards projection — proposals and
      // decisions keyed by the `propose_action` call id, whole-value like the
      // real host's actionCards projection (dsh-action-cards).
      cards: { proposals: {}, decisions: {} },
      // D-08/C-01: the session's durable goal (null = none, or the clear
      // tombstone — the projection carries null for both) and its counters.
      goal: null,
      // D-23d fallback (PR #39 follow-up): the forgeChangeRequests binding
      // rows the real host folds from shell results and binding records
      // (dsh-experimental-forge-session projection.ts, 0.2.2-rc.3).
      forgeBindings: [],
      goalCreatedAt: undefined,
      goalUpdatedAt: undefined,
      goalActivation: undefined,
      roundsStarted: 0,
      // Issue #64: the durable header fields the follow-address validation
      // reads; plain sessions are never origin:"subagent".
      id,
      origin: undefined,
      parentSession: undefined,
      // Real DSH wire views: child descriptor identity, turn timing and turn
      // boundary. Ordinary sessions leave these absent.
      subagentIdentity: undefined,
      subagentTiming: undefined,
      turnBoundary: undefined,
    };
    sessions.set(id, session);
  }
  return session;
}

function reply(res, rpcId, result) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "server-response", rpcId, result }));
}

function ok(res, rpcId, value) {
  reply(res, rpcId, value === undefined ? { ok: true } : { ok: true, value });
}

function fail(res, rpcId, code, message) {
  reply(res, rpcId, { ok: false, error: { code, message, details: {} } });
}

function send(stream, value) {
  if (stream.closed) return;
  stream.write({ type: "item", streamId: stream.id, value });
}

function broadcastWaterfall(session, eventId, request) {
  for (const stream of eventStreams) {
    send(stream, {
      type: "waterfall",
      event: "user-questions/request",
      eventId,
      agentId: session.id ?? "session-fake-1",
      request,
    });
  }
}

function broadcastApproval(session, eventId, request) {
  for (const stream of eventStreams) {
    send(stream, {
      type: "waterfall",
      event: "approval/request",
      eventId,
      agentId: session.id ?? "session-fake-1",
      request,
    });
  }
}

function broadcast(session, event) {
  // The per-session seq is the fork boundary space (the real host numbers the
  // durable log globally per session, not per stream).
  const seq = session.events.length;
  session.events.push({ type: event.type, data: event.data, seq });
  // An explicit event.time wins so time-derived folds (sessionStats) can be
  // deterministic in tests; real broadcasts stamp the wall clock.
  for (const stream of session.follows)
    send(stream, { type: "event", event: { ...event, seq, time: event.time ?? Date.now() } });
}

function projections(session) {
  return {
    asOfSeq: 0,
    values: {
      title: session.title,
      agentPreset: session.preset,
      sessionListMetadata: { blank: session.turn === 0 && !session.seeded, lastPromptAt: null },
      imageLimits: {
        maxImageBytes: 1024,
        maxImagesPerMessage: 2,
        maxMessageImageBytes: 1200,
        mediaTypes: ["image/png", "image/jpeg"],
      },
      plan: { active: session.planActive, pending: false },
      permissions: { currentValue: session.permission },
      // D-14: the host's own accounting rides the baseline projections too.
      tokenUsage: { ...session.usageTotals },
      sessionStats: { ...session.sessionStats },
      modelSelection: {
        lastUsed: { provider: "fake-provider", model: "fake-model" },
        next: { provider: "fake-provider", model: "fake-model" },
      },
      goal:
        session.goal === null
          ? null
          : {
              goal: session.goal,
              roundsStarted: session.roundsStarted,
              createdAt: session.goalCreatedAt,
              updatedAt: session.goalUpdatedAt,
            },
      // D-23a: the Team projection the host publishes for every session it
      // composes the agentTeams service into (enabled flag + task board).
      agentTeam: { enabled: session.teamEnabled === true, tasks: [] },
      // PC-05/D-05: direct children in catalog event order; absent when none.
      ...(session.catalog.length === 0 ? {} : { subagentCatalog: session.catalog }),
      ...(session.subagentIdentity === undefined
        ? {}
        : { subagent: session.subagentIdentity }),
      ...(session.subagentTiming === undefined
        ? {}
        : { subagentTiming: session.subagentTiming }),
      ...(session.turnBoundary === undefined ? {} : { turnBoundary: session.turnBoundary }),
      // PC-10/D-16/C-03: open cards ride the baseline (absent when none).
      ...(Object.keys(session.cards.proposals).length === 0
        ? {}
        : { actionCards: session.cards }),
      // D-23d fallback: the snapshot carries the host state ({bindings: [...]}),
      // like the real host's projections.values.forgeChangeRequests.
      ...(session.forgeBindings.length === 0
        ? {}
        : { forgeChangeRequests: { bindings: session.forgeBindings } }),
    },
  };
}

const COMMANDS = [
  {
    definitionId: "dsh-command-goal",
    name: "goal",
    description: "Set or view the goal",
    input: { hint: "[<objective>|clear|edit <objective>|pause|resume]", attachments: true },
  },
  {
    definitionId: "dsh-plan-mode",
    name: "plan",
    description: "Enter or leave plan mode",
    input: { hint: "[off|message]", attachments: true },
  },
  {
    definitionId: "dsh-command-compact",
    name: "compact",
    description: "Compact older conversation history",
  },
  {
    definitionId: "dsh-command-feedback",
    name: "feedback",
    description: "Record feedback about this session",
    input: { hint: "<text>" },
  },
  {
    definitionId: "dsh-session-log-export",
    name: "export",
    description: "Download this Session log as a ZIP archive",
  },
];

const PRESETS = [
  { id: "standard", isDefault: true },
  { id: "ptc" },
  { id: "cordis" },
  { id: "minimal" },
  { id: "dsh-ops", name: "Ops", description: "Custom ops preset" },
];

const MODEL_CATALOG = {
  default: { provider: "fake-provider", model: "fake-model", reasoningEffort: "high" },
  routableProviders: ["fake-provider"],
  groups: [
    {
      id: "fake-provider",
      name: "Fake Provider",
      models: [
        {
          id: "fake-model",
          name: "Fake Model",
          description: "The model this fake host serves",
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "high", name: "High" },
            ],
            defaultEffort: "high",
          },
        },
        { id: "fake-model-fast", name: "Fake Model Fast" },
      ],
    },
  ],
  failures: [],
};

let uploadCounter = 0;
const uploads = [];
let forkCounter = 1;
let goalCounter = 0;

// D-07: the schedule surface, seeded the way a host that has run for a while
// is — one active cron task, one paused one-shot, one ended row. Shapes follow
// the asar's ScheduleCatalogEntry union (dsh-schedule lib/typert.host.js
// L1893-L2117); only the fields the provider reads are exact.
let scheduleCounter = 1;
const scheduleTasks = [
  {
    id: "sched-fake-1",
    kind: "cron",
    title: "Nightly digest",
    prompt: "Summarize today's work",
    expression: "0 8 * * *",
    timeZone: "UTC",
    scheduledAt: "2026-11-19T08:00:00.000Z",
    target: { kind: "session", sessionId: "session-fake-1" },
    involvedSessionIds: ["session-fake-1"],
    status: "active",
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  },
  {
    id: "sched-fake-2",
    kind: "after",
    title: "Paused reminder",
    prompt: "Check the build",
    afterSeconds: 600,
    scheduledAt: "2026-11-18T01:00:00.000Z",
    target: { kind: "new_once", create: {} },
    involvedSessionIds: [],
    status: "paused",
    createdAt: "2026-11-17T00:00:00.000Z",
    updatedAt: "2026-11-17T00:00:00.000Z",
  },
  {
    id: "sched-fake-3",
    kind: "after",
    title: "Ended reminder",
    prompt: "Long gone",
    afterSeconds: 60,
    scheduledAt: "2026-11-16T00:00:00.000Z",
    target: { kind: "new_once", create: {} },
    involvedSessionIds: [],
    status: "ended",
    createdAt: "2026-11-16T00:00:00.000Z",
    updatedAt: "2026-11-16T00:00:00.000Z",
  },
  {
    id: "sched-fake-4",
    kind: "after",
    title: "Archived target",
    prompt: "Deliver to an archived session",
    // The run refusal knob: a task whose title names an archived target.
    afterSeconds: 60,
    scheduledAt: "2026-11-18T02:00:00.000Z",
    target: { kind: "session", sessionId: "session-archived" },
    involvedSessionIds: ["session-archived"],
    status: "paused",
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  },
];

/** D-07: the durable task set changed — the wire's payload-less emit event. */
function scheduleChanged() {
  for (const stream of eventStreams)
    send(stream, { type: "emit", event: "schedule/changed", args: {} });
}

function scheduleNow() {
  return new Date().toISOString();
}

// D-04: the terminal surface. One set of WebTerminalInfo rows per DSH session
// (dsh-api-terminal-controller lib/typert.host.js: the nine $remote.methods —
// attach, close, create, environment, list, rename, retain, shells, watch —
// with the WebTerminalInfo shape of terminal/create's result schema L401).
// attach is served as the duplex frame stream (below, on the remote.mux
// socket); retain stays unserved — the provider refuses it before opening.
const terminals = new Map();
let fakeTerminalCounter = 0;
/** Accumulated attach screen per `agentId/id`, replayed in each snapshot. */
const attachScreens = new Map();

function terminalSet(sessionId) {
  let rows = terminals.get(sessionId);
  if (rows === undefined) {
    rows = [];
    terminals.set(sessionId, rows);
  }
  return rows;
}

function terminalInfo(id, overrides = {}) {
  return {
    id,
    title: overrides.title ?? `Terminal ${id}`,
    shell: { path: "/bin/zsh", args: ["-l"], name: "zsh" },
    cwd: "/tmp",
    cols: overrides.cols ?? 80,
    rows: overrides.rows ?? 24,
    state: overrides.state ?? "running",
    exitCode: overrides.exitCode ?? null,
    origin: "user",
    control: "user",
  };
}

function dispatchTerminal(method, args, res, rpcId) {
  // The terminal payloads are flat named fields (agentId/sessionId + verb
  // fields; create nests its TerminalCreateRequest under `request`), so no
  // `{request}` unwrapping here — that normalization would drop agentId.
  const request = args ?? {};
  void record(method, { request });
  const agentId = typeof request.agentId === "string" ? request.agentId : undefined;
  switch (method) {
    case "terminal/create": {
      // The real host resolves the agent (typert scope.wire 'agentId'); an
      // unknown one is refused, not silently allocated.
      if (agentId === undefined || !sessions.has(agentId)) {
        fail(res, rpcId, "session/not-found", `no such session ${String(agentId)}`);
        return;
      }
      // terminal/create nests its TerminalCreateRequest under `request`.
      const createRequest = request.request ?? {};
      // Refusal affordance: the host's own limit error (index.js L1222).
      if (createRequest.id === "reject-me") {
        fail(res, rpcId, "terminal/limit-reached", "Session terminal limit reached");
        return;
      }
      // The host requires id, cols and rows in TerminalCreateRequest: a bare {}
      // fails boundary validation, measured live against 0.3.0-rc.2
      // (gateway/input-invalid). Mirror it, or the fake lets a broken open pass.
      const id = createRequest.id;
      if (
        typeof id !== "string" ||
        id === "" ||
        typeof createRequest.cols !== "number" ||
        typeof createRequest.rows !== "number"
      ) {
        fail(res, rpcId, "gateway/input-invalid", "terminal/create: request failed boundary validation");
        return;
      }
      const rows = terminalSet(agentId);
      // Idempotency: "the existing or newly committed terminal" (typert L400).
      const existing = rows.find((row) => row.id === id);
      if (existing !== undefined) {
        ok(res, rpcId, existing);
        return;
      }
      const info = terminalInfo(id, {
        cols: createRequest.cols,
        rows: createRequest.rows,
      });
      rows.push(info);
      ok(res, rpcId, info);
      return;
    }
    case "terminal/list": {
      const sessionId =
        typeof request.sessionId === "string" ? request.sessionId : undefined;
      if (sessionId === undefined) {
        fail(res, rpcId, "gateway/invalid-input", "terminal/list requires a sessionId");
        return;
      }
      ok(res, rpcId, terminals.get(sessionId) ?? []);
      return;
    }
    case "terminal/handBack": {
      // The host names the lookup field `agentId` on the wire and refuses an
      // unexpected `agent` key — measured live against 0.3.0-rc.2.
      if (request.agent !== undefined) {
        fail(res, rpcId, "gateway/arguments-invalid", 'missing "agentId"; unexpected "agent"');
        return;
      }
      if (agentId === undefined) {
        fail(res, rpcId, "gateway/arguments-invalid", 'missing "agentId"');
        return;
      }
      const confirmed = request.confirmed === true;
      ok(res, rpcId, confirmed ? "returned" : "needs-confirmation");
      return;
    }
    case "terminal/close": {
      const rows = agentId === undefined ? undefined : terminals.get(agentId);
      const index = rows?.findIndex((row) => row.id === request.id) ?? -1;
      if (rows === undefined || index === undefined || index < 0) {
        // The host's own missing/closed-terminal error (index.js L1533).
        fail(res, rpcId, "terminal/unavailable", "Terminal no longer exists in this Session");
        return;
      }
      rows.splice(index, 1);
      ok(res, rpcId, null);
      return;
    }
    case "terminal/rename": {
      const rows = agentId === undefined ? undefined : terminals.get(agentId);
      const row = rows?.find((entry) => entry.id === request.id);
      if (row === undefined) {
        fail(res, rpcId, "terminal/unavailable", "Terminal no longer exists in this Session");
        return;
      }
      // The real host throws when the title is blank or over 120 characters
      // (typert jsDoc L723); a blank one is the cheap refusal case.
      if (typeof request.title !== "string" || request.title.trim() === "") {
        fail(res, rpcId, "gateway/invalid-input", "terminal/rename requires a title");
        return;
      }
      row.title = request.title;
      ok(res, rpcId, null);
      return;
    }
    case "terminal/environment":
      // The TerminalEnvironment shape (typert L440); cwd is the session's.
      ok(res, rpcId, {
        cwd: "/tmp",
        maxInputBytes: 4096,
        maxBufferedBytes: 262144,
        maxCols: 500,
        maxRows: 200,
        scrollback: 1000,
      });
      return;
    case "terminal/shells":
      // Verified profiles, default first (typert L632).
      ok(res, rpcId, [
        { path: "/bin/zsh", args: ["-l"], name: "zsh" },
        { path: "/bin/bash", args: [], name: "bash" },
      ]);
      return;
    default:
      fail(res, rpcId, "gateway/method-unavailable", `${method} is not served by the fake host`);
  }
}

// S-04 knob: fail the named endpoints the way an updated host that dropped
// them does, so the provider's capability inventory is exercised.
const FAIL_ENDPOINTS = (process.env.DSH_FAKE_FAIL_ENDPOINTS ?? "")
  .split(",")
  .filter((entry) => entry !== "");

// Audit test knob (finding 8): hold named endpoints for the given milliseconds
// so a test can prove interrupts, permission answers and shutdown are not
// queued behind a slow host call. Format: "session/list:1500,session/search:800".
const DELAY_ENDPOINTS = new Map(
  (process.env.DSH_FAKE_DELAY_ENDPOINTS ?? "")
    .split(",")
    .map((entry) => entry.split(":"))
    .filter(([name, ms]) => name !== undefined && name !== "" && Number(ms) > 0)
    .map(([name, ms]) => [name, Number(ms)]),
);

// Rollback knob: a pre-0.3.0 host serves the catalog under the old
// `session/modelCatalog` name only. Default is the installed 0.3.0-rc.1.
const LEGACY_CATALOG = process.env.DSH_FAKE_LEGACY_CATALOG === "1";

// The live projection channel (issue-class fix 2026-11-25): whole-value
// projection updates ride the dedicated session/observeProjections stream,
// NOT the follow stream — the real host's follow frame union has no
// projection member. One fake host per harness connection, so a module-level
// registry shared by the connection handler and dispatchSession is enough.
const moduleProjectionStreams = new Set();

function broadcastProjection(session, key, val) {
  for (const stream of moduleProjectionStreams) {
    if (stream.closed || stream.sessionId !== session.id) continue;
    send(stream, {
      type: "projection",
      seq: session.events.length,
      changes: [{ key, val }],
    });
  }
}

// The former DSH_FAKE_NO_PROJECTION_FRAMES negative-control knob is retired:
// the fake host no longer emits projection frames on the follow stream at all
// (the real host never did), so "usage from settlement events alone" is now
// the only path and the negative-control test asserts exactly that.

async function dispatch(method, args, res, rpcId) {
  const delayMs = DELAY_ENDPOINTS.get(method);
  if (delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (FAIL_ENDPOINTS.includes(method)) {
    fail(res, rpcId, "gateway/method-unavailable", `${method} is unavailable on this host`);
    return;
  }
  if (method === "fileUploads/upload") {
    // agentId rides the top-level args, the payload under request — the
    // shape the real host's descriptor enforces (live probe 2026-11-14).
    const { agentId, request } = args ?? {};
    const upload = request ?? {};
    if (typeof agentId !== "string" || typeof upload.name !== "string" || typeof upload.data !== "string") {
      fail(res, rpcId, "gateway/arguments-invalid", "fileUploads/upload: missing agentId/request fields");
      return;
    }
    const receiptId = `receipt-${String(uploadCounter)}`;
    uploadCounter += 1;
    uploads.push({ agentId, name: upload.name, mediaType: upload.mediaType, data: upload.data, receiptId });
    void record("fileUploads/upload", { agentId, name: upload.name, receiptId });
    ok(res, rpcId, {
      receiptId,
      file: { attachmentId: `sha256:fake-${String(uploadCounter)}`, name: upload.name, bytes: upload.data.length },
    });
    return;
  }
  // D-08/C-01: the goals/* methods take flat named fields (agentId + ref/request);
  // route them before the `{request: ...}` normalization, which would unwrap the
  // goal's own request envelope. D-04: terminal/create carries its own
  // `request` envelope the same way.
  if (method.startsWith("goals/")) {
    dispatchGoals(method, args ?? {}, res, rpcId);
    return;
  }
  if (method.startsWith("terminal/")) {
    dispatchTerminal(method, args ?? {}, res, rpcId);
    return;
  }
  // Session endpoints take `{request: {...}}` (or `{_request: {...}}`); the
  // command endpoints take flat named fields.
  const request = args?.request ?? args?._request ?? args ?? {};
  if (method === "commands/list" || method === "commands/execute") {
    dispatchCommand(method, request, res, rpcId);
    return;
  }
  if (method === "actionCards/act") {
    // PC-10/D-16/C-03: the real method is agent-scoped (wire agentId, json
    // cardId/verb/payload) — dsh-action-cards lib/typert.host.js:44 in DSH
    // 0.3.0-rc.1, where the parameter is cardId: ActionCardId. 0.2.2 called the
    // same parameter callId (a ToolCallId); this fake follows the current host
    // and refuses the old name, which is how the rename shows up in tests.
    // Shared checks run first; the verb is reconciled by the kind. `dismiss` is
    // recorded here; unknown verbs are refused with the host's own verdict.
    const session = sessions.get(request.agentId);
    if (session === undefined) {
      fail(res, rpcId, "session/not-found", `no such session ${request.agentId}`);
      return;
    }
    const cardId = request.cardId;
    if (typeof cardId !== "string" || !(cardId in session.cards.proposals)) {
      fail(res, rpcId, "action-cards/unknown-card", `no card ${String(cardId)}`);
      return;
    }
    const proposal = session.cards.proposals[cardId];
    void record("actionCards/act", {
      agentId: request.agentId,
      cardId,
      verb: request.verb,
      payload: request.payload,
    });
    if (request.verb === "dismiss") {
      session.cards.decisions[cardId] = {
        cardId,
        action: proposal.action,
        phase: "dismissed",
      };
    } else if (request.verb === proposal.action) {
      session.cards.decisions[cardId] = {
        cardId,
        action: proposal.action,
        phase: "done",
        data: request.payload ?? {},
      };
    } else {
      ok(res, rpcId, { status: "refused", reason: `unknown verb ${String(request.verb)}` });
      return;
    }
    const decision = session.cards.decisions[cardId];
    broadcastProjection(session, "actionCards", session.cards);
    ok(res, rpcId, { status: "settled", decision });
    return;
  }
  dispatchSession(method, request, res, rpcId);
}

function dispatchCommand(method, request, res, rpcId) {
  if (method === "commands/list") {
    ok(res, rpcId, COMMANDS);
    return;
  }
  const session = sessionOf(request.agentId);
  const line = String(request.line ?? "");
  void record("commands/execute", { agentId: request.agentId, line });
  const name = line.slice(1).split(" ")[0] ?? "";
  const rest = line.slice(1 + name.length).trim();
  if (name === "plan") {
    runPlan(session, rest, res, rpcId);
    return;
  }
  if (name === "permission") {
    session.permission = rest === "" ? session.permission : rest;
    broadcastProjection(session, "permissions", { currentValue: session.permission });
    ok(res, rpcId, { commandId: "permission", result: undefined });
    return;
  }
  if (name === "goal") {
    runGoal(request.agentId, rest, res, rpcId);
    return;
  }
  fail(res, rpcId, "UNKNOWN_COMMAND", `no command ${name}`);
  ok(res, rpcId, undefined);
}

/**
 * D-08/C-01: the goals/* service, shaped on the real host's contract
 * (dsh-goal/lib/typert.host.js L200-L596): flat args {agentId, ref?, request?},
 * compare-and-set on {id, revision}, GoalError-classified refusals, and one
 * durable `goal/change` event per committed mutation. DSH_FAKE_GOAL_CAS_CONFLICT
 * makes the first edit commit silently — state advances without its event, so a
 * later mutation's ref is stale — the refusal path the provider must surface,
 * never swallow.
 */
function dispatchGoals(method, args, res, rpcId) {
  void record(method, { agentId: args.agentId, ref: args.ref, request: args.request });
  const session = sessionOf(typeof args.agentId === "string" ? args.agentId : "session-fake-1");
  const verb = method.slice("goals/".length);
  const view = () =>
    session.goal === null
      ? undefined
      : {
          roundsStarted: session.roundsStarted,
          createdAt: session.goalCreatedAt,
          updatedAt: session.goalUpdatedAt,
          activation: session.goalActivation ?? "armed",
          objective: session.goal.objective,
          phase: session.goal.phase,
          ...(session.goal.blockedReason === undefined ? {} : { blockedReason: session.goal.blockedReason }),
          maxGoalRounds: session.goal.maxGoalRounds,
          id: session.goal.id,
          revision: session.goal.revision,
        };
  const requireRef = () => {
    if (session.goal === null) {
      fail(res, rpcId, "goal/goal-not-found", "no current goal");
      return undefined;
    }
    if (
      typeof args.ref?.id !== "string" ||
      args.ref.id !== session.goal.id ||
      args.ref.revision !== session.goal.revision
    ) {
      fail(
        res,
        rpcId,
        "goal/goal-revision-conflict",
        `goal "${String(args.ref?.id ?? "?")}" is not at revision ${JSON.stringify(args.ref?.revision ?? null)}`,
      );
      return undefined;
    }
    return args.ref;
  };
  const commit = (operation, goal, activation, silent = false) => {
    session.goal = goal;
    session.goalActivation = activation;
    session.goalUpdatedAt = Date.now();
    if (operation === "create") session.goalCreatedAt = session.goalUpdatedAt;
    const meta =
      goal === null
        ? { operation: "clear", cleared: args.ref, clearedAt: session.goalUpdatedAt }
        : {
            operation,
            goal,
            roundsStarted: session.roundsStarted,
            createdAt: session.goalCreatedAt,
            updatedAt: session.goalUpdatedAt,
          };
    if (!silent) broadcast(session, { type: "goal/change", data: meta });
    ok(res, rpcId, goal === null ? undefined : view());
  };
  switch (verb) {
    case "get":
      ok(res, rpcId, view());
      return;
    case "create": {
      const objective = args.request?.objective;
      if (typeof objective !== "string" || objective.trim() === "") {
        fail(res, rpcId, "goal/goal-invalid-objective", "goal objective must be a non-empty string");
        return;
      }
      if (session.goal !== null && session.goal.phase !== "complete") {
        fail(
          res,
          rpcId,
          "goal/goal-already-exists",
          `goal "${session.goal.id}" already exists with phase "${session.goal.phase}"`,
        );
        return;
      }
      const maxGoalRounds = typeof args.request?.maxGoalRounds === "number" ? args.request.maxGoalRounds : 256;
      goalCounter += 1;
      commit(
        "create",
        { objective, phase: "active", maxGoalRounds, id: `goal-fake-${String(goalCounter)}`, revision: 1 },
        "armed",
      );
      return;
    }
    case "edit": {
      if (requireRef() === undefined) return;
      const objective = typeof args.request?.objective === "string" ? args.request.objective : session.goal.objective;
      const maxGoalRounds =
        typeof args.request?.maxGoalRounds === "number" ? args.request.maxGoalRounds : session.goal.maxGoalRounds;
      const conflict = process.env.DSH_FAKE_GOAL_CAS_CONFLICT === "1";
      const revision = session.goal.revision + (conflict ? 2 : 1);
      // With the knob set the first edit advances state WITHOUT its event —
      // the provider's adopted ref goes stale, and the next edit must be
      // refused, surfacing the compare-and-set conflict it can never swallow.
      commit("edit", { ...session.goal, objective, maxGoalRounds, revision }, undefined, conflict);
      return;
    }
    case "pause": {
      if (requireRef() === undefined) return;
      if (session.goal.phase !== "active") {
        fail(
          res,
          rpcId,
          "goal/goal-invalid-transition",
          `cannot pause goal "${session.goal.id}" from phase "${session.goal.phase}"; expected active`,
        );
        return;
      }
      commit("pause", { ...session.goal, phase: "paused", revision: session.goal.revision + 1 }, "disarmed");
      return;
    }
    case "resume": {
      if (requireRef() === undefined) return;
      if (session.goal.phase !== "paused" && session.goal.phase !== "blocked") {
        fail(
          res,
          rpcId,
          "goal/goal-invalid-transition",
          `cannot resume goal "${session.goal.id}" from phase "${session.goal.phase}"; expected paused or blocked`,
        );
        return;
      }
      commit("resume", { ...session.goal, phase: "active", revision: session.goal.revision + 1 }, "armed");
      return;
    }
    case "complete": {
      if (requireRef() === undefined) return;
      if (session.goal.phase === "complete") {
        fail(
          res,
          rpcId,
          "goal/goal-invalid-transition",
          `cannot complete goal "${session.goal.id}" from phase "complete"; expected active, paused or blocked`,
        );
        return;
      }
      commit("complete", { ...session.goal, phase: "complete", revision: session.goal.revision + 1 }, "disarmed");
      return;
    }
    case "clear": {
      if (requireRef() === undefined) return;
      commit("clear", null, "disarmed");
      return;
    }
    default:
      fail(res, rpcId, "gateway/method-unavailable", `${method} is unavailable on this host`);
  }
}

function runPlan(session, rest, res, rpcId) {
  const off = rest === "off";
  session.planActive = !off;
  const text = off ? "Plan mode off." : "Plan mode on. Use /plan off to leave.";
  const commandId = `cmd-${String(session.turn + 1)}`;
  ok(res, rpcId, { commandId, result: { kind: "success", text } });
  broadcast(session, {
    type: "command/run",
    data: { commandId, name: "plan", source: { kind: "user" } },
  });
  broadcast(session, { type: "plan/mode", data: { active: !off } });
  broadcast(session, { type: "command/done", data: { commandId, kind: "success", text } });
}

/**
 * PC-05/D-05: a representative subagent lifecycle. The `subagent/catalog`
 * event lands on the parent log; the child session then runs one turn and
 * settles its `subagentTiming` projection once its own follower (the provider's
 * mirror subsession) is attached — the same order the real host produces.
 */
function spawnSubagent(session, variant = "default") {
  const specs = {
    default: {
      childId: "session-fake-child-1",
      label: "Researcher",
      name: "researcher",
      descriptorLabel: "Researcher",
    },
    titled: {
      childId: "session-fake-child-titled",
      label: "Researcher",
      name: "researcher",
      descriptorLabel: "Researcher",
      title: "You are a sub thread",
    },
    "missing-label": {
      childId: "session-fake-child-missing-label",
      name: "researcher",
      descriptorLabel: "Fieldwork",
    },
    "name-only": {
      childId: "session-fake-child-name-only",
      name: "solo",
    },
    unlabeled: {
      childId: "11111111-1111-4111-8111-111111111111",
      mode: "one-shot",
    },
    active: {
      childId: "session-fake-child-active",
      label: "Still running",
      name: "worker",
      descriptorLabel: "Still running",
      active: true,
    },
    failed: {
      childId: "session-fake-child-failed",
      label: "Broken task",
      name: "worker",
      descriptorLabel: "Broken task",
      failed: true,
    },
    aborted: {
      childId: "session-fake-child-aborted",
      label: "Stopped task",
      name: "worker",
      descriptorLabel: "Stopped task",
      aborted: true,
    },
    nested: {
      childId: "session-fake-child-1",
      label: "Researcher",
      name: "researcher",
      descriptorLabel: "Researcher",
      nested: true,
    },
  };
  const spec = specs[variant] ?? specs.default;
  const childId = spec.childId;
  const mode = spec.mode ?? "continuable";
  const entry = {
    childId,
    childCreatedAt: Date.now(),
    version: 3,
    mode,
    ...(spec.label === undefined ? {} : { label: spec.label }),
    ...(spec.name === undefined ? {} : { name: spec.name }),
  };
  session.catalog = [
    // Projection shape (subagentCatalog carries `id`), not the event shape.
    {
      id: childId,
      createdAt: entry.childCreatedAt,
      mode,
      ...(spec.label === undefined ? {} : { label: spec.label }),
      ...(spec.name === undefined ? {} : { name: spec.name }),
    },
  ];
  broadcast(session, { type: "subagent/catalog", data: entry });
  const child = sessionOf(childId);
  // The host validates follow addresses against the child's durable header:
  // origin:"subagent" plus the parent linkage the subagent address must match.
  child.origin = "subagent";
  child.parentSession = session.id;
  if (spec.title !== undefined) child.title = spec.title;
  if (spec.descriptorLabel !== undefined) {
    child.subagentIdentity = { mode, label: spec.descriptorLabel, seq: 1 };
  }
  if (spec.active) {
    activeSubagents.set(childId, child);
    child.subagentTiming = {
      settledMs: 100,
      active: { since: Date.now() - 1000, through: Date.now() },
    };
    child.turnBoundary = { openTurnStartSeq: 1, lastTurn: 2 };
  }
  let nestedDone = false;
  const waitChild = setInterval(() => {
    if (child.follows.size === 0) return;
    clearInterval(waitChild);
    if (spec.active) return;
    setTimeout(() => {
      if (spec.nested && !nestedDone) {
        nestedDone = true;
        const grandchildId = "session-fake-grandchild-1";
        const grandchildEntry = {
          childId: grandchildId,
          childCreatedAt: Date.now(),
          version: 3,
          mode: "continuable",
          label: "Grandchild field task",
          name: "grandchild-role",
        };
        child.catalog = [
          {
            id: grandchildId,
            createdAt: grandchildEntry.childCreatedAt,
            mode: "continuable",
            label: "Grandchild field task",
            name: "grandchild-role",
          },
        ];
        const grandchild = sessionOf(grandchildId);
        grandchild.origin = "subagent";
        grandchild.parentSession = child.id;
        grandchild.subagentIdentity = {
          mode: "continuable",
          label: "Grandchild field task",
          seq: 1,
        };
        broadcast(child, { type: "subagent/catalog", data: grandchildEntry });
        const waitGrandchild = setInterval(() => {
          if (grandchild.follows.size === 0) return;
          clearInterval(waitGrandchild);
          setTimeout(() => {
            grandchild.subagentTiming = {
              settledMs: 321,
              lastTurnCompleted: true,
              lastTurnEndedAt: Date.now(),
            };
            grandchild.turnBoundary = { openTurnStartSeq: null, lastTurn: 1 };
            broadcastProjection(grandchild, "subagentTiming", grandchild.subagentTiming);
          }, 20);
        }, 20);
        setTimeout(() => clearInterval(waitGrandchild), 5_000);
      }
      if (spec.failed) {
        broadcast(child, {
          type: "turn/end",
          data: { turn: 1, reason: { kind: "error", error: { message: "boom" } } },
        });
        child.subagentTiming = {
          settledMs: 50,
          lastTurnCompleted: false,
          lastTurnEndedAt: Date.now(),
        };
        child.turnBoundary = { openTurnStartSeq: null, lastTurn: 1 };
        broadcastProjection(child, "subagentTiming", child.subagentTiming);
        return;
      }
      if (spec.aborted) {
        broadcast(child, {
          type: "turn/end",
          data: { turn: 1, reason: { kind: "aborted", reason: { kind: "parent" } } },
        });
        child.subagentTiming = {
          settledMs: 50,
          lastTurnCompleted: false,
          lastTurnEndedAt: Date.now(),
        };
        child.turnBoundary = { openTurnStartSeq: null, lastTurn: 1 };
        broadcastProjection(child, "subagentTiming", child.subagentTiming);
        return;
      }
      broadcast(child, {
        type: "assistant/message",
        data: {
          turn: 1,
          step: 1,
          message: { role: "assistant", content: [{ type: "text", text: "child report" }] },
          usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, cacheReadTokens: 0 },
        },
      });
      broadcast(child, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
      child.subagentTiming = {
        settledMs: 1523,
        lastTurnCompleted: true,
        lastTurnEndedAt: Date.now(),
      };
      child.turnBoundary = { openTurnStartSeq: null, lastTurn: 1 };
      broadcastProjection(child, "subagentTiming", child.subagentTiming);
    }, 20);
  }, 20);
  setTimeout(() => clearInterval(waitChild), 5_000);
}

function finishActiveSubagent() {
  const child = activeSubagents.get("session-fake-child-active");
  if (child === undefined) return;
  activeSubagents.delete("session-fake-child-active");
  child.turn = 2;
  broadcast(child, {
    type: "assistant/message",
    data: {
      turn: 2,
      step: 1,
      message: { role: "assistant", content: [{ type: "text", text: "child finished" }] },
      usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, cacheReadTokens: 0 },
    },
  });
  broadcast(child, { type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } });
  child.subagentTiming = {
    settledMs: 250,
    lastTurnCompleted: true,
    lastTurnEndedAt: Date.now(),
  };
  child.turnBoundary = { openTurnStartSeq: null, lastTurn: 2 };
  broadcastProjection(child, "subagentTiming", child.subagentTiming);
}

/** The legacy commands/execute goal path now delegates to the goals/* service. */
function runGoal(agentId, objective, res, rpcId) {
  dispatchGoals("goals/create", { agentId, request: { objective } }, res, rpcId);
}

function dispatchSession(method, request, res, rpcId) {
  if (method.startsWith("schedule/")) void record(method, { request });
  switch (method) {
    case "session/create": {
      const sessionId = request.sessionId ?? "session-fake-1";
      const session = sessionOf(sessionId);
      if (typeof request.agentPreset === "string") session.preset = request.agentPreset;
      // keys recorded so the suite can assert the exact create field set the
      // provider sent (PC-11: no systemPrompt, S-01: no env).
      void record("session/create", {
        sessionId,
        env: request.env,
        keys: Object.keys(request),
      });
      // D-03: a live job the session's log never registered — the seed path
      // (job/list at attach) is what surfaces it on the timeline.
      if (process.env.FAKE_PREEXISTING_JOB === "1") {
        registerJob(session, { label: "pre-existing monitor" });
      }
      ok(res, rpcId, { sessionId, agentPreset: session.preset });
      return;
    }
    case "session/state": {
      // The host answers state for any session it knows (live or persisted on
      // disk); an unknown id fails so the provider exercises its fresh fallback.
      if (!sessions.has(request.sessionId)) {
        fail(res, rpcId, "session/unknown", `no such session ${request.sessionId}`);
        return;
      }
      const state = {
        cursor: 1,
        active: false,
        running: false,
        queue: null,
        pendingInput: [],
      };
      // Test affordance: <DSH_HOME>/fake-state.json overrides any field, so a
      // test can put the session mid-turn, queued, or awaiting input (PC-08);
      // {"error":"session/unknown"} makes the read fail so the provider's
      // fail-closed path is exercised, not just the happy one.
      const home = process.env.DSH_HOME;
      if (home !== undefined) {
        try {
          const override = JSON.parse(readFileSync(join(home, "fake-state.json"), "utf8"));
          if (typeof override.error === "string") {
            fail(res, rpcId, override.error, `forced by fake-state.json`);
            return;
          }
          Object.assign(state, override);
        } catch {
          // No override file, or bad JSON: defaults hold.
        }
      }
      void record("session/state", { sessionId: request.sessionId, running: state.running });
      ok(res, rpcId, state);
      return;
    }
    case "session/list": {
      // The real host returns every visible row, archived ones included,
      // sorted newest-first (dsh-api-session-controller/src/list.ts:183).
      const rows = [...LIST_ROWS].sort((left, right) => right.updatedAt - left.updatedAt);
      ok(res, rpcId, { items: rows });
      return;
    }
    case "session/search": {
      const query = String(request.query ?? "").toLowerCase();
      const items = LIST_ROWS.filter(
        (row) =>
          SEARCH_INDEX.has(row.sessionId) &&
          (SEARCH_INDEX.get(row.sessionId).toLowerCase().includes(query) ||
            (typeof row.projections?.values?.title === "string" &&
              row.projections.values.title.toLowerCase().includes(query))),
      ).map((row) => ({
        sessionId: row.sessionId,
        snippet: SEARCH_INDEX.get(row.sessionId) ?? row.projections.values.title,
      }));
      ok(res, rpcId, { items, hasMore: false });
      return;
    }
    case "workspace/archiveSession": {
      const id = request.sessionId;
      if (!LIST_ROWS.some((row) => row.sessionId === id)) {
        fail(res, rpcId, "session/not-found", `cannot archive session '${id}': no such session`);
        return;
      }
      if (id === "session-active") {
        fail(res, rpcId, "workspace/session-active", `session '${id}' still has running work`);
        return;
      }
      archivedIds.add(id);
      ok(res, rpcId, { archivedSessionIds: [...archivedIds] });
      return;
    }
    case "workspace/unarchiveSession": {
      const id = request.sessionId;
      if (!LIST_ROWS.some((row) => row.sessionId === id)) {
        fail(res, rpcId, "session/not-found", `cannot unarchive session '${id}': no such session`);
        return;
      }
      archivedIds.delete(id);
      ok(res, rpcId, { archivedSessionIds: [...archivedIds] });
      return;
    }
    case "session/rename": {
      // D-11: the real method is resumable-then-rename (dsh-api-session-controller
      // src/commands.ts:202); refusals are session/not-found for an unknown
      // session and session/title-invalid for a blank one.
      const session = sessions.get(request.sessionId);
      if (session === undefined) {
        fail(res, rpcId, "session/not-found", `session "${request.sessionId}" not found`);
        return;
      }
      const title = String(request.title ?? "");
      if (title.trim() === "") {
        fail(res, rpcId, "session/title-invalid", `invalid session title ${JSON.stringify(request.title)}`);
        return;
      }
      session.title = title;
      void record("session/rename", { sessionId: request.sessionId, title });
      // The durable record rides the log (session/title), and the projection
      // frame re-folds the title the way the real host publishes it.
      broadcast(session, {
        type: "session/title",
        data: { title, messageSeqs: [], source: { kind: "provider" } },
      });
      ok(res, rpcId, { title, seq: session.events.length });
      return;
    }
    case "job/kill": {
      // D-03: the registry's fenced kill. An unknown or foreign job refuses
      // with the real codes (dsh-jobs-local JobError); a locked producer
      // refuses its own kill; success settles the job as killed.
      void record("job/kill", { sessionId: request.sessionId, jobId: request.jobId });
      const session = sessionOf(request.sessionId);
      const job = jobs.get(request.jobId);
      if (job === undefined || (job.owner !== undefined && job.owner !== request.sessionId)) {
        fail(res, rpcId, "JOB_FOREIGN_SESSION", `job "${request.jobId}" belongs to another session`);
        return;
      }
      if (job.refuseKill) {
        fail(res, rpcId, "JOB_KILL_REFUSED", "the producer refused the kill request");
        return;
      }
      ok(res, rpcId, { outcome: "requested" });
      settleJob(session, job, "killed", "cancelled by the user");
      return;
    }
    case "skills/list":
      ok(res, rpcId, {
        skills: [
          {
            name: "deep-research",
            description: "Research a question thoroughly",
            modelInvocable: true,
          },
          { name: "write-tests", description: "Write focused tests", modelInvocable: true },
        ],
      });
      return;
    case "permissionPresets/set": {
      // DSH 0.3.0 serves the switch as a Remote call rather than a slash command;
      // the provider prefers it and falls back to the slash command when it is
      // absent. A session whose id carries "fallback" simulates that older host,
      // which keeps the switch per-test instead of per-process.
      const presetRequest = request.request ?? request;
      if (String(presetRequest.sessionId ?? "").includes("fallback")) {
        fail(res, rpcId, "gateway/method-unavailable", "permissionPresets/set absent on this host");
        return;
      }
      const target = sessionOf(presetRequest.sessionId ?? request.agentId);
      target.permission = presetRequest.preset;
      void record("permissionPresets/set", {
        sessionId: presetRequest.sessionId,
        preset: presetRequest.preset,
      });
      broadcastProjection(target, "permissions", { currentValue: target.permission });
      ok(res, rpcId, { currentValue: target.permission });
      return;
    }
    case "permissionPresets/catalog": {
      const defaultCatalog = {
        options: [
          { value: "read-only", name: "Read Only" },
          { value: "workspace-write", name: "Workspace Write" },
          {
            value: "auto",
            name: "Auto",
            description: "Automated review before commands run.",
            requiresConfirmation: true,
          },
          { value: "danger-full-access", name: "Full access" },
        ],
        defaultOptions: [],
        // The host's current session permission is workspace-write, so the
        // fixture's default must match it: resetting a permission preset
        // returns to workspace-write rather than silently selecting the
        // confirmation-gated Full access preset.
        defaultPreset: "workspace-write",
      };
      // Test-only catalog replacement: a test can write
      // `<DSH_HOME>/fake-permission-catalog.json` to withdraw or add a preset
      // while a permission prompt is open.
      let catalog = defaultCatalog;
      try {
        const raw = readFileSync(join(process.env.DSH_HOME ?? "", "fake-permission-catalog.json"), "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.options)) catalog = parsed;
      } catch {
        // No override file: use the standard fixture catalog.
      }
      ok(res, rpcId, catalog);
      return;
    }
    case "$events/result":
      acceptWaterfallAnswer(request, res, rpcId);
      return;
    case "agentPresets/list":
      ok(res, rpcId, { presets: PRESETS });
      return;
    case "agentPresets/select": {
      const session = sessionOf(request.agentId);
      session.preset = request.agentPreset;
      ok(res, rpcId, request.agentPreset);
      return;
    }
    case "agentPresets/composed": {
      // DSH 0.3.0: the registry reports what the live agent is composed under. By
      // default that is the preset the session selected; FAKE_COMPOSED_PRESET
      // makes it disagree, which is how the provider adopting the host's answer
      // over its own request becomes observable.
      // The real 0.3.0 host descriptor names the lookup field `agentId` and
      // refuses `agent` (measured live on 0.3.0-rc.4).
      if (request.agent !== undefined) {
        fail(res, rpcId, "gateway/arguments-invalid", 'missing "agentId"; unexpected "agent"');
        return;
      }
      if (typeof request.agentId !== "string" || request.agentId === "") {
        fail(res, rpcId, "gateway/arguments-invalid", 'missing "agentId"');
        return;
      }
      const composedSession = sessionOf(request.agentId);
      const override = process.env.FAKE_COMPOSED_PRESET;
      ok(
        res,
        rpcId,
        override !== undefined && override !== ""
          ? override
          : (composedSession.preset ?? "standard"),
      );
      return;
    }
    case "models/catalog":
      // DSH 0.3.0-rc.1's name and home: modelController, no parameters, the same
      // ModelCatalog value (dsh-api-settings-controller lib/typert.host.js).
      ok(res, rpcId, MODEL_CATALOG);
      return;
    case "session/modelCatalog":
      // Only a pre-0.3.0 host serves this name; the default fake is the installed
      // 0.3.0-rc.1, which 404s it (DSH_FAKE_LEGACY_CATALOG=1 models a rollback).
      if (!LEGACY_CATALOG) {
        fail(res, rpcId, "carrier", `dsh answered HTTP 404 for session/modelCatalog`);
        return;
      }
      ok(res, rpcId, MODEL_CATALOG);
      return;
    case "session/projections": {
      const session = sessions.get(request.sessionId);
      ok(res, rpcId, session === undefined ? null : projections(session));
      return;
    }
    case "session/attachment": {
      // D-24: the real method reads one image from the attachment store after
      // gateway authorization (typert.host.js:1928) — {sessionId, attachment}
      // in, {attachment, data: base64} out. The fake proves only the shape.
      const attachment = request.attachment;
      if (
        typeof attachment !== "object" ||
        attachment === null ||
        typeof attachment.attachmentId !== "string"
      ) {
        fail(res, rpcId, "gateway/arguments-invalid", "session/attachment: missing attachment");
        return;
      }
      void record("session/attachment", {
        sessionId: request.sessionId,
        attachmentId: attachment.attachmentId,
      });
      ok(res, rpcId, { attachment, data: "aGVsbG8=" });
      return;
    }
    case "session/prompt":
      acceptPrompt(request, res, rpcId);
      return;
    case "session/cancel": {
      const session = sessions.get(request.sessionId);
      ok(res, rpcId, { accepted: true });
      if (session !== undefined) {
        broadcast(session, {
          type: "turn/end",
          data: { turn: session.turn, reason: { kind: "aborted" } },
        });
      }
      return;
    }
    case "session/fork": {
      // PC-02/03/04: the real host's fork — dsh-api-session-controller
      // commands.ts — validates the source session and the exact inclusive
      // boundary, mints a NEW child id, and seeds it with the event prefix.
      const source = sessions.get(request.sessionId);
      if (source === undefined) {
        fail(res, rpcId, "session/not-found", `session "${request.sessionId}" not found`);
        return;
      }
      const boundary = request.atSeq;
      if (boundary !== undefined && source.events[boundary]?.seq !== boundary) {
        fail(
          res,
          rpcId,
          "session/fork-unavailable",
          `event ${String(boundary)} does not exist in session "${request.sessionId}" ` +
            `(last seq: ${String(source.events.at(-1)?.seq ?? "none")})`,
        );
        return;
      }
      const childId = `session-fake-child-${String(forkCounter)}`;
      forkCounter += 1;
      const child = sessionOf(childId);
      const cut = boundary === undefined ? source.events.length - 1 : boundary;
      child.events = source.events.slice(0, cut + 1).map((entry) => ({ ...entry }));
      child.seeded = true;
      child.preset = source.preset;
      child.permission = source.permission;
      void record("session/fork", {
        sessionId: request.sessionId,
        atSeq: boundary ?? null,
        childId,
        ...(Object.prototype.hasOwnProperty.call(request, "origin") ? { origin: request.origin } : {}),
      });
      ok(res, rpcId, { sessionId: childId });
      return;
    }
    case "subagents/selectModelByUser": {
      // DSH 0.3.0: the child-scoped model selection. A child cannot be addressed by
      // a plain session id, which the next case refuses the way the host does.
      void record("subagents/selectModelByUser", { request });
      ok(res, rpcId, {
        selected: {
          provider: request.provider,
          model: request.model,
          ...(request.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: request.reasoningEffort }),
        },
      });
      return;
    }
    case "session/selectModel": {
      void record("session/selectModel", { request });
      const target = sessions.get(request.sessionId);
      if (target !== undefined && target.parentSession !== undefined) {
        // The host guard: a plain session address cannot reach a subagent child
        // (dsh-api-session-controller validateAddress).
        fail(res, rpcId, "session/agent-busy", "subagent Sessions require their durable parent address");
        return;
      }
      ok(res, rpcId, {
        selected: {
          provider: request.provider,
          model: request.model,
          ...(request.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: request.reasoningEffort }),
        },
      });
      return;
    }
    case "schedule/catalog":
      ok(res, rpcId, scheduleTasks);
      return;
    case "schedule/list": {
      const filtered = scheduleTasks.filter(
        (task) =>
          request.active === undefined ||
          (request.active ? task.status === "active" : task.status !== "active"),
      );
      const offset = typeof request.offset === "number" ? Math.max(0, Math.trunc(request.offset)) : 0;
      const limit = typeof request.limit === "number" ? Math.max(1, Math.trunc(request.limit)) : 100;
      const items = filtered.slice(offset, offset + limit);
      ok(res, rpcId, { items, shown: items.length, total: filtered.length, limit, offset });
      return;
    }
    case "schedule/view": {
      ok(res, rpcId, scheduleTasks.find((task) => task.id === request.id) ?? null);
      return;
    }
    case "schedule/create": {
      // Refusal knob: the wire's input-invalid, so request.failed is testable.
      if (typeof request.title !== "string" || request.title.trim() === "" || request.title.includes("reject")) {
        fail(res, rpcId, "schedule/input-invalid", "the fake host refused this task");
        return;
      }
      const now = scheduleNow();
      const timing = request.timing ?? { kind: "after", after_seconds: 60 };
      const task = {
        id: `sched-fake-${String(scheduleCounter)}`,
        kind: timing.kind,
        title: request.title,
        prompt: request.prompt ?? "",
        ...(timing.kind === "cron"
          ? { expression: timing.cron.expression, timeZone: timing.cron.time_zone }
          : { afterSeconds: timing.after_seconds }),
        scheduledAt: now,
        target: request.target ?? { kind: "new_once", create: {} },
        involvedSessionIds: [],
        status: "active",
        createdAt: now,
        updatedAt: now,
      };
      scheduleCounter += 1;
      scheduleTasks.push(task);
      scheduleChanged();
      ok(res, rpcId, task);
      return;
    }
    case "schedule/edit": {
      const task = scheduleTasks.find((entry) => entry.id === request.id);
      if (task === undefined) {
        fail(res, rpcId, "schedule/not-found", `no schedule '${String(request.id)}'`);
        return;
      }
      if (
        request.expectedUpdatedAt !== undefined &&
        request.expectedUpdatedAt !== null &&
        request.expectedUpdatedAt !== task.updatedAt
      ) {
        fail(res, rpcId, "schedule_conflict", `schedule '${task.id}' changed since the read`);
        return;
      }
      if (request.action === "delete") {
        scheduleTasks.splice(scheduleTasks.indexOf(task), 1);
        scheduleChanged();
        ok(res, rpcId, task);
        return;
      }
      const patch = request.patch ?? {};
      if (typeof patch.title === "string") task.title = patch.title;
      if (typeof patch.prompt === "string") task.prompt = patch.prompt;
      if (patch.active === false) task.status = "paused";
      if (patch.active === true) task.status = "active";
      task.updatedAt = scheduleNow();
      scheduleChanged();
      ok(res, rpcId, task);
      return;
    }
    case "schedule/run": {
      const task = scheduleTasks.find((entry) => entry.id === request.id);
      if (task === undefined) {
        fail(res, rpcId, "schedule/not-found", `no schedule '${String(request.id)}'`);
        return;
      }
      if (task.title.toLowerCase().includes("archived")) {
        fail(res, rpcId, "schedule/target-archived", `task '${task.id}' targets an archived session`);
        return;
      }
      task.lastDelivery = {
        scheduledAt: task.scheduledAt,
        deliveredAt: scheduleNow(),
        messageId: `msg-${String(scheduleCounter)}`,
        targetSessionId: task.target?.sessionId ?? "session-fake-1",
      };
      scheduleCounter += 1;
      scheduleChanged();
      ok(res, rpcId, task);
      return;
    }
    case "schedule/history":
      ok(res, rpcId, { items: [], shown: 0, total: 0, limit: request.limit ?? 50, offset: 0 });
      return;
    case "schedule/deleteInactive": {
      const before = scheduleTasks.length;
      for (let i = scheduleTasks.length - 1; i >= 0; i -= 1) {
        if (scheduleTasks[i].status === "ended") scheduleTasks.splice(i, 1);
      }
      const deleted = before - scheduleTasks.length;
      // A nonempty batch announces schedule/changed; an empty one does not.
      if (deleted > 0) scheduleChanged();
      ok(res, rpcId, { deleted });
      return;
    }
    case "schedule/deliveryLimits":
      ok(res, rpcId, { newSessionIntervalSeconds: 300 });
      return;
    case "agentTeams/setEnabled": {
      // D-23a: the real method is agent-scoped (wire agentId, json `enabled`),
      // appends `team/mode` to the root log and flushes.
      const session = sessionOf(request.agentId);
      session.teamEnabled = request.enabled === true;
      void record("agentTeams/setEnabled", { agentId: request.agentId, enabled: session.teamEnabled });
      broadcast(session, { type: "team/mode", data: { enabled: session.teamEnabled } });
      ok(res, rpcId);
      return;
    }
    // D-21: the feedback remotes, with the refusal semantics the real host's
    // typert carries (session-not-found / version-conflict). A session that
    // was never created is a refusal, not an auto-created row.
    case "messageFeedback/list": {
      if (!sessions.has(request.sessionId)) {
        fail(res, rpcId, "session-not-found", `no such session ${request.sessionId}`);
        return;
      }
      void record("messageFeedback/list", { sessionId: request.sessionId });
      ok(res, rpcId, { items: [...sessionOf(request.sessionId).feedback.values()] });
      return;
    }
    case "messageFeedback/put": {
      if (!sessions.has(request.sessionId)) {
        fail(res, rpcId, "session-not-found", `no such session ${request.sessionId}`);
        return;
      }
      void record("messageFeedback/put", {
        sessionId: request.sessionId,
        messageId: request.messageId,
        rating: request.rating,
      });
      if (request.rating !== "positive" && request.rating !== "negative") {
        fail(res, rpcId, "rating-invalid", `rating must be positive or negative`);
        return;
      }
      const session = sessionOf(request.sessionId);
      const observed = session.feedback.get(request.messageId);
      const now = Date.now();
      if (observed !== undefined && observed.version !== request.ifVersion) {
        fail(res, rpcId, "version-conflict", "feedback changed elsewhere");
        void record("messageFeedback/put-conflict", { current: observed.version });
        return;
      }
      const version = `v${now}-${Math.random().toString(36).slice(2, 8)}`;
      const item = {
        messageId: request.messageId,
        rating: request.rating,
        ...(typeof request.note === "string" ? { note: request.note } : {}),
        ...(typeof request.category === "string" ? { category: request.category } : {}),
        version,
        createdAt: observed?.createdAt ?? now,
        updatedAt: now,
      };
      session.feedback.set(request.messageId, item);
      ok(res, rpcId, item);
      return;
    }
    case "messageFeedback/delete": {
      if (!sessions.has(request.sessionId)) {
        fail(res, rpcId, "session-not-found", `no such session ${request.sessionId}`);
        return;
      }
      void record("messageFeedback/delete", { sessionId: request.sessionId, messageId: request.messageId });
      const session = sessionOf(request.sessionId);
      const observed = session.feedback.get(request.messageId);
      // Absence succeeds without an event; a present item must match its version.
      if (observed !== undefined && observed.version !== request.ifVersion) {
        fail(res, rpcId, "version-conflict", "feedback changed elsewhere");
        return;
      }
      if (observed !== undefined) session.feedback.delete(request.messageId);
      ok(res, rpcId, { absent: true });
      return;
    }
    case "sessionFeedback/record": {
      if (!sessions.has(request.sessionId)) {
        fail(res, rpcId, "session-not-found", `no such session ${request.sessionId}`);
        return;
      }
      void record("sessionFeedback/record", {
        sessionId: request.sessionId,
        text: request.text,
        category: request.category,
      });
      ok(res, rpcId, { recorded: true });
      return;
    }
    default:
      fail(res, rpcId, "gateway/unknown", `no endpoint ${method}`);
  }
}

function acceptWaterfallAnswer(request, res, rpcId) {
  const outcome = request.outcome;
  const answers = outcome?.value?.answers;
  const answersValid =
    outcome?.kind === "result" &&
    Array.isArray(answers) &&
    answers.length > 0 &&
    typeof answers[0]?.id === "string" &&
    Array.isArray(answers[0]?.selected);
  const approvalValid =
    outcome?.kind === "result" &&
    ["allowed-once", "rejected", "cancelled", "unavailable"].includes(outcome.value);
  if (!answersValid && !approvalValid) {
    fail(res, rpcId, "BAD_ANSWER", "waterfall answer is malformed");
    return;
  }
  void record("$events/result", {
    clientId: request.clientId,
    eventId: request.eventId,
    outcome,
  });
  ok(res, rpcId, true);
}

function acceptPrompt(request, res, rpcId) {
  const session = sessionOf(request.sessionId);
  const text = (request.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  void record("session/prompt", {
    sessionId: request.sessionId,
    text,
    fileBlocks: (request.content ?? []).filter((block) => block.type === "file").map((block) => block.receiptId),
  });
  session.turn += 1;
  const turn = session.turn;
  // dsh may start the turn before the prompt call returns; emit the start first
  // so the suite pins the admission race.
  broadcast(session, { type: "turn/start", data: { turn } });
  // DSH 0.4.1 added the optional `admitted` receipt. Prompt-text markers let a
  // test exercise true, false and an older host's absent field without a new
  // fixture process.
  const admitted = text.includes("admitted-true")
    ? true
    : text.includes("admitted-false")
      ? false
      : undefined;
  ok(res, rpcId, {
    accepted: true,
    ...(admitted === undefined ? {} : { admitted }),
  });  // The host asks the user a question mid-turn (ask_user_question / exit_plan_mode).
  console.error("[fake] prompt text:", JSON.stringify(text));
  if (text.includes("select-preset")) {
    // The host publishes the preset selection as a whole-value projection
    // update on the observe stream (the durable `agent-preset/selected`
    // event changed the view).
    broadcastProjection(session, "agentPreset", "ptc");
  }
  if (text.startsWith("/present ")) {
    // D-12: the `present` tool's durable append (dsh-tool-present lib/index.js
    // L98) — {turn, callId, files:[{path, description?}]}, one event per call.
    const files = text
      .slice("/present ".length)
      .split(/\s+/)
      .filter(Boolean)
      .map((path) => ({ path, description: "A test deliverable" }));
    broadcast(session, {
      type: "deliverables/presented",
      data: { turn, callId: `call-present-${turn}`, files },
    });
  }
  // D-03: background-job lifecycles, keyed on prompt text.
  if (text.includes("background-job-auto")) {
    registerJob(session, {
      label: "shell: sleep 30",
      autoSettleMs: 250,
      outputText: "sleeping…\n",
    });
  }
  if (text.includes("background-job-sticky")) {
    registerJob(session, { label: "monitor: tail log" });
  }
  if (text.includes("background-job-locked")) {
    registerJob(session, { label: "locked: producer holds it", refuseKill: true });
  }
  if (text.includes("background-job-cryptic")) {
    registerJob(session, { label: "cryptic job", statusOnlyRow: true });
  }
  if (text.includes("ask-question")) {
    broadcastWaterfall(session, "evt-question", {
      questions: [
        {
          id: "q1",
          question: "Which option?",
          header: "Choice",
          options: [{ label: "A" }, { label: "B" }],
        },
      ],
      wait: { callId: "call-1" },
    });
  }
  if (text.includes("exit-plan")) {
    broadcastWaterfall(session, "evt-plan", {
      questions: [
        {
          id: "plan-review",
          question: "Approve this plan?",
          detail: "# Plan\nDo the thing.",
          options: [{ label: "Approve" }, { label: "Keep planning" }],
        },
      ],
      // `exit_plan_mode` asks without a `wait`; the waterfall eventId is the identity.
    });
  }
  if (text.includes("approve-tool-cancel")) {
    broadcastApproval(session, "evt-approval-cancel", {
      toolName: "bash",
      callId: "call-approval-cancel",
      reason: "Cancelled elsewhere",
    });
    setTimeout(() => {
      for (const stream of eventStreams) {
        send(stream, { type: "cancel", eventId: "evt-approval-cancel" });
      }
    }, 50);
  } else if (text.includes("approve-tool")) {
    broadcastApproval(session, "evt-approval", {
      toolName: "bash",
      callId: "call-approval-1",
      reason: "Run a command outside the workspace sandbox",
      displayReason: { en: "Run a command outside the workspace sandbox" },
    });
  }
  // A prompt mentioning "long" keeps its turn open so the suite can interrupt it.
  const slow = text.includes("long");
  // D-01: a prompt mentioning "stream-me" streams assistant deltas to
  // followers that asked for them, before the durable settlement.
  const streamed = text.includes("stream-me");
  const streamFollows = streamed
    ? [...session.follows].filter((s) => s.assistantStream === true)
    : [];
  const attemptId = `attempt-${turn}`;
  const streamFrame = (frame) => {
    for (const s of streamFollows) send(s, { type: "assistant-stream", frame });
  };
  const chunks = [
    { type: "reasoning-delta", index: 0, text: "thinking " },
    { type: "reasoning-delta", index: 1, text: "hard" },
    { type: "text-delta", index: 0, text: "streamed " },
    { type: "text-delta", index: 1, text: "reply" },
  ];
  setTimeout(() => {
    if (streamed) {
      streamFrame({ type: "start", attemptId, revision: 0, startedAfterSeq: 0, turn, step: 1 });
      chunks.forEach((chunk, i) =>
        setTimeout(
          () =>
            streamFrame({
              type: "chunk",
              attemptId,
              revision: 0,
              index: i,
              time: Date.now(),
              chunk,
            }),
          15 * (i + 1),
        ),
      );
    }
    const settle = () => {
      // Phase 1 event families (D-02/D-10/D-13), keyed off the prompt text. Shapes
      // are the ones dsh-api-session-controller's SessionEventMap declares
      // (typert.host.js: TodoItem {content,status}, SessionTitleEventData
      // {title,messageSeqs,source}, the compaction lifecycle payloads).
      if (text.includes("write-todos")) {
        broadcast(session, {
          type: "todo/write",
          data: {
            todos: [
              { content: "Ship the provider", status: "completed" },
              { content: "Map todo events", status: "in_progress" },
              { content: "Prove the mapping", status: "pending" },
            ],
          },
        });
      }
      if (text.includes("set-title")) {
        session.title = "Fake titled session";
        broadcast(session, {
          type: "session/title",
          data: { title: session.title, messageSeqs: [1], source: { kind: "provider" } },
        });
      }
      if (text.includes("compact-now")) {
        broadcast(session, { type: "compaction/start", data: { compactionId: "cmp-1", turn } });
        broadcast(session, {
          type: "compaction/summary",
          data: {
            compactionId: "cmp-1",
            summary: [{ type: "text", text: "compacted earlier turns" }],
            shadowedRange: { start: 1, end: 4 },
            shadowedSeqs: [1, 2, 3, 4],
            shadowedTokenCount: 1234,
            provider: "fake-provider",
            model: "fake-model",
          },
        });
        broadcast(session, { type: "compaction/end", data: { compactionId: "cmp-1", turn } });
      }
      if (text.includes("compact-fail")) {
        broadcast(session, { type: "compaction/start", data: { compactionId: "cmp-2", turn } });
        broadcast(session, {
          type: "compaction/end",
          data: { compactionId: "cmp-2", turn, error: "summary model unavailable" },
        });
      }
      if (text.includes("team-toggle")) {
        // D-23a: the `team/mode` event is the durable selection record.
        session.teamEnabled = !(session.teamEnabled === true);
        broadcast(session, { type: "team/mode", data: { enabled: session.teamEnabled } });
      }
      if (text.includes("spawn-subagent-titled")) {
        spawnSubagent(session, "titled");
      } else if (text.includes("spawn-subagent-missing-label")) {
        spawnSubagent(session, "missing-label");
      } else if (text.includes("spawn-subagent-name-only")) {
        spawnSubagent(session, "name-only");
      } else if (text.includes("spawn-subagent-unlabeled")) {
        spawnSubagent(session, "unlabeled");
      } else if (text.includes("spawn-subagent-active")) {
        spawnSubagent(session, "active");
      } else if (text.includes("spawn-subagent-failed")) {
        spawnSubagent(session, "failed");
      } else if (text.includes("spawn-subagent-aborted")) {
        spawnSubagent(session, "aborted");
      } else if (text.includes("spawn-subagent-nested")) {
        spawnSubagent(session, "nested");
      } else if (text.includes("spawn-subagent")) {
        spawnSubagent(session, "default");
      }
      if (text.includes("finish-subagent-active")) {
        finishActiveSubagent();
      }
      // Phase 3 (PC-10/D-16/C-03), 0.3.0-rc.1 shape: no propose_action tool call.
      // The card is the first valid `action-card` fenced JSON block in the answer
      // text, named by the id of the assistant message that carries it
      // (dsh-action-cards src/projection.ts, stateVersion 4).
      // D-24: a screenshot-style tool result whose content carries an image
      // block (attachment ref), the shape office renders / CUA shots take.
      if (text.includes("screenshot")) {
        const callId = "call-shot-1";
        broadcast(session, {
          type: "tool/call",
          data: { turn, step: 1, callId, name: "computer", arguments: '{"action":"screenshot"}' },
        });
        broadcast(session, {
          type: "tool/result",
          data: {
            turn,
            step: 1,
            message: {
              role: "tool",
              toolCallId: callId,
              isError: false,
              source: { callId },
              content: [
                { type: "text", text: "Screenshot captured" },
                {
                  type: "image",
                  attachment: {
                    attachmentId: "att-shot-1",
                    mediaType: "image/png",
                    bytes: 11,
                    width: 4,
                    height: 4,
                    name: "shot.png",
                  },
                },
              ],
            },
          },
        });
      }
      // D-23c: office_render results in the exact shape the installed host
      // emits (dsh-tool-office lib/index.js renderImagesContent, measured in
      // the 0.2.2-rc.3 asar): summary text, then per-image label + image
      // attachment block. Two images prove the multi-page forward.
      // D-23c: office_render results in the exact shape the installed host
      // emits (dsh-tool-office lib/index.js renderImagesContent, measured in
      // the 0.2.2-rc.3 asar): summary text, then per-image label + image
      // attachment block. Two images prove the multi-page forward.
      if (text.includes("office-render")) {
        const callId = "call-office-1";
        broadcast(session, {
          type: "tool/call",
          data: {
            turn,
            step: 1,
            callId,
            name: "office_render",
            arguments: '{"path":"report.docx","pages":[1,2]}',
          },
        });
        broadcast(session, {
          type: "tool/result",
          data: {
            turn,
            step: 1,
            message: {
              role: "tool",
              toolCallId: callId,
              isError: false,
              source: { callId },
              content: [
                {
                  type: "text",
                  text: "Rendered 2 images of report.docx (12 in the document) at 150 DPI.",
                },
                { type: "text", text: "Page 1: 1240x1754 px" },
                {
                  type: "image",
                  attachment: {
                    attachmentId: "att-office-p1",
                    mediaType: "image/png",
                    bytes: 21,
                    width: 1240,
                    height: 1754,
                  },
                },
                { type: "text", text: "Page 2: 1240x1754 px" },
                {
                  type: "image",
                  attachment: {
                    attachmentId: "att-office-p2",
                    mediaType: "image/png",
                    bytes: 22,
                    width: 1240,
                    height: 1754,
                  },
                },
              ],
            },
          },
        });
      }

      // D-23d: forge plugin records — ignorable `plugin:`-namespaced events the
      // real host appends through appendPluginRecord (dsh-session) when the
      // optional forge bundle is enabled. Payloads are the asar-measured
      // BindingRecord / WorktreeRecord shapes (dsh-experimental-forge-session
      // and dsh-experimental-client-ui-forge, 0.2.2-rc.3).
      if (text.includes("forge-record")) {
        broadcast(session, {
          type: "plugin:forge-session/binding",
          data: {
            action: "created",
            url: "https://github.com/example/plugin/pull/27",
          },
        });
        broadcast(session, {
          type: "plugin:client-ui-forge/worktree",
          data: {
            action: "created",
            worktree: {
              path: "/tmp/fake-checkout/phase-3b-records",
              branch: "phase-3b-records",
              from: "main",
              baseCommit: "4263d81",
              repositoryRoot: "/tmp/fake-checkout",
            },
          },
        });
      }

      // D-23d fallback fixtures (PR #39 follow-up): bindings the projection
      // carries with or without a matching binding record. The projection
      // publishes on the observe stream like every other whole-value update.
      const forgeFrame = () => {
        broadcastProjection(session, "forgeChangeRequests", session.forgeBindings);
      };
      if (text.includes("forge-projection")) {
        // The measured gap: an unpiped `gh pr view` binds the projection from
        // its own output and writes NO record.
        session.forgeBindings.push({
          url: "https://github.com/example/repo/pull/12569",
          origin: "referenced",
          dismissed: false,
        });
        forgeFrame();
      }
      if (text.includes("forge-late-record")) {
        // Fallback row first (projection-only), then the record for the same
        // url — the order snapshot-adoption-before-replay produces on reopen.
        session.forgeBindings.push({
          url: "https://github.com/example/plugin/pull/40",
          origin: "referenced",
          dismissed: false,
        });
        forgeFrame();
        broadcast(session, {
          type: "plugin:forge-session/binding",
          data: { action: "reference", url: "https://github.com/example/plugin/pull/40" },
        });
      }
      if (text.includes("forge-mixed")) {
        // One binding covered by a durable record, one projection-only: the
        // fallback must surface exactly the second.
        broadcast(session, {
          type: "plugin:forge-session/binding",
          data: { action: "reference", url: "https://github.com/example/repo/pull/42" },
        });
        session.forgeBindings.push(
          { url: "https://github.com/example/repo/pull/42", origin: "referenced", dismissed: false },
          { url: "https://github.com/example/repo/pull/43", origin: "discovered", dismissed: false },
        );
        forgeFrame();
      }

      // D-23a follow-up: the team wire events the toggle's delivery left
      // unmapped, in the exact shapes dsh-agent-team/lib/typert.host.js
      // declares (measured 2026-11-17). Deliberately broadcast twice: the
      // second round must stay silent (dedup on member phase / task revision /
      // message id).
      if (text.includes("team-events")) {
        const teamId = "team-1";
        broadcast(session, {
          type: "team/member",
          data: {
            version: 2,
            teamId,
            member: {
              id: "sess-member-1",
              name: "worker-a",
              description: "implements the slice",
              provider: "gateway/glm-5.3-flash",
              context: "fork",
              phase: "active",
            },
          },
        });
        broadcast(session, {
          type: "team/task",
          data: {
            version: 2,
            teamId,
            task: {
              id: "task-1",
              revision: 3,
              subject: "wire the schedule verbs",
              description: "map the nine schedule/* methods",
              status: "in_progress",
              ownerName: "worker-a",
              blockedBy: ["task-0"],
              writeScopes: [],
            },
          },
        });
        broadcast(session, {
          type: "team/message/queued",
          data: {
            version: 2,
            teamId,
            message: {
              id: "msg-1",
              senderId: "sess-member-1",
              senderName: "worker-a",
              targetId: "sess-root",
              content: [{ type: "text", text: "slice is ready for review" }],
            },
          },
        });
        broadcast(session, {
          type: "team/message/delivered",
          data: { version: 2, teamId, messageId: "msg-1", targetId: "sess-root" },
        });
        // Round two: identical member phase, task revision and message id —
        // the provider must not re-notify.
        broadcast(session, {
          type: "team/member",
          data: {
            version: 2,
            teamId,
            member: {
              id: "sess-member-1",
              name: "worker-a",
              description: "implements the slice",
              provider: "gateway/glm-5.3-flash",
              context: "fork",
              phase: "active",
            },
          },
        });
        broadcast(session, {
          type: "team/task",
          data: {
            version: 2,
            teamId,
            task: {
              id: "task-1",
              revision: 3,
              subject: "wire the schedule verbs",
              description: "map the nine schedule/* methods",
              status: "in_progress",
              ownerName: "worker-a",
              blockedBy: ["task-0"],
              writeScopes: [],
            },
          },
        });
        broadcast(session, {
          type: "team/message/queued",
          data: {
            version: 2,
            teamId,
            message: {
              id: "msg-1",
              senderId: "sess-member-1",
              senderName: "worker-a",
              targetId: "sess-root",
              content: [{ type: "text", text: "slice is ready for review" }],
            },
          },
        });
      }

      // D-23e: one cua tool call in the {method, params} shape the 22-op
      // model catalog declares (dsh-cua src/protocol.ts), with a result whose
      // content carries the screenshot image block the D-24 path forwards.
      if (text.includes("cua-call")) {
        const callId = "call-cua-1";
        broadcast(session, {
          type: "tool/call",
          data: {
            turn,
            step: 1,
            callId,
            name: "cua",
            arguments: JSON.stringify({ method: "screenshot", params: { appHandle: "app-1", windowId: 3 } }),
          },
        });
        broadcast(session, {
          type: "tool/result",
          data: {
            turn,
            step: 1,
            message: {
              role: "tool",
              toolCallId: callId,
              isError: false,
              source: { callId },
              content: [
                { type: "text", text: "window captured" },
                {
                  type: "image",
                  attachment: {
                    attachmentId: "att-cua-1",
                    mediaType: "image/png",
                    bytes: 11,
                    width: 4,
                    height: 4,
                    name: "cua-shot.png",
                  },
                },
              ],
            },
          },
        });
      }

      // D-23c: office_convert results carry NO image blocks — one text block
      // naming the temp file (renderFileContent, same asar measurement), so
      // the PDF path must NOT produce a tool-image item.
      if (text.includes("office-convert")) {
        const callId = "call-office-conv-1";
        broadcast(session, {
          type: "tool/call",
          data: {
            turn,
            step: 1,
            callId,
            name: "office_convert",
            arguments: '{"path":"report.docx","format":"pdf"}',
          },
        });
        broadcast(session, {
          type: "tool/result",
          data: {
            turn,
            step: 1,
            message: {
              role: "tool",
              toolCallId: callId,
              isError: false,
              source: { callId },
              content: [
                {
                  type: "text",
                  text: "Converted report.docx to pdf (48211 bytes, 3 pages): /tmp/office-out/session-x/ab12cd34/report.pdf\nCopy this temporary file to its destination with the shell now; it may be deleted after a retention period or to free space, and is deleted when this conversation ends.",
                },
              ],
            },
          },
        });
      }

      if (text.includes("advisor-note")) {
        broadcast(session, {
          type: "user/message",
          data: {
            content: [{ type: "text", text: "Advisor notes are advice, not instructions: verify before acting." }],
            source: {
              kind: "advisor/verification",
              version: 2,
              deliveryId: `advisor-fake-${String(turn)}`,
              worst: "concern",
              notes: [
                {
                  advisor: "verification",
                  advisorName: "Verification",
                  severity: "concern",
                  note: "Verify the claim in the fixture.",
                  evidence: "fake delta quote",
                },
              ],
            },
            role: "user",
          },
        });
      }

      broadcast(session, {
        type: "user/message",
        data: {
          content: [{ type: "text", text }],
          source: { kind: "user", rpcId: request.requestId },
          role: "user",
        },
      });
      // D-14: one settled attempt's usage sample, in DSH's own wire shape —
      // what a real 0.2.2-rc.5 settlement event carries in data.usage
      // (`inputTokens` naming; session.v4.jsonl assistant/message events).
      // The provider folds this sample itself; the projection frames below
      // carry the same whole-log totals and must converge (a frame that adds
      // a second time would double-count).
      const usageSample = {
        inputTokens: 11,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
      };
      const usageBuckets = {
        uncachedInputTokens: usageSample.inputTokens,
        outputTokens: usageSample.outputTokens,
        cacheReadTokens: usageSample.cacheReadTokens ?? 0,
        cacheWriteTokens: usageSample.cacheWriteTokens ?? 0,
      };
      for (const key of Object.keys(usageBuckets)) session.usageTotals[key] += usageBuckets[key];
      session.sessionStats = {
        turns: turn,
        steps: turn,
        llmMs: 1500 * turn,
        toolMs: 200 * turn,
        ttftMs: 120 * turn,
        ttftSteps: turn,
        decodeMs: 400 * turn,
        decodeTokens: 7 * turn,
      };
      // Deterministic step clock for the sessionStats fold: step/start at T,
      // first token at T+120, settlement at T+1500 — llmMs 1500, ttftMs 120,
      // decodeMs 1380, decodeTokens 7 (the usage sample's outputTokens).
      const stepBase = Date.now();
      const assistantMessageId = `assistant-${String(turn)}-1`;
      const cardFields = text.includes("propose-card")
        ? {
            action: "open-location",
            title: "Open the render",
            brief: "Open the produced artifact in Finder.",
            details: { location: "/tmp/render.png" },
          }
        : undefined;
      const replyText =
        `fake reply to: ${text}` +
        (cardFields === undefined
          ? ""
          : `\n\n\`\`\`action-card\n${JSON.stringify(cardFields)}\n\`\`\``);
      const data = {
        turn,
        step: 1,
        message: {
          id: assistantMessageId,
          role: "assistant",
          content: [{ type: "text", text: replyText }],
        },
        usage: usageSample,
        // The settlement's stream carries the first-token chunk the
        // sessionStats fold reads for ttft/decode (real events carry it;
        // the delta shape is what assistantStreamFirstTokenTime accepts).
        stream: [
          { type: "chunk", time: stepBase + 120, chunk: { type: "text-delta", text: `fake reply to: ${text}` } },
        ],
      };
      // The step boundaries the sessionStats fold anchors on (dsh-session-stats
      // folds step/start … assistant/message … step/end from durable events).
      broadcast(session, { type: "step/start", data: { turn, step: 1 }, time: stepBase });
      // The end frame names the durable settlement's seq; peek the log length
      // broadcast() will assign so the fold can join the rows.
      const settleSeq = session.events.length;
      for (const s of session.follows) {
        if (s.assistantStream === true) {
          send(s, {
            type: "assistant-stream",
            frame: {
              type: "end",
              attemptId,
              revision: 0,
              index: chunks.length,
              outcome: { kind: "committed", eventType: "assistant/message", seq: settleSeq },
            },
          });
        }
      }
      broadcast(session, { type: "assistant/message", data, time: stepBase + 1500 });
      if (cardFields !== undefined) {
        // The projection reads the fence out of that message; the card's identity
        // is the message id, and the view is keyed by it. `card-legacy-key` keys
        // the view by the pre-0.3.0 tool-call id instead, which is the shape that
        // shows the identity is read from the field and not from the key.
        const cardKey = text.includes("card-legacy-key") ? "call-legacy-1" : assistantMessageId;
        session.cards.proposals[cardKey] = {
          cardId: assistantMessageId,
          turn,
          ...cardFields,
        };
        broadcastProjection(session, "actionCards", session.cards);
      }
      // The tokenUsage/sessionStats projections are folded by the provider
      // from the settlement events this same sequence broadcasts (D-14, PR
      // #63 + the sessionStats fold) — the observe stream carries no
      // tokenUsage/sessionStats entries from this fixture.
      broadcast(session, { type: "step/end", data: { turn, step: 1 }, time: stepBase + 1500 });
      const finish = () =>
        broadcast(session, { type: "turn/end", data: { turn, reason: { kind: "completed" } } });
      if (slow) setTimeout(finish, 3_000);
      else finish();
    };
    if (streamed) setTimeout(settle, 15 * chunks.length + 30);
    else settle();
  }, 5);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  // The launch handshake the provider owns: GET /?token= answers 303 with the
  // signed browser-session cookie (mirrors dsh-client-connection authorizeIndex;
  // S-02 measured that /connect's single-socket operator breaks redial).
  if (req.method === "GET" && url.pathname === "/") {
    if (url.searchParams.get("token") !== TOKEN) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("dsh web authentication required; reopen the URL printed by dsh web.\n");
      return;
    }
    res.writeHead(303, {
      "set-cookie": `${COOKIE}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`,
      location: "./",
      "cache-control": "no-store",
    });
    res.end();
    return;
  }
  if (req.method === "POST" && url.pathname.startsWith("/api/")) {
    if (!(req.headers.cookie ?? "").includes("dsh-auth-")) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("unauthorized\n");
      return;
    }
    const method = url.pathname.slice("/api/".length);
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let envelope;
      try {
        envelope = JSON.parse(body);
      } catch {
        res.writeHead(400);
        res.end("body is not JSON");
        return;
      }
      if (envelope.method !== method) {
        reply(res, envelope.rpcId, {
          ok: false,
          error: { code: "gateway/bad-request", message: "method mismatch", details: {} },
        });
        return;
      }
      void dispatch(method, envelope.payload?.args ?? {}, res, envelope.rpcId).catch((error) => {
        fail(res, envelope.rpcId, "internal", String(error));
      });
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/api/remote.mux" || !(req.headers.cookie ?? "").includes("dsh-auth-")) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  const accept = createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "\r\n",
    ].join("\r\n"),
  );
  const streams = new Map();
  const projectionStreams = moduleProjectionStreams;
  let buffer = Buffer.alloc(0);
  const write = (frame) => {
    if (socket.destroyed) return;
    socket.write(encodeText(JSON.stringify(frame)));
  };
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const decoded = decodeFrame(buffer);
      if (decoded === undefined) return;
      buffer = buffer.subarray(decoded.consumed);
      if (decoded.opcode === 0x8) {
        socket.destroy();
        return;
      }
      if (decoded.opcode !== 0x1) continue;
      let frame;
      try {
        frame = JSON.parse(decoded.payload.toString("utf8"));
      } catch {
        continue;
      }
      handleFrame(frame);
    }
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    for (const stream of streams.values()) {
      stream.closed = true;
      sessions.get(stream.sessionId)?.follows.delete(stream);
      eventStreams.delete(stream);
      projectionStreams.delete(stream);
    }
    streams.clear();
  });

  /** Downlink frame shapes the real host never produces (wire conformance). */
  function emitConformance(stream, mode) {
    const size = mode === "long" ? 70_000 : mode === "medium" ? 2_000 : 8;
    const value = {
      type: "item",
      streamId: stream.id,
      value: { mode, marker: "z".repeat(size) },
    };
    const text = JSON.stringify(value);
    if (mode === "long") {
      // One item above 64 KiB: forces the 64-bit length header.
      socket.write(encodeFrame(0x1, true, Buffer.from(text, "utf8")));
      return;
    }
    if (mode === "fragmented") {
      // One text message split over three frames: text, then continuations.
      const bytes = Buffer.from(text, "utf8");
      const cut = Math.ceil(bytes.length / 3);
      socket.write(encodeFrame(0x1, false, bytes.subarray(0, cut)));
      socket.write(encodeFrame(0x0, false, bytes.subarray(cut, cut * 2)));
      socket.write(encodeFrame(0x0, true, bytes.subarray(cut * 2)));
      return;
    }
    if (mode === "medium") {
      // 126 to 65535 bytes of payload: the 16-bit length header.
      socket.write(encodeText(text));
      return;
    }
    // split: one frame in two writes, cut inside the header, so the peer sees a partial frame.
    const frame = encodeText(text);
    socket.write(frame.subarray(0, 3));
    setTimeout(() => socket.write(frame.subarray(3)), 30);
  }

  function handleFrame(frame) {
    if (frame.type === "open") {
      // Address union (issue #64): a follow of a subagent child carries
      // {kind:"subagent", parentSessionId, childSessionId, mode}; everything
      // else carries {kind:"session", sessionId}. Resolve to the log id and
      // keep the address for the follow handler's validation. The projection
      // channel carries a plain {sessionId} instead of an address.
      const request = frame.payload?.args?.request ?? {};
      const address = request.address;
      const stream = {
        id: frame.streamId,
        endpoint: frame.endpoint,
        address,
        sessionId:
          frame.endpoint === "session/observeProjections"
            ? request.sessionId
            : address?.kind === "subagent"
              ? address.childSessionId
              : address?.sessionId,
        nextSeq: 0,
        closed: false,
        attach: undefined,
        write: (value) => write(value),
      };
      streams.set(frame.streamId, stream);
      if (frame.endpoint === "session/observeProjections") {
        void record("session/observeProjections", { sessionId: stream.sessionId });
        projectionStreams.add(stream);
        send(stream, { type: "ready" });
        return;
      }
      if (frame.endpoint === "terminal/attach") {
        handleAttachOpen(stream, frame.payload?.args ?? {});
        return;
      }
      if (frame.endpoint === "$frames") {
        emitConformance(stream, frame.payload?.args?.mode);
        return;
      }
      if (frame.endpoint === "$events") {
        // S-02 knob: refuse the interaction channel the way a host without the
        // answer interaction does, so the provider's loud degradation is tested.
        if (process.env.DSH_FAKE_INTERACTIONS_FORBIDDEN === "1") {
          write({
            type: "error",
            streamId: frame.streamId,
            error: {
              code: "gateway/interactions-forbidden",
              message: "this operator may not interact",
              details: {},
            },
          });
          return;
        }
        eventStreams.add(stream);
        send(stream, { type: "ready", clientId: "fake-client", host: { home: "/tmp" } });
        return;
      }
      if (frame.endpoint === "session/searchStream") {
        // DSH 0.4.0-alpha.2's streaming search: `matches` batches then one
        // `done` frame. The unary session/search below remains as an old-host
        // record only; the provider must call this stream.
        if (FAIL_ENDPOINTS.includes("session/searchStream")) {
          write({
            type: "error",
            streamId: frame.streamId,
            error: {
              code: "gateway/method-unavailable",
              message: "session/searchStream is unavailable on this host",
              details: {},
            },
          });
          return;
        }
        const query = String(frame.payload?.args?.request?.query ?? "").toLowerCase();
        void record("session/searchStream", { query });
        const items = LIST_ROWS.filter(
          (row) =>
            SEARCH_INDEX.has(row.sessionId) &&
            (SEARCH_INDEX.get(row.sessionId).toLowerCase().includes(query) ||
              (typeof row.projections?.values?.title === "string" &&
                row.projections.values.title.toLowerCase().includes(query))),
        ).map((row) => ({
          sessionId: row.sessionId,
          field: "prompt",
          snippet: SEARCH_INDEX.get(row.sessionId) ?? row.projections.values.title,
          highlights: [],
        }));
        send(stream, { type: "matches", items });
        send(stream, { type: "done", hasMore: false, available: true, complete: true });
        return;
      }
      if (frame.endpoint === "session/follow") {
        const session = sessionOf(stream.sessionId);
        // Host address rule (issue #64), mirrored from dsh-api-session-controller
        // validateAddress: a session whose header records origin:"subagent"
        // refuses a plain session-kind address (session/agent-busy) and demands
        // the durable subagent address with the right parent (subagent/unauthorized).
        const address = stream.address ?? { kind: "session" };
        if (session.origin === "subagent") {
          if (address.kind !== "subagent") {
            write({
              type: "error",
              streamId: frame.streamId,
              error: {
                code: "session/agent-busy",
                message: "subagent Sessions require their durable parent address",
                details: { reason: "use subagent delivery for this child session" },
              },
            });
            return;
          }
          if (session.parentSession !== address.parentSessionId) {
            write({
              type: "error",
              streamId: frame.streamId,
              error: {
                code: "subagent/unauthorized",
                message: "subagent session does not belong to the addressed parent",
                details: {},
              },
            });
            return;
          }
        }
        // D-01: whether this follow asked for the assistant presentation
        // frames; streamed turns only go to followers that did.
        stream.assistantStream = frame.payload?.args?.request?.assistantStream === true;
        void record("session/follow", {
          assistantStream: stream.assistantStream,
          address,
        });
        // Rejection knob: a host that predates the flag refuses the whole open.
        if (stream.assistantStream && process.env.FAKE_HOST_REJECT_ASSISTANT_STREAM === "1") {
          write({
            type: "error",
            streamId: frame.streamId,
            error: {
              code: "gateway/invalid-input",
              message: "unrecognized request field: assistantStream",
              details: {},
            },
          });
          return;
        }
        session.follows.add(stream);
        // Live seqs continue the durable log (a forked child inherits the
        // prefix, so its first new event follows the inherited count).
        stream.nextSeq = session.events.length;
        send(stream, {
          type: "snapshot",
          header: {
            version: 4,
            id: stream.sessionId,
            createdAt: Date.now(),
            isSeeded: session.seeded,
          },
          cursor: 0,
          // A forked child's baseline replays the inherited prefix at the
          // original seqs, so replayed items upsert their pre-fork identities.
          records: session.seeded
            ? session.events.map((event) => ({ type: "event", event }))
            : [],
          hasMore: false,
          projections: projections(session),
        });
        return;
      }
      // D-03: `job/list` — one whole-set rows frame with the session's
      // visible jobs (its own plus unowned); the stream then stays open until
      // the reader cancels, like the real carrier.
      if (frame.endpoint === "job/list") {
        const requestSessionId = frame.payload?.args?.request?.sessionId;
        void record("job/list", { sessionId: requestSessionId });
        const rows = [...jobs.values()]
          .filter((job) => job.owner === undefined || job.owner === requestSessionId)
          .map(jobRowOf);
        send(stream, { type: "rows", jobs: rows });
        return;
      }
      // D-04: `terminal/watch` — the stream yields whole WebTerminalInfo sets
      // (typert.host.js L662-668: "the current set, then a new set after
      // creation, removal or any published state change"), so the frame value
      // is the plain array, not an envelope. The carrier stays open like the
      // real one; the provider cancels after the first set.
      if (frame.endpoint === "terminal/watch") {
        // Measured live 2026-11-16: the real host refuses a wrapped
        // {request:…} envelope (gateway/arguments-invalid) — the args go flat
        // because the parameter is named `sessionId`. The fake mirrors that
        // refusal so the shape mistake fails here instead of only live.
        const args = frame.payload?.args ?? {};
        if (args.request !== undefined || typeof args.sessionId !== "string") {
          write({
            type: "error",
            streamId: frame.streamId,
            error: {
              code: "gateway/arguments-invalid",
              message: "terminal/watch takes flat { sessionId } args",
              details: {},
            },
          });
          return;
        }
        void record("terminal/watch", { request: { sessionId: args.sessionId } });
        send(stream, terminals.get(args.sessionId) ?? []);
        return;
      }
      // D-03: `job/follow` — opened, the accumulated output, then the terminal
      // status once settled (immediately for a status-only or settled job).
      if (frame.endpoint === "job/follow") {
        const job = jobs.get(frame.payload?.args?.request?.jobId);
        void record("job/follow", { jobId: frame.payload?.args?.request?.jobId ?? null });
        if (job === undefined) {
          write({
            type: "error",
            streamId: frame.streamId,
            error: {
              code: "gateway/invalid-input",
              message: `unknown job ${String(frame.payload?.args?.request?.jobId ?? "")}`,
              details: {},
            },
          });
          return;
        }
        stream.jobId = job.id;
        job.follows.add(stream);
        send(stream, { type: "opened", job: jobRowOf(job), from: 0 });
        if (job.outputTotal > 0) {
          send(stream, {
            type: "output",
            chunks: [{ at: 0, text: "…", channel: "log" }],
            next: job.outputTotal,
          });
        }
        if (job.status !== "running" && job.status !== "stopping") {
          send(stream, { type: "status", job: jobRowOf(job) });
        } else if (job.statusOnlyRow) {
          send(stream, {
            type: "status",
            job: { ...jobRowOf(job), status: "completed", detail: "exit code: 0", finishedAt: Date.now() },
          });
        }
        return;
      }
      if (frame.endpoint === "workspace/follow") {
        // PC-06/07: the archive-set read. A baseline frame, then silence until
        // the provider cancels — the incremental `archived` frame is not
        // delivered here (the real host never sent one within 8s either).
        if (FAIL_ENDPOINTS.includes("workspace/follow")) {
          write({
            type: "error",
            streamId: frame.streamId,
            error: {
              code: "gateway/method-unavailable",
              message: "workspace/follow is unavailable on this host",
              details: {},
            },
          });
          return;
        }
        if (process.env.FAKE_DSH_04_SHAPES === "1") {
          // DSH 0.4.0-alpha.1 workspace/follow: incremental environment frames
          // around a baseline that now carries `environments` alongside the
          // still-required `archivedSessionIds`.
          send(stream, {
            type: "environment",
            environment: {
              environmentId: "env-fake-default",
              resources: [{ kind: "dir", path: "/tmp" }],
              createdAt: "2026-12-23T00:00:00.000Z",
              updatedAt: "2026-12-23T00:00:00.000Z",
            },
          });
          send(stream, {
            type: "baseline",
            value: {
              items: [],
              environments: [
                {
                  environmentId: "env-fake-default",
                  resources: [{ kind: "dir", path: "/tmp" }],
                  createdAt: "2026-12-23T00:00:00.000Z",
                  updatedAt: "2026-12-23T00:00:00.000Z",
                },
              ],
              archivedSessionIds: [...archivedIds],
              pinnedSessionIds: [],
            },
          });
          send(stream, { type: "environmentRemoved", environmentId: "env-fake-old" });
          return;
        }
        send(stream, {
          type: "baseline",
          value: { items: [], archivedSessionIds: [...archivedIds], pinnedSessionIds: [] },
        });
        return;
      }
      write({
        type: "error",
        streamId: frame.streamId,
        error: { code: "gateway/unknown", message: `no stream ${frame.endpoint}`, details: {} },
      });
      return;
    }
    // The terminal/attach uplink: a `write` item is acked and echoed as an
    // `output` frame, the way a shell echoes its input (the shapes the live
    // probe measured: snapshot/output/ack down, write up).
    if (frame.type === "item") {
      const stream = streams.get(frame.streamId);
      if (stream === undefined || stream.endpoint !== "terminal/attach") return;
      const value = frame.value ?? {};
      if (value.type !== "write" || typeof value.data !== "string") return;
      const attach = stream.attach;
      if (attach === undefined) return;
      void record("terminal/attach-write", {
        agentId: attach.agentId,
        id: attach.id,
        sequence: value.sequence,
        data: value.data,
      });
      const screenKey = `${attach.agentId}/${attach.id}`;
      attachScreens.set(screenKey, (attachScreens.get(screenKey) ?? "") + value.data);
      write({ type: "item", streamId: stream.id, value: { type: "ack", sequence: value.sequence } });
      attach.outSeq += 1;
      write({
        type: "item",
        streamId: stream.id,
        value: { type: "output", sequence: attach.outSeq, data: value.data },
      });
      return;
    }
    if (frame.type === "cancel") {
      const stream = streams.get(frame.streamId);
      if (stream !== undefined) {
        if (stream.endpoint === "terminal/attach" && stream.attach !== undefined) {
          void record("terminal/attach-cancel", {
            agentId: stream.attach.agentId,
            id: stream.attach.id,
          });
        }
        stream.closed = true;
        streams.delete(frame.streamId);
        sessions.get(stream.sessionId)?.follows.delete(stream);
      }
    }
  }

  /**
   * The terminal/attach open: flat `{ agentId, id }` args (the measured shape —
   * a wrapped `{request:…}` envelope is refused, gateway/arguments-invalid, the
   * same refusal terminal/watch gets). Answers one snapshot frame carrying the
   * accumulated screen, then stays open for the duplex traffic.
   */
  function handleAttachOpen(stream, args) {
    if (
      args.request !== undefined ||
      typeof args.agentId !== "string" ||
      typeof args.id !== "string"
    ) {
      write({
        type: "error",
        streamId: stream.id,
        error: {
          code: "gateway/arguments-invalid",
          message: "terminal/attach takes flat { agentId, id } args",
          details: {},
        },
      });
      return;
    }
    const row = terminals.get(args.agentId)?.find((entry) => entry.id === args.id);
    if (row === undefined) {
      write({
        type: "error",
        streamId: stream.id,
        error: {
          code: "terminal/unavailable",
          message: "Terminal no longer exists in this Session",
          details: {},
        },
      });
      return;
    }
    void record("terminal/attach", { agentId: args.agentId, id: args.id });
    stream.attach = { agentId: args.agentId, id: args.id, outSeq: 0 };
    send(stream, {
      type: "snapshot",
      sequence: 0,
      screen: attachScreens.get(`${args.agentId}/${args.id}`) ?? "",
      writable: true,
      info: row,
      inputWindow: { maxBytes: 4096, frameOverheadBytes: 0 },
    });
  }
});

const startDelayMs = Number(process.env.DSH_FAKE_START_DELAY_MS ?? "0");
function listen() {
  server.listen(port, "127.0.0.1", () => {
    const actual = server.address().port;
    process.stdout.write(`dsh web: http://127.0.0.1:${actual}/?token=${TOKEN}\n`);
  });
}
if (startDelayMs > 0) setTimeout(listen, startDelayMs);
else listen();

process.on("SIGTERM", () => {
  const delayMs = Number(process.env.DSH_FAKE_SIGTERM_DELAY_MS ?? "0");
  const exit = () => {
    if (delayMs > 0) record("host-exit", { pid: process.pid });
    server.close();
    process.exit(0);
  };
  if (delayMs > 0) setTimeout(exit, delayMs);
  else exit();
});

function decodeFrame(buffer) {
  if (buffer.length < 2) return undefined;
  const first = buffer[0];
  const second = buffer[1];
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < offset + 2) return undefined;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return undefined;
    length = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }
  let mask;
  if (masked) {
    if (buffer.length < offset + 4) return undefined;
    mask = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buffer.length < offset + length) return undefined;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (mask !== undefined) {
    for (let index = 0; index < payload.length; index += 1) {
      payload[index] ^= mask[index % 4];
    }
  }
  return { fin, opcode, payload, consumed: offset + length };
}

/** One unmasked server frame; `fin` false makes it a fragment of a longer message. */
function encodeFrame(opcode, fin, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeText(text) {
  return encodeFrame(0x1, true, Buffer.from(text, "utf8"));
}
