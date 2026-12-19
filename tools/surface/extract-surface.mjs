#!/usr/bin/env node
/**
 * Extract the canonical DSH wire surface from a release.
 *
 *   node extract-surface.mjs --asar /path/app.asar --version 0.2.2-rc.3 \
 *        --release-date 2026-11-13T07:40:14.455Z [--out surface.json]
 *   node extract-surface.mjs --dir /path/extracted-typert/ [...]   # already-extracted typert.host.js files
 *
 * Reads every @deepseek-ai/dsh-* package's lib/typert.host.js out of the asar
 * (pure-JS @electron/asar, no native deps, no full extraction) and parses the
 * createTypertRemoteInfo route table plus the TYPERT reflection dump in each.
 * Package count drifts between releases by design — it is never hardcoded.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseTypertHost } from './lib/typert.mjs';

/** Bump when the extracted surface shape changes; recorded in snapshot provenance. */
export const SURFACE_EXTRACTOR_VERSION = '1';

/** Merge parsed per-package records into the canonical surface document. @param {any[]} records @param {any} meta @returns {any} */
export function buildSurface(records, meta) {
  const packages = {};
  for (const rec of records) {
    if (!rec.package) continue;
    const existing = packages[rec.package];
    if (!existing) {
      packages[rec.package] = { methods: rec.methods, events: rec.events };
      continue;
    }
    // Two files claiming one package name: merge, last write wins per key.
    packages[rec.package] = {
      methods: { ...existing.methods, ...rec.methods },
      events: rec.events.length > 0 ? rec.events : existing.events,
    };
  }
  return {
    version: meta.version ?? null,
    releaseDate: meta.releaseDate ?? null,
    ...(meta.hostPackages ? { hostPackages: meta.hostPackages } : {}),
    packages,
  };
}

/** @param {any} surface @returns {{packages: number, methods: number, parameters: number}} */
export function surfaceCounts(surface) {
  let methods = 0;
  let parameters = 0;
  for (const pkg of Object.values(surface.packages)) {
    methods += Object.keys(pkg.methods).length;
    for (const m of Object.values(pkg.methods)) parameters += m.parameters.length;
  }
  const events = Object.values(surface.packages).reduce((n, p) => n + p.events.length, 0);
  return { packages: Object.keys(surface.packages).length, methods, parameters, events };
}

async function extractFromAsar(asarPath) {
  const asar = await import('@electron/asar');
  const names = asar
    .listPackage(asarPath)
    .filter((p) => p.includes('@deepseek-ai' + '/dsh-') && p.endsWith('typert.host.js'));
  const records = [];
  const hostPackages = {};
  const seenPkgs = new Set();
  for (const name of names) {
    // listPackage names carry a leading slash; extractFile wants the archive-relative path.
    const rel = name.replace(/^\//, '');
    records.push(parseTypertHost(asar.extractFile(asarPath, rel).toString('utf8')));
    // The release's internal package versions: dsh/node_modules/@deepseek-ai/dsh-<pkg>/package.json
    // (derived from each typert path) — archived so a future "what changed inside" is a diff.
    const pkgJsonPath = rel.replace(/lib\/typert\.host\.js$/, 'package.json');
    const pkgName = (pkgJsonPath.match(/@deepseek-ai\/(dsh-[a-z0-9-]+)\//) ?? [])[1];
    if (pkgName && !seenPkgs.has(pkgName)) {
      seenPkgs.add(pkgName);
      try {
        hostPackages[`@deepseek-ai/${pkgName}`] = JSON.parse(asar.extractFile(asarPath, pkgJsonPath).toString('utf8')).version ?? null;
      } catch { hostPackages[`@deepseek-ai/${pkgName}`] = null; }
    }
  }
  return { records, hostPackages };
}

async function extractFromDir(dir) {
  const records = [];
  async function walk(d) {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name === 'typert.host.js') {
        records.push(parseTypertHost(await readFile(full, 'utf8')));
      }
    }
  }
  await walk(dir);
  return records;
}

export async function extractSurface(source, meta) {
  const s = await stat(source);
  const { records, hostPackages } = s.isDirectory()
    ? { records: await extractFromDir(source), hostPackages: null }
    : await extractFromAsar(source);
  if (records.length === 0) throw new Error(`extract: no typert.host.js files found in ${source}`);
  return buildSurface(records, { ...meta, hostPackages });
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--asar' || argv[i] === '--dir' || argv[i] === '--version' || argv[i] === '--release-date' || argv[i] === '--out') {
      args[argv[i].slice(2)] = argv[++i];
    }
  }
  return args;
}

if (process.argv[1] && process.argv[1].endsWith('extract-surface.mjs')) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.asar && !args.dir) {
    console.error('usage: extract-surface.mjs --asar <app.asar> | --dir <dir> [--version v] [--release-date d] [--out file]');
    process.exit(2);
  }
  const surface = await extractSurface(args.asar ?? args.dir, {
    version: args.version ?? null,
    releaseDate: args["release-date"] ?? null,
  });
  const json = JSON.stringify(surface, null, 2) + '\n';
  if (args.out) {
    await import('node:fs/promises').then((fs) => fs.writeFile(args.out, json));
    console.error(`wrote ${args.out} (${surfaceCounts(surface).packages} packages, ${surfaceCounts(surface).methods} methods, ${surfaceCounts(surface).events} events)`);
  } else {
    process.stdout.write(json);
  }
}
