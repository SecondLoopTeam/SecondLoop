import { describe, expect, it } from 'vitest';
import type { DeviceProfileParams, SerializedBrowserState } from '@secondloop/core';
import {
  DEFAULT_VIEWPORT,
  buildContextOptions,
  resolveSessionDeviceProfile,
} from '../src/browser-provider.js';

/**
 * `buildContextOptions` is the seam that lets a session look like a real desktop instead of a
 * bare container (Issue #57 M2): locale, timezone, screen, DPR, colour scheme and
 * `Accept-Language` all come from the caller's device profile.
 *
 * The property these tests exist for is the *other* half of that change: a session created
 * without a device profile must produce exactly the context options it produced before the
 * feature existed. Anything else — an added `undefined` key, a defaulted locale, a viewport
 * that follows the screen size — is a silent regression for every existing workflow, and none
 * of it needs a browser to assert.
 */

const VIEWPORT = { width: 1024, height: 768 };

const initialState = {
  storageState: { cookies: [], origins: [] },
  sessionStorageByOrigin: { 'https://example.test': { k: 'v' } },
} as unknown as SerializedBrowserState;

describe('without a device profile', () => {
  it('returns only the viewport, exactly as before device profiles existed', () => {
    const options = buildContextOptions(VIEWPORT, undefined, undefined);
    expect(options).toEqual({ viewport: VIEWPORT });
    // Not just `toEqual`: no extra key may exist at all, including keys set to undefined.
    expect(Object.keys(options)).toEqual(['viewport']);
  });

  it('adds only the storage state when there is state to restore', () => {
    const options = buildContextOptions(VIEWPORT, initialState, undefined);
    expect(Object.keys(options).sort()).toEqual(['storageState', 'viewport']);
    expect(options.storageState).toBe(initialState.storageState);
    expect(options.locale).toBeUndefined();
    expect(options.timezoneId).toBeUndefined();
    expect(options.screen).toBeUndefined();
    expect(options.deviceScaleFactor).toBeUndefined();
    expect(options.colorScheme).toBeUndefined();
    expect(options.extraHTTPHeaders).toBeUndefined();
  });

  it('keeps the default viewport at the coordinate-contract size', () => {
    expect(DEFAULT_VIEWPORT).toEqual({ width: 1280, height: 800 });
  });
});

describe('with a device profile', () => {
  const profile: DeviceProfileParams = {
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    screen: { width: 1920, height: 1080 },
    deviceScaleFactor: 2,
    colorScheme: 'light',
    acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
  };

  it('maps every supplied field onto the Playwright context options', () => {
    expect(buildContextOptions(VIEWPORT, undefined, profile)).toEqual({
      viewport: VIEWPORT,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      screen: { width: 1920, height: 1080 },
      deviceScaleFactor: 2,
      colorScheme: 'light',
      extraHTTPHeaders: { 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
    });
  });

  it('describes a desktop without moving the emulated viewport', () => {
    // The SoM/Live Watch contract is the viewport rectangle. A screen size larger than the
    // viewport is the whole point (a real 1080p desktop showing a 1280x800 window), and it
    // must not resize the page.
    const options = buildContextOptions(DEFAULT_VIEWPORT, undefined, {
      screen: { width: 1920, height: 1080 },
    });
    expect(options.viewport).toBe(DEFAULT_VIEWPORT);
    expect(options.screen).toEqual({ width: 1920, height: 1080 });
  });

  it('applies only the fields that were actually supplied', () => {
    const options = buildContextOptions(VIEWPORT, undefined, { locale: 'en-US' });
    expect(options).toEqual({ viewport: VIEWPORT, locale: 'en-US' });
  });

  it('ignores blank strings and non-positive scale factors instead of overriding', () => {
    const options = buildContextOptions(VIEWPORT, undefined, {
      locale: '',
      timezoneId: '',
      acceptLanguage: '',
      deviceScaleFactor: 0,
    });
    expect(Object.keys(options)).toEqual(['viewport']);
  });

  it('leaves an existing storage state in place alongside the profile', () => {
    const options = buildContextOptions(VIEWPORT, initialState, { locale: 'ja-JP' });
    expect(Object.keys(options).sort()).toEqual(['locale', 'storageState', 'viewport']);
    expect(options.locale).toBe('ja-JP');
  });
});

describe('default device profile merge (Issue #57 M6B)', () => {
  const defaults: DeviceProfileParams = {
    screen: { width: 1920, height: 1080 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
  };

  it('returns the defaults verbatim when the caller supplies no profile', () => {
    expect(resolveSessionDeviceProfile(defaults, undefined)).toEqual(defaults);
  });

  it('returns undefined when neither side supplies a profile (pre-M6B behaviour)', () => {
    expect(resolveSessionDeviceProfile(undefined, undefined)).toBeUndefined();
    expect(resolveSessionDeviceProfile(undefined, { locale: 'en-US' })).toEqual({ locale: 'en-US' });
  });

  it('shallow-merges the caller on top of the defaults instead of replacing them', () => {
    expect(resolveSessionDeviceProfile(defaults, { locale: 'en-US' })).toEqual({
      ...defaults,
      locale: 'en-US',
    });
    // An explicit undefined field must not erase a default.
    expect(
      resolveSessionDeviceProfile(defaults, { locale: undefined, timezoneId: 'Europe/Paris' }),
    ).toEqual({ ...defaults, timezoneId: 'Europe/Paris' });
  });

  it('maps the merged default profile onto the newContext arguments with the frozen viewport', () => {
    const profile = resolveSessionDeviceProfile(defaults, { colorScheme: 'dark' });
    const options = buildContextOptions(DEFAULT_VIEWPORT, undefined, profile);
    expect(options).toEqual({
      viewport: { width: 1280, height: 800 },
      screen: { width: 1920, height: 1080 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      extraHTTPHeaders: { 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      colorScheme: 'dark',
    });
    // The coordinate contract: screen != viewport, viewport untouched.
    expect(options.viewport).toEqual({ width: 1280, height: 800 });
    expect(options.screen).not.toEqual(options.viewport);
  });

  it('lets a caller override the screen without disturbing the other defaults', () => {
    const profile = resolveSessionDeviceProfile(defaults, { screen: { width: 2560, height: 1440 } });
    const options = buildContextOptions(DEFAULT_VIEWPORT, undefined, profile);
    expect(options.screen).toEqual({ width: 2560, height: 1440 });
    expect(options.locale).toBe('zh-CN');
    expect(options.timezoneId).toBe('Asia/Shanghai');
    expect(options.viewport).toEqual(DEFAULT_VIEWPORT);
  });
});
