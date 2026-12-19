/**
 * Parse one generated typert.host.js source into the canonical surface shape.
 *
 * Measured structure (real 0.2.2-rc.2 dsh-goal build, /tmp/asar-peek):
 * - `const $remote = createTypertRemoteInfo({ package, methods }, z)` — the
 *   machine-readable route table: per-method service, description,
 *   invocation, scope, parameters (codec/strictCodec with single-line JSON
 *   `jsonSchema` literals), result, sourceLocation.
 * - `export const TYPERT = { package, face, schemas, get invocations() {...},
 *   model: { services, events, objects } }` — the reflection dump; its
 *   `model` value is a pure JSON object carrying the events (name, mode).
 * The generator's shape drifts between releases, so both extractions are
 * tolerant: a missing section yields an empty one, never a throw.
 */
import { parseObjectLiteral } from "./jsobj.mjs";

const REMOTE_CALL = /createTypertRemoteInfo\s*\(/g;
const TYPERT_DECL = /export const TYPERT\s*=\s*\{/;
const MODEL_KEY = /\bmodel:\s*\{/g;

/**
 * Extract and parse the createTypertRemoteInfo({...}) first-argument object.
 * @param {string} source
 * @returns {any}
 */
export function extractRemoteBlock(source) {
  REMOTE_CALL.lastIndex = 0;
  let match;
  let last;
  while ((match = REMOTE_CALL.exec(source)) !== null) last = match;
  if (!last) throw new Error("typert: no createTypertRemoteInfo call found in source");
  const openParen = last.index + last[0].length - 1;
  return parseObjectLiteral(source, openParen + 1);
}

/**
 * Extract the TYPERT reflection dump's `model` value (a pure JSON object:
 * double-quoted keys and values) and JSON.parse it. The TYPERT literal also
 * contains a getter whose body is real JS, so the whole literal is NOT
 * JSON-parseable — the model sub-object is. Returns null when absent or
 * unparseable (shape drift must degrade to empty sections, not throw).
 */
/** @param {string} source @returns {any} */
export function extractTypertModel(source) {
  const decl = TYPERT_DECL.exec(source);
  if (!decl) return null;
  const open = skipToBrace(source, decl.index + decl[0].length - 1);
  if (open < 0) return null;
  const blockEnd = matchBrace(source, open); // offset just past TYPERT's closing '}'
  if (blockEnd < 0) return null;
  const block = source.slice(open, blockEnd);
  MODEL_KEY.lastIndex = 0;
  let match;
  let last;
  while ((match = MODEL_KEY.exec(block)) !== null) last = match;
  if (!last) return null;
  const modelOpen = skipToBrace(block, last.index + last[0].length - 1);
  if (modelOpen < 0) return null;
  const modelEnd = matchBrace(block, modelOpen);
  if (modelEnd < 0) return null;
  try {
    return JSON.parse(block.slice(modelOpen, modelEnd));
  } catch {
    return null;
  }
}

/** i points at a non-space char; returns its offset if it is '{', else -1. */
function skipToBrace(text, i) {
  while (i < text.length && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) i += 1;
  return text[i] === '{' ? i : -1;
}

/** i points at '{'; returns the offset just past the matching '}', string-aware; -1 when unbalanced. */
function matchBrace(text, i) {
  let depth = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      i = skipString(text, i);
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** i points at a quote; returns the offset just past the closing quote. */
function skipString(text, i) {
  const quote = text[i];
  i += 1;
  while (i < text.length) {
    if (text[i] === '\\') i += 2;
    else if (text[i] === quote) return i + 1;
    else i += 1;
  }
  return i;
}

/**
 * Canonical surface record for one package. Absent sections tolerate: no
 * methods → {}, no events → []. Parameter typeSymbol/jsonSchema nest under
 * codec (falling back to strictCodec); the result carries them at top level.
 * Events come from the $remote block when it carries them (the brief's
 * example shape) and otherwise from TYPERT.model.events.
 */
/** @param {any} remote @param {any} [model] @returns {any} */
export function canonicalizeRemote(remote, model = null) {
  const methods = {};
  for (const [name, m] of Object.entries(remote.methods ?? {})) {
    methods[name] = {
      service: m.service ?? null,
      invocation: m.invocation?.kind ?? null,
      scope: { context: m.scope?.context ?? null, wire: m.scope?.wire ?? null },
      parameters: (m.parameters ?? []).map((p) => ({
        name: p.name ?? null,
        source: p.source ?? null,
        typeSymbol: p.codec?.typeSymbol ?? p.strictCodec?.typeSymbol ?? null,
        jsonSchema: p.codec?.jsonSchema ?? p.strictCodec?.jsonSchema ?? {},
      })),
      result: {
        typeSymbol: m.result?.typeSymbol ?? null,
        jsonSchema: m.result?.jsonSchema ?? {},
      },
      description: m.description ?? null,
    };
  }
  let events = remote.events ?? null;
  if (!events && model && Array.isArray(model.events)) {
    events = model.events.map((e) => ({ name: e.name ?? null, mode: e.mode ?? null }));
  }
  return { package: remote.package ?? null, methods, events: events ?? [] };
}

/** typert.host.js source text → canonical { package, methods, events }. @param {string} source @returns {any} */
export function parseTypertHost(source) {
  return canonicalizeRemote(extractRemoteBlock(source), extractTypertModel(source));
}
