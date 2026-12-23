import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DshError } from "./wire.js";
import {
  INBOUND_CONTRACT_MISSING,
  INBOUND_CONTRACT_PLUGIN_VERSION,
  INBOUND_HANDLED_COUNT,
  INBOUND_INVALID,
  INBOUND_VERBS,
  PASEO_DECLARED_VERBS,
  assertInbound,
  inboundContractReport,
  installedPluginVersion,
} from "./inbound.js";

/**
 * Conformance probe for the eighteen verbs Paseo's plugin SDK leaves undeclared
 * (nine schedule.*, nine terminal.*). For every one of them: a realistic
 * well-formed payload validates, and the same payload with its load-bearing
 * field renamed is refused by name instead of reaching the handler as
 * `undefined`.
 *
 * Where the payload shapes come from. Grounded, per group, in what this machine
 * actually runs:
 * - schedule.*: the live 0.3.0-rc.1 host's generated typert schemas —
 *   dsh-schedule lib/typert.host.js, schedule_create_parameter_0 (L264),
 *   schedule_edit_parameter_0 (L586), schedule_history_parameter_0 (L919),
 *   schedule_list_parameter_0 (L946), schedule_run_parameter_0 (L1215),
 *   schedule_view_parameter_0 (L1482). catalog, deleteInactive and
 *   deliveryLimits declare no parameter schema at all, which is exactly the set
 *   internal/schedules.ts forwards with no arguments.
 * - terminal.*: dsh-api-terminal-controller lib/typert.host.js —
 *   terminal_create_parameter_1 (L90-L96: id, cols, rows, optional shellPath),
 *   terminal_close_parameter_1 (L84: a string), terminal_rename_parameter_1/2
 *   (L160-L163: a string id then a string title), and a single string argument
 *   for list (L136), watch (L182), environment (L117) and shells (L174), none
 *   of which takes a request object.
 * - The provider's own wire tests send the same shapes today
 *   (server/provider.test.ts:2731-2745 and :2862-2869), read back from the host.
 *
 * Paseo's side could not be grounded: its ProviderInput union carries no
 * schedule or terminal case at all (dist/server/provider.d.ts L221-L278), which
 * is the reason this contract is provider-owned.
 */

interface Probe {
  verb: string;
  /** What a correct daemon sends: only the fields this verb consumes. */
  payload: Record<string, unknown>;
  /** The field the handler cannot do without. */
  loadBearing: string;
  /** What a drifting daemon would call it instead — the rename under test. */
  renamed: string;
}

const REQUESTED = "req-seam-1";
const SESSION = "s";

/** The nine schedule.* payloads. */
const SCHEDULE_PROBES: Probe[] = [
  { verb: "schedule.catalog", payload: { requestId: REQUESTED }, loadBearing: "requestId", renamed: "requestID" },
  { verb: "schedule.deleteInactive", payload: { requestId: REQUESTED }, loadBearing: "requestId", renamed: "requestID" },
  { verb: "schedule.deliveryLimits", payload: { requestId: REQUESTED }, loadBearing: "requestId", renamed: "requestID" },
  {
    verb: "schedule.create",
    payload: {
      requestId: REQUESTED,
      request: {
        title: "Nightly sweep",
        prompt: "Summarize today's incidents",
        timing: { kind: "after", after_seconds: 60 },
      },
    },
    loadBearing: "request",
    renamed: "params",
  },
  {
    verb: "schedule.edit",
    payload: { requestId: REQUESTED, request: { id: "sched-1", action: "update", patch: { active: true } } },
    loadBearing: "request",
    renamed: "params",
  },
  {
    verb: "schedule.history",
    payload: { requestId: REQUESTED, request: { id: "sched-1", limit: 50 } },
    loadBearing: "request",
    renamed: "params",
  },
  {
    verb: "schedule.list",
    payload: { requestId: REQUESTED, request: { active: true, limit: 20 } },
    loadBearing: "request",
    renamed: "params",
  },
  { verb: "schedule.run", payload: { requestId: REQUESTED, request: { id: "sched-1" } }, loadBearing: "request", renamed: "params" },
  { verb: "schedule.view", payload: { requestId: REQUESTED, request: { id: "sched-1" } }, loadBearing: "request", renamed: "params" },
];

/** The nine terminal.* payloads. */
const TERMINAL_PROBES: Probe[] = [
  {
    verb: "terminal.create",
    payload: { requestId: REQUESTED, sessionId: SESSION, request: { id: "t-1", cols: 100, rows: 30 } },
    loadBearing: "request",
    renamed: "params",
  },
  {
    verb: "terminal.close",
    payload: { requestId: REQUESTED, sessionId: SESSION, request: { id: "t-1" } },
    loadBearing: "request.id",
    renamed: "terminalId",
  },
  {
    verb: "terminal.rename",
    payload: { requestId: REQUESTED, sessionId: SESSION, request: { id: "t-1", title: "Build logs" } },
    loadBearing: "request.title",
    renamed: "name",
  },
  ...["terminal.environment", "terminal.list", "terminal.shells", "terminal.watch", "terminal.attach", "terminal.retain"].map(
    (verb): Probe => ({
      verb,
      payload: { requestId: REQUESTED, sessionId: SESSION },
      loadBearing: "sessionId",
      renamed: "paseoSessionId",
    }),
  ),
];

const PROBES = [...SCHEDULE_PROBES, ...TERMINAL_PROBES];

/** The payload with `path` renamed to `to` — what a drifting daemon would send. */
function renamed(payload: Record<string, unknown>, path: string, to: string): Record<string, unknown> {
  const copy = structuredClone(payload);
  const parts = path.split(".");
  const leaf = parts.at(-1) ?? path;
  const holder = (parts.length === 1 ? copy : (copy[parts[0] ?? ""] as Record<string, unknown>)) ?? {};
  holder[to] = holder[leaf];
  delete holder[leaf];
  return copy;
}

/** The verb input a daemon sends: the payload plus its own verb string. */
function inputOf(
  probe: Probe,
  payload: Record<string, unknown> = probe.payload,
): { type: string } & Record<string, unknown> {
  return { type: probe.verb, ...payload };
}

/** The refusal for a payload, or a failure if it was accepted. */
function refusal(payload: { type: string } & Record<string, unknown>): DshError {
  try {
    assertInbound(payload);
  } catch (error) {
    if (error instanceof DshError) return error;
    throw error;
  }
  throw new Error(`${String(payload.type)} was accepted: the contract did not fire`);
}

describe("assertInbound: the eighteen verbs Paseo's SDK does not declare", () => {
  it.each(PROBES)("$verb: a well-formed payload validates and is passed through untouched", (probe) => {
    const before = JSON.stringify(probe.payload);
    expect(() => assertInbound(inputOf(probe))).not.toThrow();
    // Validation must never rewrite the payload the handler reads.
    expect(JSON.stringify(probe.payload)).toBe(before);
  });

  it.each(PROBES)("$verb: the same payload with $loadBearing renamed fails naming the field", (probe) => {
    const error = refusal(inputOf(probe, renamed(probe.payload, probe.loadBearing, probe.renamed)));
    expect(error.code).toBe(INBOUND_INVALID);
    // Paseo sees only the message and the code, so the message is the contract.
    expect(error.message).toContain(probe.verb);
    expect(error.message).toContain(probe.loadBearing);
  });

  it("declares exactly the verbs dispatch() routes", async () => {
    expect(INBOUND_VERBS).toHaveLength(18);
    const source = await readFile(new URL("../provider.ts", import.meta.url), "utf8");
    const routed = [...source.matchAll(/case ["']((?:schedule|terminal)\.[\w.]+)["']:/g)]
      .map((match) => match[1] ?? "")
      .sort();
    // A case label added without a contract (or the reverse) fails here, which
    // is the drift this module exists to make visible.
    expect(routed).toEqual([...INBOUND_VERBS]);
  });

  it("fails closed on a verb routed without a declared contract", () => {
    // terminal/handBack is a real host method with no Paseo verb and no
    // contract; an undeclared one must never pass through unvalidated.
    const error = refusal({ type: "terminal.handBack", requestId: REQUESTED, sessionId: SESSION });
    expect(error.code).toBe(INBOUND_CONTRACT_MISSING);
    expect(error.message).toContain("terminal.handBack");
  });

  it("refuses a request that is null or an array, not just an absent one", () => {
    for (const request of [null, [], "id=t-1"]) {
      const error = refusal({ type: "schedule.view", requestId: REQUESTED, request });
      expect(error.code, String(request)).toBe(INBOUND_INVALID);
      expect(error.message).toContain("request");
    }
  });

  it("does not narrow a payload that already worked: unknown fields are tolerated", () => {
    // Paseo adds fields across plugin minor versions and the host grows
    // parameters; neither may become a seam refusal.
    expect(() =>
      assertInbound({
        type: "terminal.rename",
        requestId: REQUESTED,
        sessionId: SESSION,
        request: { id: "t-1", title: "Build logs", origin: "user" },
        somethingNew: { nested: true },
      }),
    ).not.toThrow();
    // schedule.catalog consumes no request, so one may ride along unread.
    expect(() =>
      assertInbound({ type: "schedule.catalog", requestId: REQUESTED, request: { anything: 1 } }),
    ).not.toThrow();
  });

  it("enforces every declared required field, so the documented table cannot drift from the schema", async () => {
    const { INBOUND_CONTRACTS } = await import("./inbound.js");
    for (const [verb, contract] of INBOUND_CONTRACTS) {
      const probe = PROBES.find((entry) => entry.verb === verb);
      if (probe === undefined) throw new Error(`no probe payload for ${verb}`);
      const payload = probe.payload;
      for (const field of contract.fields.filter((entry) => entry.required)) {
        const parts = field.path.split(".");
        const stripped = structuredClone(payload);
        const holder = (parts.length === 1 ? stripped : (stripped[parts[0] ?? ""] as Record<string, unknown>)) ?? {};
        delete holder[parts.at(-1) ?? field.path];
        const error = refusal(inputOf(probe, stripped));
        expect(error.code, `${verb} ${field.path}`).toBe(INBOUND_INVALID);
        expect(error.message, `${verb} ${field.path}`).toContain(field.path);
      }
    }
  });
});

/**
 * PC-17: the boot-time assertion. The provider states the inbound contract it
 * speaks when its host comes up, so a Paseo release that renames a verb or a
 * field arrives as one line instead of as a half-working feature.
 *
 * The count cannot be a literal that drifts: it is derived from the two
 * declarations, and the last test parses the case labels out of provider.ts to
 * prove the declarations and dispatch() still agree.
 */
describe("inboundContractReport: the contract the provider asserts at boot (PC-17)", () => {
  it("is exactly one line in the [dsh-web] style, and states counts plus version", () => {
    const report = inboundContractReport(INBOUND_CONTRACT_PLUGIN_VERSION);
    expect(report.level).toBe("info");
    expect(report.line).toBe(
      "[dsh-web] inbound contract: 31 verbs — 13 declared by @getpaseo/plugin, " +
        "18 provider-owned; written against @getpaseo/plugin 0.22.4",
    );
    expect(report.line.split("\n")).toHaveLength(1);
    // The same numbers the declarations carry, so the literal above cannot be
    // left behind by an edit to either list.
    expect(INBOUND_HANDLED_COUNT).toBe(31);
    expect(PASEO_DECLARED_VERBS).toHaveLength(13);
    expect(INBOUND_VERBS).toHaveLength(18);
  });

  it("warns, naming both versions, when the installed one differs", () => {
    const report = inboundContractReport("0.17.0");
    expect(report.level).toBe("warn");
    expect(report.line).toContain(`written against @getpaseo/plugin ${INBOUND_CONTRACT_PLUGIN_VERSION}`);
    expect(report.line).toContain("but 0.17.0 is installed");
    expect(report.line).not.toContain("stack");
    expect(report.line.split("\n")).toHaveLength(1);
  });

  it("says the version could not be read instead of failing the boot", () => {
    const report = inboundContractReport(null);
    // A drift check that cannot run is the state the line exists to expose, so it
    // warns too — but it is still one line and still no throw.
    expect(report.level).toBe("warn");
    expect(report.line).toContain("could not be read");
  });

  it("reads the installed @getpaseo/plugin version from its own package.json", async () => {
    const installed = installedPluginVersion();
    const manifest = JSON.parse(
      await readFile(new URL("../../node_modules/@getpaseo/plugin/package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    expect(installed).toBe(manifest.version);
    // And the default report is the one the host prints: no explicit argument.
    expect(inboundContractReport().line).toContain(
      `@getpaseo/plugin ${INBOUND_CONTRACT_PLUGIN_VERSION}`,
    );
  });

  it("counts every verb dispatch() routes, nested and underscored labels included", async () => {
    const source = await readFile(new URL("../provider.ts", import.meta.url), "utf8");
    // Deliberately not anchored on indentation or on a [a-z.]+ charset: one label
    // (`session.can_stop_runtime`, provider.ts:755) sits a level deeper than its
    // neighbours and one verb carries underscores, so a tidier pattern undercounts
    // by one and silently drops a verb instead of failing here.
    const routed = [...source.matchAll(/\bcase "([a-zA-Z_.]+)":/g)]
      .map((match) => match[1] ?? "")
      .sort();
    expect(routed).toHaveLength(31);
    expect(routed).toContain("session.can_stop_runtime");
    expect(routed).toEqual([...PASEO_DECLARED_VERBS, ...INBOUND_VERBS].sort());
    expect(INBOUND_HANDLED_COUNT).toBe(routed.length);
  });
});
