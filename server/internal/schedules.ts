import type { Json } from "./timeline.js";

/**
 * D-07: the schedule surface. The asar's schedule package exposes NINE host
 * methods, not the roadmap's seven (dsh-schedule lib/typert.host.js
 * L1893-L2117: catalog, create, deleteInactive, deliveryLimits, edit, history,
 * list, run, view), plus the payload-less `schedule/changed` emit event
 * (L2453). The provider input verbs carry the wire names with `.` for `/`.
 */

/** Schedule verbs whose wire payload has no `request` parameter. */
export const SCHEDULE_BARE_METHODS = new Set([
  "schedule/catalog",
  "schedule/deleteInactive",
  "schedule/deliveryLimits",
]);

/**
 * Wire payload for a provider schedule verb. The request is opaque and
 * forwarded unchanged: DSH 0.4.0-alpha.1 accepts `target.create.workspaceId`
 * to attach a created Session to a workspace, while `target.create.cwd` is
 * forwarded but creates a Session belonging to no workspace (no workspace is
 * looked up by cwd). The provider does not add either field itself.
 */
export function scheduleWirePayload(
  method: string,
  input: { request?: Json },
): Record<string, unknown> {
  return SCHEDULE_BARE_METHODS.has(method) ? {} : { request: input.request ?? {} };
}

export interface ScheduleSummary {
  total: number;
  active: number;
  /** Earliest next-fire among active tasks, when any task reports one. */
  nextAt?: string;
  /** Up to three task titles, for the change notice. */
  titles: string[];
}

/**
 * One `schedule/catalog` read summarized for the schedule/changed notice.
 * Null when the read did not return a row array — the notice must never
 * fabricate state from a malformed answer.
 */
export function summarizeScheduleCatalog(value: unknown): ScheduleSummary | null {
  if (!Array.isArray(value)) return null;
  const rows = value.filter(
    (row): row is Record<string, unknown> => typeof row === "object" && row !== null,
  );
  const active = rows.filter((row) => row.status === "active");
  const nextAt = active
    .map((row) => (typeof row.scheduledAt === "string" ? row.scheduledAt : undefined))
    .filter((at): at is string => at !== undefined)
    .sort()[0];
  const titles = rows
    .map((row) => (typeof row.title === "string" ? row.title : ""))
    .filter((title) => title !== "")
    .slice(0, 3);
  return {
    total: rows.length,
    active: active.length,
    ...(nextAt === undefined ? {} : { nextAt }),
    titles,
  };
}
