import { compareVersions } from "./baseline.mjs";
import { listDirectoryOnBranch, readFileFromBranch } from "./github.mjs";

/**
 * The previous baseline is the highest `surface-<version>.json` on main, read
 * through the Contents API. The image's baked surface/ is only a fallback for
 * local runs; in the cluster it can lag an image-pin bump indefinitely.
 */
export async function latestRemoteSnapshot({
  repo,
  token,
  branch = "main",
  fetchImpl = globalThis.fetch,
}) {
  const entries = await listDirectoryOnBranch({
    repo,
    token,
    directory: "surface",
    branch,
    fetchImpl,
  });
  const snapshots = entries
    .map((entry) => {
      const match = /^surface-(.+)\.json$/.exec(entry.name);
      return match ? { version: match[1], filePath: entry.path } : null;
    })
    .filter(Boolean)
    .sort((a, b) => compareVersions(b.version, a.version));
  if (snapshots.length === 0) return null;

  const latest = snapshots[0];
  const text = await readFileFromBranch({
    repo,
    token,
    filePath: latest.filePath,
    branch,
    fetchImpl,
  });
  if (text === null) throw new Error(`snapshot ${latest.filePath} disappeared from ${branch}`);
  const surface = JSON.parse(text);
  if (surface.version != null && surface.version !== latest.version) {
    throw new Error(
      `remote snapshot ${latest.filePath} declares version ${surface.version}, expected ${latest.version}`,
    );
  }
  return { version: latest.version, filePath: latest.filePath, surface };
}
