import { createServer, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DockerEngine } from '../src/docker.js';
import { createSelfhostBrowserProvider, type SelfhostBrowserProvider } from '../src/browser-provider.js';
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
/** Every path the test server actually answered, so "never issued" is observable. */
const servedPaths: string[] = [];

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
    extraAllowedInternalHosts: [testHost, ...(lanAddress === undefined ? [] : [lanAddress])],
    reaperIntervalMs: 500,
    // Deterministic resolver: the exempted test host resolves for real, everything else is
    // public unless the test says otherwise.
    resolveHost: async (host) => {
      if (host === REBIND_HOST) return [{ address: PRIVATE_ADDRESS, family: 4 }];
      if (host === testHost) return [{ address: '192.168.215.254', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
  });
  await provider.reapOrphans();
});

afterAll(async () => {
  if (provider !== undefined) await provider.dispose();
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

  it('relaxes the document allowlist for human_login but not for automation', async () => {
    const providerRef = makeProvider();
    // Same allowlist for both; only the mode differs. A real SSO hop leaves the site's own
    // domains, and the operator is the one driving, so human_login must be able to follow it
    // while protocol + SSRF still apply.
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
      const landed = await providerRef.goto(
        humanLogin.sessionId,
        `http://${testHost}:${String(port)}/login`,
      );
      expect(landed.url).toContain('/login');
      // Even in human_login, the metadata address stays blocked.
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
      extraAllowedInternalHosts: [testHost],
      reaperIntervalMs: 500,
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
