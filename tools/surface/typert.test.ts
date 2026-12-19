import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseObjectLiteral } from "./lib/jsobj.mjs";
import { parseTypertHost } from "./lib/typert.mjs";

/**
 * Parser tests on two fronts: a synthetic fixture (every shape the generator
 * emits, kept small) and the real 0.2.2-rc.2 dsh-goal typert.host.js captured
 * from an installed build at /tmp/asar-peek/typert.host.js (skipped when the
 * capture is absent, e.g. in CI). Negative cases prove the parser can fail:
 * a truncated source must throw, and mutating a required list must change
 * what the parser reads back.
 */

const fixture = readFileSync(new URL("./fixtures/synthetic-typert.host.js", import.meta.url), "utf8");
const REAL_CAPTURE = "/tmp/asar-peek/typert.host.js";

describe("typert parser — synthetic fixture", () => {
  const parsed = parseTypertHost(fixture);

  it("extracts the package name", () => {
    expect(parsed.package).toBe("@deepseek-ai/dsh-widget");
  });

  it("parses every method key", () => {
    expect(Object.keys(parsed.methods).sort()).toEqual(["widget/clear", "widget/list"]);
  });

  it("maps invocation kind, service and scope", () => {
    expect(parsed.methods["widget/list"].service).toBe("widget");
    expect(parsed.methods["widget/list"].invocation).toBe("direct");
    expect(parsed.methods["widget/list"].scope).toEqual({ context: "agent", wire: "agentId" });
    expect(parsed.methods["widget/clear"].invocation).toBe("stream");
    expect(parsed.methods["widget/clear"].scope).toEqual({ context: "session", wire: "sessionId" });
  });

  it("parses the single-line jsonSchema verbatim, including the required list", () => {
    expect(parsed.methods["widget/list"].result.jsonSchema).toEqual({
      type: "object",
      properties: {
        id: { type: "string", description: "Widget identity." },
        revision: { type: "number", description: "Positive revision." },
      },
      required: ["id", "revision"],
      additionalProperties: true,
    });
    expect(parsed.methods["widget/clear"].result.jsonSchema.required).toEqual(["id"]);
  });

  it("maps parameter name/source/typeSymbol from the codec object", () => {
    const p = parsed.methods["widget/clear"].parameters[0];
    expect(p).toEqual({
      name: "agent",
      source: "lookup",
      typeSymbol: "@deepseek-ai/dsh-session/types#SessionId",
      jsonSchema: { type: "string" },
    });
    expect(parsed.methods["widget/list"].parameters).toEqual([]);
  });

  it("survives apostrophes inside single-quoted strings", () => {
    expect(parsed.methods["widget/clear"].description).toContain("don't");
  });

  it("reads events from the TYPERT reflection dump, defaulting a missing mode", () => {
    expect(parsed.events).toEqual([
      { name: "widget/changed", mode: "emit" },
      { name: "widget/ticked", mode: null },
    ]);
  });
});

describe("typert parser — tolerance and failure", () => {
  it("tolerates absent methods and events sections", () => {
    const bare = "import { createTypertRemoteInfo } from 'x'\nconst $remote = createTypertRemoteInfo({ package: '@deepseek-ai/dsh-empty' })";
    const parsed = parseTypertHost(bare);
    expect(parsed.package).toBe("@deepseek-ai/dsh-empty");
    expect(parsed.methods).toEqual({});
    expect(parsed.events).toEqual([]);
  });

  it("throws on a truncated source with no remote block (a broken extraction must not parse to silence)", () => {
    expect(() => parseTypertHost("const x = 1\n// file cut off")).toThrow(/no createTypertRemoteInfo/);
  });

  it("the parser really reads jsonSchema: mutating a required list changes the result", () => {
    const withTwo = parseObjectLiteral('{a: {jsonSchema: {"required": ["id","revision"]}}}') as any;
    const withOne = parseObjectLiteral('{a: {jsonSchema: {"required": ["id"]}}}') as any;
    expect(withTwo.a.jsonSchema.required).toEqual(["id", "revision"]);
    expect(withOne.a.jsonSchema.required).toEqual(["id"]);
    expect(withOne.a.jsonSchema.required).not.toEqual(withTwo.a.jsonSchema.required);
  });

  it("unquoted keys, trailing commas and escaped quotes all parse", () => {
    const v = parseObjectLiteral("{ a: { b: 'it\\'s', c: [1, 2.5, true, null], d: identRef, }, }") as any;
    expect(v.a.b).toBe("it's");
    expect(v.a.c).toEqual([1, 2.5, true, null]);
    expect(v.a.d).toBe("identRef");
  });
});

describe("typert parser — real 0.2.2-rc.2 dsh-goal capture", () => {
  it.runIf(existsSync(REAL_CAPTURE))("parses the real build end-to-end", () => {
    const real = parseTypertHost(readFileSync(REAL_CAPTURE, "utf8"));
    expect(real.package).toBe("@deepseek-ai/dsh-goal");
    expect(Object.keys(real.methods).length).toBeGreaterThanOrEqual(7);
    const clear = real.methods["goals/clear"];
    expect(clear.service).toBe("goals");
    expect(clear.invocation).toBe("direct");
    expect(clear.scope).toEqual({ context: "agent", wire: "agentId" });
    expect(clear.result.jsonSchema.required).toEqual(["id", "revision"]);
    expect(clear.parameters.map((p: any) => p.source).sort()).toEqual(["json", "lookup"]);
    expect(real.events.map((e: any) => e.name)).toContain("goal/changed");
    expect(real.events.every((e: any) => e.mode === "emit")).toBe(true);
  });
});
