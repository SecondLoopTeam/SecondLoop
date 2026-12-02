import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonical-json.js';
import { sha256Hex } from './sha256.js';

/**
 * These are not self-tests of an implementation detail: `inputHash` is the cache
 * key for every artifact in the system, so a wrong digest silently means either
 * permanent cache misses (wasted compute) or false hits (stale output shipped).
 */

describe('sha256Hex', () => {
  it('matches the FIPS 180-4 vectors for the empty string and "abc"', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('matches the reference digest for a multi-block payload', () => {
    const payload = 'a'.repeat(1_000_000);
    expect(sha256Hex(payload)).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });

  it('handles a payload whose length lands exactly on a block boundary', () => {
    // 55 bytes is the largest input that still fits its padding in one block;
    // 56 forces a second block. Both must be correct or long configs would drift.
    expect(sha256Hex('a'.repeat(55))).toBe(
      '9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318',
    );
    expect(sha256Hex('a'.repeat(56))).toBe(
      'b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a',
    );
  });

  it('distinguishes inputs that differ in one byte', () => {
    expect(sha256Hex('abc')).not.toBe(sha256Hex('abd'));
  });
});

describe('canonicalJson', () => {
  it('sorts object keys so insertion order cannot change the digest', () => {
    const left = { b: 2, a: 1 };
    const right = { a: 1, b: 2 };
    expect(canonicalJson(left)).toBe(canonicalJson(right));
    expect(canonicalJson(left)).toBe('{"a":1,"b":2}');
  });

  it('preserves array order, which is semantically meaningful', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
  });

  it('sorts keys at every depth', () => {
    const value = { outer: { z: 1, a: [{ y: 2, b: 3 }] } };
    expect(canonicalJson(value)).toBe('{"outer":{"a":[{"b":3,"y":2}],"z":1}}');
  });

  it('drops undefined object entries but keeps null array slots, matching JSON.stringify', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson([1, undefined, 3])).toBe('[1,null,3]');
  });

  it('refuses values that JSON would silently coerce, because that would merge distinct configs', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ n: Number.POSITIVE_INFINITY })).toThrow(TypeError);
    expect(() => canonicalJson({ n: 1n })).toThrow(TypeError);
  });

  it('refuses cyclic structures instead of overflowing the stack', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(TypeError);
  });
});
