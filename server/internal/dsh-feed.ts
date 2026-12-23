import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * DSH release-feed helpers shared by the Paseo Installation contract and the
 * provider-owned runtime manager. Everything here is pure except
 * `readDesktopChannel`, which only reads DSH Desktop's settings file.
 */

export type UpdateChannel = "stable" | "develop" | "nightly";

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build?: string;
}

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** Strict SemVer 2.0.0 parsing (leading `v` and whitespace are rejected). */
export function parseSemVer(value: string): SemVer | undefined {
  if (typeof value !== "string") return undefined;
  const match = SEMVER_RE.exec(value);
  if (match === null) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split("."),
    ...(match[5] === undefined ? {} : { build: match[5] }),
  };
}

export function isValidSemVer(value: string): boolean {
  return parseSemVer(value) !== undefined;
}

function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * SemVer precedence. Returns -1/0/1, or undefined when either side is not a
 * valid SemVer version (callers must fail closed instead of guessing).
 */
export function compareSemVer(left: string, right: string): number | undefined {
  const a = parseSemVer(left);
  const b = parseSemVer(right);
  if (a === undefined || b === undefined) return undefined;
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const length = Math.max(aPre.length, bPre.length);
  for (let index = 0; index < length; index += 1) {
    const aPart = aPre[index];
    const bPart = bPre[index];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    const order = compareIdentifiers(aPart, bPart);
    if (order !== 0) return order;
  }
  return 0;
}

/** True only for a plain SemVer string safe to use as one path segment. */
export function isSafeVersion(version: unknown): version is string {
  return typeof version === "string" && isValidSemVer(version);
}

export interface ParsedFeed {
  version: string | null;
  releaseDate: string | null;
  url: string | null;
  sha512: string | null;
  size: number | null;
}

interface FeedFields {
  version: string | null;
  releaseDate: string | null;
  path: string | null;
  sha512: string | null;
  size: string | number | null;
  files: Array<Record<string, string | number>>;
  [key: string]: unknown;
}

/**
 * Minimal YAML-subset parser for the electron-builder DSH release feed. The
 * live feed uses folded scalars (`url: >-` / `sha512: >-`) and a single
 * `files:` list; unknown keys are ignored. Ported from
 * tools/surface/lib/feed.mjs so the shipped plugin does not depend on tools/.
 */
export function parseFeedYaml(text: string): ParsedFeed {
  const feed: FeedFields = {
    version: null,
    releaseDate: null,
    path: null,
    sha512: null,
    size: null,
    files: [],
  };
  let item: Record<string, string | number> | null = null;
  let fold:
    | { indent: number; parts: string[]; assign: (value: string) => void }
    | null = null;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "") continue;
    const indent = raw.length - raw.trimStart().length;
    if (fold !== null) {
      if (indent > fold.indent) {
        fold.parts.push(raw.trim());
        continue;
      }
      fold.assign(fold.parts.join(" "));
      fold = null;
    }
    const isItem = /^\s*-\s*/.test(raw);
    const kv = /^\s*(?:-\s+)?([A-Za-z][\w-]*):\s*(.*)$/.exec(raw);
    if (kv === null) continue;
    const key = kv[1] as string;
    let value = (kv[2] as string).trim();
    let target: Record<string, unknown>;
    if (isItem) {
      item = {};
      feed.files.push(item);
      target = item;
    } else if (indent === 0) {
      item = null;
      target = feed;
    } else {
      target = item ?? (feed as unknown as Record<string, unknown>);
    }
    if (value === ">-" || value === ">" || value === "|-" || value === "|") {
      // Continuations are indented past the KEY's column, not the line's:
      // `  - url: >-` has the key at column 4, so `    size:` ends the fold.
      const keyColumn = raw.indexOf(key);
      fold = {
        indent: keyColumn,
        parts: [],
        assign: (folded: string) => {
          target[key] = folded;
        },
      };
      continue;
    }
    if (value === "") continue;
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    target[key] = value;
  }
  if (fold !== null) fold.assign(fold.parts.join(" "));
  const file = feed.files[0] ?? {};
  const sizeValue = file["size"] ?? feed.size;
  const size =
    typeof sizeValue === "number"
      ? sizeValue
      : typeof sizeValue === "string" && /^\d+$/.test(sizeValue)
        ? Number(sizeValue)
        : null;
  return {
    version: feed.version,
    releaseDate: feed.releaseDate,
    url: (file["url"] as string | undefined) ?? feed.path,
    sha512: (file["sha512"] as string | undefined) ?? feed.sha512,
    size,
  };
}

/**
 * Feed hashes are base64 sha512; crypto streams produce hex. Accept either,
 * return lowercase hex, and reject anything that is not a sha512 digest.
 */
export function normalizeSha512(value: string): string | undefined {
  if (typeof value !== "string") return undefined;
  if (/^[0-9a-f]{128}$/i.test(value)) return value.toLowerCase();
  if (/^[A-Za-z0-9+/]{86}==$/.test(value)) {
    const decoded = Buffer.from(value, "base64");
    if (decoded.length === 64) return decoded.toString("hex");
  }
  return undefined;
}

/** The only artifact origin the managed updater will download from. */
export function isAllowedArtifactUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "download.deepseek.com" &&
      (url.port === "" || url.port === "443") &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

export interface FeedTarget {
  target: "mac-arm64" | "mac-x64" | "win-x64" | "win-arm64";
  feed: (channel: UpdateChannel) => string;
}

/** Map the host platform/arch to the DSH feed target and filename. */
export function feedTargetFor(platform: string, arch: string): FeedTarget | undefined {
  if (platform === "darwin" && arch === "arm64") {
    return { target: "mac-arm64", feed: (channel) => `${channel}-mac.yml` };
  }
  if (platform === "darwin" && arch === "x64") {
    return { target: "mac-x64", feed: (channel) => `${channel}-mac.yml` };
  }
  if (platform === "win32" && arch === "x64") {
    return { target: "win-x64", feed: (channel) => `${channel}.yml` };
  }
  if (platform === "win32" && arch === "arm64") {
    return { target: "win-arm64", feed: (channel) => `${channel}.yml` };
  }
  return undefined;
}

export const FEED_BASE = "https://download.deepseek.com/dsh-desk/feeds";

export function feedUrlFor(platform: string, arch: string, channel: UpdateChannel): string | undefined {
  const target = feedTargetFor(platform, arch);
  if (target === undefined) return undefined;
  return `${FEED_BASE}/${target.target}/${target.feed(channel)}`;
}

export interface DesktopEnvironment {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** DSH Desktop's per-platform Electron user-data settings path. */
export function desktopSettingsPath(options: DesktopEnvironment = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "@deepseek-ai", "dsh-desktop", "desktop", "settings.json");
  }
  if (platform === "win32") {
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    return join(appData, "@deepseek-ai", "dsh-desktop", "desktop", "settings.json");
  }
  const xdg = env.XDG_CONFIG_HOME;
  const configHome = xdg !== undefined && xdg !== "" ? xdg : join(home, ".config");
  return join(configHome, "@deepseek-ai", "dsh-desktop", "desktop", "settings.json");
}

export type ChannelResolution =
  | { status: "ok"; channel: UpdateChannel }
  | { status: "unknown"; message: string };

/**
 * Resolve the active channel from a parsed settings document. Missing
 * settings/channel means stable; malformed documents or an unknown channel are
 * refused rather than guessed; nightly requires version "1" and
 * updates.channelUnlocked === true (locked/legacy nightly -> stable).
 */
export function channelFromSettingsDocument(raw: unknown): ChannelResolution {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { status: "unknown", message: "DSH Desktop settings are not a JSON object" };
  }
  const doc = raw as { version?: unknown; updates?: unknown };
  let updates: Record<string, unknown> = {};
  if (doc.updates !== undefined) {
    if (typeof doc.updates !== "object" || doc.updates === null || Array.isArray(doc.updates)) {
      return { status: "unknown", message: "DSH Desktop settings updates field is not an object" };
    }
    updates = doc.updates as Record<string, unknown>;
  }
  const channel = updates.channel;
  if (channel === undefined) return { status: "ok", channel: "stable" };
  if (channel === "stable" || channel === "develop") return { status: "ok", channel };
  if (channel === "nightly") {
    const unlocked = doc.version === "1" && updates.channelUnlocked === true;
    return { status: "ok", channel: unlocked ? "nightly" : "stable" };
  }
  return { status: "unknown", message: `Unknown DSH update channel in settings: ${JSON.stringify(channel)}` };
}

export type ChannelReadResult = ChannelResolution & { settingsPath: string };

/** Read the DSH Desktop settings file and resolve the update channel. */
export function readDesktopChannel(
  options: DesktopEnvironment & { settingsPath?: string } = {},
): ChannelReadResult {
  const settingsPath = options.settingsPath ?? desktopSettingsPath(options);
  let text: string;
  try {
    text = readFileSync(settingsPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "ok", channel: "stable", settingsPath };
    return {
      status: "unknown",
      message: `Could not read DSH Desktop settings at ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`,
      settingsPath,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      status: "unknown",
      message: `DSH Desktop settings at ${settingsPath} are malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
      settingsPath,
    };
  }
  const resolved = channelFromSettingsDocument(parsed);
  return { ...resolved, settingsPath };
}

export type ExecFileLike = (
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeout?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  url?: string;
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Combine a caller signal with an internal timeout, cleaning both up. */
export function withTimeout(
  caller: AbortSignal | undefined,
  timeoutMs: number,
  message = "timed out",
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(message));
  }, timeoutMs);
  timer.unref?.();
  const onAbort = (): void => controller.abort(caller?.reason ?? new Error("aborted"));
  if (caller !== undefined) {
    if (caller.aborted) controller.abort(caller.reason ?? new Error("aborted"));
    else caller.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onAbort);
    },
    didTimeout: () => timedOut,
  };
}
