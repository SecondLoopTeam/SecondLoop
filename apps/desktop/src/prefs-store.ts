import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DesktopPrefs, DesktopUpdateCheckStatus } from '@secondloop/core';

export const DESKTOP_PREFS_FILE_NAME = 'desktop-prefs.json';

/**
 * Only stable terminal update statuses are persisted to desktop-prefs.json.
 * Transient states (`checking`, `downloading`, `downloaded`) are deliberately excluded so a
 * restart never resurrects an in-flight state from disk.
 */
export const PERSISTED_UPDATE_STATUSES: readonly DesktopUpdateCheckStatus[] = [
  'idle',
  'unconfigured',
  'up-to-date',
  'available',
  'error',
];

const ALLOWED_UPDATE_STATUSES: ReadonlySet<DesktopUpdateCheckStatus> = new Set(
  PERSISTED_UPDATE_STATUSES,
);

export function isPersistedUpdateStatus(status: DesktopUpdateCheckStatus): boolean {
  return ALLOWED_UPDATE_STATUSES.has(status);
}

/** The complete, strict field whitelist persisted to disk. */
export const DESKTOP_PREFS_FIELDS = [
  'trustedLocalScriptsAccepted',
  'trustedAcceptedAt',
  'autoCheckUpdates',
  'lastUpdateCheckAt',
  'lastUpdateStatus',
  'lastUpdateMessage',
] as const;

export const DEFAULT_DESKTOP_PREFS: Readonly<DesktopPrefs> = Object.freeze({
  trustedLocalScriptsAccepted: false,
  trustedAcceptedAt: null,
  autoCheckUpdates: true,
  lastUpdateCheckAt: null,
  lastUpdateStatus: null,
  lastUpdateMessage: null,
});

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function updateStatusOrNull(value: unknown): DesktopUpdateCheckStatus | null {
  return typeof value === 'string' && ALLOWED_UPDATE_STATUSES.has(value as DesktopUpdateCheckStatus)
    ? (value as DesktopUpdateCheckStatus)
    : null;
}

/** Normalise arbitrary JSON into a strict `DesktopPrefs` document (unknown fields dropped). */
export function normalizeDesktopPrefs(raw: unknown): DesktopPrefs {
  const record = asRecord(raw);
  if (record === undefined) return { ...DEFAULT_DESKTOP_PREFS };
  const trustedLocalScriptsAccepted =
    typeof record['trustedLocalScriptsAccepted'] === 'boolean'
      ? record['trustedLocalScriptsAccepted']
      : DEFAULT_DESKTOP_PREFS.trustedLocalScriptsAccepted;
  return {
    trustedLocalScriptsAccepted,
    trustedAcceptedAt: stringOrNull(record['trustedAcceptedAt']),
    autoCheckUpdates:
      typeof record['autoCheckUpdates'] === 'boolean'
        ? record['autoCheckUpdates']
        : DEFAULT_DESKTOP_PREFS.autoCheckUpdates,
    lastUpdateCheckAt: stringOrNull(record['lastUpdateCheckAt']),
    lastUpdateStatus: updateStatusOrNull(record['lastUpdateStatus']),
    lastUpdateMessage: stringOrNull(record['lastUpdateMessage']),
  };
}

/** Read prefs from disk, falling back to defaults on missing or corrupt JSON. */
export function readDesktopPrefs(filePath: string): DesktopPrefs {
  try {
    if (!existsSync(filePath)) return { ...DEFAULT_DESKTOP_PREFS };
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return normalizeDesktopPrefs(parsed);
  } catch {
    return { ...DEFAULT_DESKTOP_PREFS };
  }
}

/** Atomically write prefs via a same-directory temp file + rename. */
export function writeDesktopPrefs(filePath: string, prefs: DesktopPrefs): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const normalized = normalizeDesktopPrefs(prefs);
  const tmpPath = join(
    dir,
    `.${DESKTOP_PREFS_FILE_NAME}.${String(process.pid)}.${Date.now().toString(36)}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`,
  );
  try {
    // Keep only the whitelisted fields, in a stable order.
    const ordered: Record<string, unknown> = {};
    for (const field of DESKTOP_PREFS_FIELDS) ordered[field] = normalized[field];
    writeFileSync(tmpPath, `${JSON.stringify(ordered, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export interface PrefsStoreOptions {
  now?: () => Date;
}

/**
 * Stateful wrapper around `desktop-prefs.json`.
 *
 * Updates are synchronous in-process merges (Electron main is single-threaded) followed by an
 * atomic write, so a crash mid-write never leaves a truncated prefs file behind.
 */
export class PrefsStore {
  private readonly filePath: string;
  private readonly now: () => Date;

  constructor(filePath: string, options: PrefsStoreOptions = {}) {
    this.filePath = filePath;
    this.now = options.now ?? (() => new Date());
  }

  getFilePath(): string {
    return this.filePath;
  }

  /** Ensure a valid prefs file exists on first launch (missing file only). */
  ensure(): DesktopPrefs {
    if (!existsSync(this.filePath)) {
      const defaults = { ...DEFAULT_DESKTOP_PREFS };
      writeDesktopPrefs(this.filePath, defaults);
      return defaults;
    }
    return readDesktopPrefs(this.filePath);
  }

  get(): DesktopPrefs {
    return readDesktopPrefs(this.filePath);
  }

  /**
   * Merge a partial update. Only whitelisted fields with valid types are applied.
   * Transitioning `trustedLocalScriptsAccepted` from false to true stamps `trustedAcceptedAt`.
   */
  update(patch: Partial<DesktopPrefs>): DesktopPrefs {
    const current = readDesktopPrefs(this.filePath);
    const record = asRecord(patch);
    if (record === undefined) return current;
    const next: DesktopPrefs = { ...current };

    if (typeof record['trustedLocalScriptsAccepted'] === 'boolean') {
      const wasAccepted = current.trustedLocalScriptsAccepted;
      next.trustedLocalScriptsAccepted = record['trustedLocalScriptsAccepted'];
      if (!wasAccepted && next.trustedLocalScriptsAccepted) {
        next.trustedAcceptedAt = this.now().toISOString();
      }
    }
    if (typeof record['autoCheckUpdates'] === 'boolean') {
      next.autoCheckUpdates = record['autoCheckUpdates'];
    }
    if ('trustedAcceptedAt' in record) {
      next.trustedAcceptedAt = stringOrNull(record['trustedAcceptedAt']);
    }
    if ('lastUpdateCheckAt' in record) {
      next.lastUpdateCheckAt = stringOrNull(record['lastUpdateCheckAt']);
    }
    if ('lastUpdateStatus' in record) {
      next.lastUpdateStatus = updateStatusOrNull(record['lastUpdateStatus']);
    }
    if ('lastUpdateMessage' in record) {
      next.lastUpdateMessage = stringOrNull(record['lastUpdateMessage']);
    }

    writeDesktopPrefs(this.filePath, next);
    return next;
  }
}
