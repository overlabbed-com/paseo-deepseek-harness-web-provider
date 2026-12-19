/**
 * Minimal YAML-subset parser for the DSH release feed (electron-builder
 * channel YAML). The live feed (measured 2026-11-18) uses folded scalars
 * (`url: >-` / `sha512: >-` followed by indented continuation lines) and one
 * list (`files:` with `- url:`/`size:`/`sha512:` items). Anything else in the
 * body is ignored. Returns { version, releaseDate, url, sha512, size }.
 */
export function parseFeedYaml(text) {
  const feed = { version: null, releaseDate: null, path: null, sha512: null, size: null, files: [] };
  let item = null;
  let fold = null; // { indent, parts, assign }
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '') continue;
    const indent = raw.length - raw.trimStart().length;
    if (fold) {
      if (indent > fold.indent) {
        fold.parts.push(raw.trim());
        continue;
      }
      fold.assign(fold.parts.join(' '));
      fold = null;
    }
    const isItem = /^\s*-\s*/.test(raw);
    const kv = /^\s*(?:-\s+)?([A-Za-z][\w]*):\s*(.*)$/.exec(raw);
    if (!kv) continue;
    const key = kv[1];
    let value = kv[2].trim();
    let target;
    if (isItem) {
      item = {};
      feed.files.push(item);
      target = item;
    } else if (indent === 0) {
      item = null;
      target = feed;
    } else {
      target = item ?? feed;
    }
    if (value === '>-' || value === '>' || value === '|-' || value === '|') {
      // Folded-scalar continuations must be indented past the KEY's column,
      // not the line's: a `  - url: >-` item key sits at column 4, so the
      // sibling `    size:` (column 4) ends the fold while the value at
      // column 6 continues it.
      const keyColumn = raw.indexOf(key);
      fold = { indent: keyColumn, parts: [], assign: (v) => { target[key] = v; } };
      continue;
    }
    if (value === '') continue; // section header like `files:` — the items themselves carry the data
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    target[key] = value;
  }
  if (fold) fold.assign(fold.parts.join(' '));
  const file = feed.files[0] ?? {};
  return {
    version: feed.version,
    releaseDate: feed.releaseDate,
    url: file.url ?? feed.path ?? null,
    sha512: file.sha512 ?? feed.sha512 ?? null,
    size: file.size !== undefined ? Number(file.size) : null,
  };
}

/**
 * The feed carries the sha512 digest as base64 (ends with "="); the crypto
 * stream hashes hex. Normalize either encoding to lowercase hex.
 */
export function normalizeSha512(value) {
  if (/^[0-9a-f]{128}$/i.test(value)) return value.toLowerCase();
  return Buffer.from(value, 'base64').toString('hex');
}

/** True when a feed version is a plain release version safe to use as a file name. */
export function isSafeFeedVersion(version) {
  return (
    typeof version === 'string' &&
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)
  );
}

/** Scrub credentials embedded in GitHub URLs before an error reaches a log. */
export function redactCredentials(text) {
  return String(text).replace(/x-access-token:[^@\s]+@/g, 'x-access-token:***@');
}
