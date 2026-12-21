// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { StorageSettings, formatBytes, autoPruneCleanupNotice } from './StorageSettings.js';

describe('formatBytes', () => {
  it('matches the design’s GB / MB formatting', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(684 * 1024 ** 2)).toBe('684 MB');
    expect(formatBytes(1.42 * 1024 ** 3)).toBe('1.42 GB');
    expect(formatBytes(512)).toBe('512 B');
  });
});

describe('StorageSettings', () => {
  it('first paints a loading state (effects have not run under static render)', () => {
    const html = renderToStaticMarkup(<StorageSettings />);
    expect(html).toContain('正在读取本机存储占用');
  });
});

describe('autoPruneCleanupNotice', () => {
  it('lets cleanup proceed only when auto-prune is explicitly on', () => {
    expect(autoPruneCleanupNotice(true)).toBeNull();
  });

  it('explains the lazy no-op when auto-prune is off or absent', () => {
    expect(autoPruneCleanupNotice(false)).toContain('自动清理未启用');
    expect(autoPruneCleanupNotice(undefined)).toContain('自动清理未启用');
  });
});
