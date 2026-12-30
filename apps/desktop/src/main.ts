import {
  BrowserWindow,
  Menu,
  Notification,
  app,
  autoUpdater as nativeAutoUpdater,
  clipboard,
  dialog,
  ipcMain,
  session,
  shell,
} from 'electron';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { execFile } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  DesktopBackupResult,
  DesktopBridgeApi,
  DesktopPrefs,
  DesktopSystemInfo,
  DesktopUpdateCheckResult,
} from '@secondloop/core';
import { exportLocalBackup, defaultBackupFileName } from './backup.js';
import { buildDiagnosticsText } from './diagnostics.js';
import {
  DesktopLifecycle,
  type LifecycleServerConfig,
  type StartedServerHandle,
  type DesktopLifecycleRuntime,
} from './lifecycle.js';
import { PendingApprovalNotifier } from './notifications.js';
import {
  formatOsLabel,
  resolveDesktopAppVersion,
  resolveDesktopRuntimePaths,
  shouldQuitOnWindowClose,
  type DesktopRuntimePaths,
} from './paths.js';
import { PrefsStore } from './prefs-store.js';
import {
  decideNavigation,
  decideWindowOpen,
  isSafeExternalUrl,
  isTrustedIpcSender,
  type IpcSenderIdentity,
  type NavigationDecision,
} from './security.js';
import { createDesktopTray, type DesktopTrayController } from './tray.js';
import {
  UPDATE_CHECK_UNCONFIGURED_MESSAGE,
  UPDATE_INSTALL_UNAVAILABLE_MESSAGE,
  createDesktopQuitHandoffCoordinator,
  createDesktopUpdater,
  createRealAutoUpdaterAdapter,
  type DesktopQuitHandoffCoordinator,
  type DesktopUpdater,
  type DesktopUpdaterStatusSnapshot,
} from './updater.js';

const IPC_CHANNELS = {
  getSystemInfo: 'secondloop:desktop:getSystemInfo',
  openDataDir: 'secondloop:desktop:openDataDir',
  copyDiagnostics: 'secondloop:desktop:copyDiagnostics',
  getPrefs: 'secondloop:desktop:getPrefs',
  updatePrefs: 'secondloop:desktop:updatePrefs',
  exportLocalBackup: 'secondloop:desktop:exportLocalBackup',
  checkForUpdates: 'secondloop:desktop:checkForUpdates',
  downloadUpdate: 'secondloop:desktop:downloadUpdate',
  installUpdate: 'secondloop:desktop:installUpdate',
  updateStatus: 'secondloop:desktop:updateStatus',
  getUpdateStatus: 'secondloop:desktop:getUpdateStatus',
  showMainWindow: 'secondloop:desktop:showMainWindow',
} as const;

interface StartedControlPlaneLike extends StartedServerHandle {
  server?: {
    closeAllConnections?: () => void;
  };
}

interface ServerModuleLike {
  createDesktopConfig(options: unknown): Promise<LifecycleServerConfig>;
  startControlPlaneServer(options: {
    config: LifecycleServerConfig;
    handleSignals?: boolean;
  }): Promise<StartedControlPlaneLike>;
}

const RECENT_LOG_LIMIT = 200;
const recentLogs: string[] = [];
let logFilePath: string | undefined;

function nowIso(): string {
  return new Date().toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logLine(level: 'info' | 'warn' | 'error', message: string): void {
  const line = `${nowIso()} [${level}] ${message}`;
  recentLogs.push(line);
  if (recentLogs.length > RECENT_LOG_LIMIT) {
    recentLogs.splice(0, recentLogs.length - RECENT_LOG_LIMIT);
  }
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
  if (logFilePath !== undefined) {
    try {
      appendFileSync(logFilePath, `${line}\n`, 'utf8');
    } catch {
      // Logging must never crash the shell.
    }
  }
}

const SMOKE_TEST_REPORT_ENV = 'SECONDLOOP_SMOKE_TEST_REPORT';
const ISOLATED_USER_DATA_ENV = 'SECONDLOOP_DESKTOP_USER_DATA_DIR';

function isolatedUserDataOverrideDir(): string | undefined {
  const raw = process.env[ISOLATED_USER_DATA_ENV];
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  return resolve(raw.trim());
}

function pathExistsIncludingSymlink(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

interface DesktopSmokeTestReport {
  ok: boolean;
  pid: number;
  isPackaged: boolean;
  appVersion: string;
  platform: string;
  arch: string;
  electronVersion: string;
  nodeVersion: string;
  controlPlaneUrl: string;
  dataDir: string;
  resourcesPath: string;
  paths: {
    migrationsDir: string;
    webRoot: string;
    runnerEntryPath: string;
    serverBundlePath: string;
    preloadPath: string;
  };
  healthzStatus: number | null;
  webRootStatus: number | null;
  webRootHasToken: boolean;
  secretKeyExists: boolean;
  databaseDirExists: boolean;
  harnessExists: boolean;
  error?: string;
  completedAt: string;
}

function smokeTestReportPath(): string | undefined {
  // The smoke hook is valid only with an isolated userData directory, the exact opt-in
  // value "1", and a fixed report filename inside that directory (no arbitrary paths).
  const overrideDir = isolatedUserDataOverrideDir();
  if (overrideDir === undefined) return undefined;
  if (process.env[SMOKE_TEST_REPORT_ENV] !== '1') return undefined;
  const reportPath = join(overrideDir, 'smoke-report.json');
  if (pathExistsIncludingSymlink(reportPath)) return undefined;
  return reportPath;
}

function writeSmokeTestReportExclusive(filePath: string, payload: unknown): void {
  // Parent directory is the isolated userData directory created at startup; never create
  // arbitrary parent directories here.
  const fd = openSync(
    filePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    0o600,
  );
  try {
    writeSync(fd, Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function htmlHasInjectedOperatorToken(html: string, expectedToken: string): boolean {
  if (expectedToken.length === 0) return false;
  const marker = 'globalThis.__SECONDLOOP_TOKEN__=';
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) return false;
  const rest = html.slice(markerIndex + marker.length);
  const match = /^("(?:\\.|[^"\\])*");/u.exec(rest);
  if (match === null) return false;
  try {
    return JSON.parse(match[1] as string) === expectedToken;
  } catch {
    return false;
  }
}

async function runSmokeTestAndExit(
  runtime: DesktopLifecycleRuntime,
  paths: DesktopRuntimePaths,
  reportPath: string,
): Promise<void> {
  const report: DesktopSmokeTestReport = {
    ok: false,
    pid: process.pid,
    isPackaged: app.isPackaged,
    appVersion: resolveDesktopAppVersion({
      isPackaged: app.isPackaged,
      runtimeAppVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      appPath: paths.appPath,
    }),
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron ?? '',
    nodeVersion: process.versions.node,
    controlPlaneUrl: runtime.url,
    dataDir: paths.dataDir,
    resourcesPath: paths.resourcesPath,
    paths: {
      migrationsDir: paths.migrationsDir,
      webRoot: paths.webRoot,
      runnerEntryPath: paths.runnerEntryPath,
      serverBundlePath: paths.serverBundlePath,
      preloadPath: paths.preloadPath,
    },
    healthzStatus: null,
    webRootStatus: null,
    webRootHasToken: false,
    secretKeyExists: false,
    databaseDirExists: false,
    harnessExists: false,
    completedAt: '',
  };
  try {
    const healthResponse = await fetch(`${runtime.url}/healthz`);
    report.healthzStatus = healthResponse.status;
    const webResponse = await fetch(`${runtime.url}/`);
    report.webRootStatus = webResponse.status;
    const html = await webResponse.text();
    // Validate the exact injected assignment against runtime.token without ever logging or
    // persisting the token value itself.
    report.webRootHasToken = htmlHasInjectedOperatorToken(html, runtime.token);
    report.secretKeyExists = existsSync(join(paths.dataDir, 'secret.key'));
    report.databaseDirExists = existsSync(join(paths.dataDir, 'database'));
    report.harnessExists = existsSync(paths.runnerEntryPath);
    const failures: string[] = [];
    if (report.healthzStatus !== 200) {
      failures.push(`healthzStatus=${String(report.healthzStatus)}`);
    }
    if (report.webRootStatus !== 200) {
      failures.push(`webRootStatus=${String(report.webRootStatus)}`);
    }
    if (!report.webRootHasToken) failures.push('webRootHasToken=false');
    if (!report.secretKeyExists) failures.push('secretKeyExists=false');
    if (!report.databaseDirExists) failures.push('databaseDirExists=false');
    if (!report.harnessExists) failures.push('harnessExists=false');
    report.ok = failures.length === 0;
    if (!report.ok) report.error = `smoke checks failed: ${failures.join(', ')}`;
  } catch (error: unknown) {
    report.ok = false;
    report.error = errorMessage(error);
  }
  report.completedAt = new Date().toISOString();
  let exitCode = report.ok ? 0 : 1;
  try {
    writeSmokeTestReportExclusive(reportPath, report);
  } catch (error: unknown) {
    logLine('error', `failed to write smoke test report: ${errorMessage(error)}`);
    exitCode = 1;
  }
  logLine('info', `smoke test ${report.ok ? 'passed' : 'failed'} (report=${reportPath})`);
  void requestShutdown(exitCode === 0 ? 'smoke-test' : 'smoke-test-failed', exitCode);
}

let runtimePaths: DesktopRuntimePaths | undefined;
let prefsStore: PrefsStore | undefined;
let updater: DesktopUpdater | undefined;
let lifecycle: DesktopLifecycle | undefined;
let mainWindow: BrowserWindow | undefined;
let trayController: DesktopTrayController | undefined;
let notifier: PendingApprovalNotifier | undefined;
let serverModulePromise: Promise<ServerModuleLike> | undefined;
let ipcHandlersRegistered = false;
let downloadListenersAttached = false;
let quittingAllowed = false;
let windowsInstallShutdownArmed = false;
let fatalPostShutdownInstallExit = false;
let quitHandoffCoordinator: DesktopQuitHandoffCoordinator | undefined;
const activeDownloads = new Set<unknown>();

function resetInstallQuitFlag(): void {
  windowsInstallShutdownArmed = false;
  // Never leave a quit bypass armed after an install failure: an ordinary quit must still
  // run lifecycle.shutdown() through before-quit.
  quittingAllowed = false;
}

function exitAfterPostShutdownInstallFailure(): void {
  if (fatalPostShutdownInstallExit) return;
  fatalPostShutdownInstallExit = true;
  // The control plane/database/child processes are already gone at this point; never leave a
  // zombie window without a backend if NSIS fails to start.
  logLine('error', 'update installer failed after shutdown; exiting with code 1');
  resetInstallQuitFlag();
  updater?.dispose();
  app.exit(1);
}

function requestInstallShutdown(): Promise<void> {
  if (lifecycle === undefined) {
    windowsInstallShutdownArmed = false;
    return Promise.reject(new Error('desktop lifecycle is unavailable'));
  }
  windowsInstallShutdownArmed = true;
  logLine('info', 'shutdown requested (install-update)');
  return lifecycle.shutdown(0);
}

function getQuitHandoffCoordinator(): DesktopQuitHandoffCoordinator {
  if (quitHandoffCoordinator !== undefined) return quitHandoffCoordinator;
  quitHandoffCoordinator = createDesktopQuitHandoffCoordinator({
    platform: process.platform,
    isNativeQuitHandoffArmed: () => updater?.isNativeQuitHandoffArmed() === true,
    isInstalling: () => updater?.isInstalling() === true,
    onNativeQuitHandoff: (listener) =>
      updater?.onNativeQuitHandoff(listener) ?? (() => undefined),
    onInstallAborted: (listener) =>
      updater?.onInstallAborted(listener) ?? (() => undefined),
    resumeNativeQuit: () => {
      quittingAllowed = true;
      app.quit();
    },
    exitWithoutHandoff: (code) => {
      resetInstallQuitFlag();
      updater?.dispose();
      quittingAllowed = true;
      app.exit(code);
    },
    timeoutMs: 15_000,
  });
  return quitHandoffCoordinator;
}

function createMainWindow(): BrowserWindow {
  if (mainWindow !== undefined && !mainWindow.isDestroyed()) return mainWindow;
  const paths = runtimePaths;
  if (paths === undefined) throw new Error('desktop runtime paths are not initialized');
  const isMac = process.platform === 'darwin';
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    backgroundColor: '#0d1117',
    title: 'SecondLoop',
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 12 },
        }
      : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      preload: paths.preloadPath,
    },
  });
  mainWindow = window;
  window.once('ready-to-show', () => {
    if (!window.isDestroyed()) window.show();
  });
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = undefined;
  });
  window.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  window.webContents.setWindowOpenHandler((details) => {
    const origin = lifecycle?.getOrigin();
    if (origin === undefined) return { action: 'deny' };
    const decision = decideWindowOpen(details.url, origin);
    if (decision.action === 'allow-child') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1024,
          height: 760,
          autoHideMenuBar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
            preload: undefined,
          },
        },
      };
    }
    if (decision.action === 'open-external') {
      void openExternalSafe(decision.url);
    }
    return { action: 'deny' };
  });
  window.webContents.on('did-create-window', (childWindow) => {
    attachChildWindowSecurity(childWindow);
  });
  window.webContents.on('will-navigate', (event, url) => {
    handleMainNavigation(event, url);
  });
  window.webContents.on('will-redirect', (event, url) => {
    handleMainNavigation(event, url);
  });
  return window;
}

function handleMainNavigation(event: { preventDefault(): void }, url: string): void {
  const origin = lifecycle?.getOrigin();
  if (origin === undefined) {
    if (url.startsWith('data:text/html') || url === 'about:blank') return;
    event.preventDefault();
    return;
  }
  const decision: NavigationDecision = decideNavigation(url, origin);
  if (decision.action === 'allow') return;
  event.preventDefault();
  if (decision.action === 'open-external') {
    void openExternalSafe(decision.url);
  }
}

function attachChildWindowSecurity(childWindow: BrowserWindow): void {
  childWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  const guardChildNavigation = (event: { preventDefault(): void }, url: string): void => {
    if (!isSafeExternalUrl(url)) {
      event.preventDefault();
      return;
    }
    // OAuth popups may navigate across identity-provider pages and back to localhost redirects.
    const origin = lifecycle?.getOrigin();
    if (origin !== undefined && decideNavigation(url, origin).action === 'deny') {
      event.preventDefault();
    }
  };
  childWindow.webContents.on('will-navigate', (event, url) => {
    guardChildNavigation(event, url);
  });
  childWindow.webContents.on('will-redirect', (event, url) => {
    guardChildNavigation(event, url);
  });
  childWindow.webContents.setWindowOpenHandler((details) => {
    const origin = lifecycle?.getOrigin();
    if (origin === undefined) return { action: 'deny' };
    const decision = decideWindowOpen(details.url, origin);
    if (decision.action === 'allow-child' || decision.action === 'open-external') {
      if (decision.action === 'open-external') void openExternalSafe(decision.url);
      // Child windows never spawn further privileged child windows.
      return { action: 'deny' };
    }
    return { action: 'deny' };
  });
}

async function openExternalSafe(url: string): Promise<void> {
  if (!isSafeExternalUrl(url)) return;
  try {
    await shell.openExternal(url);
  } catch (error: unknown) {
    logLine('warn', `openExternal failed: ${errorMessage(error)}`);
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function buildErrorPageHtml(title: string, detail: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  html, body { height: 100%; margin: 0; background: #0d1117; color: #e6edf3;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 720px; margin: 0 auto; padding: 96px 32px; }
  h1 { font-size: 24px; margin: 0 0 16px; }
  pre { white-space: pre-wrap; word-break: break-word; background: #161b22; border: 1px solid #30363d;
    border-radius: 12px; padding: 20px; line-height: 1.7; font-size: 14px; }
  p { color: #8b949e; line-height: 1.7; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(title)}</h1>
  <pre>${escapeHtml(detail)}</pre>
  <p>修复后请重新启动 SecondLoop。数据目录与现有文件不会因此被删除。</p>
</main>
</body>
</html>`;
}

async function loadErrorPage(title: string, detail: string): Promise<BrowserWindow> {
  const window = createMainWindow();
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(buildErrorPageHtml(title, detail))}`;
  try {
    await window.loadURL(dataUrl);
  } catch (error: unknown) {
    logLine('warn', `failed to load error page: ${errorMessage(error)}`);
  }
  if (!window.isDestroyed()) window.show();
  return window;
}

async function loadMainWindow(url: string): Promise<void> {
  const window = createMainWindow();
  try {
    await window.loadURL(url);
  } catch (error: unknown) {
    logLine('error', `failed to load ${url}: ${errorMessage(error)}`);
    await loadErrorPage('无法加载 SecondLoop 界面', errorMessage(error));
  }
}

function showMainWindow(): void {
  if (mainWindow !== undefined && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    try {
      app.focus({ steal: true });
    } catch {
      // ignore platform focus restrictions
    }
    return;
  }
  const runtime = lifecycle?.getRuntime();
  if (runtime !== undefined) {
    void loadMainWindow(runtime.url).then(() => showMainWindow());
  } else if (runtimePaths !== undefined) {
    void loadErrorPage(
      'SecondLoop 尚未就绪',
      '本地服务还未启动完成。请稍候再试，或重新启动应用。',
    );
  }
}

function setupApplicationMenu(): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function loadServerModule(): Promise<ServerModuleLike> {
  const paths = runtimePaths;
  if (paths === undefined) throw new Error('desktop runtime paths are not initialized');
  if (serverModulePromise !== undefined) return serverModulePromise;
  const candidates = [
    paths.serverBundlePath,
    join(paths.resourcesPath, 'apps', 'selfhost-server', 'dist', 'server.js'),
  ];
  const bundlePath = candidates.find((candidate) => existsSync(candidate));
  if (bundlePath === undefined) {
    throw new Error(
      `找不到 Control Plane 构建产物：${paths.serverBundlePath}。请先运行 pnpm --filter @secondloop/selfhost-server run build。`,
    );
  }
  serverModulePromise = import(pathToFileURL(bundlePath).href)
    .then((loaded: unknown) => {
      const moduleRecord = loaded as Partial<ServerModuleLike>;
      if (
        typeof moduleRecord.createDesktopConfig !== 'function' ||
        typeof moduleRecord.startControlPlaneServer !== 'function'
      ) {
        throw new Error(`Control Plane 模块缺少所需导出：${bundlePath}`);
      }
      return moduleRecord as ServerModuleLike;
    })
    .catch((error: unknown) => {
      serverModulePromise = undefined;
      throw error;
    });
  return serverModulePromise;
}

function collectSystemInfo(): DesktopSystemInfo {
  const paths = runtimePaths;
  return {
    platform: process.platform,
    arch: process.arch,
    osLabel: formatOsLabel(process.platform, process.arch),
    appVersion: resolveDesktopAppVersion({
      isPackaged: app.isPackaged,
      runtimeAppVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      appPath: paths?.appPath ?? app.getAppPath(),
    }),
    electronVersion: process.versions.electron ?? '',
    nodeVersion: process.versions.node,
    userDataDir: paths?.dataDir ?? '',
    controlPlaneUrl: lifecycle?.getRuntime()?.url ?? '',
    isPackaged: app.isPackaged,
  };
}

async function openDataDirectory(): Promise<{ ok: boolean; error?: string }> {
  const paths = runtimePaths;
  if (paths === undefined) return { ok: false, error: '数据目录尚未初始化' };
  try {
    mkdirSync(paths.dataDir, { recursive: true });
    const result = await shell.openPath(paths.dataDir);
    if (result !== '') return { ok: false, error: result };
    return { ok: true };
  } catch (error: unknown) {
    return { ok: false, error: errorMessage(error) };
  }
}

function handleCopyDiagnostics(extraText?: string): { ok: boolean; text?: string; error?: string } {
  try {
    const text = buildDiagnosticsText({
      systemInfo: collectSystemInfo(),
      startup: lifecycle?.getState() ?? null,
      recentLogs: recentLogs.slice(-80),
      ...(typeof extraText === 'string' && extraText.trim() !== '' ? { extraText } : {}),
    });
    clipboard.writeText(text);
    return { ok: true, text };
  } catch (error: unknown) {
    return { ok: false, error: errorMessage(error) };
  }
}

function getPrefs(): DesktopPrefs {
  if (prefsStore === undefined) {
    return {
      trustedLocalScriptsAccepted: false,
      trustedAcceptedAt: null,
      autoCheckUpdates: true,
      lastUpdateCheckAt: null,
      lastUpdateStatus: null,
      lastUpdateMessage: null,
    };
  }
  return prefsStore.get();
}

function updatePrefs(patch: unknown): DesktopPrefs {
  if (prefsStore === undefined) return getPrefs();
  if (typeof patch !== 'object' || patch === null) return prefsStore.get();
  const record = patch as Record<string, unknown>;
  const picked: Partial<DesktopPrefs> = {};
  if (typeof record['trustedLocalScriptsAccepted'] === 'boolean') {
    picked.trustedLocalScriptsAccepted = record['trustedLocalScriptsAccepted'];
  }
  if (typeof record['autoCheckUpdates'] === 'boolean') {
    picked.autoCheckUpdates = record['autoCheckUpdates'];
  }
  return prefsStore.update(picked);
}

async function handleExportLocalBackup(): Promise<DesktopBackupResult> {
  const paths = runtimePaths;
  if (paths === undefined) return { ok: false, error: '数据目录尚未初始化' };
  let defaultDir: string;
  try {
    defaultDir = app.getPath('documents');
  } catch {
    defaultDir = paths.dataDir;
  }
  const defaultPath = join(defaultDir, defaultBackupFileName(new Date()));
  try {
    return await exportLocalBackup({
      dataDir: paths.dataDir,
      prefsPath: paths.prefsPath,
      defaultPath,
      showSaveDialog: (options) => {
        if (mainWindow !== undefined && !mainWindow.isDestroyed()) {
          return dialog.showSaveDialog(mainWindow, options);
        }
        return dialog.showSaveDialog(options);
      },
    });
  } catch (error: unknown) {
    return { ok: false, error: errorMessage(error) };
  }
}

function pushUpdateStatus(status: DesktopUpdaterStatusSnapshot): void {
  if (mainWindow === undefined || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send(IPC_CHANNELS.updateStatus, status);
  } catch (error: unknown) {
    logLine('warn', `failed to push update status: ${errorMessage(error)}`);
  }
}

function currentUpdateStatus(): DesktopUpdaterStatusSnapshot {
  if (updater !== undefined) return updater.getState();
  return {
    status: 'idle',
    message: '尚未检查更新。',
    checkedAt: nowIso(),
  };
}

async function handleCheckForUpdates(): Promise<DesktopUpdateCheckResult> {
  if (updater !== undefined) return await updater.checkForUpdates();
  return {
    status: 'unconfigured',
    message: UPDATE_CHECK_UNCONFIGURED_MESSAGE,
    checkedAt: nowIso(),
  };
}

async function handleDownloadUpdate(): Promise<DesktopUpdateCheckResult> {
  if (updater !== undefined) return await updater.downloadUpdate();
  return {
    status: 'unconfigured',
    message: UPDATE_CHECK_UNCONFIGURED_MESSAGE,
    checkedAt: nowIso(),
  };
}

async function handleInstallUpdate(): Promise<{ ok: boolean; message?: string }> {
  if (updater !== undefined) return await updater.installUpdate();
  return { ok: false, message: UPDATE_INSTALL_UNAVAILABLE_MESSAGE };
}

function assertTrustedIpcSender(event: IpcMainInvokeEvent, channel: string): void {
  const origin = lifecycle?.getOrigin();
  if (origin === undefined) {
    throw new Error('control plane is not ready');
  }
  let identity: IpcSenderIdentity;
  try {
    const sender = event.sender;
    const frame = event.senderFrame;
    const mainFrame = sender.mainFrame;
    const senderUrl = sender.getURL();
    const frameUrl = frame === null || frame === undefined ? undefined : frame.url;
    const win = mainWindow;
    identity = {
      isMainWebContents: win !== undefined && !win.isDestroyed() && sender === win.webContents,
      isMainFrame:
        frame !== null &&
        frame !== undefined &&
        mainFrame !== null &&
        mainFrame !== undefined &&
        frame === mainFrame,
      ...(typeof frameUrl === 'string' ? { frameUrl } : {}),
      ...(typeof senderUrl === 'string' ? { senderUrl } : {}),
    };
  } catch {
    logLine('warn', `rejected IPC call on ${channel}: sender identity unavailable`);
    throw new Error('forbidden IPC sender');
  }
  if (!isTrustedIpcSender(identity, origin)) {
    logLine('warn', `rejected IPC call on ${channel} from untrusted sender`);
    throw new Error('forbidden IPC sender');
  }
}

function execFileText(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolvePromise(String(stdout));
      },
    );
  });
}

function collectDescendantPids(
  rows: readonly { pid: number; ppid: number }[],
  rootPid: number,
): number[] {
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    const list = childrenByParent.get(row.ppid) ?? [];
    list.push(row.pid);
    childrenByParent.set(row.ppid, list);
  }
  const result: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const parent = queue.shift() as number;
    for (const child of childrenByParent.get(parent) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        result.push(child);
        queue.push(child);
      }
    }
  }
  return result;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function terminateOwnedChildProcessTree(): Promise<void> {
  const rootPid = process.pid;
  if (process.platform === 'win32') {
    try {
      const stdout = await execFileText(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress',
        ],
        1200,
      );
      const parsed: unknown = JSON.parse(stdout.trim() === '' ? '[]' : stdout);
      const rawRows = Array.isArray(parsed) ? parsed : parsed === null ? [] : [parsed];
      const rows = rawRows.flatMap((row): { pid: number; ppid: number }[] => {
        if (typeof row !== 'object' || row === null) return [];
        const record = row as Record<string, unknown>;
        const pid = Number(record['ProcessId']);
        const ppid = Number(record['ParentProcessId']);
        return Number.isInteger(pid) && Number.isInteger(ppid) ? [{ pid, ppid }] : [];
      });
      const pids = collectDescendantPids(rows, rootPid);
      if (pids.length === 0) return;
      await execFileText(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Stop-Process -Id ${pids.join(',')} -Force -ErrorAction SilentlyContinue`,
        ],
        1000,
      );
      logLine('warn', `forced cleanup terminated ${String(pids.length)} owned child process(es)`);
    } catch (error: unknown) {
      logLine('warn', `forced cleanup could not enumerate Windows child processes: ${errorMessage(error)}`);
    }
    return;
  }

  try {
    const stdout = await execFileText('ps', ['-eo', 'pid=,ppid='], 800);
    const rows = stdout
      .split(/\r?\n/u)
      .flatMap((line): { pid: number; ppid: number }[] => {
        const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
        return match === null
          ? []
          : [{ pid: Number(match[1]), ppid: Number(match[2]) }];
      });
    const pids = collectDescendantPids(rows, rootPid);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
    await delay(200);
    let remaining = 0;
    for (const pid of pids) {
      try {
        process.kill(pid, 0);
        remaining += 1;
        process.kill(pid, 'SIGKILL');
      } catch {
        // exited after SIGTERM
      }
    }
    if (remaining > 0) await delay(150);
    logLine(
      'warn',
      `forced cleanup signaled ${String(pids.length)} owned child process(es)`,
    );
  } catch (error: unknown) {
    logLine('warn', `forced cleanup could not terminate child processes: ${errorMessage(error)}`);
  }
}

function registerIpcHandlers(): void {
  if (ipcHandlersRegistered) return;
  ipcHandlersRegistered = true;

  const handleTrusted = (
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ): void => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      assertTrustedIpcSender(event, channel);
      return await handler(event, ...args);
    });
  };

  handleTrusted(IPC_CHANNELS.getSystemInfo, () => collectSystemInfo());
  handleTrusted(IPC_CHANNELS.openDataDir, () => openDataDirectory());
  handleTrusted(IPC_CHANNELS.copyDiagnostics, (_event, extraText) =>
    handleCopyDiagnostics(typeof extraText === 'string' ? extraText : undefined),
  );
  handleTrusted(IPC_CHANNELS.getPrefs, () => getPrefs());
  handleTrusted(IPC_CHANNELS.updatePrefs, (_event, patch) => updatePrefs(patch));
  handleTrusted(IPC_CHANNELS.exportLocalBackup, () => handleExportLocalBackup());
  handleTrusted(IPC_CHANNELS.checkForUpdates, () => handleCheckForUpdates());
  handleTrusted(IPC_CHANNELS.downloadUpdate, () => handleDownloadUpdate());
  handleTrusted(IPC_CHANNELS.installUpdate, () => handleInstallUpdate());
  handleTrusted(IPC_CHANNELS.getUpdateStatus, () => currentUpdateStatus());
  handleTrusted(IPC_CHANNELS.showMainWindow, () => {
    showMainWindow();
  });
}

function showNativeNotification(
  title: string,
  body: string,
  onClick?: () => void,
): void {
  try {
    if (!Notification.isSupported()) {
      logLine('info', `notification skipped (unsupported): ${title}`);
      return;
    }
    const notification = new Notification({ title, body });
    if (onClick !== undefined) {
      notification.on('click', () => {
        try {
          onClick();
        } catch (error: unknown) {
          logLine('warn', `notification click failed: ${errorMessage(error)}`);
        }
      });
    }
    notification.show();
  } catch (error: unknown) {
    logLine('warn', `failed to show native notification: ${errorMessage(error)}`);
  }
}

function setupNotifications(runtime: DesktopLifecycleRuntime): void {
  const token = runtime.token;
  if (token.trim() === '') {
    logLine('warn', 'operator token unavailable; pending-approval notifications disabled');
    return;
  }
  notifier = new PendingApprovalNotifier({
    controlPlaneUrl: runtime.url,
    token,
    intervalMs: 5000,
    notify: (notification) => {
      logLine('info', `new pending notification: ${notification.title}`);
      showNativeNotification(notification.title, notification.body, () => {
        showMainWindow();
      });
    },
    onError: (error) => {
      logLine('warn', `pending approvals poll failed: ${errorMessage(error)}`);
    },
  });
  notifier.start();
}

function setupTray(): void {
  if (trayController !== undefined) return;
  trayController = createDesktopTray({
    tooltip: 'SecondLoop',
    logger: (message) => logLine('warn', message),
    handlers: {
      showMainWindow: () => showMainWindow(),
      openDataDir: () => {
        void openDataDirectory().then((result) => {
          if (!result.ok) logLine('warn', `open data dir failed: ${result.error ?? 'unknown'}`);
        });
      },
      quit: () => {
        void requestShutdown('tray');
      },
    },
  });
}

function setupDownloadListeners(): void {
  if (downloadListenersAttached) return;
  downloadListenersAttached = true;
  session.defaultSession.on('will-download', (_event, item) => {
    activeDownloads.add(item);
    const filename = item.getFilename();
    logLine('info', `download started: ${filename}`);
    item.once('done', (_doneEvent, state) => {
      activeDownloads.delete(item);
      if (state === 'completed') {
        logLine('info', `download completed: ${filename}`);
        showNativeNotification('下载完成', `${filename} 已下载完成`);
      } else if (state === 'interrupted') {
        logLine('warn', `download failed: ${filename}`);
        showNativeNotification('下载失败', `${filename} 下载中断`);
      } else {
        logLine('info', `download ${state}: ${filename}`);
      }
    });
  });
}

async function requestShutdown(reason: string, exitCode = 0): Promise<void> {
  logLine('info', `shutdown requested (${reason})`);
  // Keep the updater's error listener attached through lifecycle.shutdown(); exitApp checks
  // live native handoff state / defers macOS exit while Squirrel is still checking.
  if (lifecycle === undefined) {
    resetInstallQuitFlag();
    updater?.dispose();
    quittingAllowed = true;
    app.exit(exitCode);
    return;
  }
  await lifecycle.shutdown(exitCode);
}

async function bootstrap(): Promise<void> {
  // The isolated userData override was already applied before requestSingleInstanceLock();
  // read it back here so all runtime paths agree with the Chromium/Electron profile.
  const baseUserData = app.getPath('userData');
  mkdirSync(baseUserData, { recursive: true });

  const devRepoRoot = app.isPackaged
    ? undefined
    : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const paths = resolveDesktopRuntimePaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    userDataDir: baseUserData,
    env: process.env,
    ...(devRepoRoot === undefined ? {} : { repoRoot: devRepoRoot }),
  });
  runtimePaths = paths;
  mkdirSync(paths.dataDir, { recursive: true });
  mkdirSync(paths.logsDir, { recursive: true });
  logFilePath = join(paths.logsDir, 'desktop.log');
  logLine('info', `desktop shell starting (packaged=${String(paths.isPackaged)})`);

  prefsStore = new PrefsStore(paths.prefsPath);
  prefsStore.ensure();
  setupApplicationMenu();

  lifecycle = new DesktopLifecycle({
    paths,
    createConfig: async (options) => {
      const serverModule = await loadServerModule();
      return await serverModule.createDesktopConfig(options);
    },
    startServer: async ({ config }) => {
      const serverModule = await loadServerModule();
      const started = await serverModule.startControlPlaneServer({
        config,
        handleSignals: false,
      });
      return {
        url: started.url,
        port: started.port,
        ...(started.host === undefined ? {} : { host: started.host }),
        close: () => started.close(),
        forceClose: () => {
          try {
            started.server?.closeAllConnections?.();
          } catch {
            // best-effort forced listener cleanup
          }
        },
      };
    },
    onStateChange: (state) => {
      logLine(
        'info',
        `startup phase=${state.phase}${state.port === undefined ? '' : ` port=${String(state.port)}`}${state.error === undefined ? '' : ` error=${state.error}`}`,
      );
    },
    onStarted: async (runtime) => {
      logLine('info', `control plane ready at ${runtime.url}`);
      setupDownloadListeners();
      registerIpcHandlers();
      const smokeReportPath = smokeTestReportPath();
      const smokeMode = smokeReportPath !== undefined;
      try {
        const autoUpdater = await createRealAutoUpdaterAdapter();
        updater = createDesktopUpdater({
          autoUpdater,
          nativeAutoUpdater,
          platform: process.platform,
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          ...(prefsStore === undefined ? {} : { prefs: prefsStore }),
          logger: {
            info: (message) => logLine('info', message),
            warn: (message) => logLine('warn', message),
          },
          onStatusChanged: pushUpdateStatus,
          // Do not arm any quit bypass here: before-quit must always run lifecycle.shutdown()
          // first. On install failure the updater clears the shell handoff flag.
          resetInstallQuitFlag,
          requestShutdownForInstall: requestInstallShutdown,
          onPostShutdownInstallFailed: () => exitAfterPostShutdownInstallFailure(),
          smokeTest: smokeMode,
        });
      } catch (error: unknown) {
        updater = undefined;
        logLine('warn', `failed to initialize updater: ${errorMessage(error)}`);
      }
      if (smokeMode) {
        void runSmokeTestAndExit(runtime, paths, smokeReportPath);
        return;
      }
      setupNotifications(runtime);
      setupTray();
      await loadMainWindow(runtime.url);
      updater?.startStartupCheck();
    },
    stopNotifications: () => {
      notifier?.stop();
      notifier = undefined;
    },
    destroyTray: () => {
      trayController?.destroy();
      trayController = undefined;
    },
    // The embedded browser installer is server-owned; always request cancellation on shutdown
    // and wait for install cleanup within the graceful window before closing the control plane
    // (the endpoint is idempotent). Timeout escalates to forceCleanup below.
    hasActiveDownloads: () => true,
    forceCleanup: async (context) => {
      logLine('warn', 'graceful shutdown timed out: forcing listener close and terminating child processes');
      try {
        await context.runtime?.server.forceClose?.();
      } catch (error: unknown) {
        logLine('warn', `forced listener close failed: ${errorMessage(error)}`);
      }
      for (const item of activeDownloads) {
        try {
          (item as { cancel?: () => void }).cancel?.();
        } catch {
          // best-effort download cancel
        }
      }
      activeDownloads.clear();
      await terminateOwnedChildProcessTree();
    },
    forceShutdownTimeoutMs: 3000,
    exitApp: (exitCode, outcome) => {
      const updateState = updater?.getState();
      if (windowsInstallShutdownArmed) {
        const canCommit =
          outcome?.cleanShutdownCompleted === true &&
          updater !== undefined &&
          updater.isInstalling() &&
          updateState?.status !== 'error';
        if (canCommit && updater !== undefined) {
          // Lifecycle cleanup (graceful or bounded forced cleanup) completed cleanly. Only
          // now launch NSIS; quittingAllowed lets BaseUpdater's setImmediate app.quit() pass
          // the second before-quit.
          quittingAllowed = true;
          const result = updater.commitInstallAfterShutdown();
          if (!result.ok) {
            exitAfterPostShutdownInstallFailure();
          }
          return;
        }
        logLine('warn', 'shutdown did not complete cleanly; aborting NSIS update install');
        resetInstallQuitFlag();
        updater?.dispose();
        quittingAllowed = true;
        app.exit(exitCode);
        return;
      }
      // Non-Windows exits: the coordinator checks live native handoff state, and on macOS
      // defers exit while the native Squirrel check is still in flight.
      getQuitHandoffCoordinator().handleExit(exitCode);
    },
    logger: {
      info: (message) => logLine('info', message),
      warn: (message) => logLine('warn', message),
      error: (message) => logLine('error', message),
    },
  });

  try {
    await lifecycle.start();
  } catch (error: unknown) {
    notifier?.stop();
    notifier = undefined;
    trayController?.destroy();
    trayController = undefined;
    const message = errorMessage(error);
    logLine('error', `desktop startup failed: ${message}`);
    await loadErrorPage('SecondLoop 启动失败', message);
  }
}

// Keep the exposed bridge contract in sync with preload.cjs/main handlers at type level.
export type DesktopPreloadApi = DesktopBridgeApi;

app.setName('SecondLoop');
// Apply the isolated userData override *before* taking the single-instance lock so a smoke
// test profile never collides with a running SecondLoop instance.
const isolatedUserDataDir = isolatedUserDataOverrideDir();
if (isolatedUserDataDir !== undefined) {
  mkdirSync(isolatedUserDataDir, { recursive: true });
  app.setPath('userData', isolatedUserDataDir);
}
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
  app.on('activate', () => {
    if (app.isReady() && lifecycle !== undefined) {
      if (lifecycle.getRuntime() !== undefined) showMainWindow();
    }
  });
  app.on('window-all-closed', () => {
    // Dev runner opt-in: close the dev stack when the only window closes on macOS too.
    // Packaged builds keep standard macOS menu-bar/tray behavior (and update quits still go
    // through the separate before-quit / before-quit-for-update path unchanged).
    if (shouldQuitOnWindowClose({ isPackaged: app.isPackaged })) {
      app.quit();
    }
  });
  app.on('before-quit', (event) => {
    if (quittingAllowed) return;
    // Both ordinary quits and update-triggered quits must finish lifecycle.shutdown() first.
    // exitApp checks live native handoff state and defers macOS exit while Squirrel is still
    // checking; isInstalling alone never turns an ordinary quit into an immediate app.quit().
    event.preventDefault();
    void requestShutdown('before-quit');
  });
  process.once('SIGINT', () => {
    void requestShutdown('signal');
  });
  process.once('SIGTERM', () => {
    void requestShutdown('signal');
  });
  app
    .whenReady()
    .then(() => bootstrap())
    .catch((error: unknown) => {
      logLine('error', `fatal startup error: ${errorMessage(error)}`);
      quittingAllowed = true;
      app.exit(1);
    });
}
