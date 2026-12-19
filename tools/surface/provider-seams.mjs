#!/usr/bin/env node
/**
 * Scan the provider's server code for the DSH surface identifiers it actually
 * uses and write the seams baseline the diff engine classifies against.
 *
 *   node provider-seams.mjs [--root <repoRoot>] [--out provider-seams.json]
 *
 * Output is deterministic (no timestamp): regenerating without provider-code
 * changes produces an empty diff, so the watcher can commit it every run
 * without noise.
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectServerSources, scanSeams } from './lib/seams.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' || argv[i] === '--out') args[argv[i].slice(2)] = argv[++i];
  }
  return args;
}

export async function buildSeams(repoRoot) {
  const sources = await collectServerSources(path.join(repoRoot, 'server'));
  const seams = scanSeams(sources);
  return {
    generatedFrom: 'server/**/*.ts (non-test)',
    methods: seams.methods,
    events: seams.events,
    references: seams.references,
  };
}

if (process.argv[1] && process.argv[1].endsWith('provider-seams.mjs')) {
  const args = parseArgs(process.argv.slice(2));
  const root = args.root ?? DEFAULT_ROOT;
  const out = args.out ?? path.join(root, 'provider-seams.json');
  const seams = await buildSeams(root);
  await writeFile(out, JSON.stringify(seams, null, 2) + '\n');
  const count = (m) => Object.keys(m).length;
  console.error(`wrote ${out}: ${count(seams.methods)} methods, ${count(seams.events)} events, ${count(seams.references)} references`);
}
