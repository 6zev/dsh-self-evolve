// Lossless-JSON sanitizer for tool outputs.
//
// The dsh host rejects tool results that are not lossless JSON:
// `undefined` values, NaN/Infinity, BigInt, Date objects, functions,
// symbols, circular refs and -0 all fail the round-trip check
// ("value is not lossless JSON"). Optional record fields (an untested
// host's fingerprint, a direct host's jumpChain, ...) leak exactly
// those (a hand-written skill's missing createdAt, a note's absent
// tags, ...), so every tool return passes through here at the boundary.
//
// Rules: undefined/function/symbol object keys are dropped (array
// slots become null, matching JSON.stringify); NaN/±Infinity → null;
// -0 → 0; BigInt → number when safe, else string; Date → ISO string
// (invalid Date → null); other objects with toJSON() use it; Map/Set
// become plain objects/arrays; circular refs become null.
export function toLosslessJson(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (type === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) && BigInt(asNumber) === value
      ? asNumber
      : value.toString();
  }
  if (type === 'function' || type === 'symbol') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => toLosslessJson(item, seen));
    }
    if (value instanceof Map) {
      const out = {};
      for (const [k, v] of value) out[String(k)] = toLosslessJson(v, seen);
      return out;
    }
    if (value instanceof Set) {
      return [...value].map((item) => toLosslessJson(item, seen));
    }
    if (typeof value.toJSON === 'function') {
      return toLosslessJson(value.toJSON(), seen);
    }
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      out[key] = toLosslessJson(v, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
