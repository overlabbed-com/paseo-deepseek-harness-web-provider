#!/usr/bin/env node
/**
 * Diff two canonical surface JSONs and classify seam changes against the
 * provider's seams (provider-seams.json).
 *
 *   node diff-surface.mjs prev.json next.json [--seams provider-seams.json] [--out report.md]
 *
 * Prints the verdict JSON to stdout; writes the human markdown report with
 * --out. Breaking = a removed or structurally changed method/event whose name
 * the provider actually invokes (any seams bucket — but a name only counts if
 * the PREVIOUS surface carried it, so provider-internal error-code strings
 * that merely share the method shape can never be flagged).
 *
 * Seam changes are classified leaf by leaf because reflection prose and
 * additive schema evolution do not change the wire contract:
 *   - description-only edits and optional additions to a result or parameter
 *     JSON schema are `compatible`, never `breaking`;
 *   - a result.jsonSchema that goes non-empty → empty while result.typeSymbol
 *     is unchanged is a `reflectionGaps` entry: the type identity is the same,
 *     the extractor lost the structural reflection. (The reverse recovery is
 *     `compatible`, category `reflection-restored`.)
 *   - removals, changed parameter/result types, required-list changes and any
 *     other structural edit remain `breaking`.
 * These three classifications cover provider seams only; non-seam endpoint
 * and event changes stay in the raw endpoints/events inventory.
 */
import { readFileSync, writeFileSync } from 'node:fs';

/** Leaf-level diff of two JSON values: [{ path, before, after }]. @param {any} a @param {any} b @param {string} [at] @returns {Array<{path: string, before: any, after: any}>} */
export function deepDiff(a, b, at = '') {
  const changes = [];
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) changes.push({ path: at, before: a.length, after: b.length });
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) changes.push(...deepDiff(a[i], b[i], `${at}[${i}]`));
    return changes;
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of [...keys].sort()) {
      const p = at ? `${at}.${k}` : k;
      if (!(k in a)) changes.push({ path: p, before: undefined, after: b[k] });
      else if (!(k in b)) changes.push({ path: p, before: a[k], after: undefined });
      else changes.push(...deepDiff(a[k], b[k], p));
    }
    return changes;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) changes.push({ path: at, before: a, after: b });
  return changes;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const isEmptySchema = (schema) =>
  schema == null || (isPlainObject(schema) && Object.keys(schema).length === 0);

/**
 * A JSON-Schema keyword (`description`, `required`) ends a path as
 * `.description` / `.required`, unless that segment is an entry of a
 * `properties` map — a property literally named "description" or "required"
 * must not be mistaken for the keyword.
 */
function keywordPath(path, keyword) {
  const suffix = `.${keyword}`;
  const tail = path.replace(/\[\d+\]$/, '');
  if (tail !== keyword && !tail.endsWith(suffix)) return false;
  const parent = tail === keyword ? '' : tail.slice(0, -suffix.length);
  return parent !== 'properties' && !parent.endsWith('.properties');
}

const isDescriptionPath = (path) => keywordPath(path, 'description');
const isRequiredPath = (path) => keywordPath(path, 'required');

const isResultSchemaPath = (path) =>
  path === 'result.jsonSchema' || path.startsWith('result.jsonSchema.') || path.startsWith('result.jsonSchema[');

const isSchemaPath = (path) =>
  isResultSchemaPath(path) || (path.startsWith('parameters[') && path.includes('.jsonSchema'));

/** Resolve a diff path (`a.b[0].c`) inside a surface object. */
function valueAt(root, path) {
  let current = root;
  for (const match of path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)) {
    if (current == null) return undefined;
    current = match[1] !== undefined ? current[match[1]] : current[Number(match[2])];
  }
  return current;
}

/**
 * An added leaf is a compatible optional addition when it introduces one
 * property into a `properties` map under a result or parameter JSON schema
 * and the enclosing schema's `required` list does not name that property.
 * Anything else — a required addition, a new top-level parameter (Typert's
 * canonical shape has no optional-argument marker), a new oneOf branch — stays
 * breaking.
 */
function optionalAdditionCategory(nextObj, change) {
  if (change.before !== undefined || change.after === undefined) return null;
  const match = change.path.match(/^(.*)\.properties\.([^.[\]]+)$/);
  if (!match) return null;
  const [, parentPath, property] = match;
  if (!isSchemaPath(parentPath)) return null;
  const parent = valueAt(nextObj, parentPath);
  if (Array.isArray(parent?.required) && parent.required.includes(property)) return null;
  return parentPath.startsWith('result.jsonSchema')
    ? 'optional-result-property'
    : 'optional-parameter-property';
}

/**
 * Partition one changed seam object's leaf changes into breaking and
 * compatible edits, and detect a reflection gap or recovery on methods.
 * @returns {{breaking: any[], compatible: Array<{path: string, category: string}>, reflectionGap: boolean, typeSymbol: string|null, reflectionPaths: string[]}}
 */
function classifySeamChange(prevObj, nextObj, isMethod) {
  const changes = deepDiff(prevObj, nextObj);
  const breaking = [];
  const compatible = [];
  const reflectionPaths = [];
  let reflectionGap = false;
  let reflectionRestored = false;
  let typeSymbol = null;
  if (isMethod) {
    const prevResult = prevObj.result ?? {};
    const nextResult = nextObj.result ?? {};
    const sameType =
      typeof prevResult.typeSymbol === 'string' &&
      prevResult.typeSymbol.length > 0 &&
      prevResult.typeSymbol === nextResult.typeSymbol;
    if (sameType && !isEmptySchema(prevResult.jsonSchema) && isEmptySchema(nextResult.jsonSchema)) {
      reflectionGap = true;
      typeSymbol = prevResult.typeSymbol;
    } else if (sameType && isEmptySchema(prevResult.jsonSchema) && !isEmptySchema(nextResult.jsonSchema)) {
      reflectionRestored = true;
    }
  }
  for (const change of changes) {
    if (reflectionGap && isResultSchemaPath(change.path)) {
      reflectionPaths.push(change.path);
      continue;
    }
    if (reflectionRestored && isResultSchemaPath(change.path)) {
      compatible.push({ path: change.path, category: 'reflection-restored' });
      continue;
    }
    if (isDescriptionPath(change.path)) {
      compatible.push({ path: change.path, category: 'description' });
      continue;
    }
    if (isRequiredPath(change.path)) {
      breaking.push(change);
      continue;
    }
    const category = optionalAdditionCategory(nextObj, change);
    if (category) {
      compatible.push({ path: change.path, category });
      continue;
    }
    breaking.push(change);
  }
  return { breaking, compatible, reflectionGap, typeSymbol, reflectionPaths };
}

/** @param {any} prev @param {any} next @param {any} [seams] @returns {Record<string, any>} */
export function diffSurfaces(prev, next, seams = {}) {
  const verdict = {
    base: prev.version ?? null,
    target: next.version ?? null,
    packages: { added: [], removed: [] },
    endpoints: { added: [], removed: [], changed: [] },
    events: { added: [], removed: [], changed: [] },
    breaking: [],
    reflectionGaps: [],
    compatible: [],
  };
  const prevPkgs = prev.packages ?? {};
  const nextPkgs = next.packages ?? {};
  const pkgNames = [...new Set([...Object.keys(prevPkgs), ...Object.keys(nextPkgs)])].sort();
  for (const pkg of pkgNames) {
    if (!(pkg in nextPkgs)) verdict.packages.removed.push(pkg);
    else if (!(pkg in prevPkgs)) verdict.packages.added.push(pkg);
  }

  // The release's internal package versions (present when the snapshot was
  // extracted from an asar): added / removed / version-changed.
  if (prev.hostPackages || next.hostPackages) {
    verdict.hostPackages = { added: [], removed: [], changed: [] };
    const prevH = prev.hostPackages ?? {};
    const nextH = next.hostPackages ?? {};
    for (const name of [...new Set([...Object.keys(prevH), ...Object.keys(nextH)])].sort()) {
      if (!(name in nextH)) verdict.hostPackages.removed.push({ name, version: prevH[name] });
      else if (!(name in prevH)) verdict.hostPackages.added.push({ name, version: nextH[name] });
      else if (prevH[name] !== nextH[name]) verdict.hostPackages.changed.push({ name, from: prevH[name], to: nextH[name] });
    }
  }

  const collect = (section, key, prevMap, nextMap) => {
    const names = [...new Set([...Object.keys(prevMap), ...Object.keys(nextMap)])].sort();
    for (const name of names) {
      if (!(name in nextMap)) verdict[section].removed.push({ package: key, [section === 'endpoints' ? 'method' : 'event']: name });
      else if (!(name in prevMap)) verdict[section].added.push({ package: key, [section === 'endpoints' ? 'method' : 'event']: name });
      else {
        const changes = deepDiff(prevMap[name], nextMap[name]);
        if (changes.length > 0) verdict[section].changed.push({ package: key, [section === 'endpoints' ? 'method' : 'event']: name, changes });
      }
    }
  };

  for (const pkg of pkgNames) {
    collect('endpoints', pkg, prevPkgs[pkg]?.methods ?? {}, nextPkgs[pkg]?.methods ?? {});
    const prevEvents = Object.fromEntries((prevPkgs[pkg]?.events ?? []).map((e) => [e.name, e]));
    const nextEvents = Object.fromEntries((nextPkgs[pkg]?.events ?? []).map((e) => [e.name, e]));
    collect('events', pkg, prevEvents, nextEvents);
  }

  // Seam classification: any seam name (methods, events, references) that the
  // previous surface carried and that is now removed or changed.
  const seamNames = new Set([
    ...Object.keys(seams.methods ?? {}),
    ...Object.keys(seams.events ?? {}),
    ...Object.keys(seams.references ?? {}),
  ]);
  const carried = (surface, name) => {
    const where = [];
    for (const [pkg, p] of Object.entries(surface.packages ?? {})) {
      if (name in (p.methods ?? {})) where.push({ pkg, kind: 'method' });
      if ((p.events ?? []).some((e) => e.name === name)) where.push({ pkg, kind: 'event' });
    }
    return where;
  };
  for (const name of [...seamNames].sort()) {
    const before = carried(prev, name);
    if (before.length === 0) continue; // not a surface name (e.g. an error code) — never breaking
    const after = carried(next, name);
    if (after.length === 0) {
      verdict.breaking.push({ name, kind: 'removed', packages: before.map((b) => b.pkg) });
      continue;
    }
    for (const { pkg, kind } of before) {
      const prevObj =
        kind === 'method'
          ? prevPkgs[pkg]?.methods?.[name]
          : (prevPkgs[pkg]?.events ?? []).find((e) => e.name === name);
      let nextPkg = pkg;
      let nextObj =
        kind === 'method'
          ? nextPkgs[pkg]?.methods?.[name]
          : (nextPkgs[pkg]?.events ?? []).find((e) => e.name === name);
      if (prevObj && !nextObj) {
        // The seam name may have moved to another package (e.g. a package
        // split): compare against the same-named entry so a shape change is
        // not silently missed. A move with an identical shape is not breaking.
        const moved = after.filter((a) => a.kind === kind);
        if (moved.length === 1) {
          nextPkg = moved[0].pkg;
          nextObj =
            kind === 'method'
              ? nextPkgs[nextPkg]?.methods?.[name]
              : (nextPkgs[nextPkg]?.events ?? []).find((e) => e.name === name);
        }
      }
      if (!prevObj || !nextObj) continue;
      const classified = classifySeamChange(prevObj, nextObj, kind === 'method');
      if (classified.breaking.length > 0) {
        verdict.breaking.push({ name, kind: 'changed', packages: [nextPkg], changes: classified.breaking });
      }
      if (classified.compatible.length > 0) {
        verdict.compatible.push({ name, kind, packages: [nextPkg], changes: classified.compatible });
      }
      if (classified.reflectionGap) {
        verdict.reflectionGaps.push({
          name,
          kind: 'method',
          packages: [nextPkg],
          typeSymbol: classified.typeSymbol,
          paths: classified.reflectionPaths,
        });
      }
    }
  }
  return verdict;
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** @param {Record<string, any>} verdict @param {Record<string, any>} [extra] @returns {string} */
export function reportMarkdown(verdict, extra = {}) {
  const reflectionGaps = verdict.reflectionGaps ?? [];
  const compatible = verdict.compatible ?? [];
  const compatibleChanges = compatible.reduce((n, entry) => n + entry.changes.length, 0);
  const lines = [];
  lines.push(`# DSH surface diff — ${verdict.base} → ${verdict.target}`);
  lines.push('');
  lines.push(
    `Endpoints: +${verdict.endpoints.added.length} / −${verdict.endpoints.removed.length} / ~${verdict.endpoints.changed.length}` +
    ` · Events: +${verdict.events.added.length} / −${verdict.events.removed.length} / ~${verdict.events.changed.length}` +
    ` · Packages: +${verdict.packages.added.length} / −${verdict.packages.removed.length}` +
    ` · **Breaking (provider seams): ${verdict.breaking.length}**` +
    ` · Reflection gaps: ${reflectionGaps.length}` +
    ` · Compatible seam changes: ${compatibleChanges}${compatible.length > 0 ? ` (${plural(compatible.length, 'seam')})` : ''}`,
  );
  lines.push('');
  if (verdict.breaking.length === 0) {
    const separately = [];
    if (reflectionGaps.length > 0) separately.push(plural(reflectionGaps.length, 'reflection gap'));
    if (compatibleChanges > 0) separately.push(plural(compatibleChanges, 'compatible seam change'));
    lines.push(
      '**No structural break in a provider seam.**' +
      (separately.length > 0 ? ` Reported separately below: ${separately.join(' and ')}.` : ''),
    );
  } else {
    lines.push(`**Structural break in ${plural(verdict.breaking.length, 'provider seam')}.**`);
  }
  if (extra.notes?.length) {
    lines.push('', '## Notes', '');
    for (const n of extra.notes) lines.push(`- ${n}`);
  }
  const table = (rows, header) => {
    if (rows.length === 0) return [`_none_`];
    const out = ['', `| ${header} | detail |`, '|---|---|'];
    for (const r of rows) out.push(`| ${r[0]} | ${r[1]} |`);
    return out;
  };
  if (verdict.hostPackages) {
    const h = verdict.hostPackages;
    lines.push('', '## Internal package versions (host packages)', '');
    const hRows = [
      ...h.added.map((r) => [`+ ${r.name}`, r.version ?? 'unknown']),
      ...h.removed.map((r) => [`− ${r.name}`, r.version ?? 'unknown']),
      ...h.changed.map((r) => [`~ ${r.name}`, `${r.from ?? 'unknown'} → ${r.to ?? 'unknown'}`]),
    ];
    lines.push(...table(hRows, 'package'));
  }
  lines.push('', '## Added endpoints', '');
  lines.push(...table(verdict.endpoints.added.map((r) => [r.package, `\`${r.method}\``]), 'package'));
  lines.push('', '## Removed endpoints', '');
  lines.push(...table(verdict.endpoints.removed.map((r) => [r.package, `\`${r.method}\``]), 'package'));
  lines.push('', '## Changed endpoints', '');
  lines.push(
    ...table(
      verdict.endpoints.changed.map((r) => [
        `${r.package} \`${r.method}\``,
        r.changes.map((c) => `\`${c.path}\`: ${JSON.stringify(c.before)} → ${JSON.stringify(c.after)}`).join('<br>'),
      ]),
      'endpoint',
    ),
  );
  lines.push('', '## Events', '');
  const evRows = [
    ...verdict.events.added.map((r) => [`+ ${r.package}`, `\`${r.event}\``]),
    ...verdict.events.removed.map((r) => [`− ${r.package}`, `\`${r.event}\``]),
    ...verdict.events.changed.map((r) => [
      `~ ${r.package}`,
      `\`${r.event}\`: ${r.changes.map((c) => `${c.path}: ${JSON.stringify(c.before)} → ${JSON.stringify(c.after)}`).join('; ')}`,
    ]),
  ];
  lines.push(...table(evRows, 'change'));
  lines.push('', '## Breaking against provider seams', '');
  lines.push(
    ...table(
      verdict.breaking.map((b) => [
        b.kind === 'removed' ? `− \`${b.name}\`` : `~ \`${b.name}\``,
        `${b.kind} in ${b.packages.join(', ')}${b.changes ? ' — ' + b.changes.map((c) => `\`${c.path}\``).join(', ') : ''}`,
      ]),
      'seam',
    ),
  );
  lines.push('', '## Reflection gaps (provider seams, not breaking)', '');
  lines.push(
    ...table(
      reflectionGaps.map((gap) => [
        `${gap.packages.join(', ')} \`${gap.name}\``,
        `result.jsonSchema emptied while result.typeSymbol stayed \`${gap.typeSymbol}\` — lost paths: ${gap.paths.map((p) => `\`${p}\``).join(', ')}`,
      ]),
      'endpoint',
    ),
  );
  lines.push('', '## Compatible seam changes (not breaking)', '');
  lines.push(
    ...table(
      compatible.map((entry) => [
        `${entry.packages.join(', ')} \`${entry.name}\``,
        entry.changes.map((change) => `${change.category}: \`${change.path}\``).join('<br>'),
      ]),
      'endpoint',
    ),
  );
  return lines.join('\n') + '\n';
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--seams' || argv[i] === '--out') args[argv[i].slice(2)] = argv[++i];
    else args._.push(argv[i]);
  }
  return args;
}

if (process.argv[1] && process.argv[1].endsWith('diff-surface.mjs')) {
  const args = parseArgs(process.argv.slice(2));
  if (args._.length !== 2) {
    console.error('usage: diff-surface.mjs <prev.json> <next.json> [--seams provider-seams.json] [--out report.md]');
    process.exit(2);
  }
  const prev = JSON.parse(readFileSync(args._[0], 'utf8'));
  const next = JSON.parse(readFileSync(args._[1], 'utf8'));
  const seams = args.seams ? JSON.parse(readFileSync(args.seams, 'utf8')) : {};
  const verdict = diffSurfaces(prev, next, seams);
  const report = reportMarkdown(verdict);
  if (args.out) writeFileSync(args.out, report);
  process.stdout.write(JSON.stringify(verdict, null, 2) + '\n');
}
