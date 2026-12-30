/** Pure origin / navigation / window-open security decisions for the desktop shell. */

export interface IpcSenderIdentity {
  /** `event.sender === mainWindow.webContents` (checked in main). */
  isMainWebContents: boolean;
  /** `event.senderFrame != null && event.senderFrame === event.sender.mainFrame`. */
  isMainFrame: boolean;
  frameUrl?: string;
  senderUrl?: string;
}

export type WindowOpenDecision =
  | { action: 'allow-child'; url: string; reason: 'same-origin' | 'oauth' }
  | { action: 'open-external'; url: string }
  | { action: 'deny'; url: string; reason: string };

export type NavigationDecision =
  | { action: 'allow'; url: string }
  | { action: 'open-external'; url: string }
  | { action: 'deny'; url: string; reason: string };

/** Build the exact loopback origin for an actual bound port. */
export function controlPlaneOriginForPort(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid control plane port: ${String(port)}`);
  }
  return `http://127.0.0.1:${String(port)}`;
}

/** True only for `http://127.0.0.1:<valid-port>` (no path, no credentials). */
export function isLoopbackControlPlaneOrigin(origin: string): boolean {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/u.exec(origin);
  if (match === null) return false;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return controlPlaneOriginForPort(port) === origin;
}

function canonicalControlOrigin(expectedOrigin: string): string | undefined {
  if (typeof expectedOrigin !== 'string' || expectedOrigin.trim() === '') return undefined;
  try {
    const parsed = new URL(expectedOrigin);
    if (parsed.username !== '' || parsed.password !== '') return undefined;
    if (!isLoopbackControlPlaneOrigin(parsed.origin)) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/** Exact-origin check: the URL must be HTTP on the exact loopback control-plane origin. */
export function isTrustedControlPlaneUrl(url: string, expectedOrigin: string): boolean {
  const expected = canonicalControlOrigin(expectedOrigin);
  if (expected === undefined) return false;
  if (typeof url !== 'string' || url.trim() === '') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return parsed.origin === expected;
  } catch {
    return false;
  }
}

/** Alias kept for readability at IPC call sites. */
export const isTrustedControlPlaneOriginUrl = isTrustedControlPlaneUrl;

/**
 * Strict IPC sender validation: the event must originate from the main window's main frame,
 * with both the frame URL and sender URL present and exactly matching the loopback control
 * plane origin. Any missing identity or URL is rejected.
 */
export function isTrustedIpcSender(
  identity: IpcSenderIdentity,
  expectedOrigin: string,
): boolean {
  if (canonicalControlOrigin(expectedOrigin) === undefined) return false;
  if (identity.isMainWebContents !== true || identity.isMainFrame !== true) return false;
  if (typeof identity.frameUrl !== 'string' || identity.frameUrl.trim() === '') return false;
  if (typeof identity.senderUrl !== 'string' || identity.senderUrl.trim() === '') return false;
  return (
    isTrustedControlPlaneUrl(identity.frameUrl, expectedOrigin) &&
    isTrustedControlPlaneUrl(identity.senderUrl, expectedOrigin)
  );
}

/** True only for safe external browser links (`http:` / `https:` with a host). */
export function isSafeExternalUrl(url: string): boolean {
  if (typeof url !== 'string' || url.trim() === '') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.hostname === '') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return true;
  } catch {
    return false;
  }
}

/** Heuristic used only for `window.open` popups: is this an OAuth / SSO authorization URL? */
export function isOAuthPopupUrl(url: string): boolean {
  if (!isSafeExternalUrl(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  if (
    /^\/(?:[^/]+\/)*(?:oauth2?|authorize|authorise|login|signin|sign-in|sso|saml|auth(?:\/|$)|connect\/authorize)(?:\/|$)/u.test(
      pathname,
    ) ||
    /(?:^|\/)(?:oauth2?|authorize|login|signin|sign-in)(?:\/|$)/u.test(pathname)
  ) {
    return true;
  }
  if (
    /^(?:accounts|login|auth|sso|id)\./u.test(host) ||
    /(?:^|\.)(?:auth0\.com|okta\.com|onelogin\.com|microsoftonline\.com|duosecurity\.com)$/u.test(
      host,
    )
  ) {
    return true;
  }
  const params = parsed.searchParams;
  if (params.has('response_type') || (params.has('client_id') && params.has('redirect_uri'))) {
    return true;
  }
  return false;
}

/**
 * `setWindowOpenHandler` decision:
 * - exact same-origin popups and OAuth/SSO popups open as isolated child windows;
 * - other `http:`/`https:` links open in the user's default browser;
 * - every other protocol (`file:`, `javascript:`, `data:`, …) is denied.
 */
export function decideWindowOpen(url: string, expectedOrigin: string): WindowOpenDecision {
  const expected = canonicalControlOrigin(expectedOrigin);
  if (expected === undefined) {
    return { action: 'deny', url, reason: 'invalid-control-origin' };
  }
  if (isTrustedControlPlaneUrl(url, expected)) {
    return { action: 'allow-child', url, reason: 'same-origin' };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { action: 'deny', url, reason: 'invalid-url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { action: 'deny', url, reason: 'dangerous-protocol' };
  }
  if (!isSafeExternalUrl(url)) {
    return { action: 'deny', url, reason: 'unsafe-external-url' };
  }
  if (isOAuthPopupUrl(url)) {
    return { action: 'allow-child', url, reason: 'oauth' };
  }
  return { action: 'open-external', url };
}

/** Main-window navigation policy: stay same-origin, offload safe http(s) externally, deny rest. */
export function decideNavigation(targetUrl: string, expectedOrigin: string): NavigationDecision {
  const expected = canonicalControlOrigin(expectedOrigin);
  if (expected === undefined) {
    return { action: 'deny', url: targetUrl, reason: 'invalid-control-origin' };
  }
  if (isTrustedControlPlaneUrl(targetUrl, expected)) {
    return { action: 'allow', url: targetUrl };
  }
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { action: 'deny', url: targetUrl, reason: 'invalid-url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { action: 'deny', url: targetUrl, reason: 'dangerous-protocol' };
  }
  if (!isSafeExternalUrl(targetUrl)) {
    return { action: 'deny', url: targetUrl, reason: 'unsafe-external-url' };
  }
  return { action: 'open-external', url: targetUrl };
}
