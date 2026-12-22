import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSelfhostBrowserProvider,
  type SelfhostBrowserProvider,
} from '../src/browser-provider.js';
import {
  createEgressRelay,
  type EgressRelay,
  type EgressRelayEvent,
} from '../src/egress-relay.js';
import type { ProxyRuleView } from '@secondloop/core';
import { browserImage, probeBrowserDocker } from './support/docker.js';

/**
 * The egress relay against a real browser container (Issue #57 M3a).
 *
 * Four properties, each of which only a real Chromium can prove:
 *
 * 1. a direct session keeps the container it had before this milestone (no relay env, no
 *    `--proxy-server`, no `ExtraHosts`) and still loads a page;
 * 2. a relay session really routes through the control plane: `https://example.com` loads and
 *    the relay logs the authorise + direct dial for that exact host;
 * 3. the relay's routing is live per hostname, so `http://example.org` (no direct rule) reaches
 *    the relay and is refused by the M3a stub dialer instead of escaping directly — the
 *    fail-closed path, not a silent fallback to the host's own egress;
 * 4. a relay session cannot reach `127.0.0.1:3000`: the page gate hard-blocks it and no CONNECT
 *    for that host ever reaches the relay.
 *
 * Skips with a stated reason when there is no Docker socket or no browser image, exactly like
 * the SSRF suite, so `pnpm test` stays green on a machine without them.
 */

const IMAGE = browserImage();
const docker = await probeBrowserDocker();
const available = docker.available;
const reason = docker.available ? '' : docker.reason;
const engine = docker.engine;

const TEST_HOST = 'host.docker.internal';

let server: Server | undefined;
let localPort = 0;
let provider: SelfhostBrowserProvider | undefined;
let relay: EgressRelay | undefined;
let relayPort = 0;
const relayEvents: EgressRelayEvent[] = [];

/** `example.com` goes direct (class D through the relay); everything else uses the node. */
const directExampleRule: ProxyRuleView = {
  id: 'rule-example-direct',
  workspaceId: 'ws-egress',
  scope: 'domain',
  pattern: 'example.com',
  targetKind: 'direct',
  targetId: null,
  humanizePacing: false,
  trustCookieDomains: [],
  enabled: true,
  position: 0,
};

beforeAll(async () => {
  if (!available || engine === undefined) return;
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>direct-mode-ok</title></head><body>ok</body></html>');
  });
  await new Promise<void>((resolve) => server?.listen(0, '0.0.0.0', resolve));
  const address = server.address();
  localPort = typeof address === 'object' && address !== null ? address.port : 0;

  // Bound to loopback only: OrbStack / Docker Desktop reach the host loopback through
  // `host.docker.internal`, which is the same path the control plane uses in production.
  relay = createEgressRelay({
    port: 0,
    bindAddresses: ['127.0.0.1'],
    onEvent: (event) => {
      relayEvents.push(event);
      // The relay's own log, printed so a failing run shows what it decided and a passing run
      // shows the traffic actually went through it.
      console.log(
        `[egress-relay] ${event.type}` +
          (event.sessionId === undefined ? '' : ` session=${event.sessionId}`) +
          (event.host === undefined ? '' : ` ${event.host}:${String(event.port ?? 0)}`) +
          (event.selection === undefined ? '' : ` via=${event.selection}`) +
          (event.reason === undefined ? '' : ` reason=${event.reason}`),
      );
    },
  });
  await relay.ensureListening();
  relayPort = relay.listeningPort();

  provider = createSelfhostBrowserProvider({
    docker: engine,
    image: IMAGE,
    signingSecret: 'contract-root-secret',
    maxConcurrency: 2,
    // Only the controlled test host is exempt; everything else goes through the normal gate.
    extraAllowedInternalHosts: [{ host: TEST_HOST, port: localPort }],
    egressRelay: {
      relay,
      port: relayPort,
      rules: () => [directExampleRule],
    },
  });
  await provider.reapOrphans();
});

afterAll(async () => {
  if (provider !== undefined) await provider.dispose();
  if (relay !== undefined) await relay.close();
  if (server !== undefined) await new Promise<void>((resolve) => server?.close(() => resolve()));
});

function providerRef(): SelfhostBrowserProvider {
  if (provider === undefined) throw new Error('provider missing');
  return provider;
}

describe.skipIf(!available)(
  `browser egress relay (${reason === '' ? 'docker + browser image' : reason})`,
  () => {
    if (reason !== '') console.warn(`browser egress relay skipped: ${reason}`);

    function relaySessionParams() {
      return {
        workspaceId: 'ws-egress',
        ownerActorId: 'actor-egress',
        mode: 'automation' as const,
        allowedDomains: [] as string[],
        maxDurationSec: 180,
        idleTimeoutSec: 180,
        // A node selection is what turns the relay on; the site rule then overrides it for
        // example.com, which is the per-hostname routing this milestone exists for.
        egress: { kind: 'node' as const, targetId: 'node-1' },
      };
    }

    it('keeps a direct session unchanged and loads a page', async () => {
      const handle = await providerRef().createSession({
        workspaceId: 'ws-egress',
        ownerActorId: 'actor-egress',
        mode: 'automation',
        allowedDomains: [TEST_HOST],
        maxDurationSec: 180,
        idleTimeoutSec: 180,
      });
      try {
        const landed = await providerRef().goto(
          handle.sessionId,
          `http://${TEST_HOST}:${String(localPort)}/login`,
        );
        expect(landed.title).toBe('direct-mode-ok');
        // Nothing relay-shaped happened: a direct session is never registered on the relay.
        expect(relay?.activeSessionCount()).toBe(0);
        expect(
          relayEvents.filter((event) => event.sessionId === handle.sessionId),
        ).toEqual([]);
      } finally {
        await providerRef().releaseSession(handle.sessionId, 'egress-direct-test');
      }
    });

    it('routes a relay session through the control plane per hostname', async () => {
      const handle = await providerRef().createSession(relaySessionParams());
      try {
        expect(relay?.activeSessionCount()).toBe(1);
        const landed = await providerRef().goto(handle.sessionId, 'https://example.com/');
        expect(landed.url).toContain('example.com');
        expect(landed.title).toMatch(/Example Domain/);

        // The relay saw the CONNECT for that host and took the class D branch the site rule
        // chose — proof the bytes really left through the control plane.
        const authorised = relayEvents.filter(
          (event) =>
            event.sessionId === handle.sessionId &&
            event.host === 'example.com' &&
            event.type === 'authorized',
        );
        expect(authorised.length).toBeGreaterThan(0);
        expect(authorised[0]?.port).toBe(443);
        expect(authorised[0]?.selection).toBe('direct');
        expect(
          relayEvents.some(
            (event) =>
              event.sessionId === handle.sessionId &&
              event.type === 'direct' &&
              event.host === 'example.com',
          ),
        ).toBe(true);
      } finally {
        await providerRef().releaseSession(handle.sessionId, 'egress-relay-test');
      }
      // The token stops working with the session.
      expect(relay?.activeSessionCount()).toBe(0);
    });

    it('fails closed for a proxied host instead of falling back to a direct dial', async () => {
      const handle = await providerRef().createSession(relaySessionParams());
      try {
        // The page gate allows example.org (a public site), so the refusal has to come from
        // the relay: the node dialer is unimplemented in M3a and must never dial directly.
        await expect(
          providerRef().goto(handle.sessionId, 'http://example.org/'),
        ).rejects.toThrow();
        const failed = relayEvents.filter(
          (event) => event.sessionId === handle.sessionId && event.type === 'failed',
        );
        expect(failed.length).toBeGreaterThan(0);
        // Chromium reached the relay (proving `--proxy-server` is in effect) and the failure
        // names the node dialer rather than a direct fallback.
        expect(failed.some((event) => event.host === 'example.org' && event.selection === 'node')).toBe(
          true,
        );
        expect(failed.every((event) => (event.reason ?? '').includes('M3b'))).toBe(true);
      } finally {
        await providerRef().releaseSession(handle.sessionId, 'egress-fail-closed-test');
      }
    });

    it('hard-blocks loopback in relay mode without ever reaching the relay', async () => {
      const handle = await providerRef().createSession(relaySessionParams());
      try {
        const before = relayEvents.length;
        await expect(
          providerRef().goto(handle.sessionId, 'http://127.0.0.1:3000/api/runs'),
        ).rejects.toThrow(/blocked_host/);
        const during = relayEvents.slice(before);
        expect(during.some((event) => event.host === '127.0.0.1')).toBe(false);
      } finally {
        await providerRef().releaseSession(handle.sessionId, 'egress-loopback-test');
      }
    });
  },
);