import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Conformance guard: every wire method the provider calls must exist in the
 * release surface the provider targets.
 *
 * DSH moves methods between releases. The model catalog moved from
 * session/modelCatalog to models/catalog in 0.3.0-rc.1, and the provider asked the
 * old name for a whole release: on the new host the call returned
 * gateway/method-unavailable and the model list silently vanished. Nothing caught
 * it until someone read the drift report by hand.
 *
 * This test is what catches it next time. It reads the newest committed snapshot
 * under surface/ and fails when a literal wire.call or wire.open names a method
 * that release does not serve. The allowlist below is the only place a known
 * non-surface method may live, and each entry must say why.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const SNAPSHOT_FILE = new RegExp("^surface-.*[.]json$");
const CALL_SITE = new RegExp("[.](?:call|open)[(]\\s*\"([^\"]+)\"", "g");

/**
 * Methods the provider calls that are NOT typert surface methods, each with its
 * reason. Anything else missing from the snapshot is a defect, not an exception.
 */
const ALLOWED: Readonly<Record<string, string>> = {
  // The mux plumbing itself: a stream endpoint and its result channel, not part of
  // the extracted method surface.
  "$events": "mux plumbing, not a surface method",
  "$events/result": "mux plumbing, not a surface method",
  // The pre-0.3.0 name of models/catalog. Kept on purpose as the fallback for an
  // older host; the provider tries the current name first.
  "session/modelCatalog": "pre-0.3.0 fallback for models/catalog, kept for older hosts",
};

/** Order snapshot files by their version parts, e.g. surface-0.3.0-rc.2.json. */
function versionOf(file: string): number[] {
  return file
    .replace("surface-", "")
    .replace(".json", "")
    .split(new RegExp("[.-]"))
    .map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isNaN(n) ? 0 : n;
    });
}

async function newestSurface(): Promise<{ name: string; methods: Set<string> }> {
  const dir = path.join(repo, "surface");
  const files = (await readdir(dir)).filter((f) => SNAPSHOT_FILE.test(f));
  files.sort((a, b) => {
    const va = versionOf(a);
    const vb = versionOf(b);
    for (let i = 0; i < Math.max(va.length, vb.length); i += 1) {
      const d = (va[i] ?? 0) - (vb[i] ?? 0);
      if (d !== 0) return d;
    }
    return a.localeCompare(b);
  });
  const name = files[files.length - 1];
  if (name === undefined) throw new Error("no surface snapshot under surface/");
  const parsed = JSON.parse(await readFile(path.join(dir, name), "utf8")) as {
    packages?: Record<string, { methods?: Record<string, unknown> }>;
  };
  const methods = new Set<string>();
  for (const pkg of Object.values(parsed.packages ?? {})) {
    for (const method of Object.keys(pkg.methods ?? {})) methods.add(method);
  }
  return { name, methods };
}

async function sourceFiles(dir: string, out: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await sourceFiles(full, out);
    else if (full.endsWith(".ts") && !full.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

describe("wire conformance against the newest DSH surface", () => {
  it("calls only methods the newest surface serves, plus the documented exceptions", async () => {
    const { name, methods } = await newestSurface();
    const used = new Set<string>();
    for (const file of await sourceFiles(path.join(repo, "server"))) {
      const src = await readFile(file, "utf8");
      for (const match of src.matchAll(CALL_SITE)) used.add(match[1]);
    }

    // The scan itself must not pass vacuously: a broken pattern would report zero
    // methods and satisfy every assertion below.
    expect(used.size).toBeGreaterThan(20);

    const missing = [...used].filter((m) => !methods.has(m) && !(m in ALLOWED)).sort();
    expect(missing, `methods absent from ${name}: ${missing.join(", ")}`).toEqual([]);

    // The allowlist may not rot: an entry no source calls any more is removed.
    const stale = Object.keys(ALLOWED).filter((m) => !used.has(m));
    expect(stale, `stale allowlist entries: ${stale.join(", ")}`).toEqual([]);
  });
});
