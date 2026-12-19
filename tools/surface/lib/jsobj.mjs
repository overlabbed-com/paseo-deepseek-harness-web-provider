/**
 * Minimal JS object-literal parser for generated typert.host.js files.
 *
 * Handles exactly what the typert generator emits (measured against a real
 * 0.2.2-rc.2 build): unquoted keys, single/double quoted strings with
 * escapes, numbers, true/false/null, arrays, nested objects, trailing
 * commas, and bare identifier values — function references like
 * `create: _x$schema` are captured by name; a call form `f(...)` is skipped
 * string-aware so embedded literals inside are not confused with structure.
 * JSON is a subset of what this parses, so every single-line
 * `jsonSchema: {...}` literal (including its `required` list) comes back
 * verbatim as a plain JS value.
 */

const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const IDENT = /[A-Za-z_$][\w$]*/y;

/** @param {string} text @param {number} [start] @returns {any} */
export function parseObjectLiteral(text, start = 0) {
  return parseValue(text, skipWs(text, start)).value;
}

function skipWs(text, i) {
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') i += 1;
    else if (c === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
    } else break;
  }
  return i;
}

function parseValue(text, i) {
  i = skipWs(text, i);
  const c = text[i];
  if (c === '{') return parseObject(text, i + 1);
  if (c === '[') return parseArray(text, i + 1);
  if (c === '"' || c === "'") return parseString(text, i);
  if (c === '(') return { value: null, next: skipBalanced(text, i) };
  NUMBER.lastIndex = i;
  const num = NUMBER.exec(text);
  if (num && num.index === i) return { value: Number(num[0]), next: i + num[0].length };
  IDENT.lastIndex = i;
  const ident = IDENT.exec(text);
  if (!ident || ident.index !== i) {
    throw new Error(`jsobj: unexpected character ${JSON.stringify(c ?? '<eof>')} at offset ${i}`);
  }
  const name = ident[0];
  i = skipWs(text, i + name.length);
  if (text[i] === '(') return { value: name, next: skipCallArgs(text, i) };
  if (name === 'true') return { value: true, next: i };
  if (name === 'false') return { value: false, next: i };
  if (name === 'null') return { value: null, next: i };
  return { value: name, next: i };
}

function parseObject(text, i) {
  const obj = {};
  for (;;) {
    i = skipWs(text, i);
    if (text[i] === '}') return { value: obj, next: i + 1 };
    let key;
    if (text[i] === '"' || text[i] === "'") {
      const s = parseString(text, i);
      key = s.value;
      i = s.next;
    } else {
      IDENT.lastIndex = i;
      const m = IDENT.exec(text);
      if (!m || m.index !== i) throw new Error(`jsobj: expected object key at offset ${i}`);
      key = m[0];
      i += key.length;
    }
    i = skipWs(text, i);
    if (text[i] !== ':') throw new Error(`jsobj: expected ':' after key ${key} at offset ${i}`);
    const v = parseValue(text, i + 1);
    obj[key] = v.value;
    i = skipArrowIfPresent(text, v.next);
    i = skipWs(text, i);
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    if (text[i] === '}') return { value: obj, next: i + 1 };
    throw new Error(`jsobj: expected ',' or '}' after ${key} at offset ${i}`);
  }
}

function parseArray(text, i) {
  const arr = [];
  for (;;) {
    i = skipWs(text, i);
    if (text[i] === ']') return { value: arr, next: i + 1 };
    const v = parseValue(text, i);
    arr.push(v.value);
    i = skipArrowIfPresent(text, v.next);
    i = skipWs(text, i);
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    if (text[i] === ']') return { value: arr, next: i + 1 };
    throw new Error(`jsobj: expected ',' or ']' at offset ${i}`);
  }
}

function parseString(text, i) {
  const quote = text[i];
  i += 1;
  let out = '';
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      const e = text[i + 1];
      i += 2;
      if (e === 'n') out += '\n';
      else if (e === 't') out += '\t';
      else if (e === 'r') out += '\r';
      else if (e === 'b') out += '\b';
      else if (e === 'f') out += '\f';
      else if (e === 'v') out += '\v';
      else if (e === '0') out += '\0';
      else if (e === 'x') {
        out += String.fromCharCode(Number.parseInt(text.slice(i, i + 2), 16));
        i += 2;
      } else if (e === 'u') {
        out += String.fromCharCode(Number.parseInt(text.slice(i, i + 4), 16));
        i += 4;
      } else out += e;
    } else if (c === quote) return { value: out, next: i + 1 };
    else {
      out += c;
      i += 1;
    }
  }
  throw new Error('jsobj: unterminated string');
}

/** i points at '('; returns the offset just past the matching ')'. */
function skipCallArgs(text, i) {
  let depth = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      i = parseString(text, i).next;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  throw new Error('jsobj: unterminated call arguments');
}

/**
 * rc.3 generator output carries arrow functions as values
 * (`decode: value => _x$schema().parse(value)`,
 *  `encode: (value, w) => $encode0(value, w, [], new Map())` — measured in
 * dsh-api-workspace-files and dsh-office-kit). The codecs we need
 * (jsonSchema, typeSymbol) are plain data, so a function value is parsed as
 * null and its body skipped: an expression body ends at the first
 * depth-0 ',' / '}' / ']', a block body at its matching '}'.
 */
function skipArrowIfPresent(text, i) {
  i = skipWs(text, i);
  if (text[i] !== '=' || text[i + 1] !== '>') return i;
  i = skipWs(text, i + 2);
  if (text[i] === '{') return skipBalanced(text, i);
  let depth = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      i = parseString(text, i).next;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return i;
      depth -= 1;
    } else if (c === ',' && depth === 0) return i;
    i += 1;
  }
  throw new Error('jsobj: unterminated arrow function body');
}

/** i points at an opener; returns the offset just past its matching closer, string-aware. */
function skipBalanced(text, i) {
  const open = text[i];
  const close = open === '(' ? ')' : open === '[' ? ']' : '}';
  let depth = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      i = parseString(text, i).next;
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  throw new Error('jsobj: unterminated balanced group');
}
