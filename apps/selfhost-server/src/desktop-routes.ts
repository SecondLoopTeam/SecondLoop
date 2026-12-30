import { Hono } from 'hono';
import type {
  DesktopBrowserInstallLogEntry,
  DesktopBrowserInstallSnapshot,
  DesktopBrowserStatus,
  DesktopDownloadProgress,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  clearManagedBrowserCache as clearManagedBrowserCacheDefault,
  detectBrowser as detectBrowserDefault,
  getBrowserPreference as getBrowserPreferenceDefault,
  getManagedBrowserCacheUsage,
  installManagedBrowser as installManagedBrowserDefault,
  isBrowserPreference,
  selectInstalledManagedBrowser as selectInstalledManagedBrowserDefault,
  setBrowserPreference as setBrowserPreferenceDefault,
  verifyBrowser as verifyBrowserDefault,
  type BrowserPreference,
} from './factories/browser.js';

/**
 * Desktop management routes (`/api/desktop`): local browser status/detection, the explicit
 * managed Chrome-for-Testing install state machine (SSE progress), and cache clearing.
 *
 * All routes require the operator identity. Loopback Host/Origin enforcement is applied globally
 * by the control-plane app before these routes are reached.
 */

export type DesktopRouteStatus = 400 | 401 | 403 | 404 | 409 | 500 | 503;

export interface DesktopResolvedBrowser {
  available: boolean;
  executablePath?: string;
  channel?: 'chrome' | 'msedge' | null;
  source: string;
  version?: string;
  reason?: string;
  code?: string;
  canDownloadCfT?: boolean;
  detectedVersion?: string;
  minSupportedVersion?: number;
}

export interface DesktopManagedBrowserInstallResult {
  ok: boolean;
  code?: string;
  version?: string;
  executablePath?: string;
  reason?: string;
  resumable?: boolean;
}

export interface DesktopClearCacheOptions {
  removeManaged: boolean;
  preservePaths?: readonly string[];
}

export interface DesktopClearCacheFailure {
  path: string;
  error: string;
}

export type DesktopClearCacheResult =
  | { clearedBytes?: number; failures?: DesktopClearCacheFailure[] }
  | number
  | void;

export interface DesktopRouteOptions {
  resolveBrowser?: () => Promise<DesktopResolvedBrowser>;
  verifyBrowser?: (resolved: DesktopResolvedBrowser) => Promise<DesktopResolvedBrowser>;
  installManagedBrowser?: (options: {
    signal?: AbortSignal;
    onProgress?: (progress: DesktopDownloadProgress) => void;
  }) => Promise<DesktopManagedBrowserInstallResult>;
  selectInstalledManagedBrowser?: () => Promise<string | null>;
  getBrowserPreference?: () => Promise<BrowserPreference>;
  setBrowserPreference?: (preference: BrowserPreference) => Promise<void>;
  clearCache?: (options: DesktopClearCacheOptions) => Promise<DesktopClearCacheResult> | DesktopClearCacheResult;
  hasActiveSessions?: () => boolean | Promise<boolean>;
  cacheUsage?: () => Promise<{ cacheBytes: number; downloadDirBytes: number }>;
  dataDir?: string;
  now?: () => number;
}

export type DesktopRouteDeps = Pick<Dependencies, 'config' | 'auth'> &
  Partial<Pick<Dependencies, 'browserProvider' | 'browserGateway'>>;

const TERMINAL_STATUSES: ReadonlySet<DesktopDownloadProgress['status']> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

const MINOR_SPEED_SAMPLE_SEC = 0.2;

interface InstallState {
  active: boolean;
  controller: AbortController | null;
  progress: DesktopDownloadProgress | null;
  speedBytesPerSec: number | null;
  etaSeconds: number | null;
  mirrorLabel: string | null;
  logs: DesktopBrowserInstallLogEntry[];
  resumable: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  lastLogStatus: string | null;
  lastMilestone: number;
  lastSampleAt: number | null;
  lastSampleBytes: number | null;
  lastLogMessage: string | null;
}

function createInitialInstallState(): InstallState {
  return {
    active: false,
    controller: null,
    progress: null,
    speedBytesPerSec: null,
    etaSeconds: null,
    mirrorLabel: null,
    logs: [],
    resumable: false,
    errorCode: null,
    errorMessage: null,
    lastLogStatus: null,
    lastMilestone: -1,
    lastSampleAt: null,
    lastSampleBytes: null,
    lastLogMessage: null,
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function managedVersionFromPath(executablePath: string, fallback?: string): string | null {
  const parts = executablePath.split(/[\\/]/u);
  const marker = parts.indexOf('chrome-for-testing');
  if (marker >= 0) {
    const version = parts[marker + 1];
    if (version !== undefined && version !== '') return version;
  }
  return fallback ?? null;
}

function snapshotInstall(state: InstallState): DesktopBrowserInstallSnapshot {
  return {
    active: state.active,
    progress: state.progress === null ? null : { ...state.progress },
    speedBytesPerSec: state.speedBytesPerSec,
    etaSeconds: state.etaSeconds,
    mirrorLabel: state.mirrorLabel,
    logs: state.logs.map((entry) => ({ ...entry })),
    resumable: state.resumable,
    errorCode: state.errorCode,
    errorMessage: state.errorMessage,
  };
}

type Subscriber = (event: 'progress' | 'done', snapshot: DesktopBrowserInstallSnapshot) => void;

export function createDesktopRoutes(
  deps: DesktopRouteDeps,
  options: DesktopRouteOptions = {},
): Hono {
  const api = new Hono();
  const dataDir =
    options.dataDir ??
    deps.config.desktop?.dataDir ??
    deps.config.browserDataDir ??
    deps.config.dataDir;
  const browserConfig =
    options.dataDir === undefined
      ? deps.config
      : {
          ...deps.config,
          dataDir: options.dataDir,
          browserDataDir: options.dataDir,
          ...(deps.config.desktop === undefined
            ? {}
            : { desktop: { ...deps.config.desktop, dataDir: options.dataDir } }),
        };
  const browserContext = { config: browserConfig };
  const nowMs = options.now ?? (() => Date.now());
  const nowIso = (): string => new Date(nowMs()).toISOString();

  const resolveBrowser =
    options.resolveBrowser ?? (() => detectBrowserDefault(browserContext));
  const verifyBrowser =
    options.verifyBrowser ??
    (options.resolveBrowser === undefined
      ? ((resolved) => Promise.resolve(resolved))
      : ((resolved) => {
          const { channel, ...rest } = resolved;
          return verifyBrowserDefault(
            browserContext,
            {
              ...rest,
              ...(typeof channel === 'string' ? { channel } : {}),
            } as unknown as Parameters<typeof verifyBrowserDefault>[1],
          );
        }));
  const installManagedBrowser =
    options.installManagedBrowser ??
    ((installOptions) => installManagedBrowserDefault(browserContext, installOptions));
  const selectInstalledManagedBrowser =
    options.selectInstalledManagedBrowser ??
    (() => selectInstalledManagedBrowserDefault(browserContext));
  const getBrowserPreference =
    options.getBrowserPreference ??
    (() => getBrowserPreferenceDefault(browserContext));
  const setBrowserPreference =
    options.setBrowserPreference ??
    ((preference: BrowserPreference) => setBrowserPreferenceDefault(browserContext, preference));
  const cacheUsage =
    options.cacheUsage ??
    (() => getManagedBrowserCacheUsage(browserContext));

  api.use('*', async (c, next) => {
    const url = new URL(c.req.url);
    const rawHost = (c.req.header('host') ?? url.host).trim().toLowerCase();
    const hostMatch = /^127\.0\.0\.1(?::(\d+))?$/u.exec(rawHost);
    if (hostMatch === null) {
      c.header('Vary', 'Origin');
      return c.json({ error: 'desktop_routes_loopback_only' }, 403);
    }
    const origin = c.req.header('origin');
    if (origin !== undefined) {
      const hostWithPort =
        hostMatch[1] === undefined ? '127.0.0.1' : `127.0.0.1:${hostMatch[1]}`;
      if (origin.trim().toLowerCase() !== `http://${hostWithPort}`) {
        c.header('Vary', 'Origin');
        return c.json({ error: 'desktop_routes_loopback_only' }, 403);
      }
    }
    await next();
  });

  let installState = createInitialInstallState();
  let installRunId = 0;
  let activeOp: 'idle' | 'install' | 'clear' = 'idle';
  let pendingTerminalProgress: DesktopDownloadProgress | null = null;
  const subscribers = new Set<Subscriber>();

  function broadcast(
    event: 'progress' | 'done',
    snapshot: DesktopBrowserInstallSnapshot,
  ): void {
    for (const subscriber of [...subscribers]) {
      try {
        subscriber(event, snapshot);
      } catch {
        // A broken stream must never break the install state machine.
      }
    }
  }

  function currentInstallSnapshot(): DesktopBrowserInstallSnapshot {
    return snapshotInstall(installState);
  }

  function appendLog(level: DesktopBrowserInstallLogEntry['level'], message: string): void {
    if (installState.lastLogMessage === message) return;
    installState.lastLogMessage = message;
    installState.logs.push({ ts: nowIso(), message, level });
    if (installState.logs.length > 100) {
      installState.logs.splice(0, installState.logs.length - 100);
    }
  }

  function logProgress(progress: DesktopDownloadProgress): void {
    if (progress.status === 'pending') {
      if (installState.lastLogStatus !== 'pending') appendLog('info', '准备下载浏览器组件');
    } else if (progress.status === 'downloading') {
      if (installState.lastLogStatus !== 'downloading') appendLog('info', '开始下载浏览器组件');
      const fraction =
        progress.fraction !== undefined
          ? progress.fraction
          : progress.totalBytes !== undefined && progress.totalBytes > 0
            ? progress.receivedBytes / progress.totalBytes
            : undefined;
      if (fraction !== undefined) {
        const percent = Math.min(100, Math.floor(fraction * 100));
        for (const milestone of [25, 50, 75, 100] as const) {
          if (percent >= milestone && installState.lastMilestone < milestone) {
            installState.lastMilestone = milestone;
            appendLog('info', `已下载 ${String(milestone)}%`);
          }
        }
      }
    } else if (progress.status === 'verifying') {
      if (installState.lastLogStatus !== 'verifying') appendLog('info', '正在校验浏览器组件完整性');
    } else if (progress.status === 'extracting') {
      if (installState.lastLogStatus !== 'extracting') appendLog('info', '正在解压浏览器组件');
    } else if (progress.status === 'failed') {
      appendLog('error', `下载失败：${progress.error ?? '未知错误'}`);
    } else if (progress.status === 'cancelled') {
      appendLog('warn', '下载已取消');
    }
    installState.lastLogStatus = progress.status;
  }

  function updateSpeed(progress: DesktopDownloadProgress): void {
    if (progress.status !== 'downloading') {
      if (progress.status === 'completed') {
        installState.speedBytesPerSec = 0;
        installState.etaSeconds = 0;
      }
      return;
    }
    const parsedUpdatedAt =
      progress.updatedAt === undefined ? Number.NaN : Date.parse(progress.updatedAt);
    const sampleAt = Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : nowMs();
    const received = progress.receivedBytes;
    if (installState.lastSampleAt === null || installState.lastSampleBytes === null) {
      installState.lastSampleAt = sampleAt;
      installState.lastSampleBytes = received;
      return;
    }
    let deltaSec = (sampleAt - installState.lastSampleAt) / 1000;
    const deltaBytes = received - installState.lastSampleBytes;
    if (deltaSec <= 0 && deltaBytes > 0) deltaSec = 0.001;
    const shouldSample =
      deltaSec >= MINOR_SPEED_SAMPLE_SEC ||
      (installState.speedBytesPerSec === null && deltaSec > 0 && deltaBytes >= 0);
    if (!shouldSample || deltaSec <= 0 || deltaBytes < 0) return;
    const instant = deltaBytes / deltaSec;
    installState.speedBytesPerSec = Math.max(0, Math.round(instant));
    installState.lastSampleAt = sampleAt;
    installState.lastSampleBytes = received;
    if (progress.totalBytes !== undefined && progress.totalBytes > 0) {
      const remaining = Math.max(0, progress.totalBytes - received);
      installState.etaSeconds =
        installState.speedBytesPerSec > 0
          ? Math.ceil(remaining / installState.speedBytesPerSec)
          : remaining === 0
            ? 0
            : null;
    } else {
      installState.etaSeconds = null;
    }
  }

  function finalizeInstall(
    result: DesktopManagedBrowserInstallResult,
    aborted: boolean,
  ): void {
    if (!installState.active) return;
    installState.active = false;
    installState.controller = null;

    const cancelled = aborted || result.code === 'CANCELLED';
    const succeeded = result.ok === true && !cancelled;
    const status: DesktopDownloadProgress['status'] = succeeded
      ? 'completed'
      : cancelled
        ? 'cancelled'
        : 'failed';
    const errorMessage = succeeded
      ? null
      : (result.reason ?? (cancelled ? '下载已取消' : '下载失败'));
    const base: DesktopDownloadProgress = pendingTerminalProgress ?? installState.progress ?? {
      id: 'chrome-for-testing',
      kind: 'browser-binary',
      label: 'Chrome for Testing',
      status: 'pending',
      receivedBytes: 0,
      updatedAt: nowIso(),
    };
    pendingTerminalProgress = null;
    const terminalProgress: DesktopDownloadProgress = {
      ...base,
      status,
      updatedAt: nowIso(),
      ...(succeeded && base.totalBytes !== undefined && base.totalBytes > 0
        ? { fraction: 1 }
        : {}),
      ...(!succeeded && errorMessage !== null ? { error: errorMessage } : {}),
    };
    installState.progress = terminalProgress;

    if (succeeded) {
      installState.speedBytesPerSec = 0;
      installState.etaSeconds = 0;
      installState.resumable = false;
      installState.errorCode = null;
      installState.errorMessage = null;
      appendLog('info', '浏览器组件安装完成');
    } else if (cancelled) {
      installState.speedBytesPerSec = 0;
      installState.etaSeconds = null;
      installState.resumable = false;
      installState.errorCode = result.code ?? 'CANCELLED';
      installState.errorMessage = errorMessage;
      appendLog('warn', errorMessage ?? '下载已取消');
    } else {
      installState.speedBytesPerSec = 0;
      installState.etaSeconds = null;
      installState.resumable = result.resumable === true;
      installState.errorCode = result.code ?? 'DOWNLOAD_FAILED';
      installState.errorMessage = errorMessage;
      appendLog('error', `下载失败：${errorMessage ?? '未知错误'}`);
    }

    broadcast('done', currentInstallSnapshot());
  }

  function beginInstall(): void {
    const runId = ++installRunId;
    pendingTerminalProgress = null;
    const controller = new AbortController();
    installState = {
      ...createInitialInstallState(),
      active: true,
      controller,
      mirrorLabel: '国内高速镜像',
      progress: {
        id: 'chrome-for-testing',
        kind: 'browser-binary',
        label: 'Chrome for Testing',
        status: 'pending',
        receivedBytes: 0,
        updatedAt: nowIso(),
      },
    };
    appendLog('info', '开始下载 Chrome for Testing 浏览器组件');
    broadcast('progress', currentInstallSnapshot());

    const onProgress = (progress: DesktopDownloadProgress): void => {
      if (runId !== installRunId || !installState.active) return;
      // A terminal progress callback can arrive before the install promise settles. Never put a
      // terminal status in the shared snapshot while active is still true: a late SSE subscriber
      // would otherwise see `completed` early and close before the authoritative `done` event.
      if (TERMINAL_STATUSES.has(progress.status)) {
        pendingTerminalProgress = { ...progress };
        logProgress(progress);
        return;
      }
      installState.progress = { ...progress };
      logProgress(progress);
      updateSpeed(progress);
      broadcast('progress', currentInstallSnapshot());
    };

    void (async () => {
      try {
        let result: DesktopManagedBrowserInstallResult;
        try {
          result = await installManagedBrowser({
            signal: controller.signal,
            onProgress,
          });
        } catch (error) {
          const message = describeError(error);
          result = {
            ok: false,
            code: controller.signal.aborted ? 'CANCELLED' : 'DOWNLOAD_FAILED',
            reason: message,
          };
        }
        if (runId !== installRunId) return;
        finalizeInstall(result, controller.signal.aborted);
      } finally {
        if (runId === installRunId && activeOp === 'install') activeOp = 'idle';
      }
    })();
  }

  async function buildStatus(): Promise<DesktopBrowserStatus & { preferredEngine: BrowserPreference }> {
    const [resolved, managedExecutablePath, usage, preferredEngine] = await Promise.all([
      resolveBrowser().then(async (candidate) =>
        candidate.available ? verifyBrowser(candidate) : candidate,
      ),
      selectInstalledManagedBrowser().catch(() => null),
      cacheUsage(),
      getBrowserPreference().catch(() => 'auto' as const),
    ]);
    const managedInstalled = managedExecutablePath !== null;
    const managedVersion = managedInstalled
      ? managedVersionFromPath(managedExecutablePath, deps.config.browserCftVersion)
      : null;
    const systemAvailable = resolved.available === true;
    const useManaged =
      managedInstalled && (preferredEngine === 'managed' || !systemAvailable);
    const useSystem = systemAvailable && !useManaged;
    const available = useSystem || useManaged;
    const channel = useManaged ? 'cft' : (resolved.channel ?? null);
    const source = useManaged
      ? 'managed'
      : useSystem
        ? resolved.source
        : resolved.source;
    const executablePath = useManaged
      ? managedExecutablePath
      : (resolved.executablePath ?? null);
    const version = useManaged
      ? managedVersion
      : (resolved.version ?? null);
    const detectedVersion = useManaged
      ? managedVersion
      : (resolved.detectedVersion ?? resolved.version ?? null);

    return {
      available,
      channel,
      source,
      version,
      detectedVersion,
      minSupportedVersion: resolved.minSupportedVersion ?? 120,
      executablePath,
      code: available ? null : (resolved.code ?? 'browser_missing'),
      reason: available ? null : (resolved.reason ?? '未找到可用的系统浏览器'),
      canDownloadCfT: resolved.canDownloadCfT ?? true,
      managedInstalled,
      managedExecutablePath,
      managedVersion,
      cacheBytes: usage.cacheBytes,
      downloadDirBytes: usage.downloadDirBytes,
      preferredEngine,
      install: currentInstallSnapshot(),
    };
  }

  async function requireIdentity(context: {
    req: { raw: Request };
    json: (body: unknown, status?: DesktopRouteStatus) => Response;
  }): Promise<{ ok: true } | { ok: false; response: Response }> {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { ok: false, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { ok: true };
  }

  function failUnexpected(c: { json: (body: unknown, status?: DesktopRouteStatus) => Response }, error: unknown): Response {
    return c.json({ error: describeError(error), code: 'desktop_error' }, 500);
  }

  async function detectActiveSessions(): Promise<{ active: boolean; known: boolean }> {
    const provider = deps.browserProvider as unknown as
      | {
          liveCount?: unknown;
          listSuspendedSessions?: () => unknown[];
        }
      | undefined;
    if (provider === undefined) return { active: false, known: true };
    let known = false;
    if (typeof provider.liveCount === 'number') {
      known = true;
      if (provider.liveCount > 0) return { active: true, known: true };
    }
    if (typeof provider.listSuspendedSessions === 'function') {
      known = true;
      try {
        if (provider.listSuspendedSessions().length > 0) return { active: true, known: true };
      } catch {
        return { active: false, known: false };
      }
    }
    const gateway = deps.browserGateway as unknown as
      | { listSessions?: () => unknown[] }
      | undefined;
    if (gateway !== undefined && typeof gateway.listSessions === 'function') {
      known = true;
      try {
        if (gateway.listSessions().length > 0) return { active: true, known: true };
      } catch {
        return { active: false, known: false };
      }
    }
    return { active: false, known };
  }

  api.get('/browser/status', async (c) => {
    const guard = await requireIdentity(c);
    if (!guard.ok) return guard.response;
    try {
      return c.json(await buildStatus());
    } catch (error) {
      return failUnexpected(c, error);
    }
  });

  api.post('/browser/detect', async (c) => {
    const guard = await requireIdentity(c);
    if (!guard.ok) return guard.response;
    try {
      return c.json(await buildStatus());
    } catch (error) {
      return failUnexpected(c, error);
    }
  });

  api.post('/browser/select', async (c) => {
    const guard = await requireIdentity(c);
    if (!guard.ok) return guard.response;
    const body = readOptionalBody(await c.req.json().catch(() => null));
    const preference = body['preference'] ?? body['preferredEngine'];
    if (!isBrowserPreference(preference)) {
      return c.json(
        { error: 'preference 必须是 auto / system / managed', code: 'invalid_preference' },
        400,
      );
    }
    try {
      if (preference === 'managed') {
        const managed = await selectInstalledManagedBrowser().catch(() => null);
        if (managed === null) {
          return c.json(
            {
              error: '尚未安装托管浏览器组件，请先下载后再选择',
              code: 'managed_browser_not_installed',
            },
            409,
          );
        }
      }
      await setBrowserPreference(preference);
      return c.json(await buildStatus());
    } catch (error) {
      return failUnexpected(c, error);
    }
  });

  api.post('/browser/install', async (c) => {
    const guard = await requireIdentity(c);
    if (!guard.ok) return guard.response;
    if (activeOp !== 'idle') {
      if (activeOp === 'clear') {
        return c.json(
          { error: '浏览器缓存正在清理中，请稍后再试', code: 'cache_clear_in_progress' },
          409,
        );
      }
      return c.json(
        { error: '浏览器组件正在下载中', code: 'install_in_progress' },
        409,
      );
    }
    activeOp = 'install';
    try {
      beginInstall();
      return c.json({ started: true, install: currentInstallSnapshot() }, 202);
    } catch (error) {
      if (activeOp === 'install') activeOp = 'idle';
      return failUnexpected(c, error);
    }
  });

  api.post('/browser/install/cancel', async (c) => {
    const guard = await requireIdentity(c);
    if (!guard.ok) return guard.response;
    const wasActive = installState.active;
    if (wasActive) {
      // Abort cooperatively but keep holding the install mutex (active stays true) until the
      // installManagedBrowser promise actually settles (including extraction/cleanup).
      installState.controller?.abort();
    }
    return c.json({
      ok: true,
      cancelled: wasActive,
      install: currentInstallSnapshot(),
    });
  });

  api.get('/browser/install/stream', async (c) => {
    const guard = await requireIdentity(c);
    if (!guard.ok) return guard.response;
    const encoder = new TextEncoder();
    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let subscriber: Subscriber | undefined;
        const close = (): void => {
          if (closed) return;
          closed = true;
          if (subscriber !== undefined) subscribers.delete(subscriber);
          try {
            controller.close();
          } catch {
            // Already closed/cancelled.
          }
        };
        const send = (event: 'progress' | 'done', snapshot: DesktopBrowserInstallSnapshot): void => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(snapshot)}\n\n`),
            );
          } catch {
            close();
          }
        };
        subscriber = (event, snapshot) => {
          send(event, snapshot);
          if (event === 'done') close();
        };
        subscribers.add(subscriber);
        cleanup = () => {
          if (subscriber !== undefined) subscribers.delete(subscriber);
          close();
        };
        const signal = c.req.raw.signal;
        if (signal.aborted) {
          cleanup();
          return;
        }
        signal.addEventListener('abort', cleanup, { once: true });

        const initial = currentInstallSnapshot();
        const terminal =
          !installState.active &&
          initial.progress !== null &&
          TERMINAL_STATUSES.has(initial.progress.status);
        if (terminal) {
          send('done', initial);
          close();
        } else {
          send('progress', initial);
        }
      },
      cancel() {
        cleanup?.();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    });
  });

  api.post('/browser/clear-cache', async (c) => {
    const guard = await requireIdentity(c);
    if (!guard.ok) return guard.response;
    if (activeOp !== 'idle') {
      if (activeOp === 'clear') {
        return c.json(
          { error: '浏览器缓存正在清理中，请稍后再试', code: 'cache_clear_in_progress' },
          409,
        );
      }
      return c.json(
        { error: '浏览器组件正在下载中，请先取消后再清理缓存', code: 'install_in_progress' },
        409,
      );
    }
    // Claim the unified operation lock synchronously before any further await so a concurrent
    // install/clear request (while session detection or deletion is pending) is rejected.
    activeOp = 'clear';
    try {
      const body = readOptionalBody(await c.req.json().catch(() => null));
      const requestedRemoveManaged =
        body['removeManaged'] === true || c.req.query('removeManaged') === 'true';

      const sessionsActiveResponse = (): Response =>
        c.json(
          {
            error: '当前有正在运行的浏览器会话，请先关闭后再清理缓存',
            code: 'sessions_active',
          },
          409,
        );

      let effectiveRemoveManaged = requestedRemoveManaged;
      if (options.hasActiveSessions !== undefined) {
        try {
          if (await options.hasActiveSessions()) return sessionsActiveResponse();
        } catch {
          if (requestedRemoveManaged) effectiveRemoveManaged = false;
        }
      } else {
        const detected = await detectActiveSessions();
        if (detected.active) return sessionsActiveResponse();
        // When active sessions cannot be queried safely, only clear download leftovers and
        // leave the managed install tree (possibly in-use versions) untouched.
        if (requestedRemoveManaged && !detected.known) effectiveRemoveManaged = false;
      }

      try {
        const cleared =
          options.clearCache !== undefined
            ? await options.clearCache({ removeManaged: effectiveRemoveManaged })
            : await clearManagedBrowserCacheDefault(browserContext, {
                removeManaged: effectiveRemoveManaged,
              });
        const clearedBytes =
          typeof cleared === 'number'
            ? cleared
            : cleared !== null && typeof cleared === 'object' && typeof cleared.clearedBytes === 'number'
              ? cleared.clearedBytes
              : 0;
        const failures =
          cleared !== null &&
          typeof cleared === 'object' &&
          Array.isArray(cleared.failures)
            ? cleared.failures
            : [];
        if (failures.length > 0 && clearedBytes === 0) {
          return c.json(
            {
              error: `清理浏览器缓存失败：${failures[0]?.error ?? '未知错误'}`,
              code: 'cache_clear_failed',
              clearedBytes,
              failures,
            },
            500,
          );
        }
        const status = await buildStatus();
        if (failures.length > 0) {
          return c.json({ ok: false, clearedBytes, failures, status });
        }
        return c.json({ ok: true, clearedBytes, status });
      } catch (error) {
        const failures =
          typeof error === 'object' &&
          error !== null &&
          'failures' in error &&
          Array.isArray((error as { failures?: unknown }).failures)
            ? ((error as { failures: DesktopClearCacheFailure[] }).failures)
            : null;
        if (failures !== null) {
          return c.json(
            {
              error: describeError(error),
              code: 'cache_clear_failed',
              clearedBytes: 0,
              failures,
            },
            500,
          );
        }
        return failUnexpected(c, error);
      }
    } finally {
      if (activeOp === 'clear') activeOp = 'idle';
    }
  });

  return api;
}

function readOptionalBody(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}
