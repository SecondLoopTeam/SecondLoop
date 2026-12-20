import { describe, expect, it } from 'vitest';
import type { BlackboardSnapshot } from '../contracts/graph.js';
import {
  SECRET_MASK,
  isSecretKey,
  maskSensitive,
  normalizeBlackboard,
  secretParamKeys,
} from './blackboard.js';

describe('normalizeBlackboard', () => {
  it('upgrades a v1 snapshot (entries + assetUris) to a complete v2 shape', () => {
    const v1 = {
      version: 3,
      contentHash: 'abc',
      entries: { brand: 'Acme', tone: 'professional' },
      assetUris: { logo: 'storage://logo.png' },
    };

    const v2 = normalizeBlackboard(v1);
    expect(v2.version).toBe(3);
    expect(v2.contentHash).toBe('abc');
    expect(v2.entries).toEqual({ brand: 'Acme', tone: 'professional' });
    expect(v2.assetUris).toEqual({ logo: 'storage://logo.png' });
    // entries keys become non-secret params
    expect(v2.params).toEqual([
      { key: 'brand', secret: false },
      { key: 'tone', secret: false },
    ]);
    expect(v2.secretRefs).toEqual({});
    // legacy asset becomes an uploaded asset with no size / hash
    expect(v2.assets).toEqual([
      { slotId: 'logo', name: 'logo', uploaded: true, uri: 'storage://logo.png' },
    ]);
  });

  it('is idempotent: normalizing a normalized snapshot is a deep-equal no-op', () => {
    const once = normalizeBlackboard({
      version: 1,
      contentHash: 'h',
      entries: { a: 1 },
      assetUris: { f: 'storage://f.pdf' },
    });
    const twice = normalizeBlackboard(once);
    expect(twice).toEqual(once);
  });

  it('tolerates junk / missing shapes without throwing', () => {
    for (const raw of [undefined, null, 42, 'x', [], { entries: 5, assetUris: 'nope' }]) {
      const v2 = normalizeBlackboard(raw);
      expect(v2.version).toBeGreaterThanOrEqual(1);
      expect(v2.entries).toEqual({});
      expect(v2.assetUris).toEqual({});
      expect(Array.isArray(v2.params)).toBe(true);
      expect(Array.isArray(v2.assets)).toBe(true);
    }
  });

  it('defaults version to 1 and contentHash to empty when absent', () => {
    const v2 = normalizeBlackboard({ entries: {} });
    expect(v2.version).toBe(1);
    expect(v2.contentHash).toBe('');
  });

  it('strips a secret-keyed plaintext out of entries (vault is the only source of truth)', () => {
    const v2 = normalizeBlackboard({
      version: 2,
      entries: { brand: 'Acme', apiKey: 'should-not-survive' },
      params: [
        { key: 'brand', secret: false },
        { key: 'apiKey', secret: true },
      ],
      secretRefs: { apiKey: { vaultId: 'vault-1', version: 4, filled: true } },
    });

    expect(v2.entries).toEqual({ brand: 'Acme' });
    expect(v2.entries.apiKey).toBeUndefined();
    const apiParam = v2.params.find((param) => param.key === 'apiKey');
    expect(apiParam?.secret).toBe(true);
    expect(v2.secretRefs.apiKey?.version).toBe(4);
  });

  it('synthesises a secret param for a secretRef that has no metadata yet', () => {
    const v2 = normalizeBlackboard({
      entries: {},
      secretRefs: { token: { vaultId: 'v', version: 1, filled: false } },
    });
    expect(v2.params).toEqual([{ key: 'token', secret: true }]);
  });

  it('keeps params metadata (label / type / description) it was given', () => {
    const v2 = normalizeBlackboard({
      entries: {},
      params: [
        { key: 'count', secret: false, type: 'number', label: '数量', description: '份数' },
      ],
    });
    expect(v2.params[0]).toEqual({
      key: 'count',
      secret: false,
      type: 'number',
      label: '数量',
      description: '份数',
    });
  });

  it('drops a stale secretRef for a key the draft declares non-sensitive (downgrade)', () => {
    const v2 = normalizeBlackboard({
      version: 2,
      entries: { apiKey: 'now-plain' },
      params: [{ key: 'apiKey', secret: false }],
      secretRefs: { apiKey: { vaultId: 'vault-1', version: 3, filled: true } },
    });
    expect(v2.secretRefs.apiKey).toBeUndefined();
    expect(v2.entries.apiKey).toBe('now-plain');
    expect(v2.params.find((param) => param.key === 'apiKey')?.secret).toBe(false);
    // Idempotent: normalising again keeps it non-sensitive.
    const again = normalizeBlackboard(v2);
    expect(again.secretRefs.apiKey).toBeUndefined();
    expect(again.entries.apiKey).toBe('now-plain');
  });
});

describe('secret helpers', () => {
  const snapshot: BlackboardSnapshot = {
    version: 1,
    contentHash: '',
    entries: { brand: 'Acme', token: 'plain' },
    assetUris: {},
    params: [
      { key: 'brand', secret: false },
      { key: 'token', secret: true },
    ],
    secretRefs: { token: { vaultId: 'v', version: 1, filled: true } },
    assets: [],
  };

  it('isSecretKey sees both metadata and vault pointers', () => {
    expect(isSecretKey(snapshot, 'token')).toBe(true);
    expect(isSecretKey(snapshot, 'brand')).toBe(false);
    expect(isSecretKey({ version: 1, contentHash: '', entries: {}, assetUris: {}, secretRefs: { x: { vaultId: 'v', version: 1, filled: true } } }, 'x')).toBe(true);
  });

  it('secretParamKeys lists every sensitive key', () => {
    expect([...secretParamKeys(snapshot)].sort()).toEqual(['token']);
  });

  it('maskSensitive never lets a secret value survive', () => {
    const masked = maskSensitive(snapshot);
    // normalize already strips the secret plaintext; the mask pass is defence in depth.
    expect(masked.entries.token).toBeUndefined();
    expect(masked.entries.brand).toBe('Acme');
  });

  it('SECRET_MASK is the standard bullet mask', () => {
    expect(SECRET_MASK).toBe('••••••••');
  });
});
