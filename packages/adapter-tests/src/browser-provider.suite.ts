import type {
  BrowserLiveViewTicket,
  BrowserProviderPort,
  BrowserSessionHandle,
  CreateBrowserSessionParams,
  SerializedBrowserState,
} from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { uniqueId } from './support.js';

/**
 * The four login channels the persistence layer must carry across a container/session.
 * `null`/empty means the channel was lost — the failure mode this whole port exists to avoid.
 */
export interface LiveLoginState {
  httpOnlyCookie: string | null;
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
  indexedDb: Array<{ key: string; value: unknown }>;
}

/**
 * Observation hooks the port does not expose.
 *
 * The provider deliberately hides raw cookies, storage and the CDP endpoint from callers, so a
 * contract suite cannot read them through the port. The adapter's own test harness supplies a
 * controlled test site plus primitives to seed and read the four channels. This mirrors the
 * `RepositoryPort` suite's `seed` hook: the port is tested through the same surface real
 * callers use, with a narrow back door only for setup and observation.
 */
export interface BrowserProviderContractFixture {
  provider: BrowserProviderPort;
  /** Host of the controlled test site; it is placed in every session's allowlist. */
  testHost: string;
  /** A reachable URL on `testHost`. */
  loginUrl: string;
  /** A URL on `testHost` that responds 302 to a non-allowlisted origin. */
  offsiteRedirectUrl: string;
  /** Seed a full 4/4 state (HttpOnly cookie, localStorage, sessionStorage, custom-keyPath IDB). */
  seedLoginState(sessionId: string): Promise<void>;
  /** Read the four channels back from a live session. */
  readLoginState(sessionId: string): Promise<LiveLoginState>;
  /** Consume a Live View ticket once; throws on expired / replayed / cross-tenant use. */
  consumeLiveViewTicket(
    ticket: string,
    sessionId: string,
    actorId: string,
    workspaceId: string,
  ): Promise<void>;
}

export interface BrowserProviderContractOptions {
  /** Concurrency ceiling the adapter under test is configured with. */
  maxConcurrency: number;
  /** Upper bound for the no-auto-reclaim wait in the lifetime contract. Defaults to 15s. */
  reclaimTimeoutMs?: number;
  /** Tears down anything a test left running. Called after every test. */
  cleanup?: () => Promise<void>;
}

function makeCreateParams(
  fixture: BrowserProviderContractFixture,
  overrides: Partial<CreateBrowserSessionParams> = {},
): CreateBrowserSessionParams {
  return {
    workspaceId: uniqueId('ws'),
    ownerActorId: uniqueId('actor'),
    mode: 'automation',
    allowedDomains: [fixture.testHost],
    initialUrl: fixture.loginUrl,
    viewport: { width: 1280, height: 800 },
    maxDurationSec: 120,
    idleTimeoutSec: 120,
    ...overrides,
  };
}

export function describeBrowserProviderContract(
  name: string,
  factory: () => BrowserProviderContractFixture | Promise<BrowserProviderContractFixture>,
  options: BrowserProviderContractOptions,
): void {
  const { maxConcurrency, cleanup } = options;
  const reclaimTimeoutMs = options.reclaimTimeoutMs ?? 15_000;

  describe(`BrowserProviderPort contract (${name})`, () => {
    it('createSession returns a handle describing the live session', async () => {
      const fixture = await factory();
      try {
        const params = makeCreateParams(fixture);
        const handle: BrowserSessionHandle = await fixture.provider.createSession(params);

        expect(typeof handle.sessionId).toBe('string');
        expect(handle.sessionId.length).toBeGreaterThan(0);
        expect(handle.providerSessionRef.length).toBeGreaterThan(0);
        expect(handle.allowedDomains).toEqual([fixture.testHost]);
        expect(handle.workspaceId).toBe(params.workspaceId);
      } finally {
        await cleanup?.();
      }
    });

    it('getSession returns null for an unknown session', async () => {
      const fixture = await factory();
      await expect(fixture.provider.getSession(uniqueId('missing'))).resolves.toBeNull();
    });

    it('releaseSession is idempotent', async () => {
      const fixture = await factory();
      try {
        const handle = await fixture.provider.createSession(makeCreateParams(fixture));
        await expect(fixture.provider.releaseSession(handle.sessionId, 'done')).resolves.toBeUndefined();
        // A second release of the same, already-gone session must not throw.
        await expect(fixture.provider.releaseSession(handle.sessionId, 'done')).resolves.toBeUndefined();
      } finally {
        await cleanup?.();
      }
    });

    it('exportState returns a well-formed 4/4 snapshot for a logged-in session', async () => {
      const fixture = await factory();
      try {
        const handle = await fixture.provider.createSession(makeCreateParams(fixture));
        await fixture.seedLoginState(handle.sessionId);

        const state: SerializedBrowserState = await fixture.provider.exportState(handle.sessionId);
        expect(state.schemaVersion).toBe(1);
        expect(Array.isArray(state.storageState.cookies)).toBe(true);
        expect(state.storageState.cookies.length).toBeGreaterThan(0);
        expect(Array.isArray(state.storageState.origins)).toBe(true);
        expect(typeof state.capturedAt).toBe('string');
      } finally {
        await cleanup?.();
      }
    });

    it('restores all four channels across a released and recreated session', async () => {
      const fixture = await factory();
      try {
        const first = await fixture.provider.createSession(makeCreateParams(fixture));
        await fixture.seedLoginState(first.sessionId);
        const before = await fixture.readLoginState(first.sessionId);
        // Guard the fixture itself: the round-trip is only meaningful if all four channels
        // were actually populated to begin with.
        expect(before.httpOnlyCookie, 'seed must set an HttpOnly cookie').not.toBeNull();
        expect(Object.keys(before.localStorage).length).toBeGreaterThan(0);
        expect(Object.keys(before.sessionStorage).length).toBeGreaterThan(0);
        expect(before.indexedDb.length).toBeGreaterThan(0);

        const state = await fixture.provider.exportState(first.sessionId);
        await fixture.provider.releaseSession(first.sessionId, 'restore-test');

        const second = await fixture.provider.createSession(
          makeCreateParams(fixture, { initialState: state }),
        );
        const after = await fixture.readLoginState(second.sessionId);

        expect(after.httpOnlyCookie).toBe(before.httpOnlyCookie);
        expect(after.localStorage).toEqual(before.localStorage);
        expect(after.sessionStorage).toEqual(before.sessionStorage);
        expect(after.indexedDb).toEqual(before.indexedDb);
      } finally {
        await cleanup?.();
      }
    });

    it('goto allows a URL on an allowlisted host', async () => {
      const fixture = await factory();
      try {
        const handle = await fixture.provider.createSession(makeCreateParams(fixture));
        const result = await fixture.provider.goto(handle.sessionId, fixture.loginUrl);
        expect(typeof result.url).toBe('string');
        expect(typeof result.title).toBe('string');
      } finally {
        await cleanup?.();
      }
    });

    it('goto rejects non-allowlisted hosts, internal hosts, metadata, file:// and offsite redirects', async () => {
      const fixture = await factory();
      try {
        const handle = await fixture.provider.createSession(makeCreateParams(fixture));
        const forbidden = [
          'https://evil.example.invalid/',
          'http://127.0.0.1:9222/json/version',
          'http://169.254.169.254/latest/meta-data/',
          'file:///etc/passwd',
          fixture.offsiteRedirectUrl,
        ];
        for (const url of forbidden) {
          await expect(fixture.provider.goto(handle.sessionId, url), `goto should reject ${url}`).rejects.toThrow();
        }
      } finally {
        await cleanup?.();
      }
    });

    it('issueLiveViewTicket returns a short-lived embeddable ticket', async () => {
      const fixture = await factory();
      try {
        const params = makeCreateParams(fixture);
        const handle = await fixture.provider.createSession(params);
        const ticket: BrowserLiveViewTicket = await fixture.provider.issueLiveViewTicket({
          sessionId: handle.sessionId,
          actorId: params.ownerActorId,
          workspaceId: params.workspaceId,
          interactive: true,
          ttlSec: 60,
        });

        expect(ticket.ticket.length).toBeGreaterThan(0);
        expect(ticket.sessionId).toBe(handle.sessionId);
        expect(ticket.interactive).toBe(true);
        expect(typeof ticket.embedUrl).toBe('string');
        const ttlMs = new Date(ticket.expiresAt).getTime() - Date.now();
        expect(ttlMs).toBeLessThanOrEqual(61_000);
      } finally {
        await cleanup?.();
      }
    });

    it('a Live View ticket is single-use and bound to its actor/workspace', async () => {
      const fixture = await factory();
      try {
        const params = makeCreateParams(fixture);
        const handle = await fixture.provider.createSession(params);

        // Cross-tenant use is refused.
        const crossTenant = await fixture.provider.issueLiveViewTicket({
          sessionId: handle.sessionId,
          actorId: params.ownerActorId,
          workspaceId: params.workspaceId,
          interactive: true,
          ttlSec: 60,
        });
        await expect(
          fixture.consumeLiveViewTicket(
            crossTenant.ticket,
            handle.sessionId,
            uniqueId('intruder'),
            params.workspaceId,
          ),
        ).rejects.toThrow();

        // A ticket minted for session A cannot drive session B, even for the same actor.
        await expect(
          fixture.consumeLiveViewTicket(
            crossTenant.ticket,
            uniqueId('other-session'),
            params.ownerActorId,
            params.workspaceId,
          ),
        ).rejects.toThrow();

        // A valid ticket is accepted once, then a replay is refused.
        const ticket = await fixture.provider.issueLiveViewTicket({
          sessionId: handle.sessionId,
          actorId: params.ownerActorId,
          workspaceId: params.workspaceId,
          interactive: true,
          ttlSec: 60,
        });
        await expect(
          fixture.consumeLiveViewTicket(
            ticket.ticket,
            handle.sessionId,
            params.ownerActorId,
            params.workspaceId,
          ),
        ).resolves.toBeUndefined();
        await expect(
          fixture.consumeLiveViewTicket(
            ticket.ticket,
            handle.sessionId,
            params.ownerActorId,
            params.workspaceId,
          ),
        ).rejects.toThrow();
      } finally {
        await cleanup?.();
      }
    });

    it('queues the (maxConcurrency + 1)th session until a slot is released instead of replacing another', async () => {
      const fixture = await factory();
      const opened: string[] = [];
      let queuedPromise: Promise<BrowserSessionHandle> | undefined;
      try {
        for (let index = 0; index < maxConcurrency; index += 1) {
          const handle = await fixture.provider.createSession(makeCreateParams(fixture));
          opened.push(handle.sessionId);
        }

        let queuedResolved = false;
        queuedPromise = fixture.provider.createSession(makeCreateParams(fixture)).then((handle) => {
          queuedResolved = true;
          return handle;
        });
        // A short observation window: the queued create must wait rather than fail immediately.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(queuedResolved, 'a session beyond the ceiling must wait for a free slot').toBe(false);

        // The earlier sessions are still alive: back-pressure must not evict them.
        for (const sessionId of opened) {
          await expect(fixture.provider.getSession(sessionId)).resolves.not.toBeNull();
        }

        // Releasing one slot lets the queued create proceed.
        const released = opened.shift();
        if (released !== undefined) {
          await fixture.provider.releaseSession(released, 'cleanup').catch(() => undefined);
        }
        const queuedHandle = await queuedPromise;
        opened.push(queuedHandle.sessionId);
      } finally {
        for (const sessionId of opened) {
          await fixture.provider.releaseSession(sessionId, 'cleanup').catch(() => undefined);
        }
        if (queuedPromise !== undefined) {
          const queuedHandle = await queuedPromise.catch(() => null);
          if (queuedHandle !== null && !opened.includes(queuedHandle.sessionId)) {
            await fixture.provider.releaseSession(queuedHandle.sessionId, 'cleanup').catch(() => undefined);
          }
        }
        await cleanup?.();
      }
    });

    it('keeps a live session open past maxDurationSec/idleTimeoutSec (no in-run forced kill)', async () => {
      const fixture = await factory();
      try {
        const handle = await fixture.provider.createSession(
          makeCreateParams(fixture, { maxDurationSec: 1, idleTimeoutSec: 1 }),
        );

        // Issue #30: maxDurationSec/idleTimeoutSec are no longer in-run kill timers; the
        // container lives until the job ends/aborts (explicit release). Wait past both windows
        // and assert the session is still alive and reusable.
        const waitMs = Math.min(reclaimTimeoutMs, 1_500);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        const current = await fixture.provider.getSession(handle.sessionId);
        expect(current, 'session must not be auto-reclaimed by maxDurationSec/idleTimeoutSec').not.toBeNull();
        expect(current?.status).not.toBe('closed');
        expect(current?.status).not.toBe('failed');
        await expect(fixture.provider.releaseSession(handle.sessionId, 'test-done')).resolves.toBeUndefined();
      } finally {
        await cleanup?.();
      }
    });
  });
}
