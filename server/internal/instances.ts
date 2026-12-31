import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type {
  ProviderConfigField,
  ProviderInstanceContext,
  ProviderInstanceHooks,
  ResolvedProviderInstance,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

/**
 * Paseo 0.23.2 provider instances for DSH: each configured copy of the
 * dsh-web provider can point at its own DSH home, choose a default profile and
 * decide how outward-facing rows are treated at boot.
 *
 * Why the launch environment is the carrier. resolveInstance() returns `env`
 * and `unsetEnv`, and Paseo layers the user's explicit instance env on top. The
 * DSH home is read by DSH itself from DSH_HOME, so it rides that contract; the
 * two provider-owned defaults ride PASEO_DSH_PROFILE and PASEO_DSH_ISOLATE, and
 * provider.ts reads them back with instanceDefaultsFromEnv() to merge under a
 * session's providerOptions.
 *
 * Deliberately absent: prepareInstance, cleanupInstance and signInCommand. A
 * configured DSH home is the user's existing home — credentials, profiles and
 * sessions they already own. This provider only checks that it exists; it never
 * creates it, writes into it, or owns its cleanup. The launch writes nothing.
 */

/** The environment variable carrying the instance's default DSH profile. */
export const PASEO_DSH_PROFILE = "PASEO_DSH_PROFILE";
/** The environment variable carrying the instance's outward-row isolation choice. */
export const PASEO_DSH_ISOLATE = "PASEO_DSH_ISOLATE";

/** Instance settings keys: the same strings the schema and fields use. */
export const DSH_HOME_FIELD = "dshHome";
export const DEFAULT_PROFILE_FIELD = "defaultProfile";
export const ISOLATION_FIELD = "isolation";

/** The three isolation choices, also the accepted env values. */
const ISOLATION_VALUES = ["auto", "on", "off"] as const;
export type DshIsolation = (typeof ISOLATION_VALUES)[number];

/** The shape the schema counts as a safe DSH profile name. */
const PROFILE_NAME_RULE = 'a non-empty name with no path separators and not "." or ".."';

/**
 * The settings form. Descriptors are plain data (no functions, no defaults
 * hidden in code) so Paseo can ship them over the wire to render the form and
 * apply the declared defaults itself.
 */
export const DSH_INSTANCE_FIELDS: ProviderConfigField[] = [
  {
    type: "text",
    key: DSH_HOME_FIELD,
    label: "DSH home",
    required: false,
    placeholder: "~/.dsh",
    description:
      "An existing DSH home on the Paseo daemon machine (absolute path or ~/...). " +
      "It holds DSH credentials, profiles and sessions. Leave empty to use the ambient DSH home.",
  },
  {
    type: "text",
    key: DEFAULT_PROFILE_FIELD,
    label: "Default profile",
    placeholder: "web",
    description:
      "DSH profile booted for new sessions. A per-session profile option overrides this default.",
  },
  {
    type: "select",
    key: ISOLATION_FIELD,
    label: "Outward-row isolation",
    default: "auto",
    options: [
      { value: "auto", label: "Auto-detect" },
      { value: "on", label: "Isolate" },
      { value: "off", label: "Leave profile unchanged" },
    ],
    description:
      "Stop the booted profile from loading outward-facing rows. Auto-detect leaves them " +
      "intact when a relay or remote-transport row is what connects the profile.",
  },
];

/**
 * A profile name becomes a path segment under `<DSH home>/profiles/`, so a
 * separator or a dot segment would escape the configured home. Reject those
 * here rather than letting DSH resolve a profile outside the selected home.
 */
function isSafeProfileName(value: string): boolean {
  if (value.trim() !== value) return false;
  if (value === "" || value === "." || value === "..") return false;
  if (value.includes("\0")) return false;
  return !/[\\/]/u.test(value);
}

export const DshInstanceSettingsSchema = z.object({
  dshHome: z
    .string()
    .trim()
    // A blank form field means "use the ambient DSH home", the same as leaving
    // the key out; normalize it so both paths take the same branch.
    .transform((value) => (value === "" ? undefined : value))
    .optional(),
  defaultProfile: z
    .string()
    .trim()
    .optional()
    // Paseo's optional text field submits an empty string when left blank;
    // that means the provider default, not an invalid profile name.
    .transform((value) => (value === undefined || value === "" ? "web" : value))
    .refine(isSafeProfileName, `Default profile must be ${PROFILE_NAME_RULE}`),
  isolation: z.enum(ISOLATION_VALUES).default("auto"),
});

export type DshInstanceSettings = z.infer<typeof DshInstanceSettingsSchema>;

/** Test seams: both default to the real OS/filesystem calls. */
export interface DshInstanceHookOptions {
  /** Replaces os.homedir() for `~` expansion. */
  homedir?: () => string;
  /** Replaces fs.statSync() for the existing-directory check. */
  stat?: (path: string) => { isDirectory(): boolean };
}

/** The provider-option defaults an instance launch environment carries. */
export interface DshInstanceDefaults {
  profile?: string;
  isolate?: boolean | "auto";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function normalizeDefaultProfile(raw: string | undefined): string {
  // resolveInstance sees settings the schema already validated; still apply the
  // default and the safety rule here so a direct caller (or a schema-bypassing
  // test) gets the same answer instead of an unchecked env value.
  const profile = raw === undefined ? "web" : raw.trim();
  if (profile === "") return "web";
  if (!isSafeProfileName(profile)) {
    throw new Error(
      `Default profile must be ${PROFILE_NAME_RULE} (got ${JSON.stringify(profile)})`,
    );
  }
  return profile;
}

function isIsolation(value: unknown): value is DshIsolation {
  return value === "auto" || value === "on" || value === "off";
}

function normalizeIsolation(raw: unknown): DshIsolation {
  if (raw === undefined) return "auto";
  if (isIsolation(raw)) return raw;
  throw new Error(
    `Outward-row isolation must be one of ${ISOLATION_VALUES.join(", ")} (got ${JSON.stringify(raw)})`,
  );
}

/**
 * `~` and `~/...` expand against the daemon machine's home because the value is
 * read on that machine. Anything else must already be absolute: a relative path
 * would resolve against the daemon's working directory and silently pick the
 * wrong home. `~user` is not expanded and is rejected as non-absolute.
 */
function resolveDshHomePath(raw: string, home: string): string {
  const value = raw.trim();
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  if (isAbsolute(value)) return value;
  throw new Error(
    `DSH home must be an absolute path or start with "~/" ` +
      `(relative paths and "~user" are not expanded): ${JSON.stringify(value)}`,
  );
}

/**
 * The home must already exist as a directory: resolveInstance never creates
 * one. A path that is missing or is a file would otherwise fail later inside
 * the DSH host with a much less actionable message.
 */
function requireExistingDshHome(
  path: string,
  stat: (path: string) => { isDirectory(): boolean },
): void {
  let info: { isDirectory(): boolean };
  try {
    info = stat(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(
        `DSH home does not exist: ${path}. It must point to an existing directory on the Paseo daemon machine.`,
      );
    }
    throw new Error(`DSH home could not be inspected: ${path}: ${errorMessage(error)}`);
  }
  if (!info.isDirectory()) {
    throw new Error(
      `DSH home is not a directory: ${path}. It must point to an existing directory on the Paseo daemon machine.`,
    );
  }
}

/**
 * The ProviderInstanceHooks for the dsh-web provider. resolveInstance is pure
 * apart from one stat of an explicitly configured home: no writes, no secret
 * reads and no launch args.
 */
export function createDshInstanceHooks(
  options: DshInstanceHookOptions = {},
): ProviderInstanceHooks<DshInstanceSettings> {
  const homeDirectory = options.homedir ?? homedir;
  const stat = options.stat ?? ((path: string) => statSync(path));

  return {
    instanceSettings: {
      fields: DSH_INSTANCE_FIELDS,
      schema: DshInstanceSettingsSchema,
    },
    resolveInstance(ctx: ProviderInstanceContext<DshInstanceSettings>): ResolvedProviderInstance {
      const profile = normalizeDefaultProfile(ctx.settings.defaultProfile);
      const isolation = normalizeIsolation(ctx.settings.isolation);
      const configuredHome = ctx.settings.dshHome?.trim() ?? "";
      const env: Record<string, string> = {
        [PASEO_DSH_PROFILE]: profile,
        [PASEO_DSH_ISOLATE]: isolation,
      };
      if (configuredHome === "") {
        // Ambient DSH home: leave the daemon's environment and its credential
        // lookup exactly as found.
        return { env };
      }
      const resolvedHome = resolveDshHomePath(configuredHome, homeDirectory());
      requireExistingDshHome(resolvedHome, stat);
      env.DSH_HOME = resolvedHome;
      return {
        env,
        // An ambient DEEPSEEK_API_KEY would override the credential store in
        // the selected home. Unset it so that home's credentials are the only
        // source; Paseo layers the user's explicit instance env afterwards and
        // that still wins, as ResolvedProviderInstance documents.
        unsetEnv: ["DEEPSEEK_API_KEY"],
      };
    },
  };
}

/** The provider's live instance hooks, using os.homedir() and fs.statSync(). */
export const dshInstanceHooks: ProviderInstanceHooks<DshInstanceSettings> =
  createDshInstanceHooks();

/**
 * Reads instance defaults back from a launch environment. provider.ts merges
 * them under a session's providerOptions, so the instance supplies the default
 * profile and isolation while a per-session option still overrides it.
 *
 * Invalid values are ignored rather than rejected: a malformed env var must not
 * stop a session from opening, and the built-in defaults (`web`, `"auto"`) are
 * the safe fallback.
 */
export function instanceDefaultsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): DshInstanceDefaults {
  const defaults: DshInstanceDefaults = {};
  const rawProfile = env[PASEO_DSH_PROFILE];
  if (typeof rawProfile === "string") {
    const profile = rawProfile.trim();
    if (isSafeProfileName(profile)) defaults.profile = profile;
  }
  const rawIsolate = env[PASEO_DSH_ISOLATE];
  if (typeof rawIsolate === "string") {
    // Accept only the spellings resolveInstance emits plus the two boolean
    // words; anything else is ignored rather than guessed at.
    switch (rawIsolate.trim()) {
      case "on":
      case "true":
        defaults.isolate = true;
        break;
      case "off":
      case "false":
        defaults.isolate = false;
        break;
      case "auto":
        defaults.isolate = "auto";
        break;
      default:
        break;
    }
  }
  return defaults;
}
