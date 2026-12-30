import {
  BrowserWindow,
  Menu,
  Notification,
  app,
  clipboard,
  dialog,
  ipcMain,
  session,
  shell,
} from 'electron';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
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
  maybeRunStartupUpdateCheck,
  runPlaceholderUpdateCheck,
} from './update-check.js';

const IPC_CHANNELS = {
  getSystemInfo: 'secondloop:desktop:getSystemInfo',
  openDataDir: 'secondloop:desktop:openDataDir',
  copyDiagnostics: 'secondloop:desktop:copyDiagnostics',
  getPrefs: 'secondloop:desktop:getPrefs',
  updatePrefs: 'secondloop:desktop:updatePrefs',
  exportLocalBackup: 'secondloop:desktop:exportLocalBackup',
  checkForUpdates: 'secondloop:desktop:checkForUpdates',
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

let runtimePaths: DesktopRuntimePaths | undefined;
let prefsStore: PrefsStore | undefined;
let lifecycle: DesktopLifecycle | undefined;
let mainWindow: BrowserWindow | undefined;
let trayController: DesktopTrayController | undefined;
let notifier: PendingApprovalNotifier | undefined;
let serverModulePromise: Promise<ServerModuleLike> | undefined;
let ipcHandlersRegistered = false;
let downloadListenersAttached = false;
let quittingAllowed = false;
const activeDownloads = new Set<unknown>();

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

function handleCheckForUpdates(): DesktopUpdateCheckResult {
  try {
    if (prefsStore !== undefined) {
      return runPlaceholderUpdateCheck(prefsStore, () => new Date());
    }
    return {
      status: 'unconfigured',
      message: UPDATE_CHECK_UNCONFIGURED_MESSAGE,
      checkedAt: nowIso(),
    };
  } catch (error: unknown) {
    logLine('warn', `failed to persist update check result: ${errorMessage(error)}`);
    return {
      status: 'unconfigured',
      message: UPDATE_CHECK_UNCONFIGURED_MESSAGE,
      checkedAt: nowIso(),
    };
  }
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
  if (lifecycle === undefined) {
    quittingAllowed = true;
    app.exit(exitCode);
    return;
  }
  await lifecycle.shutdown(exitCode);
}

async function bootstrap(): Promise<void> {
  const envUserData = process.env['SECONDLOOP_DESKTOP_USER_DATA_DIR'];
  const baseUserData = app.getPath('userData');
  const userDataDir =
    envUserData !== undefined && envUserData.trim() !== ''
      ? resolve(envUserData.trim())
      : baseUserData;
  mkdirSync(userDataDir, { recursive: true });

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
      setupNotifications(runtime);
      setupTray();
      await loadMainWindow(runtime.url);
      maybeRunStartupUpdateCheck({
        prefs: prefsStore,
        logger: {
          info: (message) => logLine('info', message),
          warn: (message) => logLine('warn', message),
        },
      });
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
    exitApp: (exitCode) => {
      quittingAllowed = true;
      app.exit(exitCode);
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

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.setName('SecondLoop');
  // Isolate every Electron/Chromium file too when a dev/E2E user-data override is supplied.
  const envUserDataOverride = process.env['SECONDLOOP_DESKTOP_USER_DATA_DIR'];
  if (envUserDataOverride !== undefined && envUserDataOverride.trim() !== '') {
    const overrideDir = resolve(envUserDataOverride.trim());
    mkdirSync(overrideDir, { recursive: true });
    app.setPath('userData', overrideDir);
  }
  app.on('second-instance', () => {
    showMainWindow();
  });
  app.on('activate', () => {
    if (app.isReady() && lifecycle !== undefined) {
      if (lifecycle.getRuntime() !== undefined) showMainWindow();
    }
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', (event) => {
    if (quittingAllowed) return;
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
