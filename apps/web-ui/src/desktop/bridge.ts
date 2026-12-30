import type { DesktopBridgeApi } from '@secondloop/core';

declare global {
  interface Window {
    /** Electron preload bridge, present only inside the packaged desktop shell. */
    secondloopDesktop?: DesktopBridgeApi;
  }
}

/**
 * The desktop shell's preload bridge, or `null` in a normal browser / test runtime.
 *
 * Read dynamically on every call rather than captured at module load: the desktop shell
 * attaches it before the renderer boots, while tests install a stub on `window` per case.
 */
export function getDesktopBridge(): DesktopBridgeApi | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.secondloopDesktop;
  return bridge === undefined || bridge === null ? null : bridge;
}

/** True only when the preload bridge is present (desktop shell, not plain browser dev). */
export function isDesktopRuntime(): boolean {
  return getDesktopBridge() !== null;
}

export type { DesktopBridgeApi };
