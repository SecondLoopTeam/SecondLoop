/**
 * Canonical JSON: object keys sorted, no insignificant whitespace.
 *
 * `inputHash` is only reproducible if two structurally equal configs serialize to
 * the same bytes, and `JSON.stringify` preserves insertion order — so a config
 * round-tripped through storage would otherwise hash differently.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set());
}

function serialize(value: unknown, seen: Set<object>): string {
  if (value === null) return 'null';

  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      // `NaN` and the infinities are not JSON; they would silently become `null`
      // and make two different configs hash the same. Refuse instead.
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalJson cannot represent non-finite number ${String(value)}`);
      }
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'undefined':
    case 'function':
    case 'symbol':
      // Matches JSON.stringify: these vanish from objects and become `null` in arrays.
      return 'null';
    default:
      break;
  }

  if (typeof value === 'bigint') {
    throw new TypeError('canonicalJson cannot represent bigint');
  }

  const object = value as object;
  if (seen.has(object)) {
    throw new TypeError('canonicalJson cannot represent a cyclic structure');
  }
  seen.add(object);

  try {
    if (Array.isArray(object)) {
      const parts = object.map((entry) => serialize(entry, seen));
      return `[${parts.join(',')}]`;
    }

    if (object instanceof Date) {
      return JSON.stringify(object.toISOString());
    }

    if (object instanceof Uint8Array) {
      return JSON.stringify(Array.from(object));
    }

    const record = object as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${serialize(entry, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(object);
  }
}
