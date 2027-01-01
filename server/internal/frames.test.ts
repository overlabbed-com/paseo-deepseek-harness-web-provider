import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  ACTION_CARD_ITEM_DATA,
  ACTION_CARDS_PROJECTION,
  CONSUMED_FRAMES,
  EMITTED_FRAMES,
  FRAMES,
  WORKSPACE_BASELINE_FRAME,
  actionCardFrameIssue,
  frameIssues,
  type FrameContract,
} from "./frames.js";

/**
 * Conformance probe for the frames contract (PC-18).
 *
 * The failure this closes is not a wrong value, it is a silent one: a DSH release
 * that renames a field inside a FRAME changes no verb, so nothing in
 * server/internal/inbound.ts can see it, and the feature half-works. Each
 * declaration below therefore gets two checks — a well-formed instance parses,
 * and the same instance with its load-bearing field renamed is caught and names
 * the field.
 *
 * Where the instances come from. Grounded in what this machine actually carries:
 * - The action-card instances are the shapes the fake host emits and
 *   provider.test.ts asserts (provider.test.ts:2493-2500, :2511-2512), which
 *   mirror dsh-action-cards 0.3.0-rc.1's projection (the `cardId` identity).
 * - The `$events` frames are dsh-api-gateway 0.3.0-rc.1's own emission sites
 *   (lib/index.js:1057 ready, :1129-1135 waterfall, :1190-1192 cancel,
 *   :1079-1083 emit).
 * - The follow frames are dsh-api-session-controller 0.3.0-rc.1's session/follow
 *   result union (lib/typert.host.js:456-466 event, :468-833 snapshot,
 *   :835-863 assistant-stream).
 * - The terminal set is that package's terminal/list result row
 *   (lib/typert.host.js:535-583, where id, title and state are required).
 * - The workspace baseline is the frame the live host answered on 2026-11-17
 *   (provider.ts:1175-1180).
 */

interface Probe {
  /** Matches FrameContract.name in the declaration. */
  name: string;
  /** What a correct host sends (or the provider builds), whole. */
  value: unknown;
  /** Dotted path to the field the feature cannot do without. */
  path: string;
  /** What a drifting counterpart would call it instead — the rename under test. */
  renamed: string;
}

/** One card as the projection and the emitted item both carry it. */
const CARD = {
  dshSessionId: "session-fake-1",
  cardId: "assistant-1-1",
  action: "open-location",
  title: "Open the render",
  brief: "Open the produced artifact in Finder.",
  turn: 1,
  details: { location: "/tmp/render.png" },
};

const PROBES: Probe[] = [
  {
    name: "dsh-action-card item data",
    value: CARD,
    path: "cardId",
    renamed: "callId",
  },
  {
    name: "tool-image item data",
    value: {
      dshSessionId: "session-fake-1",
      callId: "call-shot-1",
      tool: "computer",
      images: [{ id: "att-1", mimeType: "image/png", size: 2048 }],
    },
    path: "callId",
    renamed: "toolCallId",
  },
  {
    name: "forge-record item data",
    value: { recordType: "forge-session/binding", url: "https://example.invalid/pr/1" },
    path: "recordType",
    renamed: "type",
  },
  {
    name: "actionCards projection",
    value: {
      proposals: { "assistant-1-1": CARD },
      decisions: { "assistant-1-1": { phase: "done", data: { location: "/tmp/render.png" } } },
    },
    // The nested rename is the 0.2.2-rc.5 → 0.3.0-rc.1 break verbatim.
    path: "proposals.assistant-1-1.cardId",
    renamed: "callId",
  },
  {
    name: "follow event frame",
    value: { type: "event", event: { type: "turn/end", seq: 12, time: 1_700_000_000, data: {} } },
    path: "event",
    renamed: "record",
  },
  {
    name: "follow snapshot frame",
    value: {
      type: "snapshot",
      header: { version: 1, id: "session-fake-1", createdAt: 1_700_000_000 },
      cursor: 3,
      records: [{ type: "event", event: { type: "turn/start", seq: 1 } }],
      projections: { asOfSeq: 3, values: { title: "a session" } },
      assistantStream: { revision: 1 },
    },
    path: "records",
    renamed: "entries",
  },
  {
    name: "follow assistant-stream frame",
    value: {
      type: "assistant-stream",
      frame: { type: "chunk", attemptId: "att-1", revision: 1, index: 0, time: 10, chunk: {} },
    },
    path: "frame",
    renamed: "payload",
  },
  {
    name: "$events ready frame",
    value: { type: "ready", clientId: "client-1" },
    path: "clientId",
    renamed: "id",
  },
  {
    name: "$events waterfall frame",
    value: {
      type: "waterfall",
      event: "user-questions/request",
      eventId: "event-1",
      agentId: "session-fake-1",
      request: { questions: [] },
    },
    path: "eventId",
    renamed: "id",
  },
  {
    name: "$events cancel frame",
    value: { type: "cancel", eventId: "event-1" },
    path: "eventId",
    renamed: "id",
  },
  {
    name: "$events emit frame",
    value: { type: "emit", event: "schedule/changed", args: [] },
    path: "event",
    renamed: "name",
  },
  {
    name: "workspace/follow baseline frame",
    value: { type: "baseline", value: { archivedSessionIds: ["session-archived-1"] } },
    path: "value",
    renamed: "baseline",
  },
  {
    name: "terminal/watch set",
    value: [
      { id: "terminal-1", title: "Build logs", state: "running", cols: 100, rows: 30 },
      { id: "terminal-2", title: "Tailing", state: "exited", cols: 80, rows: 24 },
    ],
    path: "0.state",
    renamed: "status",
  },
];

/** The declaration behind a probe; a probe with no contract is a broken table. */
function contractOf(probe: Probe): FrameContract {
  const found = FRAMES.find((contract) => contract.name === probe.name);
  if (found === undefined) throw new Error(`no declared frame named ${probe.name}`);
  return found;
}

/** The value with `path` renamed to `to` — what a drifting host would send. */
function renamed(value: unknown, path: string, to: string): unknown {
  const copy = structuredClone(value) as unknown;
  const parts = path.split(".");
  let holder = copy as Record<string, unknown>;
  for (const part of parts.slice(0, -1)) {
    holder = holder[part] as Record<string, unknown>;
  }
  const leaf = parts.at(-1) ?? path;
  holder[to] = holder[leaf];
  delete holder[leaf];
  return copy;
}

describe("the frames contract: what the provider pushes and what it consumes", () => {
  it("declares a probe for every declared frame, and nothing else", () => {
    // A shape added to the table without a probe would ship unchecked; a probe
    // without a declaration would test nothing.
    expect(PROBES.map((probe) => probe.name).sort()).toEqual(
      FRAMES.map((contract) => contract.name).sort(),
    );
    for (const probe of PROBES) expect(contractOf(probe).schema).toBeDefined();
  });

  it.each(PROBES)("$name: a well-formed frame validates", (probe) => {
    expect(frameIssues(contractOf(probe).schema, probe.value)).toEqual([]);
  });

  it.each(PROBES)("$name: the same frame with $path renamed fails naming the field", (probe) => {
    const issues = frameIssues(
      contractOf(probe).schema,
      renamed(probe.value, probe.path, probe.renamed),
    );
    expect(issues.length).toBeGreaterThan(0);
    // The message is the contract: it has to point at the field, or an operator
    // reading the log cannot tell what moved.
    expect(issues.join("; ")).toContain(probe.path);
  });

  it("names the action-card identity in both directions — the case that broke", () => {
    // Emitted item and consumed projection agree on one identity field, so a card
    // that renders can still answer: this is the invariant 0.3.0-rc.1 changed.
    expect(frameIssues(ACTION_CARD_ITEM_DATA, { ...CARD })).toEqual([]);
    const projection = ACTION_CARDS_PROJECTION.safeParse({
      proposals: { "assistant-1-1": CARD },
    });
    expect(projection.success).toBe(true);
    const carried = (ACTION_CARDS_PROJECTION.parse({
      proposals: { "assistant-1-1": CARD },
    }) as { proposals: Record<string, { cardId: string }> }).proposals["assistant-1-1"];
    expect(carried?.cardId).toBe((ACTION_CARD_ITEM_DATA.parse({ ...CARD }) as { cardId: string }).cardId);
  });

  it("names a renamed action-card identity at the read site instead of falling back", () => {
    // This is the seam wired into session.ts adoptActionCards: the record key
    // still looks like an id, so without this line the card renders and its
    // buttons answer to nobody.
    expect(actionCardFrameIssue(CARD)).toBeUndefined();
    const drifted = { callId: "assistant-1-1", action: "open-location", title: "Open the render" };
    const issue = actionCardFrameIssue(drifted);
    expect(issue).toBeDefined();
    expect(issue ?? "").toContain("cardId");
    // A card that lost its action is dropped by the read site, so it must be named too.
    expect(actionCardFrameIssue({ cardId: "assistant-1-1", title: "Open the render" })).toContain(
      "action",
    );
  });

  it("declares every plugin item kind the provider builds", async () => {
    const source = await readFile(new URL("./timeline.ts", import.meta.url), "utf8");
    const built = [...source.matchAll(/\bkind: "([\w-]+)"/g)].map((match) => match[1] ?? "").sort();
    // A timeline builder that ships a new kind without a declaration renders
    // nothing in Paseo (the renderer is resolved by kind), which is the silent
    // half-work this module exists to stop.
    expect(built).toEqual(
      EMITTED_FRAMES.flatMap((contract) => (contract.kind === undefined ? [] : [contract.kind])).sort(),
    );
    expect(CONSUMED_FRAMES.every((contract) => contract.kind === undefined)).toBe(true);
  });

  it("registers a Paseo client renderer for every emitted plugin item kind", async () => {
    const source = await readFile(new URL("../../index.client.tsx", import.meta.url), "utf8");
    // The provider can emit an item, but Paseo only draws it when this plugin's
    // client entry registers addTimelineRenderer with the same kind + version.
    // Without this guard a new emitted kind silently becomes the "Plugin
    // timeline item unavailable." placeholder again.
    for (const contract of EMITTED_FRAMES) {
      if (contract.kind === undefined) continue;
      expect(source, contract.kind).toMatch(
        new RegExp(`addTimelineRenderer\\(\\{[^}]*kind: "${contract.kind}"[^}]*version: 1`),
      );
    }
  });

  it("tolerates a frame that grew a field, since only the declared ones are read", () => {
    const grown = { ...CARD, newFieldFromALaterHost: { nested: true } };
    expect(frameIssues(ACTION_CARD_ITEM_DATA, grown)).toEqual([]);
  });
});


describe("DSH 0.4.0-alpha.1 workspace/follow frame contracts", () => {
  it("accepts a baseline carrying environments alongside archivedSessionIds", () => {
    const baseline = {
      type: "baseline",
      value: {
        items: [],
        environments: [
          {
            environmentId: "env-default",
            resources: [{ kind: "dir", path: "/tmp" }],
            createdAt: "2026-12-23T00:00:00.000Z",
            updatedAt: "2026-12-23T00:00:00.000Z",
          },
        ],
        archivedSessionIds: ["session-archived"],
        pinnedSessionIds: [],
      },
    };
    expect(frameIssues(WORKSPACE_BASELINE_FRAME, baseline)).toEqual([]);
    const parsed = WORKSPACE_BASELINE_FRAME.parse(baseline) as {
      value: { archivedSessionIds: string[] };
    };
    expect(parsed.value.archivedSessionIds).toEqual(["session-archived"]);
  });

  it("keeps archivedSessionIds load-bearing on the baseline", () => {
    const missing = { type: "baseline", value: { environments: [] } };
    const issues = frameIssues(WORKSPACE_BASELINE_FRAME, missing);
    expect(issues.join("; ")).toContain("archivedSessionIds");
  });
});

describe("DSH 0.4.1-alpha.2 workspace/follow baseline capabilities", () => {
  it.each([true, false])(
    "accepts a baseline with capabilities.sessionDelete %s and parses archivedSessionIds",
    (sessionDelete) => {
      const baseline = {
        type: "baseline",
        value: {
          items: [],
          environments: [],
          archivedSessionIds: ["session-archived"],
          pinnedSessionIds: [],
          capabilities: { sessionDelete },
        },
      };
      expect(frameIssues(WORKSPACE_BASELINE_FRAME, baseline)).toEqual([]);
      const parsed = WORKSPACE_BASELINE_FRAME.parse(baseline) as {
        value: { archivedSessionIds: string[]; capabilities?: { sessionDelete?: boolean } };
      };
      expect(parsed.value.archivedSessionIds).toEqual(["session-archived"]);
      expect(parsed.value.capabilities?.sessionDelete).toBe(sessionDelete);
    },
  );

  it("keeps capabilities optional so a 0.4.1-alpha.1 baseline still parses", () => {
    const baseline = {
      type: "baseline",
      value: { archivedSessionIds: ["session-archived"] },
    };
    expect(frameIssues(WORKSPACE_BASELINE_FRAME, baseline)).toEqual([]);
    const parsed = WORKSPACE_BASELINE_FRAME.parse(baseline) as {
      value: { archivedSessionIds: string[]; capabilities?: unknown };
    };
    expect(parsed.value.archivedSessionIds).toEqual(["session-archived"]);
    expect(parsed.value.capabilities).toBeUndefined();
  });
});
