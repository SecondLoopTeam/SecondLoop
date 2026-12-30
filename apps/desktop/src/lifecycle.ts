import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopStartupState } from '@secondloop/core';
import type { DesktopRuntimePaths } from './paths.js';

export interface DesktopServerConfigOptions {
  dataDir: string;
  storageRoot: string;
  workdirRoot: string;
  skillsRoot: string;
  migrationsDir: string;
  webRoot: string;
  host: '127.0.0.1';
  port: 0;
  browserMode: 'headful';
  browserAutoDownload: false;
  modules: {
    scheduler: { adapter: 'local' };
    sandbox: { adapter: 'local-process'; options: { runnerEntryPath: string } };
    browser: { adapter: 'local' };
  };
}

export interface LifecycleServerConfig {
  port: number;
  publicBaseUrl: string;
  controlBaseUrl: string;
  signingSecret: string;
  desktop?: {
    actualPort?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface StartedServerHandle {
  url: string;
  port: number;
  host?: string;
  close(): Promise<void>;
  /** Optional bounded force path used after the graceful shutdown timeout. */
  forceClose?(): void | Promise<void>;
}

export interface DesktopLifecycleRuntime<Config extends LifecycleServerConfig = LifecycleServerConfig> {
  paths: DesktopRuntimePaths;
  config: Config;
  server: StartedServerHandle;
  port: number;
  url: string;
  origin: string;
  token: string;
}

export interface DesktopLifecycleLogger {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface DesktopLifecycleForceCleanupContext<
  Config extends LifecycleServerConfig = LifecycleServerConfig,
> {
  runtime: DesktopLifecycleRuntime<Config> | undefined;
  pendingSteps: readonly string[];
}

export interface DesktopLifecycleExitOutcome {
  cleanShutdownCompleted: boolean;
}

export interface DesktopLifecycleOptions<Config extends LifecycleServerConfig = LifecycleServerConfig> {
  paths: DesktopRuntimePaths;
  createConfig: (
    options: DesktopServerConfigOptions,
    paths: DesktopRuntimePaths,
  ) => Promise<Config>;
  startServer: (options: {
    config: Config;
    paths: DesktopRuntimePaths;
  }) => Promise<StartedServerHandle>;
  onStateChange?: (state: DesktopStartupState) => void;
  onStarted?: (runtime: DesktopLifecycleRuntime<Config>) => void | Promise<void>;
  stopNotifications?: () => void | Promise<void>;
  destroyTray?: () => void;
  /** Whether a download / browser install may still be in flight (defaults to true). */
  hasActiveDownloads?: () => boolean;
  cancelDownloads?: (options: {
    controlPlaneUrl: string;
    token: string;
    /** Remaining graceful shutdown budget for cancel + install cleanup polling. */
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Delay between browser status polls while install.active remains true. */
    pollIntervalMs?: number;
  }) => Promise<void>;
  /** Browser install status poll interval during shutdown (default 200ms). */
  cancelPollIntervalMs?: number;
  /** Bounded forced cleanup invoked after the graceful grace period expires. */
  forceCleanup?: (context: DesktopLifecycleForceCleanupContext<Config>) => void | Promise<void>;
  /** Invoked exactly once after graceful cleanup or after the bounded forced cleanup. */
  exitApp?: (exitCode: number, outcome?: DesktopLifecycleExitOutcome) => void;
  /** Graceful shutdown grace period (default 8000ms). */
  shutdownTimeoutMs?: number;
  /** Bounded forced cleanup window after the grace period expires (default 3000ms). */
  forceShutdownTimeoutMs?: number;
  now?: () => Date;
  logger?: DesktopLifecycleLogger;
}

export function buildDesktopConfigOptions(
  paths: DesktopRuntimePaths,
): DesktopServerConfigOptions {
  return {
    dataDir: paths.dataDir,
    storageRoot: join(paths.dataDir, 'storage'),
    workdirRoot: join(paths.dataDir, 'workdirs'),
    skillsRoot: join(paths.dataDir, 'skills'),
    migrationsDir: paths.migrationsDir,
    webRoot: paths.webRoot,
    host: '127.0.0.1',
    port: 0,
    browserMode: 'headful',
    browserAutoDownload: false,
    modules: {
      scheduler: { adapter: 'local' },
      sandbox: { adapter: 'local-process', options: { runnerEntryPath: paths.runnerEntryPath } },
      browser: { adapter: 'local' },
    },
  };
}

/** Write the actual bound port/URL back onto the server config document. */
export function applyStartedPortToConfig(
  config: LifecycleServerConfig,
  url: string,
  port: number,
): void {
  config.port = port;
  config.publicBaseUrl = url;
  config.controlBaseUrl = url;
  if (config.desktop !== undefined) {
    config.desktop = { ...config.desktop, actualPort: port };
  }
}

const DEFAULT_CANCEL_POLL_INTERVAL_MS = 200;

class ShutdownCancelTimeoutError extends Error {
  constructor(message = '等待浏览器安装清理超时') {
    super(message);
    this.name = 'ShutdownCancelTimeoutError';
  }
}

interface CancelDownloadsOptions {
  controlPlaneUrl: string;
  token: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  pollIntervalMs?: number;
}

function readInstallActive(payload: unknown): boolean | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const install = (payload as { install?: unknown }).install;
  if (typeof install !== 'object' || install === null) return undefined;
  const active = (install as { active?: unknown }).active;
  return typeof active === 'boolean' ? active : undefined;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ShutdownCancelTimeoutError('等待浏览器安装清理被中止'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new ShutdownCancelTimeoutError('等待浏览器安装清理被中止'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(1, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchJsonBeforeDeadline(
  url: string,
  init: RequestInit,
  deadline: number,
  externalSignal?: AbortSignal,
): Promise<{ ok: boolean; payload: unknown }> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ShutdownCancelTimeoutError();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, remaining);
  const onAbort = (): void => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    if (timedOut) throw new ShutdownCancelTimeoutError();
    if (externalSignal?.aborted) throw new ShutdownCancelTimeoutError('等待浏览器安装清理被中止');
    let payload: unknown;
    try {
      payload = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      payload = undefined;
    }
    return { ok: response.ok, payload };
  } catch (error: unknown) {
    if (error instanceof ShutdownCancelTimeoutError) throw error;
    if (timedOut) throw new ShutdownCancelTimeoutError();
    if (externalSignal?.aborted) throw new ShutdownCancelTimeoutError('等待浏览器安装清理被中止');
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onAbort);
  }
}

interface WaitForInstallInactiveOptions {
  controlPlaneUrl: string;
  token: string;
  deadline: number;
  pollIntervalMs: number;
  signal?: AbortSignal;
}

async function waitForInstallInactive(
  options: WaitForInstallInactiveOptions,
): Promise<void> {
  let firstPoll = true;
  for (;;) {
    if (!firstPoll) {
      const remaining = options.deadline - Date.now();
      if (remaining <= 0) throw new ShutdownCancelTimeoutError();
      await abortableDelay(Math.min(options.pollIntervalMs, remaining), options.signal);
    }
    firstPoll = false;
    if (Date.now() >= options.deadline) throw new ShutdownCancelTimeoutError();
    try {
      const status = await fetchJsonBeforeDeadline(
        `${options.controlPlaneUrl}/api/desktop/browser/status`,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${options.token}`,
          },
        },
        options.deadline,
        options.signal,
      );
      if (status.ok && readInstallActive(status.payload) === false) return;
    } catch (error: unknown) {
      if (error instanceof ShutdownCancelTimeoutError) throw error;
      if (options.signal?.aborted) throw new ShutdownCancelTimeoutError('等待浏览器安装清理被中止');
      // Non-2xx / invalid JSON / missing boolean install.active / transient network errors
      // all stay unknown until the bounded deadline, preventing an early graceful close.
    }
  }
}

async function defaultCancelDownloads(options: CancelDownloadsOptions): Promise<void> {
  const timeoutMs = Math.max(1, options.timeoutMs ?? 2000);
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_CANCEL_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  try {
    const cancel = await fetchJsonBeforeDeadline(
      `${options.controlPlaneUrl}/api/desktop/browser/install/cancel`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.token}`,
          'content-type': 'application/json',
        },
        body: '{}',
      },
      deadline,
      options.signal,
    );
    // Only an explicit 2xx + boolean install.active === false lets shutdown skip status polling.
    if (cancel.ok && readInstallActive(cancel.payload) === false) return;
  } catch (error: unknown) {
    if (error instanceof ShutdownCancelTimeoutError) throw error;
    if (options.signal?.aborted) throw new ShutdownCancelTimeoutError('等待浏览器安装清理被中止');
    // Cancel network failures mean the install state is unknown; verify it via status polling.
  }
  await waitForInstallInactive({
    controlPlaneUrl: options.controlPlaneUrl,
    token: options.token,
    deadline,
    pollIntervalMs,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

/**
 * Idempotent desktop startup / graceful shutdown orchestration.
 *
 * Pure Node (all Electron/server interactions injected) so it can be unit-tested headlessly.
 * Shutdown order: stop notifications -> destroy tray -> cancel in-flight browser download ->
 * close control plane -> exit; a timeout guarantees the process never hangs on cleanup.
 */
export class DesktopLifecycle<Config extends LifecycleServerConfig = LifecycleServerConfig> {
  private readonly options: DesktopLifecycleOptions<Config>;
  private state: DesktopStartupState;
  private runtime: DesktopLifecycleRuntime<Config> | undefined;
  private startPromise: Promise<DesktopLifecycleRuntime<Config>> | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private shuttingDown = false;

  constructor(options: DesktopLifecycleOptions<Config>) {
    this.options = options;
    this.state = { phase: 'starting', ready: false };
  }

  getState(): DesktopStartupState {
    return { ...this.state };
  }

  getRuntime(): DesktopLifecycleRuntime<Config> | undefined {
    return this.runtime;
  }

  getOrigin(): string | undefined {
    return this.runtime?.origin;
  }

  getToken(): string | undefined {
    return this.runtime?.token;
  }

  private nowIso(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  private emitState(next: DesktopStartupState): void {
    this.state = next;
    try {
      this.options.onStateChange?.({ ...next });
    } catch (error: unknown) {
      this.options.logger?.warn?.(
        `state observer failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private async performStart(): Promise<DesktopLifecycleRuntime<Config>> {
    const { paths } = this.options;
    this.emitState({ phase: 'starting', ready: false, updatedAt: this.nowIso() });
    try {
      mkdirSync(paths.dataDir, { recursive: true });
      mkdirSync(paths.logsDir, { recursive: true });
      const indexHtml = join(paths.webRoot, 'index.html');
      if (!existsSync(indexHtml)) {
        throw new Error(
          `找不到 Web UI 构建产物：${indexHtml}。请先在项目根目录运行 pnpm --filter @secondloop/web-ui build（或 pnpm run dev-local）。`,
        );
      }
      if (this.shuttingDown) throw new Error('desktop shutdown requested during startup');

      const configOptions = buildDesktopConfigOptions(paths);
      const config = await this.options.createConfig(configOptions, paths);
      if (this.shuttingDown) throw new Error('desktop shutdown requested during startup');

      let server: StartedServerHandle | undefined;
      try {
        server = await this.options.startServer({ config, paths });
        if (this.shuttingDown) throw new Error('desktop shutdown requested during startup');

        const url = server.url;
        const port =
          Number.isInteger(server.port) && server.port > 0
            ? server.port
            : Number(new URL(url).port);
        if (!Number.isInteger(port) || port <= 0) {
          throw new Error(`control plane returned an invalid port: ${String(server.port)}`);
        }
        let origin: string;
        try {
          origin = new URL(url).origin;
        } catch {
          throw new Error(`control plane returned an invalid URL: ${url}`);
        }
        applyStartedPortToConfig(config, url, port);
        const runtime: DesktopLifecycleRuntime<Config> = {
          paths,
          config,
          server,
          port,
          url,
          origin,
          token: config.signingSecret,
        };
        this.runtime = runtime;
        if (this.options.onStarted !== undefined) {
          await this.options.onStarted(runtime);
        }
        if (this.shuttingDown) throw new Error('desktop shutdown requested during startup');

        this.emitState({
          phase: 'ready',
          ready: true,
          controlPlaneUrl: url,
          port,
          host: '127.0.0.1',
          dataDir: paths.dataDir,
          updatedAt: this.nowIso(),
        });
        return runtime;
      } catch (error: unknown) {
        if (server !== undefined) {
          await server.close().catch((closeError: unknown) => {
            this.options.logger?.warn?.(
              `failed to close control plane after startup failure: ${this.errorMessage(closeError)}`,
            );
          });
        }
        this.runtime = undefined;
        throw error;
      }
    } catch (error: unknown) {
      this.emitState({
        phase: 'failed',
        ready: false,
        dataDir: paths.dataDir,
        error: this.errorMessage(error),
        updatedAt: this.nowIso(),
      });
      throw error;
    }
  }

  start(): Promise<DesktopLifecycleRuntime<Config>> {
    if (this.runtime !== undefined) return Promise.resolve(this.runtime);
    if (this.shutdownPromise !== undefined || this.shuttingDown) {
      return Promise.reject(new Error('desktop lifecycle is shutting down'));
    }
    if (this.startPromise !== undefined) return this.startPromise;
    const promise = this.performStart().finally(() => {
      if (this.startPromise === promise) this.startPromise = undefined;
    });
    this.startPromise = promise;
    return promise;
  }

  shutdown(exitCode = 0): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = this.performShutdown(exitCode);
    return this.shutdownPromise;
  }

  private async performShutdown(exitCode: number): Promise<void> {
    const timeoutMs = Math.max(1, this.options.shutdownTimeoutMs ?? 8000);
    const forceTimeoutMs = Math.max(1, this.options.forceShutdownTimeoutMs ?? 3000);
    const logger = this.options.logger;
    this.emitState({
      ...this.state,
      phase: 'stopping',
      ready: false,
      updatedAt: this.nowIso(),
    });

    const startedAt = Date.now();
    const pendingSteps = new Set<string>();
    const inflight = new Set<Promise<unknown>>();
    let cleanupIncomplete = false;
    // No started control-plane server means there is nothing to close; once a server was
    // started, shutdown is only clean if its close() was actually invoked and resolved.
    let serverCloseSucceeded = this.runtime === undefined;
    const remainingGraceMs = (): number => Math.max(0, timeoutMs - (Date.now() - startedAt));

    const runStep = async (
      name: string,
      action: ((signal: AbortSignal) => void | Promise<void>) | undefined,
      budgetMs: number,
    ): Promise<'done' | 'failed' | 'timeout' | 'skipped'> => {
      if (action === undefined) return 'done';
      const budget = Math.max(0, Math.min(budgetMs, remainingGraceMs()));
      if (budget <= 0) {
        pendingSteps.add(name);
        cleanupIncomplete = true;
        logger?.warn?.(`[shutdown] skipped ${name}: graceful grace period exhausted`);
        return 'skipped';
      }
      pendingSteps.add(name);
      const controller = new AbortController();
      let timedOut = false;
      let stepTimer: ReturnType<typeof setTimeout> | undefined;
      let work: Promise<'done' | 'failed' | 'timeout'>;
      work = Promise.resolve()
        .then(() => action(controller.signal))
        .then(
          (): 'done' => {
            pendingSteps.delete(name);
            return 'done';
          },
          (error: unknown): 'failed' | 'timeout' => {
            if (timedOut || error instanceof ShutdownCancelTimeoutError) {
              cleanupIncomplete = true;
              if (!timedOut) {
                logger?.warn?.(`[shutdown] ${name} timed out: ${this.errorMessage(error)}`);
              }
              return 'timeout';
            }
            pendingSteps.delete(name);
            logger?.warn?.(`[shutdown] ${name} failed: ${this.errorMessage(error)}`);
            return 'failed';
          },
        )
        .finally(() => {
          inflight.delete(work);
        });
      inflight.add(work);
      const outcome = await Promise.race([
        work,
        new Promise<'timeout'>((resolveTimeout) => {
          stepTimer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            resolveTimeout('timeout');
          }, budget);
        }),
      ]);
      if (stepTimer !== undefined) clearTimeout(stepTimer);
      if (outcome === 'timeout') {
        cleanupIncomplete = true;
        if (timedOut) {
          logger?.warn?.(
            `[shutdown] ${name} did not finish within ${String(budget)}ms; will escalate to forced cleanup`,
          );
        }
      }
      return outcome;
    };

    // Earlier steps get small budgets so a hung step cannot prevent cancelling downloads or
    // calling control-plane close() inside the graceful window.
    const earlyStepBudgetMs = Math.max(1, Math.min(500, Math.floor(timeoutMs / 4)));
    let runtimeForShutdown: DesktopLifecycleRuntime<Config> | undefined;

    const cleanup = (async (): Promise<'done' | 'incomplete'> => {
      await runStep('stopNotifications', () => this.options.stopNotifications?.(), earlyStepBudgetMs);
      await runStep('destroyTray', () => this.options.destroyTray?.(), earlyStepBudgetMs);
      const startPromise = this.startPromise;
      if (startPromise !== undefined) {
        await runStep(
          'waitForStartup',
          () => startPromise.then(() => undefined, () => undefined),
          earlyStepBudgetMs,
        );
      }

      runtimeForShutdown = this.runtime;
      if (runtimeForShutdown !== undefined) {
        serverCloseSucceeded = false;
        if (this.options.hasActiveDownloads?.() ?? true) {
          let cancelOutcome = await runStep(
            'cancelDownloads',
            (signal) => {
              const cancel = this.options.cancelDownloads ?? defaultCancelDownloads;
              return cancel({
                controlPlaneUrl: runtimeForShutdown!.url,
                token: runtimeForShutdown!.token,
                timeoutMs: Math.max(1, remainingGraceMs()),
                signal,
                pollIntervalMs: Math.max(
                  1,
                  this.options.cancelPollIntervalMs ?? DEFAULT_CANCEL_POLL_INTERVAL_MS,
                ),
              });
            },
            timeoutMs,
          );
          if (cancelOutcome === 'failed') {
            // A failed cancellation (e.g. network error from an injected callback) is unknown,
            // not a green light to exit; verify install inactivity within the remaining budget.
            cancelOutcome = await runStep(
              'waitForInstallCleanup',
              (signal) => {
                const waitTimeoutMs = Math.max(1, remainingGraceMs());
                return waitForInstallInactive({
                  controlPlaneUrl: runtimeForShutdown!.url,
                  token: runtimeForShutdown!.token,
                  deadline: Date.now() + waitTimeoutMs,
                  pollIntervalMs: Math.max(
                    1,
                    this.options.cancelPollIntervalMs ?? DEFAULT_CANCEL_POLL_INTERVAL_MS,
                  ),
                  signal,
                });
              },
              timeoutMs,
            );
          }
          if (cancelOutcome !== 'done') {
            cleanupIncomplete = true;
            logger?.warn?.(
              '[shutdown] browser install cleanup did not settle within the graceful window; skipping graceful control-plane close and escalating to forced cleanup',
            );
            return 'incomplete';
          }
        }
        const closeOutcome = await runStep(
          'closeControlPlane',
          () =>
            Promise.resolve()
              .then(() => runtimeForShutdown!.server.close())
              .then(() => {
                serverCloseSucceeded = true;
              }),
          timeoutMs,
        );
        if (closeOutcome !== 'done') cleanupIncomplete = true;
        this.runtime = undefined;
      }
      return cleanupIncomplete ? 'incomplete' : 'done';
    })();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout('timeout'), timeoutMs);
    });
    const outcome = await Promise.race([cleanup, timeoutPromise]);
    if (timer !== undefined) clearTimeout(timer);

    let stoppedError: string | undefined;
    let cleanShutdownCompleted = outcome === 'done';
    if (outcome !== 'done') {
      const pendingSnapshot = [...pendingSteps];
      const pendingLabel = pendingSnapshot.length > 0 ? pendingSnapshot.join(', ') : 'unknown';
      const reasonLabel =
        outcome === 'timeout'
          ? `graceful shutdown exceeded ${String(timeoutMs)}ms`
          : 'graceful cleanup left pending steps';
      logger?.warn?.(
        `[shutdown] ${reasonLabel} (pending: ${pendingLabel}); starting bounded forced cleanup for up to ${String(forceTimeoutMs)}ms`,
      );
      const runtimeForForce = runtimeForShutdown ?? this.runtime;
      const forceStartedAt = Date.now();
      let forceSettled = false;
      let forceCleanupFailed = false;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      const forceWork = (async (): Promise<void> => {
        try {
          if (this.options.forceCleanup !== undefined) {
            await this.options.forceCleanup({
              runtime: runtimeForForce,
              pendingSteps: pendingSnapshot,
            });
          } else if (runtimeForForce?.server.forceClose !== undefined) {
            await runtimeForForce.server.forceClose();
          }
        } catch (error: unknown) {
          forceCleanupFailed = true;
          logger?.warn?.(`[shutdown] forced cleanup failed: ${this.errorMessage(error)}`);
        }
        const remainingForce = Math.max(0, forceTimeoutMs - (Date.now() - forceStartedAt));
        if (remainingForce <= 0) return;
        const allSettled = async (): Promise<void> => {
          while (inflight.size > 0) {
            await Promise.allSettled([...inflight]);
          }
        };
        forceSettled = await Promise.race([
          allSettled().then(
            () => true,
            () => false,
          ),
          new Promise<boolean>((resolveTimeout) => {
            settleTimer = setTimeout(() => resolveTimeout(false), remainingForce);
          }),
        ]);
        if (settleTimer !== undefined) clearTimeout(settleTimer);
      })();

      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        forceWork,
        new Promise<void>((resolveTimeout) => {
          forceTimer = setTimeout(resolveTimeout, forceTimeoutMs);
        }),
      ]);
      if (forceTimer !== undefined) clearTimeout(forceTimer);
      if (!forceSettled && settleTimer !== undefined) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
      }
      cleanShutdownCompleted = forceSettled && !forceCleanupFailed && serverCloseSucceeded;
      if (!forceSettled) {
        const stillPending = [...pendingSteps];
        logger?.error?.(
          `[shutdown] forced cleanup did not finish within ${String(forceTimeoutMs)}ms (pending: ${stillPending.length > 0 ? stillPending.join(', ') : pendingLabel}); exiting with code ${String(exitCode)}`,
        );
        stoppedError = `强制退出：以下清理步骤未在时限内完成：${stillPending.length > 0 ? stillPending.join(', ') : pendingLabel}`;
      } else {
        logger?.info?.('[shutdown] cleanup completed during forced cleanup window');
        stoppedError = '优雅退出超时，已通过有界强制收尾完成清理';
      }
      this.runtime = undefined;
    }

    cleanShutdownCompleted = cleanShutdownCompleted && serverCloseSucceeded;

    this.emitState({
      phase: 'stopped',
      ready: false,
      dataDir: this.options.paths.dataDir,
      ...(stoppedError === undefined ? {} : { error: stoppedError }),
      updatedAt: this.nowIso(),
    });

    try {
      this.options.exitApp?.(exitCode, { cleanShutdownCompleted });
    } catch (error: unknown) {
      logger?.warn?.(`exitApp failed: ${this.errorMessage(error)}`);
    }
  }
}
