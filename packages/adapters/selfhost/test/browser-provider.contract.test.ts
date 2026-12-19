import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  describeBrowserProviderContract,
  type BrowserProviderContractFixture,
  type LiveLoginState,
} from '@secondloop/adapter-tests';
import type { DockerEngine } from '../src/docker.js';
import {
  createSelfhostBrowserProvider,
  type SelfhostBrowserProvider,
} from '../src/browser-provider.js';
import { createLiveViewBridge } from '../src/browser-live-view.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';
import { browserImage, probeBrowserDocker } from './support/docker.js';

/**
 * The provider contract against a real browser container and real Postgres.
 *
 * The container reaches this test process through `host.docker.internal`, which is normally
 * SSRF-blocked; the provider is built with an explicit exemption so the *controlled test
 * site* is reachable while every other internal host stays blocked. That is exactly the
 * production knob: no exemption is set outside a controlled deployment.
 */

const IMAGE = browserImage();

// Probe at collection time so `describe.skipIf(!available)` sees the real answer: the guard
// runs before any `beforeAll`, so a probe inside `beforeAll` would only ever skip.
const docker = await probeBrowserDocker();
const engine: DockerEngine | undefined = docker.engine;
const available = docker.available;
const reason = docker.available ? '' : docker.reason;

let database: TestDatabase | undefined;
let provider: SelfhostBrowserProvider | undefined;

let server: Server | undefined;
let testHost = 'host.docker.internal';
let loginUrl = '';
let offsiteRedirectUrl = '';
let loginOrigin = '';
let shadowUrl = '';
let tallUrl = '';

const SID_COOKIE = 'HTTPONLY-SID-VALUE';
const LS_VALUE = 'LS-VALUE-123';
const SS_VALUE = 'SS-VALUE-456';
const IDB_VALUE = 'IDB-TOKEN-789';

beforeAll(async () => {
  if (!available || engine === undefined) return;

  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/offsite') {
      res.writeHead(302, { Location: 'https://evil.example.invalid/steal' });
      res.end();
      return;
    }
    if (url.pathname === '/shadow') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Shadow Site</title></head>
        <body style="margin:0"><div id="host"></div>
        <script>
          const host = document.getElementById('host');
          const sr = host.attachShadow({ mode: 'open' });
          const btn = document.createElement('button');
          btn.textContent = '立即支付';
          btn.style.cssText = 'position:absolute;left:0;top:0;width:240px;height:80px;cursor:pointer';
          sr.appendChild(btn);
        </script></body></html>`);
      return;
    }
    if (url.pathname === '/tall') {
      const blocks = Array.from({ length: 80 }, (_, i) => `<div style="height:60px">row ${i}</div>`).join('');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Tall Site</title></head>
        <body style="margin:0">
        <button id="top-btn" style="display:block;width:200px;height:40px">顶部按钮</button>
        ${blocks}
        </body></html>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>SL Test Site</title></head><body>
       <input id="username" placeholder="type here" />
       <button id="submit">Submit</button>
       <div id="result">(none)</div>
       <script>document.getElementById('submit').onclick=()=>{document.getElementById('result').textContent='SUBMITTED '+document.getElementById('username').value;};</script>
       </body></html>`,
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, '0.0.0.0', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  loginUrl = `http://${testHost}:${port}/login`;
  offsiteRedirectUrl = `http://${testHost}:${port}/offsite`;
  shadowUrl = `http://${testHost}:${port}/shadow`;
  tallUrl = `http://${testHost}:${port}/tall`;
  loginOrigin = new URL(loginUrl).origin;

  database = await createTestDatabase();
  provider = createSelfhostBrowserProvider({
    docker: engine,
    image: IMAGE,
    signingSecret: 'contract-root-secret',
    maxConcurrency: 2,
    extraAllowedInternalHosts: [testHost],
    reaperIntervalMs: 500,
    db: database.db,
  });
  await provider.reapOrphans();
});

afterAll(async () => {
  if (provider !== undefined) await provider.dispose();
  if (server !== undefined) await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (database !== undefined) await database.close();
});

function makeFixture(): BrowserProviderContractFixture {
  if (provider === undefined) throw new Error('provider fixture missing');
  const prov = provider;
  return {
    provider: prov,
    testHost,
    loginUrl,
    offsiteRedirectUrl,
    async seedLoginState(sessionId) {
      const page = await prov.pageFor(sessionId);
      const context = await prov.contextFor(sessionId);
      if (page === null || context === null) throw new Error('no live session to seed');
      if (!page.url().startsWith(loginOrigin)) await prov.goto(sessionId, loginUrl);
      await context.addCookies([
        { name: 'sid', value: SID_COOKIE, url: loginUrl, httpOnly: true, secure: false, sameSite: 'Lax' },
      ]);
      await page.evaluate(async () => {
        // No global `DOM` lib in this package: assert the page globals locally.
        const idb = (globalThis as unknown as {
          indexedDB: { open(name: string, version?: number): any };
        }).indexedDB;
        localStorage.setItem('auth_ls', 'LS-VALUE-123');
        sessionStorage.setItem('auth_ss', 'SS-VALUE-456');
        await new Promise<void>((resolve, reject) => {
          const request = idb.open('poc-db', 1);
          request.onupgradeneeded = () => {
            try {
              request.result.createObjectStore('tokens', { keyPath: 'k' });
            } catch {
              // store already exists
            }
          };
          request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction('tokens', 'readwrite');
            tx.objectStore('tokens').put({ k: 'token', v: 'IDB-TOKEN-789' });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          };
          request.onerror = () => reject(request.error);
        });
      });
    },
    async readLoginState(sessionId): Promise<LiveLoginState> {
      const page = await prov.pageFor(sessionId);
      const context = await prov.contextFor(sessionId);
      if (page === null || context === null) throw new Error('no live session to read');
      if (!page.url().startsWith(loginOrigin)) await prov.goto(sessionId, loginUrl);
      const cookies = await context.cookies();
      const sid = cookies.find((cookie) => cookie.name === 'sid');
      const dom = await page.evaluate(async () => {
        // No global `DOM` lib in this package: assert the page globals locally.
        const idbFactory = (globalThis as unknown as {
          indexedDB: { open(name: string, version?: number): any };
        }).indexedDB;
        const ls = Object.fromEntries(Object.entries(localStorage)) as Record<string, string>;
        const ss = Object.fromEntries(Object.entries(sessionStorage)) as Record<string, string>;
        const idb = await new Promise<Array<{ key: string; value: unknown }>>((resolve) => {
          try {
            const request = idbFactory.open('poc-db', 1);
            request.onupgradeneeded = () => {
              try {
                request.result.createObjectStore('tokens', { keyPath: 'k' });
              } catch {
                // ignore
              }
            };
            request.onsuccess = () => {
              const db = request.result;
              if (!db.objectStoreNames.contains('tokens')) {
                resolve([]);
                return;
              }
              const tx = db.transaction('tokens', 'readonly');
              const get = tx.objectStore('tokens').get('token');
              get.onsuccess = () =>
                resolve(get.result ? [{ key: 'token', value: (get.result as { v: unknown }).v }] : []);
              get.onerror = () => resolve([]);
            };
            request.onerror = () => resolve([]);
          } catch {
            resolve([]);
          }
        });
        return { ls, ss, idb };
      });
      return {
        httpOnlyCookie: sid ? sid.value : null,
        localStorage: dom.ls,
        sessionStorage: dom.ss,
        indexedDb: dom.idb,
      };
    },
    async consumeLiveViewTicket(ticket, sessionId, actorId, workspaceId) {
      await prov.consumeLiveViewTicket(ticket, sessionId, actorId, workspaceId);
    },
  };
}

describe.skipIf(!available)(
  `selfhost browser provider (${reason === '' ? 'docker + browser image' : reason})`,
  () => {
    if (reason !== '') {
      // Printed rather than swallowed: a silent skip reads as "passing".
      console.warn(`browser provider contract skipped: ${reason}`);
    }

    describeBrowserProviderContract('selfhost playwright/Chromium', () => makeFixture(), {
      maxConcurrency: 2,
      reclaimTimeoutMs: 15_000,
      cleanup: async () => {
        await provider?.cleanup();
      },
    });

    it('live view streams frames and forwards a real click and IME input', async () => {
      if (provider === undefined) throw new Error('provider missing');
      const fixture = makeFixture();
      const params = {
        workspaceId: 'ws-live',
        ownerActorId: 'actor-live',
        mode: 'human_login' as const,
        allowedDomains: [testHost],
        initialUrl: loginUrl,
        viewport: { width: 1024, height: 700 },
        maxDurationSec: 120,
        idleTimeoutSec: 120,
      };
      const handle = await provider.createSession(params);
      try {
        // Issue a one-time ticket and verify it can be consumed exactly once.
        const ticket = await provider.issueLiveViewTicket({
          sessionId: handle.sessionId,
          actorId: params.ownerActorId,
          workspaceId: params.workspaceId,
          interactive: true,
          ttlSec: 60,
        });
        expect(ticket.embedUrl).toContain('/live-view?ticket=');
        const claims = await provider.consumeLiveViewTicket(
          ticket.ticket,
          handle.sessionId,
          params.ownerActorId,
          params.workspaceId,
        );
        expect(claims.sessionId).toBe(handle.sessionId);
        expect(claims.interactive).toBe(true);
        await expect(
          provider.consumeLiveViewTicket(
            ticket.ticket,
            handle.sessionId,
            params.ownerActorId,
            params.workspaceId,
          ),
        ).rejects.toThrow();

        const context = await provider.contextFor(handle.sessionId);
        const page = await provider.pageFor(handle.sessionId);
        if (context === null || page === null) throw new Error('no live page');
        let frames = 0;
        const bridge = await createLiveViewBridge({
          context,
          page,
          sink: {
            onFrame: () => {
              frames += 1;
            },
          },
        });
        await bridge.start({ maxWidth: 1024, maxHeight: 700, quality: 70 });

        // Wait for at least one frame so we know the screencast is live.
        const deadline = Date.now() + 8_000;
        while (frames === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(frames, 'expected at least one screencast frame').toBeGreaterThan(0);

        // Click the input, then insert CJK text through Input.insertText (the IME/paste path).
        const box = await page.locator('#username').boundingBox();
        if (box === null) throw new Error('username input not found');
        await bridge.dispatchInput({
          type: 'mouse',
          event: {
            type: 'mousePressed',
            x: box.x + box.width / 2,
            y: box.y + box.height / 2,
            button: 'left',
            clickCount: 1,
          },
        });
        await bridge.dispatchInput({
          type: 'mouse',
          event: {
            type: 'mouseReleased',
            x: box.x + box.width / 2,
            y: box.y + box.height / 2,
            button: 'left',
            clickCount: 1,
          },
        });
        await bridge.dispatchInput({ type: 'insertText', text: '中文输入' });
        await new Promise((resolve) => setTimeout(resolve, 300));
        const value = await page.inputValue('#username');
        expect(value).toBe('中文输入');

        await bridge.stop();
      } finally {
        await provider.releaseSession(handle.sessionId, 'live-view-test');
      }
    });

    it('P0-1: describePoint pierces an open shadow root and returns the inner button text', async () => {
      if (provider === undefined) throw new Error('provider missing');
      const params = {
        workspaceId: 'ws-shadow',
        ownerActorId: 'actor-shadow',
        mode: 'automation' as const,
        allowedDomains: [testHost],
        initialUrl: shadowUrl,
        viewport: { width: 1024, height: 700 },
        maxDurationSec: 120,
        idleTimeoutSec: 120,
      };
      const handle = await provider.createSession(params);
      try {
        // The shadow button occupies (0,0)-(240,80); describe its centre in normalized coords.
        // elementFromPoint retargets the inner button to the shadow host, so the old
        // describePoint returned an empty description and the sensitive-action gate was
        // bypassed. Piercing the shadow root must surface the real button text.
        const nx = 120 / params.viewport.width;
        const ny = 40 / params.viewport.height;
        const description = await provider.describePoint(handle.sessionId, nx, ny);
        expect(`${description.summary} ${description.text}`).toContain('立即支付');
      } finally {
        await provider.releaseSession(handle.sessionId, 'shadow-describe');
      }
    });

    it('P1-2: a scaled screenshot on a scrolled page maps and annotates without the scroll offset', async () => {
      if (provider === undefined) throw new Error('provider missing');
      const params = {
        workspaceId: 'ws-scroll',
        ownerActorId: 'actor-scroll',
        mode: 'automation' as const,
        allowedDomains: [testHost],
        initialUrl: tallUrl,
        viewport: { width: 1024, height: 700 },
        maxDurationSec: 120,
        idleTimeoutSec: 120,
      };
      const handle = await provider.createSession(params);
      try {
        const page = await provider.pageFor(handle.sessionId);
        if (page === null) throw new Error('no live page');
        await page.evaluate(() => {
          const g = globalThis as unknown as { scrollTo?: (x: number, y: number) => void };
          g.scrollTo?.(0, 1200);
        });
        const snapshot = await provider.snapshot(handle.sessionId);
        expect(snapshot.elements.length).toBeGreaterThan(0);
        const shot = await provider.screenshot(handle.sessionId, { scale: 0.5, annotate: true });
        // The scaled capture is viewport * 0.5; annotate produced SoM labels for the refs.
        expect(shot.metadata.som).toBeDefined();
        const decoded = await import('@napi-rs/canvas').then((m) => m.loadImage(Buffer.from(shot.base64, 'base64')));
        expect(decoded.width).toBe(Math.round(params.viewport.width * 0.5));
        expect(decoded.height).toBe(Math.round(params.viewport.height * 0.5));
      } finally {
        await provider.releaseSession(handle.sessionId, 'scroll-scale');
      }
    });

    it('P2-2: a browser_click by SoM [eN] label resolves to the real ref for the current generation', async () => {
      if (provider === undefined) throw new Error('provider missing');
      const params = {
        workspaceId: 'ws-som',
        ownerActorId: 'actor-som',
        mode: 'automation' as const,
        allowedDomains: [testHost],
        initialUrl: loginUrl,
        viewport: { width: 1024, height: 700 },
        maxDurationSec: 120,
        idleTimeoutSec: 120,
      };
      const handle = await provider.createSession(params);
      try {
        const snapshot = await provider.snapshot(handle.sessionId);
        const shot = await provider.screenshot(handle.sessionId, { annotate: true });
        const first = shot.metadata.som?.labels[0];
        if (first === undefined) throw new Error('no SoM label produced');
        expect(snapshot.elements.some((element) => element.ref === first.ref)).toBe(true);
        // Passing the `eN` label back as a ref must resolve through the persisted map, not fail
        // as an unknown ref. Describe it via a click preflight-free path: describeTarget resolves.
        const described = await provider.describeTarget(handle.sessionId, { ref: first.label });
        expect(described.summary.length + described.text.length).toBeGreaterThan(0);
      } finally {
        await provider.releaseSession(handle.sessionId, 'som-label');
      }
    });
  },
);
