import { describe, expect, it } from "vitest";
import { deepDiff, diffSurfaces, reportMarkdown } from "./diff-surface.mjs";

/**
 * Diff-engine tests. The critical case is the required-list change: a release
 * that tightens a parameter schema without renaming anything must surface as
 * a CHANGED endpoint (and break the provider when the endpoint is a seam) —
 * a diff that only compared method names would miss it.
 */

const method = (overrides: Record<string, unknown> = {}) => ({
  service: "a",
  invocation: "direct",
  scope: { context: "agent", wire: "agentId" },
  parameters: [
    { name: "agent", source: "lookup", typeSymbol: "S#SessionId", jsonSchema: { type: "string" } },
  ],
  result: {
    typeSymbol: "a#View",
    jsonSchema: {
      type: "object",
      properties: { id: { type: "string" }, revision: { type: "number" } },
      required: ["id", "revision"],
      additionalProperties: true,
    },
  },
  description: "d",
  ...overrides,
});

const surface = (version: string, packages: Record<string, unknown>) => ({
  version,
  releaseDate: "2026-11-13T07:40:14.455Z",
  packages,
});

const BASE = surface("0.1", {
  "@deepseek-ai/dsh-a": {
    methods: { "a/list": method(), "a/clear": method() },
    events: [{ name: "a/changed", mode: "emit" }],
  },
  "@deepseek-ai/dsh-b": { methods: { "b/bye": method() }, events: [] },
});

const SEAMS = { methods: { "a/list": ["server/internal/x.ts"] }, events: {}, references: {} };

describe("deepDiff", () => {
  it("finds nested leaf changes with paths", () => {
    const d = deepDiff({ a: { b: [1, { c: 2 }] } }, { a: { b: [1, { c: 3 }] } });
    expect(d).toEqual([{ path: "a.b[1].c", before: 2, after: 3 }]);
  });

  it("detects array length changes", () => {
    expect(deepDiff({ r: ["id", "revision"] }, { r: ["id"] })).toEqual([
      { path: "r", before: 2, after: 1 },
    ]);
  });
});

describe("diffSurfaces — no change", () => {
  it("identical surfaces produce an empty verdict", () => {
    const v = diffSurfaces(BASE, BASE, SEAMS);
    expect(v.packages).toEqual({ added: [], removed: [] });
    expect(v.endpoints).toEqual({ added: [], removed: [], changed: [] });
    expect(v.events).toEqual({ added: [], removed: [], changed: [] });
    expect(v.breaking).toEqual([]);
  });
});

describe("diffSurfaces — added and removed", () => {
  it("flags added endpoints and packages", () => {
    const next = JSON.parse(JSON.stringify(BASE));
    (next.packages["@deepseek-ai/dsh-a"].methods as any)["a/new"] = method();
    next.packages["@deepseek-ai/dsh-c"] = { methods: { "c/x": method() }, events: [] };
    const v = diffSurfaces(BASE, next, SEAMS);
    expect(v.endpoints.added).toEqual([
      { package: "@deepseek-ai/dsh-a", method: "a/new" },
      { package: "@deepseek-ai/dsh-c", method: "c/x" },
    ]);
    expect(v.packages.added).toEqual(["@deepseek-ai/dsh-c"]);
    expect(v.breaking).toEqual([]);
  });

  it("flags a removed endpoint as breaking when it is a provider seam, otherwise not", () => {
    const next = JSON.parse(JSON.stringify(BASE));
    delete (next.packages["@deepseek-ai/dsh-a"].methods as any)["a/list"]; // seamed
    delete (next.packages["@deepseek-ai/dsh-b"].methods as any)["b/bye"]; // not seamed
    const v = diffSurfaces(BASE, next, SEAMS);
    expect(v.endpoints.removed).toEqual([
      { package: "@deepseek-ai/dsh-a", method: "a/list" },
      { package: "@deepseek-ai/dsh-b", method: "b/bye" },
    ]);
    expect(v.breaking).toEqual([{ name: "a/list", kind: "removed", packages: ["@deepseek-ai/dsh-a"] }]);
  });

  it("flags a removed package and a removed event", () => {
    const next = surface("0.2", { "@deepseek-ai/dsh-a": { methods: {}, events: [] } });
    const v = diffSurfaces(BASE, next, SEAMS);
    expect(v.packages.removed).toEqual(["@deepseek-ai/dsh-b"]);
    expect(v.events.removed).toEqual([{ package: "@deepseek-ai/dsh-a", event: "a/changed" }]);
  });
});

describe("diffSurfaces — changed (the cases a name-only diff would miss)", () => {
  it("a required-list tightening is a changed endpoint and breaking when seamed", () => {
    const next = JSON.parse(JSON.stringify(BASE));
    (next.packages["@deepseek-ai/dsh-a"].methods as any)["a/list"].result.jsonSchema.required = ["id"];
    const v = diffSurfaces(BASE, next, SEAMS);
    expect(v.endpoints.changed).toHaveLength(1);
    const paths = v.endpoints.changed[0].changes.map((c: any) => c.path);
    expect(paths).toContain("result.jsonSchema.required");
    expect(v.breaking).toEqual([
      { name: "a/list", kind: "changed", packages: ["@deepseek-ai/dsh-a"], changes: expect.any(Array) },
    ]);
  });

  it("a parameter source change is detected", () => {
    const next = JSON.parse(JSON.stringify(BASE));
    (next.packages["@deepseek-ai/dsh-a"].methods as any)["a/clear"].parameters[0].source = "json";
    const v = diffSurfaces(BASE, next, {});
    const paths = v.endpoints.changed[0].changes.map((c: any) => c.path);
    expect(paths).toContain("parameters[0].source");
    expect(v.breaking).toEqual([]); // a/clear is not a seam
  });

  it("a result typeSymbol change is detected", () => {
    const next = JSON.parse(JSON.stringify(BASE));
    (next.packages["@deepseek-ai/dsh-a"].methods as any)["a/list"].result.typeSymbol = "a#View2";
    const v = diffSurfaces(BASE, next, {});
    expect(v.endpoints.changed[0].changes.map((c: any) => c.path)).toContain("result.typeSymbol");
  });

  it("an event mode change is detected", () => {
    const next = JSON.parse(JSON.stringify(BASE));
    next.packages["@deepseek-ai/dsh-a"].events[0].mode = "broadcast";
    const v = diffSurfaces(BASE, next, {});
    expect(v.events.changed).toHaveLength(1);
    expect(v.events.changed[0].changes.map((c: any) => c.path)).toContain("mode");
  });

  it("a description-only change still counts as changed (honest surface text)", () => {
    const next = JSON.parse(JSON.stringify(BASE));
    (next.packages["@deepseek-ai/dsh-a"].methods as any)["a/list"].description = "new words";
    const v = diffSurfaces(BASE, next, {});
    expect(v.endpoints.changed).toHaveLength(1);
  });
});

describe("reportMarkdown", () => {
  it("renders counts, changed paths and the breaking section", () => {
    const next = JSON.parse(JSON.stringify(BASE));
    delete (next.packages["@deepseek-ai/dsh-a"].methods as any)["a/list"];
    const v = diffSurfaces(BASE, next, SEAMS);
    const md = reportMarkdown(v, { notes: ["counted from the release"] });
    expect(md).toContain("# DSH surface diff — 0.1 → 0.1");
    expect(md).toContain("Breaking (provider seams): 1");
    expect(md).toContain("`a/list`");
    expect(md).toContain("counted from the release");
  });

  it("flags a changed event as breaking when the provider consumes that event (finding 19)", () => {
    const prev = surface("0.1", {
      "@deepseek-ai/dsh-a": {
        methods: {},
        events: [{ name: "a/changed", mode: "emit" }],
      },
    });
    const next = surface("0.2", {
      "@deepseek-ai/dsh-a": {
        methods: {},
        events: [{ name: "a/changed", mode: "broadcast" }],
      },
    });
    const seams = {
      methods: {},
      events: { "a/changed": ["server/internal/session.ts"] },
      references: {},
    };
    const verdict = diffSurfaces(prev, next, seams);
    expect(verdict.events.changed).toHaveLength(1);
    expect(verdict.breaking).toContainEqual(
      expect.objectContaining({
        name: "a/changed",
        kind: "changed",
        packages: ["@deepseek-ai/dsh-a"],
      }),
    );
    expect(verdict.breaking).toHaveLength(1);
  });
});

describe("hostPackages diff (internal release versions)", () => {
  const surface = (hostPackages: Record<string, string> | undefined) => ({
    version: "0.2.2",
    releaseDate: null,
    ...(hostPackages ? { hostPackages } : {}),
    packages: {},
  });

  it("classifies added, removed and version-changed host packages", () => {
    const verdict = diffSurfaces(
      surface({ "@deepseek-ai/dsh-goal": "1.2.0", "@deepseek-ai/dsh-old": "0.9.0" }),
      surface({ "@deepseek-ai/dsh-goal": "1.3.0", "@deepseek-ai/dsh-new": "2.0.0" }),
    );
    expect(verdict.hostPackages).toEqual({
      added: [{ name: "@deepseek-ai/dsh-new", version: "2.0.0" }],
      removed: [{ name: "@deepseek-ai/dsh-old", version: "0.9.0" }],
      changed: [{ name: "@deepseek-ai/dsh-goal", from: "1.2.0", to: "1.3.0" }],
    });
  });

  it("omits the section when neither snapshot carries hostPackages", () => {
    const verdict = diffSurfaces(surface(undefined), surface(undefined));
    expect(verdict.hostPackages).toBeUndefined();
  });

  it("renders the internal versions section in the report", () => {
    const verdict = diffSurfaces(
      surface({ "@deepseek-ai/dsh-goal": "1.2.0" }),
      surface({ "@deepseek-ai/dsh-goal": "1.3.0" }),
    );
    const md = reportMarkdown(verdict, { notes: [] });
    expect(md).toContain("Internal package versions (host packages)");
    expect(md).toContain("1.2.0 → 1.3.0");
  });
});
