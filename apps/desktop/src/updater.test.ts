import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DesktopUpdateCheckResult } from '@secondloop/core';
import { PrefsStore } from './prefs-store.js';
import {
  UPDATE_CHECK_UNCONFIGURED_MESSAGE,
  UPDATE_CONNECT_ERROR_MESSAGE,
  UPDATE_INSTALL_BUSY_MESSAGE,
  UPDATE_INSTALL_FAILED_MESSAGE,
  UPDATE_UP_TO_DATE_MESSAGE,
  UPDATE_VERIFY_ERROR_MESSAGE,
  createDesktopQuitHandoffCoordinator,
  createDesktopUpdater,
  createRealAutoUpdaterAdapter,
  sanitizeReleaseNotesSummary,
  type DesktopUpdaterAutoUpdater,
  type DesktopUpdaterCheckResultLike,
  type DesktopUpdaterDeps,
  type DesktopUpdaterEventSource,
  type DesktopUpdaterStatusSnapshot,
} from './updater.js';

const dirs: string[] = [];

function tempDir(prefix = 'sl-updater-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

function configuredResources(content = 'provider: generic\nurl: https://updates.example.invalid\n'): string {
  const dir = tempDir('sl-updater-res-');
  writeFileSync(join(dir, 'app-update.yml'), content, 'utf8');
  return dir;
}

class FakeAutoUpdater implements DesktopUpdaterAutoUpdater {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowDowngrade = true;
  checkForUpdates = vi.fn(async (): Promise<DesktopUpdaterCheckResultLike | null> => ({
    isUpdateAvailable: false,
    updateInfo: { version: '0.1.0' },
  }));
  downloadUpdate = vi.fn(async (): Promise<unknown> => []);
  quitAndInstall = vi.fn<(isSilent?: boolean, isForceRunAfter?: boolean) => void>();
  private readonly listeners = new Map<string, Array<(...args: any[]) => void>>();

  on(event: string, listener: (...args: any[]) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  removeListener = vi.fn((event: string, listener: (...args: any[]) => void): this => {
    const list = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      list.filter((entry) => entry !== listener),
    );
    return this;
  });

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args);
    }
  }

  listenerCount(event?: string): number {
    if (event !== undefined) return (this.listeners.get(event) ?? []).length;
    let total = 0;
    for (const list of this.listeners.values()) total += list.length;
    return total;
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HarnessOptions {
  isPackaged?: boolean;
  resourcesPath?: string;
  autoCheckUpdates?: boolean;
  smokeTest?: boolean;
  now?: () => Date;
  platform?: NodeJS.Platform;
  nativeAutoUpdater?: DesktopUpdaterEventSource;
  beforeInstall?: () => void | Promise<void>;
  requestShutdownForInstall?: () => void | Promise<void>;
  resetInstallQuitFlag?: () => void;
  onInstallAborted?: () => void;
  onPostShutdownInstallFailed?: (error: unknown) => void;
}

function createHarness(options: HarnessOptions = {}) {
  const root = tempDir();
  const store = new PrefsStore(join(root, 'desktop-prefs.json'));
  store.ensure();
  if (options.autoCheckUpdates === false) store.update({ autoCheckUpdates: false });
  const autoUpdater = new FakeAutoUpdater();
  const statuses: DesktopUpdaterStatusSnapshot[] = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const now = options.now ?? (() => new Date('2026-03-01T00:00:00.000Z'));
  const deps: DesktopUpdaterDeps = {
    autoUpdater,
    platform: options.platform ?? 'darwin',
    isPackaged: options.isPackaged ?? true,
    resourcesPath: options.resourcesPath ?? configuredResources(),
    prefs: store,
    logger,
    now,
    onStatusChanged: (status) => statuses.push(status),
    ...(options.smokeTest === undefined ? {} : { smokeTest: options.smokeTest }),
    ...(options.nativeAutoUpdater === undefined
      ? {}
      : { nativeAutoUpdater: options.nativeAutoUpdater }),
    ...(options.beforeInstall === undefined ? {} : { beforeInstall: options.beforeInstall }),
    ...(options.requestShutdownForInstall === undefined
      ? {}
      : { requestShutdownForInstall: options.requestShutdownForInstall }),
    ...(options.resetInstallQuitFlag === undefined
      ? {}
      : { resetInstallQuitFlag: options.resetInstallQuitFlag }),
    ...(options.onInstallAborted === undefined
      ? {}
      : { onInstallAborted: options.onInstallAborted }),
    ...(options.onPostShutdownInstallFailed === undefined
      ? {}
      : { onPostShutdownInstallFailed: options.onPostShutdownInstallFailed }),
  };
  const updater = createDesktopUpdater(deps);
  return { updater, autoUpdater, store, statuses, logger, root };
}

describe('createDesktopUpdater configuration and update source readiness', () => {
  it('forces safe autoUpdater defaults and exposes the real adapter loader', () => {
    const { autoUpdater } = createHarness();
    expect(autoUpdater.autoDownload).toBe(false);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(autoUpdater.allowDowngrade).toBe(false);
    expect(typeof createRealAutoUpdaterAdapter).toBe('function');
  });

  it('returns unconfigured without touching the network when not packaged', async () => {
    const resourcesPath = configuredResources();
    const { updater, autoUpdater, store, statuses } = createHarness({
      isPackaged: false,
      resourcesPath,
    });
    const result = await updater.checkForUpdates();
    expect(result.status).toBe('unconfigured');
    expect(result.message).toBe(UPDATE_CHECK_UNCONFIGURED_MESSAGE);
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(statuses.map((entry) => entry.status)).toEqual(['unconfigured']);
    expect(store.get().lastUpdateStatus).toBe('unconfigured');
    expect(store.get().lastUpdateMessage).toBe(UPDATE_CHECK_UNCONFIGURED_MESSAGE);
  });

  it('returns unconfigured for missing, empty, and unreadable app-update.yml', async () => {
    for (const setup of ['missing', 'empty', 'unreadable'] as const) {
      const resourcesPath = tempDir('sl-updater-bad-');
      if (setup === 'empty') writeFileSync(join(resourcesPath, 'app-update.yml'), '   \n', 'utf8');
      if (setup === 'unreadable') mkdirSync(join(resourcesPath, 'app-update.yml'));
      const { updater, autoUpdater } = createHarness({ resourcesPath });
      const result = await updater.checkForUpdates();
      expect(result.status).toBe('unconfigured');
      expect(result.message).toBe(UPDATE_CHECK_UNCONFIGURED_MESSAGE);
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    }
  });

  it('rejects comment-only, malformed, unknown-provider and incomplete app-update.yml files', async () => {
    const invalidConfigs = [
      '# provider: generic\n# url: https://updates.example.invalid\n',
      'provider: generic\n',
      'provider: generic\nurl: not-a-url\n',
      'provider: generic\nurl: \n',
      'provider: github\nowner: acme\n',
      'provider: s3\n',
      'provider: spaces\nname: secondloop\n',
      'provider: unknown\nurl: https://updates.example.invalid\n',
      'provider generic\nurl: https://updates.example.invalid\n',
      'provider: "generic\nurl: https://updates.example.invalid\n',
      'provider: github\nowner: # pending\nrepo: secondloop\n',
      'provider: github\nowner: acme\nrepo: #pending\n',
      'provider: generic\nurl: null\n',
      'provider: generic\nurl: Null\n',
      'provider: generic\nurl: NULL\n',
      'provider: generic\nurl: ~\n',
      'provider: generic\nurl: ""\n',
      "provider: generic\nurl: ''\n",
      'provider: github\nowner: acme\nrepo: ~\n',
      'provider: github\nowner: []\nrepo: secondloop\n',
      'provider: github\nowner: {}\nrepo: secondloop\n',
      'provider: generic\nurl: \'null\'\n',
      'provider: github\nowner: [acme]\nrepo: secondloop\n',
      'provider: github\nowner: *alias\nrepo: secondloop\n',
      'provider: github\nowner: false\nrepo: secondloop\n',
      'provider: github\nowner: !!null null\nrepo: secondloop\n',
      'provider: github\nowner: !!bool true\nrepo: secondloop\n',
      'provider: generic\nurl: |\n',
      'nested:\n  provider: generic\n  url: https://updates.example.invalid\n',
      '  provider: generic\n  url: https://updates.example.invalid\n',
      'provider: github\n  owner: acme\n  repo: secondloop\n',
    ];
    for (const content of invalidConfigs) {
      const { updater, autoUpdater } = createHarness({ resourcesPath: configuredResources(content) });
      const result = await updater.checkForUpdates();
      expect(result.status).toBe('unconfigured');
      expect(result.message).toBe(UPDATE_CHECK_UNCONFIGURED_MESSAGE);
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    }
  });

  it('accepts complete provider configurations with required fields', async () => {
    const validConfigs = [
      'provider: generic\nurl: "https://updates.example.invalid/feed" # inline comment\npublisherName:\n  - Acme Corp\n',
      'provider: github\nowner: acme\nrepo: secondloop\n',
      'provider: github\nowner: "acme#team" # inline comment\nrepo: secondloop\n',
      'provider: github\nowner: \'null\'\nrepo: secondloop\n',
      'provider: github\nowner: "~"\nrepo: secondloop\n',
      'provider: github\nowner: \'false\'\nrepo: secondloop\n',
      'provider: github\nowner: "false"\nrepo: secondloop\n',
      'provider: gitlab\nprojectId: acme/secondloop\n',
      'provider: bitbucket\nowner: acme\nslug: secondloop\n',
      'provider: keygen\naccount: acct\nproduct: prod\n',
      'provider: s3\nbucket: secondloop-updates\n',
      'provider: spaces\nname: secondloop\nregion: nyc3\n',
    ];
    for (const content of validConfigs) {
      const { updater, autoUpdater } = createHarness({ resourcesPath: configuredResources(content) });
      const result = await updater.checkForUpdates();
      expect(result.status).toBe('up-to-date');
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    }
  });

  it('unbinds every autoUpdater listener on dispose', () => {
    const { updater, autoUpdater } = createHarness();
    expect(autoUpdater.listenerCount()).toBe(6);
    updater.dispose();
    expect(autoUpdater.listenerCount()).toBe(0);
    expect(autoUpdater.removeListener).toHaveBeenCalledTimes(6);
    autoUpdater.emit('error', new Error('after dispose'));
    expect(updater.getState().status).toBe('idle');
  });
});

describe('createDesktopUpdater check state machine', () => {
  it('transitions checking -> up-to-date and persists only stable statuses', async () => {
    const pending = deferred<DesktopUpdaterCheckResultLike | null>();
    const { updater, autoUpdater, store, statuses } = createHarness();
    autoUpdater.checkForUpdates.mockReturnValueOnce(pending.promise);

    const first = updater.checkForUpdates();
    expect(updater.getState().status).toBe('checking');
    expect(store.get().lastUpdateStatus).toBeNull();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    const second = await updater.checkForUpdates();
    expect(second.status).toBe('checking');
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    pending.resolve({ isUpdateAvailable: false, updateInfo: { version: '0.1.0' } });
    const result = await first;
    expect(result.status).toBe('up-to-date');
    expect(result.message).toBe(UPDATE_UP_TO_DATE_MESSAGE);
    expect(statuses.map((entry) => entry.status)).toEqual(['checking', 'up-to-date']);
    expect(store.get().lastUpdateStatus).toBe('up-to-date');
    expect(store.get().lastUpdateMessage).toBe(UPDATE_UP_TO_DATE_MESSAGE);
    expect(store.get().lastUpdateCheckAt).toBe('2026-03-01T00:00:00.000Z');
  });

  it('reports available with plain-text truncated release notes and persists available', async () => {
    const longNote = `<script>alert(1)</script><p>Fix <b>bug</b> &amp; improve</p>${'x'.repeat(300)}`;
    const { updater, autoUpdater, store } = createHarness();
    autoUpdater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: true,
      updateInfo: { version: '1.2.3', releaseNotes: longNote },
    });

    const result = await updater.checkForUpdates();
    expect(result.status).toBe('available');
    expect(result.latestVersion).toBe('1.2.3');
    expect(result.message).toBe('发现新版本 1.2.3，可点击下载更新。');
    expect(result.releaseNotesSummary).toBeDefined();
    expect(result.releaseNotesSummary).toContain('Fix bug & improve');
    expect(result.releaseNotesSummary).not.toContain('<');
    expect(result.releaseNotesSummary).not.toContain('script');
    expect(result.releaseNotesSummary?.length).toBeLessThanOrEqual(200);
    expect(result.releaseNotesSummary?.endsWith('…')).toBe(true);
    expect(store.get().lastUpdateStatus).toBe('available');
  });

  it('extracts release notes from arrays and strips HTML without angle brackets', () => {
    expect(
      sanitizeReleaseNotesSummary([
        { version: '1.0.0', note: '<style>x{}</style><p>Hello&nbsp;world</p>' },
        { version: '1.1.0', note: 'Second &lt;line&gt;' },
      ]),
    ).toBe('Hello world Second line');
    expect(sanitizeReleaseNotesSummary(null)).toBeUndefined();
    expect(sanitizeReleaseNotesSummary('<p> </p>')).toBeUndefined();
  });

  it('returns gentle network error, sanitizes warn logs, and persists error', async () => {
    const { updater, autoUpdater, store, logger } = createHarness();
    autoUpdater.checkForUpdates.mockRejectedValueOnce(
      new Error('getaddrinfo ENOTFOUND https://updates.example.invalid/latest.yml?token=secret'),
    );

    const result = await updater.checkForUpdates();
    expect(result.status).toBe('error');
    expect(result.message).toBe(UPDATE_CONNECT_ERROR_MESSAGE);
    expect(store.get().lastUpdateStatus).toBe('error');
    expect(store.get().lastUpdateMessage).toBe(UPDATE_CONNECT_ERROR_MESSAGE);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const logged = String(logger.warn.mock.calls[0]?.[0]);
    expect(logged).not.toContain('https://');
    expect(logged).not.toContain('secret');
    expect(logged).toContain('<url>');
  });

  it('maps signature/checksum failures to the verification message and dedupes error events', async () => {
    const pending = deferred<DesktopUpdaterCheckResultLike | null>();
    const { updater, autoUpdater, statuses } = createHarness();
    autoUpdater.checkForUpdates.mockReturnValueOnce(pending.promise);

    const run = updater.checkForUpdates();
    autoUpdater.emit('error', new Error('ERR_UPDATER_INVALID_SIGNATURE: signature mismatch'));
    pending.reject(new Error('sha512 checksum mismatch'));

    const result = await run;
    expect(result.status).toBe('error');
    expect(result.message).toBe(UPDATE_VERIFY_ERROR_MESSAGE);
    expect(statuses.map((entry) => entry.status)).toEqual(['checking', 'error']);
  });
});

describe('createDesktopUpdater download and install flow', () => {
  async function availableHarness(version = '2.0.0', options: HarnessOptions = {}) {
    let nowMs = 0;
    const harness = createHarness({ ...options, now: () => new Date(nowMs) });
    harness.autoUpdater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: true,
      updateInfo: { version, releaseNotes: 'notes' },
    });
    await harness.updater.checkForUpdates();
    return {
      ...harness,
      advanceNow: (delta: number) => {
        nowMs += delta;
      },
    };
  }

  async function downloadedHarness(version = '4.0.0', options: HarnessOptions = {}) {
    const harness = await availableHarness(version, options);
    harness.autoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      harness.autoUpdater.emit('update-downloaded', { version });
      return [];
    });
    await harness.updater.downloadUpdate();
    expect(harness.updater.getState().status).toBe('downloaded');
    return harness;
  }

  it('downloads only from available, throttles progress, and reaches downloaded without persisting it', async () => {
    const { updater, autoUpdater, store, statuses, advanceNow } = await availableHarness('2.0.0');
    const pending = deferred<unknown>();
    autoUpdater.downloadUpdate.mockReturnValueOnce(pending.promise);

    const run = updater.downloadUpdate();
    expect(updater.getState().status).toBe('downloading');
    expect(updater.getState().downloadProgress).toBe(0);
    expect(store.get().lastUpdateStatus).toBe('available');

    const duplicate = await updater.downloadUpdate();
    expect(duplicate.status).toBe('downloading');
    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);

    autoUpdater.emit('download-progress', { percent: 10.4 });
    advanceNow(50);
    autoUpdater.emit('download-progress', { percent: 20 });
    advanceNow(200);
    autoUpdater.emit('download-progress', { percent: 30.6 });
    advanceNow(10);
    autoUpdater.emit('download-progress', { percent: 100 });
    autoUpdater.emit('update-downloaded', { version: '2.0.0', downloadedFile: '/tmp/update.bin' });
    pending.resolve([]);

    const result = await run;
    expect(result.status).toBe('downloaded');
    expect(result.latestVersion).toBe('2.0.0');
    expect(result.downloadProgress).toBe(100);
    expect(result.message).toBe('新版本 2.0.0 已下载完成，重启应用即可安装。');
    expect(store.get().lastUpdateStatus).toBe('available');
    expect(
      statuses
        .filter((entry) => entry.status === 'downloading')
        .map((entry) => entry.downloadProgress),
    ).toEqual([0, 10, 31, 100]);
    expect(statuses.at(-1)?.status).toBe('downloaded');
  });

  it('refuses download when not available and returns gentle error on checksum failure', async () => {
    const idle = createHarness();
    const idleResult = await idle.updater.downloadUpdate();
    expect(idleResult.status).toBe('idle');
    expect(idle.autoUpdater.downloadUpdate).not.toHaveBeenCalled();

    const { updater, autoUpdater, store } = await availableHarness('3.0.0');
    autoUpdater.downloadUpdate.mockRejectedValueOnce(new Error('checksum verification failed'));
    const result = await updater.downloadUpdate();
    expect(result.status).toBe('error');
    expect(result.message).toBe(UPDATE_VERIFY_ERROR_MESSAGE);
    expect(store.get().lastUpdateStatus).toBe('error');
  });

  it('installs only when downloaded and calls beforeInstall before quitAndInstall(false, true)', async () => {
    const { updater, autoUpdater } = await availableHarness('4.0.0');
    expect(await updater.installUpdate()).toEqual({
      ok: false,
      message: '暂无已下载完成的更新可安装。',
    });
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

    autoUpdater.downloadUpdate.mockResolvedValueOnce([]);
    await updater.downloadUpdate();
    expect(updater.getState().status).toBe('downloaded');

    const order: string[] = [];
    const harness = createHarness({
      beforeInstall: async () => {
        await Promise.resolve();
        order.push('beforeInstall');
      },
    });
    harness.autoUpdater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: true,
      updateInfo: { version: '4.0.0' },
    });
    await harness.updater.checkForUpdates();
    harness.autoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      harness.autoUpdater.emit('update-downloaded', { version: '4.0.0' });
      return [];
    });
    await harness.updater.downloadUpdate();
    harness.autoUpdater.quitAndInstall.mockImplementationOnce(() => {
      order.push('quitAndInstall');
    });

    const result = await harness.updater.installUpdate();
    expect(result).toEqual({ ok: true });
    expect(order).toEqual(['beforeInstall', 'quitAndInstall']);
    expect(harness.autoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
  });

  it('keeps downloaded state on re-check and blocks duplicate installs while installing', async () => {
    const { updater, autoUpdater, statuses } = await downloadedHarness('4.0.0');
    const checksBefore = autoUpdater.checkForUpdates.mock.calls.length;
    const recheck = await updater.checkForUpdates();
    expect(recheck.status).toBe('downloaded');
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(checksBefore);

    const installPromise = updater.installUpdate();
    expect(updater.isInstalling()).toBe(true);
    expect(updater.getState().installing).toBe(true);
    const during = await updater.checkForUpdates();
    expect(during.status).toBe('downloaded');
    expect(during.installing).toBe(true);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(checksBefore);
    expect(await updater.installUpdate()).toEqual({
      ok: false,
      message: UPDATE_INSTALL_BUSY_MESSAGE,
    });

    expect(await installPromise).toEqual({ ok: true });
    expect(updater.isInstalling()).toBe(true);
    expect(statuses.at(-1)?.installing).toBe(true);
    const revisions = statuses
      .map((entry) => entry.revision)
      .filter((entry): entry is number => typeof entry === 'number');
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    expect(new Set(revisions).size).toBe(revisions.length);
  });

  it('resets installing state and returns a gentle failure when quitAndInstall throws', async () => {
    const reset = vi.fn();
    const { updater, autoUpdater, statuses } = await downloadedHarness('5.0.0', {
      resetInstallQuitFlag: reset,
    });
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('installer missing');
    });

    const result = await updater.installUpdate();
    expect(result).toEqual({ ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE });
    expect(updater.isInstalling()).toBe(false);
    expect(updater.getState().status).toBe('error');
    expect(updater.getState().message).toBe(UPDATE_INSTALL_FAILED_MESSAGE);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)?.status).toBe('error');
    expect(statuses.at(-1)?.message).toBe(UPDATE_INSTALL_FAILED_MESSAGE);
  });

  it('resets on a synchronous autoUpdater error event and can be checked again', async () => {
    const reset = vi.fn();
    const { updater, autoUpdater } = await downloadedHarness('5.1.0', {
      resetInstallQuitFlag: reset,
    });
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {
      autoUpdater.emit('error', new Error('spawn failed'));
    });

    const result = await updater.installUpdate();
    expect(result).toEqual({ ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE });
    expect(updater.isInstalling()).toBe(false);
    expect(updater.getState().status).toBe('error');
    expect(reset).toHaveBeenCalledTimes(1);

    autoUpdater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: false,
      updateInfo: { version: '5.1.0' },
    });
    expect((await updater.checkForUpdates()).status).toBe('up-to-date');
  });

  it('resets on an asynchronous error event arriving during the install settle window', async () => {
    const reset = vi.fn();
    const onInstallAborted = vi.fn();
    const { updater, autoUpdater, statuses } = await downloadedHarness('6.0.0', {
      resetInstallQuitFlag: reset,
      onInstallAborted,
    });
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {
      setTimeout(() => autoUpdater.emit('error', new Error('native install failed')), 0);
    });

    const result = await updater.installUpdate();
    expect(result).toEqual({ ok: false, message: UPDATE_INSTALL_FAILED_MESSAGE });
    expect(updater.isInstalling()).toBe(false);
    expect(updater.getState().status).toBe('error');
    expect(reset).toHaveBeenCalledTimes(1);
    expect(onInstallAborted).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)?.status).toBe('error');
  });

  it('resets when an asynchronous error arrives after installUpdate returned success', async () => {
    const reset = vi.fn();
    const { updater, autoUpdater, statuses } = await downloadedHarness('6.1.0', {
      resetInstallQuitFlag: reset,
    });

    expect(await updater.installUpdate()).toEqual({ ok: true });
    expect(updater.isInstalling()).toBe(true);
    autoUpdater.emit('error', new Error('late native failure'));
    expect(updater.isInstalling()).toBe(false);
    expect(updater.getState().status).toBe('error');
    expect(updater.getState().message).toBe(UPDATE_INSTALL_FAILED_MESSAGE);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)?.status).toBe('error');
  });

  it('on win32 defers quitAndInstall until delayed shutdown completes and only calls it once', async () => {
    const shutdown = deferred<void>();
    const order: string[] = [];
    const requestShutdownForInstall = vi.fn(() => {
      order.push('shutdown-requested');
      return shutdown.promise.then(() => {
        order.push('shutdown-complete');
      });
    });
    const { updater, autoUpdater } = await downloadedHarness('7.0.0', {
      platform: 'win32',
      requestShutdownForInstall,
    });
    autoUpdater.quitAndInstall.mockImplementation(() => {
      order.push('quitAndInstall');
    });

    expect(await updater.installUpdate()).toEqual({ ok: true });
    expect(requestShutdownForInstall).toHaveBeenCalledTimes(1);
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    expect(updater.isInstalling()).toBe(true);
    expect(updater.getState().installing).toBe(true);

    shutdown.resolve();
    await shutdown.promise;
    await Promise.resolve();
    expect(order).toEqual(['shutdown-requested', 'shutdown-complete']);
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

    expect(updater.commitInstallAfterShutdown()).toEqual({ ok: true });
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
    expect(order).toEqual(['shutdown-requested', 'shutdown-complete', 'quitAndInstall']);
    expect(updater.commitInstallAfterShutdown()).toEqual({ ok: true });
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('on win32 starts installer only after the forced-cleanup path finishes', async () => {
    const shutdown = deferred<void>();
    const order: string[] = [];
    let forcedCleanupCompleted = false;
    let shutdownPromise: Promise<void> = Promise.resolve();
    const { updater, autoUpdater } = await downloadedHarness('7.1.0', {
      platform: 'win32',
      requestShutdownForInstall: () => {
        shutdownPromise = shutdown.promise.then(() => {
          forcedCleanupCompleted = true;
          order.push('forced-cleanup-complete');
        });
        return shutdownPromise;
      },
    });
    autoUpdater.quitAndInstall.mockImplementation(() => {
      order.push(forcedCleanupCompleted ? 'quit-after-cleanup' : 'quit-before-cleanup');
    });

    expect(await updater.installUpdate()).toEqual({ ok: true });
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    shutdown.resolve();
    await shutdownPromise;
    expect(order).toEqual(['forced-cleanup-complete']);
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

    expect(updater.commitInstallAfterShutdown()).toEqual({ ok: true });
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['forced-cleanup-complete', 'quit-after-cleanup']);
  });

  it('on win32 never starts installer when shutdown fails before or during cleanup', async () => {
    const shutdown = deferred<void>();
    const onInstallAborted = vi.fn();
    const reset = vi.fn();
    const { updater, autoUpdater, statuses } = await downloadedHarness('7.2.0', {
      platform: 'win32',
      requestShutdownForInstall: () => shutdown.promise,
      onInstallAborted,
      resetInstallQuitFlag: reset,
    });
    expect(await updater.installUpdate()).toEqual({ ok: true });
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    shutdown.reject(new Error('cancel failed'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(updater.isInstalling()).toBe(false);
    expect(updater.isNativeQuitHandoffArmed()).toBe(false);
    expect(onInstallAborted).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(updater.getState().status).toBe('error');
    expect(statuses.at(-1)?.status).toBe('error');
    expect(updater.commitInstallAfterShutdown()).toEqual({
      ok: false,
      message: UPDATE_INSTALL_FAILED_MESSAGE,
    });
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('on win32 returns failure without installer when shutdown request throws synchronously', async () => {
    const { updater, autoUpdater } = await downloadedHarness('7.3.0', {
      platform: 'win32',
      requestShutdownForInstall: () => {
        throw new Error('lifecycle unavailable');
      },
    });
    expect(await updater.installUpdate()).toEqual({
      ok: false,
      message: UPDATE_INSTALL_FAILED_MESSAGE,
    });
    expect(updater.isInstalling()).toBe(false);
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('on win32 reports post-shutdown installer failure and resets state', async () => {
    const shutdown = deferred<void>();
    const onPostShutdownInstallFailed = vi.fn();
    const { updater, autoUpdater, logger } = await downloadedHarness('7.4.0', {
      platform: 'win32',
      requestShutdownForInstall: () => shutdown.promise,
      onPostShutdownInstallFailed,
    });
    await updater.installUpdate();
    shutdown.resolve();
    await shutdown.promise;
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('spawn failed https://secret.example/token');
    });
    expect(updater.commitInstallAfterShutdown()).toEqual({
      ok: false,
      message: UPDATE_INSTALL_FAILED_MESSAGE,
    });
    expect(onPostShutdownInstallFailed).toHaveBeenCalledTimes(1);
    expect(updater.isInstalling()).toBe(false);
    expect(updater.getState().status).toBe('error');
    const logged = logger.warn.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).not.toContain('https://');
    expect(logged).not.toContain('secret');
    expect(logged).toContain('<url>');
  });

  it('on win32 handles asynchronous installer error after shutdown commit', async () => {
    const shutdown = deferred<void>();
    const onPostShutdownInstallFailed = vi.fn();
    const { updater, autoUpdater } = await downloadedHarness('7.5.0', {
      platform: 'win32',
      requestShutdownForInstall: () => shutdown.promise,
      onPostShutdownInstallFailed,
    });
    await updater.installUpdate();
    shutdown.resolve();
    await shutdown.promise;
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {
      setTimeout(() => autoUpdater.emit('error', new Error('late nsis failure')), 0);
    });
    expect(updater.commitInstallAfterShutdown()).toEqual({ ok: true });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(onPostShutdownInstallFailed).toHaveBeenCalledTimes(1);
    expect(updater.isInstalling()).toBe(false);
    expect(updater.getState().status).toBe('error');
  });

  it('arms native quit handoff only after the real before-quit-for-update event arrives', async () => {
    const { updater, autoUpdater } = await downloadedHarness('8.0.0', { platform: 'darwin' });
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {});
    expect(await updater.installUpdate()).toEqual({ ok: true });
    expect(updater.isInstalling()).toBe(true);
    expect(updater.isNativeQuitHandoffArmed()).toBe(false);
    autoUpdater.emit('before-quit-for-update');
    expect(updater.isNativeQuitHandoffArmed()).toBe(true);
    autoUpdater.emit('error', new Error('native check failed'));
    expect(updater.isInstalling()).toBe(false);
    expect(updater.isNativeQuitHandoffArmed()).toBe(false);
    expect(updater.getState().status).toBe('error');
  });

  it('resets native handoff on dispose and removes listeners from both sources', async () => {
    const nativeSource = new FakeAutoUpdater();
    const { updater, autoUpdater } = await downloadedHarness('8.1.0', {
      platform: 'darwin',
      nativeAutoUpdater: nativeSource,
    });
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {});
    await updater.installUpdate();
    expect(autoUpdater.listenerCount()).toBe(5);
    expect(nativeSource.listenerCount('before-quit-for-update')).toBe(1);
    expect(updater.isNativeQuitHandoffArmed()).toBe(false);
    nativeSource.emit('before-quit-for-update');
    expect(updater.isNativeQuitHandoffArmed()).toBe(true);
    updater.dispose();
    expect(updater.isNativeQuitHandoffArmed()).toBe(false);
    expect(autoUpdater.listenerCount()).toBe(0);
    expect(nativeSource.listenerCount()).toBe(0);
    nativeSource.emit('before-quit-for-update');
    expect(updater.isNativeQuitHandoffArmed()).toBe(false);
  });

  it('does not arm from a stale before-quit-for-update event when no install is active', () => {
    const { updater, autoUpdater } = createHarness({ platform: 'darwin' });
    autoUpdater.emit('before-quit-for-update');
    expect(updater.isNativeQuitHandoffArmed()).toBe(false);
  });

  it('resumes app.quit when before-quit-for-update arrives during shutdown before exitApp', async () => {
    const { updater, autoUpdater } = await downloadedHarness('9.0.0', { platform: 'darwin' });
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {});
    await updater.installUpdate();
    const actions: string[] = [];
    const coordinator = createDesktopQuitHandoffCoordinator({
      platform: 'darwin',
      isNativeQuitHandoffArmed: () => updater.isNativeQuitHandoffArmed(),
      isInstalling: () => updater.isInstalling(),
      onNativeQuitHandoff: (listener) => updater.onNativeQuitHandoff(listener),
      onInstallAborted: (listener) => updater.onInstallAborted(listener),
      resumeNativeQuit: () => actions.push('app.quit'),
      exitWithoutHandoff: (code) => actions.push(`app.exit:${String(code)}`),
    });

    // Ordinary quit already started lifecycle shutdown; native event arrives during cleanup.
    expect(actions).toEqual([]);
    autoUpdater.emit('before-quit-for-update');
    expect(updater.isNativeQuitHandoffArmed()).toBe(true);

    expect(coordinator.handleExit(0)).toBe('native-quit');
    expect(actions).toEqual(['app.quit']);
  });

  it('waits for a delayed native handoff and then resumes app.quit', async () => {
    const { updater, autoUpdater } = await downloadedHarness('9.1.0', { platform: 'darwin' });
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {});
    await updater.installUpdate();
    const actions: string[] = [];
    const coordinator = createDesktopQuitHandoffCoordinator({
      platform: 'darwin',
      isNativeQuitHandoffArmed: () => updater.isNativeQuitHandoffArmed(),
      isInstalling: () => updater.isInstalling(),
      onNativeQuitHandoff: (listener) => updater.onNativeQuitHandoff(listener),
      onInstallAborted: (listener) => updater.onInstallAborted(listener),
      resumeNativeQuit: () => actions.push('app.quit'),
      exitWithoutHandoff: (code) => actions.push(`app.exit:${String(code)}`),
    });

    expect(coordinator.handleExit(0)).toBe('waiting');
    expect(actions).toEqual([]);
    autoUpdater.emit('before-quit-for-update');
    expect(actions).toEqual(['app.quit']);
  });

  it('exits 0 when install aborts while waiting for delayed native handoff', async () => {
    const { updater, autoUpdater } = await downloadedHarness('9.2.0', { platform: 'darwin' });
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {});
    await updater.installUpdate();
    const actions: string[] = [];
    const coordinator = createDesktopQuitHandoffCoordinator({
      platform: 'darwin',
      isNativeQuitHandoffArmed: () => updater.isNativeQuitHandoffArmed(),
      isInstalling: () => updater.isInstalling(),
      onNativeQuitHandoff: (listener) => updater.onNativeQuitHandoff(listener),
      onInstallAborted: (listener) => updater.onInstallAborted(listener),
      resumeNativeQuit: () => actions.push('app.quit'),
      exitWithoutHandoff: (code) => {
        updater.dispose();
        actions.push(`app.exit:${String(code)}`);
      },
    });

    expect(coordinator.handleExit(0)).toBe('waiting');
    expect(actions).toEqual([]);
    autoUpdater.emit('error', new Error('native check failed'));
    expect(actions).toEqual(['app.exit:0']);
    expect(updater.isInstalling()).toBe(false);
    expect(autoUpdater.listenerCount()).toBe(0);
  });

  it('exits 0 after the 15s safety timeout when native handoff never arrives', async () => {
    const { updater, autoUpdater } = await downloadedHarness('9.3.0', { platform: 'darwin' });
    autoUpdater.quitAndInstall.mockImplementationOnce(() => {});
    await updater.installUpdate();
    const actions: string[] = [];
    let scheduledTimer: { callback: () => void; ms: number } | undefined;
    const coordinator = createDesktopQuitHandoffCoordinator({
      platform: 'darwin',
      isNativeQuitHandoffArmed: () => updater.isNativeQuitHandoffArmed(),
      isInstalling: () => updater.isInstalling(),
      onNativeQuitHandoff: (listener) => updater.onNativeQuitHandoff(listener),
      onInstallAborted: (listener) => updater.onInstallAborted(listener),
      resumeNativeQuit: () => actions.push('app.quit'),
      exitWithoutHandoff: (code) => {
        updater.dispose();
        actions.push(`app.exit:${String(code)}`);
      },
      setTimeoutFn: (callback, ms) => {
        scheduledTimer = { callback, ms };
        return 1;
      },
      clearTimeoutFn: () => {
        scheduledTimer = undefined;
      },
    });

    expect(coordinator.handleExit(0)).toBe('waiting');
    expect(scheduledTimer?.ms).toBe(15_000);
    const timer = scheduledTimer;
    timer?.callback();
    expect(actions).toEqual(['app.exit:0']);
    expect(updater.isInstalling()).toBe(false);
  });

  it('exits normally when no native handoff is armed and no install is pending', () => {
    const actions: string[] = [];
    const coordinator = createDesktopQuitHandoffCoordinator({
      platform: 'darwin',
      isNativeQuitHandoffArmed: () => false,
      isInstalling: () => false,
      onNativeQuitHandoff: () => () => undefined,
      onInstallAborted: () => () => undefined,
      resumeNativeQuit: () => actions.push('app.quit'),
      exitWithoutHandoff: (code) => actions.push(`app.exit:${String(code)}`),
    });
    expect(coordinator.handleExit(7)).toBe('exit');
    expect(actions).toEqual(['app.exit:7']);
  });
});

describe('createDesktopUpdater startup check timer', () => {
  it('runs one delayed check when autoCheckUpdates is enabled and clears timer on dispose', async () => {
    vi.useFakeTimers();
    const first = createHarness();
    first.updater.startStartupCheck();
    first.updater.startStartupCheck();
    expect(first.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(first.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    const second = createHarness();
    second.updater.startStartupCheck();
    second.updater.dispose();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(second.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('skips startup check when disabled or in smoke-test mode', async () => {
    vi.useFakeTimers();
    const disabled = createHarness({ autoCheckUpdates: false });
    disabled.updater.startStartupCheck();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(disabled.autoUpdater.checkForUpdates).not.toHaveBeenCalled();

    const smoke = createHarness({ smokeTest: true });
    smoke.updater.startStartupCheck();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(smoke.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });
});
