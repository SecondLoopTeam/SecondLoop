import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MigrationChannelScope,
  MigrationChannelStatus,
  MigrationClipboardSecretImportResult,
  MigrationEvent,
  MigrationStartResult,
} from '@secondloop/core';
import type { IpcMainInvokeEvent } from 'electron';
import type { LifecycleServerConfig } from './lifecycle.js';
import type { DesktopRuntimePaths } from './paths.js';

type Listener = (...args: any[]) => void;

const electronMock = vi.hoisted(() => {
  class FakeWebContents {
    sent: Array<{ channel: string; payload: unknown }> = [];
    destroyed = false;
    loading = false;
    mainFrame: { url: string } = { url: '' };
    private readonly listeners = new Map<string, Listener[]>();

    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    once(event: string, listener: Listener): this {
      const wrapped: Listener = (...args) => {
        this.removeListener(event, wrapped);
        listener(...args);
      };
      return this.on(event, wrapped);
    }

    removeListener(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? [];
      this.listeners.set(
        event,
        list.filter((entry) => entry !== listener),
      );
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(this.listeners.get(event) ?? [])]) {
        listener(...args);
      }
    }

    send(channel: string, payload?: unknown): void {
      if (this.destroyed) throw new Error('webContents destroyed');
      this.sent.push({ channel, payload });
    }

    isLoading(): boolean {
      return this.loading;
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    getURL(): string {
      return this.mainFrame.url;
    }

    setWindowOpenHandler(_handler: (...args: any[]) => unknown): void {
      // no-op in tests
    }
  }

  class FakeBrowserWindow {
    static instances: FakeBrowserWindow[] = [];
    webContents = new FakeWebContents();
    destroyed = false;
    visible = true;
    minimized = false;
    fullscreen = false;
    private readonly listeners = new Map<string, Listener[]>();
    loadURL = vi.fn(async (_url: string) => undefined);

    constructor(_options?: unknown) {
      FakeBrowserWindow.instances.push(this);
    }

    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    once(event: string, listener: Listener): this {
      const wrapped: Listener = (...args) => {
        this.removeListener(event, wrapped);
        listener(...args);
      };
      return this.on(event, wrapped);
    }

    removeListener(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? [];
      this.listeners.set(
        event,
        list.filter((entry) => entry !== listener),
      );
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(this.listeners.get(event) ?? [])]) {
        listener(...args);
      }
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    isMinimized(): boolean {
      return this.minimized;
    }

    isVisible(): boolean {
      return this.visible;
    }

    show(): void {
      this.visible = true;
    }

    restore(): void {
      this.minimized = false;
    }

    focus(): void {
      // no-op in tests
    }

    isFullScreen(): boolean {
      return this.fullscreen;
    }
  }

  const ipcHandlers = new Map<
    string,
    (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  >();
  const clipboard = {
    readText: vi.fn(() => ''),
    writeText: vi.fn(),
  };
  const app = {
    isPackaged: false,
    setName: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => true),
    on: vi.fn(),
    whenReady: vi.fn(() => new Promise<never>(() => undefined)),
    setPath: vi.fn(),
    getPath: vi.fn(() => '/tmp/secondloop-desktop-test'),
    getVersion: vi.fn(() => '0.1.0'),
    getAppPath: vi.fn(() => '/tmp/secondloop-desktop-test/app'),
    focus: vi.fn(),
    quit: vi.fn(),
    exit: vi.fn(),
  };
  const autoUpdater = {
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  const nativeImage = { createFromDataURL: vi.fn(() => ({})) };
  const Menu = {
    setApplicationMenu: vi.fn(),
    buildFromTemplate: vi.fn(() => []),
  };
  const Notification = {
    isSupported: vi.fn(() => false),
  };
  const session = {
    defaultSession: {
      on: vi.fn(),
    },
  };
  const shell = {
    openExternal: vi.fn(async () => undefined),
    openPath: vi.fn(async () => ''),
  };
  const dialog = {
    showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined })),
  };
  class Tray {}

  return {
    FakeWebContents,
    FakeBrowserWindow,
    ipcHandlers,
    clipboard,
    app,
    autoUpdater,
    nativeImage,
    Menu,
    Notification,
    session,
    shell,
    dialog,
    Tray,
  };
});

vi.mock('electron', () => ({
  app: electronMock.app,
  BrowserWindow: electronMock.FakeBrowserWindow,
  Menu: electronMock.Menu,
  Notification: electronMock.Notification,
  autoUpdater: electronMock.autoUpdater,
  clipboard: electronMock.clipboard,
  dialog: electronMock.dialog,
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        electronMock.ipcHandlers.set(channel, handler);
      },
    ),
  },
  session: electronMock.session,
  shell: electronMock.shell,
  Tray: electronMock.Tray,
  nativeImage: electronMock.nativeImage,
}));

import * as desktopMain from './main.js';
import type { MigrationControllerLike } from './main.js';

const seams = desktopMain.desktopMainTestSeams;
const { IPC_CHANNELS } = seams;
const ORIGIN = 'http://127.0.0.1:51234';
const CLIPBOARD_SECRET = 'sk-clipboard-super-secret-value';

type FakeWindow = InstanceType<typeof electronMock.FakeBrowserWindow>;

let consoleLogs: string[] = [];
let consoleSpies: Array<{ mockRestore(): void }> = [];

function createWindow(url = `${ORIGIN}/`): FakeWindow {
  seams.setRuntimePaths({ preloadPath: '/tmp/preload.cjs' } as DesktopRuntimePaths);
  const win = seams.createMainWindow() as unknown as FakeWindow;
  win.webContents.mainFrame = { url };
  return win;
}

function trustedEvent(win: FakeWindow): IpcMainInvokeEvent {
  const frame = { url: `${ORIGIN}/` };
  win.webContents.mainFrame = frame;
  return {
    sender: win.webContents,
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
}

function registerHandlers(): void {
  seams.registerIpcHandlers();
}

async function invoke(
  channel: string,
  event: IpcMainInvokeEvent,
  ...args: unknown[]
): Promise<unknown> {
  const handler = electronMock.ipcHandlers.get(channel);
  if (handler === undefined) throw new Error(`missing IPC handler: ${channel}`);
  return await handler(event, ...args);
}

function importReady(targetKey: string): MigrationClipboardSecretImportResult {
  return {
    targetKey,
    kind: 'secret',
    status: 'ready',
    filled: true,
    clipboardStillContainsSecret: true,
  };
}

function disabledStatus(overrides: Partial<MigrationChannelStatus> = {}): MigrationChannelStatus {
  return {
    enabled: false,
    port: null,
    baseUrl: null,
    scope: { mode: 'create_only' },
    allowedGraphIds: [],
    connected: false,
    activeTrialCount: 0,
    trialAttempts: 0,
    consecutiveFailures: 0,
    trialCircuitOpen: false,
    recentActivities: [],
    migratedWorkflows: [],
    createdAt: null,
    ...overrides,
  };
}

function baseConfig(): LifecycleServerConfig {
  return {
    port: 0,
    publicBaseUrl: 'http://127.0.0.1:0',
    controlBaseUrl: 'http://127.0.0.1:0',
    signingSecret: 'test-secret',
  };
}

interface CapturedStartOptions {
  config: LifecycleServerConfig;
  handleSignals?: boolean;
  readClipboardText?: () => string;
  onMigrationEvent?: (event: MigrationEvent) => void;
}

function fakeServerModule(migration?: MigrationControllerLike): {
  module: Parameters<typeof desktopMain.createDesktopStartServer>[0] extends () => Promise<
    infer M
  >
    ? M
    : never;
  capturedOptions: () => CapturedStartOptions | undefined;
  startedClose: ReturnType<typeof vi.fn<() => Promise<void>>>;
  forceClose: ReturnType<typeof vi.fn<() => void>>;
} {
  let captured: CapturedStartOptions | undefined;
  const startedClose = vi.fn(async () => undefined);
  const forceClose = vi.fn(() => undefined);
  const module = {
    createDesktopConfig: vi.fn(async () => baseConfig()),
    startControlPlaneServer: vi.fn(async (options: CapturedStartOptions) => {
      captured = options;
      return {
        url: ORIGIN,
        port: 51234,
        host: '127.0.0.1',
        close: startedClose,
        server: { closeAllConnections: forceClose },
        ...(migration === undefined ? {} : { migration }),
      };
    }),
  };
  return {
    module,
    capturedOptions: () => captured,
    startedClose,
    forceClose,
  };
}

beforeEach(() => {
  seams.reset();
  electronMock.ipcHandlers.clear();
  electronMock.FakeBrowserWindow.instances.length = 0;
  electronMock.clipboard.readText.mockReset();
  electronMock.clipboard.readText.mockReturnValue(CLIPBOARD_SECRET);
  electronMock.clipboard.writeText.mockReset();
  seams.setLifecycleOrigin(ORIGIN);
  consoleLogs = [];
  consoleSpies = [
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      consoleLogs.push(args.map(String).join(' '));
    }),
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      consoleLogs.push(args.map(String).join(' '));
    }),
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      consoleLogs.push(args.map(String).join(' '));
    }),
  ];
});

afterEach(() => {
  for (const spy of consoleSpies) spy.mockRestore();
  consoleSpies = [];
  seams.reset();
});

describe('migration IPC handlers', () => {
  it('rejects untrusted senders on every new migration IPC handler', async () => {
    const win = createWindow();
    const controller: MigrationControllerLike = {
      getStatus: vi.fn(async () => disabledStatus()),
      start: vi.fn(async () => ({ status: disabledStatus(), token: 't', guideText: 'g' })),
      stop: vi.fn(async () => disabledStatus()),
      resetTrialCircuitBreaker: vi.fn(async () => disabledStatus()),
      importSecretFromClipboard: vi.fn(async () => importReady('K')),
    };
    seams.setMigrationController(controller);
    registerHandlers();

    const channels = [
      IPC_CHANNELS.getMigrationStatus,
      IPC_CHANNELS.startMigrationChannel,
      IPC_CHANNELS.stopMigrationChannel,
      IPC_CHANNELS.resetMigrationTrialCircuit,
      IPC_CHANNELS.importMigrationSecretFromClipboard,
    ];

    const foreignContents = new electronMock.FakeWebContents();
    const foreignFrame = { url: `${ORIGIN}/` };
    foreignContents.mainFrame = foreignFrame;
    const foreignSenderEvent = {
      sender: foreignContents,
      senderFrame: foreignFrame,
    } as unknown as IpcMainInvokeEvent;

    const subFrameEvent = {
      sender: win.webContents,
      senderFrame: { url: `${ORIGIN}/` },
    } as unknown as IpcMainInvokeEvent;

    const foreignOriginContents = new electronMock.FakeWebContents();
    const foreignOriginFrame = { url: 'https://evil.example/' };
    foreignOriginContents.mainFrame = foreignOriginFrame;
    const foreignOriginEvent = {
      sender: foreignOriginContents,
      senderFrame: foreignOriginFrame,
    } as unknown as IpcMainInvokeEvent;

    const sameWindowForeignFrame = { url: 'https://evil.example/' };
    win.webContents.mainFrame = sameWindowForeignFrame;
    const sameWindowForeignOriginEvent = {
      sender: win.webContents,
      senderFrame: sameWindowForeignFrame,
    } as unknown as IpcMainInvokeEvent;

    const untrustedEvents = [
      foreignSenderEvent,
      subFrameEvent,
      foreignOriginEvent,
      sameWindowForeignOriginEvent,
      { sender: win.webContents, senderFrame: null } as unknown as IpcMainInvokeEvent,
    ];

    for (const channel of channels) {
      for (const event of untrustedEvents) {
        await expect(invoke(channel, event)).rejects.toThrow('forbidden IPC sender');
      }
    }

    expect(controller.getStatus).not.toHaveBeenCalled();
    expect(controller.start).not.toHaveBeenCalled();
    expect(controller.stop).not.toHaveBeenCalled();
    expect(controller.resetTrialCircuitBreaker).not.toHaveBeenCalled();
    expect(controller.importSecretFromClipboard).not.toHaveBeenCalled();

    // The trusted sender still reaches the handlers after the rejected attempts.
    const trusted = trustedEvent(win);
    await expect(invoke(IPC_CHANNELS.getMigrationStatus, trusted)).resolves.toEqual(
      disabledStatus(),
    );
    expect(controller.getStatus).toHaveBeenCalledTimes(1);
  });

  it('forwards migration operations to the controller for trusted senders', async () => {
    const status = disabledStatus({
      enabled: true,
      port: 51234,
      baseUrl: ORIGIN,
      connected: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const startResult: MigrationStartResult = {
      status,
      token: 'migration-token',
      guideText: 'guide',
    };
    const importResult: MigrationClipboardSecretImportResult = {
      targetKey: 'OPENAI_API_KEY',
      kind: 'secret',
      status: 'ready',
      filled: true,
      clipboardStillContainsSecret: true,
    };
    const stoppedStatus = disabledStatus();
    const controller: MigrationControllerLike = {
      getStatus: vi.fn(async () => status),
      start: vi.fn(async () => startResult),
      stop: vi.fn(async () => stoppedStatus),
      resetTrialCircuitBreaker: vi.fn(async () => status),
      importSecretFromClipboard: vi.fn(async () => importResult),
    };
    seams.setMigrationController(controller);
    const win = createWindow();
    const event = trustedEvent(win);
    registerHandlers();

    await expect(invoke(IPC_CHANNELS.getMigrationStatus, event)).resolves.toEqual(status);
    const scope: MigrationChannelScope = { mode: 'locked_workflow', graphId: 'graph-1' };
    await expect(invoke(IPC_CHANNELS.startMigrationChannel, event, scope)).resolves.toEqual(
      startResult,
    );
    expect(controller.start).toHaveBeenCalledWith(scope);
    await expect(invoke(IPC_CHANNELS.stopMigrationChannel, event)).resolves.toEqual(
      stoppedStatus,
    );
    await expect(invoke(IPC_CHANNELS.resetMigrationTrialCircuit, event)).resolves.toEqual(status);
    const request = { targetKey: 'OPENAI_API_KEY', graphId: 'graph-1' };
    await expect(
      invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, request),
    ).resolves.toEqual(importResult);
    expect(controller.importSecretFromClipboard).toHaveBeenCalledWith(request);
    expect(controller.resetTrialCircuitBreaker).toHaveBeenCalledTimes(1);
  });

  it('validates and rebuilds migration scope and clipboard import request fields', async () => {
    const start = vi.fn(async (_scope?: MigrationChannelScope): Promise<MigrationStartResult> => ({
      status: disabledStatus(),
      token: 't',
      guideText: 'g',
    }));
    const importSecret = vi.fn(
      async (request: { targetKey: string }): Promise<MigrationClipboardSecretImportResult> =>
        importReady(request.targetKey),
    );
    const controller: MigrationControllerLike = {
      getStatus: vi.fn(() => disabledStatus()),
      start,
      stop: vi.fn(() => disabledStatus()),
      resetTrialCircuitBreaker: vi.fn(() => disabledStatus()),
      importSecretFromClipboard: importSecret,
    };
    seams.setMigrationController(controller);
    const win = createWindow();
    const event = trustedEvent(win);
    registerHandlers();

    const invalidScopes: unknown[] = [
      null,
      'create_only',
      123,
      [],
      {},
      { mode: 'unknown' },
      { mode: 'locked_workflow' },
      { mode: 'locked_workflow', graphId: '' },
      { mode: 'locked_workflow', graphId: '   ' },
      { mode: 'locked_workflow', graphId: 42 },
    ];
    for (const scope of invalidScopes) {
      await expect(invoke(IPC_CHANNELS.startMigrationChannel, event, scope)).rejects.toThrow(
        '无效的迁移通道范围参数。',
      );
    }
    expect(start).not.toHaveBeenCalled();

    await invoke(IPC_CHANNELS.startMigrationChannel, event, {
      mode: 'create_only',
      graphId: 'must-be-dropped',
      extra: true,
    });
    expect(start.mock.calls.at(-1)?.[0]).toEqual({ mode: 'create_only' });
    expect(Object.keys(start.mock.calls.at(-1)?.[0] ?? {})).toEqual(['mode']);

    await invoke(IPC_CHANNELS.startMigrationChannel, event, {
      mode: 'locked_workflow',
      graphId: 'graph-1',
      extra: true,
    });
    expect(start.mock.calls.at(-1)?.[0]).toEqual({ mode: 'locked_workflow', graphId: 'graph-1' });
    expect(Object.keys(start.mock.calls.at(-1)?.[0] ?? {})).toEqual(['mode', 'graphId']);

    await invoke(IPC_CHANNELS.startMigrationChannel, event);
    expect(start.mock.calls.at(-1)?.[0]).toBeUndefined();

    const invalidRequests: unknown[] = [
      null,
      'API_KEY',
      [],
      {},
      { targetKey: '' },
      { targetKey: '   ' },
      { targetKey: 123 },
      { targetKey: 'API_KEY', graphId: '' },
      { targetKey: 'API_KEY', graphId: '   ' },
      { targetKey: 'API_KEY', graphId: 42 },
      { targetKey: 'API_KEY', graphId: null },
      { targetKey: 'API_KEY', graphId: undefined },
    ];
    for (const request of invalidRequests) {
      await expect(
        invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, request),
      ).rejects.toThrow('无效的剪贴板密钥导入请求。');
    }
    expect(importSecret).not.toHaveBeenCalled();

    await invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, {
      targetKey: 'API_KEY',
      graphId: 'graph-1',
      extra: CLIPBOARD_SECRET,
    });
    expect(importSecret.mock.calls.at(-1)?.[0]).toEqual({
      targetKey: 'API_KEY',
      graphId: 'graph-1',
    });
    expect(Object.keys(importSecret.mock.calls.at(-1)?.[0] ?? {})).toEqual([
      'targetKey',
      'graphId',
    ]);
  });

  it('returns safe disabled guards when the migration controller is unavailable', async () => {
    seams.setMigrationController(undefined);
    const win = createWindow();
    const event = trustedEvent(win);
    registerHandlers();

    await expect(invoke(IPC_CHANNELS.getMigrationStatus, event)).resolves.toEqual(
      disabledStatus(),
    );
    await expect(invoke(IPC_CHANNELS.stopMigrationChannel, event)).resolves.toEqual(
      disabledStatus(),
    );
    await expect(invoke(IPC_CHANNELS.resetMigrationTrialCircuit, event)).resolves.toEqual(
      disabledStatus(),
    );
    await expect(invoke(IPC_CHANNELS.startMigrationChannel, event)).rejects.toThrow(
      '迁移通道服务尚未就绪，请先更新或重启应用。',
    );
    await expect(
      invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, { targetKey: 'API_KEY' }),
    ).rejects.toThrow('迁移通道服务尚未就绪，无法导入剪贴板密钥。');
  });
});

describe('control plane migration injection', () => {
  it('injects clipboard callback and event stream, and stops migration on graceful close', async () => {
    const win = createWindow();
    win.webContents.emit('did-finish-load');
    const controller: MigrationControllerLike = {
      getStatus: vi.fn(() => disabledStatus()),
      start: vi.fn(() => ({ status: disabledStatus(), token: 't', guideText: 'g' })),
      stop: vi.fn(async () => disabledStatus()),
      resetTrialCircuitBreaker: vi.fn(() => disabledStatus()),
      importSecretFromClipboard: vi.fn(() => importReady('K')),
    };
    const fake = fakeServerModule(controller);
    const startServer = desktopMain.createDesktopStartServer(async () => fake.module);

    const handle = await startServer({ config: baseConfig() });
    const options = fake.capturedOptions();
    expect(options?.handleSignals).toBe(false);
    expect(options?.readClipboardText?.()).toBe(CLIPBOARD_SECRET);
    expect(electronMock.clipboard.readText).toHaveBeenCalledTimes(1);
    expect(seams.getMigrationController()).toBe(controller);

    const event: MigrationEvent = {
      kind: 'trial_started',
      graphId: 'graph-1',
      runId: 'run-1',
    };
    options?.onMigrationEvent?.(event);
    expect(
      win.webContents.sent.filter((entry) => entry.channel === IPC_CHANNELS.migrationEvent),
    ).toEqual([{ channel: IPC_CHANNELS.migrationEvent, payload: event }]);

    await handle.close?.();
    expect(controller.stop).toHaveBeenCalledTimes(1);
    expect(fake.startedClose).toHaveBeenCalledTimes(1);
  });

  it('does not block shutdown when stopping the migration controller rejects', async () => {
    const controller: MigrationControllerLike = {
      getStatus: vi.fn(() => disabledStatus()),
      start: vi.fn(() => ({ status: disabledStatus(), token: 't', guideText: 'g' })),
      stop: vi.fn(async () => {
        throw new Error('stop failed');
      }),
      resetTrialCircuitBreaker: vi.fn(() => disabledStatus()),
      importSecretFromClipboard: vi.fn(() => importReady('K')),
    };
    const fake = fakeServerModule(controller);
    const startServer = desktopMain.createDesktopStartServer(async () => fake.module);
    const handle = await startServer({ config: baseConfig() });

    await expect(handle.close?.()).resolves.toBeUndefined();
    expect(controller.stop).toHaveBeenCalledTimes(1);
    expect(fake.startedClose).toHaveBeenCalledTimes(1);
  });

  it('rebuilds clipboard import results to the exact contract and rejects malformed results', async () => {
    const importSecret = vi.fn(
      async (_request: { targetKey: string }): Promise<unknown> => ({
        ...importReady('API_KEY'),
        extraField: 'must-be-dropped',
        clipboardPlaintext: CLIPBOARD_SECRET,
      }),
    );
    const controller: MigrationControllerLike = {
      getStatus: vi.fn(() => disabledStatus()),
      start: vi.fn(() => ({ status: disabledStatus(), token: 't', guideText: 'g' })),
      stop: vi.fn(() => disabledStatus()),
      resetTrialCircuitBreaker: vi.fn(() => disabledStatus()),
      importSecretFromClipboard: importSecret as unknown as MigrationControllerLike['importSecretFromClipboard'],
    };
    seams.setMigrationController(controller);
    const win = createWindow();
    const event = trustedEvent(win);
    registerHandlers();

    const result = await invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, {
      targetKey: 'API_KEY',
    });
    expect(result).toEqual(importReady('API_KEY'));
    expect(Object.keys(result as object)).toEqual([
      'targetKey',
      'kind',
      'status',
      'filled',
      'clipboardStillContainsSecret',
    ]);
    expect(JSON.stringify(result)).not.toContain(CLIPBOARD_SECRET);

    importSecret.mockResolvedValueOnce({
      targetKey: 'API_KEY',
      kind: 'secret',
      status: 'ready',
      filled: false,
      clipboardStillContainsSecret: true,
    });
    await expect(
      invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, { targetKey: 'API_KEY' }),
    ).rejects.toThrow('剪贴板密钥导入返回结果无效。');

    importSecret.mockResolvedValueOnce({
      ...importReady('OTHER_KEY'),
    });
    await expect(
      invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, { targetKey: 'API_KEY' }),
    ).rejects.toThrow('剪贴板密钥导入返回结果无效。');
  });

  it('maps clipboard import controller errors to fixed safe messages without leaking plaintext', async () => {
    const importSecret = vi.fn(
      async (): Promise<MigrationClipboardSecretImportResult> => {
        throw new Error(`controller failure with ${CLIPBOARD_SECRET}`);
      },
    );
    const controller: MigrationControllerLike = {
      getStatus: vi.fn(() => disabledStatus()),
      start: vi.fn(() => ({ status: disabledStatus(), token: 't', guideText: 'g' })),
      stop: vi.fn(() => disabledStatus()),
      resetTrialCircuitBreaker: vi.fn(() => disabledStatus()),
      importSecretFromClipboard: importSecret,
    };
    seams.setMigrationController(controller);
    const win = createWindow();
    const event = trustedEvent(win);
    registerHandlers();

    await expect(
      invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, { targetKey: 'API_KEY' }),
    ).rejects.toThrow('剪贴板密钥导入失败，请检查目标密钥或剪贴板内容后重试。');
    try {
      await invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, {
        targetKey: 'API_KEY',
      });
      throw new Error('expected rejection');
    } catch (error: unknown) {
      expect(String(error)).not.toContain(CLIPBOARD_SECRET);
      expect(error instanceof Error ? error.message : '').not.toContain(CLIPBOARD_SECRET);
    }

    importSecret.mockRejectedValueOnce(
      new Error(`secret_already_filled: contains ${CLIPBOARD_SECRET}`),
    );
    await expect(
      invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, { targetKey: 'API_KEY' }),
    ).rejects.toThrow('目标密钥已存在，已拒绝覆盖。');

    importSecret.mockRejectedValueOnce({
      code: 'secret_already_filled',
      message: CLIPBOARD_SECRET,
    });
    await expect(
      invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, { targetKey: 'API_KEY' }),
    ).rejects.toThrow('目标密钥已存在，已拒绝覆盖。');
    expect(consoleLogs.join('\n')).not.toContain(CLIPBOARD_SECRET);
  });

  it('calls migration.stop during forced cleanup and does not block on stop failures', async () => {
    const stop = vi.fn(async () => disabledStatus());
    const fake = fakeServerModule({
      getStatus: vi.fn(() => disabledStatus()),
      start: vi.fn(() => ({ status: disabledStatus(), token: 't', guideText: 'g' })),
      stop,
      resetTrialCircuitBreaker: vi.fn(() => disabledStatus()),
      importSecretFromClipboard: vi.fn(() => importReady('K')),
    });
    const startServer = desktopMain.createDesktopStartServer(async () => fake.module);
    const handle = await startServer({ config: baseConfig() });
    await expect(handle.forceClose?.()).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(fake.forceClose).toHaveBeenCalledTimes(1);

    const failingStop = vi.fn(async () => {
      throw new Error('stop failed');
    });
    const failingFake = fakeServerModule({
      getStatus: vi.fn(() => disabledStatus()),
      start: vi.fn(() => ({ status: disabledStatus(), token: 't', guideText: 'g' })),
      stop: failingStop,
      resetTrialCircuitBreaker: vi.fn(() => disabledStatus()),
      importSecretFromClipboard: vi.fn(() => importReady('K')),
    });
    const startFailingServer = desktopMain.createDesktopStartServer(
      async () => failingFake.module,
    );
    const failingHandle = await startFailingServer({ config: baseConfig() });
    await expect(failingHandle.forceClose?.()).resolves.toBeUndefined();
    expect(failingStop).toHaveBeenCalledTimes(1);
    expect(failingFake.forceClose).toHaveBeenCalledTimes(1);
  });

  it('keeps clipboard plaintext out of IPC results, logs and renderer channels', async () => {
    const fake = fakeServerModule();
    const startServer = desktopMain.createDesktopStartServer(async () => fake.module);
    await startServer({ config: baseConfig() });

    const controller: MigrationControllerLike = {
      getStatus: vi.fn(() => disabledStatus()),
      start: vi.fn(() => ({ status: disabledStatus(), token: 't', guideText: 'g' })),
      stop: vi.fn(() => disabledStatus()),
      resetTrialCircuitBreaker: vi.fn(() => disabledStatus()),
      importSecretFromClipboard: vi.fn((request) => {
        const secret = fake.capturedOptions()?.readClipboardText?.() ?? '';
        expect(secret).toBe(CLIPBOARD_SECRET);
        return importReady(request.targetKey);
      }),
    };
    seams.setMigrationController(controller);
    const win = createWindow();
    const event = trustedEvent(win);
    registerHandlers();

    const result = await invoke(IPC_CHANNELS.importMigrationSecretFromClipboard, event, {
      targetKey: 'API_KEY',
    });
    expect(result).toEqual({
      targetKey: 'API_KEY',
      kind: 'secret',
      status: 'ready',
      filled: true,
      clipboardStillContainsSecret: true,
    });
    expect(electronMock.clipboard.readText).toHaveBeenCalledTimes(1);
    expect(electronMock.clipboard.writeText).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(CLIPBOARD_SECRET);
    expect(consoleLogs.join('\n')).not.toContain(CLIPBOARD_SECRET);
    expect(JSON.stringify(win.webContents.sent)).not.toContain(CLIPBOARD_SECRET);
  });
});

describe('notification deep link delivery', () => {
  function approval(overrides: Partial<Parameters<typeof seams.handleNotificationClick>[0]> = {}) {
    return {
      graphId: 'graph-9',
      runId: 'run-9',
      nodeId: 'node-9',
      attempt: 1,
      checkpointKind: 'browser_login',
      browserSessionId: 'browser-session-9',
      stepLabel: '登录后台',
      ...overrides,
    };
  }

  it('buffers the latest deep link until did-finish-load and flushes exactly once', () => {
    const win = createWindow();
    seams.handleNotificationClick(approval({ nodeId: 'node-old' }));
    seams.handleNotificationClick(approval({ nodeId: 'node-latest' }));
    expect(
      win.webContents.sent.filter((entry) => entry.channel === IPC_CHANNELS.notificationDeepLink),
    ).toEqual([]);

    win.webContents.emit('did-finish-load');
    const deepLinks = win.webContents.sent.filter(
      (entry) => entry.channel === IPC_CHANNELS.notificationDeepLink,
    );
    expect(deepLinks).toEqual([
      {
        channel: IPC_CHANNELS.notificationDeepLink,
        payload: {
          graphId: 'graph-9',
          runId: 'run-9',
          nodeId: 'node-latest',
          checkpointKind: 'browser_login',
          browserSessionId: 'browser-session-9',
        },
      },
    ]);

    // A second did-finish-load must not replay the already-delivered deep link.
    win.webContents.emit('did-finish-load');
    expect(
      win.webContents.sent.filter((entry) => entry.channel === IPC_CHANNELS.notificationDeepLink),
    ).toHaveLength(1);

    seams.handleNotificationClick(approval({ nodeId: 'node-ready' }));
    expect(
      win.webContents.sent
        .filter((entry) => entry.channel === IPC_CHANNELS.notificationDeepLink)
        .map((entry) => (entry.payload as { nodeId?: string }).nodeId),
    ).toEqual(['node-latest', 'node-ready']);
  });

  it('buffers while the main window is still loading and flushes after load completes', () => {
    const win = createWindow();
    win.webContents.emit('did-finish-load');
    win.webContents.loading = true;
    seams.handleNotificationClick(approval({ nodeId: 'node-loading' }));
    expect(
      win.webContents.sent.filter((entry) => entry.channel === IPC_CHANNELS.notificationDeepLink),
    ).toEqual([]);

    win.webContents.loading = false;
    win.webContents.emit('did-finish-load');
    expect(
      win.webContents.sent.filter((entry) => entry.channel === IPC_CHANNELS.notificationDeepLink),
    ).toEqual([
      {
        channel: IPC_CHANNELS.notificationDeepLink,
        payload: {
          graphId: 'graph-9',
          runId: 'run-9',
          nodeId: 'node-loading',
          checkpointKind: 'browser_login',
          browserSessionId: 'browser-session-9',
        },
      },
    ]);
  });

  it('flushes pending deep link on did-stop-loading after did-finish-load while still loading', () => {
    const win = createWindow();
    win.webContents.loading = true;
    win.webContents.emit('did-finish-load');
    seams.handleNotificationClick(approval({ nodeId: 'node-stop-loading' }));
    expect(
      win.webContents.sent.filter((entry) => entry.channel === IPC_CHANNELS.notificationDeepLink),
    ).toEqual([]);

    win.webContents.loading = false;
    win.webContents.emit('did-stop-loading');
    const deepLinks = win.webContents.sent.filter(
      (entry) => entry.channel === IPC_CHANNELS.notificationDeepLink,
    );
    expect(deepLinks).toHaveLength(1);
    expect((deepLinks[0]?.payload as { nodeId?: string }).nodeId).toBe('node-stop-loading');

    win.webContents.emit('did-stop-loading');
    expect(
      win.webContents.sent.filter((entry) => entry.channel === IPC_CHANNELS.notificationDeepLink),
    ).toHaveLength(1);
  });

  it('does not push events or deep links to untrusted pages and keeps pending deep link', async () => {
    const fake = fakeServerModule();
    const startServer = desktopMain.createDesktopStartServer(async () => fake.module);
    await startServer({ config: baseConfig() });
    const emitMigrationEvent = fake.capturedOptions()?.onMigrationEvent;
    const migrationEvent: MigrationEvent = {
      kind: 'trial_started',
      graphId: 'graph-1',
      runId: 'run-1',
    };

    const badUrls = ['data:text/html,<h1>error</h1>', '', 'https://evil.example/'];
    for (const [index, badUrl] of badUrls.entries()) {
      seams.reset();
      seams.setLifecycleOrigin(ORIGIN);
      const win = createWindow(badUrl);
      win.webContents.emit('did-finish-load');
      seams.handleNotificationClick(approval({ nodeId: `node-untrusted-${index}` }));
      emitMigrationEvent?.(migrationEvent);
      win.webContents.emit('did-stop-loading');

      expect(
        win.webContents.sent.filter(
          (entry) =>
            entry.channel === IPC_CHANNELS.migrationEvent ||
            entry.channel === IPC_CHANNELS.notificationDeepLink,
        ),
      ).toEqual([]);

      // Returning to the trusted control-plane origin flushes the retained latest deep link.
      win.webContents.mainFrame.url = `${ORIGIN}/`;
      win.webContents.emit('did-stop-loading');
      const deepLinks = win.webContents.sent.filter(
        (entry) => entry.channel === IPC_CHANNELS.notificationDeepLink,
      );
      expect(deepLinks).toHaveLength(1);
      expect((deepLinks[0]?.payload as { nodeId?: string }).nodeId).toBe(
        `node-untrusted-${index}`,
      );

      win.webContents.emit('did-stop-loading');
      expect(
        win.webContents.sent.filter(
          (entry) => entry.channel === IPC_CHANNELS.notificationDeepLink,
        ),
      ).toHaveLength(1);
    }
  });
});
