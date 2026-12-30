import { describe, expect, it } from 'vitest';
import {
  controlPlaneOriginForPort,
  decideNavigation,
  decideWindowOpen,
  isLoopbackControlPlaneOrigin,
  isOAuthPopupUrl,
  isTrustedControlPlaneUrl,
  isTrustedIpcSender,
} from './security.js';

const ORIGIN = 'http://127.0.0.1:51234';

describe('control-plane origin validation', () => {
  it('builds and validates exact loopback origins', () => {
    expect(controlPlaneOriginForPort(51234)).toBe(ORIGIN);
    expect(() => controlPlaneOriginForPort(0)).toThrow();
    expect(() => controlPlaneOriginForPort(70000)).toThrow();
    expect(isLoopbackControlPlaneOrigin(ORIGIN)).toBe(true);
    expect(isLoopbackControlPlaneOrigin('http://127.0.0.1')).toBe(false);
    expect(isLoopbackControlPlaneOrigin('https://127.0.0.1:51234')).toBe(false);
    expect(isLoopbackControlPlaneOrigin('http://localhost:51234')).toBe(false);
    expect(isLoopbackControlPlaneOrigin('http://127.0.0.1:51234/path')).toBe(false);
  });

  it('only trusts the exact control-plane URL origin', () => {
    expect(isTrustedControlPlaneUrl(`${ORIGIN}/`, ORIGIN)).toBe(true);
    expect(isTrustedControlPlaneUrl(`${ORIGIN}/workbench?x=1`, ORIGIN)).toBe(true);
    for (const bad of [
      'http://localhost:51234/',
      'http://127.0.0.1:51235/',
      'http://[::1]:51234/',
      'https://127.0.0.1:51234/',
      'http://user:pass@127.0.0.1:51234/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,hi',
      'about:blank',
      'not a url',
    ]) {
      expect(isTrustedControlPlaneUrl(bad, ORIGIN), bad).toBe(false);
    }
    expect(isTrustedControlPlaneUrl(`${ORIGIN}/`, 'http://localhost:51234')).toBe(false);
  });

  it('requires the main webContents main frame with both URLs same-origin', () => {
    const valid = {
      isMainWebContents: true,
      isMainFrame: true,
      frameUrl: `${ORIGIN}/`,
      senderUrl: `${ORIGIN}/a`,
    };
    expect(isTrustedIpcSender(valid, ORIGIN)).toBe(true);
    // Missing senderFrame (senderFrame null/undefined) and sub-frame of the main window.
    expect(isTrustedIpcSender({ ...valid, isMainFrame: false }, ORIGIN)).toBe(false);
    // Another webContents (e.g. OAuth child) even with a trusted looking URL.
    expect(isTrustedIpcSender({ ...valid, isMainWebContents: false }, ORIGIN)).toBe(false);
    // Both URLs are mandatory; missing either is rejected.
    expect(isTrustedIpcSender({ ...valid, frameUrl: undefined }, ORIGIN)).toBe(false);
    expect(isTrustedIpcSender({ ...valid, senderUrl: undefined }, ORIGIN)).toBe(false);
    expect(isTrustedIpcSender({ ...valid, frameUrl: '' }, ORIGIN)).toBe(false);
    expect(isTrustedIpcSender({ ...valid, senderUrl: '' }, ORIGIN)).toBe(false);
    expect(
      isTrustedIpcSender(
        { ...valid, frameUrl: 'https://evil.example/', senderUrl: `${ORIGIN}/` },
        ORIGIN,
      ),
    ).toBe(false);
    expect(
      isTrustedIpcSender(
        { ...valid, frameUrl: `${ORIGIN}/`, senderUrl: 'https://evil.example/' },
        ORIGIN,
      ),
    ).toBe(false);
    expect(isTrustedIpcSender({ ...valid, frameUrl: `${ORIGIN}/` }, 'invalid')).toBe(false);
  });
});

describe('window open and navigation policy', () => {
  it('allows isolated child windows for same-origin and OAuth popups', () => {
    expect(decideWindowOpen(`${ORIGIN}/settings`, ORIGIN)).toEqual({
      action: 'allow-child',
      url: `${ORIGIN}/settings`,
      reason: 'same-origin',
    });
    expect(
      decideWindowOpen('https://accounts.google.com/o/oauth2/v2/auth?client_id=x', ORIGIN),
    ).toEqual({
      action: 'allow-child',
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x',
      reason: 'oauth',
    });
    expect(decideWindowOpen('https://github.com/login/oauth/authorize', ORIGIN).action).toBe(
      'allow-child',
    );
    expect(isOAuthPopupUrl('https://example.com/articles/123')).toBe(false);
    expect(isOAuthPopupUrl('https://login.example.com/')).toBe(true);
  });

  it('opens ordinary http(s) external links in the system browser', () => {
    expect(decideWindowOpen('https://example.com/docs', ORIGIN)).toEqual({
      action: 'open-external',
      url: 'https://example.com/docs',
    });
    expect(decideWindowOpen('http://example.com/', ORIGIN)).toEqual({
      action: 'open-external',
      url: 'http://example.com/',
    });
  });

  it('denies dangerous protocols and malformed URLs', () => {
    for (const bad of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'http://user:pass@example.com/',
      'not a url',
    ]) {
      expect(decideWindowOpen(bad, ORIGIN).action, bad).toBe('deny');
    }
    expect(decideWindowOpen('https://example.com', 'unknown')).toEqual({
      action: 'deny',
      url: 'https://example.com',
      reason: 'invalid-control-origin',
    });
  });

  it('keeps main-window navigation on the control plane and offloads safe links', () => {
    expect(decideNavigation(`${ORIGIN}/draft/1`, ORIGIN)).toEqual({
      action: 'allow',
      url: `${ORIGIN}/draft/1`,
    });
    expect(decideNavigation('https://example.com/help', ORIGIN)).toEqual({
      action: 'open-external',
      url: 'https://example.com/help',
    });
    expect(decideNavigation('file:///tmp/x', ORIGIN).action).toBe('deny');
    expect(decideNavigation('javascript:alert(1)', ORIGIN).action).toBe('deny');
    expect(decideNavigation('data:text/html,hi', ORIGIN).action).toBe('deny');
  });
});
