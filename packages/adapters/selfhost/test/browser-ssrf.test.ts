import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DockerEngine } from '../src/docker.js';
import {
  createSelfhostBrowserProvider,
  isMetadataLinkLocal,
  type SelfhostBrowserProvider,
} from '../src/browser-provider.js';
import { guardEgressTarget } from '../src/egress-guard.js';
import { browserImage, probeBrowserDocker } from './support/docker.js';

/**
 * SSRF negatives against a real container, plus the concurrency ceiling.
 *
 * Each case below is one of the bypasses the review found: a name that resolves into a
 * private range, a `data:` document navigation, a 302 that leaves the allowlist, a second page
 * opened at a forbidden URL, and four parallel first tool calls against a limit of two.
 */

const IMAGE = browserImage();

const docker = await probeBrowserDocker();
const engine: DockerEngine | undefined = docker.engine;
const available = docker.available;
const reason = docker.available ? '' : docker.reason;

/** The controlled test site, normally SSRF-blocked; exempted so the suite can reach it. */
const testHost = 'host.docker.internal';
/** A name the fake resolver points at a private address (a DNS-rebinding stand-in). */
const REBIND_HOST = 'rebind.ssrf.test';
const PRIVATE_ADDRESS = '10.1.2.3';

let server: Server | undefined;
let port = 0;
let loginUrl = '';
let offsiteRedirectUrl = '';
let sameOriginRedirectUrl = '';
let provider: SelfhostBrowserProvider | undefined;
/** Separate provider for the local-access policy tests (no LAN exemption, mutable decisions). */
let localProvider: SelfhostBrowserProvider | undefined;
/** Cloud-mode provider: every local/private target is hard-blocked without a prompt. */
let cloudProvider: SelfhostBrowserProvider | undefined;
let localDecision: 'allow_once' | 'allow_remember' | 'deny' = 'deny';
const localRequests: Array<{ origin: string; host: string; port: number; protocol: string; url: string }> = [];
const rememberCalls: string[] = [];
const rememberedOrigins = new Set<string>();
let cloudRequests = 0;
/** Every path the test server actually answered, so "never issued" is observable. */
const servedPaths: string[] = [];
/** Host headers observed per path, proving a local relay keeps the page's original Host. */
const servedHosts: Record<string, string[]> = {};

/**
 * The host's own LAN address.
 *
 * The container can reach it (so a request that *is* issued is recorded) while it is not in
 * the session's allowlist, which is what makes "the redirect was refused before it was sent"
 * an observation rather than an assertion about our own bookkeeping.
 */
function hostLanAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && entry.internal === false) return entry.address;
    }
  }
  return undefined;
}

const lanAddress = hostLanAddress();

beforeAll(async () => {
  if (!available || engine === undefined) return;
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    servedPaths.push(url.pathname);
    const hostHeader = String(req.headers.host ?? '');
    (servedHosts[url.pathname] ??= []).push(hostHeader);
    if (url.pathname === '/offsite') {
      // A hop to a host that is neither allowlisted nor internal-looking: only a check made
      // *before* the request goes out can stop it.
      res.writeHead(302, { Location: 'https://evil.example.invalid/steal' });
      res.end();
      return;
    }
    if (url.pathname === '/offsite-lan') {
      // A hop to the host's LAN address: reachable from the container, and off the allowlist.
      // If Chromium followed the 302 the server would answer `/leaked`.
      res.writeHead(302, {
        Location: `http://${lanAddress ?? '127.0.0.1'}:${String(port)}/leaked`,
      });
      res.end();
      return;
    }
    if (url.pathname === '/bounce') {
      // Positive control: a same-origin redirect must still work.
      res.writeHead(302, { Location: '/login' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (url.pathname === '/form') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Form</title></head><body>
         <input id="user" type="text" name="user" value="visible-user" />
         <input id="pass" type="password" name="pass" value="hunter2-should-not-leak" />
         </body></html>`,
      );
      return;
    }
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>SSRF Test Site</title></head><body>
       <div id="result">(none)</div>
       </body></html>`,
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, '0.0.0.0', resolve));
  const address = server.address();
  port = typeof address === 'object' && address !== null ? address.port : 0;
  loginUrl = `http://${testHost}:${String(port)}/login`;
  offsiteRedirectUrl = `http://${testHost}:${String(port)}/offsite`;
  sameOriginRedirectUrl = `http://${testHost}:${String(port)}/bounce`;

  provider = createSelfhostBrowserProvider({
    docker: engine,
    image: IMAGE,
    signingSecret: 'contract-root-secret',
    maxConcurrency: 2,
    extraAllowedInternalHosts: [
      { host: testHost, port },
      ...(lanAddress === undefined ? [] : [{ host: lanAddress, port }]),
    ],
    // Deterministic resolver: the exempted test host resolves for real, everything else is
    // public unless the test says otherwise.
    resolveHost: async (host) => {
      if (host === REBIND_HOST) return [{ address: PRIVATE_ADDRESS, family: 4 }];
      if (host === testHost) return [{ address: '192.168.215.254', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
  });
  await provider.reapOrphans();

  localProvider = createSelfhostBrowserProvider({
    docker: engine,
    image: IMAGE,
    signingSecret: 'contract-root-secret',
    maxConcurrency: 2,
    extraAllowedInternalHosts: [{ host: testHost, port }],
    resolveHost: async (host) => {
      if (host === testHost) return [{ address: '192.168.215.254', family: 4 }];
      if (host === 'evil.local') return [{ address: '169.254.169.254', family: 4 }];
      if (host === 'mapped-metadata.local') return [{ address: '::ffff:169.254.169.254', family: 6 }];
      if (host === 'mapped-private.local') return [{ address: '::ffff:192.168.1.5', family: 6 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
    localNetworkMode: 'selfhost',
    blockedLocalPorts: [54321],
    hostInterfaceIps: lanAddress === undefined ? [] : [lanAddress],
    requestLocalAccess: async (request) => {
      localRequests.push({
        origin: request.origin,
        host: request.host,
        port: request.port,
        protocol: request.protocol,
        url: request.url,
      });
      return localDecision;
    },
    rememberLocalAccess: async ({ origin }) => {
      rememberCalls.push(origin);
      rememberedOrigins.add(origin);
    },
    hasLocalAccessGrant: async ({ origin }) => rememberedOrigins.has(origin),
  });
  await localProvider.reapOrphans();

  cloudProvider = createSelfhostBrowserProvider({
    docker: engine,
    image: IMAGE,
    signingSecret: 'contract-root-secret',
    maxConcurrency: 2,
    extraAllowedInternalHosts: [{ host: testHost, port }],
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    localNetworkMode: 'cloud',
    requestLocalAccess: async () => {
      cloudRequests += 1;
      return 'allow_once';
    },
  });
  await cloudProvider.reapOrphans();
});

afterAll(async () => {
  if (provider !== undefined) await provider.dispose();
  if (localProvider !== undefined) await localProvider.dispose();
  if (cloudProvider !== undefined) await cloudProvider.dispose();
  if (server !== undefined) await new Promise<void>((resolve) => server?.close(() => resolve()));
});

function makeProvider(): SelfhostBrowserProvider {
  if (provider === undefined) throw new Error('provider missing');
  return provider;
}

async function openSession(allowedDomains: string[] = [testHost]): Promise<string> {
  const handle = await makeProvider().createSession({
    workspaceId: 'ws-ssrf',
    ownerActorId: 'actor-ssrf',
    mode: 'automation',
    allowedDomains,
    initialUrl: loginUrl,
    maxDurationSec: 120,
    idleTimeoutSec: 120,
  });
  return handle.sessionId;
}

describe.skipIf(!available)(`browser SSRF negatives (${reason === '' ? 'docker + browser image' : reason})`, () => {
  if (reason !== '') console.warn(`browser SSRF negatives skipped: ${reason}`);

  it('refuses a navigation whose hostname resolves into a private range', async () => {
    const providerRef = makeProvider();
    const sessionId = await openSession();
    try {
      await expect(
        providerRef.goto(sessionId, `http://${REBIND_HOST}/latest/meta-data/`),
      ).rejects.toThrow(/blocked_host/);
      const page = await providerRef.pageFor(sessionId);
      expect(page?.url() ?? '').not.toContain(REBIND_HOST);
    } finally {
      await providerRef.releaseSession(sessionId, 'ssrf-test');
    }
  });

  it('refuses a subresource fetch to a host that resolves into a private range', async () => {
    const providerRef = makeProvider();
    const sessionId = await openSession();
    try {
      const page = await providerRef.pageFor(sessionId);
      if (page === null) throw new Error('no page');
      const outcome = await page.evaluate(async (target: string) => {
        try {
          const response = await fetch(target);
          return { ok: response.ok, status: response.status };
        } catch (error) {
          return { ok: false, status: -1, message: String(error) };
        }
      }, `http://${REBIND_HOST}/latest/meta-data/`);
      expect(outcome.ok).toBe(false);
    } finally {
      await providerRef.releaseSession(sessionId, 'ssrf-test');
    }
  });

  it('refuses a data: document navigation but still allows data: subresources', async () => {
    const providerRef = makeProvider();
    const sessionId = await openSession();
    try {
      await expect(
        providerRef.goto(sessionId, 'data:text/html,<h1>pwned</h1>'),
      ).rejects.toThrow(/forbidden_protocol/);

      const page = await providerRef.pageFor(sessionId);
      if (page === null) throw new Error('no page');
      // An inline data: image is a normal subresource and must keep working.
      const loaded = await page.evaluate(async () => {
        // No global `DOM` lib in this package: assert the page globals locally.
        const doc = (globalThis as unknown as {
          document: { createElement(tag: string): any; body: any };
        }).document;
        const img = doc.createElement('img');
        img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        doc.body.appendChild(img);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return img.naturalWidth;
      });
      expect(loaded).toBeGreaterThan(0);
    } finally {
      await providerRef.releaseSession(sessionId, 'ssrf-test');
    }
  });

  it('refuses a 302 that leaves the allowlist', async () => {
    const providerRef = makeProvider();
    const sessionId = await openSession();
    try {
      await expect(providerRef.goto(sessionId, offsiteRedirectUrl)).rejects.toThrow();
      const page = await providerRef.pageFor(sessionId);
      expect(page?.url() ?? '').not.toContain('evil.example.invalid');
    } finally {
      await providerRef.releaseSession(sessionId, 'ssrf-test');
    }
  });

  it('still follows a same-origin 302', async () => {
    // Positive control: refusing cross-origin hops must not break ordinary redirects.
    const providerRef = makeProvider();
    const sessionId = await openSession();
    try {
      const landed = await providerRef.goto(sessionId, sameOriginRedirectUrl);
      expect(landed.url).toContain('/login');
    } finally {
      await providerRef.releaseSession(sessionId, 'ssrf-test');
    }
  });

  it('never sends the request a 302 points at when the target is off the allowlist', async () => {
    if (lanAddress === undefined) {
      console.warn('skipping redirect-issuance check: no non-internal IPv4 interface');
      return;
    }
    const providerRef = makeProvider();
    const sessionId = await openSession();
    try {
      servedPaths.length = 0;
      await expect(
        providerRef.goto(sessionId, `http://${testHost}:${String(port)}/offsite-lan`),
      ).rejects.toThrow();
      // Give a stray request time to arrive before asserting it never did.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(servedPaths).toContain('/offsite-lan');
      expect(servedPaths).not.toContain('/leaked');
    } finally {
      await providerRef.releaseSession(sessionId, 'ssrf-test');
    }
  });

  it('never echoes a password field value into a snapshot', async () => {
    const providerRef = makeProvider();
    const sessionId = await openSession();
    try {
      await providerRef.goto(sessionId, `http://${testHost}:${String(port)}/form`);
      const snapshot = await providerRef.snapshot(sessionId);
      const rendered = JSON.stringify(snapshot.elements);
      expect(rendered).not.toContain('hunter2-should-not-leak');
      // The username field is not secret and keeps a usable name, so the snapshot still helps.
      expect(rendered).toContain('"name":"user"');
    } finally {
      await providerRef.releaseSession(sessionId, 'ssrf-test');
    }
  });

  it('opens public browsing by default while an explicit scope still binds every mode', async () => {
    const providerRef = makeProvider();
    // Public-open: an empty allowlist lets both automation and human_login reach a public
    // host, so an OAuth/SSO hop no longer needs a special-case relaxation. An explicit
    // scope (`allowedDomains` non-empty) binds every mode, and protocol + SSRF still apply.
    const publicOpen = await providerRef.createSession({
      workspaceId: 'ws-mode',
      ownerActorId: 'actor-mode',
      mode: 'automation',
      allowedDomains: [],
      maxDurationSec: 120,
      idleTimeoutSec: 120,
    });
    try {
      const landed = await providerRef.goto(
        publicOpen.sessionId,
        `http://${testHost}:${String(port)}/login`,
      );
      expect(landed.url).toContain('/login');
    } finally {
      await providerRef.releaseSession(publicOpen.sessionId, 'ssrf-test');
    }

    const automation = await providerRef.createSession({
      workspaceId: 'ws-mode',
      ownerActorId: 'actor-mode',
      mode: 'automation',
      allowedDomains: ['example.com'],
      maxDurationSec: 120,
      idleTimeoutSec: 120,
    });
    const humanLogin = await providerRef.createSession({
      workspaceId: 'ws-mode',
      ownerActorId: 'actor-mode',
      mode: 'human_login',
      allowedDomains: ['example.com'],
      maxDurationSec: 120,
      idleTimeoutSec: 120,
    });
    try {
      await expect(
        providerRef.goto(automation.sessionId, `http://${testHost}:${String(port)}/login`),
      ).rejects.toThrow(/domain_not_allowed/);
      await expect(
        providerRef.goto(humanLogin.sessionId, `http://${testHost}:${String(port)}/login`),
      ).rejects.toThrow(/domain_not_allowed/);
      // Even in human_login, the metadata address stays hard-blocked.
      await expect(
        providerRef.goto(humanLogin.sessionId, 'http://169.254.169.254/latest/meta-data/'),
      ).rejects.toThrow(/blocked_host/);
    } finally {
      await providerRef.releaseSession(automation.sessionId, 'ssrf-test');
      await providerRef.releaseSession(humanLogin.sessionId, 'ssrf-test');
    }
  });

  it('gates a second page opened at a forbidden URL', async () => {
    const providerRef = makeProvider();
    const sessionId = await openSession();
    try {
      const context = await providerRef.contextFor(sessionId);
      if (context === null) throw new Error('no context');
      const opened = await context.newPage();
      await opened.goto(`http://${REBIND_HOST}/popup`, { timeout: 10_000 }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(opened.url()).not.toContain(REBIND_HOST);
      await opened.close().catch(() => undefined);
    } finally {
      await providerRef.releaseSession(sessionId, 'ssrf-test');
    }
  });

  it('never oversells the concurrency ceiling under parallel creation', async () => {
    // A dedicated provider so the shared one is not disturbed, and a limit of one so the
    // window is as wide as it can be.
    if (engine === undefined) throw new Error('docker engine missing');
    const isolated = createSelfhostBrowserProvider({
      docker: engine,
      image: IMAGE,
      signingSecret: 'contract-root-secret',
      maxConcurrency: 1,
      // Queue past the ceiling with a short timeout so this parallel burst still observes
      // back-pressure instead of waiting the default two minutes.
      queueTimeoutMs: 50,
      extraAllowedInternalHosts: [{ host: testHost, port }],
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    try {
      const results = await Promise.allSettled(
        [0, 1, 2, 3].map(() =>
          isolated.createSession({
            workspaceId: 'ws-race',
            ownerActorId: 'actor-race',
            mode: 'automation',
            allowedDomains: [testHost],
            initialUrl: loginUrl,
            maxDurationSec: 120,
            idleTimeoutSec: 120,
          }),
        ),
      );
      const fulfilled = results.filter((entry) => entry.status === 'fulfilled');
      const rejected = results.filter((entry) => entry.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(3);
      for (const entry of rejected) {
        if (entry.status !== 'rejected') continue;
        expect(String(entry.reason)).toMatch(/concurrency limit reached/);
      }
    } finally {
      await isolated.dispose();
    }
  }, 90_000);
});

describe.skipIf(!available)(`browser local-network access (${reason === '' ? 'docker + browser image' : reason})`, () => {
  async function openLocalSession(providerRef: SelfhostBrowserProvider): Promise<string> {
    const handle = await providerRef.createSession({
      workspaceId: 'ws-local',
      ownerActorId: 'actor-local',
      mode: 'automation',
      allowedDomains: [],
      maxDurationSec: 120,
      idleTimeoutSec: 120,
    });
    return handle.sessionId;
  }

  it('grants localhost through the in-container relay and keeps the original origin and Host', async () => {
    if (localProvider === undefined) throw new Error('local provider missing');
    localDecision = 'allow_once';
    localRequests.length = 0;
    servedHosts['/local-origin'] = [];
    const sessionId = await openLocalSession(localProvider);
    try {
      const target = `http://localhost:${String(port)}/local-origin`;
      const landed = await localProvider.goto(sessionId, target);
      expect(landed.url).toBe(target);
      expect(localRequests.map((entry) => entry.origin)).toEqual([`http://localhost:${String(port)}`]);

      const page = await localProvider.pageFor(sessionId);
      if (page === null) throw new Error('no page');
      const location = await page.evaluate(() => {
        const g = globalThis as unknown as { location: { origin: string; host: string } };
        return { origin: g.location.origin, host: g.location.host };
      });
      expect(location.origin).toBe(`http://localhost:${String(port)}`);
      expect(location.host).toBe(`localhost:${String(port)}`);

      // sessionStorage is origin-scoped: if the URL had been rewritten to host.docker.internal
      // the value would be gone after the second navigation.
      await page.evaluate(() => {
        const g = globalThis as unknown as { sessionStorage: { setItem(k: string, v: string): void } };
        g.sessionStorage.setItem('relay-probe', 'kept');
      });
      await localProvider.goto(sessionId, `http://localhost:${String(port)}/local-origin?again=1`);
      const probe = await page.evaluate(() => {
        const g = globalThis as unknown as { sessionStorage: { getItem(k: string): string | null } };
        return g.sessionStorage.getItem('relay-probe');
      });
      expect(probe).toBe('kept');
      // The host server saw the page's original Host header, not the relay target.
      expect(servedHosts['/local-origin']?.at(-1)).toBe(`localhost:${String(port)}`);

      // The IPv6 loopback alias is granted as its own origin and relayed too.
      const v6Target = `http://[::1]:${String(port)}/local-origin`;
      const v6Landed = await localProvider.goto(sessionId, v6Target);
      expect(v6Landed.url).toBe(v6Target);
      expect(localRequests.map((entry) => entry.origin)).toContain(`http://[::1]:${String(port)}`);
    } finally {
      await localProvider.releaseSession(sessionId, 'local-test');
    }
  }, 60_000);

  it('remembers an allowed local origin and reuses the persisted grant in a new session', async () => {
    if (localProvider === undefined) throw new Error('local provider missing');
    const origin = `http://127.0.0.1:${String(port)}`;
    localDecision = 'allow_remember';
    localRequests.length = 0;
    rememberCalls.length = 0;
    const first = await openLocalSession(localProvider);
    try {
      await localProvider.goto(first, `${origin}/local-origin`);
      expect(rememberCalls).toContain(origin);
      expect(localRequests).toHaveLength(1);
    } finally {
      await localProvider.releaseSession(first, 'local-test');
    }

    // A brand-new session has no in-memory grant; only the persisted grant can let it through.
    localDecision = 'deny';
    localRequests.length = 0;
    const second = await openLocalSession(localProvider);
    try {
      const landed = await localProvider.goto(second, `${origin}/local-origin`);
      expect(landed.url).toBe(`${origin}/local-origin`);
      expect(localRequests).toHaveLength(0);
    } finally {
      await localProvider.releaseSession(second, 'local-test');
    }
  }, 60_000);

  it('refuses a local origin when the operator denies it, with a Chinese explanation', async () => {
    if (localProvider === undefined) throw new Error('local provider missing');
    localDecision = 'deny';
    localRequests.length = 0;
    const sessionId = await openLocalSession(localProvider);
    try {
      const target = `http://localhost:${String(port)}/local-origin`;
      let message = '';
      try {
        await localProvider.goto(sessionId, target);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('local_access_denied');
      expect(message).toContain('拒绝');
      expect(localRequests).toHaveLength(1);
      const page = await localProvider.pageFor(sessionId);
      expect(page?.url() ?? '').not.toContain(`localhost:${String(port)}/local-origin`);
    } finally {
      await localProvider.releaseSession(sessionId, 'local-test');
    }
  }, 60_000);

  it('hard-blocks infrastructure ports and cloud-mode local targets without prompting', async () => {
    if (localProvider === undefined || cloudProvider === undefined) throw new Error('provider missing');
    localDecision = 'allow_once';
    localRequests.length = 0;
    cloudRequests = 0;
    const sessionId = await openLocalSession(localProvider);
    try {
      for (const url of [
        'http://localhost:9222/json/version',
        'http://127.0.0.1:9223/json/version',
        'http://localhost:54321/',
        'http://192.168.1.10:9222/json',
        'http://169.254.169.254/latest/meta-data/',
      ]) {
        await expect(localProvider.goto(sessionId, url), url).rejects.toThrow(/blocked_host/);
      }
      expect(localRequests, 'a hard block must never reach the operator').toHaveLength(0);
    } finally {
      await localProvider.releaseSession(sessionId, 'local-test');
    }

    const cloudSession = await openLocalSession(cloudProvider);
    try {
      await expect(
        cloudProvider.goto(cloudSession, `http://localhost:${String(port)}/local-origin`),
      ).rejects.toThrow(/blocked_host/);
      expect(cloudRequests, 'cloud mode never offers a local-access prompt').toBe(0);
    } finally {
      await cloudProvider.releaseSession(cloudSession, 'local-test');
    }
  }, 60_000);

  it('hard-blocks an IPv4-mapped metadata address (dotted ::ffff:) before prompting', async () => {
    if (localProvider === undefined) throw new Error('local provider missing');
    localDecision = 'allow_once';
    localRequests.length = 0;
    const sessionId = await openLocalSession(localProvider);
    try {
      await expect(
        localProvider.goto(sessionId, 'http://mapped-metadata.local/latest'),
      ).rejects.toThrow(/blocked_host/);
      expect(localRequests, 'mapped metadata must be hard-blocked before any prompt').toHaveLength(0);
    } finally {
      await localProvider.releaseSession(sessionId, 'local-test');
    }
  }, 60_000);

  it('hard-blocks an IPv4-mapped private address before prompting', async () => {
    if (localProvider === undefined) throw new Error('local provider missing');
    localDecision = 'allow_once';
    localRequests.length = 0;
    const sessionId = await openLocalSession(localProvider);
    try {
      await expect(
        localProvider.goto(sessionId, 'http://mapped-private.local/latest'),
      ).rejects.toThrow(/blocked_host/);
      expect(localRequests, 'mapped private space must be hard-blocked before any prompt').toHaveLength(0);
    } finally {
      await localProvider.releaseSession(sessionId, 'local-test');
    }
  }, 60_000);

  it('hard-blocks a .local host resolving to the cloud metadata range before prompting', async () => {
    if (localProvider === undefined) throw new Error('local provider missing');
    localDecision = 'allow_once';
    localRequests.length = 0;
    const sessionId = await openLocalSession(localProvider);
    try {
      await expect(localProvider.goto(sessionId, 'http://evil.local/latest')).rejects.toThrow(
        /blocked_host/,
      );
      expect(localRequests, 'metadata resolution must be hard-blocked before any prompt').toHaveLength(0);
    } finally {
      await localProvider.releaseSession(sessionId, 'local-test');
    }
  }, 60_000);

  it('hard-blocks an infrastructure port on a LAN / host-interface IP without prompting', async () => {
    if (localProvider === undefined) throw new Error('local provider missing');
    if (lanAddress === undefined) return;
    localDecision = 'allow_once';
    localRequests.length = 0;
    const sessionId = await openLocalSession(localProvider);
    try {
      await expect(
        localProvider.goto(sessionId, `http://${lanAddress}:54321/`),
      ).rejects.toThrow(/blocked_host/);
      expect(localRequests).toHaveLength(0);
    } finally {
      await localProvider.releaseSession(sessionId, 'local-test');
    }
  }, 60_000);

  it('answers concurrent local-relay setups for the same port idempotently (no 409)', async () => {
    if (localProvider === undefined) throw new Error('local provider missing');
    localDecision = 'allow_once';
    localRequests.length = 0;
    const sessionId = await openLocalSession(localProvider);
    try {
      const handle = await localProvider.getSession(sessionId);
      if (handle === null) throw new Error('no live session');
      // Hit the in-container relay endpoint twice concurrently with the session's CDP token,
      // exactly like two overlapping navigations would: both must get 200, never a 409.
      const script = [
        'const token = process.env.BROWSER_CDP_TOKEN;',
        "const post = () => fetch('http://127.0.0.1:9223/local-relay', {",
        "  method: 'POST',",
        "  headers: { 'x-secondloop-cdp-token': token, 'content-type': 'application/json' },",
        "  body: JSON.stringify({ listenPort: 34567, targetHost: 'host.docker.internal', targetPort: 34567 }),",
        "}).then(async (r) => ({ status: r.status, body: await r.json() }));",
        'Promise.all([post(), post()]).then((results) => {',
        '  console.log(JSON.stringify(results));',
        '  process.exit(0);',
        '});',
      ].join('\n');
      const output = execFileSync(
        'docker',
        ['exec', handle.providerSessionRef, 'node', '-e', script],
        { encoding: 'utf8', timeout: 30_000 },
      );
      const results = JSON.parse(output.trim()) as Array<{
        status: number;
        body: { ok?: boolean; existing?: boolean };
      }>;
      expect(results.map((entry) => entry.status)).toEqual([200, 200]);
      expect(results.every((entry) => entry.body.ok === true)).toBe(true);
      expect(results.some((entry) => entry.body.existing === true)).toBe(true);

      // A repeat request for the same target after the relay exists is also idempotent.
      const repeatScript = script.replace('Promise.all([post(), post()])', 'Promise.all([post()])');
      const repeatOutput = execFileSync(
        'docker',
        ['exec', handle.providerSessionRef, 'node', '-e', repeatScript],
        { encoding: 'utf8', timeout: 30_000 },
      );
      const repeat = JSON.parse(repeatOutput.trim()) as Array<{
        status: number;
        body: { ok?: boolean; existing?: boolean };
      }>;
      expect(repeat[0]?.status).toBe(200);
      expect(repeat[0]?.body.existing).toBe(true);
    } finally {
      await localProvider.releaseSession(sessionId, 'local-test');
    }
  }, 60_000);

  it('reaches a LAN private address directly after a grant without a relay', async () => {
    if (localProvider === undefined) throw new Error('local provider missing');
    if (lanAddress === undefined) {
      console.warn('skipping LAN access check: no non-internal IPv4 interface');
      return;
    }
    localDecision = 'allow_once';
    localRequests.length = 0;
    const sessionId = await openLocalSession(localProvider);
    try {
      const target = `http://${lanAddress}:${String(port)}/local-origin`;
      const landed = await localProvider.goto(sessionId, target);
      expect(landed.url).toBe(target);
      expect(localRequests.map((entry) => entry.origin)).toEqual([`http://${lanAddress}:${String(port)}`]);
    } finally {
      await localProvider.releaseSession(sessionId, 'local-test');
    }
  }, 60_000);
});


describe('isMetadataLinkLocal', () => {
  it('detects the cloud metadata address in every spelling', () => {
    for (const address of [
      '169.254.169.254',
      '[::ffff:169.254.169.254]',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::a9fe:a9fe',
      'fd00:ec2::254',
    ]) {
      expect(isMetadataLinkLocal(address), address).toBe(true);
    }
  });

  it('blocks IPv4-mapped private/loopback space', () => {
    for (const address of [
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.7',
      '::ffff:172.16.4.4',
      '::ffff:192.168.1.5',
      '::ffff:100.64.0.1',
      '::ffff:0.0.0.0',
    ]) {
      expect(isMetadataLinkLocal(address), address).toBe(true);
    }
  });

  it('leaves public addresses and unmapped private IPv4 literals grantable', () => {
    for (const address of [
      '93.184.216.34',
      '::ffff:93.184.216.34',
      '2606:2800:220:1:248:1893:25c8:1946',
      '192.168.1.5',
      '127.0.0.1',
      '10.0.0.7',
    ]) {
      expect(isMetadataLinkLocal(address), address).toBe(false);
    }
  });
});

/**
 * The three-tier SSRF matrix (Issue #57 M3a, Technical Spec §3).
 *
 * These cases are pure and container-free: `guardEgressTarget` is the single gate both the
 * navigation path and the subresource interception use, so asserting it here pins the whole
 * matrix without paying for a browser. The container-backed negatives above still run for the
 * direct tier.
 *
 * Rows are the target families the spec names; columns are the egress modes:
 *
 * - `direct` — today's behaviour, plus the tier D DNS check;
 * - `relay` with a local tunnel / sidecar node — class L, the control plane still resolves and
 *   checks every IP;
 * - `relay` with a remote-DNS third-party proxy — class R, lexical + port + domain scope only,
 *   which is exactly the state the UI and the pre-run check disclose to the operator.
 *
 * The two absolute bans are asserted explicitly: in relay mode `local_private` never reaches
 * the operator and the loopback relay is refused in every relay variant.
 */
describe('three-tier SSRF matrix (direct / class L / class R)', () => {
  type Effective = 'allowed' | 'grant' | 'blocked';
  type Mode = 'direct' | 'relay-local' | 'relay-remote';

  /** Deterministic resolver: names the test cares about, IP literals echoed back. */
  const resolver = async (host: string) => {
    if (host === 'public.example.test') return [{ address: '93.184.216.34', family: 4 }];
    if (host === 'rebind.example.test') return [{ address: '10.1.2.3', family: 4 }];
    if (host === 'metadata.example.test') return [{ address: '169.254.169.254', family: 4 }];
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)) return [{ address: host, family: 4 }];
    throw new Error('ENOTFOUND');
  };

  const cases: Array<{
    kind: string;
    url: string;
    direct: Effective;
    relayLocal: Effective;
    relayRemote: Effective;
  }> = [
    // A public name and a public IP literal are the same case for the gate.
    { kind: 'public', url: 'http://public.example.test/search', direct: 'allowed', relayLocal: 'allowed', relayRemote: 'allowed' },
    { kind: 'ip-literal', url: 'http://93.184.216.34/search', direct: 'allowed', relayLocal: 'allowed', relayRemote: 'allowed' },
    // `local_private`: grantable only in direct mode.
    { kind: 'private', url: 'http://192.168.1.10:8081/x', direct: 'grant', relayLocal: 'blocked', relayRemote: 'blocked' },
    { kind: 'loopback', url: 'http://127.0.0.1:8081/x', direct: 'grant', relayLocal: 'blocked', relayRemote: 'blocked' },
    // A loopback target on an infrastructure port is a hard block in every mode.
    { kind: 'loopback-infra-port', url: 'http://127.0.0.1:3000/api/runs', direct: 'blocked', relayLocal: 'blocked', relayRemote: 'blocked' },
    // Cloud metadata is never reachable, lexically or by resolution.
    { kind: 'metadata', url: 'http://169.254.169.254/latest/meta-data/', direct: 'blocked', relayLocal: 'blocked', relayRemote: 'blocked' },
    // A public name that resolves into a private range: class D/L catch it, class R cannot.
    { kind: 'rebind-name', url: 'http://rebind.example.test/x', direct: 'blocked', relayLocal: 'blocked', relayRemote: 'allowed' },
    { kind: 'metadata-name', url: 'http://metadata.example.test/x', direct: 'blocked', relayLocal: 'blocked', relayRemote: 'allowed' },
  ];

  const modes: Array<{ mode: Mode; egress: 'direct' | 'relay'; remoteDns: boolean; tier: 'D' | 'L' | 'R' }> = [
    { mode: 'direct', egress: 'direct', remoteDns: false, tier: 'D' },
    { mode: 'relay-local', egress: 'relay', remoteDns: false, tier: 'L' },
    { mode: 'relay-remote', egress: 'relay', remoteDns: true, tier: 'R' },
  ];

  for (const row of cases) {
    for (const entry of modes) {
      const expected =
        entry.mode === 'direct' ? row.direct : entry.mode === 'relay-local' ? row.relayLocal : row.relayRemote;
      it(`${entry.mode} / ${row.kind} -> ${expected}`, async () => {
        const verdict = await guardEgressTarget({
          url: row.url,
          mode: entry.egress,
          ...(entry.remoteDns ? { remoteDns: true } : {}),
          localNetworkMode: 'selfhost',
          portBlacklist: [3000, 3111],
          hostInterfaceIps: [],
          resolve: resolver,
        });

        expect(verdict.tier, 'tier').toBe(entry.tier);
        if (!verdict.allowed) {
          expect(expected, 'denied when the row says allowed').toBe('blocked');
          // A denial is never grantable, in any mode.
          expect(verdict.reason).toBe('blocked_host');
          expect(verdict.targetClass).toBe('hard_block');
          if (entry.egress === 'relay') {
            // The relay-mode message names the ban so an operator cannot mistake it for a
            // prompt that will never come.
            expect(verdict.message).toMatch(/代理出口模式|云元数据|解析到内网|基础设施/);
          }
          return;
        }

        expect(expected, 'allowed when the row says blocked').not.toBe('blocked');
        expect(verdict.requestLocalAccess).toBe(expected === 'grant');
        // Ban 2: the in-container loopback relay is refused in every relay variant.
        expect(verdict.relayAllowed).toBe(entry.egress === 'direct');
        // A public target is resolved and checked under class D/L and left lexical under
        // class R; a granted local/private target already had its metadata check instead.
        expect(verdict.verifyDns).toBe(expected !== 'grant' && entry.tier !== 'R');
        expect(verdict.targetClass).toBe(expected === 'grant' ? 'local_private' : 'public');
        if (entry.egress === 'relay') {
          // Ban 1, the other half: a proxied session is never offered a local/private grant.
          expect(verdict.requestLocalAccess).toBe(false);
        }
      });
    }
  }
});
