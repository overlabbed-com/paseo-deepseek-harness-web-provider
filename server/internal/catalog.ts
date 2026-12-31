import type {
  ProviderCatalog,
  ProviderMode,
  ProviderModel,
  ProviderSetting,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";

/**
 * The host's own model catalog, as `models/catalog` reports it
 * (wire contract §9): `{default, routableProviders, groups, failures}`. The
 * 0.2.2-rc.5 name was `session/modelCatalog`; the host never mounted it, so the
 * mapper's input shape was only ever exercised against the 0.3.0-rc.1 method.
 *
 * Paseo model ids are `provider/model`, matching the one-shot provider's
 * mapping so a user's saved selections keep working across the two providers.
 */

export interface CatalogValue {
  catalog: ProviderCatalog;
  /** `provider/model` ids that the host reports as routable. */
  routable: ReadonlySet<string>;
}

/** The Paseo settings toggle that drives DSH's plan mode (the app checks this id first). */
export const PLAN_SETTING_ID = "plan_mode";

/**
 * The mode id for DSH's plan state. DSH's plan mode is a per-session switch
 * (`/plan`), not an agent preset, so it is advertised as a synthetic mode after
 * the presets and mapped to the switch at session open/configure. Agent
 * Observatory (and Paseo's mode picker generally) only offers a provider for
 * restricted work when it lists a mode it can pin; `plan` is that mode here.
 */
export const PLAN_MODE_ID = "plan";

/**
 * DSH 0.4.1 ships its built-in presets without a display name; its client
 * locale (`@deepseek-ai/dsh-client-ui-agent-preset`) labels them "Legacy mode"
 * (`standard`), "Chat mode" (`chat`), "Agent Mode" (`ptc`) and "Minimal mode"
 * (`minimal`). A roster row that publishes a name wins over this map, and
 * anything else falls back to its id. `cordis` is a recorded legacy alias the
 * host resolves to its effective preset (`standard`), so it is not a mode of
 * its own and has no label here.
 */
const PRESET_LABELS: Readonly<Record<string, string>> = {
  standard: "Legacy mode",
  chat: "Chat mode",
  ptc: "Agent Mode",
  minimal: "Minimal mode",
};

export interface PresetEntry {
  id: string;
  label: string;
  description?: string;
  isDefault: boolean;
}

/**
 * `agentPresets/list` as DSH 0.4.1 reports it. `presets` are the offered
 * entries (broken rows filtered out); `unavailable` is keyed by a recorded
 * preset id and carries the display metadata for its effective preset (for
 * example `cordis` → `standard`); `legacyIds` are the presets governed by the
 * Legacy switch and `legacyEnabled` is that switch. Older hosts send only
 * `presets`, which normalizes to empty `legacyIds` and `unavailable`.
 */
export interface PresetRoster {
  presets: PresetEntry[];
  unavailable: Readonly<Record<string, PresetEntry>>;
  legacyIds: readonly string[];
  legacyEnabled?: boolean;
}

/** Parse `agentPresets/list` into the offered presets and its Legacy metadata. */
export function presetRosterFromHost(raw: unknown): PresetRoster {
  if (!isRecord(raw)) return { presets: [], unavailable: {}, legacyIds: [] };
  const presets: PresetEntry[] = [];
  if (Array.isArray(raw.presets)) {
    for (const entry of raw.presets) {
      const preset = offeredPresetEntry(entry);
      if (preset !== undefined) presets.push(preset);
    }
  }
  const unavailable: Array<[string, PresetEntry]> = [];
  if (isRecord(raw.unavailable)) {
    for (const [recordedId, value] of Object.entries(raw.unavailable)) {
      if (recordedId === "" || !isRecord(value)) continue;
      unavailable.push([recordedId, displayPresetEntry(recordedId, value)]);
    }
  }
  const legacyIds: string[] = [];
  if (Array.isArray(raw.legacyIds)) {
    for (const id of raw.legacyIds) {
      if (typeof id === "string" && id !== "") legacyIds.push(id);
    }
  }
  return {
    presets,
    unavailable: Object.fromEntries(unavailable),
    legacyIds,
    ...(typeof raw.legacyEnabled === "boolean" ? { legacyEnabled: raw.legacyEnabled } : {}),
  };
}

/**
 * The offered presets from `agentPresets/list`, filtering rows the host itself
 * cannot compose. Kept as the narrow 0.3-era parse; callers that also need the
 * unavailable map and Legacy switch policy use `presetRosterFromHost`.
 */
export function presetsFromHost(raw: unknown): PresetEntry[] {
  return presetRosterFromHost(raw).presets;
}

/**
 * Parse `agentPresets/label`'s `{id, name?, description?} | null` into a mode
 * entry. DSH 0.4.1 answers with the display metadata for the Session's
 * *effective* preset, so a non-empty `raw.id` wins over the recorded id the
 * caller passed (`cordis` → `standard`). Returns undefined for null/malformed
 * answers; the recorded id is kept only when the host sends no usable id.
 */
export function presetLabelFromHost(id: string, raw: unknown): PresetEntry | undefined {
  if (!isRecord(raw)) return undefined;
  return displayPresetEntry(id, raw);
}

/** One offered roster row, or undefined when the host does not offer it. */
function offeredPresetEntry(entry: unknown): PresetEntry | undefined {
  if (!isRecord(entry) || typeof entry.id !== "string" || entry.id === "") return undefined;
  // A preset the host itself cannot compose is not offered: selecting it would
  // fail at the first turn.
  if (typeof entry.broken === "string" && entry.broken !== "") return undefined;
  return {
    id: entry.id,
    label:
      typeof entry.name === "string" && entry.name !== ""
        ? entry.name
        : (PRESET_LABELS[entry.id] ?? entry.id),
    ...(typeof entry.description === "string" && entry.description !== ""
      ? { description: entry.description }
      : {}),
    isDefault: entry.isDefault === true,
  };
}

/**
 * One preset's display metadata. `raw.id` is the effective preset id when
 * present (DSH 0.4.1 resolves a legacy recorded id before answering); the
 * recorded id is the fallback for older hosts and malformed rows. Label
 * resolution is host name, then DSH 0.4.1's built-in locale name, then the
 * effective id.
 */
function displayPresetEntry(recordedId: string, raw: Record<string, unknown>): PresetEntry {
  const effectiveId =
    typeof raw.id === "string" && raw.id.trim() !== "" ? raw.id.trim() : recordedId;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  return {
    id: effectiveId,
    label: name !== "" ? name : (PRESET_LABELS[effectiveId] ?? effectiveId),
    ...(description !== "" ? { description } : {}),
    isDefault: false,
  };
}

/**
 * Presets → Paseo modes, keeping the host's order and naming the current one.
 * `fallback` describes a recorded preset missing from the filtered roster: it
 * is appended as a mode and reported as current instead of silently relabeling
 * the Session as the default preset.
 */
export function modesFromPresets(
  presets: readonly PresetEntry[],
  current: string | undefined,
  fallback?: PresetEntry,
): { modes: ProviderMode[]; mode: string | undefined } {
  const modes = presets.map((preset) => ({
    id: preset.id,
    label: preset.label,
    ...(preset.description === undefined ? {} : { description: preset.description }),
  }));
  const hasRecorded = current !== undefined && presets.some((preset) => preset.id === current);
  const useFallback = !hasRecorded && fallback !== undefined && fallback.id === current;
  if (
    fallback !== undefined &&
    !modes.some((mode) => mode.id === fallback.id) &&
    (useFallback || current === undefined)
  ) {
    modes.push({
      id: fallback.id,
      label: fallback.label,
      ...(fallback.description === undefined ? {} : { description: fallback.description }),
    });
  }
  // The plan switch is advertised as a mode so restricted consumers (Agent
  // Observatory's read-only analysis, Paseo's create screen) can pin it; the
  // session maps the id back to the `/plan` toggle.
  modes.push({
    id: PLAN_MODE_ID,
    label: "Plan",
    description: "Explore and design before implementing; mutations wait for plan approval",
  });
  let mode: string | undefined;
  if (hasRecorded) mode = current;
  else if (useFallback) mode = fallback.id;
  else if (current === undefined && fallback !== undefined && fallback.id !== PLAN_MODE_ID) {
    mode = fallback.id;
  } else mode = presets.find((preset) => preset.isDefault)?.id;
  return { modes, mode };
}

/** The plan-mode toggle: DSH's plan state is a switch, not a preset. */
export function planSetting(active: boolean): ProviderSetting {
  return {
    type: "toggle",
    id: PLAN_SETTING_ID,
    label: "Plan",
    description: "Explore and design before implementing",
    value: active,
  };
}

export function catalogFromHost(raw: unknown): CatalogValue | null {
  if (!isRecord(raw)) return null;
  const groups = Array.isArray(raw.groups) ? raw.groups : [];
  const models: ProviderModel[] = [];
  const thinking: ProviderThinkingOption[] = [];
  const routable = new Set<string>();
  const seenThinking = new Set<string>();
  const defaultSelection = selectionOf(raw.default);
  for (const group of groups) {
    collectGroup({ group, defaultSelection, models, thinking, routable, seenThinking });
  }
  if (models.length === 0) return null;
  const defaultModel =
    defaultSelection?.id ?? models.find((model) => model.isDefault)?.id ?? models[0]?.id;
  if (defaultModel === undefined) return null;
  return {
    routable,
    catalog: {
      models,
      modes: [],
      thinkingOptions: thinking,
      defaultModel,
      ...(defaultSelection?.effort === undefined
        ? {}
        : { defaultThinkingOption: defaultSelection.effort }),
    },
  };
}

interface Collect {
  group: unknown;
  defaultSelection: { id: string; effort?: string } | undefined;
  models: ProviderModel[];
  thinking: ProviderThinkingOption[];
  routable: Set<string>;
  seenThinking: Set<string>;
}

function collectGroup({
  group,
  defaultSelection,
  models,
  thinking,
  routable,
  seenThinking,
}: Collect): void {
  if (!isRecord(group) || typeof group.id !== "string" || group.id === "") return;
  const provider = group.id;
  const list = Array.isArray(group.models) ? group.models : [];
  for (const model of list) {
    collectModel({ provider, model, defaultSelection, models, thinking, routable, seenThinking });
  }
}

interface ModelCollect {
  provider: string;
  model: unknown;
  defaultSelection: { id: string; effort?: string } | undefined;
  models: ProviderModel[];
  thinking: ProviderThinkingOption[];
  routable: Set<string>;
  seenThinking: Set<string>;
}

function collectModel(collect: ModelCollect): void {
  const { provider, model, defaultSelection, models, thinking, routable, seenThinking } = collect;
  if (!isRecord(model) || typeof model.id !== "string" || model.id === "") return;
  const id = `${provider}/${model.id}`;
  routable.add(id);
  const efforts = reasoningEfforts(model);
  for (const effort of efforts) {
    if (seenThinking.has(effort.id)) continue;
    seenThinking.add(effort.id);
    thinking.push(effort);
  }
  models.push({
    id,
    label: typeof model.name === "string" && model.name !== "" ? model.name : id,
    ...(typeof model.description === "string" ? { description: model.description } : {}),
    isDefault: defaultSelection !== undefined && defaultSelection.id === id,
    thinkingOptions: efforts.length > 0 ? efforts : undefined,
    metadata: { provider, model: model.id },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The host's default route, in the same `provider/model` form. */
export function selectionOf(raw: unknown): { id: string; effort?: string } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = raw as { provider?: unknown; model?: unknown; reasoningEffort?: unknown };
  if (typeof value.provider !== "string" || typeof value.model !== "string") return undefined;
  return {
    id: `${value.provider}/${value.model}`,
    ...(typeof value.reasoningEffort === "string" ? { effort: value.reasoningEffort } : {}),
  };
}

/** Split a Paseo model id back into the host's provider and model. */
export function parseModelId(id: string): { provider: string; model: string } | undefined {
  const separator = id.indexOf("/");
  if (separator <= 0 || separator === id.length - 1) return undefined;
  return { provider: id.slice(0, separator), model: id.slice(separator + 1) };
}

function reasoningEfforts(model: Record<string, unknown>): ProviderThinkingOption[] {
  const reasoning = model.reasoning;
  if (!isRecord(reasoning)) return [];
  const efforts = Array.isArray(reasoning.efforts) ? reasoning.efforts : [];
  const defaultEffort =
    typeof reasoning.defaultEffort === "string" ? reasoning.defaultEffort : undefined;
  const options: ProviderThinkingOption[] = [];
  for (const effort of efforts) {
    if (typeof effort !== "object" || effort === null) continue;
    const value = effort as { id?: unknown; name?: unknown; description?: unknown };
    if (typeof value.id !== "string" || value.id === "") continue;
    options.push({
      id: value.id,
      label: typeof value.name === "string" && value.name !== "" ? value.name : value.id,
      ...(typeof value.description === "string" ? { description: value.description } : {}),
      isDefault: value.id === defaultEffort,
      metadata: { wire: value.id },
    });
  }
  return options;
}
