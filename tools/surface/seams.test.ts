import { describe, expect, it } from "vitest";
import { scanSeams } from "./lib/seams.mjs";

/**
 * Seams-scanner tests on synthetic sources exercising every measured call
 * pattern (wire call/open, session event case labels, dynamic dispatch,
 * error codes, MIME types). The critical negative: a MIME type or an error
 * code must never be classified as a method the provider invokes.
 */

const src = (name: string, body: string) => ({ file: name, content: body });

describe("scanSeams", () => {
  const sources = [
    src(
      "server/internal/a.ts",
      [
        "const r1 = await wire.call('goals/clear', args);",
        "const h = wire.open('session/follow', args, sink);",
        "const ev = wire.open('$events', {}, sink);",
        "const ack = await wire.call('$events/result', args);",
        "switch (event.type) {",
        "  case 'goal/change':",
        "    break;",
        "  case 'plan/mode':",
        "    break;",
        "  case 'agent-preset/selected':",
        "    break;",
        "}",
        "if (result.error.code === 'gateway/method-unavailable') return;",
        "const type = 'text/plain';",
        "const img = 'image/png';",
        "this.feedbackCall(requestId, 'sessionFeedback/record', args);",
      ].join("\n"),
    ),
    src("server/internal/b.ts", "const r = await wire.call('goals/clear', args); // same method, second file"),
    src("server/internal/a.test.ts", "const r = wire.call('test/only', args);"), // tests excluded by the collector
  ];

  const seams = scanSeams(sources);

  it("classifies call/open literals as methods", () => {
    expect(seams.methods["goals/clear"]).toEqual(["server/internal/a.ts", "server/internal/b.ts"]);
    expect(seams.methods["session/follow"]).toEqual(["server/internal/a.ts"]);
    // `$`-prefixed gateway routes are real edges and must be monitored too.
    expect(seams.methods["$events"]).toEqual(["server/internal/a.ts"]);
    expect(seams.methods["$events/result"]).toEqual(["server/internal/a.ts"]);
    expect(Object.keys(seams.methods).sort()).toEqual([
      "$events",
      "$events/result",
      "goals/clear",
      "session/follow",
    ]);
  });

  it("classifies case labels as events", () => {
    expect(Object.keys(seams.events).sort()).toEqual([
      "agent-preset/selected",
      "goal/change",
      "plan/mode",
    ]);
  });

  it("keeps dynamic dispatch and error codes as references, never as methods", () => {
    expect(seams.references["sessionFeedback/record"]).toEqual(["server/internal/a.ts"]);
    expect(seams.references["gateway/method-unavailable"]).toEqual(["server/internal/a.ts"]);
    expect(seams.methods["sessionFeedback/record"]).toBeUndefined();
    expect(seams.methods["gateway/method-unavailable"]).toBeUndefined();
  });

  it("never classifies MIME types as surface identifiers", () => {
    expect(seams.references["text/plain"]).toBeUndefined();
    expect(seams.references["image/png"]).toBeUndefined();
    expect(seams.methods["text/plain"]).toBeUndefined();
  });

  it("is deterministic: names and file lists come back sorted", () => {
    const again = scanSeams([...sources].reverse());
    expect(again).toEqual(seams);
  });
});
