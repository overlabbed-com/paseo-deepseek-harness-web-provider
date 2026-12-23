import { describe, expect, it } from "vitest";
import {
  PLAN_MODE_ID,
  modesFromPresets,
  presetLabelFromHost,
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
