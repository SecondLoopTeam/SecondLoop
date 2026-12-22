import { describe, expect, it } from 'vitest';
import { filterBrowserStateForScope } from '../src/browser-provider.js';
import type { SerializedBrowserState } from '@secondloop/core';

/** Issue #57 M5 — associated-domain trust cookies survive scope filtering. */
function stateWithCookies(domains: string[]): SerializedBrowserState {
  return {
    schemaVersion: 1,
    storageState: {
      cookies: domains.map((domain, index) => ({
        name: `c${String(index)}`,
        value: 'v',
        domain,
        path: '/',
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: 'Lax' as const,
      })) as never,
      origins: [],
    },
    sessionStorageByOrigin: {},
    capturedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('filterBrowserStateForScope — allowedDomains ∪ trustCookieDomains', () => {
  it('keeps the primary site and configured associated-domain cookies, drops others', () => {
    const state = stateWithCookies(['.douyin.com', '.bytedance.com', '.evil.com']);
    const filtered = filterBrowserStateForScope(state, {
      allowedDomains: ['douyin.com'],
      trustCookieDomains: ['bytedance.com'],
    });
    expect(filtered.storageState.cookies.map((c) => c['domain'])).toEqual([
      '.douyin.com',
      '.bytedance.com',
    ]);
  });

  it('without trustCookieDomains only the primary site is retained (legacy behaviour)', () => {
    const state = stateWithCookies(['.douyin.com', '.bytedance.com']);
    const filtered = filterBrowserStateForScope(state, { allowedDomains: ['douyin.com'] });
    expect(filtered.storageState.cookies.map((c) => c['domain'])).toEqual(['.douyin.com']);
  });

  it('anonymous session: keeps the target site cookies AND the trust domains (R3 P1-3)', () => {
    // Before the fix, merging trustCookieDomains into allowedDomains made this look like an
    // explicit profile scope and dropped the target site's own douyin.com cookies.
    const state = stateWithCookies(['.douyin.com', '.bytedance.com', '.evil.com']);
    const filtered = filterBrowserStateForScope(state, {
      allowedDomains: [],
      trustCookieDomains: ['bytedance.com'],
      targetUrl: 'https://www.douyin.com/video/1',
    });
    expect(filtered.storageState.cookies.map((c) => c['domain'])).toEqual([
      '.douyin.com',
      '.bytedance.com',
    ]);
  });

  it('ignores fail-safe invalid trust entries (*, *.com, empty) that would widen the scope', () => {
    const state = stateWithCookies(['.douyin.com', '.com', '.evil.com']);
    const filtered = filterBrowserStateForScope(state, {
      allowedDomains: [],
      trustCookieDomains: ['', '*', '*.com', 'com', '*.co.uk'],
      targetUrl: 'https://www.douyin.com/video/1',
    });
    expect(filtered.storageState.cookies.map((c) => c['domain'])).toEqual(['.douyin.com']);
  });

  it('empty trustCookieDomains does not widen an anonymous target scope', () => {
    const state = stateWithCookies(['.douyin.com', '.bytedance.com']);
    const filtered = filterBrowserStateForScope(state, {
      allowedDomains: [],
      trustCookieDomains: [],
      targetUrl: 'https://www.douyin.com/video/1',
    });
    expect(filtered.storageState.cookies.map((c) => c['domain'])).toEqual(['.douyin.com']);
  });
});
