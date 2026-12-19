import type {
  ActionCardItemData,
  ForgeRecordItemData,
  ToolImageItemData,
} from "../shared/timeline.js";

/** Pure presentation helpers for the plugin timeline renderers (unit-tested without React Native). */

export interface PrimaryAction {
  verb: string;
  label: string;
}

/**
 * The DSH action kind names its own kind ("create_personalized_page") while its
 * host verbs are short words. The two shipped kinds map to their real primary
 * verb; every other kind uses its action name and title (provider test kinds
 * such as "open-location" answer to that verb with the card's details).
 */
const KNOWN_PRIMARY: Record<string, PrimaryAction> = {
  create_personalized_page: { verb: "create", label: "Create page" },
  enable_official_plugin: { verb: "enable", label: "Enable" },
};

export function primaryActionFor(
  card: Pick<ActionCardItemData, "action" | "title" | "decision">,
): PrimaryAction {
  // DSH records blocked install scripts on a failed enable_official_plugin
  // decision. Its host only runs those scripts on the explicit `approve` verb;
  // re-sending `enable` fails the same install again (0.3.0-rc.4).
  if (card.action === "enable_official_plugin" && card.decision?.phase === "failed") {
    const pendingBuilds = card.decision.data?.pendingBuilds;
    if (Array.isArray(pendingBuilds) && pendingBuilds.length > 0) {
      return { verb: "approve", label: "Allow these scripts and retry" };
    }
  }
  const known = KNOWN_PRIMARY[card.action];
  if (known !== undefined) return known;
  const title = card.title.trim();
  return { verb: card.action, label: title.length > 0 ? title : card.action };
}

/** Phases from which DSH still accepts an action (the kinds' open phases plus cancelled). */
const OPEN_PHASES = new Set(["failed", "unconfirmed", "cancelled", "interrupted"]);

export function decisionIsOpen(decision: { phase: string } | undefined): boolean {
  return decision === undefined || OPEN_PHASES.has(decision.phase);
}

export function decisionLabel(decision: { phase: string } | undefined): string | undefined {
  if (decision === undefined) return undefined;
  const words = decision.phase.replace(/[_-]+/g, " ").trim();
  if (words.length === 0) return decision.phase;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatDetailValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Fit an image's natural size inside maxWidth; keep aspect ratio; guess when the host omitted dims. */
export function displaySize(
  ref: { width?: number; height?: number },
  maxWidth: number,
): { width: number; height: number } {
  const cap = Math.max(120, Math.floor(maxWidth));
  const width = typeof ref.width === "number" && ref.width > 0 ? ref.width : cap;
  const height =
    typeof ref.height === "number" && ref.height > 0 ? ref.height : Math.round(width * 0.66);
  const scale = width > cap ? cap / width : 1;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

export function attachmentDataUri(data: string, mediaType: string | undefined): string {
  const type = typeof mediaType === "string" && mediaType.length > 0 ? mediaType : "image/png";
  return `data:${type};base64,${data}`;
}

export interface ForgeRow {
  title: string;
  detail?: string;
  url?: string;
}

const WORKTREE_TITLES: Record<string, string> = {
  request: "Worktree requested",
  cancel: "Worktree request cancelled",
  created: "Worktree created",
  restoring: "Worktree restoring",
  restored: "Worktree restored",
};

/** One compact card for a DSH forge record (a change-request binding or a worktree lifecycle record). */
export function forgeRow(data: ForgeRecordItemData): ForgeRow {
  const recordType = typeof data.recordType === "string" ? data.recordType : "forge record";
  const url = typeof data.url === "string" && data.url.length > 0 ? data.url : undefined;
  if (recordType === "plugin:forge-session/binding") {
    const action =
      typeof data.action === "string"
        ? data.action
        : typeof data.origin === "string"
          ? data.origin
          : undefined;
    const title =
      action === "track" || action === "created"
        ? "Change request tracked"
        : action === "reference" || action === "referenced"
          ? "Change request referenced"
          : action === "discover"
            ? "Change request discovered"
            : action === "dismiss" || action === "dismissed"
              ? "Change request dismissed"
              : "Change request";
    return url === undefined ? { title, detail: "No change request URL" } : { title, url };
  }
  if (recordType === "plugin:client-ui-forge/worktree") {
    const action = typeof data.action === "string" ? data.action : "updated";
    const title = WORKTREE_TITLES[action] ?? `Worktree ${action}`;
    const worktree =
      typeof data.worktree === "object" && data.worktree !== null
        ? (data.worktree as Record<string, unknown>)
        : undefined;
    const branch = typeof worktree?.branch === "string" ? worktree.branch : undefined;
    const path = typeof worktree?.path === "string" ? worktree.path : undefined;
    const detail = [branch, path]
      .filter((part): part is string => part !== undefined && part.length > 0)
      .join(" · ");
    return detail.length > 0 ? { title, detail } : { title };
  }
  return url === undefined
    ? { title: "Forge record", detail: recordType }
    : { title: "Forge record", detail: recordType, url };
}

export type { ActionCardItemData, ForgeRecordItemData, ToolImageItemData };
