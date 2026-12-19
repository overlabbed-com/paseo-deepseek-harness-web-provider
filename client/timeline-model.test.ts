import { describe, expect, it } from "vitest";
import {
  attachmentDataUri,
  decisionIsOpen,
  decisionLabel,
  displaySize,
  forgeRow,
  formatDetailValue,
  primaryActionFor,
} from "./timeline-model.js";

describe("timeline renderers: model helpers", () => {
  it("maps a shipped action kind to its host verb and falls back to action + title", () => {
    expect(primaryActionFor({ action: "create_personalized_page", title: "Make a page" })).toEqual({
      verb: "create",
      label: "Create page",
    });
    expect(primaryActionFor({ action: "enable_official_plugin", title: "Plugin" })).toEqual({
      verb: "enable",
      label: "Enable",
    });
    expect(primaryActionFor({ action: "open-location", title: "Open the render" })).toEqual({
      verb: "open-location",
      label: "Open the render",
    });
    expect(primaryActionFor({ action: "open-location", title: "  " }).label).toBe("open-location");
  });

  it("switches the plugin primary button to approve when install scripts were blocked", () => {
    expect(
      primaryActionFor({
        action: "enable_official_plugin",
        title: "Plugin",
        decision: { phase: "failed", data: { pendingBuilds: ["sharp", "@scope/native"] } },
      }),
    ).toEqual({ verb: "approve", label: "Allow these scripts and retry" });
    // Failed without blocked scripts, an empty list, or another phase keeps enable.
    expect(
      primaryActionFor({
        action: "enable_official_plugin",
        title: "Plugin",
        decision: { phase: "failed", data: { errorCode: "operation-error" } },
      }),
    ).toEqual({ verb: "enable", label: "Enable" });
    expect(
      primaryActionFor({
        action: "enable_official_plugin",
        title: "Plugin",
        decision: { phase: "failed", data: { pendingBuilds: [] } },
      }).verb,
    ).toBe("enable");
    expect(
      primaryActionFor({
        action: "enable_official_plugin",
        title: "Plugin",
        decision: { phase: "enabled", data: { pendingBuilds: ["sharp"] } },
      }).verb,
    ).toBe("enable");
    expect(primaryActionFor({ action: "enable_official_plugin", title: "Plugin" })).toEqual({
      verb: "enable",
      label: "Enable",
    });
  });

  it("keeps actions open only while unstarted or in a retryable phase", () => {
    expect(decisionIsOpen(undefined)).toBe(true);
    for (const phase of ["failed", "unconfirmed", "cancelled", "interrupted"]) {
      expect(decisionIsOpen({ phase })).toBe(true);
    }
    for (const phase of ["done", "dismissed", "installed", "enabled", "creating"]) {
      expect(decisionIsOpen({ phase })).toBe(false);
    }
  });

  it("formats a recorded decision phase for the status line", () => {
    expect(decisionLabel(undefined)).toBeUndefined();
    expect(decisionLabel({ phase: "dismissed" })).toBe("Dismissed");
    expect(decisionLabel({ phase: "restart-required" })).toBe("Restart required");
  });

  it("stringifies detail values for the one-line summary", () => {
    expect(formatDetailValue("x")).toBe("x");
    expect(formatDetailValue(4)).toBe("4");
    expect(formatDetailValue(true)).toBe("true");
    expect(formatDetailValue(null)).toBe("");
    expect(formatDetailValue({ a: 1 })).toBe('{"a":1}');
  });

  it("fits an image inside the width cap while keeping its aspect ratio", () => {
    expect(displaySize({ width: 560, height: 308 }, 280)).toEqual({ width: 280, height: 154 });
    expect(displaySize({ width: 100, height: 50 }, 520)).toEqual({ width: 100, height: 50 });
    expect(displaySize({}, 280)).toEqual({ width: 280, height: 185 });
  });

  it("builds a base64 data URI from attachment bytes", () => {
    expect(attachmentDataUri("aGVsbG8=", "image/webp")).toBe("data:image/webp;base64,aGVsbG8=");
    expect(attachmentDataUri("aGVsbG8=", undefined)).toBe("data:image/png;base64,aGVsbG8=");
  });

  it("summarises a change-request binding and its fallback origin", () => {
    expect(
      forgeRow({
        recordType: "plugin:forge-session/binding",
        action: "track",
        url: "https://github.com/o/r/pull/1",
      }),
    ).toEqual({ title: "Change request tracked", url: "https://github.com/o/r/pull/1" });
    expect(
      forgeRow({
        recordType: "plugin:forge-session/binding",
        action: "reference",
        url: "https://github.com/o/r/pull/2",
      }),
    ).toEqual({ title: "Change request referenced", url: "https://github.com/o/r/pull/2" });
    expect(
      forgeRow({
        recordType: "plugin:forge-session/binding",
        origin: "created",
        url: "https://github.com/o/r/pull/3",
      }),
    ).toEqual({ title: "Change request tracked", url: "https://github.com/o/r/pull/3" });
    expect(forgeRow({ recordType: "plugin:forge-session/binding" })).toEqual({
      title: "Change request",
      detail: "No change request URL",
    });
  });

  it("summarises a worktree record and an unknown forge record", () => {
    expect(
      forgeRow({
        recordType: "plugin:client-ui-forge/worktree",
        action: "created",
        worktree: { branch: "fix/x", path: "/tmp/wt" },
      }),
    ).toEqual({ title: "Worktree created", detail: "fix/x · /tmp/wt" });
    expect(forgeRow({ recordType: "plugin:something/else" })).toEqual({
      title: "Forge record",
      detail: "plugin:something/else",
    });
    expect(forgeRow({ recordType: "plugin:something/else", url: "https://example.test/x" })).toEqual({
      title: "Forge record",
      detail: "plugin:something/else",
      url: "https://example.test/x",
    });
  });
});
