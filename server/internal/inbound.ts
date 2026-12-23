import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ProviderInput } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { pluginDirectory } from "./version.js";
import { DshError } from "./wire.js";

/**
 * The provider-owned inbound contract for the eighteen verbs Paseo's plugin SDK
 * does not declare: the nine schedule.* and the nine terminal.* verbs
 * dispatch() handles (provider.ts:851-888 for the case labels).
 *
 * Why this module exists. `@getpaseo/plugin` 0.16.0's ProviderInput union
 * (node_modules/@getpaseo/plugin/dist/server/provider.d.ts L221-L278) declares
 * twelve verbs: catalog, sessions, session.open, session.prompt,
 * session.interrupt, session.permission, session.configure, session.revert,
 * session.archive, session.unarchive, session.can_stop_runtime, session.close.
 * The eighteen below have no case in it, so the provider widened the union
 * locally with two restated input types (provider.ts:167-179) whose `request`
 * is `unknown`. Nothing then checked those payloads: a renamed or missing field
 * read as `undefined`, went out on the wire, and the feature half-worked with
 * no message naming the field that was wrong.
 *
 * What the schema covers, and what it deliberately does not. It covers exactly
 * the fields the handler dereferences — the provider's own seam. Everything
 * past that point is forwarded verbatim and validated by the host's typert
 * method, which owns the semantic rules (schedule/create needs title, prompt
 * and timing; terminal/create needs id, cols and rows). So `request` on the
 * schedule verbs and on terminal.create is an opaque JSON object here on
 * purpose: requiring its inner fields would duplicate the host's authority and
 * drift the moment the host grows a field. The two verbs that DO read inside
 * `request` — terminal.close and terminal.rename — declare those inner fields.
 *
 * It also owns the boot-time assertion (PC-17): the counts below plus the
 * `@getpaseo/plugin` version the contract was written against, so a Paseo
 * release that renames a verb or a field shows up as one line at host start
 * instead of as a half-working feature (see inboundContractReport at the end).
 */

/** The code Paseo sees for a payload that violates this contract. */
export const INBOUND_INVALID = "INBOUND_INVALID";
/** The code for a verb the widened union routes without a declared contract. */
export const INBOUND_CONTRACT_MISSING = "INBOUND_CONTRACT_MISSING";

/** One field a handler dereferences: its path, type, necessity and purpose. */
export interface InboundField {
  /** Dotted path from the verb input: `requestId`, or `request.id`. */
  path: string;
  /** The type the handler needs it as. `object` means a non-array object. */
  type: "string" | "object";
  /** True when the handler cannot do its job without it. */
  required: boolean;
  /** One line: what the handler does with it. */
  meaning: string;
}

/** One verb's contract: what dispatch() reads, where, and as what. */
export interface InboundVerbContract {
  /** The verb string the daemon sends (`input.type`). */
  verb: string;
  /** Where the handler reads these fields — the source of this declaration. */
  readBy: string;
  fields: readonly InboundField[];
}

/**
 * The Paseo request identity. Every one of the eighteen echoes it in
 * request.completed/request.failed, and the connection's own failure channel is
 * keyed on it (provider.ts:1076-1087): a payload without it completes on the
 * wire and then reports to nobody, which is the silent half-work this contract
 * exists to stop.
 */
const REQUEST_ID: InboundField = {
  path: "requestId",
  type: "string",
  required: true,
  meaning: "the request identity every completion and failure event echoes",
};

/**
 * The Paseo provider session id. dispatchTerminal resolves it through
 * `sessionOf` (provider.ts:897, 1045) to the DSH session id the wire methods
 * take; a missing one is the string "undefined" looked up in the session map
 * and refused as UNKNOWN_SESSION — a message about the wrong problem.
 */
const SESSION_ID: InboundField = {
  path: "sessionId",
  type: "string",
  required: true,
  meaning: "the open Paseo session resolved to the DSH session id",
};

/**
 * The schedule parameters, forwarded unread (internal/schedules.ts:19). The
 * host validates them, which is why an incomplete one still produces the host's
 * own refusal (schedule/input-invalid) rather than a provider one.
 */
const SCHEDULE_REQUEST: InboundField = {
  path: "request",
  type: "object",
  required: true,
  meaning: "parameters forwarded verbatim to the host's schedule method",
};

/**
 * The terminal/create parameter object, forwarded unread as the method's second
 * argument (provider.ts:934). The host requires id, cols and rows and accepts
 * an optional shellPath (dsh-api-terminal-controller lib/typert.host.js L91-96).
 */
const TERMINAL_CREATE_REQUEST: InboundField = {
  path: "request",
  type: "object",
  required: true,
  meaning: "terminal/create parameters (host requires id, cols, rows; accepts shellPath)",
};

/** terminal/close and terminal/rename: the handler lifts fields out by name. */
const TERMINAL_REQUEST: InboundField = {
  path: "request",
  type: "object",
  required: true,
  meaning: "per-verb parameters the handler reads by name",
};

const TERMINAL_ID: InboundField = {
  path: "request.id",
  type: "string",
  required: true,
  meaning: "the terminal to address, sent on the wire as the method's id argument",
};

const TERMINAL_TITLE: InboundField = {
  path: "request.title",
  type: "string",
  required: true,
  meaning: "the new title, sent on the wire as terminal/rename's title argument",
};

/** The schedule verbs whose wire method takes no parameter at all. */
const SCHEDULE_BARE = [
  "schedule.catalog",
  "schedule.deleteInactive",
  "schedule.deliveryLimits",
] as const;

/** The schedule verbs whose wire method takes the forwarded `request`. */
const SCHEDULE_FORWARDED = [
  "schedule.create",
  "schedule.edit",
  "schedule.history",
  "schedule.list",
  "schedule.run",
  "schedule.view",
] as const;

/** The terminal verbs that read nothing but the session id out of the input. */
const TERMINAL_SESSION_ONLY = [
  "terminal.environment",
  "terminal.list",
  "terminal.shells",
  "terminal.watch",
  // Refused by dispatchTerminal before `request` is touched, with a named
  // reason (TERMINAL_STREAM_UNSUPPORTED, provider.ts:906-912): no request field
  // is part of what they consume, so none is required of them.
  "terminal.attach",
  "terminal.retain",
] as const;

const SCHEDULE_READ_BY = "server/provider.ts:851-879 (schedule case block)";
const TERMINAL_READ_BY = "server/provider.ts:880-888 cases, 930-984 (dispatchTerminal)";

/**
 * Every declared verb. The nine schedule.* verbs differ only in whether their
 * wire method carries a parameter; the nine terminal.* verbs are four shapes:
 * session-only, a forwarded create object, a lifted id (close), and a lifted id
 * plus title (rename).
 */
export const INBOUND_CONTRACTS: ReadonlyMap<string, InboundVerbContract> = new Map(
  [
    ...SCHEDULE_BARE.map(
      (verb): InboundVerbContract => ({
        verb,
        readBy: SCHEDULE_READ_BY,
        fields: [REQUEST_ID],
      }),
    ),
    ...SCHEDULE_FORWARDED.map(
      (verb): InboundVerbContract => ({
        verb,
        readBy: SCHEDULE_READ_BY,
        fields: [REQUEST_ID, SCHEDULE_REQUEST],
      }),
    ),
    ...TERMINAL_SESSION_ONLY.map(
      (verb): InboundVerbContract => ({
        verb,
        readBy: TERMINAL_READ_BY,
        fields: [REQUEST_ID, SESSION_ID],
      }),
    ),
    {
      verb: "terminal.create",
      readBy: TERMINAL_READ_BY,
      fields: [REQUEST_ID, SESSION_ID, TERMINAL_CREATE_REQUEST],
    },
    {
      verb: "terminal.close",
      readBy: TERMINAL_READ_BY,
      fields: [REQUEST_ID, SESSION_ID, TERMINAL_REQUEST, TERMINAL_ID],
    },
    {
      verb: "terminal.rename",
      readBy: TERMINAL_READ_BY,
      fields: [REQUEST_ID, SESSION_ID, TERMINAL_REQUEST, TERMINAL_ID, TERMINAL_TITLE],
    },
  ].map((contract) => [contract.verb, contract]),
);

/** The eighteen verb strings this contract covers, sorted. */
export const INBOUND_VERBS: readonly string[] = [...INBOUND_CONTRACTS.keys()].sort();

/**
 * Any non-array object. Null and arrays are refused: both arrive as undefined
 * reads. Exported so the frames contract (internal/frames.ts) validates an object
 * member with this same rule instead of restating it.
 */
export const jsonObject = z.custom<Record<string, unknown>>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  { message: "an object is required" },
);

/**
 * The zod schema for one verb, built from its declared fields so a documented
 * field is always enforced and an enforced field is always documented.
 *
 * shortcut: two levels only (`a` and `a.b`), upgrade when a verb reads a field
 * nested two deep.
 */
function schemaOf(fields: readonly InboundField[]): z.ZodType {
  const shape: Record<string, z.ZodType> = {};
  const nested = new Map<string, InboundField[]>();
  for (const field of fields) {
    const split = field.path.split(".");
    const head = split[0] ?? field.path;
    const leaf = split[1];
    if (leaf === undefined) {
      const base = field.type === "string" ? z.string() : jsonObject;
      shape[head] = field.required ? base : base.optional();
    } else {
      nested.set(head, [...(nested.get(head) ?? []), field]);
    }
  }
  for (const [head, inner] of nested) {
    const members: Record<string, z.ZodType> = {};
    for (const field of inner) {
      const leaf = field.path.slice(head.length + 1);
      const base = field.type === "string" ? z.string() : jsonObject;
      members[leaf] = field.required ? base : base.optional();
    }
    const parent = fields.find((field) => field.path === head);
    const object = z.object(members);
    shape[head] = parent !== undefined && !parent.required ? object.optional() : object;
  }
  return z.object(shape);
}

/** The compiled schema per verb, built once. */
const SCHEMAS: ReadonlyMap<string, z.ZodType> = new Map(
  [...INBOUND_CONTRACTS.values()].map((contract) => [contract.verb, schemaOf(contract.fields)]),
);

/**
 * Validate one inbound payload against its verb's contract, before the handler
 * touches it. A payload that satisfies the contract passes through untouched:
 * nothing is parsed-and-replaced, so the handler still sees the daemon's own
 * object, extra fields included.
 *
 * A violation throws a DshError naming the verb and every offending field, so
 * the daemon's request.failed carries the field name instead of a downstream
 * host refusal about something else. A verb routed without a contract fails
 * closed rather than passing unvalidated.
 */
export function assertInbound<T extends { type: string }>(input: T): void {
  const contract = INBOUND_CONTRACTS.get(input.type);
  const schema = SCHEMAS.get(input.type);
  if (contract === undefined || schema === undefined) {
    throw new DshError(
      `No inbound contract for verb ${input.type}: a case label was widened without declaring ` +
        "what its handler reads (server/internal/inbound.ts)",
      INBOUND_CONTRACT_MISSING,
      { verb: input.type },
    );
  }
  const parsed = schema.safeParse(input);
  if (parsed.success) return;
  const fields = parsed.error.issues.map((issue) => ({
    path: issue.path.map((part) => String(part)).join(".") || "(payload)",
    problem: issue.message,
  }));
  const named = fields.map((field) => `${field.path}: ${field.problem}`).join("; ");
  throw new DshError(
    `Inbound ${contract.verb} payload is malformed — ${named} (read by ${contract.readBy})`,
    INBOUND_INVALID,
    { verb: contract.verb, fields },
  );
}

/*
 * ------------------------------------- PC-17: the assertion, at host start
 */

/**
 * The `@getpaseo/plugin` version this contract was written against — the one
 * constant PC-17 allows. The boot line asserts it (provider.ts, ensureHostOnce)
 * and compares it with the copy actually installed, so a Paseo release that
 * renames a verb or a field arrives as a line at host start instead of as a
 * half-working feature. Bump it when the union below is re-measured.
 */
export const INBOUND_CONTRACT_PLUGIN_VERSION = "0.22.4";

/**
 * The verbs Paseo's OWN ProviderInput union declares, restated because a union
 * has no runtime. Measured against the installed 0.16.0
 * (node_modules/@getpaseo/plugin/dist/server/provider.d.ts L221-L278).
 *
 * This list cannot drift silently in either direction. `satisfies` refuses a
 * string the union does not carry; `_unionIsCovered` below refuses a union verb
 * this list omits. So an SDK that grows or renames a verb is a `tsc --noEmit`
 * error naming the verb — never a wrong count in a log line, and never a
 * surprise at runtime.
 */
export const PASEO_DECLARED_VERBS = [
  "catalog",
  "sessions",
  "session.open",
  "session.prompt",
  "session.interrupt",
  "session.permission",
  "session.configure",
  "session.revert",
  "session.archive",
  "session.unarchive",
  "session.can_stop_runtime",
  "session.close",
  "request.cancel",
] as const satisfies readonly ProviderInput["type"][];

/** A union verb this list does not carry makes the alias below unsatisfiable. */
type AssertNoVerbMissed<T extends never> = T;
type _unionIsCovered = AssertNoVerbMissed<
  Exclude<ProviderInput["type"], (typeof PASEO_DECLARED_VERBS)[number]>
>;

/**
 * The verbs dispatch() routes: Paseo's declared ones plus the provider-owned
 * eighteen. A test parses the case labels out of server/provider.ts and fails if
 * this number and that file disagree.
 */
export const INBOUND_HANDLED_COUNT = PASEO_DECLARED_VERBS.length + INBOUND_VERBS.length;

/**
 * The version of the `@getpaseo/plugin` copy this process actually loaded, read
 * from the installed package's own package.json. Not a hardcoded path: the
 * module resolver answers for a hoisted install, a nested one and a PnP-managed
 * one alike, and the install directory is the fallback for the esbuild'd plugin
 * bundle, where `import.meta` is empty (internal/version.ts:19-25).
 *
 * `undefined` when neither route can be read: the caller says so in the boot
 * line rather than failing the boot.
 */
export function installedPluginVersion(): string | undefined {
  try {
    const entry = createRequire(import.meta.url).resolve("@getpaseo/plugin/server");
    const found = versionAt(entry);
    if (found !== undefined) return found;
  } catch {
    // No import.meta (the bundle), or no such export: fall through to the install.
  }
  const dir = pluginDirectory();
  if (dir === undefined) return undefined;
  return versionAt(join(dir, "node_modules", "@getpaseo", "plugin", "dist", "server", "index.js"));
}

/** The version in the nearest package.json at or above `from` named @getpaseo/plugin. */
function versionAt(from: string): string | undefined {
  let dir = dirname(from);
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (pkg.name === "@getpaseo/plugin" && typeof pkg.version === "string") return pkg.version;
    } catch {
      // No package.json at this level: keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** The boot-time assertion: one line, and whether it deserves a warning. */
export interface InboundContractReport {
  level: "info" | "warn";
  line: string;
}

/**
 * The one line the provider states when its host comes up: how many verbs it
 * handles, how many of those Paseo's union declares, and the `@getpaseo/plugin`
 * version the contract was written against.
 *
 * A different installed version makes it a warning, and so does an unreadable
 * one — a drift check that cannot run is exactly the state this line exists to
 * expose. One line either way, never a stack trace, never a throw.
 */
export function inboundContractReport(
  /** The installed version; `null` is "the copy could not be read". Defaults to the live read. */
  installed: string | null = installedPluginVersion() ?? null,
): InboundContractReport {
  const verbs =
    `${String(INBOUND_HANDLED_COUNT)} verbs — ` +
    `${String(PASEO_DECLARED_VERBS.length)} declared by @getpaseo/plugin, ` +
    `${String(INBOUND_VERBS.length)} provider-owned`;
  const written = `written against @getpaseo/plugin ${INBOUND_CONTRACT_PLUGIN_VERSION}`;
  if (installed === null) {
    return {
      level: "warn",
      line:
        `[dsh-web] inbound contract: ${verbs}; ${written} ` +
        "(the installed copy's version could not be read)",
    };
  }
  if (installed !== INBOUND_CONTRACT_PLUGIN_VERSION) {
    return {
      level: "warn",
      line:
        `[dsh-web] inbound contract: ${verbs}; ${written} but ${installed} is installed — ` +
        "re-check the union before trusting a new verb",
    };
  }
  return { level: "info", line: `[dsh-web] inbound contract: ${verbs}; ${written}` };
}
