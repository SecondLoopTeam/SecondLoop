import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BlackboardSnapshot } from '@secondloop/core';
import {
  SharedSettingsRail,
  formatBytes,
  withParam,
  withPendingAsset,
  withRenamedSecret,
  withSecretPlaceholder,
  withoutAsset,
  withoutParam,
} from './SharedSettingsRail.js';

const noop = (): void => undefined;

function board(overrides: Partial<BlackboardSnapshot> = {}): BlackboardSnapshot {
  return {
    version: 2,
    contentHash: 'hash',
    entries: {},
    assetUris: {},
    params: [],
    secretRefs: {},
    assets: [],
    ...overrides,
  };
}

function render(snapshot: BlackboardSnapshot, expanded = true): string {
  return renderToStaticMarkup(
    <SharedSettingsRail
      blackboard={snapshot}
      onChange={noop}
      count={(snapshot.params?.length ?? 0) + (snapshot.assets?.length ?? 0)}
      expanded={expanded}
      onToggle={noop}
      onUploadAssets={noop}
      onRevealSecret={async () => ''}
      onSaveSecret={async () => undefined}
    />,
  );
}

describe('formatBytes', () => {
  it('renders a readable size and blanks an unknown one', () => {
    expect(formatBytes(500)).toBe('500 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(undefined)).toBe('');
  });
});

describe('SharedSettingsRail render', () => {
  it('shows a parameter key and its value together', () => {
    const html = render(
      board({
        entries: { brand: '科技极客', target: '' },
        params: [
          { key: 'brand', secret: false },
          { key: 'target', secret: false },
        ],
      }),
    );
    expect(html).toContain('brand');
    expect(html).toContain('科技极客');
    // An empty value reads as the gentle 「待填写」 placeholder, not a blank box.
    expect(html).toContain('待填写');
  });

  it('masks a sensitive parameter by default and never shows a plaintext', () => {
    const html = render(
      board({
        entries: {},
        params: [{ key: 'accessToken', secret: true }],
        secretRefs: { accessToken: { vaultId: 'v', version: 2, filled: true } },
      }),
    );
    expect(html).toContain('accessToken');
    expect(html).toContain('••••••••');
    expect(html).toContain('敏感');
    expect(html).toContain('显示');
  });

  it('renders an uploaded asset with a readable name, size and purpose, hiding the storage URI', () => {
    const html = render(
      board({
        assets: [
          {
            slotId: 'slot-manual',
            name: '品牌手册.md',
            mimeType: 'text/markdown',
            sizeBytes: 2048,
            purpose: '品牌参考',
            uploaded: true,
            uri: 'sl://internal/secret-object-key',
          },
        ],
        assetUris: { '品牌手册.md': 'sl://internal/secret-object-key' },
      }),
    );
    expect(html).toContain('品牌手册.md');
    expect(html).toContain('2.0 KB');
    expect(html).toContain('品牌参考');
    expect(html).toContain('替换');
    // The internal protocol path must never surface.
    expect(html).not.toContain('sl://');
  });

  it('renders a pending asset as a dashed card with an upload button', () => {
    const html = render(
      board({
        assets: [
          { slotId: 'slot-logo', name: '品牌 Logo', purpose: '角标', uploaded: false },
        ],
      }),
    );
    expect(html).toContain('品牌 Logo');
    expect(html).toContain('待上传');
    expect(html).toContain('上传文件');
  });

  it('offers a multi-select upload and a manual pending-slot entry', () => {
    const html = render(board());
    expect(html).toContain('上传（可多选）');
    expect(html).toContain('待上传位');
    expect(html).toContain('设为敏感信息');
  });
});

describe('shared-settings pure helpers', () => {
  it('withParam writes a non-sensitive value into entries and its metadata into params', () => {
    const next = withParam(board(), { key: 'brand', value: '科技极客' });
    expect(next.entries.brand).toBe('科技极客');
    expect(next.params).toEqual([{ key: 'brand', secret: false }]);
    expect(next.secretRefs).toEqual({});
  });

  it('withParam renames a key, dropping the old entry and keeping its metadata', () => {
    const start = board({
      entries: { old: 'v' },
      params: [{ key: 'old', secret: false, label: '品牌', description: '旧说明' }],
    });
    const next = withParam(start, { key: 'new', value: 'v', previousKey: 'old' });
    expect(next.entries).toEqual({ new: 'v' });
    expect(next.params).toEqual([
      { key: 'new', secret: false, label: '品牌', description: '旧说明' },
    ]);
  });

  it('withSecretPlaceholder never lets a plaintext reach entries and starts unfilled', () => {
    const next = withSecretPlaceholder(board({ entries: { accessToken: 'super-secret' } }), 'accessToken', 'vault-1');
    expect(next.entries.accessToken).toBeUndefined();
    expect(next.params).toEqual([{ key: 'accessToken', secret: true }]);
    expect(next.secretRefs.accessToken).toEqual({ vaultId: 'vault-1', version: 0, filled: false });
    expect(JSON.stringify(next)).not.toContain('super-secret');
  });

  it('withoutParam removes the value, its metadata and its vault pointer', () => {
    const start = board({
      entries: { accessToken: '' },
      params: [{ key: 'accessToken', secret: true }],
      secretRefs: { accessToken: { vaultId: 'v', version: 1, filled: true } },
    });
    const next = withoutParam(start, 'accessToken');
    expect(next.params).toEqual([]);
    expect(next.secretRefs).toEqual({});
  });

  it('withParam downgrades a sensitive key: drops the vault pointer and writes the value', () => {
    const start = board({
      params: [{ key: 'apiKey', secret: true }],
      secretRefs: { apiKey: { vaultId: 'v', version: 2, filled: true } },
    });
    const next = withParam(start, { key: 'apiKey', value: 'plain-now' });
    expect(next.secretRefs).toEqual({});
    expect(next.entries.apiKey).toBe('plain-now');
    expect(next.params).toEqual([{ key: 'apiKey', secret: false }]);
  });

  it('withSecretPlaceholder migrates the vault pointer when renaming a filled sensitive key', () => {
    const start = board({
      params: [
        { key: 'old', secret: true, label: '后台密码', type: 'string', description: '登录用' },
      ],
      secretRefs: { old: { vaultId: 'v-old', version: 1, filled: true } },
    });
    const next = withSecretPlaceholder(start, 'dbKey', 'v-new', 'old');
    expect(next.secretRefs.old).toBeUndefined();
    expect(next.secretRefs.dbKey).toEqual({ vaultId: 'v-old', version: 1, filled: true });
    expect(next.params).toEqual([
      { key: 'dbKey', secret: true, label: '后台密码', type: 'string', description: '登录用' },
    ]);
  });

  it('withRenamedSecret mints an unfilled pointer only when the old key had none', () => {
    const next = withRenamedSecret(board({ params: [{ key: 'old', secret: true }] }), {
      oldKey: 'old',
      newKey: 'newKey',
      vaultId: 'v-new',
    });
    expect(next.secretRefs.old).toBeUndefined();
    expect(next.secretRefs.newKey).toEqual({ vaultId: 'v-new', version: 0, filled: false });
    expect(next.params).toEqual([{ key: 'newKey', secret: true }]);
  });

  it('withPendingAsset adds an uploaded:false slot; withoutAsset drops it and cleans assetUris', () => {
    const added = withPendingAsset(board(), { slotId: 'slot-logo', name: '品牌 Logo', purpose: '角标' });
    expect(added.assets).toEqual([
      { slotId: 'slot-logo', name: '品牌 Logo', purpose: '角标', uploaded: false },
    ]);

    const uploaded = board({
      assets: [{ slotId: 'slot-logo', name: '品牌 Logo', uploaded: true, uri: 'sl://x' }],
      assetUris: { '品牌 Logo': 'sl://x' },
    });
    const removed = withoutAsset(uploaded, 'slot-logo');
    expect(removed.assets).toEqual([]);
    expect(removed.assetUris).toEqual({});
  });
});
