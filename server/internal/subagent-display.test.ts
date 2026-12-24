import { describe, expect, it } from "vitest";
import { resolveSubagentDisplayIdentity } from "./session.js";

describe("resolveSubagentDisplayIdentity", () => {
  it("uses the catalog task label and DSH child name for a normal child", () => {
    expect(
      resolveSubagentDisplayIdentity({
        catalogLabel: "Adversarial risk review of NOCA plan",
        catalogName: "risk-adversary",
        descriptorLabel: "Adversarial risk review of NOCA plan",
        snapshotTitle: null,
        childId: "session-child",
      }),
    ).toEqual({
      description: "Adversarial risk review of NOCA plan",
      title: "risk-adversary",
    });
  });

  it("keeps the task label over an auto-generated or inherited snapshot title", () => {
    expect(
      resolveSubagentDisplayIdentity({
        catalogLabel: "Clone Palo-MCP and collect metadata",
        catalogName: "researcher",
        descriptorLabel: "Clone Palo-MCP and collect metadata",
        snapshotTitle: "You are a sub thread",
        childId: "session-child",
      }),
    ).toEqual({
      description: "Clone Palo-MCP and collect metadata",
      title: "researcher",
    });
  });

  it("falls back to the child descriptor label when the catalog label is missing or blank", () => {
    for (const catalogLabel of [undefined, "", "  ", "new agent", "New Agent"]) {
      expect(
        resolveSubagentDisplayIdentity({
          ...(catalogLabel === undefined ? {} : { catalogLabel }),
          catalogName: "researcher",
          descriptorLabel: "Fieldwork",
          snapshotTitle: null,
          childId: "session-child",
        }),
      ).toEqual({ description: "Fieldwork", title: "researcher" });
    }
  });

  it("uses the snapshot title only after both durable task labels are unusable", () => {
    expect(
      resolveSubagentDisplayIdentity({
        catalogLabel: "new agent",
        catalogName: "agent-1",
        descriptorLabel: " ",
        snapshotTitle: "Inspect build output",
        childId: "session-child",
      }),
    ).toEqual({ description: "Inspect build output", title: "agent-1" });
  });

  it("uses the child name as the last human-readable primary and omits a duplicate title", () => {
    expect(
      resolveSubagentDisplayIdentity({
        catalogName: "agent-1",
        childId: "session-child",
      }),
    ).toEqual({ description: "agent-1" });
  });

  it("trims values and omits a title equal to the primary description", () => {
    expect(
      resolveSubagentDisplayIdentity({
        catalogLabel: "  Task  ",
        catalogName: "  same-role  ",
        descriptorLabel: "Task",
        snapshotTitle: "ignored",
        childId: "session-child",
      }),
    ).toEqual({ description: "Task", title: "same-role" });
    expect(
      resolveSubagentDisplayIdentity({
        catalogLabel: "  Task  ",
        catalogName: " Task ",
        childId: "session-child",
      }),
    ).toEqual({ description: "Task" });
  });

  it("falls back to the opaque child identifier when every human source is unusable", () => {
    expect(
      resolveSubagentDisplayIdentity({
        catalogLabel: "new agent",
        catalogName: "   ",
        descriptorLabel: "",
        snapshotTitle: "NEW AGENT",
        childId: "11111111-1111-4111-8111-111111111111",
      }),
    ).toEqual({ description: "11111111-1111-4111-8111-111111111111" });
  });
});
