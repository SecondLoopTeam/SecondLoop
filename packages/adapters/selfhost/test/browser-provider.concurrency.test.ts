import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'playwright-core';
import type { BrowserProviderPort, BrowserSessionHandle, CreateBrowserSessionParams } from '@secondloop/core';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';
import {
  createSelfhostBrowserProvider,
  type SelfhostBrowserProvider,
  type SelfhostBrowserProviderOptions,
} from '../src/browser-provider.js';

/**
 * Concurrency pool / login-wall slot release / container resource wiring (Issue #52 B-2).
 *
 * Uses a fake Docker engine, a tiny local CDP `/json/version` stub and a fake Playwright
 * browser so no real browser container is needed: the queue, slot accounting and Docker spec
 * are all observable at this seam.
 */

let cdpServer: Server | undefined;
let cdpPort = 0;
const providers: SelfhostBrowserProvider[] = [];

beforeAll(async () => {
  cdpServer = createServer((req, res) => {
    if ((req.url ?? '').startsWith('/json/version')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/fake',
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => cdpServer?.listen(0, '127.0.0.1', resolve));
  const address = cdpServer.address() as AddressInfo | null;
  cdpPort = address?.port ?? 0;
});

afterAll(async () => {
  await new Promise<void>((resolve) => cdpServer?.close(() => resolve()));
});

afterEach(async () => {
  for (const provider of providers.splice(0)) {
    await provider.dispose().catch(() => undefined);
  }
});

function fakeDocker(): DockerEngine & { specs: ContainerSpec[]; removed: string[] } {
  const specs: ContainerSpec[] = [];
  const removed: string[] = [];
  let nextId = 0;
  return {
    ping: async () => true,
    imageExists: async () => true,
    networkExists: async () => true,
    createNetwork: async () => undefined,
    createContainer: async (_name: string, spec: ContainerSpec) => {
      specs.push(spec);
      nextId += 1;
      return `container-${String(nextId)}`;
    },
    startContainer: async () => undefined,
    stopContainer: async () => undefined,
    killContainer: async () => undefined,
    removeContainer: async (containerId: string) => {
      removed.push(containerId);
      return true;
    },
    inspectState: async () => ({ running: true, exitCode: null }),
    inspectRuntime: async () => ({
      ipAddress: null,
      ports: { '9223/tcp': [{ hostIp: '127.0.0.1', hostPort: cdpPort }] },
    }),
    listContainersByLabel: async () => [],
    logs: async () => '',
    specs,
    removed,
  };
}

function fakeBrowser(): Browser {
  const page = {
    once: () => undefined,
    on: () => undefined,
    url: () => 'about:blank',
    title: async () => '',
    isClosed: () => false,
    close: async () => undefined,
  };
  const context = {
    on: () => undefined,
    pages: () => [page],
    newPage: async () => page,
    newCDPSession: async () => {
      throw new Error('no CDP in fake browser');
    },
    addInitScript: async () => undefined,
    storageState: async () => ({ cookies: [], origins: [] }),
    close: async () => undefined,
  };
  const browser = {
    newContext: async () => context,
    close: async () => undefined,
  };
  return browser as unknown as Browser;
}

function makeProvider(
  overrides: Partial<SelfhostBrowserProviderOptions> = {},
): {
  provider: SelfhostBrowserProvider;
  docker: DockerEngine & { specs: ContainerSpec[]; removed: string[] };
} {
  const docker = fakeDocker();
  const provider = createSelfhostBrowserProvider({
    docker,
    image: 'secondloop-browser-image:test',
    signingSecret: 'browser-concurrency-test-secret',
    connectOverCDP: async () => fakeBrowser(),
    ...overrides,
  });
  providers.push(provider);
  return { provider, docker };
}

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

describe('browser provider concurrency pool (Issue #52 B-2)', () => {
  it('queues a create past the ceiling instead of throwing and resolves once a slot is released', async () => {
    const { provider, docker } = makeProvider({ maxConcurrency: 1, queueTimeoutMs: 5_000 });
    const first = await provider.createSession(params());

    let secondSettled = false;
    const secondPromise = provider.createSession(params()).then((handle) => {
      secondSettled = true;
      return handle;
    });
    await wait(30);
    expect(secondSettled).toBe(false);
    expect(docker.specs).toHaveLength(1);

    await provider.releaseSession(first.sessionId, 'test');
    const second = await secondPromise;
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(docker.specs).toHaveLength(2);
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
    const { provider, docker } = makeProvider({ maxConcurrency: 1 });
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
    // Resumed in place: no replacement container was created for the first session.
    expect(docker.specs).toHaveLength(2);
    await provider.releaseSession(first.sessionId, 'test');
  });

  it('does not deadlock when two sessions hit the login wall while two more are queued', async () => {
    const { provider, docker } = makeProvider({ maxConcurrency: 2 });
    const first = await provider.createSession(params());
    const second = await provider.createSession(params());

    const queuedThird = provider.createSession(params());
    const queuedFourth = provider.createSession(params());
    await wait(30);
    expect(docker.specs).toHaveLength(2);

    await provider.setSessionStatus(first.sessionId, 'awaiting_human_login');
    const third = await queuedThird;
    await provider.setSessionStatus(second.sessionId, 'awaiting_human_login');
    const fourth = await queuedFourth;
    expect(new Set([first.sessionId, second.sessionId, third.sessionId, fourth.sessionId]).size).toBe(4);
    expect(docker.specs).toHaveLength(4);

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

  it('passes configurable container resources while preserving browser isolation parameters', async () => {
    const { provider, docker } = makeProvider({
      memoryMb: 2048,
      cpus: 2,
      pidsLimit: 512,
      shmSizeMb: 1024,
    });
    const handle = await provider.createSession(params());
    const spec = docker.specs[0];
    expect(spec).toBeDefined();
    expect(spec?.memoryMb).toBe(2048);
    expect(spec?.cpus).toBe(2);
    expect(spec?.pidsLimit).toBe(512);
    expect(spec?.shmSizeMb).toBe(1024);
    expect(spec?.user).toBe('10001');
    expect(spec?.exposedPorts).toEqual(['9223/tcp']);
    expect(spec?.portBindings?.['9223/tcp']).toEqual({ hostIp: '127.0.0.1' });
    expect(spec?.env['BROWSER_CDP_TOKEN']).toBeTruthy();
    expect(spec?.labels?.['secondloop.role']).toBe('browser-session');
    await provider.releaseSession(handle.sessionId, 'test');
  });

  it('keeps the unchanged defaults when no resource options are given', async () => {
    const { provider, docker } = makeProvider();
    const handle = await provider.createSession(params());
    const spec = docker.specs[0];
    expect({
      memoryMb: spec?.memoryMb,
      cpus: spec?.cpus,
      pidsLimit: spec?.pidsLimit,
      shmSizeMb: spec?.shmSizeMb,
    }).toEqual({ memoryMb: 2048, cpus: 1, pidsLimit: 1024, shmSizeMb: 512 });
    await provider.releaseSession(handle.sessionId, 'test');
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
    // Lowering from 2 to 1 leaves both running sessions alive; releasing one still leaves
    // heldSlots == ceiling, so the queued session waits for the second release.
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
});

  it('a synchronous abort right after a ceiling raise returns the handed-over lease', async () => {
    const events: Array<{ kind: string; info: Record<string, unknown> }> = [];
    const { provider, docker } = makeProvider({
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
    expect(docker.specs).toHaveLength(1);
    expect(provider.liveCount).toBe(1);
    expect(events.at(-1)).toMatchObject({
      kind: 'abandoned',
      info: { runId: 'run-race', nodeId: 'n', attempt: 1, itemKey: 'i2' },
    });
    await provider.releaseSession(first.sessionId, 'test');
    expect(provider.liveCount).toBe(0);
  });

  it('aborts during container creation before registration and removes the container', async () => {
    let releaseConnect: (() => void) | undefined;
    const connectStarted = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const { provider, docker } = makeProvider({
      maxConcurrency: 1,
      queueTimeoutMs: 5_000,
      connectOverCDP: async () => {
        releaseConnect?.();
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        return fakeBrowser();
      },
    });
    const controller = new AbortController();
    const creating = provider.createSession(params(), { signal: controller.signal });
    await connectStarted;
    controller.abort();
    await expect(creating).rejects.toThrow(/aborted/u);
    expect(provider.liveCount).toBe(0);
    expect(docker.specs).toHaveLength(1);
    expect(docker.removed).toHaveLength(1);
  });

  it('2 slots 5 items: first two are silent and three queued items survive >120s before FIFO acquire', async () => {
    vi.useFakeTimers();
    try {
      const events: Array<{ kind: string; info: Record<string, unknown> }> = [];
      const { provider } = makeProvider({
        maxConcurrency: 2,
        // Use the production default timeout (30 min): the old 120s timeout must not fire.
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
      providerSessionRef: 'container-item',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const fakeProvider = {
      createSession: async () => handle,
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
    const created: Array<{ itemKey?: string; runId: string }> = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider,
      signingSecret: 'gateway-item-secret',
      onSessionCreated: (info) => {
        created.push({ runId: info.runId, ...(info.itemKey === undefined ? {} : { itemKey: info.itemKey }) });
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
      providerSessionRef: 'container-unregistered',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const fakeProvider = {
      createSession: async () => {
        releaseCreate?.();
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        return handle;
      },
      getSession: async () => handle,
      releaseSession: async (sessionId: string, reason: string) => {
        released.push({ sessionId, reason });
      },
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
