/**
 * Desktop browser window contract (Wave 1 seam for the Electron shell).
 *
 * The self-hosted browser provider runs Chromium in a container; the desktop shell owns a
 * native/embedded window instead. Callers only need to know whether the window is available,
 * visible, and its lifecycle state — never Electron APIs.
 *
 * Pure TypeScript only.
 */

export type BrowserWindowLifecycleState =
  | 'normal'
  | 'minimized'
  | 'hidden'
  | 'closed'
  | 'unavailable';

/**
 * Snapshot of the desktop browser window.
 *
 * `available` is false when the desktop shell/browser window feature is absent (Docker mode,
 * headless mode, or a platform without a window); `state` is then `'unavailable'` and
 * `reason` explains why. `visible` is true only when a normal/minimized window is on screen.
 */
export interface BrowserWindowState {
  available: boolean;
  visible: boolean;
  state: BrowserWindowLifecycleState;
  /** Platform identifier when the window exists (`darwin`, `win32`, `linux`, …). */
  platform?: string;
  /** Machine/human-readable reason when unavailable/hidden/closed. */
  reason?: string;
}

export interface ShowBrowserWindowOptions {
  /** Bring the window to front/steal focus; defaults to true. */
  focus?: boolean;
}

/**
 * Window control contract exposed by the desktop bridge/provider.
 *
 * `show` / `hide` return the resulting state so callers do not need a second round-trip, and
 * `getWindowState` is a read-only snapshot query.
 */
export interface DesktopBrowserWindowPort {
  getWindowState(): Promise<BrowserWindowState>;
  show(options?: ShowBrowserWindowOptions): Promise<BrowserWindowState>;
  hide(): Promise<BrowserWindowState>;
}

export type BrowserWindowPort = DesktopBrowserWindowPort;
export type IBrowserWindowPort = DesktopBrowserWindowPort;
