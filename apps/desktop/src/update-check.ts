import type { DesktopPrefs, DesktopUpdateCheckResult } from '@secondloop/core';
import { UPDATE_CHECK_UNCONFIGURED_MESSAGE } from './updater.js';

export { UPDATE_CHECK_UNCONFIGURED_MESSAGE };

// Legacy placeholder helpers kept for compatibility; the desktop shell now drives the real
// update state machine in updater.ts (`createDesktopUpdater`).

export interface UpdatePrefsSink {
  get(): DesktopPrefs;
  update(patch: Partial<DesktopPrefs>): DesktopPrefs;
}

export interface UpdateCheckLogger {
  info?(message: string): void;
  warn?(message: string): void;
}

/**
 * Gentle placeholder update check: never touches the network and only records the current
 * unconfigured status in desktop preferences.
 */
export function runPlaceholderUpdateCheck(
  prefs: Pick<UpdatePrefsSink, 'update'> | undefined,
  now: () => Date = () => new Date(),
): DesktopUpdateCheckResult {
  const checkedAt = now().toISOString();
  const status = 'unconfigured' as const;
  const message = UPDATE_CHECK_UNCONFIGURED_MESSAGE;
  prefs?.update({
    lastUpdateCheckAt: checkedAt,
    lastUpdateStatus: status,
    lastUpdateMessage: message,
  });
  return { status, message, checkedAt };
}

/**
 * Startup hook for the `autoCheckUpdates` preference: silently runs the placeholder check
 * only when enabled, and never surfaces errors to the user.
 */
export function maybeRunStartupUpdateCheck(options: {
  prefs: Pick<UpdatePrefsSink, 'get' | 'update'> | undefined;
  now?: () => Date;
  logger?: UpdateCheckLogger;
}): DesktopUpdateCheckResult | null {
  const prefs = options.prefs;
  if (prefs === undefined) return null;
  try {
    const current = prefs.get();
    if (!current.autoCheckUpdates) return null;
    const result = runPlaceholderUpdateCheck(prefs, options.now);
    options.logger?.info?.(`startup update check: ${result.status}`);
    return result;
  } catch (error: unknown) {
    options.logger?.warn?.(
      `startup update check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}
