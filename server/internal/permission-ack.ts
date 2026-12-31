import type { ProviderPermissionRequest } from "@getpaseo/plugin/server/provider";

/**
 * Risk acknowledgement gate for DSH permission presets.
 *
 * DSH's `permissionPresets/catalog` marks a preset `requiresConfirmation: true`
 * when a client may offer it only after the user acknowledges its risk
 * (`@deepseek-ai/dsh-permission-presets` `PresetOption`). Paseo has no warning
 * step of its own for a provider setting, so the provider turns that flag (and
 * the known risky presets below) into a Paseo permission card and applies the
 * preset only after the user answers "allow".
 *
 * The warning copy is a static port of DSH 0.4.1's English strings: the
 * provider must not read DSH's resources at runtime, and Paseo's permission
 * card renders plain text, so the copy carries no markdown links and omits
 * interactive controls DSH offers (review-model picker, settings button,
 * "don't remind me" checkbox).
 *
 * Sources (DSH 0.4.1; the installed app archive at
 * `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar` reports
 * version `0.4.1-alpha.1`):
 * - `dsh/node_modules/@deepseek-ai/dsh-experimental-auto-review/src/client/locales.ts`
 *   (`auto.confirm.title`, `auto.confirm.description`, `auto.confirm.cost`)
 * - `dsh/node_modules/@deepseek-ai/dsh-client-ui-permission-presets/src/client/locales.ts`
 *   (`confirm.title`, `confirm.description` in the `en` dictionary)
 */

export interface PermissionOption {
  value: string;
  name: string;
  description?: string;
  requiresConfirmation?: true;
}

/**
 * Presets gated even when the host catalog omits `requiresConfirmation`.
 *
 * DSH 0.4.1's server `optionOf` sets the flag on `auto` only: Auto is the
 * experimental model-reviewed preset (`sandbox: "danger-full-access"`,
 * `approval: "ask"`) whose warning comes from a separately loaded plugin. The
 * default `danger-full-access` preset (`sandbox: "danger-full-access"`,
 * `approval: "never"`) does not carry the flag on the host, yet it runs every
 * command without approval prompts, so the provider gates it by id as well.
 * Keeping both ids here also covers an older host or cached catalog that
 * predates the flag.
 */
export const KNOWN_GATED_PRESETS = new Set(["auto", "danger-full-access"]);

/** True when selecting this option must pass through a risk acknowledgement. */
export function permissionNeedsAcknowledgement(
  option: Pick<PermissionOption, "value" | "requiresConfirmation">,
): boolean {
  return option.requiresConfirmation === true || KNOWN_GATED_PRESETS.has(option.value);
}

export interface PermissionAcknowledgementCopy {
  title: string;
  description: string;
  allowLabel: string;
  denyLabel: string;
}

// DSH `auto.confirm.title` / `auto.confirm.description` / `auto.confirm.cost`.
// The reviewer-model row and settings button are dropped: Paseo cannot render
// them, so the copy names where those controls live instead.
const AUTO_CONFIRM_TITLE = "Enable Auto permission (experimental)?";
const AUTO_CONFIRM_DESCRIPTION =
  "With Auto mode enabled, commands from the model run without asking for your confirmation. Instead, a separate model reviews them first and automatically blocks dangerous ones, while allowed commands run directly. Automated review isn’t foolproof and can still miss unsafe actions.";
const AUTO_CONFIRM_COST = "Using the same model as the conversation adds 30–40% in token costs.";
const AUTO_SETTINGS_NOTE = "Reviewer model and Auto mode settings remain in DSH.";

// DSH `accessEn['confirm.title']` / `accessEn['confirm.description']` — the
// current-session picker copy. The settings-default dictionary uses a different
// sentence ("When set as the default ... in new sessions"); this card gates a
// session selection, so the access-picker wording is the exact match.
const FULL_ACCESS_TITLE = "Enable Full access?";
const FULL_ACCESS_DESCRIPTION =
  "With Full access enabled, all commands from the model run directly without asking for your confirmation, including dangerous ones. Enable with caution and make sure you understand the potential consequences.";

/**
 * Risk sentence for a preset the host flagged that DSH 0.4.1 ships no static
 * warning for. The host description, when present, is kept ahead of it so a
 * deployment-specific preset still explains what it changes.
 */
const GENERIC_RISK_SENTENCE =
  "DSH requires an explicit risk acknowledgement because this preset changes sandbox and approval rules and may let the agent act with fewer prompts.";

/** The host-provided display name, falling back to the preset id when blank. */
function presetName(option: PermissionOption): string {
  return option.name.trim() === "" ? option.value : option.name;
}

function genericDescription(option: PermissionOption): string {
  const hostDescription = option.description?.trim();
  if (hostDescription === undefined || hostDescription === "") return GENERIC_RISK_SENTENCE;
  return `${hostDescription} ${GENERIC_RISK_SENTENCE}`;
}

/**
 * Warning copy for one permission preset, ported from DSH 0.4.1. Known gated
 * presets use DSH's own wording; any other flagged preset falls back to its
 * host name/description plus the generic sandbox-and-approval risk sentence.
 */
export function acknowledgementFor(option: PermissionOption): PermissionAcknowledgementCopy {
  switch (option.value) {
    case "auto":
      return {
        title: AUTO_CONFIRM_TITLE,
        description: `${AUTO_CONFIRM_DESCRIPTION} ${AUTO_CONFIRM_COST} ${AUTO_SETTINGS_NOTE}`,
        allowLabel: "I understand the risks — enable Auto",
        denyLabel: "Cancel",
      };
    case "danger-full-access":
      return {
        title: FULL_ACCESS_TITLE,
        description: FULL_ACCESS_DESCRIPTION,
        allowLabel: "I understand the risks — enable Full access",
        denyLabel: "Cancel",
      };
    default: {
      const name = presetName(option);
      return {
        title: `Enable ${name} permission?`,
        description: genericDescription(option),
        allowLabel: `I understand the risks — enable ${name}`,
        denyLabel: "Cancel",
      };
    }
  }
}

/**
 * Build the Paseo permission card for gating a permission-preset selection.
 * The caller supplies a unique `id`; the "allow" answer is the acknowledgement
 * and any other answer leaves the preset unapplied.
 */
export function buildPermissionAcknowledgementRequest(
  option: PermissionOption,
  id: string,
): ProviderPermissionRequest {
  const copy = acknowledgementFor(option);
  return {
    id,
    name: "permission-preset",
    kind: "mode",
    title: copy.title,
    description: copy.description,
    actions: [
      { id: "allow", label: copy.allowLabel, behavior: "allow", variant: "primary" },
      { id: "cancel", label: copy.denyLabel, behavior: "deny", variant: "danger" },
    ],
    metadata: { permissionPreset: option.value },
  };
}
