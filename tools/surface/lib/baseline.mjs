import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(String(value));
  if (!match) return null;
  return {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareIdentifier(a, b) {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return Number(a) - Number(b);
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Semver ordering for DSH versions such as 0.2.2-rc.5 (numeric prerelease). */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) {
    return String(a).localeCompare(String(b), undefined, { numeric: true });
  }
  for (let i = 0; i < 3; i++) {
    if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] - right.numbers[i];
  }
  if (left.prerelease.length === 0 && right.prerelease.length > 0) return 1;
  if (left.prerelease.length > 0 && right.prerelease.length === 0) return -1;
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i++) {
    const l = left.prerelease[i];
    const r = right.prerelease[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const order = compareIdentifier(l, r);
    if (order !== 0) return order;
  }
  return 0;
}

/**
 * Read the newest committed snapshot by version. releaseDate is not a reliable
 * ordering key: rc.5 carries null, which previously sorted last and made the
 * next release diff against rc.3. A corrupt snapshot fails the run instead of
 * being skipped silently.
 */
export async function latestSnapshot(surfaceDir) {
  const snapshots = [];
  for (const name of await readdir(surfaceDir)) {
    const match = /^surface-(.+)\.json$/.exec(name);
    if (!match) continue;
    const file = path.join(surfaceDir, name);
    let raw;
    try {
      raw = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      throw new Error(`invalid snapshot ${name}: ${error instanceof Error ? error.message : error}`);
    }
    const version = match[1];
    if (raw.version != null && raw.version !== version) {
      throw new Error(`snapshot ${name} declares version ${raw.version}, expected ${version}`);
    }
    snapshots.push({
      version,
      file,
      releaseDate: raw.releaseDate ?? null,
      provenance: raw.provenance ?? null,
    });
  }
  snapshots.sort(
    (a, b) =>
      compareVersions(b.version, a.version) ||
      String(b.releaseDate ?? "").localeCompare(String(a.releaseDate ?? "")),
  );
  return snapshots[0] ?? null;
}

/** The inputs a snapshot needs for its baseline provenance to be auditable. */
export function buildSnapshotProvenance({
  feedUrl,
  version,
  releaseDate,
  feedSha512,
  zipSha512,
  zipSha256,
  asarSha256,
  seamsSha256,
  seamsSource,
  extractor,
  extractorVersion,
}) {
  return {
    feedUrl,
    version,
    releaseDate,
    feedSha512,
    zipSha512,
    zipSha256,
    asarSha256,
    seamsSha256,
    seamsSource,
    extractor,
    extractorVersion,
  };
}
