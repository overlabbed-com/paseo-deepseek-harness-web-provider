#!/usr/bin/env node
/**
 * The hourly pipeline entrypoint the cluster runs:
 *
 *   node tools/surface/run-watch.mjs [--dry-run] [--no-pr] [--feed <url>] [--work-dir <dir>]
 *
 * 1. fetch the channel feed, parse version + zip url + sha512 + releaseDate
 * 2. if a snapshot for that version already exists in surface/ → "no change", exit 0
 * 3. download the zip, verify the feed sha512, pull Resources/app.asar out,
 *    read every @deepseek-ai/dsh-* typert.host.js, build the surface JSON
 * 4. diff against the previous snapshot, cross-reference provider-seams.json
 * 5. --dry-run or DRY_RUN=true: print the verdict + report to stdout, write
 *    nothing, exit 0. An unrecognised DRY_RUN value fails closed.
 *    --no-pr: write the artifacts (surface/, provider-seams.json) but skip
 *    commit/push/PR — the bootstrap path
 *    default: write, commit on a branch, push, open a PR (gh CLI locally;
 *    GITHUB_TOKEN + GITHUB_REPO env vars in the cluster)
 *
 * Exit codes: 0 = no change, dry-run, artifacts written, or PR opened;
 * nonzero = failure. One machine-readable summary JSON line is printed last.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, copyFile, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { isSafeFeedVersion, normalizeSha512, parseFeedYaml, redactCredentials } from './lib/feed.mjs';
import { buildSnapshotProvenance, latestSnapshot } from './lib/baseline.mjs';
import {
  createOrReusePullRequest,
  fileExistsOnBranch,
  findOpenPullRequest,
} from './lib/github.mjs';
import { latestRemoteSnapshot } from './lib/remote-baseline.mjs';
import { resolveRunOptions } from './lib/run-options.mjs';
import { unzipEntry } from './lib/zip.mjs';
import { SURFACE_EXTRACTOR_VERSION, extractSurface, surfaceCounts } from './extract-surface.mjs';
import { diffSurfaces, reportMarkdown } from './diff-surface.mjs';
import { buildSeams } from './provider-seams.mjs';

const exec = promisify(execFile);
const DEFAULT_FEED = 'https://download.deepseek.com/dsh-desk/feeds/mac-arm64/nightly-mac.yml';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function sha512File(file) {
  const hash = createHash('sha512');
  await pipeline((await import('node:fs')).createReadStream(file), hash);
  return hash.digest('hex');
}

async function sha256File(file) {
  const hash = createHash('sha256');
  await pipeline((await import('node:fs')).createReadStream(file), hash);
  return hash.digest('hex');
}

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`feed fetch failed: ${res.status} ${res.statusText} for ${url}`);
  return res.text();
}

async function downloadTo(url, outPath, expectedSize) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText} for ${url}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(outPath));
  if (expectedSize != null) {
    const s = await (await import('node:fs')).promises.stat(outPath);
    if (s.size !== expectedSize) {
      throw new Error(`download size mismatch: got ${s.size}, feed says ${expectedSize}`);
    }
  }
}

function summary(action, extra = {}) {
  const line = JSON.stringify({ tool: 'run-watch', action, ...extra });
  console.log(line);
}

function prBody(verdict, counts, prevVersion) {
  const lines = [];
  lines.push(`## DSH release surface — ${verdict.target}`, '');
  lines.push('Automated watch run (`tools/surface/run-watch.mjs`): extracted the wire surface from the release app.asar, diffed it against the previous snapshot, and cross-referenced the provider seams.', '');
  lines.push(`- Previous snapshot: ${prevVersion ?? 'none (baseline)'}`);
  lines.push(`- Surface: ${counts.packages} packages, ${counts.methods} methods, ${counts.parameters} parameters, ${counts.events} events`);
  lines.push(`- Endpoints: +${verdict.endpoints.added.length} / −${verdict.endpoints.removed.length} / ~${verdict.endpoints.changed.length} · Events: +${verdict.events.added.length} / −${verdict.events.removed.length} / ~${verdict.events.changed.length}`);
  lines.push(`- **Breaking against provider seams: ${verdict.breaking.length}**`);
  if (verdict.breaking.length > 0) {
    lines.push('', '### Breaking', '');
    for (const b of verdict.breaking) lines.push(`- ${b.kind}: \`${b.name}\` (${b.packages.join(', ')})`);
  }
  lines.push('', '### How this is consumed', '');
  lines.push('The cluster watcher image clones this repo at a pinned commit and runs `node tools/surface/run-watch.mjs` hourly against the live channel feed; this PR is its output. Merging updates the provider-repo baseline; the running image still carries its baked copy until the watcher image pin is bumped, so the watcher exits early once this snapshot is on `main` or this PR is open.', '');
  lines.push('### Artifacts', '');
  lines.push('- `surface/surface-<version>.json` — the canonical snapshot');
  lines.push('- `surface/report-<version>.md` — the human diff report');
  lines.push('- `provider-seams.json` — regenerated from the provider server code');
  return lines.join('\n') + '\n';
}

/**
 * Cluster-mode landing: create the branch, PUT the three artifacts through the
 * GitHub Contents API (base64 PUTs on the branch), then open the PR — no git,
 * no writes to the read-only image tree. Idempotent on branch re-runs: an
 * existing branch is reused ("Reference already exists") and the PUTs update
 * in place via the existing file's sha.
 */
async function commitAndPrViaApi({ repo, token, branch, feed, surfaceFile, reportFile, seamsFile, verdict, counts, previousVersion }) {
  const api = (path, opts = {}) => fetch(`https://api.github.com/repos/${repo}${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/vnd.github+json', ...(opts.headers ?? {}) },
  });
  const base = await (await api('/git/ref/heads/main')).json();
  if (!base?.object?.sha) throw new Error(`cannot read main ref: ${JSON.stringify(base).slice(0, 200)}`);
  const refRes = await api('/git/refs', { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: base.object.sha }) });
  if (!refRes.ok) {
    const text = await refRes.text();
    if (!text.includes('Reference already exists')) throw new Error(`branch create failed: ${refRes.status} ${text.slice(0, 200)}`);
  }
  const put = async (pathInRepo, content, message) => {
    const existing = await api(`/contents/${pathInRepo}?ref=${encodeURIComponent(branch)}`);
    const sha = existing.ok ? (await existing.json()).sha : undefined;
    const res = await api(`/contents/${pathInRepo}`, {
      method: 'PUT',
      body: JSON.stringify({
        message,
        content: Buffer.from(content, 'utf8').toString('base64'),
        branch,
        ...(sha ? { sha } : {}),
      }),
    });
    if (!res.ok) throw new Error(`contents put ${pathInRepo} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  };
  await put(`surface/${path.basename(surfaceFile)}`, await readFile(surfaceFile, 'utf8'), `surface: DSH ${feed.version} — snapshot`);
  await put(`surface/${path.basename(reportFile)}`, await readFile(reportFile, 'utf8'), `surface: DSH ${feed.version} — diff report`);
  await put('provider-seams.json', await readFile(seamsFile, 'utf8'), `surface: DSH ${feed.version} — refreshed seams`);
  const result = await createOrReusePullRequest({
    repo,
    token,
    branch,
    title: `surface: DSH ${feed.version} — watch snapshot + diff report`,
    body: prBody(verdict, counts, previousVersion),
  });
  const pr = result.pr;
  summary(result.created ? 'pr-opened' : 'pr-exists', { version: feed.version, previousVersion, counts, added: verdict.endpoints.added.length, removed: verdict.endpoints.removed.length, changed: verdict.endpoints.changed.length, breaking: verdict.breaking.length, prUrl: pr.html_url, prNumber: pr.number });
}

async function main() {
  const options = resolveRunOptions({ argv: process.argv.slice(2), env: process.env });
  const feedUrl = options.feed ?? process.env.DSH_FEED_URL ?? DEFAULT_FEED;
  const workDir = options.workDir ?? path.join(tmpdir(), 'dsh-surface-watch');
  // Cluster mode (--work-dir): the image's surface/ is read-only and carries only
  // the baked snapshot history, and the image ships no git. Artifacts land on the
  // work volume, seeded from the baked history so the no-change check and the diff
  // baseline survive; the commit goes through the GitHub Contents API.
  const clusterMode = Boolean(options.workDir);
  const surfaceDir = clusterMode ? path.join(workDir, 'surface') : path.join(REPO_ROOT, 'surface');
  await mkdir(workDir, { recursive: true });
  await mkdir(surfaceDir, { recursive: true });
  if (clusterMode) {
    const bakedDir = path.join(REPO_ROOT, 'surface');
    for (const f of await readdir(bakedDir)) {
      await copyFile(path.join(bakedDir, f), path.join(surfaceDir, f));
    }
  }

  const feedText = await fetchText(feedUrl);
  const feed = parseFeedYaml(feedText);
  if (!feed.version || !feed.url || !feed.sha512) {
    throw new Error(`feed parse incomplete: ${JSON.stringify({ ...feed, sha512: feed.sha512 ? '...' : null })}`);
  }
  if (!isSafeFeedVersion(feed.version)) {
    // The version becomes a file name under the work dir; reject separators
    // and traversal instead of letting a malformed feed pick the path.
    throw new Error(`feed version is not a safe release version: ${JSON.stringify(feed.version)}`);
  }

  await mkdir(surfaceDir, { recursive: true });
  const existing = await readdir(surfaceDir);
  if (existing.includes(`surface-${feed.version}.json`)) {
    summary('no-change', { version: feed.version, reason: 'baked-baseline' });
    return;
  }

  const repo = process.env.GITHUB_REPO;
  const token = process.env.GITHUB_TOKEN;
  const branch = `surface/auto-${feed.version}`;
  // The running image carries a baked baseline, so a merged snapshot does not
  // reach it until the image pin moves. Ask GitHub first: an open PR or a
  // snapshot already on main means this release is done, and the 363 MB zip
  // must not be downloaded again.
  if (repo && token) {
    const openPr = await findOpenPullRequest({ repo, token, branch });
    if (openPr) {
      summary('no-change', {
        version: feed.version,
        reason: 'open-pr',
        prUrl: openPr.html_url,
        prNumber: openPr.number,
      });
      return;
    }
    if (await fileExistsOnBranch({ repo, token, filePath: `surface/surface-${feed.version}.json` })) {
      summary('no-change', { version: feed.version, reason: 'main-baseline' });
      return;
    }
  }

  const zipPath = path.join(workDir, `dsh-${feed.version}.zip`);
  const asarPath = path.join(workDir, `app-${feed.version}.asar`);
  const feedSha512 = normalizeSha512(feed.sha512);
  let zipSha512;
  {
    // Dry-run still measures the real release; it only skips repo writes.
    await downloadTo(feed.url, zipPath, feed.size);
    zipSha512 = await sha512File(zipPath);
    if (zipSha512 !== feedSha512) {
      throw new Error(`sha512 mismatch for ${feed.url}: expected ${feedSha512}, got ${zipSha512}`);
    }
    await unzipEntry(zipPath, 'app.asar', asarPath);
  }
  const surface = await extractSurface(asarPath, { version: feed.version, releaseDate: feed.releaseDate });
  const counts = surfaceCounts(surface);
  if (counts.packages === 0) throw new Error('extracted surface has zero packages — asar layout changed, aborting');

  let previous;
  let prevSurface;
  if (clusterMode && repo && token) {
    previous = await latestRemoteSnapshot({ repo, token });
    if (previous) {
      prevSurface = previous.surface;
    } else {
      previous = await latestSnapshot(surfaceDir);
      prevSurface = previous
        ? JSON.parse(await readFile(previous.file, 'utf8'))
        : { version: null, releaseDate: null, packages: {} };
    }
  } else {
    previous = await latestSnapshot(surfaceDir);
    prevSurface = previous
      ? JSON.parse(await readFile(previous.file, 'utf8'))
      : { version: null, releaseDate: null, packages: {} };
  }
  const seamsReadPath = path.join(REPO_ROOT, 'provider-seams.json');
  const seamsPath = clusterMode ? path.join(workDir, 'provider-seams.json') : seamsReadPath;
  let seams;
  let seamsText;
  let seamsSource;
  try {
    seamsText = await readFile(seamsReadPath, 'utf8');
    seams = JSON.parse(seamsText);
    seamsSource = 'committed';
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`invalid provider-seams.json: ${error?.message ?? error}`);
    seams = await buildSeams(REPO_ROOT); // no baseline committed yet — scan live
    seamsText = JSON.stringify(seams);
    seamsSource = 'live';
  }
  surface.provenance = buildSnapshotProvenance({
    feedUrl,
    version: feed.version,
    releaseDate: feed.releaseDate,
    feedSha512,
    zipSha512,
    zipSha256: await sha256File(zipPath),
    asarSha256: await sha256File(asarPath),
    seamsSha256: sha256Text(seamsText),
    seamsSource,
    extractor: 'tools/surface/extract-surface.mjs',
    extractorVersion: SURFACE_EXTRACTOR_VERSION,
  });
  const verdict = diffSurfaces(prevSurface, surface, seams);

  const notes = [
    'Method/package counts are counted from what the release actually carries; they drift between releases and are never hardcoded.',
    previous ? `Compared against committed snapshot ${previous.version}.` : 'Baseline run: no previous snapshot existed, so every endpoint counts as added.',
    'The 0.2.2-rc.2 memory figure of 42 services / 223 endpoints predates this toolchain and was never reproducible; rc.3 counts above are the measured ground truth. The count drift between rc.2 and rc.3 is exactly why the watcher exists.',
  ];
  const report = reportMarkdown(verdict, { notes });

  if (options.dryRun) {
    process.stdout.write(JSON.stringify(verdict, null, 2) + '\n');
    process.stdout.write('---REPORT---\n' + report);
    summary('dry-run', { version: feed.version, previousVersion: previous?.version ?? null, counts, added: verdict.endpoints.added.length, removed: verdict.endpoints.removed.length, changed: verdict.endpoints.changed.length, breaking: verdict.breaking.length });
    return;
  }

  const surfaceFile = path.join(surfaceDir, `surface-${feed.version}.json`);
  const reportFile = path.join(surfaceDir, `report-${feed.version}.md`);
  await writeFile(surfaceFile, JSON.stringify(surface, null, 2) + '\n');
  await writeFile(reportFile, report);
  const freshSeams = await buildSeams(REPO_ROOT);
  await writeFile(seamsPath, JSON.stringify(freshSeams, null, 2) + '\n');

  if (options.noPr) {
    summary('artifacts-written', { version: feed.version, previousVersion: previous?.version ?? null, counts, added: verdict.endpoints.added.length, removed: verdict.endpoints.removed.length, changed: verdict.endpoints.changed.length, breaking: verdict.breaking.length });
    return;
  }

  // Commit on a branch and open a PR. With GITHUB_TOKEN + GITHUB_REPO use the
  // GitHub Contents API everywhere (the cluster has no git and a read-only
  // tree; locally it avoids putting the token in a git argv or a push URL).
  // Without them, commit on a local branch and push through the gh CLI.
  if (repo && token) {
    await commitAndPrViaApi({ repo, token, branch, feed, surfaceFile, reportFile, seamsFile: seamsPath, verdict, counts, previousVersion: previous?.version ?? null });
    return;
  }
  const existingPr = await exec(
    'gh',
    ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url'],
    { cwd: REPO_ROOT },
  ).catch(() => ({ stdout: '' }));
  const existingPrUrl = existingPr.stdout.trim();
  if (existingPrUrl) {
    summary('pr-exists', { version: feed.version, previousVersion: previous?.version ?? null, counts, added: verdict.endpoints.added.length, removed: verdict.endpoints.removed.length, changed: verdict.endpoints.changed.length, breaking: verdict.breaking.length, prUrl: existingPrUrl });
    return;
  }
  // The local gh path writes into the worktree, so create the branch and
  // commit the three artifacts before pushing it (finding 19: pushing a
  // never-created branch could not succeed).
  await exec('git', ['checkout', '-B', branch], { cwd: REPO_ROOT });
  await exec('git', ['add', surfaceFile, reportFile, seamsPath], { cwd: REPO_ROOT });
  await exec(
    'git',
    ['commit', '-m', `surface: DSH ${feed.version} — watch snapshot + diff report`],
    { cwd: REPO_ROOT },
  );
  await exec('git', ['push', '-u', 'origin', branch], { cwd: REPO_ROOT });
  const bodyPath = path.join(workDir, `pr-body-${feed.version}.md`);
  await writeFile(bodyPath, prBody(verdict, counts, previous?.version ?? null));
  const pr = await exec('gh', ['pr', 'create', '--base', 'main', '--head', branch, '--title', `surface: DSH ${feed.version} — watch snapshot + diff report`, '--body-file', bodyPath], { cwd: REPO_ROOT });
  const prUrl = pr.stdout.trim().split('\n').pop();
  summary('pr-opened', { version: feed.version, previousVersion: previous?.version ?? null, counts, added: verdict.endpoints.added.length, removed: verdict.endpoints.removed.length, changed: verdict.endpoints.changed.length, breaking: verdict.breaking.length, prUrl });
}

try {
  await main();
} catch (error) {
  // Never let a credential embedded in a command or URL reach the logs.
  const detail = redactCredentials(error?.stack ?? error);
  console.error(`run-watch failed: ${detail}`);
  summary('failed', { error: String(error?.message ?? error).slice(0, 300) });
  process.exit(1);
}
