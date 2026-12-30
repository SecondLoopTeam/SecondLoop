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

/**
 * Marks the document root before first paint so macOS-only title-bar spacing, drag regions and
 * fullscreen compaction apply without a layout flash. No-op in ordinary web and Windows.
 */
export function syncDesktopPlatformRootAttributes(
  root: HTMLElement,
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): void {
  if (bridge?.platform === 'darwin') {
    root.dataset.desktopPlatform = 'darwin';
  } else {
    delete root.dataset.desktopPlatform;
  }
}

/**
 * Mirrors the macOS main window's fullscreen state onto the root element so the title-bar left
 * inset can be reclaimed in fullscreen and restored on exit.
 */
export function subscribeDesktopFullscreenState(
  root: HTMLElement,
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): () => void {
  if (bridge?.platform !== 'darwin' || typeof bridge.onFullscreenChange !== 'function') {
    return () => undefined;
  }
  return bridge.onFullscreenChange((fullscreen) => {
    if (fullscreen) root.dataset.desktopFullscreen = 'true';
    else delete root.dataset.desktopFullscreen;
  });
}

export type { DesktopBridgeApi };
