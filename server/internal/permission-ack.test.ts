import { describe, expect, it } from "vitest";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import {
  KNOWN_GATED_PRESETS,
  acknowledgementFor,
  buildPermissionAcknowledgementRequest,
  permissionNeedsAcknowledgement,
  type PermissionOption,
} from "./permission-ack.js";

const AUTO: PermissionOption = { value: "auto", name: "Auto" };
const FULL_ACCESS: PermissionOption = { value: "danger-full-access", name: "Full access" };

describe("permissionNeedsAcknowledgement", () => {
  it("gates a preset the host flag marks as requiring confirmation", () => {
    expect(
      permissionNeedsAcknowledgement({
        value: "custom-risk",
        requiresConfirmation: true,
      }),
    ).toBe(true);
  });

  it("gates the known risky presets even when the host omits the flag", () => {
    expect(KNOWN_GATED_PRESETS.has("auto")).toBe(true);
    expect(KNOWN_GATED_PRESETS.has("danger-full-access")).toBe(true);
    expect(permissionNeedsAcknowledgement(AUTO)).toBe(true);
    expect(permissionNeedsAcknowledgement(FULL_ACCESS)).toBe(true);
  });

  it("leaves a safe preset ungated", () => {
    expect(permissionNeedsAcknowledgement({ value: "workspace-write" })).toBe(false);
    expect(permissionNeedsAcknowledgement({ value: "read-only" })).toBe(false);
    expect(
      permissionNeedsAcknowledgement({ value: "workspace-write", requiresConfirmation: undefined }),
    ).toBe(false);
  });
});

describe("acknowledgementFor", () => {
  it("ports DSH's Auto warning with its risk and token-cost wording", () => {
    const copy = acknowledgementFor(AUTO);
    expect(copy.title).toBe("Enable Auto permission (experimental)?");
    expect(copy.title.trim()).not.toBe("");
    expect(copy.description.trim()).not.toBe("");
    // DSH `auto.confirm.description`: model commands run without a prompt and a
    // separate reviewer can still miss unsafe actions.
    expect(copy.description).toContain("run without asking for your confirmation");
    expect(copy.description).toContain("a separate model reviews them first");
    expect(copy.description).toContain("Automated review isn’t foolproof");
    // DSH `auto.confirm.cost`: the static cost warning is kept.
    expect(copy.description).toContain("30–40% in token costs");
    // The interactive reviewer/settings controls are replaced by a pointer to DSH.
    expect(copy.description).toContain("Reviewer model and Auto mode settings remain in DSH.");
    expect(copy.allowLabel).toBe("I understand the risks — enable Auto");
    expect(copy.denyLabel).toBe("Cancel");
  });

  it("ports DSH's current-session Full access warning", () => {
    const copy = acknowledgementFor(FULL_ACCESS);
    expect(copy.title).toBe("Enable Full access?");
    expect(copy.description.trim()).not.toBe("");
    expect(copy.description).toContain(
      "With Full access enabled, all commands from the model run directly without asking for your confirmation, including dangerous ones.",
    );
    expect(copy.description).toContain("Enable with caution");
    expect(copy.description).toContain("potential consequences");
    // The settings-default copy's "When set as the default ... in new sessions"
    // framing must not leak onto a live-session selection card.
    expect(copy.description).not.toContain("When set as the default");
    expect(copy.description).not.toContain("new sessions");
    expect(copy.allowLabel).toBe("I understand the risks — enable Full access");
    expect(copy.denyLabel).toBe("Cancel");
  });

  it("builds generic copy from the host name and description for another flagged preset", () => {
    const copy = acknowledgementFor({
      value: "team-lead",
      name: "Team Lead",
      description: "Runs every command as the current user.",
      requiresConfirmation: true,
    });
    expect(copy.title).toBe("Enable Team Lead permission?");
    expect(copy.description).toContain("Runs every command as the current user.");
    expect(copy.description).toContain("DSH requires an explicit risk acknowledgement");
    expect(copy.description).toContain("sandbox and approval rules");
    expect(copy.description).toContain("fewer prompts");
    expect(copy.allowLabel).toBe("I understand the risks — enable Team Lead");
    expect(copy.denyLabel).toBe("Cancel");
  });

  it("uses the generic risk sentence alone when the host supplies no description", () => {
    const copy = acknowledgementFor({ value: "unknown-risk", name: "Unnamed Risk" });
    expect(copy.title).toBe("Enable Unnamed Risk permission?");
    expect(copy.description).toBe(
      "DSH requires an explicit risk acknowledgement because this preset changes sandbox and approval rules and may let the agent act with fewer prompts.",
    );
    expect(copy.allowLabel).toBe("I understand the risks — enable Unnamed Risk");
  });

  it("falls back to the preset id when the host name is blank", () => {
    const copy = acknowledgementFor({ value: "mystery", name: "   " });
    expect(copy.title).toBe("Enable mystery permission?");
    expect(copy.allowLabel).toBe("I understand the risks — enable mystery");
  });

  it("keeps the ported copy plain text with no markdown links or HTML", () => {
    const options: PermissionOption[] = [
      AUTO,
      FULL_ACCESS,
      {
        value: "custom",
        name: "Custom",
        description: "Runs every command as the current user.",
        requiresConfirmation: true,
      },
    ];
    for (const option of options) {
      const copy = acknowledgementFor(option);
      expect(copy.title).not.toMatch(/\[[^\]]*\]\([^)]*\)|<[^>]+>/);
      expect(copy.description).not.toMatch(/\[[^\]]*\]\([^)]*\)|<[^>]+>/);
      expect(copy.description).not.toContain("http://");
      expect(copy.description).not.toContain("https://");
    }
  });
});

describe("buildPermissionAcknowledgementRequest", () => {
  it("emits a Paseo mode permission card with allow and cancel actions", () => {
    const request = buildPermissionAcknowledgementRequest(AUTO, "dsh-permission-auto-1");
    const copy = acknowledgementFor(AUTO);
    expect(request).toEqual({
      id: "dsh-permission-auto-1",
      name: "permission-preset",
      kind: "mode",
      title: copy.title,
      description: copy.description,
      actions: [
        {
          id: "allow",
          label: "I understand the risks — enable Auto",
          behavior: "allow",
          variant: "primary",
        },
        { id: "cancel", label: "Cancel", behavior: "deny", variant: "danger" },
      ],
      metadata: { permissionPreset: "auto" },
    });
  });

  it("echoes each distinct request id and carries the option value in metadata", () => {
    const first = buildPermissionAcknowledgementRequest(FULL_ACCESS, "dsh-permission-full-1");
    const second = buildPermissionAcknowledgementRequest(FULL_ACCESS, "dsh-permission-full-2");
    expect(first.id).toBe("dsh-permission-full-1");
    expect(second.id).toBe("dsh-permission-full-2");
    expect(first.id).not.toBe(second.id);
    expect(first.metadata).toEqual({ permissionPreset: "danger-full-access" });
    expect(first.actions?.find((action) => action.id === "allow")?.label).toBe(
      "I understand the risks — enable Full access",
    );
  });

  it("passes Paseo's session.permission event schema", () => {
    const request = buildPermissionAcknowledgementRequest(
      {
        value: "team-lead",
        name: "Team Lead",
        description: "Runs every command as the current user.",
        requiresConfirmation: true,
      },
      "dsh-permission-team-1",
    );
    // The schema is the wire contract Paseo validates before showing the card.
    const event = ProviderEventSchema.parse({
      type: "session.permission",
      sessionId: "s",
      request,
    });
    expect(event).toMatchObject({
      type: "session.permission",
      request: {
        id: "dsh-permission-team-1",
        kind: "mode",
        metadata: { permissionPreset: "team-lead" },
      },
    });
  });

  it("builds deny actions with a deny behavior and danger variant for every preset", () => {
    for (const option of [
      AUTO,
      FULL_ACCESS,
      { value: "custom", name: "Custom", requiresConfirmation: true as const },
    ]) {
      const request = buildPermissionAcknowledgementRequest(option, `id-${option.value}`);
      expect(request.kind).toBe("mode");
      expect(request.actions?.map((action) => action.behavior)).toEqual(["allow", "deny"]);
      expect(request.actions?.[1]?.variant).toBe("danger");
      expect(request.metadata).toEqual({ permissionPreset: option.value });
    }
  });
});
