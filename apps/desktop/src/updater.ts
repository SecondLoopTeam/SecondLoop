import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopPrefs, DesktopUpdateCheckResult } from '@secondloop/core';
import { isPersistedUpdateStatus } from './prefs-store.js';

export const UPDATE_CHECK_UNCONFIGURED_MESSAGE = '当前版本暂未配置更新源';
export const UPDATE_CHECKING_MESSAGE = '正在检查更新…';
export const UPDATE_UP_TO_DATE_MESSAGE = '当前已是最新版本。';
export const UPDATE_CONNECT_ERROR_MESSAGE = '暂时无法连接更新源，请稍后重试。';
export const UPDATE_VERIFY_ERROR_MESSAGE = '更新包校验未通过，已取消本次更新。';
export const UPDATE_INSTALL_UNAVAILABLE_MESSAGE = '暂无已下载完成的更新可安装。';
export const UPDATE_INSTALL_BUSY_MESSAGE = '正在安装更新，请稍候。';
export const UPDATE_INSTALL_FAILED_MESSAGE = '安装更新失败，请稍后重试。';
export const UPDATE_INSTALLING_MESSAGE = '正在安装更新，请稍候…';

const DEFAULT_STARTUP_DELAY_MS = 10_000;
const DEFAULT_PROGRESS_THROTTLE_MS = 200;
const RELEASE_NOTES_MAX_LENGTH = 200;

export interface DesktopUpdaterLogger {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface DesktopUpdaterPrefsSink {
  get(): DesktopPrefs;
  update(patch: Partial<DesktopPrefs>): DesktopPrefs;
}

export interface DesktopUpdaterReleaseNote {
  version?: string;
  note?: string | null;
}

export interface DesktopUpdaterUpdateInfo {
  version?: string;
  releaseNotes?: string | Array<DesktopUpdaterReleaseNote> | null;
}

export interface DesktopUpdaterDownloadedInfo extends DesktopUpdaterUpdateInfo {
  downloadedFile?: string;
}

export interface DesktopUpdaterProgressInfo {
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
}

export interface DesktopUpdaterCheckResultLike {
  isUpdateAvailable?: boolean;
  updateInfo?: DesktopUpdaterUpdateInfo;
}

/** Minimal EventEmitter-compatible surface shared by native and electron-updater instances. */
export interface DesktopUpdaterEventSource {
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
}

/** Minimal EventEmitter-compatible surface of `electron-updater`'s `autoUpdater`. */
export interface DesktopUpdaterAutoUpdater extends DesktopUpdaterEventSource {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  checkForUpdates(): Promise<DesktopUpdaterCheckResultLike | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

/**
 * Live update state pushed to the renderer. `installing` and `revision` are additive fields
 * kept local to the desktop shell (the shared core contract stays untouched); `revision`
 * increases monotonically so a late replay/snapshot can never overwrite a newer event.
 */
export interface DesktopUpdaterStatusSnapshot extends DesktopUpdateCheckResult {
  installing?: boolean;
  revision?: number;
}

export interface DesktopUpdaterDeps {
  autoUpdater: DesktopUpdaterAutoUpdater;
  isPackaged: boolean;
  resourcesPath: string;
  /** Injectable platform for deterministic Windows/macOS handoff tests. */
  platform?: NodeJS.Platform;
  /**
   * Electron's native `autoUpdater` event source. `before-quit-for-update` is emitted on the
   * native instance (BaseUpdater manually emits it; macOS Squirrel emits it via native quit).
   */
  nativeAutoUpdater?: DesktopUpdaterEventSource;
  prefs?: DesktopUpdaterPrefsSink;
  logger?: DesktopUpdaterLogger;
  now?: () => Date;
  startupDelayMs?: number;
  progressThrottleMs?: number;
  /** Deterministic offline smoke-test mode: never schedule the startup check. */
  smokeTest?: boolean;
  onStatusChanged?: (status: DesktopUpdaterStatusSnapshot) => void;
  /** Called immediately before `quitAndInstall`; must not bypass `before-quit` shutdown. */
  beforeInstall?: () => void | Promise<void>;
  /**
   * Windows install handoff: start the full lifecycle shutdown before launching NSIS.
   * Must resolve only after the shell cleanup (or bounded forced cleanup) has completed.
   */
  requestShutdownForInstall?: () => void | Promise<void>;
  /** Clear any shell-side install-quit handoff flag when installation fails. */
  resetInstallQuitFlag?: () => void;
  /** Optional observer invoked when an in-progress installation aborts. */
  onInstallAborted?: () => void;
  /**
   * Called when an install fails after the Windows lifecycle shutdown already completed, so
   * the shell can exit(1) instead of leaving a zombie window without a backend.
   */
  onPostShutdownInstallFailed?: (error: unknown) => void;
}

export interface DesktopUpdater {
  checkForUpdates(): Promise<DesktopUpdaterStatusSnapshot>;
  downloadUpdate(): Promise<DesktopUpdaterStatusSnapshot>;
  installUpdate(): Promise<{ ok: boolean; message?: string }>;
  /** Windows only: called once by the shell's exitApp after lifecycle shutdown completes. */
  commitInstallAfterShutdown(): { ok: boolean; message?: string };
  startStartupCheck(): void;
  dispose(): void;
  getState(): DesktopUpdaterStatusSnapshot;
  isInstalling(): boolean;
  /** True only after the real native `before-quit-for-update` handoff event arrived. */
  isNativeQuitHandoffArmed(): boolean;
  /** Subscribe to the real native before-quit-for-update handoff event. */
  onNativeQuitHandoff(listener: () => void): () => void;
  /** Subscribe to install aborts (error / failure after an install request). */
  onInstallAborted(listener: () => void): () => void;
}

function clampPercent(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** Extract plain text from HTML-ish release notes, strip tags/entities, collapse whitespace. */
export function sanitizeReleaseNotesSummary(
  notes: DesktopUpdaterUpdateInfo['releaseNotes'],
): string | undefined {
  let raw = '';
  if (typeof notes === 'string') {
    raw = notes;
  } else if (Array.isArray(notes)) {
    raw = notes
      .map((entry) => (typeof entry?.note === 'string' ? entry.note : ''))
      .filter((note) => note.trim() !== '')
      .join('\n');
  }
  if (raw.trim() === '') return undefined;
  const plain = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, ' ')
    .replace(/<[^>]*>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, ' ')
    .replace(/&gt;/giu, ' ')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/[\u0000-\u001f]/gu, ' ')
    .replace(/[<>]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (plain === '') return undefined;
  return plain.length > RELEASE_NOTES_MAX_LENGTH
    ? `${plain.slice(0, RELEASE_NOTES_MAX_LENGTH - 1)}…`
    : plain;
}

function isVerificationFailure(error: unknown): boolean {
  const parts: string[] = [];
  if (error instanceof Error) {
    parts.push(error.name, error.message);
  } else {
    parts.push(String(error));
  }
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') parts.push(code);
  }
  return /signature|checksum|sha512|integrity|codesign|code[- ]sign|notariz/iu.test(
    parts.join(' '),
  );
}

function sanitizeLogError(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return raw
    .replace(/https?:\/\/[^\s"'<>]+/giu, '<url>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 240);
}

const PROVIDER_REQUIRED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  generic: ['url'],
  github: ['owner', 'repo'],
  gitlab: ['projectId'],
  bitbucket: ['owner', 'slug'],
  keygen: ['account', 'product'],
  s3: ['bucket'],
  spaces: ['name', 'region'],
};

function isEmptyYamlScalar(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '~') return true;
  return /^null$/iu.test(trimmed);
}

/** Parse the strict top-level key/value subset of YAML used by electron-builder's app-update.yml. */
function parseFlatYaml(content: string): Record<string, string> | undefined {
  const entries: Record<string, string> = {};
  const lines = content.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  for (const line of lines) {
    const trimmedStart = line.trimStart();
    if (trimmedStart === '' || trimmedStart.startsWith('#')) continue;
    // Only column-0 entries are top-level keys; indented child mappings/lists can never
    // satisfy provider/url/owner/repo requirements.
    if (trimmedStart.length !== line.length) continue;
    const trimmed = trimmedStart.trimEnd();
    if (trimmed === '---' || trimmed === '...') continue;
    if (trimmed === '-' || trimmed.startsWith('- ')) return undefined;
    const colonIndex = trimmed.indexOf(':');
    if (colonIndex <= 0) return undefined;
    const key = trimmed.slice(0, colonIndex).trim();
    if (!/^[A-Za-z0-9_.-]+$/u.test(key)) return undefined;
    let value = trimmed.slice(colonIndex + 1).trim();
    let quoted = false;
    if (value.startsWith('"') || value.startsWith("'")) {
      quoted = true;
      const quote = value[0];
      let end = -1;
      for (let index = 1; index < value.length; index += 1) {
        const char = value[index];
        if (char === '\\' && quote === '"') {
          index += 1;
          continue;
        }
        if (quote === "'" && char === "'" && value[index + 1] === "'") {
          index += 1;
          continue;
        }
        if (char === quote) {
          end = index;
          break;
        }
      }
      if (end === -1) return undefined;
      const trailing = value.slice(end + 1).trim();
      if (trailing !== '' && !trailing.startsWith('#')) return undefined;
      const rawValue = value.slice(1, end);
      if (quote === '"') {
        try {
          value = JSON.parse(`"${rawValue}"`) as string;
        } catch {
          return undefined;
        }
      } else {
        value = rawValue.replace(/''/gu, "'");
      }
    } else {
      // Unquoted YAML comments start at any '#', even without preceding whitespace.
      const commentIndex = value.indexOf('#');
      if (commentIndex >= 0) value = value.slice(0, commentIndex);
      value = value.trim();
      // Unquoted collections, aliases/anchors, block scalars, explicit tags and YAML
      // booleans are not valid scalar string values.
      if (/^[\[\{*&|>]/u.test(value)) return undefined;
      if (value.startsWith('!')) return undefined;
      if (/^(?:true|false|yes|no|on|off)$/iu.test(value)) return undefined;
    }
    if (!quoted && isEmptyYamlScalar(value)) value = '';
    entries[key] = value;
  }
  return entries;
}

/** Validate the provider and the provider-specific required fields of app-update.yml. */
function isAppUpdateConfigValid(content: string): boolean {
  const entries = parseFlatYaml(content);
  if (entries === undefined) return false;
  const provider = (entries['provider'] ?? '').trim().toLowerCase();
  const requiredFields = PROVIDER_REQUIRED_FIELDS[provider];
  if (requiredFields === undefined) return false;
  for (const field of requiredFields) {
    if ((entries[field] ?? '').trim() === '') return false;
  }
  if (provider === 'generic') {
    try {
      const parsed = new URL(entries['url']?.trim() ?? '');
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Create the desktop updater state machine around an injectable `autoUpdater`.
 *
 * Configuration is intentionally conservative: manual download, no install-on-quit, no
 * downgrades, no timers beyond the single delayed startup check, and no native dialogs.
 */
export function createDesktopUpdater(deps: DesktopUpdaterDeps): DesktopUpdater {
  const autoUpdater = deps.autoUpdater;
  const platform = deps.platform ?? process.platform;
  const nativeQuitSource = deps.nativeAutoUpdater ?? autoUpdater;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false;

  const now = deps.now ?? (() => new Date());
  const startupDelayMs = deps.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
  const progressThrottleMs = deps.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;

  let state: DesktopUpdateCheckResult = {
    status: 'idle',
    message: '尚未检查更新。',
    checkedAt: now().toISOString(),
  };
  let stateRevision = 0;
  let latestVersion: string | undefined;
  let disposed = false;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let lastProgressEmitMs: number | undefined;
  let lastProgressPercent = -1;
  let installInProgress = false;
  let installPhase: 'idle' | 'awaiting-shutdown' | 'shutdown-committed' | 'direct-committed' =
    'idle';
  let nativeQuitHandoffArmed = false;
  let installAttemptResult: { ok: boolean; message?: string } | undefined;
  const nativeQuitHandoffListeners = new Set<() => void>();
  const installAbortedListeners = new Set<() => void>();
  const listeners: Array<{
    source: DesktopUpdaterEventSource;
    event: string;
    listener: (...args: any[]) => void;
  }> = [];

  const logWarn = (message: string): void => {
    try {
      deps.logger?.warn?.(message);
    } catch {
      // Logging must never break the updater.
    }
  };

  const snapshotOf = (): DesktopUpdaterStatusSnapshot => {
    if (installInProgress) {
      return {
        ...state,
        installing: true,
        message: UPDATE_INSTALLING_MESSAGE,
        revision: stateRevision,
      };
    }
    return { ...state, revision: stateRevision };
  };

  const emit = (result: DesktopUpdaterStatusSnapshot): void => {
    if (disposed) return;
    try {
      deps.onStatusChanged?.(result);
    } catch (error) {
      logWarn(`failed to emit update status: ${sanitizeLogError(error)}`);
    }
  };

  const persist = (result: DesktopUpdateCheckResult): void => {
    if (disposed || deps.prefs === undefined) return;
    if (!isPersistedUpdateStatus(result.status)) return;
    try {
      deps.prefs.update({
        lastUpdateCheckAt: result.checkedAt,
        lastUpdateStatus: result.status,
        lastUpdateMessage: result.message,
      });
    } catch (error) {
      logWarn(`failed to persist update status: ${sanitizeLogError(error)}`);
    }
  };

  const statusNow = (): DesktopUpdateCheckResult['status'] => state.status;

  const applyState = (
    next: DesktopUpdateCheckResult,
    options: { persist?: boolean; emit?: boolean } = {},
  ): DesktopUpdaterStatusSnapshot => {
    state = next;
    stateRevision += 1;
    if (next.status === 'unconfigured' || next.status === 'up-to-date') {
      latestVersion = undefined;
    } else if (next.latestVersion !== undefined) {
      latestVersion = next.latestVersion;
    }
    if (options.persist === true) persist(next);
    const snapshot = snapshotOf();
    if (options.emit !== false) emit(snapshot);
    return snapshot;
  };

  const makeResult = (
    status: DesktopUpdateCheckResult['status'],
    message: string,
    extra: Pick<DesktopUpdateCheckResult, 'latestVersion' | 'downloadProgress' | 'releaseNotesSummary'> = {},
  ): DesktopUpdateCheckResult => ({
    status,
    message,
    checkedAt: now().toISOString(),
    ...extra,
  });

  const isUpdateSourceConfigured = (): boolean => {
    if (!deps.isPackaged) return false;
    const resourcesPath = deps.resourcesPath.trim();
    if (resourcesPath === '') return false;
    const configPath = join(resourcesPath, 'app-update.yml');
    try {
      if (!existsSync(configPath)) return false;
      const content = readFileSync(configPath, 'utf8');
      return typeof content === 'string' && isAppUpdateConfigValid(content);
    } catch {
      return false;
    }
  };

  const finalizeUnconfigured = (): DesktopUpdaterStatusSnapshot => {
    return applyState(makeResult('unconfigured', UPDATE_CHECK_UNCONFIGURED_MESSAGE), {
      persist: true,
    });
  };

  const finalizeUpToDate = (): DesktopUpdaterStatusSnapshot => {
    return applyState(makeResult('up-to-date', UPDATE_UP_TO_DATE_MESSAGE), {
      persist: true,
    });
  };

  const finalizeAvailable = (info: DesktopUpdaterUpdateInfo): DesktopUpdaterStatusSnapshot => {
    const version =
      typeof info.version === 'string' && info.version.trim() !== ''
        ? info.version.trim()
        : latestVersion;
    const summary = sanitizeReleaseNotesSummary(info.releaseNotes);
    const message =
      version === undefined
        ? '发现新版本，可点击下载更新。'
        : `发现新版本 ${version}，可点击下载更新。`;
    return applyState(
      makeResult('available', message, {
        ...(version === undefined ? {} : { latestVersion: version }),
        ...(summary === undefined ? {} : { releaseNotesSummary: summary }),
      }),
      { persist: true },
    );
  };

  const finalizeDownloaded = (version?: string): DesktopUpdaterStatusSnapshot => {
    const resolvedVersion = version ?? state.latestVersion ?? latestVersion;
    const message =
      resolvedVersion === undefined
        ? '新版本已下载完成，重启应用即可安装。'
        : `新版本 ${resolvedVersion} 已下载完成，重启应用即可安装。`;
    return applyState(
      makeResult('downloaded', message, {
        ...(resolvedVersion === undefined ? {} : { latestVersion: resolvedVersion }),
        downloadProgress: 100,
      }),
      { persist: false },
    );
  };

  const finalizeError = (error: unknown): DesktopUpdaterStatusSnapshot => {
    const message = isVerificationFailure(error)
      ? UPDATE_VERIFY_ERROR_MESSAGE
      : UPDATE_CONNECT_ERROR_MESSAGE;
    logWarn(`update failed: ${sanitizeLogError(error)}`);
    return applyState(makeResult('error', message), { persist: true });
  };

  const resetInstallState = (): void => {
    installInProgress = false;
    installPhase = 'idle';
    nativeQuitHandoffArmed = false;
  };

  const failInstall = (error: unknown): { ok: false; message: string } => {
    const failure = { ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE } as const;
    if (!installInProgress) {
      return failure;
    }
    const failedAfterShutdown = installPhase === 'shutdown-committed';
    resetInstallState();
    logWarn(`update install failed: ${sanitizeLogError(error)}`);
    try {
      deps.resetInstallQuitFlag?.();
    } catch (resetError) {
      logWarn(`failed to reset install quit flag: ${sanitizeLogError(resetError)}`);
    }
    try {
      deps.onInstallAborted?.();
    } catch (abortError) {
      logWarn(`failed to notify install abort: ${sanitizeLogError(abortError)}`);
    }
    for (const listener of [...installAbortedListeners]) {
      try {
        listener();
      } catch (listenerError) {
        logWarn(`install abort listener failed: ${sanitizeLogError(listenerError)}`);
      }
    }
    installAttemptResult = failure;
    applyState(makeResult('error', UPDATE_INSTALL_FAILED_MESSAGE), { persist: true });
    if (failedAfterShutdown) {
      try {
        deps.onPostShutdownInstallFailed?.(error);
      } catch (notifyError) {
        logWarn(`failed to notify post-shutdown install failure: ${sanitizeLogError(notifyError)}`);
      }
    }
    return failure;
  };

  const listenOn = (
    source: DesktopUpdaterEventSource,
    event: string,
    listener: (...args: any[]) => void,
  ): void => {
    source.on(event, listener);
    listeners.push({ source, event, listener });
  };
  const listen = (event: string, listener: (...args: any[]) => void): void => {
    listenOn(autoUpdater, event, listener);
  };

  listen('update-not-available', () => {
    if (state.status !== 'checking') return;
    finalizeUpToDate();
  });
  listen('update-available', (...args: unknown[]) => {
    if (state.status !== 'checking') return;
    const info = (args[0] ?? {}) as DesktopUpdaterUpdateInfo;
    finalizeAvailable(info);
  });
  listen('download-progress', (...args: unknown[]) => {
    if (state.status !== 'downloading') return;
    const info = (args[0] ?? {}) as DesktopUpdaterProgressInfo;
    const percent = clampPercent(info.percent);
    const nowMs = now().getTime();
    if (
      lastProgressEmitMs !== undefined &&
      nowMs - lastProgressEmitMs < progressThrottleMs &&
      percent < 100
    ) {
      return;
    }
    if (percent === lastProgressPercent && lastProgressEmitMs !== undefined) return;
    lastProgressEmitMs = nowMs;
    lastProgressPercent = percent;
    const version = state.latestVersion ?? latestVersion;
    const message =
      version === undefined
        ? `正在下载更新（${String(percent)}%）…`
        : `正在下载新版本 ${version}（${String(percent)}%）…`;
    applyState(
      makeResult('downloading', message, {
        ...(version === undefined ? {} : { latestVersion: version }),
        downloadProgress: percent,
      }),
      { persist: false },
    );
  });
  listen('update-downloaded', (...args: unknown[]) => {
    if (state.status !== 'downloading' && state.status !== 'available') return;
    const info = (args[0] ?? {}) as DesktopUpdaterDownloadedInfo;
    finalizeDownloaded(
      typeof info.version === 'string' && info.version.trim() !== '' ? info.version.trim() : undefined,
    );
  });
  listen('error', (error: unknown) => {
    if (installInProgress) {
      failInstall(error);
      return;
    }
    if (state.status === 'checking' || state.status === 'downloading') {
      finalizeError(error);
      return;
    }
    logWarn(`updater emitted error: ${sanitizeLogError(error)}`);
  });
  listenOn(nativeQuitSource, 'before-quit-for-update', () => {
    if (disposed || !installInProgress || nativeQuitHandoffArmed) return;
    nativeQuitHandoffArmed = true;
    for (const listener of [...nativeQuitHandoffListeners]) {
      try {
        listener();
      } catch (listenerError) {
        logWarn(`native handoff listener failed: ${sanitizeLogError(listenerError)}`);
      }
    }
  });

  const checkForUpdates = async (): Promise<DesktopUpdaterStatusSnapshot> => {
    if (disposed) return snapshotOf();
    if (
      state.status === 'checking' ||
      state.status === 'downloading' ||
      state.status === 'downloaded' ||
      installInProgress
    ) {
      return snapshotOf();
    }
    if (!isUpdateSourceConfigured()) return finalizeUnconfigured();

    applyState(makeResult('checking', UPDATE_CHECKING_MESSAGE), { persist: false });
    try {
      const result = await autoUpdater.checkForUpdates();
      if (statusNow() !== 'checking') return snapshotOf();
      if (result === null) return finalizeUpToDate();
      if (result.isUpdateAvailable === true) {
        return finalizeAvailable(result.updateInfo ?? {});
      }
      return finalizeUpToDate();
    } catch (error) {
      if (statusNow() === 'checking') return finalizeError(error);
      return snapshotOf();
    }
  };

  const downloadUpdate = async (): Promise<DesktopUpdaterStatusSnapshot> => {
    if (disposed) return snapshotOf();
    if (
      state.status === 'downloading' ||
      state.status === 'checking' ||
      state.status === 'downloaded' ||
      installInProgress
    ) {
      return snapshotOf();
    }
    if (!isUpdateSourceConfigured()) return finalizeUnconfigured();
    if (state.status !== 'available') return snapshotOf();

    lastProgressEmitMs = undefined;
    lastProgressPercent = -1;
    const version = state.latestVersion ?? latestVersion;
    const message =
      version === undefined ? '正在下载更新…' : `正在下载新版本 ${version}…`;
    applyState(
      makeResult('downloading', message, {
        ...(version === undefined ? {} : { latestVersion: version }),
        downloadProgress: 0,
      }),
      { persist: false },
    );
    try {
      await autoUpdater.downloadUpdate();
      if (statusNow() === 'downloading') return finalizeDownloaded(version);
      return snapshotOf();
    } catch (error) {
      if (statusNow() === 'downloading') return finalizeError(error);
      return snapshotOf();
    }
  };

  const installUpdate = async (): Promise<{ ok: boolean; message?: string }> => {
    if (disposed || state.status !== 'downloaded') {
      return { ok: false, message: UPDATE_INSTALL_UNAVAILABLE_MESSAGE };
    }
    if (installInProgress) {
      return { ok: false, message: UPDATE_INSTALL_BUSY_MESSAGE };
    }
    installInProgress = true;
    installPhase = 'idle';
    nativeQuitHandoffArmed = false;
    installAttemptResult = undefined;
    stateRevision += 1;
    emit(snapshotOf());
    try {
      if (deps.beforeInstall !== undefined) await deps.beforeInstall();
      if (!installInProgress) {
        const failure = installAttemptResult;
        installAttemptResult = undefined;
        return failure ?? { ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE };
      }
      if (platform === 'win32') {
        if (deps.requestShutdownForInstall === undefined) {
          return failInstall(new Error('requestShutdownForInstall is unavailable'));
        }
        installPhase = 'awaiting-shutdown';
        let shutdownRequest: void | Promise<void>;
        try {
          shutdownRequest = deps.requestShutdownForInstall();
        } catch (error) {
          return failInstall(error);
        }
        if (
          shutdownRequest !== undefined &&
          shutdownRequest !== null &&
          typeof (shutdownRequest as PromiseLike<void>).then === 'function'
        ) {
          Promise.resolve(shutdownRequest).catch((error: unknown) => {
            if (installInProgress && installPhase === 'awaiting-shutdown') {
              failInstall(error);
            }
          });
        }
        // NSIS must only start from commitInstallAfterShutdown() after lifecycle shutdown.
        return { ok: true };
      }
      installPhase = 'direct-committed';
      autoUpdater.quitAndInstall(false, true);
      // Give immediate async failures (spawn error / native check error) one tick to surface
      // while keeping the installing flag set on success until the shell quits or errors.
      await new Promise<void>((resolveTick) => setTimeout(resolveTick, 0));
      if (installAttemptResult !== undefined) {
        const failure = installAttemptResult;
        installAttemptResult = undefined;
        return failure;
      }
      if (!installInProgress) {
        return { ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE };
      }
      return { ok: true };
    } catch (error) {
      if (installInProgress) return failInstall(error);
      const failure = installAttemptResult;
      installAttemptResult = undefined;
      return failure ?? { ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE };
    }
  };

  const commitInstallAfterShutdown = (): { ok: boolean; message?: string } => {
    if (disposed) {
      return { ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE };
    }
    if (platform !== 'win32') {
      return { ok: false, message: UPDATE_INSTALL_UNAVAILABLE_MESSAGE };
    }
    if (installPhase === 'shutdown-committed') {
      return { ok: true };
    }
    if (!installInProgress || installPhase !== 'awaiting-shutdown') {
      return {
        ok: false,
        message: installAttemptResult?.message ?? UPDATE_INSTALL_FAILED_MESSAGE,
      };
    }
    installPhase = 'shutdown-committed';
    installAttemptResult = undefined;
    try {
      autoUpdater.quitAndInstall(false, true);
      if (installAttemptResult !== undefined) {
        const failure = installAttemptResult;
        installAttemptResult = undefined;
        return failure;
      }
      if (!installInProgress) {
        return { ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE };
      }
      return { ok: true };
    } catch (error) {
      if (installInProgress) return failInstall(error);
      const failure = installAttemptResult;
      installAttemptResult = undefined;
      return failure ?? { ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE };
    }
  };

  const startStartupCheck = (): void => {
    if (disposed || deps.smokeTest === true) return;
    if (startupTimer !== undefined) return;
    if (deps.prefs === undefined) return;
    try {
      if (deps.prefs.get().autoCheckUpdates !== true) return;
    } catch (error) {
      logWarn(`startup update check skipped: ${sanitizeLogError(error)}`);
      return;
    }
    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      if (disposed) return;
      void checkForUpdates().catch((error: unknown) => {
        logWarn(`startup update check failed: ${sanitizeLogError(error)}`);
      });
    }, startupDelayMs);
  };

  const dispose = (): void => {
    disposed = true;
    nativeQuitHandoffArmed = false;
    nativeQuitHandoffListeners.clear();
    installAbortedListeners.clear();
    installPhase = 'idle';
    installInProgress = false;
    installAttemptResult = undefined;
    if (startupTimer !== undefined) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    for (const entry of listeners.splice(0)) {
      try {
        if (typeof entry.source.removeListener === 'function') {
          entry.source.removeListener(entry.event, entry.listener);
        } else if (typeof entry.source.off === 'function') {
          entry.source.off(entry.event, entry.listener);
        }
      } catch (error) {
        logWarn(`failed to remove updater listener: ${sanitizeLogError(error)}`);
      }
    }
  };

  return {
    checkForUpdates,
    downloadUpdate,
    installUpdate,
    commitInstallAfterShutdown,
    startStartupCheck,
    dispose,
    getState: () => snapshotOf(),
    isInstalling: () => installInProgress,
    isNativeQuitHandoffArmed: () => nativeQuitHandoffArmed,
    onNativeQuitHandoff: (listener) => {
      nativeQuitHandoffListeners.add(listener);
      return () => {
        nativeQuitHandoffListeners.delete(listener);
      };
    },
    onInstallAborted: (listener) => {
      installAbortedListeners.add(listener);
      return () => {
        installAbortedListeners.delete(listener);
      };
    },
  };
}

export interface DesktopQuitHandoffCoordinatorDeps {
  platform?: NodeJS.Platform;
  isNativeQuitHandoffArmed(): boolean;
  isInstalling(): boolean;
  onNativeQuitHandoff(listener: () => void): () => void;
  onInstallAborted(listener: () => void): () => void;
  /** Resume the Electron/Squirrel native quit handoff (set quittingAllowed and app.quit()). */
  resumeNativeQuit(): void;
  /** Exit without native handoff (dispose updater and app.exit(code)). */
  exitWithoutHandoff(exitCode: number): void;
  timeoutMs?: number;
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export interface DesktopQuitHandoffCoordinator {
  handleExit(exitCode: number): 'native-quit' | 'exit' | 'waiting';
  dispose(): void;
}

const DEFAULT_NATIVE_QUIT_WAIT_MS = 15_000;

/**
 * Pure exit-time controller for macOS native update handoff:
 * - live native handoff event -> resume app.quit()
 * - macOS install with native check still in flight -> defer exit, wait for
 *   before-quit-for-update or install abort / 15s safety timeout.
 */
export function createDesktopQuitHandoffCoordinator(
  deps: DesktopQuitHandoffCoordinatorDeps,
): DesktopQuitHandoffCoordinator {
  const platform = deps.platform ?? process.platform;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_NATIVE_QUIT_WAIT_MS;
  const scheduleTimeout =
    deps.setTimeoutFn ??
    ((callback: () => void, ms: number): unknown => setTimeout(callback, ms));
  const cancelTimeout =
    deps.clearTimeoutFn ??
    ((handle: unknown): void => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });

  let finished = false;
  let waiting = false;
  let lastAction: 'native-quit' | 'exit' | 'waiting' = 'exit';
  let timer: unknown;
  let unsubscribeNative: (() => void) | undefined;
  let unsubscribeAbort: (() => void) | undefined;

  const cleanup = (): void => {
    if (timer !== undefined) {
      cancelTimeout(timer);
      timer = undefined;
    }
    if (unsubscribeNative !== undefined) {
      const unsubscribe = unsubscribeNative;
      unsubscribeNative = undefined;
      unsubscribe();
    }
    if (unsubscribeAbort !== undefined) {
      const unsubscribe = unsubscribeAbort;
      unsubscribeAbort = undefined;
      unsubscribe();
    }
  };

  const finish = (action: 'native-quit' | 'exit', exitCode = 0): void => {
    if (finished) return;
    finished = true;
    waiting = false;
    lastAction = action;
    cleanup();
    if (action === 'native-quit') deps.resumeNativeQuit();
    else deps.exitWithoutHandoff(exitCode);
  };

  const handleExit = (exitCode: number): 'native-quit' | 'exit' | 'waiting' => {
    if (finished) return lastAction;
    if (deps.isNativeQuitHandoffArmed()) {
      finish('native-quit');
      return 'native-quit';
    }
    if (platform === 'darwin' && deps.isInstalling()) {
      if (waiting) return 'waiting';
      waiting = true;
      lastAction = 'waiting';
      unsubscribeNative = deps.onNativeQuitHandoff(() => finish('native-quit'));
      unsubscribeAbort = deps.onInstallAborted(() => finish('exit', 0));
      timer = scheduleTimeout(() => finish('exit', 0), timeoutMs);
      // Guard against a handoff that became armed between the check and subscription.
      if (deps.isNativeQuitHandoffArmed()) {
        finish('native-quit');
        return 'native-quit';
      }
      return finished ? lastAction : 'waiting';
    }
    finish('exit', exitCode);
    return 'exit';
  };

  const dispose = (): void => {
    finished = true;
    waiting = false;
    cleanup();
  };

  return { handleExit, dispose };
}

/**
 * Dynamically load `electron-updater` and return its `autoUpdater` singleton.
 *
 * `electron-updater@6.8.11` is CommonJS with a lazy `autoUpdater` getter on `module.exports`;
 * under ESM the getter is only exposed on the default export (not as a named export), so we
 * read it from `default` first and fall back to the namespace.
 */
export async function createRealAutoUpdaterAdapter(): Promise<DesktopUpdaterAutoUpdater> {
  const imported = await import('electron-updater');
  const namespace = imported as unknown as {
    autoUpdater?: unknown;
    default?: { autoUpdater?: unknown };
  };
  const autoUpdater = namespace.default?.autoUpdater ?? namespace.autoUpdater;
  if (autoUpdater === undefined || autoUpdater === null || typeof autoUpdater !== 'object') {
    throw new Error('electron-updater autoUpdater export is unavailable');
  }
  return autoUpdater as DesktopUpdaterAutoUpdater;
}
