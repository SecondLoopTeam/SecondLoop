import type { ProjectedBrowserWindowState } from '@secondloop/ui-canvas';
import type { BrowserSessionWindowState } from '../api.js';

/** Project a `GET /api/browser/sessions/:id/window` payload into the canvas stream shape. */
export function projectBrowserWindowState(
  sessionId: string,
  window: BrowserSessionWindowState | null | undefined,
): ProjectedBrowserWindowState | null {
  if (window === null || window === undefined) return null;
  const projected: ProjectedBrowserWindowState = {
    sessionId,
    state: window.state,
    available: window.available === true,
    visible: window.visible === true,
  };
  if (window.platform !== undefined) projected.platform = window.platform;
  if (window.reason !== undefined) projected.reason = window.reason;
  if (typeof window.frameStalled === 'boolean') projected.frameStalled = window.frameStalled;
  if (typeof window.stalledSinceMs === 'number' && Number.isFinite(window.stalledSinceMs)) {
    projected.stalledSinceMs = window.stalledSinceMs;
  }
  return projected;
}

/** True only for the recoverable OS-close state, distinct from a terminal step `ended`. */
export function isRecoverableUserClosedWindow(
  window: { state?: string; reason?: string } | null | undefined,
): boolean {
  return window?.state === 'closed' && window?.reason === 'user_closed';
}
