import { describe, expect, it } from "vitest";
import {
  PLAN_MODE_ID,
  modesFromPresets,
  presetLabelFromHost,
  presetRosterFromHost,
  presetsFromHost,
} from "./catalog.js";

describe("agentPresets/label fallback helpers", () => {
  it("builds a mode entry from a returned label and ignores malformed/null answers", () => {
    expect(presetLabelFromHost("hidden-role", {
      id: "hidden-role",
      name: "Hidden Role",
      description: "A recorded but filtered preset",
    })).toEqual({
      id: "hidden-role",
      label: "Hidden Role",
      description: "A recorded but filtered preset",
      isDefault: false,
    });
    expect(presetLabelFromHost("hidden-role", { id: "hidden-role" })).toEqual({
      id: "hidden-role",
      label: "hidden-role",
      isDefault: false,
    });
    expect(presetLabelFromHost("hidden-role", null)).toBeUndefined();
    expect(presetLabelFromHost("hidden-role", "nope")).toBeUndefined();
    expect(presetLabelFromHost("hidden-role", ["nope"])).toBeUndefined();
  });

  it("keeps a recorded preset absent from the roster as the current mode with its label", () => {
    const roster = presetsFromHost({
      presets: [{ id: "standard", isDefault: true, name: "Standard" }],
    });
    const { modes, mode } = modesFromPresets(roster, "hidden-role", {
      id: "hidden-role",
      label: "Hidden Role",
      description: "Recorded preset",
      isDefault: false,
    });
    expect(mode).toBe("hidden-role");
    expect(modes.map((entry) => entry.id)).toEqual(["standard", "hidden-role", PLAN_MODE_ID]);
    expect(modes.find((entry) => entry.id === "hidden-role")).toEqual({
      id: "hidden-role",
      label: "Hidden Role",
      description: "Recorded preset",
    });
  });

  it("uses the recorded id as the fallback label when no label metadata is available", () => {
    const roster = presetsFromHost({
      presets: [{ id: "standard", isDefault: true }],
    });
    const { modes, mode } = modesFromPresets(roster, "custom-role", {
      id: "custom-role",
      label: "custom-role",
      isDefault: false,
    });
    expect(mode).toBe("custom-role");
    expect(modes.find((entry) => entry.id === "custom-role")).toEqual({
      id: "custom-role",
      label: "custom-role",
    });
  });

  it("keeps the default-roster behavior when the recorded preset is listed", () => {
    const roster = presetsFromHost({
      presets: [
        { id: "standard", isDefault: true, name: "Standard" },
        { id: "ptc", name: "PTC" },
        { id: "broken-one", isDefault: false, broken: "cannot compose" },
      ],
    });
    expect(roster.map((entry) => entry.id)).toEqual(["standard", "ptc"]);
    const selected = modesFromPresets(roster, "ptc");
    expect(selected.mode).toBe("ptc");
    expect(selected.modes.map((entry) => entry.id)).toEqual(["standard", "ptc", PLAN_MODE_ID]);
    const defaulted = modesFromPresets(roster, undefined);
    expect(defaulted.mode).toBe("standard");
  });
});

describe("presetsFromHost", () => {
  it("uses DSH 0.4.1's client locale labels for built-ins without a published name", () => {
    const presets = presetsFromHost({
      presets: [
        { id: "standard", isDefault: true },
        { id: "chat" },
        { id: "ptc" },
        { id: "minimal" },
      ],
    });
    expect(presets.map((entry) => entry.id)).toEqual(["standard", "chat", "ptc", "minimal"]);
    expect(presets.map((entry) => entry.label)).toEqual([
      "Legacy mode",
      "Chat mode",
      "Agent Mode",
      "Minimal mode",
    ]);
    expect(presets[0]?.isDefault).toBe(true);
    expect(presets.slice(1).every((entry) => !entry.isDefault)).toBe(true);
  });

  it("prefers a host-published name and description over the built-in label map", () => {
    const presets = presetsFromHost({
      presets: [
        { id: "ptc", isDefault: true, name: "PTC" },
        { id: "standard", name: "My Legacy", description: "Host copy" },
      ],
    });
    expect(presets).toEqual([
      { id: "ptc", label: "PTC", isDefault: true },
      { id: "standard", label: "My Legacy", description: "Host copy", isDefault: false },
    ]);
  });

  it("filters broken rows and malformed entries, using the id for unknown presets", () => {
    const presets = presetsFromHost({
      presets: [
        null,
        "not-a-row",
        { name: "missing id" },
        { id: "" },
        { id: 7, isDefault: true },
        { id: "dsh-ops", description: "" },
        { id: "broken-one", isDefault: false, broken: "cannot compose" },
        { id: "ptc", isDefault: true, broken: "" },
      ],
    });
    expect(presets).toEqual([
      { id: "dsh-ops", label: "dsh-ops", isDefault: false },
      { id: "ptc", label: "Agent Mode", isDefault: true },
    ]);
  });

  it("returns an empty list for hosts without a usable roster", () => {
    expect(presetsFromHost(null)).toEqual([]);
    expect(presetsFromHost("nope")).toEqual([]);
    expect(presetsFromHost({})).toEqual([]);
    expect(presetsFromHost({ presets: "nope" })).toEqual([]);
  });
});

describe("presetRosterFromHost", () => {
  it("parses offered presets, unavailable same-id and alias entries, and Legacy metadata", () => {
    const roster = presetRosterFromHost({
      presets: [{ id: "ptc", isDefault: true }],
      unavailable: {
        standard: { id: "standard" },
        cordis: { id: "standard" },
        hidden: { id: "hidden-role", name: "Hidden Role", description: "Recorded preset" },
      },
      legacyIds: ["standard", "cordis"],
      legacyEnabled: false,
    });
    expect(roster.presets).toEqual([{ id: "ptc", label: "Agent Mode", isDefault: true }]);
    expect(roster.unavailable).toEqual({
      standard: { id: "standard", label: "Legacy mode", isDefault: false },
      cordis: { id: "standard", label: "Legacy mode", isDefault: false },
      hidden: {
        id: "hidden-role",
        label: "Hidden Role",
        description: "Recorded preset",
        isDefault: false,
      },
    });
    expect(roster.legacyIds).toEqual(["standard", "cordis"]);
    expect(roster.legacyEnabled).toBe(false);
  });

  it("normalizes a roster without unavailable or Legacy fields", () => {
    const roster = presetRosterFromHost({
      presets: [{ id: "standard", isDefault: true }],
    });
    expect(roster).toEqual({
      presets: [{ id: "standard", label: "Legacy mode", isDefault: true }],
      unavailable: {},
      legacyIds: [],
    });
    expect("legacyEnabled" in roster).toBe(false);
    expect(presetRosterFromHost({})).toEqual({ presets: [], unavailable: {}, legacyIds: [] });
    expect(presetRosterFromHost(null)).toEqual({ presets: [], unavailable: {}, legacyIds: [] });
  });

  it("parses legacyIds strings and legacyEnabled booleans, ignoring malformed values", () => {
    const enabled = presetRosterFromHost({
      legacyIds: ["standard", "", 12, null, "cordis"],
      legacyEnabled: true,
    });
    expect(enabled.legacyIds).toEqual(["standard", "cordis"]);
    expect(enabled.legacyEnabled).toBe(true);
    const malformed = presetRosterFromHost({
      legacyIds: "standard",
      legacyEnabled: "yes",
    });
    expect(malformed.legacyIds).toEqual([]);
    expect("legacyEnabled" in malformed).toBe(false);
  });

  it("ignores malformed unavailable entries and uses the recorded key when id is missing", () => {
    const roster = presetRosterFromHost({
      unavailable: {
        "": { id: "empty-key" },
        broken: "not-a-record",
        list: [],
        missing: null,
        alias: { id: 7, name: "Alias Name" },
        unnamed: {},
      },
      legacyIds: 12,
    });
    expect(roster.unavailable).toEqual({
      alias: { id: "alias", label: "Alias Name", isDefault: false },
      unnamed: { id: "unnamed", label: "unnamed", isDefault: false },
    });
    expect(roster.legacyIds).toEqual([]);
    expect(presetRosterFromHost({ unavailable: "nope" }).unavailable).toEqual({});
  });
});

describe("presetLabelFromHost effective ids", () => {
  it("returns the effective id and built-in label when raw.id differs from the recorded id", () => {
    expect(presetLabelFromHost("cordis", { id: "standard", description: "Legacy copy" })).toEqual({
      id: "standard",
      label: "Legacy mode",
      description: "Legacy copy",
      isDefault: false,
    });
    expect(presetLabelFromHost("cordis", { id: "standard", name: "Host Named" })).toEqual({
      id: "standard",
      label: "Host Named",
      isDefault: false,
    });
  });

  it("prefers raw.id over the passed id and ignores a malformed raw.id", () => {
    expect(presetLabelFromHost("recorded-id", { id: "effective-id", name: "Effective" })).toEqual({
      id: "effective-id",
      label: "Effective",
      isDefault: false,
    });
    expect(presetLabelFromHost("standard", { id: 42 })).toEqual({
      id: "standard",
      label: "Legacy mode",
      isDefault: false,
    });
    expect(presetLabelFromHost("custom-role", { id: "" })).toEqual({
      id: "custom-role",
      label: "custom-role",
      isDefault: false,
    });
  });

  it("falls back to the requested id when raw.id is absent and labels built-ins", () => {
    expect(presetLabelFromHost("standard", {})).toEqual({
      id: "standard",
      label: "Legacy mode",
      isDefault: false,
    });
    expect(presetLabelFromHost("custom-role", { name: "Custom Role" })).toEqual({
      id: "custom-role",
      label: "Custom Role",
      isDefault: false,
    });
    expect(presetLabelFromHost("custom-role", {})).toEqual({
      id: "custom-role",
      label: "custom-role",
      isDefault: false,
    });
  });

  it("does not resurrect a separate Creator label for the cordis alias", () => {
    expect(presetLabelFromHost("cordis", { id: "standard" })).toEqual({
      id: "standard",
      label: "Legacy mode",
      isDefault: false,
    });
    expect(presetLabelFromHost("cordis", { id: "cordis" })).toEqual({
      id: "cordis",
      label: "cordis",
      isDefault: false,
    });
    expect(presetsFromHost({ presets: [{ id: "cordis" }] })).toEqual([
      { id: "cordis", label: "cordis", isDefault: false },
    ]);
  });

  it("ignores malformed names and descriptions on an otherwise valid answer", () => {
    expect(presetLabelFromHost("ptc", { id: "ptc", name: "   ", description: 5 })).toEqual({
      id: "ptc",
      label: "Agent Mode",
      isDefault: false,
    });
    expect(
      presetLabelFromHost("cordis", { id: "standard", name: "  Named  ", description: "  Copy  " }),
    ).toEqual({
      id: "standard",
      label: "Named",
      description: "Copy",
      isDefault: false,
    });
  });
});

describe("modesFromPresets with effective ids", () => {
  it("matches a fallback entry by its effective id without pulling in unavailable entries", () => {
    const roster = presetRosterFromHost({
      presets: [{ id: "ptc", isDefault: true }],
      unavailable: { cordis: { id: "standard" } },
    });
    const fallback = presetLabelFromHost("cordis", { id: "standard" });
    expect(fallback).toBeDefined();
    const { modes, mode } = modesFromPresets(roster.presets, "standard", fallback);
    expect(mode).toBe("standard");
    expect(modes.map((entry) => entry.id)).toEqual(["ptc", "standard", PLAN_MODE_ID]);
    expect(modes.find((entry) => entry.id === "standard")).toEqual({
      id: "standard",
      label: "Legacy mode",
    });
  });
});
