// Canonical JSON: the same value always prints the same way (object keys sorted), so it can be
// hashed and compared. Used for state identity, action equality during replay, and default labels.
import { createHash } from 'node:crypto';

/** Stable stringify. Objects get sorted keys; Map/Set become sorted entry lists; NaN/±Infinity and
 * undefined get explicit tokens so they never collide with null. */
export function canonical(value) {
  return walk(value, false, null);
}

/** Non-throwing canonical stringify for arbitrary runtime arguments (handles functions, symbols, circular refs). */
export function canonicalSafe(value) {
  return walk(value, true, new Set());
}

function walk(v, safe, seen) {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'number':
      if (Number.isNaN(v)) return '"__NaN__"';
      if (!Number.isFinite(v)) return v > 0 ? '"__Inf__"' : '"__-Inf__"';
      return Object.is(v, -0) ? '0' : String(v);
    case 'string': return JSON.stringify(v);
    case 'boolean': return v ? 'true' : 'false';
    case 'undefined': return '"__undefined__"';
    case 'bigint': return `"__bigint:${v}"`;
    case 'function':
      if (safe) return `"__fn:${v.name || 'anon'}__"`;
      throw new TypeError(`reachgate: state and actions must be data, found a ${typeof v}`);
    case 'symbol':
      if (safe) return `"__sym:${String(v.description ?? '')}__"`;
      throw new TypeError(`reachgate: state and actions must be data, found a ${typeof v}`);
  }
  if (seen) {
    if (seen.has(v)) return '"__circular__"';
    seen.add(v);
  }
  try {
    if (Array.isArray(v)) return '[' + v.map((x) => walk(x, safe, seen)).join(',') + ']';
    if (v instanceof Map) return '{"__map__":[' + [...v].map(([k, x]) => '[' + walk(k, safe, seen) + ',' + walk(x, safe, seen) + ']').sort().join(',') + ']}';
    if (v instanceof Set) return '{"__set__":[' + [...v].map((x) => walk(x, safe, seen)).sort().join(',') + ']}';
    if (v instanceof Date) return `"__date:${Number.isNaN(v.getTime()) ? 'Invalid' : v.toISOString()}"`;
    if (safe) {
      if (v instanceof RegExp) return `"__re:${v.toString()}"`;
      if (v instanceof URL) return `"__url:${v.href}"`;
      if (v instanceof Error) return `"__err:${v.name}:${v.message}"`;
      if (typeof Headers !== 'undefined' && v instanceof Headers) {
        return '{"__headers__":[' + [...v.entries()].sort().map(([k, x]) => `[${JSON.stringify(k)},${JSON.stringify(x)}]`).join(',') + ']}';
      }
    }
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + walk(v[k], safe, seen)).join(',') + '}';
  } finally {
    if (seen) seen.delete(v);
  }
}

/** A short, collision-resistant identity for a value (SHA-1 of its canonical form, base64url). */
export function digest(value) {
  const s = typeof value === 'string' ? value : canonical(value);
  return createHash('sha1').update(s).digest('base64url');
}

/** Turn whatever a hash/abstract hook returned into a Map key: short strings stay readable. */
export function keyOf(value) {
  if (typeof value === 'string') return value.length <= 64 ? value : digest(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const c = canonical(value);
  return c.length <= 64 ? c : digest(c);
}

/** Non-throwing compact canonical key for operation arguments and sim.choice options. */
export function keyOfSafe(value) {
  if (typeof value === 'string') return value.length <= 48 ? value : `sha1:${digest(value).slice(0, 12)}`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const c = canonicalSafe(value);
  return c.length <= 48 ? c : `sha1:${digest(c).slice(0, 12)}`;
}
