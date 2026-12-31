/**
 * Scan the provider's own server code for the DSH surface identifiers it
 * depends on, so a DSH release diff can flag breaking changes.
 *
 * Measured call patterns (server/internal/wire.ts + callers):
 * - methods:  `.call("service/verb", ...)` / `.open("service/verb", ...)` on
 *   DshWire (call = unary, open = stream, e.g. session/follow);
 * - events:   `case "service/verb":` labels in the session event projection
 *   switch (session.ts) — the session event types the provider consumes;
 * - references: any other quoted method-shaped literal. These include dynamic
 *   dispatch (feedbackCall passes "sessionFeedback/record" as an argument)
 *   AND non-surface strings that merely share the shape (error codes like
 *   gateway/method-unavailable). MIME types are excluded; the rest are kept
 *   in a separate bucket so nothing is silently dropped, while breaking-change
 *   classification only fires for names the surface actually carried (an
 *   error code never appears in a surface snapshot, so it can never be
 *   flagged).
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

// `$`-prefixed gateway routes: `$events` has no slash, `$events/result` does.
const METHOD_SHAPE = /^(?:\$[a-zA-Z][\w-]*(?:\/[a-zA-Z][\w-]+)*|[a-zA-Z][\w-]*(?:\/[a-zA-Z][\w-]+)+)$/;
const MIME = /^(?:text|image|application|audio|video|multipart|message|font|model|chemical)\/[\w.+-]+$/;

function add(map, name, file) {
  const list = map[name] ?? (map[name] = []);
  if (!list.includes(file)) list.push(file);
}

/**
 * sources: Array of { file, content } (file = repo-relative posix path).
 * Returns { methods, events, references } — name → sorted file lists.
 * @param {Array<{file: string, content: string}>} sources
 * @returns {{methods: Record<string, string[]>, events: Record<string, string[]>, references: Record<string, string[]>}}
 */
export function scanSeams(sources) {
  const methods = {};
  const events = {};
  const references = {};
  for (const { file, content } of sources) {
    if (file.endsWith('.test.ts')) continue; // tests are not the provider's runtime surface
    for (const m of content.matchAll(/\.\b(?:call|open)\(\s*["']([^"']+)["']/g)) {
      if (METHOD_SHAPE.test(m[1]) && !MIME.test(m[1])) add(methods, m[1], file);
    }
    for (const m of content.matchAll(/\bcase\s+["']([^"']+)["']\s*:/g)) {
      if (METHOD_SHAPE.test(m[1]) && !MIME.test(m[1])) add(events, m[1], file);
    }
    for (const m of content.matchAll(/["'](\$[a-zA-Z][\w-]*(?:\/[a-zA-Z][\w-]+)*|[a-zA-Z][\w-]*(?:\/[a-zA-Z][\w-]+)+)["']/g)) {
      const name = m[1];
      if (MIME.test(name)) continue;
      if (methods[name]?.includes(file) || events[name]?.includes(file)) continue;
      add(references, name, file);
    }
  }
  const sortNames = (map) => {
    const out = {};
    for (const name of Object.keys(map).sort()) out[name] = map[name].sort();
    return out;
  };
  return { methods: sortNames(methods), events: sortNames(events), references: sortNames(references) };
}

/** Gather { file, content } for every non-test TypeScript file under rootDir. @param {string} rootDir @returns {Promise<Array<{file: string, content: string}>>} */
export async function collectServerSources(rootDir) {
  const out = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        out.push({
          file: path.relative(rootDir, full).split(path.sep).join('/'),
          content: await readFile(full, 'utf8'),
        });
      }
    }
  }
  await walk(rootDir);
  out.sort((a, b) => (a.file < b.file ? -1 : 1));
  return out;
}
