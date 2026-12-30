import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { PERSISTED_UPDATE_STATUSES, isPersistedUpdateStatus } from './prefs-store.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_DESKTOP_PREFS,
  DESKTOP_PREFS_FIELDS,
  PrefsStore,
  normalizeDesktopPrefs,
  readDesktopPrefs,
  writeDesktopPrefs,
} from './prefs-store.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'secondloop-prefs-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('desktop prefs store', () => {
  it('falls back to defaults when the file is missing or corrupt JSON', () => {
    const dir = tempDir();
    const file = join(dir, 'desktop-prefs.json');
    expect(readDesktopPrefs(file)).toEqual(DEFAULT_DESKTOP_PREFS);

    writeFileSync(file, '{not valid json', 'utf8');
    expect(readDesktopPrefs(file)).toEqual(DEFAULT_DESKTOP_PREFS);

    writeFileSync(file, '[]', 'utf8');
    expect(readDesktopPrefs(file)).toEqual(DEFAULT_DESKTOP_PREFS);
  });

  it('normalizes types and rejects unknown fields / invalid statuses', () => {
    expect(
      normalizeDesktopPrefs({
        trustedLocalScriptsAccepted: true,
        trustedAcceptedAt: '2025-01-01T00:00:00.000Z',
        autoCheckUpdates: false,
        lastUpdateCheckAt: 42,
        lastUpdateStatus: 'bogus',
        lastUpdateMessage: '',
        injected: 'evil',
      }),
    ).toEqual({
      trustedLocalScriptsAccepted: true,
      trustedAcceptedAt: '2025-01-01T00:00:00.000Z',
      autoCheckUpdates: false,
      lastUpdateCheckAt: null,
      lastUpdateStatus: null,
      lastUpdateMessage: null,
    });
  });

  it('writes atomically with only whitelisted fields and no leftover tmp files', () => {
    const dir = tempDir();
    const file = join(dir, 'desktop-prefs.json');
    const prefs = {
      trustedLocalScriptsAccepted: true,
      trustedAcceptedAt: '2025-02-03T04:05:06.000Z',
      autoCheckUpdates: false,
      lastUpdateCheckAt: '2025-02-04T00:00:00.000Z',
      lastUpdateStatus: 'unconfigured' as const,
      lastUpdateMessage: '当前版本暂未配置更新源',
    };
    writeDesktopPrefs(file, { ...prefs, extra: 'nope' } as never);

    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual([...DESKTOP_PREFS_FIELDS].sort());
    expect(raw).toEqual(prefs);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('stamps trustedAcceptedAt on false -> true transition and preserves it afterwards', () => {
    const dir = tempDir();
    const file = join(dir, 'desktop-prefs.json');
    const store = new PrefsStore(file, {
      now: () => new Date('2025-03-04T05:06:07.000Z'),
    });

    expect(store.ensure()).toEqual(DEFAULT_DESKTOP_PREFS);
    expect(store.get().trustedLocalScriptsAccepted).toBe(false);
    expect(store.get().trustedAcceptedAt).toBeNull();

    const afterFalse = store.update({ trustedLocalScriptsAccepted: false });
    expect(afterFalse.trustedAcceptedAt).toBeNull();

    const afterTrue = store.update({ trustedLocalScriptsAccepted: true });
    expect(afterTrue.trustedLocalScriptsAccepted).toBe(true);
    expect(afterTrue.trustedAcceptedAt).toBe('2025-03-04T05:06:07.000Z');

    const afterOther = store.update({ autoCheckUpdates: false });
    expect(afterOther.autoCheckUpdates).toBe(false);
    expect(afterOther.trustedAcceptedAt).toBe('2025-03-04T05:06:07.000Z');
    expect(store.get()).toEqual(afterOther);
  });

  it('persists update-check fields and ignores non-whitelisted patch keys', () => {
    const dir = tempDir();
    const file = join(dir, 'desktop-prefs.json');
    const store = new PrefsStore(file);

    store.update({ trustedLocalScriptsAccepted: true, autoCheckUpdates: true });
    const updated = store.update({
      lastUpdateCheckAt: '2025-05-06T07:08:09.000Z',
      lastUpdateStatus: 'unconfigured',
      lastUpdateMessage: '当前版本暂未配置更新源',
      unknownField: 'ignored',
      trustedLocalScriptsAccepted: 'yes',
    } as never);
    expect(updated.trustedLocalScriptsAccepted).toBe(true);
    expect(updated.autoCheckUpdates).toBe(true);
    expect(updated.lastUpdateCheckAt).toBe('2025-05-06T07:08:09.000Z');
    expect(updated.lastUpdateStatus).toBe('unconfigured');
    expect(updated.lastUpdateMessage).toBe('当前版本暂未配置更新源');
    expect((readFileSync(file, 'utf8') as string).includes('unknownField')).toBe(false);
  });

  it('persists only stable terminal update statuses and rejects transient ones', () => {
    expect(PERSISTED_UPDATE_STATUSES).toEqual([
      'idle',
      'unconfigured',
      'up-to-date',
      'available',
      'error',
    ]);
    for (const status of ['idle', 'unconfigured', 'up-to-date', 'available', 'error'] as const) {
      expect(isPersistedUpdateStatus(status)).toBe(true);
    }
    for (const status of ['checking', 'downloading', 'downloaded'] as const) {
      expect(isPersistedUpdateStatus(status)).toBe(false);
      expect(
        normalizeDesktopPrefs({
          lastUpdateStatus: status,
          lastUpdateMessage: 'transient',
        }).lastUpdateStatus,
      ).toBeNull();
    }
  });
});
