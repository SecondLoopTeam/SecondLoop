import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrefsStore } from './prefs-store.js';
import {
  UPDATE_CHECK_UNCONFIGURED_MESSAGE,
  maybeRunStartupUpdateCheck,
  runPlaceholderUpdateCheck,
} from './update-check.js';

const dirs: string[] = [];

function tempPrefsStore(): { store: PrefsStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'secondloop-update-check-'));
  dirs.push(dir);
  return { store: new PrefsStore(join(dir, 'desktop-prefs.json')), dir };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('startup auto update check', () => {
  it('runs the placeholder check when autoCheckUpdates is true and persists prefs', () => {
    const { store } = tempPrefsStore();
    store.ensure();
    const checkSpy = vi.fn((patch: Parameters<PrefsStore['update']>[0]) => store.update(patch));
    const logger = { info: vi.fn(), warn: vi.fn() };
    const now = new Date('2025-08-09T10:11:12.000Z');

    const result = maybeRunStartupUpdateCheck({
      prefs: { get: () => store.get(), update: checkSpy },
      now: () => now,
      logger,
    });

    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      status: 'unconfigured',
      message: UPDATE_CHECK_UNCONFIGURED_MESSAGE,
      checkedAt: now.toISOString(),
    });
    expect(store.get()).toMatchObject({
      autoCheckUpdates: true,
      lastUpdateCheckAt: now.toISOString(),
      lastUpdateStatus: 'unconfigured',
      lastUpdateMessage: UPDATE_CHECK_UNCONFIGURED_MESSAGE,
    });
    expect(logger.info).toHaveBeenCalledWith('startup update check: unconfigured');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does nothing when autoCheckUpdates is false', () => {
    const { store } = tempPrefsStore();
    store.ensure();
    store.update({ autoCheckUpdates: false });
    const update = vi.fn(store.update.bind(store));

    const result = maybeRunStartupUpdateCheck({
      prefs: { get: () => store.get(), update },
    });

    expect(result).toBeNull();
    expect(update).not.toHaveBeenCalled();
    expect(store.get().lastUpdateCheckAt).toBeNull();
    expect(store.get().lastUpdateStatus).toBeNull();
  });

  it('swallows failures silently and logs a warning', () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const result = maybeRunStartupUpdateCheck({
      prefs: {
        get: () => {
          throw new Error('prefs unreadable');
        },
        update: () => {
          throw new Error('should not be called');
        },
      },
      logger,
    });

    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith('startup update check failed: prefs unreadable');
  });

  it('runPlaceholderUpdateCheck never calls fetch or any network API', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const update = vi.fn();
    const result = runPlaceholderUpdateCheck({ update });
    expect(result.status).toBe('unconfigured');
    expect(update).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
