import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import type {
  BrowserProviderPort,
  BrowserSessionHandle,
  CreateBrowserSessionParams,
} from '@secondloop/core';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';
import {
  createSelfhostBrowserProvider,
  type LocalBrowserLauncherSeam,
  type SelfhostBrowserProvider,
  type SelfhostBrowserProviderOptions,
} from '../src/browser-provider.js';

/**
 * Browser provider concurrency slot pool (Issue #52 B-2 / #158), restored Docker-free after
 * the browser image was removed (Issue #187).
 *
 * A fake local launcher provides the browser/context/page objects, so queueing, slot release,
 * dynamic ceiling changes, abort races and queue telemetry are observed at the provider seam
 * without real Chromium.
 */

class FakePage extends EventEmitter {
  closed = false;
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
  async evaluate(): Promise<boolean> {
    return false;
  }
}

class FakeContext extends EventEmitter {
  pagesList: FakePage[];
  constructor(initial: FakePage) {
    super();
    this.pagesList = [initial];
  }
  pages(): FakePage[] {
    return this.pagesList.filter((page) => !page.closed);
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

const providers: SelfhostBrowserProvider[] = [];

afterEach(async () => {
  for (const provider of providers.splice(0)) {
    await provider.dispose().catch(() => undefined);
  }
});

function params(
  overrides: Partial<CreateBrowserSessionParams> = {},
): CreateBrowserSessionParams {
  return {
    workspaceId: 'ws-1',
    ownerActorId: 'actor-1',
    mode: 'automation',
    allowedDomains: [],
    maxDurationSec: 60,
    idleTimeoutSec: 60,
    ...overrides,
  };
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface Harness {
  provider: SelfhostBrowserProvider;
  state: { launches: number; cleanupCalls: number };
}

function makeProvider(
  overrides: Partial<SelfhostBrowserProviderOptions> = {},
  launchImpl?: LocalBrowserLauncherSeam['launch'],
): Harness {
  const state = { launches: 0, cleanupCalls: 0 };
  const localLauncher: LocalBrowserLauncherSeam = {
    async launch(request) {
      state.launches += 1;
      if (launchImpl !== undefined) return launchImpl(request);
      const page = new FakePage();
      const context = new FakeContext(page);
      const browser = new FakeBrowser(context);
      return {
        browser: browser as unknown as Browser,
        context: context as unknown as BrowserContext,
        page: page as unknown as Page,
        providerSessionRef: `local-session-${String(state.launches)}`,
        cleanup: async () => {
          state.cleanupCalls += 1;
          await browser.close();
        },
      };
    },
  };
  const provider = createSelfhostBrowserProvider({
    localLauncher,
    signingSecret: 'browser-concurrency-test-secret',
    ...overrides,
  });
  providers.push(provider);
  return { provider, state };
}

describe('browser provider concurrency pool (Issue #52 B-2)', () => {
  it('queues a create past the ceiling instead of throwing and resolves once a slot is released', async () => {
    const { provider, state } = makeProvider({ maxConcurrency: 1, queueTimeoutMs: 5_000 });
    const first = await provider.createSession(params());

    let secondSettled = false;
    const secondPromise = provider.createSession(params()).then((handle) => {
      secondSettled = true;
      return handle;
    });
    await wait(30);
    expect(secondSettled).toBe(false);
    expect(state.launches).toBe(1);

    await provider.releaseSession(first.sessionId, 'test');
    const second = await secondPromise;
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(state.launches).toBe(2);
  });

  it('only fails after the queue timeout, keeping the retryable concurrency-limit error', async () => {
    const { provider } = makeProvider({ maxConcurrency: 1, queueTimeoutMs: 40 });
    const first = await provider.createSession(params());

    await expect(provider.createSession(params())).rejects.toThrow(
      /concurrency limit reached.*queued 40ms/u,
    );
    await provider.releaseSession(first.sessionId, 'test');
  });

  it('cancels a queued create when its AbortSignal fires', async () => {
    const { provider } = makeProvider({ maxConcurrency: 1 });
    const first = await provider.createSession(params());
    const controller = new AbortController();
    const queued = provider.createSession(params(), { signal: controller.signal });
    controller.abort();

    await expect(queued).rejects.toThrow(/slot wait aborted/u);
    await provider.releaseSession(first.sessionId, 'test');
  });

  it('releases the slot on awaiting_human_login, lets queued work create, then resumes in place', async () => {
    const { provider, state } = makeProvider({ maxConcurrency: 1 });
    const first = await provider.createSession(
      params({ runContext: { runId: 'run-1', nodeId: 'node-1', attempt: 1 } }),
    );

    await provider.setSessionStatus(first.sessionId, 'awaiting_human_login');
    // Suspended sessions release their slot, so liveCount and suspendedCount are disjoint.
    expect(provider.liveCount).toBe(0);
    expect(provider.listSuspendedSessions()).toHaveLength(1);
    expect(provider.listSuspendedSessions()).toEqual([
      expect.objectContaining({
        sessionId: first.sessionId,
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
        mode: 'automation',
        status: 'awaiting_human_login',
        runContext: { runId: 'run-1', nodeId: 'node-1', attempt: 1 },
      }),
    ]);

    // The suspended session no longer holds the only slot.
    const second = await provider.createSession(params());
    expect(second.sessionId).not.toBe(first.sessionId);

    // Completing the human wait resumes in place, waiting for the slot the other item holds.
    let resumed = false;
    const resumePromise = provider.setSessionStatus(first.sessionId, 'active').then(() => {
      resumed = true;
    });
    await wait(30);
    expect(resumed).toBe(false);
    expect((await provider.getSession(first.sessionId))?.status).toBe('awaiting_human_login');

    await provider.releaseSession(second.sessionId, 'test');
    await resumePromise;
    expect(resumed).toBe(true);
    expect((await provider.getSession(first.sessionId))?.status).toBe('active');
    expect(provider.listSuspendedSessions()).toHaveLength(0);
    // Resumed in place: no replacement browser was launched for the first session.
    expect(state.launches).toBe(2);
    await provider.releaseSession(first.sessionId, 'test');
  });

  it('does not deadlock when two sessions hit the login wall while two more are queued', async () => {
    const { provider, state } = makeProvider({ maxConcurrency: 2 });
    const first = await provider.createSession(params());
    const second = await provider.createSession(params());

    const queuedThird = provider.createSession(params());
    const queuedFourth = provider.createSession(params());
    await wait(30);
    expect(state.launches).toBe(2);

    await provider.setSessionStatus(first.sessionId, 'awaiting_human_login');
    const third = await queuedThird;
    await provider.setSessionStatus(second.sessionId, 'awaiting_human_login');
    const fourth = await queuedFourth;
    expect(new Set([first.sessionId, second.sessionId, third.sessionId, fourth.sessionId]).size).toBe(4);
    expect(state.launches).toBe(4);

    const resumeFirst = provider.setSessionStatus(first.sessionId, 'active');
    const resumeSecond = provider.setSessionStatus(second.sessionId, 'active');
    await provider.releaseSession(third.sessionId, 'done');
    await provider.releaseSession(fourth.sessionId, 'done');
    await Promise.all([resumeFirst, resumeSecond]);

    expect((await provider.getSession(first.sessionId))?.status).toBe('active');
    expect((await provider.getSession(second.sessionId))?.status).toBe('active');
    expect(provider.listSuspendedSessions()).toHaveLength(0);
    await provider.releaseSession(first.sessionId, 'test');
    await provider.releaseSession(second.sessionId, 'test');
  });

  it('aborts during browser launch before registration and runs cleanup', async () => {
    let releaseLaunch: (() => void) | undefined;
    const launchStarted = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    const { provider, state } = makeProvider(
      { maxConcurrency: 1, queueTimeoutMs: 5_000 },
      async () => {
        releaseLaunch?.();
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        const page = new FakePage();
        const context = new FakeContext(page);
        const browser = new FakeBrowser(context);
        return {
          browser: browser as unknown as Browser,
          context: context as unknown as BrowserContext,
          page: page as unknown as Page,
          providerSessionRef: 'aborted-local-session',
          cleanup: async () => {
            state.cleanupCalls += 1;
            await browser.close();
          },
        };
      },
    );
    const controller = new AbortController();
    const creating = provider.createSession(params(), { signal: controller.signal });
    await launchStarted;
    controller.abort();
    await expect(creating).rejects.toThrow(/aborted/u);
    expect(provider.liveCount).toBe(0);
    expect(state.launches).toBe(1);
    expect(state.cleanupCalls).toBe(1);
  });
});

describe('browser provider dynamic ceiling and queue telemetry (Issue #158)', () => {
  it('raises the live ceiling immediately and wakes queued sessions without restart', async () => {
    const { provider } = makeProvider({ maxConcurrency: 1, queueTimeoutMs: 5_000 });
    const first = await provider.createSession(params());
    expect(provider.maxConcurrency).toBe(1);
    expect(provider.capabilities.maxConcurrency).toBe(1);

    let secondResolved = false;
    const secondPromise = provider.createSession(params()).then((handle) => {
      secondResolved = true;
      return handle;
    });
    await wait(30);
    expect(secondResolved).toBe(false);

    const cachedCapabilities = provider.capabilities;
    provider.setMaxConcurrency(2);
    expect(provider.maxConcurrency).toBe(2);
    expect(provider.capabilities.maxConcurrency).toBe(2);
    expect(cachedCapabilities.maxConcurrency).toBe(2);
    const second = await secondPromise;
    expect(secondResolved).toBe(true);
    expect(provider.liveCount).toBe(2);

    await provider.releaseSession(first.sessionId, 'test');
    await provider.releaseSession(second.sessionId, 'test');
    expect(provider.liveCount).toBe(0);
  });

  it('clamps updates to 1..8 and lowering never kills running sessions', async () => {
    const { provider } = makeProvider({ maxConcurrency: 2, queueTimeoutMs: 5_000 });
    const first = await provider.createSession(params());
    const second = await provider.createSession(params());

    provider.setMaxConcurrency(0);
    expect(provider.maxConcurrency).toBe(1);
    provider.setMaxConcurrency(99);
    expect(provider.maxConcurrency).toBe(8);
    provider.setMaxConcurrency(1);
    expect(provider.maxConcurrency).toBe(1);
    // Both already-running sessions stay alive even though the ceiling is now 1.
    expect(provider.liveCount).toBe(2);
    expect((await provider.getSession(first.sessionId))?.status).toBe('active');
    expect((await provider.getSession(second.sessionId))?.status).toBe('active');

    let thirdResolved = false;
    const thirdPromise = provider.createSession(params()).then((handle) => {
      thirdResolved = true;
      return handle;
    });
    await wait(30);
    expect(thirdResolved).toBe(false);
    await provider.releaseSession(first.sessionId, 'test');
    await wait(20);
    expect(thirdResolved).toBe(false);
    await provider.releaseSession(second.sessionId, 'test');
    const third = await thirdPromise;
    expect(thirdResolved).toBe(true);
    await provider.releaseSession(third.sessionId, 'test');
  });

  it('emits queued/acquired only for real queueing, with waitingAhead and itemKey', async () => {
    const events: Array<{ kind: string; info: Record<string, unknown> }> = [];
    const { provider } = makeProvider({
      maxConcurrency: 1,
      queueTimeoutMs: 5_000,
      onSessionQueued: (info) => {
        events.push({ kind: 'queued', info: { ...info } });
      },
      onSessionAcquired: (info) => {
        events.push({ kind: 'acquired', info: { ...info } });
      },
      onSessionAbandoned: (info) => {
        events.push({ kind: 'abandoned', info: { ...info } });
      },
    });
    const first = await provider.createSession(
      params({ runContext: { runId: 'run-q', nodeId: 'node-q', attempt: 1, itemKey: 'i1' } }),
    );
    // Fast path is silent.
    expect(events).toEqual([]);

    const second = provider.createSession(
      params({ runContext: { runId: 'run-q', nodeId: 'node-q', attempt: 1, itemKey: 'i2' } }),
    );
    await wait(20);
    expect(events).toEqual([
      {
        kind: 'queued',
        info: { runId: 'run-q', nodeId: 'node-q', attempt: 1, itemKey: 'i2', waitingAhead: 0 },
      },
    ]);

    const third = provider.createSession(
      params({ runContext: { runId: 'run-q', nodeId: 'node-q', attempt: 1, itemKey: 'i3' } }),
    );
    await wait(20);
    expect(events[1]).toEqual({
      kind: 'queued',
      info: { runId: 'run-q', nodeId: 'node-q', attempt: 1, itemKey: 'i3', waitingAhead: 1 },
    });

    await provider.releaseSession(first.sessionId, 'test');
    const secondHandle = await second;
    expect(events.at(-1)).toEqual({
      kind: 'acquired',
      info: { runId: 'run-q', nodeId: 'node-q', attempt: 1, itemKey: 'i2' },
    });
    await provider.releaseSession(secondHandle.sessionId, 'test');
    const thirdHandle = await third;
    expect(events.at(-1)).toEqual({
      kind: 'acquired',
      info: { runId: 'run-q', nodeId: 'node-q', attempt: 1, itemKey: 'i3' },
    });
    await provider.releaseSession(thirdHandle.sessionId, 'test');
  });

  it('abort abandons the waiter immediately with no leak and never emits acquired', async () => {
    const events: Array<{ kind: string; info: Record<string, unknown> }> = [];
    const { provider } = makeProvider({
      maxConcurrency: 1,
      queueTimeoutMs: 5_000,
      onSessionQueued: (info) => {
        events.push({ kind: 'queued', info: { ...info } });
      },
      onSessionAcquired: (info) => {
        events.push({ kind: 'acquired', info: { ...info } });
      },
      onSessionAbandoned: (info) => {
        events.push({ kind: 'abandoned', info: { ...info } });
      },
    });
    const first = await provider.createSession(
      params({ runContext: { runId: 'run-a', nodeId: 'node-a', attempt: 1, itemKey: 'i1' } }),
    );
    const controller = new AbortController();
    const queued = provider.createSession(
      params({ runContext: { runId: 'run-a', nodeId: 'node-a', attempt: 1, itemKey: 'i2' } }),
      { signal: controller.signal },
    );
    await wait(20);
    controller.abort();
    await expect(queued).rejects.toThrow(/slot wait aborted/u);
    expect(events.map((entry) => entry.kind)).toEqual(['queued', 'abandoned']);
    expect(events[1]).toEqual({
      kind: 'abandoned',
      info: { runId: 'run-a', nodeId: 'node-a', attempt: 1, itemKey: 'i2' },
    });

    // Releasing the only slot must not hand it to the aborted waiter, and a fresh fast-path
    // session must not queue or acquire a phantom waiter.
    await provider.releaseSession(first.sessionId, 'test');
    expect(events.map((entry) => entry.kind)).toEqual(['queued', 'abandoned']);
    const fresh = await provider.createSession(
      params({ runContext: { runId: 'run-a', nodeId: 'node-a', attempt: 1, itemKey: 'i3' } }),
    );
    expect(provider.liveCount).toBe(1);
    expect(events.map((entry) => entry.kind)).toEqual(['queued', 'abandoned']);
    await provider.releaseSession(fresh.sessionId, 'test');
  });

  it('a synchronous abort right after a ceiling raise returns the handed-over lease', async () => {
    const events: Array<{ kind: string; info: Record<string, unknown> }> = [];
    const { provider, state } = makeProvider({
      maxConcurrency: 1,
      queueTimeoutMs: 5_000,
      onSessionQueued: (info) => {
        events.push({ kind: 'queued', info: { ...info } });
      },
      onSessionAcquired: (info) => {
        events.push({ kind: 'acquired', info: { ...info } });
      },
      onSessionAbandoned: (info) => {
        events.push({ kind: 'abandoned', info: { ...info } });
      },
    });
    const first = await provider.createSession(
      params({ runContext: { runId: 'run-race', nodeId: 'n', attempt: 1, itemKey: 'i1' } }),
    );
    const controller = new AbortController();
    const queued = provider.createSession(
      params({ runContext: { runId: 'run-race', nodeId: 'n', attempt: 1, itemKey: 'i2' } }),
      { signal: controller.signal },
    );
    await wait(20);
    expect(events.map((entry) => entry.kind)).toEqual(['queued']);
    const rejection = expect(queued).rejects.toThrow(/slot wait aborted/u);
    provider.setMaxConcurrency(2);
    controller.abort();
    await rejection;
    await wait(20);
    expect(state.launches).toBe(1);
    expect(provider.liveCount).toBe(1);
    expect(events.at(-1)).toMatchObject({
      kind: 'abandoned',
      info: { runId: 'run-race', nodeId: 'n', attempt: 1, itemKey: 'i2' },
    });
    await provider.releaseSession(first.sessionId, 'test');
    expect(provider.liveCount).toBe(0);
  });

  it('2 slots 5 items: first two are silent and three queued items survive >120s before FIFO acquire', async () => {
    vi.useFakeTimers();
    try {
      const events: Array<{ kind: string; info: Record<string, unknown> }> = [];
      const { provider } = makeProvider({
        maxConcurrency: 2,
        onSessionQueued: (info) => {
          events.push({ kind: 'queued', info: { ...info } });
        },
        onSessionAcquired: (info) => {
          events.push({ kind: 'acquired', info: { ...info } });
        },
        onSessionAbandoned: (info) => {
          events.push({ kind: 'abandoned', info: { ...info } });
        },
      });
      const create = (itemKey: string) =>
        provider.createSession(
          params({
            runContext: { runId: 'run-long', nodeId: 'n', attempt: 1, itemKey },
          }),
        );
      const p1 = create('i1');
      const p2 = create('i2');
      await vi.advanceTimersByTimeAsync(100);
      const h1 = await p1;
      const h2 = await p2;
      expect(events).toEqual([]);

      const p3 = create('i3');
      const p4 = create('i4');
      const p5 = create('i5');
      await vi.advanceTimersByTimeAsync(10);
      expect(events.map((entry) => entry.kind)).toEqual(['queued', 'queued', 'queued']);
      expect(events.map((entry) => entry.info['itemKey'])).toEqual(['i3', 'i4', 'i5']);
      expect(events.map((entry) => entry.info['waitingAhead'])).toEqual([0, 1, 2]);

      // Cross the old 120s queue timeout while all three are still parked.
      await vi.advanceTimersByTimeAsync(121_000);
      expect(events.map((entry) => entry.kind)).toEqual(['queued', 'queued', 'queued']);

      await provider.releaseSession(h1.sessionId, 'test');
      await vi.advanceTimersByTimeAsync(0);
      const h3 = await p3;
      expect(events.at(-1)).toMatchObject({
        kind: 'acquired',
        info: { runId: 'run-long', nodeId: 'n', attempt: 1, itemKey: 'i3' },
      });
      await provider.releaseSession(h2.sessionId, 'test');
      await vi.advanceTimersByTimeAsync(0);
      const h4 = await p4;
      expect(events.at(-1)).toMatchObject({ kind: 'acquired', info: { itemKey: 'i4' } });
      await provider.releaseSession(h3.sessionId, 'test');
      await vi.advanceTimersByTimeAsync(0);
      const h5 = await p5;
      expect(events.at(-1)).toMatchObject({ kind: 'acquired', info: { itemKey: 'i5' } });
      await provider.releaseSession(h4.sessionId, 'test');
      await provider.releaseSession(h5.sessionId, 'test');
      expect(provider.liveCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('gateway browser session creation itemKey/release integration', () => {
  const makeGatewayProvider = (
    createSessionImpl: BrowserProviderPort['createSession'],
  ): BrowserProviderPort => {
    const handle: BrowserSessionHandle = {
      sessionId: 'sess-item',
      providerKind: 'selfhost_playwright',
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      mode: 'automation',
      status: 'active',
      allowedDomains: [],
      viewport: { width: 1280, height: 800 },
      providerSessionRef: 'local-item',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    return {
      createSession: createSessionImpl,
      getSession: async () => handle,
      releaseSession: async () => undefined,
      setSessionStatus: async () => undefined,
      exportState: async () => ({
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      }),
      issueLiveViewTicket: async (params: { sessionId: string; interactive: boolean }) => ({
        ticket: 'tkt',
        sessionId: params.sessionId,
        embedUrl: `/api/browser/sessions/${params.sessionId}/live-view?ticket=tkt`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interactive: params.interactive,
      }),
      goto: async () => ({ url: 'https://example.com/account', title: 'Account' }),
      snapshot: async () => ({
        url: 'https://example.com/account',
        title: 'Account',
        accessibilityTree: '',
        elements: [],
      }),
      click: async () => ({ url: 'https://example.com/account', title: 'Account' }),
      fill: async () => ({ url: 'https://example.com/account', title: 'Account' }),
      extract: async () => ({ content: '', truncated: false, url: 'https://example.com/account' }),
      currentUrl: async () => 'https://example.com/account',
    } as unknown as BrowserProviderPort;
  };

  it('gateway production path emits browser_session_started with itemKey', async () => {
    const handle: BrowserSessionHandle = {
      sessionId: 'sess-item',
      providerKind: 'selfhost_playwright',
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      mode: 'automation',
      status: 'active',
      allowedDomains: [],
      viewport: { width: 1280, height: 800 },
      providerSessionRef: 'local-item',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const created: Array<{ itemKey?: string; runId: string }> = [];
    const gateway = createBrowserMcpGateway({
      provider: makeGatewayProvider(async () => handle),
      signingSecret: 'gateway-item-secret',
      onSessionCreated: (info) => {
        created.push({
          runId: info.runId,
          ...(info.itemKey === undefined ? {} : { itemKey: info.itemKey }),
        });
      },
    });
    const token = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-item',
      nodeId: 'step-item',
      attempt: 1,
      itemKey: 'item-42',
      allowedDomains: [],
    }).token;
    const response = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_goto', arguments: { url: 'https://example.com/account' } },
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(created).toEqual([{ runId: 'run-item', itemKey: 'item-42' }]);
  });

  it('gateway release during creation releases the not-yet-registered provider session', async () => {
    let releaseCreate: (() => void) | undefined;
    const createStarted = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const released: Array<{ sessionId: string; reason: string }> = [];
    const handle: BrowserSessionHandle = {
      sessionId: 'sess-unregistered',
      providerKind: 'selfhost_playwright',
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      mode: 'automation',
      status: 'active',
      allowedDomains: [],
      viewport: { width: 1280, height: 800 },
      providerSessionRef: 'local-unregistered',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const fakeProvider = makeGatewayProvider(async () => {
      releaseCreate?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      return handle;
    });
    fakeProvider.releaseSession = async (sessionId: string, reason: string) => {
      released.push({ sessionId, reason });
    };
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider,
      signingSecret: 'gateway-release-secret',
    });
    const token = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-unreg',
      nodeId: 'step-unreg',
      attempt: 1,
      allowedDomains: [],
    }).token;
    const pending = gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_goto', arguments: { url: 'https://example.com/account' } },
        }),
      }),
    );
    await createStarted;
    await gateway.releaseJobSession('ws-1', 'run-unreg', 'step-unreg', 1, 'job_aborted');
    await pending;
    expect(released).toContainEqual({
      sessionId: 'sess-unregistered',
      reason: 'job_released_during_creation',
    });
  });
});
