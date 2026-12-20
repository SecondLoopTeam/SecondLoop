import { describe, expect, it } from 'vitest';
import type { BlackboardSnapshot } from '../contracts/graph.js';
import { normalizeBlackboard } from './blackboard.js';
import {
  buildSharedContextForAgent,
  describeSecretRefs,
  mergeSharedSettings,
  secretMask,
} from './shared-settings.js';

const snapshot: BlackboardSnapshot = {
  version: 1,
  contentHash: '',
  entries: { brand: 'Acme' },
  assetUris: { 'logo.png': 'storage://logo.png' },
  params: [
    { key: 'brand', type: 'string', secret: false },
    { key: 'apiKey', secret: true },
  ],
  secretRefs: { apiKey: { vaultId: 'vault-1', version: 2, filled: true } },
  assets: [
    {
      slotId: 'logo',
      name: 'logo.png',
      mimeType: 'image/png',
      sizeBytes: 2048,
      uploaded: true,
      uri: 'storage://logo.png',
      contentSha256: 'sha-logo',
    },
  ],
};

describe('buildSharedContextForAgent', () => {
  it('exposes non-secret values but never a secret value', () => {
    const context = buildSharedContextForAgent(snapshot);
    const brand = context.params.find((param) => param.key === 'brand');
    const apiKey = context.params.find((param) => param.key === 'apiKey');

    expect(brand?.value).toBe('Acme');
    expect(apiKey?.secret).toBe(true);
    expect(apiKey?.filled).toBe(true);
    // A secret parameter must never carry a `value` field.
    expect(Object.prototype.hasOwnProperty.call(apiKey ?? {}, 'value')).toBe(false);
  });

  it('renders a summary that names secrets but not their value', () => {
    const { summary } = buildSharedContextForAgent(snapshot);
    expect(summary).toContain('brand');
    expect(summary).toContain('Acme');
    expect(summary).toContain('apiKey');
    expect(summary).toContain('已填值');
    // Nothing that could be a secret plaintext appears.
    expect(summary).not.toContain('storage://logo.png');
  });

  it('marks a pending asset slot as 待上传', () => {
    const pending: BlackboardSnapshot = {
      version: 1,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [],
      secretRefs: {},
      assets: [{ slotId: 'brief', name: '品牌手册', uploaded: false, purpose: '品牌手册' }],
    };
    const { summary, assets } = buildSharedContextForAgent(pending);
    expect(assets[0]?.uploaded).toBe(false);
    expect(summary).toContain('待上传');
  });

  it('never reveals a secret plaintext even when revealSecrets is true', () => {
    const context = buildSharedContextForAgent(snapshot, { revealSecrets: true });
    const apiKey = context.params.find((param) => param.key === 'apiKey');
    expect(Object.prototype.hasOwnProperty.call(apiKey ?? {}, 'value')).toBe(false);
  });
});

describe('mergeSharedSettings', () => {
  it('merges entries, params and uploaded assets and fills the compat view', () => {
    const merged = mergeSharedSettings(undefined, {
      entries: { brand: 'Acme' },
      params: [{ key: 'brand', secret: false }],
      assets: [
        { slotId: 'logo', name: 'logo.png', uploaded: true, uri: 'storage://logo.png' },
      ],
    });

    expect(merged.entries).toEqual({ brand: 'Acme' });
    expect(merged.assets.map((asset) => asset.slotId)).toEqual(['logo']);
    expect(merged.assetUris).toEqual({ 'logo.png': 'storage://logo.png' });
    expect(merged.contentHash).not.toBe('');
  });

  it('removeKeys drops the key from entries, params and assets together', () => {
    const merged = mergeSharedSettings(snapshot, { removeKeys: ['brand', 'logo'] });
    expect(merged.entries.brand).toBeUndefined();
    expect(merged.params.some((param) => param.key === 'brand')).toBe(false);
    expect(merged.assets.some((asset) => asset.slotId === 'logo')).toBe(false);
  });

  it('refuses to store a secret value in entries (vault is the only home)', () => {
    const merged = mergeSharedSettings(undefined, {
      entries: { apiKey: 'should-not-survive' },
      params: [{ key: 'apiKey', secret: true }],
    });
    expect(merged.entries.apiKey).toBeUndefined();
    expect(merged.params.find((param) => param.key === 'apiKey')?.secret).toBe(true);
  });

  it('recomputes contentHash when an entry changes', () => {
    const first = mergeSharedSettings(snapshot, { entries: { brand: 'Acme' } });
    const second = mergeSharedSettings(snapshot, { entries: { brand: 'Globex' } });
    expect(first.contentHash).not.toBe(second.contentHash);
  });

  it('removeKeys deletes the vault pointer so a removed sensitive parameter cannot resurrect', () => {
    const start: BlackboardSnapshot = {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [{ key: 'apiKey', secret: true }],
      secretRefs: { apiKey: { vaultId: 'vault-1', version: 3, filled: true } },
      assets: [],
    };
    const merged = mergeSharedSettings(start, { removeKeys: ['apiKey'] });
    expect(merged.params.some((param) => param.key === 'apiKey')).toBe(false);
    expect(merged.secretRefs.apiKey).toBeUndefined();
    // A read-time normalise must not synthesise the deleted key back.
    expect(normalizeBlackboard(merged).params.some((param) => param.key === 'apiKey')).toBe(false);
  });

  it('an explicit downgrade (params secret:false) drops the stale pointer and keeps the new value', () => {
    const start: BlackboardSnapshot = {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [{ key: 'apiKey', secret: true }],
      secretRefs: { apiKey: { vaultId: 'vault-1', version: 3, filled: true } },
      assets: [],
    };
    const merged = mergeSharedSettings(start, {
      entries: { apiKey: 'plain-now' },
      params: [{ key: 'apiKey', secret: false }],
    });
    expect(merged.entries.apiKey).toBe('plain-now');
    expect(merged.secretRefs.apiKey).toBeUndefined();
    expect(merged.params.find((param) => param.key === 'apiKey')?.secret).toBe(false);
  });

  it('renames a sensitive parameter: the old pointer is dropped and the new param appears', () => {
    const start: BlackboardSnapshot = {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [{ key: 'apiKey', secret: true }],
      secretRefs: { apiKey: { vaultId: 'vault-1', version: 3, filled: true } },
      assets: [],
    };
    const merged = mergeSharedSettings(start, {
      removeKeys: ['apiKey'],
      params: [{ key: 'dbKey', secret: true }],
    });
    expect(merged.secretRefs.apiKey).toBeUndefined();
    expect(merged.params.some((param) => param.key === 'apiKey')).toBe(false);
    expect(merged.params.find((param) => param.key === 'dbKey')?.secret).toBe(true);
  });
});

describe('secret read helpers', () => {
  it('describeSecretRefs exposes version metadata keyed by name', () => {
    const refs = describeSecretRefs(snapshot);
    expect(refs).toEqual([{ key: 'apiKey', vaultId: 'vault-1', version: 2, filled: true }]);
  });

  it('secretMask returns the standard bullets', () => {
    expect(secretMask()).toBe('••••••••');
  });
});
