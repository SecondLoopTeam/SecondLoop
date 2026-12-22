import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright-core';
import type { CreateBrowserSessionParams } from '@secondloop/core';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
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

function fakeDocker(): DockerEngine & { specs: ContainerSpec[] } {
  const specs: ContainerSpec[] = [];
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
    removeContainer: async () => true,
    inspectState: async () => ({ running: true, exitCode: null }),
    inspectRuntime: async () => ({
      ipAddress: null,
      ports: { '9223/tcp': [{ hostIp: '127.0.0.1', hostPort: cdpPort }] },
    }),
    listContainersByLabel: async () => [],
    logs: async () => '',
    specs,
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
): { provider: SelfhostBrowserProvider; docker: DockerEngine & { specs: ContainerSpec[] } } {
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
});
