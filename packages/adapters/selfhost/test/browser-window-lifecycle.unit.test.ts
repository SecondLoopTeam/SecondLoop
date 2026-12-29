import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import type {
  BrowserWindowState,
  CreateBrowserSessionParams,
  DesktopBrowserWindowPort,
  SerializedBrowserState,
} from '@secondloop/core';
import {
  createFrameStallDetector,
  type FrameStallState,
} from '../src/browser-live-view.js';
import {
  createSelfhostBrowserProvider,
  type LocalBrowserLauncherSeam,
  type SelfhostBrowserProvider,
  type SelfhostBrowserProviderOptions,
} from '../src/browser-provider.js';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';

/* -------------------------------------------------------------------------- */
/* Frame stall detection (guardrail 1)                                        */
/* -------------------------------------------------------------------------- */

describe('createFrameStallDetector', () => {
  function detector(options: {
    windowState?: string;
    activeViewer?: boolean;
    probe?: () => Promise<boolean>;
    now?: () => number;
    thresholdMs?: number;
  }) {
    const states: FrameStallState[] = [];
    const det = createFrameStallDetector({
      getWindowState: () => (options.windowState ?? 'normal') as never,
      hasActiveViewer: () => options.activeViewer ?? true,
      probe: options.probe ?? (async () => true),
      now: options.now,
      thresholdMs: options.thresholdMs,
      onStateChange: (s) => states.push(s),
    });
    return { det, states };
  }

  it('does not report a stall for a static page when the probe succeeds', async () => {
    let clock = 0;
    const { det, states } = detector({ now: () => clock, probe: async () => true });
    det.noteFrame(0);
    clock = 10_000; // long silence
    const state = await det.evaluate();
    expect(state.frameStalled).toBe(false);
    expect(states).toHaveLength(0);
  });

  it('flags a stall only after the CDP probe fails past the threshold', async () => {
    let clock = 0;
    const { det, states } = detector({ now: () => clock, probe: async () => false });
    det.noteFrame(0);
    clock = 5_000;
    const state = await det.evaluate();
    expect(state.frameStalled).toBe(true);
    expect(state.stalledSinceMs).toBe(0);
    // Emits only on the transition; a second evaluate at the same state does not re-emit.
    clock = 6_000;
    await det.evaluate();
    expect(states).toHaveLength(1);
  });

  it('never reports a stall while the window is minimized or hidden (no false positive)', async () => {
    let clock = 0;
    const minimized = detector({ windowState: 'minimized', now: () => clock, probe: async () => false });
    minimized.det.noteFrame(0);
    clock = 20_000;
    expect((await minimized.det.evaluate()).frameStalled).toBe(false);

    const hidden = detector({ windowState: 'hidden', now: () => clock, probe: async () => false });
    hidden.det.noteFrame(0);
    expect((await hidden.det.evaluate()).frameStalled).toBe(false);
  });

  it('never reports a stall with no active viewer', async () => {
    let clock = 0;
    const { det } = detector({ activeViewer: false, now: () => clock, probe: async () => false });
    det.noteFrame(0);
    clock = 20_000;
    expect((await det.evaluate()).frameStalled).toBe(false);
  });

  it('clears the stall when a new frame arrives', async () => {
    let clock = 0;
    const { det, states } = detector({ now: () => clock, probe: async () => false });
    det.noteFrame(0);
    clock = 5_000;
    expect((await det.evaluate()).frameStalled).toBe(true);
    clock = 5_100;
    det.noteFrame(5_100);
    expect((await det.evaluate()).frameStalled).toBe(false);
    expect(states.map((s) => s.frameStalled)).toEqual([true, false]);
  });

  it('clamps the threshold to 3000–5000ms', async () => {
    let clock = 0;
    // Below-min threshold (1000) is clamped up to 3000, so 2500ms silence is not a stall.
    const low = detector({ now: () => clock, probe: async () => false, thresholdMs: 1000 });
    low.det.noteFrame(0);
    clock = 2_500;
    expect((await low.det.evaluate()).frameStalled).toBe(false);
    clock = 3_500;
    expect((await low.det.evaluate()).frameStalled).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Provider window control + lifecycle (guardrails 2 & 4)                     */
/* -------------------------------------------------------------------------- */

class FakePage extends EventEmitter {
  closed = false;
  bringToFrontCalls = 0;
  currentUrl = 'about:blank';
  url(): string {
    return this.currentUrl;
  }
  async goto(url: string): Promise<unknown> {
    this.currentUrl = url;
    return { status: () => 200, url: () => url };
  }
  async title(): Promise<string> {
    return '';
  }
  isClosed(): boolean {
    return this.closed;
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
  async bringToFront(): Promise<void> {
    this.bringToFrontCalls += 1;
  }
}

class FakeContext extends EventEmitter {
  pagesList: FakePage[];
  cookiesAdded: unknown[][] = [];
  constructor(initial: FakePage) {
    super();
    this.pagesList = [initial];
  }
  async addCookies(cookies: unknown[]): Promise<void> {
    this.cookiesAdded.push(cookies);
  }
  pages(): FakePage[] {
    return this.pagesList.filter((p) => !p.closed);
  }
  async newPage(): Promise<FakePage> {
    const page = new FakePage();
    this.pagesList.push(page);
    this.emit('page', page);
    return page;
  }
  async newCDPSession(): Promise<never> {
    throw new Error('no CDP in fake context');
  }
  async addInitScript(): Promise<void> {
    // no-op
  }
  async storageState(): Promise<{ cookies: unknown[]; origins: unknown[] }> {
    return { cookies: [], origins: [] };
  }
  async close(): Promise<void> {
    this.emit('close');
  }
}

class FakeBrowser extends EventEmitter {
  context: FakeContext;
  constructor(context: FakeContext) {
    super();
    this.context = context;
  }
  async newContext(): Promise<FakeContext> {
    return this.context;
  }
  async close(): Promise<void> {
    this.emit('disconnected');
  }
}

type FakeWindow = DesktopBrowserWindowPort & {
  calls: string[];
  focusCalls: Array<boolean | undefined>;
  showCalls: number;
  ensureMinimizedCalls: number;
  setExternalState(next: 'normal' | 'minimized'): void;
};

function fakeWindow(options: { ensureMinimized?: boolean } = {}): FakeWindow {
  const calls: string[] = [];
  const focusCalls: Array<boolean | undefined> = [];
  let state: 'normal' | 'minimized' = 'normal';
  let showCalls = 0;
  let ensureMinimizedCalls = 0;
  const snapshot = (): BrowserWindowState => ({
    available: true,
    visible: state === 'normal',
    state,
    platform: 'darwin',
  });
  const base: FakeWindow = {
    calls,
    focusCalls,
    get showCalls() {
      return showCalls;
    },
    get ensureMinimizedCalls() {
      return ensureMinimizedCalls;
    },
    setExternalState(next) {
      // Simulate an OS-level manual minimize/restore (no show/hide command involved).
      state = next;
    },
    async getWindowState() {
      calls.push('get');
      return snapshot();
    },
    async show(showOptions) {
      calls.push('show');
      focusCalls.push(showOptions?.focus);
      showCalls += 1;
      state = 'normal';
      return snapshot();
    },
    async hide() {
      calls.push('hide');
      state = 'minimized';
      return snapshot();
    },
  };
  if (options.ensureMinimized === true) {
    (base as FakeWindow & { ensureMinimized?: () => Promise<BrowserWindowState> }).ensureMinimized =
      async () => {
        ensureMinimizedCalls += 1;
        state = 'minimized';
        return snapshot();
      };
  }
  return base;
}

interface LocalHarness {
  provider: SelfhostBrowserProvider;
  lastPage: FakePage;
  lastBrowser: FakeBrowser;
  lastContext: FakeContext;
  lastWindow?: FakeWindow;
  cleanupCalls: { count: number };
  launchCount: { count: number };
  initialStates: unknown[];
  failNextLaunch: { value: boolean };
}

function makeLocalProvider(options: {
  withWindow?: boolean;
  onWindowStateChanged?: SelfhostBrowserProviderOptions['onWindowStateChanged'];
  onUnexpectedSessionClose?: SelfhostBrowserProviderOptions['onUnexpectedSessionClose'];
  onSessionReleased?: (sessionId: string, reason: string) => void;
  onSessionQueued?: SelfhostBrowserProviderOptions['onSessionQueued'];
  onSessionAcquired?: SelfhostBrowserProviderOptions['onSessionAcquired'];
  onSessionAbandoned?: SelfhostBrowserProviderOptions['onSessionAbandoned'];
  maxConcurrency?: number;
  db?: SelfhostBrowserProviderOptions['db'];
  ensureMinimizedWindow?: boolean;
  saveLocalSessionSnapshot?: SelfhostBrowserProviderOptions['saveLocalSessionSnapshot'];
  loadLocalSessionSnapshot?: SelfhostBrowserProviderOptions['loadLocalSessionSnapshot'];
  deleteLocalSessionSnapshot?: SelfhostBrowserProviderOptions['deleteLocalSessionSnapshot'];
}): LocalHarness {
  const harness = {
    provider: undefined as unknown as SelfhostBrowserProvider,
    lastPage: undefined as unknown as FakePage,
    lastBrowser: undefined as unknown as FakeBrowser,
    lastContext: undefined as unknown as FakeContext,
    lastWindow: undefined as FakeWindow | undefined,
    cleanupCalls: { count: 0 },
    launchCount: { count: 0 },
    initialStates: [] as unknown[],
    failNextLaunch: { value: false },
  };
  const launcher: LocalBrowserLauncherSeam = {
    async launch(args) {
      harness.launchCount.count += 1;
      harness.initialStates.push(args.initialState);
      if (harness.failNextLaunch.value) {
        harness.failNextLaunch.value = false;
        throw new Error('launch failed');
      }
      const page = new FakePage();
      const context = new FakeContext(page);
      const browser = new FakeBrowser(context);
      const win = fakeWindow({ ensureMinimized: options.ensureMinimizedWindow === true });
      harness.lastPage = page;
      harness.lastBrowser = browser;
      harness.lastContext = context;
      harness.lastWindow = win;
      return {
        browser: browser as unknown as Browser,
        context: context as unknown as BrowserContext,
        page: page as unknown as Page,
        providerSessionRef: 'ud-session',
        ...(options.withWindow === false ? {} : { window: win }),
        cleanup: async () => {
          harness.cleanupCalls.count += 1;
          await browser.close();
        },
      };
    },
  };
  const provider = createSelfhostBrowserProvider({
    docker: {
      listContainersByLabel: async () => [],
    } as unknown as SelfhostBrowserProviderOptions['docker'],
    image: 'unused',
    signingSecret: 'test-secret',
    localLauncher: launcher,
    ...(options.maxConcurrency === undefined ? {} : { maxConcurrency: options.maxConcurrency }),
    ...(options.onSessionQueued === undefined ? {} : { onSessionQueued: options.onSessionQueued }),
    ...(options.onSessionAcquired === undefined
      ? {}
      : { onSessionAcquired: options.onSessionAcquired }),
    ...(options.onSessionAbandoned === undefined
      ? {}
      : { onSessionAbandoned: options.onSessionAbandoned }),
    ...(options.onWindowStateChanged === undefined
      ? {}
      : { onWindowStateChanged: options.onWindowStateChanged }),
    ...(options.onUnexpectedSessionClose === undefined
      ? {}
      : { onUnexpectedSessionClose: options.onUnexpectedSessionClose }),
    ...(options.db === undefined ? {} : { db: options.db }),
    ...(options.saveLocalSessionSnapshot === undefined
      ? {}
      : { saveLocalSessionSnapshot: options.saveLocalSessionSnapshot }),
    ...(options.loadLocalSessionSnapshot === undefined
      ? {}
      : { loadLocalSessionSnapshot: options.loadLocalSessionSnapshot }),
    ...(options.deleteLocalSessionSnapshot === undefined
      ? {}
      : { deleteLocalSessionSnapshot: options.deleteLocalSessionSnapshot }),
  });
  if (options.onSessionReleased !== undefined) {
    provider.onSessionReleased(options.onSessionReleased);
  }
  harness.provider = provider;
  return harness;
}

function params(): CreateBrowserSessionParams {
  return {
    workspaceId: 'ws-1',
    ownerActorId: 'actor-1',
    mode: 'automation',
    allowedDomains: [],
    maxDurationSec: 60,
    idleTimeoutSec: 60,
  };
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!check()) throw new Error('waitFor timed out');
}

describe('local provider window control', () => {
  it('delegates show/hide/get to the per-session window controller and emits window state', async () => {
    const events: Array<{ state: string; visible: boolean }> = [];
    const h = makeLocalProvider({
      onWindowStateChanged: (info) => {
        events.push({ state: info.state, visible: info.visible });
      },
    });
    const handle = await h.provider.createSession(params());

    const shown = await h.provider.showWindow?.(handle.sessionId, { focus: true });
    expect(shown).toMatchObject({ available: true, visible: true, state: 'normal' });
    expect(events.at(-1)).toEqual({ state: 'normal', visible: true });

    const hidden = await h.provider.hideWindow?.(handle.sessionId);
    expect(hidden).toMatchObject({ available: true, visible: false, state: 'minimized' });
    expect(events.at(-1)).toEqual({ state: 'minimized', visible: false });

    const got = await h.provider.getWindowState?.(handle.sessionId);
    expect(got?.state).toBe('minimized');

    await h.provider.dispose();
  });

  it('returns unavailable when the session has no window controller', async () => {
    const h = makeLocalProvider({ withWindow: false });
    const handle = await h.provider.createSession(params());
    expect(await h.provider.getWindowState?.(handle.sessionId)).toMatchObject({
      available: false,
      visible: false,
      state: 'unavailable',
    });
    await h.provider.dispose();
  });
});

describe('page close resync (guardrail 2)', () => {
  it('re-points the active page and emits when the active tab closes', async () => {
    const h = makeLocalProvider({});
    const handle = await h.provider.createSession(params());
    const activePages: unknown[] = [];
    h.provider.onActivePageChanged((_sid, page) => activePages.push(page));

    const ctx = h.lastContext;
    const page2 = await ctx.newPage(); // registers t2, emits active
    const tabs = await h.provider.tabs(handle.sessionId);
    expect(tabs.map((t) => t.tabId)).toEqual(['t1', 't2']);
    await h.provider.switchTab(handle.sessionId, 't2');
    expect(activePages.at(-1)).toBe(page2);

    await page2.close();
    // Active page resynced to the remaining tab (t1) and emitted.
    await waitFor(() => activePages.at(-1) !== page2 && activePages.length >= 2);
    expect(activePages.at(-1)).toBe(h.lastPage);

    await h.provider.dispose();
  });

  it('conjures a fresh page when the last page closes', async () => {
    const h = makeLocalProvider({});
    const handle = await h.provider.createSession(params());
    const activePages: unknown[] = [];
    h.provider.onActivePageChanged((_sid, page) => activePages.push(page));

    const first = h.lastPage;
    await first.close();
    await waitFor(() => activePages.length > 0 && activePages.at(-1) !== first);
    expect(activePages.at(-1)).not.toBe(first);

    await h.provider.dispose();
  });
});

describe('unexpected browser close (guardrail 4)', () => {
  it('notifies the close callback, release listeners and cleans up', async () => {
    const released: Array<{ sessionId: string; reason: string }> = [];
    const unexpected: Array<{ sessionId: string; reason: string }> = [];
    const h = makeLocalProvider({
      onUnexpectedSessionClose: (sessionId, reason) => {
        unexpected.push({ sessionId, reason });
      },
      onSessionReleased: (sessionId, reason) => released.push({ sessionId, reason }),
    });
    const handle = await h.provider.createSession(params());
    // Simulate an OS-level window close: the browser disconnects on its own.
    h.lastBrowser.emit('disconnected');
    await waitFor(() => unexpected.length === 1 && released.length === 1);
    expect(unexpected[0]?.sessionId).toBe(handle.sessionId);
    await waitFor(() => h.cleanupCalls.count >= 1);
    expect(h.cleanupCalls.count).toBeGreaterThanOrEqual(1);
    await waitFor(() => h.provider.liveCount === 0);
    expect(h.provider.liveCount).toBe(0);
  });
});

describe('queue telemetry when the pool is full (guardrail 3)', () => {
  it('emits browser_queue_waiting with waitingAhead and resolves after release', async () => {
    const queued: Array<{ waitingAhead?: number }> = [];
    const h = makeLocalProvider({
      maxConcurrency: 1,
      onSessionQueued: (info) => {
        queued.push({ waitingAhead: info.waitingAhead });
      },
    });
    const first = await h.provider.createSession(params());
    const secondPromise = h.provider.createSession({
      ...params(),
      runContext: { runId: 'run-1', nodeId: 'step-1', attempt: 1 },
    });
    await waitFor(() => queued.length === 1);
    expect(queued[0]?.waitingAhead).toBe(0);
    await h.provider.releaseSession(first.sessionId, 'done');
    const second = await secondPromise;
    expect(second.sessionId).toBeTruthy();
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Gateway interactive gate                                                    */
/* -------------------------------------------------------------------------- */

describe('gateway isInteractiveAllowed / hasToolInFlight', () => {
  it('fails closed for a session the gateway does not track (R2 05)', () => {
    const gateway = createBrowserMcpGateway({
      provider: {} as never,
      signingSecret: 'test-secret',
    });
    // Untracked (no proven human wait) is refused; human_login exemptions live in the routes.
    expect(gateway.isInteractiveAllowed('untracked-session')).toBe(false);
    expect(gateway.hasToolInFlight('untracked-session')).toBe(false);
  });
});

describe('local reapOrphans never touches Docker (R1 01)', () => {
  it('delegates to the local launcher reap and skips Docker enumeration entirely', async () => {
    let dockerListCalls = 0;
    let localReapCalls = 0;
    const provider = createSelfhostBrowserProvider({
      docker: {
        listContainersByLabel: async () => {
          dockerListCalls += 1;
          return ['some-other-workspace-container'];
        },
      } as unknown as SelfhostBrowserProviderOptions['docker'],
      image: 'unused',
      signingSecret: 'test-secret',
      localLauncher: {
        async launch() {
          throw new Error('launch is not used in this test');
        },
        async reapOrphans() {
          localReapCalls += 1;
          return 2;
        },
      },
    });
    const removed = await provider.reapOrphans();
    expect(removed).toBe(2);
    expect(localReapCalls).toBe(1);
    expect(dockerListCalls).toBe(0);
    await provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 02: incremental snapshots + closed -> reopen                 */
/* -------------------------------------------------------------------------- */

/** Minimal in-memory stand-in for the drizzle query builder used by the provider. */
function createFakeDb(initialRows: Array<Record<string, unknown>> = []) {
  const rows = initialRows.map((row) => ({ ...row }));
  let mode = '';
  let setValues: Record<string, unknown> = {};
  // Test-only hooks (R3 01/N4): fire a callback at the exact DB-step the probe targets, and
  // optionally filter which rows an UPDATE affects (to simulate an atomic WHERE that matches 0
  // rows — e.g. a stale reopen generation).
  let updateGuard: ((row: Record<string, unknown>) => boolean) | undefined;
  // Test-only: reject the NEXT `UPDATE ... RETURNING` once, to prove a terminal-write failure is
  // surfaced rather than folded into `false` (R5 02).
  let rejectNextUpdate: Error | undefined;
  const hooks: { onInsert?: () => void; onUpdate?: () => void } = {};
  const applySet = (): Record<string, unknown>[] => {
    if (mode !== 'update') return rows;
    let matched = rows;
    if (updateGuard !== undefined) {
      const guard = updateGuard;
      updateGuard = undefined;
      matched = rows.filter(guard);
    }
    for (const row of matched) Object.assign(row, setValues);
    return matched;
  };
  const builder: Record<string, unknown> = {
    select() {
      mode = 'select';
      return builder;
    },
    from() {
      return builder;
    },
    where() {
      return builder;
    },
    limit() {
      return Promise.resolve(mode === 'select' ? rows.map((row) => ({ ...row })) : []);
    },
    update() {
      mode = 'update';
      return builder;
    },
    set(values: Record<string, unknown>) {
      setValues = values;
      return builder;
    },
    insert() {
      mode = 'insert';
      return builder;
    },
    values(values: Record<string, unknown>) {
      if (mode === 'insert' && !rows.some((row) => row.id === values.id)) rows.push({ ...values });
      return builder;
    },
    delete() {
      mode = 'delete';
      return builder;
    },
    onConflictDoNothing() {
      hooks.onInsert?.();
      return Promise.resolve();
    },
    returning() {
      hooks.onUpdate?.();
      if (rejectNextUpdate !== undefined) {
        const error = rejectNextUpdate;
        rejectNextUpdate = undefined;
        throw error;
      }
      if (mode === 'delete') {
        rows.length = 0;
        return Promise.resolve([]);
      }
      const matched = applySet();
      return Promise.resolve(matched.map((row) => ({ id: row.id })));
    },
    then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
      if (mode === 'delete') rows.length = 0;
      else applySet();
      return Promise.resolve(undefined).then(resolve, reject);
    },
    catch(onRejected: (e: unknown) => unknown) {
      if (mode === 'delete') rows.length = 0;
      else applySet();
      return Promise.resolve(undefined).catch(onRejected);
    },
  };
  return {
    db: builder as unknown as SelfhostBrowserProviderOptions['db'],
    rows,
    hooks,
    setUpdateGuard(guard: (row: Record<string, unknown>) => boolean) {
      updateGuard = guard;
    },
    rejectNextUpdateOnce(error: Error) {
      rejectNextUpdate = error;
    },
  };
}

function emptyState(): SerializedBrowserState {
  return {
    schemaVersion: 1,
    storageState: { cookies: [], origins: [] },
    sessionStorageByOrigin: {},
    capturedAt: new Date().toISOString(),
  };
}

async function closeUnexpectedly(h: LocalHarness): Promise<void> {
  h.lastBrowser.emit('disconnected');
  await waitFor(() => h.provider.liveCount === 0);
}

describe('incremental encrypted snapshots + closed -> reopen (R2 02)', () => {
  it('saves a snapshot before human wait, after navigation, and before hand-back', async () => {
    const states: SerializedBrowserState[] = [];
    const h = makeLocalProvider({
      saveLocalSessionSnapshot: async ({ state }) => {
        states.push(state);
      },
    });
    const handle = await h.provider.createSession(params());
    expect(states).toHaveLength(0);

    await h.provider.setSessionStatus(handle.sessionId, 'awaiting_human_login');
    expect(states).toHaveLength(1);

    await h.provider.setSessionStatus(handle.sessionId, 'active');
    expect(states).toHaveLength(2);

    // A real (non-about:blank) navigation is a snapshot boundary.
    h.lastPage.currentUrl = 'https://example.com/';
    await h.provider.goto(handle.sessionId, 'https://example.com/');
    expect(states).toHaveLength(3);

    await h.provider.dispose();
  });

  it('keeps a reopenable marker on OS close but deletes the temp snapshot on explicit release', async () => {
    const fake = createFakeDb();
    const deleted: string[] = [];
    const h = makeLocalProvider({
      db: fake.db,
      saveLocalSessionSnapshot: vi.fn(async () => undefined),
      deleteLocalSessionSnapshot: async ({ sessionId }) => {
        deleted.push(sessionId);
      },
    });
    const handle = await h.provider.createSession(params());

    // OS close -> still closed and recoverable, temp snapshot kept.
    await closeUnexpectedly(h);
    const afterOsClose = await h.provider.getRecoverableSessionRecord?.(handle.sessionId);
    expect(afterOsClose?.recoverable).toBe(true);
    expect(afterOsClose?.closeReason).toBe('user_closed');
    expect(deleted).toHaveLength(0);

    // Explicit release of an anonymous session -> non-reopenable and temp snapshot deleted.
    const h2 = makeLocalProvider({
      db: createFakeDb().db,
      saveLocalSessionSnapshot: vi.fn(async () => undefined),
      deleteLocalSessionSnapshot: async ({ sessionId }) => {
        deleted.push(sessionId);
      },
    });
    const handle2 = await h2.provider.createSession(params());
    await h2.provider.releaseSession(handle2.sessionId, 'operator_release');
    const afterRelease = await h2.provider.getRecoverableSessionRecord?.(handle2.sessionId);
    expect(afterRelease?.recoverable).toBe(false);
    expect(afterRelease?.closeReason).toBe('operator_release');
    expect(deleted).toContain(handle2.sessionId);

    await h.provider.dispose();
    await h2.provider.dispose();
  });

  it('reopens the same session id, injects the saved snapshot, and rotates tickets', async () => {
    const saved = emptyState();
    saved.storageState.cookies = [
      { name: 'sid', value: 'cookie-value', domain: 'example.com', path: '/' },
    ];
    const fake = createFakeDb();
    const h = makeLocalProvider({
      db: fake.db,
      saveLocalSessionSnapshot: vi.fn(async () => undefined),
      loadLocalSessionSnapshot: async () => saved,
    });
    const handle = await h.provider.createSession(params());
    const oldTicket = await h.provider.issueLiveViewTicket({
      sessionId: handle.sessionId,
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      interactive: true,
    });

    await closeUnexpectedly(h);

    const launchesBefore = h.launchCount.count;
    const result = await h.provider.reopenLocalSession?.(handle.sessionId, {
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      focus: true,
    });
    expect(h.launchCount.count).toBe(launchesBefore + 1);
    expect(result?.window.state).toBe('normal');

    // Same id, live again, snapshot injected into the fresh persistent context.
    expect(await h.provider.getSession(handle.sessionId)).not.toBeNull();
    expect(h.initialStates.at(-1)).toBeTruthy();
    const flatCookies = h.lastContext.cookiesAdded.flat() as Array<{ name?: string }>;
    expect(flatCookies.some((c) => c.name === 'sid')).toBe(true);

    // The pre-reopen ticket is refused (generation bumped); a minted ticket works.
    expect(() => h.provider.verifyLiveViewTicket(oldTicket.ticket, handle.sessionId)).toThrow();
    const newTicket = await h.provider.issueLiveViewTicket({
      sessionId: handle.sessionId,
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      interactive: true,
    });
    expect(() => h.provider.verifyLiveViewTicket(newTicket.ticket, handle.sessionId)).not.toThrow();
    const claims = await h.provider.consumeLiveViewTicket(
      newTicket.ticket,
      handle.sessionId,
      'actor-1',
      'ws-1',
    );
    expect(claims.sessionId).toBe(handle.sessionId);
    // Consuming the stale ticket also throws.
    await expect(
      h.provider.consumeLiveViewTicket(oldTicket.ticket, handle.sessionId, 'actor-1', 'ws-1'),
    ).rejects.toThrow();

    await h.provider.dispose();
  });

  it('serializes concurrent double reopen into a single launch', async () => {
    const fake = createFakeDb();
    const h = makeLocalProvider({
      db: fake.db,
      saveLocalSessionSnapshot: vi.fn(async () => undefined),
      loadLocalSessionSnapshot: async () => emptyState(),
    });
    const handle = await h.provider.createSession(params());
    await closeUnexpectedly(h);

    const launchesBefore = h.launchCount.count;
    const [a, b] = await Promise.all([
      h.provider.reopenLocalSession?.(handle.sessionId, {
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
      }),
      h.provider.reopenLocalSession?.(handle.sessionId, {
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
      }),
    ]);
    expect(h.launchCount.count).toBe(launchesBefore + 1);
    expect(a?.window.state).toBe('normal');
    expect(b?.window.state).toBe('normal');
    await h.provider.dispose();
  });

  it('rolls back on failure: keeps the row closed, frees the slot, no live session', async () => {
    const fake = createFakeDb();
    const h = makeLocalProvider({
      db: fake.db,
      saveLocalSessionSnapshot: vi.fn(async () => undefined),
      loadLocalSessionSnapshot: async () => emptyState(),
    });
    const handle = await h.provider.createSession(params());
    await closeUnexpectedly(h);

    h.failNextLaunch.value = true;
    await expect(
      h.provider.reopenLocalSession?.(handle.sessionId, {
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
      }),
    ).rejects.toThrow();

    expect(h.provider.liveCount).toBe(0);
    expect(await h.provider.getSession(handle.sessionId)).toBeNull();
    const record = await h.provider.getRecoverableSessionRecord?.(handle.sessionId);
    expect(record?.recoverable).toBe(true);
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 10: full-pool hand-back priority queue                       */
/* -------------------------------------------------------------------------- */

function runContextFor(runId: string): NonNullable<CreateBrowserSessionParams['runContext']> {
  return { runId, nodeId: 'step-1', attempt: 1 };
}

describe('hand-back priority queue (R2 10)', () => {
  it('resumes immediately when a slot is free (status resumed, now active)', async () => {
    const h = makeLocalProvider({ maxConcurrency: 1 });
    const a = await h.provider.createSession({
      ...params(),
      runContext: runContextFor('run-A'),
    });
    await h.provider.setSessionStatus(a.sessionId, 'awaiting_human_login');
    expect(h.provider.getQueueInfo?.(a.sessionId)).toBeNull();

    const result = await h.provider.resumeSessionWithQueueStatus?.(a.sessionId);
    expect(result?.status).toBe('resumed');
    expect((await h.provider.getSession(a.sessionId))?.status).toBe('active');
    await h.provider.dispose();
  });

  it('queues a hand-back at the front (priority) and lets it win the slot before a normal waiter', async () => {
    const queued: Array<{ runId: string; waitingAhead?: number }> = [];
    const acquired: string[] = [];
    const abandoned: string[] = [];
    const h = makeLocalProvider({
      maxConcurrency: 1,
      onSessionQueued: (info) => {
        queued.push({ runId: info.runId, waitingAhead: info.waitingAhead });
      },
      onSessionAcquired: (info) => {
        acquired.push(info.runId);
      },
      onSessionAbandoned: (info) => {
        abandoned.push(info.runId);
      },
    });
    const a = await h.provider.createSession({ ...params(), runContext: runContextFor('run-A') });
    await h.provider.setSessionStatus(a.sessionId, 'awaiting_human_login');
    // B holds the only slot.
    const b = await h.provider.createSession(params());

    // A hands back while the pool is full: priority waiter, position 1, nothing ahead.
    const resume = await h.provider.resumeSessionWithQueueStatus?.(a.sessionId);
    expect(resume?.status).toBe('queued');
    if (resume?.status !== 'queued') throw new Error('expected a queued resume');
    expect(resume.waitingAhead).toBe(0);
    expect(resume.queuePosition).toBe(1);
    expect(h.provider.getQueueInfo?.(a.sessionId)).toMatchObject({
      queued: true,
      waitingAhead: 0,
      queuePosition: 1,
    });
    expect(queued.find((q) => q.runId === 'run-A')?.waitingAhead).toBe(0);

    // C (ordinary create) queues behind A even though it arrived later in wall-clock order.
    const cPromise = h.provider.createSession({ ...params(), runContext: runContextFor('run-C') });
    await waitFor(() => queued.some((q) => q.runId === 'run-C'));
    expect(queued.find((q) => q.runId === 'run-C')?.waitingAhead).toBe(1);

    // Releasing B hands the slot to A (priority) first, then C.
    await h.provider.releaseSession(b.sessionId, 'done');
    await resume.ready;
    expect(acquired[0]).toBe('run-A');
    expect((await h.provider.getSession(a.sessionId))?.status).toBe('active');
    expect(h.provider.getQueueInfo?.(a.sessionId)).toBeNull();
    expect(acquired).not.toContain('run-C');

    await h.provider.releaseSession(a.sessionId, 'done');
    const c = await cPromise;
    expect(acquired).toContain('run-C');
    expect(acquired.indexOf('run-A')).toBeLessThan(acquired.indexOf('run-C'));
    expect(c.sessionId).toBeTruthy();
    expect(abandoned).toHaveLength(0);
    await h.provider.dispose();
  });

  it('abandons a queued hand-back on cancel and lets the ordinary waiter take the freed slot', async () => {
    const queued: Array<{ runId: string; waitingAhead?: number }> = [];
    const acquired: string[] = [];
    const abandoned: string[] = [];
    const h = makeLocalProvider({
      maxConcurrency: 1,
      onSessionQueued: (info) => {
        queued.push({ runId: info.runId, waitingAhead: info.waitingAhead });
      },
      onSessionAcquired: (info) => {
        acquired.push(info.runId);
      },
      onSessionAbandoned: (info) => {
        abandoned.push(info.runId);
      },
    });
    const a = await h.provider.createSession({ ...params(), runContext: runContextFor('run-A') });
    await h.provider.setSessionStatus(a.sessionId, 'awaiting_human_login');
    const b = await h.provider.createSession(params());

    const resume = await h.provider.resumeSessionWithQueueStatus?.(a.sessionId);
    expect(resume?.status).toBe('queued');
    const cPromise = h.provider.createSession({ ...params(), runContext: runContextFor('run-C') });
    await waitFor(() => queued.some((q) => q.runId === 'run-C'));

    // Cancel A while it is queued: the resume waiter is abandoned (telemetry + cleanup).
    await h.provider.releaseSession(a.sessionId, 'aborted');
    expect(abandoned).toContain('run-A');
    expect(h.provider.getQueueInfo?.(a.sessionId)).toBeNull();

    // B releases; C (the only remaining waiter) now takes the slot.
    await h.provider.releaseSession(b.sessionId, 'done');
    const c = await cPromise;
    expect(acquired).toContain('run-C');
    expect(acquired).not.toContain('run-A');
    expect(c.sessionId).toBeTruthy();
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R1 08: per-session stall monitor + runtime telemetry            */
/* -------------------------------------------------------------------------- */

describe('session stall monitor runtime wiring (R1 08)', () => {
  it('exposes a per-session monitor and real runtime telemetry (frames, active URL, tab count)', async () => {
    const h = makeLocalProvider({});
    const session = await h.provider.createSession(params());
    const monitor = h.provider.getSessionStallMonitor?.(session.sessionId);
    expect(monitor).toBeTruthy();
    expect(h.provider.getSessionRuntimeInfo?.('missing')).toBeNull();

    const before = h.provider.getSessionRuntimeInfo?.(session.sessionId);
    expect(before).toMatchObject({ lastFrameAtMs: null, frameStalled: false, tabCount: 1 });

    h.lastPage.currentUrl = 'https://example.com/dashboard';
    monitor?.noteFrame();
    const after = h.provider.getSessionRuntimeInfo?.(session.sessionId);
    expect(typeof after?.lastFrameAtMs).toBe('number');
    expect(after?.frameStalled).toBe(false);
    expect(after?.activeUrl).toBe('https://example.com/dashboard');
    expect(after?.tabCount).toBe(1);

    await h.provider.dispose();
  });

  it('syncs the window state on show/hide so a minimized window never false-reports a stall', async () => {
    const h = makeLocalProvider({});
    const session = await h.provider.createSession(params());
    const monitor = h.provider.getSessionStallMonitor?.(session.sessionId)!;
    monitor.attachViewer();
    monitor.noteFrame();

    await h.provider.hideWindow?.(session.sessionId);
    expect(monitor.getWindowState()).toBe('minimized');
    expect(h.provider.getSessionRuntimeInfo?.(session.sessionId)?.frameStalled).toBe(false);

    await h.provider.showWindow?.(session.sessionId, { focus: true });
    expect(monitor.getWindowState()).toBe('normal');
    await h.provider.dispose();
  });

  it('emits a frameStalled transition on the window-state channel and clears it when minimized', async () => {
    vi.useFakeTimers();
    try {
      const events: Array<{ frameStalled?: boolean; stalledSinceMs?: number }> = [];
      const h = makeLocalProvider({
        onWindowStateChanged: (info) => {
          if (info.frameStalled !== undefined) {
            events.push({ frameStalled: info.frameStalled, stalledSinceMs: info.stalledSinceMs });
          }
        },
      });
      const session = await h.provider.createSession(params());
      const monitor = h.provider.getSessionStallMonitor?.(session.sessionId)!;
      monitor.attachViewer();
      monitor.noteFrame();

      // Silence past the 4000ms threshold with a failing CDP probe => stall flips on.
      await vi.advanceTimersByTimeAsync(5_500);
      expect(h.provider.getSessionRuntimeInfo?.(session.sessionId)?.frameStalled).toBe(true);
      expect(events.some((e) => e.frameStalled === true)).toBe(true);

      // Hiding the window clears the stall (a hidden window cannot be "frozen on screen").
      await h.provider.hideWindow?.(session.sessionId);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.provider.getSessionRuntimeInfo?.(session.sessionId)?.frameStalled).toBe(false);
      expect(events.at(-1)?.frameStalled).toBe(false);

      await h.provider.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reclaims the per-session monitor on release (no leaked timer or viewer)', async () => {
    const h = makeLocalProvider({});
    const session = await h.provider.createSession(params());
    const monitor = h.provider.getSessionStallMonitor?.(session.sessionId)!;
    monitor.attachViewer();
    expect(monitor.getViewerCount()).toBe(1);

    await h.provider.releaseSession(session.sessionId, 'done');
    expect(h.provider.getSessionRuntimeInfo?.(session.sessionId)).toBeNull();
    expect(h.provider.getSessionStallMonitor?.(session.sessionId)).toBeNull();
    // The monitor is disposed: no stall state survives the released browser.
    expect(monitor.getState().frameStalled).toBe(false);
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 02 / N4: reopen rollback + persisted generation              */
/* -------------------------------------------------------------------------- */

function deferredSnapshotSink() {
  let holdNext = false;
  const pending: Array<() => void> = [];
  return {
    save: async (_params: unknown): Promise<void> => {
      if (!holdNext) return;
      holdNext = false;
      await new Promise<void>((resolve) => pending.push(resolve));
    },
    holdNext(): void {
      holdNext = true;
    },
    pendingCount(): number {
      return pending.length;
    },
    releaseAll(): void {
      const queued = pending.splice(0);
      for (const resolve of queued) resolve();
    },
  };
}

function localReopenHarness(extra: Parameters<typeof makeLocalProvider>[0] = {}): LocalHarness {
  return makeLocalProvider({
    saveLocalSessionSnapshot: vi.fn(async () => undefined),
    loadLocalSessionSnapshot: async () => emptyState(),
    ...extra,
  });
}

describe('reopen rollback and persisted generation (R2 02 / N4)', () => {
  it('a failed reopen keeps the closed row and the old generation (retryable)', async () => {
    const fake = createFakeDb();
    const h = localReopenHarness({ db: fake.db });
    const handle = await h.provider.createSession(params());
    await closeUnexpectedly(h);

    const before = await h.provider.getRecoverableSessionRecord!(handle.sessionId);
    expect(before?.recoverable).toBe(true);
    expect(before?.reopenGeneration ?? 0).toBe(0);

    h.failNextLaunch.value = true;
    await expect(
      h.provider.reopenLocalSession!(handle.sessionId, {
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
      }),
    ).rejects.toThrow();

    expect(h.provider.liveCount).toBe(0);
    expect(await h.provider.getSession(handle.sessionId)).toBeNull();
    const after = await h.provider.getRecoverableSessionRecord!(handle.sessionId);
    // Still closed + still reopenable + generation not advanced: a retry starts from 1, not 2.
    expect(after?.recoverable).toBe(true);
    expect(after?.status).toBe('closed');
    expect(after?.reopenGeneration ?? 0).toBe(0);
    await h.provider.dispose();
  });

  it('a non-paused reopen mints a read-only (non-interactive) ticket', async () => {
    const fake = createFakeDb();
    const h = localReopenHarness({ db: fake.db });
    const handle = await h.provider.createSession(params());
    await closeUnexpectedly(h);

    const result = await h.provider.reopenLocalSession!(handle.sessionId, {
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
    });
    expect(result.window.state).toBe('normal');
    expect(result.ticket?.interactive).toBe(false);
    await h.provider.dispose();
  });

  it('persists reopenGeneration across provider restarts and never resets to 1', async () => {
    const fake = createFakeDb();

    // Provider A: new session + OS close → generation seeded 0.
    const a = localReopenHarness({ db: fake.db });
    const handle = await a.provider.createSession(params());
    await closeUnexpectedly(a);
    expect((await a.provider.getRecoverableSessionRecord!(handle.sessionId))?.reopenGeneration ?? 0).toBe(0);
    await a.provider.dispose();

    // Provider B (a restart): reopen → generation 1.
    const b = localReopenHarness({ db: fake.db });
    expect((await b.provider.getRecoverableSessionRecord!(handle.sessionId))?.reopenGeneration ?? 0).toBe(0);
    await b.provider.reopenLocalSession!(handle.sessionId, { workspaceId: 'ws-1', ownerActorId: 'actor-1' });
    expect((await b.provider.getRecoverableSessionRecord!(handle.sessionId))?.reopenGeneration ?? 0).toBe(1);
    await closeUnexpectedly(b);
    expect((await b.provider.getRecoverableSessionRecord!(handle.sessionId))?.reopenGeneration ?? 0).toBe(1);
    await b.provider.dispose();

    // Provider C (another restart): reopen → generation 2, NOT 1.
    const c = localReopenHarness({ db: fake.db });
    expect((await c.provider.getRecoverableSessionRecord!(handle.sessionId))?.reopenGeneration ?? 0).toBe(1);
    await c.provider.reopenLocalSession!(handle.sessionId, { workspaceId: 'ws-1', ownerActorId: 'actor-1' });
    expect((await c.provider.getRecoverableSessionRecord!(handle.sessionId))?.reopenGeneration ?? 0).toBe(2);
    await c.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 03: injectState must not replace the persistent root context */
/* -------------------------------------------------------------------------- */

describe('local injectState keeps the persistent root context (R2 03)', () => {
  it('applies state in place on a pristine local page instead of recreating/closing the context', async () => {
    const h = makeLocalProvider({});
    const handle = await h.provider.createSession(params());
    // The launched local page starts pristine (about:blank), the exact case that used to be
    // mistaken for a disposable context and get torn down.
    expect(h.lastPage.url()).toBe('about:blank');
    const originalContext = h.lastContext;
    let closed = 0;
    originalContext.on('close', () => {
      closed += 1;
    });

    const state = emptyState();
    state.storageState.cookies = [
      { name: 'sid', value: 'v', domain: 'example.com', path: '/' },
    ] as unknown as SerializedBrowserState['storageState']['cookies'];

    await h.provider.injectState!(handle.sessionId, state, {
      preserveRootContext: true,
      targetUrl: 'https://example.com/',
    });

    // The headed browser (persistent root) must survive: same context, no close, session live.
    expect(h.lastContext).toBe(originalContext);
    expect(closed).toBe(0);
    expect(h.provider.liveCount).toBe(1);
    const cookies = (originalContext.cookiesAdded as unknown[][]).flat() as Array<{ name?: string }>;
    expect(cookies.some((cookie) => cookie.name === 'sid')).toBe(true);
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 04: live reopen must honor the caller's focus intent          */
/* -------------------------------------------------------------------------- */

describe('live reopen honors focus (R2 04)', () => {
  it('passes focus:false through to the window controller instead of forcing focus', async () => {
    const h = makeLocalProvider({});
    const handle = await h.provider.createSession(params());
    const win = h.lastWindow!;
    win.focusCalls.length = 0;

    const result = await h.provider.reopenLocalSession!(handle.sessionId, {
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      focus: false,
    });

    expect(result.window.state).toBe('normal');
    expect(win.focusCalls.at(-1)).toBe(false);
    expect(win.focusCalls).not.toContain(true);
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 07: one teardown for concurrent close signals                 */
/* -------------------------------------------------------------------------- */

describe('single claimed teardown (R2 07)', () => {
  it('context.close + browser.disconnected in one tick yield one onGone / one closed SSE / one release', async () => {
    const unexpected: string[] = [];
    const closedEvents: string[] = [];
    const released: string[] = [];
    const h = makeLocalProvider({
      onUnexpectedSessionClose: (sessionId) => {
        unexpected.push(sessionId);
      },
      onWindowStateChanged: (info) => {
        if (info.state === 'closed') closedEvents.push(info.sessionId);
      },
      onSessionReleased: (sessionId) => released.push(sessionId),
    });
    const handle = await h.provider.createSession(params());

    // Both terminal signals arrive before the first teardown's microtask runs.
    h.lastBrowser.emit('disconnected');
    h.lastContext.emit('close');

    await waitFor(() => h.provider.liveCount === 0);
    await waitFor(() => h.cleanupCalls.count >= 1);

    expect(unexpected).toHaveLength(1);
    expect(unexpected[0]).toBe(handle.sessionId);
    expect(closedEvents).toHaveLength(1);
    expect(released).toHaveLength(1);
    expect(h.provider.liveCount).toBe(0);
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 08: OS manual minimize reconciles the stall monitor           */
/* -------------------------------------------------------------------------- */

describe('OS manual minimize reconciles the stall monitor (R2 08)', () => {
  it('syncs the monitor from getWindowState and emits exactly once per real flip', async () => {
    const events: Array<{ state: string; visible: boolean }> = [];
    const h = makeLocalProvider({
      onWindowStateChanged: (info) => {
        events.push({ state: info.state, visible: info.visible });
      },
    });
    const handle = await h.provider.createSession(params());
    const monitor = h.provider.getSessionStallMonitor!(handle.sessionId)!;
    monitor.attachViewer();
    monitor.noteFrame();
    const before = events.length;

    // The operator minimizes the window with the OS (no show/hide command reaches us).
    h.lastWindow!.setExternalState('minimized');
    const got = await h.provider.getWindowState!(handle.sessionId);
    expect(got.state).toBe('minimized');
    expect(monitor.getWindowState()).toBe('minimized');
    expect(events.length).toBe(before + 1);
    expect(events.at(-1)).toEqual({ state: 'minimized', visible: false });

    // Reading again at the same state must not re-emit.
    await h.provider.getWindowState!(handle.sessionId);
    expect(events.length).toBe(before + 1);
    await h.provider.dispose();
  });

  it('re-checks the launch minimize at session creation (R2 12)', async () => {
    const h = makeLocalProvider({ ensureMinimizedWindow: true });
    const handle = await h.provider.createSession(params());
    expect(h.lastWindow!.ensureMinimizedCalls).toBeGreaterThanOrEqual(1);
    expect(h.provider.getSessionStallMonitor!(handle.sessionId)!.getWindowState()).toBe('minimized');
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 09: resume keeps the operator's foreground tab                */
/* -------------------------------------------------------------------------- */

describe('resume keeps the operator foreground tab (R2 09)', () => {
  it('keeps the old tab the operator chose when every page reads hidden', async () => {
    const h = makeLocalProvider({});
    const handle = await h.provider.createSession(params());
    const t1 = h.lastPage;
    const t2 = await h.lastContext.newPage(); // registers t2 as the newest tab
    await h.provider.switchTab(handle.sessionId, 't2');
    // The operator deliberately switches back to the OLD tab, then the window is parked.
    await h.provider.switchTab(handle.sessionId, 't1');
    expect(await h.provider.pageFor(handle.sessionId)).toBe(t1);

    await h.provider.setSessionStatus(handle.sessionId, 'awaiting_human_login');
    await h.provider.resumeSessionWithQueueStatus!(handle.sessionId);

    // Every page reads hidden on resume, so the fallback must prefer the foreground page the
    // operator chose — never the last-created page (t2).
    expect(await h.provider.pageFor(handle.sessionId)).toBe(t1);
    expect(await h.provider.pageFor(handle.sessionId)).not.toBe(t2);
    await h.provider.dispose();
  });

  it('never conjures a new page while a teardown owns the zero-page record', async () => {
    const h = makeLocalProvider({});
    const handle = await h.provider.createSession(params());

    let newPageCalls = 0;
    const ctx = h.lastContext;
    const originalNewPage = ctx.newPage.bind(ctx);
    ctx.newPage = async (): Promise<FakePage> => {
      newPageCalls += 1;
      return originalNewPage();
    };

    // Closing the only page while `closing` is true (teardown in flight) must not newPage.
    const release = h.provider.releaseSession(handle.sessionId, 'done');
    await h.lastPage.close();
    await release;

    expect(newPageCalls).toBe(0);
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 14: local egress policy validated before launch               */
/* -------------------------------------------------------------------------- */

describe('local egress policy validation (R2 14)', () => {
  it('rejects a direct snapshot that resolves DNS remotely before launch', async () => {
    const h = makeLocalProvider({});
    const bad = { ...params(), egress: { kind: 'direct' as const, remoteDns: true } };
    await expect(h.provider.createSession(bad)).rejects.toThrow(/远程 DNS|本机/);
    expect(h.launchCount.count).toBe(0);
    await h.provider.dispose();
  });

  it('rejects unsupported workspace/site egress rules before launch', async () => {
    const h = makeLocalProvider({});
    const bad = {
      ...params(),
      egress: { kind: 'direct' as const, rules: [{ id: 'r1' }] } as unknown as CreateBrowserSessionParams['egress'],
    };
    await expect(h.provider.createSession(bad)).rejects.toThrow(/站点|本机/);
    expect(h.launchCount.count).toBe(0);
    await h.provider.dispose();
  });

  it('rejects a relay-mode snapshot even when kind is direct', async () => {
    const h = makeLocalProvider({});
    const bad = {
      ...params(),
      egress: { kind: 'direct' as const, mode: 'relay' } as unknown as CreateBrowserSessionParams['egress'],
    };
    await expect(h.provider.createSession(bad)).rejects.toThrow(/relay|本机/);
    expect(h.launchCount.count).toBe(0);
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2 N5: transition generation guards late park/resume writes      */
/* -------------------------------------------------------------------------- */

describe('transition generation guards late park/resume (R2 N5)', () => {
  it('a park whose snapshot finishes AFTER a resume neither frees the slot nor flips to awaiting', async () => {
    const sink = deferredSnapshotSink();
    const queued: string[] = [];
    const h = makeLocalProvider({
      maxConcurrency: 1,
      saveLocalSessionSnapshot: sink.save as unknown as SelfhostBrowserProviderOptions['saveLocalSessionSnapshot'],
      onSessionQueued: (info) => {
        queued.push(info.runId);
      },
    });
    const handle = await h.provider.createSession({ ...params(), runContext: runContextFor('run-A') });

    sink.holdNext();
    const park = h.provider.setSessionStatus(handle.sessionId, 'awaiting_human_login');
    // Wait until the park has actually captured state and is parked on our deferred sink.
    await waitFor(() => sink.pendingCount() > 0);
    // The status still reads `active`; this is exactly when a user clicks "resume". The resume
    // must invalidate the late-arriving park snapshot.
    const resume = await h.provider.resumeSessionWithQueueStatus!(handle.sessionId);
    expect(resume.status).toBe('resumed');
    sink.releaseAll();
    await park;

    expect((await h.provider.getSession(handle.sessionId))?.status).toBe('active');
    expect(h.provider.getQueueInfo!(handle.sessionId)).toBeNull();

    // Slot still held by A: a fresh create must queue (a late park that released the slot would
    // let it acquire immediately and never emit browser_queue_waiting).
    const bPromise = h.provider.createSession({ ...params(), runContext: runContextFor('run-B') });
    await waitFor(() => queued.includes('run-B'));
    expect(queued).toContain('run-B');
    // B stays queued behind A's still-held slot; dispose aborts it.
    void bPromise.catch(() => undefined);
    await h.provider.dispose();
  });

  it('a resume whose snapshot finishes AFTER a close does not overwrite the closed row', async () => {
    const sink = deferredSnapshotSink();
    const fake = createFakeDb();
    const h = makeLocalProvider({
      db: fake.db,
      saveLocalSessionSnapshot: sink.save as unknown as SelfhostBrowserProviderOptions['saveLocalSessionSnapshot'],
    });
    const handle = await h.provider.createSession(params());

    await h.provider.setSessionStatus(handle.sessionId, 'awaiting_human_login');
    expect((await h.provider.getSession(handle.sessionId))?.status).toBe('awaiting_human_login');

    sink.holdNext();
    const resume = h.provider.resumeSessionWithQueueStatus!(handle.sessionId);
    await waitFor(() => sink.pendingCount() > 0);

    // The operator closes the session while the resume's snapshot is still in flight.
    const release = h.provider.releaseSession(handle.sessionId, 'operator');
    sink.releaseAll();
    await resume.catch(() => undefined);
    await release;

    expect(await h.provider.getSession(handle.sessionId)).toBeNull();
    const rec = await h.provider.getRecoverableSessionRecord!(handle.sessionId);
    expect(rec?.status).toBe('closed');
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R3 01: a pre-publication disconnect must not leak a slot/row    */
/* -------------------------------------------------------------------------- */

describe('pre-publication disconnect rolls back the candidate (R3 01 / probe 4)', () => {
  it('aborts + deletes the new row + frees the slot when the browser disconnects inside the insert commit', async () => {
    const fake = createFakeDb();
    const h = makeLocalProvider({ db: fake.db, maxConcurrency: 1 });
    // Fire the disconnect at the exact DB step the old code missed (the insert commit).
    fake.hooks.onInsert = () => h.lastBrowser.emit('disconnected');

    await expect(h.provider.createSession(params())).rejects.toThrow(/disconnected|committed/i);
    expect(h.provider.liveCount).toBe(0);
    expect(fake.rows).toHaveLength(0); // the invalid new row was deleted

    // The slot is free: a fresh create succeeds immediately (no leaked occupancy).
    fake.hooks.onInsert = undefined;
    const ok = await h.provider.createSession(params());
    expect(ok.sessionId).toBeTruthy();
    await h.provider.releaseSession(ok.sessionId, 'done');
    await h.provider.dispose();
  });

  it('restores the old closed row + generation + lastUrl when the browser disconnects inside the reopen commit', async () => {
    const fake = createFakeDb();
    const h = localReopenHarness({ db: fake.db });
    const handle = await h.provider.createSession(params());
    await closeUnexpectedly(h);
    // Give the closed row a lastUrl so we can prove it survives the rollback.
    fake.rows[0]!.checkpointMeta = {
      runtime: 'local',
      closeReason: 'user_closed',
      reopenGeneration: 0,
      lastUrl: 'https://example.com/original',
    };
    const before = await h.provider.getRecoverableSessionRecord!(handle.sessionId);
    expect(before?.reopenGeneration ?? 0).toBe(0);

    fake.hooks.onUpdate = () => h.lastBrowser.emit('disconnected');

    await expect(
      h.provider.reopenLocalSession!(handle.sessionId, {
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
      }),
    ).rejects.toThrow(/disconnected|committed|unavailable/i);

    expect(h.provider.liveCount).toBe(0);
    const after = await h.provider.getRecoverableSessionRecord!(handle.sessionId);
    expect(after?.status).toBe('closed');
    expect(after?.recoverable).toBe(true);
    expect(after?.reopenGeneration ?? 0).toBe(0);
    expect(after?.lastUrl).toBe('https://example.com/original');
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R3 02: explicit release of a closed row blocks reopen (probe 3)  */
/* -------------------------------------------------------------------------- */

describe('explicit release of a closed local row (R3 02 / probe 3)', () => {
  it('transitions user_closed -> terminal, deletes the private snapshot, and refuses reopen', async () => {
    const fake = createFakeDb();
    const deleted: string[] = [];
    const h = localReopenHarness({
      db: fake.db,
      deleteLocalSessionSnapshot: async ({ sessionId }) => {
        deleted.push(sessionId);
      },
    });
    const handle = await h.provider.createSession(params());
    await closeUnexpectedly(h);
    expect((await h.provider.getRecoverableSessionRecord!(handle.sessionId))?.recoverable).toBe(
      true,
    );

    // Owner-verified release of the (now handle-less) closed row.
    const changed = await h.provider.releaseClosedLocalSession!(handle.sessionId, {
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      reason: 'operator_release',
    });
    expect(changed).toBe(true);
    expect(deleted).toContain(handle.sessionId);

    const after = await h.provider.getRecoverableSessionRecord!(handle.sessionId);
    expect(after?.recoverable).toBe(false);
    expect(after?.closeReason).toBe('operator_release');

    await expect(
      h.provider.reopenLocalSession!(handle.sessionId, {
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
      }),
    ).rejects.toThrow(/not reopenable|not found/i);
    await h.provider.dispose();
  });

  it('a bare releaseSession (no owner proof) leaves the closed row recoverable', async () => {
    const fake = createFakeDb();
    const h = localReopenHarness({ db: fake.db });
    const handle = await h.provider.createSession(params());
    await closeUnexpectedly(h);
    // No in-memory record + no owner check => no row mutation (can't prove the tenant).
    await h.provider.releaseSession(handle.sessionId, 'operator_release');
    const after = await h.provider.getRecoverableSessionRecord!(handle.sessionId);
    expect(after?.recoverable).toBe(true);
    expect(after?.closeReason).toBe('user_closed');
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R3 N4: a stale-generation reopen commit affects 0 rows          */
/* -------------------------------------------------------------------------- */

describe('stale reopen generation is rejected atomically (R3 N4)', () => {
  it('a reopen whose persisted generation advanced before commit touches 0 rows and rolls back', async () => {
    const fake = createFakeDb();
    // Simulate a competing instance B reopening to gen=1 and closing again BETWEEN A's read and
    // A's commit: mutate the stored row while A is still loading the snapshot.
    const h = makeLocalProvider({
      db: fake.db,
      saveLocalSessionSnapshot: vi.fn(async () => undefined),
      loadLocalSessionSnapshot: async () => {
        fake.rows[0]!.checkpointMeta = {
          runtime: 'local',
          closeReason: 'user_closed',
          reopenGeneration: 1,
        };
        return emptyState();
      },
    });
    const handle = await h.provider.createSession(params());
    await closeUnexpectedly(h);
    expect((await h.provider.getRecoverableSessionRecord!(handle.sessionId))?.reopenGeneration ?? 0).toBe(0);

    // Mirror the N4 SQL: only the row whose generation still equals A's read (0) may be updated.
    fake.setUpdateGuard(
      (row) =>
        ((row.checkpointMeta as { reopenGeneration?: number } | undefined)?.reopenGeneration ?? 0) ===
          0 &&
        (row.checkpointMeta as { closeReason?: string } | undefined)?.closeReason === 'user_closed',
    );

    await expect(
      h.provider.reopenLocalSession!(handle.sessionId, {
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
      }),
    ).rejects.toThrow(/no longer closed|reopen failed/i);

    expect(h.provider.liveCount).toBe(0);
    // The row still reflects B's newer generation and remains recoverable (A did not clobber it).
    const after = await h.provider.getRecoverableSessionRecord!(handle.sessionId);
    expect(after?.recoverable).toBe(true);
    expect(after?.reopenGeneration ?? 0).toBe(1);
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R3 10: setSessionStatus(active) + resume reuse one transition    */
/* -------------------------------------------------------------------------- */

describe('hand-back resume reuses a pending transition (R3 10 / probe 2)', () => {
  it('setSessionStatus(active) then resumeSessionWithQueueStatus joins the same queued promise', async () => {
    const h = makeLocalProvider({ maxConcurrency: 1 });
    const a = await h.provider.createSession({ ...params(), runContext: runContextFor('run-A') });
    await h.provider.setSessionStatus(a.sessionId, 'awaiting_human_login');
    const b = await h.provider.createSession(params()); // holds the only slot

    // Probe 2: kick off setSessionStatus(active) WITHOUT awaiting, then immediately resume.
    const statusPromise = h.provider.setSessionStatus(a.sessionId, 'active');
    const resume = await h.provider.resumeSessionWithQueueStatus!(a.sessionId);
    expect(resume.status).toBe('queued');
    if (resume.status !== 'queued') throw new Error('expected queued');

    // Releasing B lets the single (not self-cancelled) transition resume A as active.
    await h.provider.releaseSession(b.sessionId, 'done');
    await statusPromise;
    await resume.ready;
    expect((await h.provider.getSession(a.sessionId))?.status).toBe('active');
    expect(h.provider.getQueueInfo!(a.sessionId)).toBeNull();
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R3 12: top-level ensureMinimized is honoured at create           */
/* -------------------------------------------------------------------------- */

describe('top-level ensureMinimized confirmation (R3 12)', () => {
  it('re-confirms minimization via the launch result top-level hook after first navigation', async () => {
    let ensureCalls = 0;
    const page = new FakePage();
    const context = new FakeContext(page);
    const browser = new FakeBrowser(context);
    const win = fakeWindow({});
    const provider = createSelfhostBrowserProvider({
      docker: { listContainersByLabel: async () => [] } as unknown as SelfhostBrowserProviderOptions['docker'],
      image: 'unused',
      signingSecret: 'test-secret',
      localLauncher: {
        async launch() {
          return {
            browser: browser as unknown as Browser,
            context: context as unknown as BrowserContext,
            page: page as unknown as Page,
            providerSessionRef: 'ud-session',
            window: win,
            ensureMinimized: async () => {
              ensureCalls += 1;
              return { available: true, visible: false, state: 'minimized' as const, platform: 'darwin' };
            },
            cleanup: async () => {
              await browser.close();
            },
          };
        },
      },
    });
    const handle = await provider.createSession({ ...params(), initialUrl: 'https://example.com/' });
    expect(ensureCalls).toBeGreaterThanOrEqual(1);
    expect(provider.getSessionStallMonitor!(handle.sessionId)!.getWindowState()).toBe('minimized');
    await provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R3 14: real workspace rules callback is fail-closed for local    */
/* -------------------------------------------------------------------------- */

describe('local launch consults the workspace rules callback (R3 14)', () => {
  function providerWithRules(rules: () => Promise<readonly unknown[]>): {
    provider: SelfhostBrowserProvider;
    launches: { count: number };
  } {
    const launches = { count: 0 };
    const provider = createSelfhostBrowserProvider({
      docker: { listContainersByLabel: async () => [] } as unknown as SelfhostBrowserProviderOptions['docker'],
      image: 'unused',
      signingSecret: 'test-secret',
      egressRelay: {
        relay: {} as never,
        rules,
      } as unknown as SelfhostBrowserProviderOptions['egressRelay'],
      localLauncher: {
        async launch() {
          launches.count += 1;
          throw new Error('launch must not run when egress rules are unsupported');
        },
      },
    });
    return { provider, launches };
  }

  it('refuses to launch when the workspace has non-empty site rules', async () => {
    const { provider, launches } = providerWithRules(async () => [{ id: 'r1' }]);
    await expect(provider.createSession(params())).rejects.toThrow(/站点|代理|规则|本机/);
    expect(launches.count).toBe(0);
    await provider.dispose();
  });

  it('fails closed when the workspace rules read throws', async () => {
    const { provider, launches } = providerWithRules(async () => {
      throw new Error('proxy db down');
    });
    await expect(provider.createSession(params())).rejects.toThrow(/读取工作区代理规则失败|fail-closed/);
    expect(launches.count).toBe(0);
    await provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R4-01: a stale old-instance event must not close a reopened id   */
/* -------------------------------------------------------------------------- */

describe('stale old-instance close does not tear down a reopened session (R4-01)', () => {
  it('keeps the new generation live (with its ticket and slot) after the OLD context closes', async () => {
    const fake = createFakeDb();
    const h = localReopenHarness({ db: fake.db, maxConcurrency: 1 });
    const handle = await h.provider.createSession(params());
    const oldBrowser = h.lastBrowser;
    const oldContext = h.lastContext;

    // OS close of the first generation, then reopen the SAME id as a fresh generation.
    oldBrowser.emit('disconnected');
    await waitFor(() => h.provider.liveCount === 0);
    await h.provider.reopenLocalSession!(handle.sessionId, {
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      focus: true,
    });
    expect(h.provider.liveCount).toBe(1);
    const ticket = await h.provider.issueLiveViewTicket!({
      sessionId: handle.sessionId,
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      interactive: true,
    });

    // A LATE `close` from the OLD, already-dead context must be ignored entirely.
    oldContext.emit('close');
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(h.provider.liveCount).toBe(1);
    expect(await h.provider.getSession(handle.sessionId)).not.toBeNull();
    expect(() => h.provider.verifyLiveViewTicket!(ticket.ticket, handle.sessionId)).not.toThrow();

    // The single slot is still held by the new generation: a competitor queues, not acquires.
    let competitorCreated = false;
    const competitor = h.provider.createSession(params()).then((h2) => {
      competitorCreated = true;
      return h2;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(competitorCreated).toBe(false);

    await h.provider.releaseSession(handle.sessionId, 'done');
    const acquired = await competitor;
    await h.provider.releaseSession(acquired.sessionId, 'done');
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R4 02: explicit release during a disconnect teardown wins        */
/* -------------------------------------------------------------------------- */

describe('explicit release while an OS-disconnect teardown is running (R4 02)', () => {
  it('terminalizes to operator_release (not user_closed) and rejects reopen', async () => {
    const fake = createFakeDb();
    const sink = deferredSnapshotSink();
    const deleted: string[] = [];
    const h = makeLocalProvider({
      db: fake.db,
      saveLocalSessionSnapshot: sink.save as unknown as SelfhostBrowserProviderOptions['saveLocalSessionSnapshot'],
      loadLocalSessionSnapshot: async () => emptyState(),
      deleteLocalSessionSnapshot: async ({ sessionId }) => {
        deleted.push(sessionId);
      },
    });
    const handle = await h.provider.createSession(params());

    // Start an OS-disconnect teardown and hold its bounded snapshot so the teardown is in flight.
    sink.holdNext();
    h.lastBrowser.emit('disconnected');
    await waitFor(() => sink.pendingCount() > 0);
    // The handle is still in memory here (teardown prelude not finished).
    expect(await h.provider.getSession(handle.sessionId)).not.toBeNull();

    // An explicit release arrives DURING the disconnect teardown.
    const release = h.provider.releaseSession(handle.sessionId, 'operator_release');
    sink.releaseAll();
    await release;
    await waitFor(() => h.provider.liveCount === 0);

    const after = await h.provider.getRecoverableSessionRecord!(handle.sessionId);
    expect(after?.closeReason).toBe('operator_release');
    expect(after?.recoverable).toBe(false);
    expect(deleted).toContain(handle.sessionId);
    await expect(
      h.provider.reopenLocalSession!(handle.sessionId, {
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
      }),
    ).rejects.toThrow();
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R4 09: hide records foreground; hand-back emits exactly once     */
/* -------------------------------------------------------------------------- */

describe('hide + hand-back re-points the active page and notifies once (R4 09)', () => {
  it('updates pageFor and the subscriber to the second (foreground) tab, emitting once', async () => {
    const h = makeLocalProvider({});
    const handle = await h.provider.createSession(params());
    const t1 = h.lastPage;
    const t2 = await h.lastContext.newPage();

    let t1Visible = true;
    let t2Visible = false;
    (t1 as unknown as { evaluate: () => Promise<boolean> }).evaluate = async () => t1Visible;
    (t2 as unknown as { evaluate: () => Promise<boolean> }).evaluate = async () => t2Visible;

    // Operator is on tab1; then attach the subscriber (so prior tab-open events are not counted).
    await h.provider.switchTab(handle.sessionId, 't1');
    const events: unknown[] = [];
    h.provider.onActivePageChanged((_sid, page) => events.push(page));

    // Park, then the operator switches to tab2 (which becomes visible) and hides the window.
    await h.provider.setSessionStatus(handle.sessionId, 'awaiting_human_login');
    t1Visible = false;
    t2Visible = true;
    await h.provider.hideWindow!(handle.sessionId);
    // Once the window is hidden every page reads hidden (the only time we cannot observe directly).
    t1Visible = false;
    t2Visible = false;

    await h.provider.resumeSessionWithQueueStatus!(handle.sessionId);

    expect(await h.provider.pageFor(handle.sessionId)).toBe(t2);
    expect(events).toHaveLength(1);
    expect(events[0]).toBe(t2);
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R4 10: joining a resume must not restart it after a newer park   */
/* -------------------------------------------------------------------------- */

describe('a re-park cancels a joined resume without restarting (R4 10)', () => {
  it('leaves A awaiting_human_login after the old resume promise settles', async () => {
    const h = makeLocalProvider({ maxConcurrency: 1 });
    const a = await h.provider.createSession(params());
    await h.provider.setSessionStatus(a.sessionId, 'awaiting_human_login');
    const b = await h.provider.createSession(params());

    // First resume: A queues (B holds the slot).
    const first = await h.provider.resumeSessionWithQueueStatus!(a.sessionId);
    expect(first.status).toBe('queued');
    if (first.status !== 'queued') throw new Error('expected queued');

    // Second call joins the existing resume wait (does not mint a new transition).
    const joined = h.provider.setSessionStatus(a.sessionId, 'active');

    // A newer park supersedes the pending resume.
    await h.provider.setSessionStatus(a.sessionId, 'awaiting_human_login');
    // The slot frees; the joined promise settles but must NOT restart A.
    await h.provider.releaseSession(b.sessionId, 'done');
    await joined;
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect((await h.provider.getSession(a.sessionId))?.status).toBe('awaiting_human_login');
    expect(h.provider.getQueueInfo!(a.sessionId)).toBeNull();
    await h.provider.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R5 02: a failed terminal UPDATE must reject, never fake success  */
/* -------------------------------------------------------------------------- */

describe('terminal UPDATE failure is surfaced, not swallowed (R5 02)', () => {
  it('releaseSession rejects when the terminal UPDATE ... RETURNING fails during a disconnect teardown', async () => {
    const fake = createFakeDb();
    const sink = deferredSnapshotSink();
    const h = makeLocalProvider({
      db: fake.db,
      saveLocalSessionSnapshot:
        sink.save as unknown as SelfhostBrowserProviderOptions['saveLocalSessionSnapshot'],
      loadLocalSessionSnapshot: async () => emptyState(),
      deleteLocalSessionSnapshot: async () => undefined,
    });
    const handle = await h.provider.createSession(params());

    // Block the disconnect snapshot so the teardown is still in flight (handle remains in memory).
    sink.holdNext();
    h.lastBrowser.emit('disconnected');
    await waitFor(() => sink.pendingCount() > 0);
    expect(await h.provider.getSession(handle.sessionId)).not.toBeNull();

    // The next UPDATE ... RETURNING — the terminal write for the overlapping release — reject once.
    fake.rejectNextUpdateOnce(new Error('terminal update boom'));

    const release = h.provider.releaseSession(handle.sessionId, 'operator_release');
    sink.releaseAll();

    // The failure must propagate out of releaseSession (previously it was folded into a silent ok).
    await expect(release).rejects.toThrow(/terminal update boom/);
    await h.provider.dispose();
  });
});
