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
let selectorsUrl = '';
let cardsScopeUrl = '';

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
    if (url.pathname === '/selectors') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Selectors Site</title></head>
        <body>
        <h1>发布时间</h1>
        <span class="note">第一条</span><span class="note">第二条</span>
        <a href="/target">链接文字</a>
        <table><tr><th>名称</th><th>数值</th></tr><tr><td>甲</td><td>1</td></tr></table>
        </body></html>`);
      return;
    }
    if (url.pathname === '/cards-scope') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Cards Scope Site</title></head>
        <body>
        <section id="scope-a">
          <article><h3>甲一测试标题</h3><span aria-label="点赞">11</span></article>
          <article><h3>甲二测试标题</h3><span aria-label="点赞">12</span></article>
          <article><h3>甲三测试标题</h3><span aria-label="点赞">13</span></article>
        </section>
        <section id="scope-b">
          <article><h3>乙一测试标题</h3><span aria-label="点赞">21</span></article>
          <article><h3>乙二测试标题</h3><span aria-label="点赞">22</span></article>
          <article><h3>乙三测试标题</h3><span aria-label="点赞">23</span></article>
        </section>
        </body></html>`);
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
  selectorsUrl = `http://${testHost}:${port}/selectors`;
  cardsScopeUrl = `http://${testHost}:${port}/cards-scope`;
  loginOrigin = new URL(loginUrl).origin;

  database = await createTestDatabase();
  provider = createSelfhostBrowserProvider({
    docker: engine,
    image: IMAGE,
    signingSecret: 'contract-root-secret',
    maxConcurrency: 2,
    extraAllowedInternalHosts: [{ host: testHost, port }],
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

    it('applies the provider default device profile: 1920x1080 screen over a 1280x800 viewport, zh-CN and Asia/Shanghai', async () => {
      if (engine === undefined || database === undefined) throw new Error('docker fixture missing');
      const defaultProfileProvider = createSelfhostBrowserProvider({
        docker: engine,
        image: IMAGE,
        signingSecret: 'test-signing-secret-device-profile',
        maxConcurrency: 1,
        extraAllowedInternalHosts: [{ host: testHost, port: Number(new URL(loginUrl).port) }],
        db: database.db,
        // Exactly what deps.ts now passes from the M6B config.
        deviceProfile: {
          screen: { width: 1920, height: 1080 },
          locale: 'zh-CN',
          timezoneId: 'Asia/Shanghai',
          acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      });
      const handle = await defaultProfileProvider.createSession({
        workspaceId: 'ws-device-profile',
        ownerActorId: 'actor-device-profile',
        mode: 'human_login',
        allowedDomains: [testHost],
        initialUrl: loginUrl,
        maxDurationSec: 90,
        idleTimeoutSec: 90,
      });
      try {
        await defaultProfileProvider.goto(handle.sessionId, loginUrl);
        const page = await defaultProfileProvider.pageFor(handle.sessionId);
        if (page === null) throw new Error('no live page');
        const env = await page.evaluate(() => {
          const g = globalThis as unknown as {
            screen: { width: number; height: number };
            innerWidth: number;
            innerHeight: number;
            outerWidth: number;
            devicePixelRatio: number;
            navigator: { language: string };
          };
          return {
            screenWidth: g.screen.width,
            screenHeight: g.screen.height,
            innerWidth: g.innerWidth,
            innerHeight: g.innerHeight,
            outerWidth: g.outerWidth,
            devicePixelRatio: g.devicePixelRatio,
            language: g.navigator.language,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          };
        });
        // Screen comes from the device profile; the viewport stays the SoM contract size.
        expect(env.screenWidth).toBe(1920);
        expect(env.screenHeight).toBe(1080);
        expect(env.innerWidth).toBe(1280);
        expect(env.innerHeight).toBe(800);
        expect(env.outerWidth).toBeLessThan(env.screenWidth);
        expect(env.devicePixelRatio).toBe(1);
        expect(env.language).toBe('zh-CN');
        expect(env.timeZone).toBe('Asia/Shanghai');
      } finally {
        await defaultProfileProvider.releaseSession(handle.sessionId, 'test_done');
        await defaultProfileProvider.dispose();
      }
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

    it('measures the original container across boundaries, replacement and deferred growth', async () => {
      if (!provider) throw new Error('provider missing');
      const { sessionId } = await provider.createSession({
        workspaceId: 'ws-scroll', ownerActorId: 'actor-scroll', mode: 'automation',
        allowedDomains: [testHost], initialUrl: loginUrl, maxDurationSec: 120, idleTimeoutSec: 120,
      });
      try {
        const page = await provider.pageFor(sessionId);
        if (!page) throw new Error('no live page');
        const pane = '<div id="main" tabindex="0" style="height:300px;width:320px;overflow:auto">' +
          '<div style="height:1600px"><span style="opacity:0">private</span>start</div></div>';
        await page.setContent(pane + pane.replace('main', 'side'));
        await page.evaluate('main.scrollTop=1300');
        const ambiguous = await provider.scroll(sessionId, { direction: 'down' });
        expect(ambiguous.status).toBe('ambiguous_scroll_containers');
        expect(ambiguous.candidates).toHaveLength(2);
        await provider.click(sessionId, { selector: '#main' });
        expect(await provider.scroll(sessionId, { direction: 'down' })).toMatchObject({
          status: 'already_at_boundary', before: 1300, delta: 0,
        });
        expect(await page.evaluate('side.scrollTop')).toBe(0);
        await page.setContent(`<iframe srcdoc='${pane}' style="height:340px;width:350px"></iframe>`);
        await page.evaluate(`window.pane = document.querySelector('iframe').contentDocument.querySelector('#main');
          pane.onscroll = () => pane.replaceWith(pane.cloneNode(true))`);
        const interrupted = await provider.scroll(sessionId, {
          selector: '#main', direction: 'down', amount: 200, maxScrolls: 2,
        });
        expect(interrupted).toMatchObject({ reason: 'target_detached', moved: true, delta: 200 });
        expect(interrupted.steps).toHaveLength(1);
        expect(await page.evaluate("document.querySelector('iframe').contentDocument.querySelector('#main').scrollTop")).toBe(0);
        await page.evaluate(`window.pane = document.querySelector('iframe').contentDocument.querySelector('#main');
          pane.onscroll = () => setTimeout(() => pane.firstChild.style.height = '2000px', 200)`);
        expect(await provider.scroll(sessionId, {
          selector: '#main', direction: 'bottom', maxScrolls: 3,
        })).toMatchObject({ after: 1700, remaining: 0 });
        await page.setContent(pane + pane.replace('main', 'overlay'));
        await page.evaluate(`overlay.style.cssText += ';position:fixed;inset:0;display:none';
          main.onwheel = () => overlay.style.display = 'block'`);
        const paced = await provider.scroll(sessionId, {
          direction: 'down', amount: 1, humanize: true, selector: '#main',
        });
        expect(paced.visibleSummary).toBe('start');
        expect(await page.evaluate('overlay.scrollTop')).toBe(0);
      } finally {
        await provider.releaseSession(sessionId, 'scroll-target');
      }
    });

    it('counts a partially clipped pane at its boundary and honors a click on its exposed strip', async () => {
      if (!provider) throw new Error('provider missing');
      const { sessionId } = await provider.createSession({
        workspaceId: 'ws-scroll', ownerActorId: 'actor-scroll', mode: 'automation',
        allowedDomains: [testHost], initialUrl: loginUrl, viewport: { width: 1000, height: 800 },
        maxDurationSec: 120, idleTimeoutSec: 120,
      });
      try {
        const page = await provider.pageFor(sessionId);
        if (!page) throw new Error('no live page');
        await page.setContent(`
          <style>
            body { margin:0; overflow:hidden; display:flex }
            section { width:500px; height:400px; overflow:auto }
            section > div { height:1600px }
            #main { clip-path:inset(0 60% 0 0) }
          </style>
          <section id="main" tabindex="0"><div></div></section>
          <section id="side"><div></div></section>`);
        await page.evaluate('main.scrollTop = 1200');
        const positions = () => page.evaluate('[window.scrollY, main.scrollTop, side.scrollTop]');
        const down = { direction: 'down' as const, amount: 200 };
        const first = await provider.scroll(sessionId, down);
        const beforeClick = await positions();
        await provider.clickAt(sessionId, 0.1, 0.125);
        await page.evaluate('main.blur()');
        const clicked = await provider.scroll(sessionId, down);
        expect({
          status: first.status, progress: first.candidates?.map((c) => c.progress).sort(),
          beforeClick, clicked: clicked.status, offset: clicked.before, afterClick: await positions(),
        }).toEqual({
          status: 'ambiguous_scroll_containers', progress: [0, 1],
          beforeClick: [0, 1200, 0], clicked: 'already_at_boundary', offset: 1200, afterClick: [0, 1200, 0],
        });
      } finally {
        await provider.releaseSession(sessionId, 'scroll-target');
      }
    });

    it('keeps exposed rows, rendered slot text and the last wheel offset before removal', async () => {
      if (!provider) throw new Error('provider missing');
      const { sessionId } = await provider.createSession({
        workspaceId: 'ws-scroll', ownerActorId: 'actor-scroll', mode: 'automation',
        allowedDomains: [testHost], initialUrl: loginUrl, viewport: { width: 1000, height: 800 },
        maxDurationSec: 120, idleTimeoutSec: 120,
      });
      try {
        const page = await provider.pageFor(sessionId);
        if (!page) throw new Error('no live page');
        const pane = (id: string, text: string) =>
          `<div id="${id}" tabindex="0" style="height:400px;width:400px;overflow:auto">
            <div style="height:1600px">${text}</div></div>`;
        const side = `<aside style="position:absolute;right:0;top:0">${pane('side', 'side')}</aside>`;
        const masks = [0, 160, 340].map((y) =>
          `<div style="position:absolute;top:${y}px;width:400px;height:${y === 160 ? 80 : 60}px;background:black"></div>`,
        ).join('');
        await page.setContent('<body style="margin:0;overflow:hidden">' + pane('main', 'main') + side + masks);
        await page.evaluate('main.scrollTop = 1200');
        const result = await provider.scroll(sessionId, { direction: 'down' });
        expect(result.status).toBe('ambiguous_scroll_containers');
        expect(result.candidates?.map((c) => c.progress).sort()).toEqual([0, 1]);
        await page.evaluate('main.focus()');
        expect((await provider.scroll(sessionId, { direction: 'down' })).status).toBe('already_at_boundary');
        await provider.clickAt(sessionId, 0.1, 0.125);
        await page.evaluate('main.blur()');
        expect((await provider.scroll(sessionId, { direction: 'down' })).status).toBe('already_at_boundary');
        expect(await page.evaluate('side.scrollTop')).toBe(0);

        await page.setContent('<div id="host"></div>' + pane('main', `
          <span style="clip-path:inset(100%)"><b>clipped</b></span>
          <span style="color:transparent">clear</span>
          <span style="-webkit-text-fill-color:transparent">transparent</span>
          <div id="slots"><span slot="show">visible</span><span slot="hide">hidden</span>unused</div>`) + side);
        await page.evaluate(`host.attachShadow({mode:'open'}).textContent='direct';
          slots.attachShadow({mode:'open'}).innerHTML='<slot name="show">fallback</slot><section style="opacity:0"><slot name="hide"></slot></section>'`);
        const candidates = await provider.scroll(sessionId, { direction: 'down' });
        expect(candidates.candidates?.map((c) => c.anchor).sort()).toEqual(['side', 'visible']);
        const scroll = { direction: 'down' as const, selector: '#main' };
        expect((await provider.scroll(sessionId, { ...scroll, amount: 1 })).visibleSummary).toBe('visible');

        await page.setContent(pane('main', 'start'));
        await page.evaluate(`window.wheels = 0; main.onwheel = () => wheels++;
          main.onscroll = () => { window.actual = main.scrollTop; main.remove(); }`);
        const interrupted = await provider.scroll(sessionId, { ...scroll, amount: 200, humanize: true });
        const actual = await page.evaluate('window.actual');
        expect(await page.evaluate('window.wheels')).toBe(1);
        expect(actual).toBeGreaterThan(0);
        expect(interrupted).toMatchObject({
          reason: 'target_detached', moved: true, after: actual, delta: actual,
          steps: [{ before: 0, after: actual, delta: actual, reason: 'target_detached' }],
        });
      } finally {
        await provider.releaseSession(sessionId, 'scroll-target');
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

    it('Issue #32: extract supports Playwright selectors (:has-text / text=) and returns a Chinese correction for bad ones', async () => {
      if (provider === undefined) throw new Error('provider missing');
      const params = {
        workspaceId: 'ws-extract-selector',
        ownerActorId: 'actor-extract-selector',
        mode: 'automation' as const,
        allowedDomains: [testHost],
        initialUrl: selectorsUrl,
        viewport: { width: 1024, height: 700 },
        maxDurationSec: 120,
        idleTimeoutSec: 120,
      };
      const handle = await provider.createSession(params);
      try {
        const scoped = await provider.extract({
          sessionId: handle.sessionId,
          selector: 'h1:has-text("发布时间")',
          mode: 'text',
        });
        expect(scoped.content.trim()).toBe('发布时间');

        const byText = await provider.extract({
          sessionId: handle.sessionId,
          selector: 'text=发布时间',
          mode: 'text',
        });
        expect(byText.content.trim()).toBe('发布时间');

        const links = await provider.extract({
          sessionId: handle.sessionId,
          selector: 'a:has-text("链接文字")',
          mode: 'links',
        });
        const parsedLinks = JSON.parse(links.content) as Array<{ text: string; href: string }>;
        expect(parsedLinks).toEqual([{ text: '链接文字', href: expect.stringContaining('/target') }]);

        const table = await provider.extract({
          sessionId: handle.sessionId,
          selector: 'table:has-text("名称")',
          mode: 'table_json',
        });
        expect(JSON.parse(table.content)).toEqual([[['名称', '数值'], ['甲', '1']]]);

        // Zero matches for an otherwise valid Playwright selector: bounded wait + correction.
        await expect(
          provider.extract({
            sessionId: handle.sessionId,
            selector: 'span:has-text("不存在的文案")',
            mode: 'text',
          }),
        ).rejects.toThrow(/选择器 .* 无法解析/u);

        // Invalid selector syntax: correction, never a raw querySelector SyntaxError.
        const invalid = await provider
          .extract({ sessionId: handle.sessionId, selector: 'span:has-text(', mode: 'text' })
          .then(() => null)
          .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
        expect(invalid).not.toBeNull();
        expect(invalid ?? '').toContain('Playwright');
        expect(invalid ?? '').toContain("mode:'text'");
        expect(invalid ?? '').not.toContain('querySelector');
        expect(invalid ?? '').not.toContain('SyntaxError');
      } finally {
        await provider.releaseSession(handle.sessionId, 'extract-selector');
      }
    }, 60_000);

    it('Issue #32: cards extraction scopes a Playwright selector instead of running querySelector', async () => {
      if (provider === undefined) throw new Error('provider missing');
      const params = {
        workspaceId: 'ws-extract-cards-scope',
        ownerActorId: 'actor-extract-cards-scope',
        mode: 'automation' as const,
        allowedDomains: [testHost],
        initialUrl: cardsScopeUrl,
        viewport: { width: 1024, height: 700 },
        maxDurationSec: 120,
        idleTimeoutSec: 120,
      };
      const handle = await provider.createSession(params);
      try {
        const scoped = await provider.extract({
          sessionId: handle.sessionId,
          selector: 'section:has-text("乙")',
          mode: 'cards',
        });
        const cards = JSON.parse(scoped.content) as Array<{ title?: string }>;
        expect(cards.map((card) => card.title)).toEqual(['乙一测试标题', '乙二测试标题', '乙三测试标题']);

        const byId = await provider.extract({
          sessionId: handle.sessionId,
          selector: '#scope-a',
          mode: 'cards',
        });
        const scopedById = JSON.parse(byId.content) as Array<{ title?: string }>;
        expect(scopedById.map((card) => card.title)).toEqual(['甲一测试标题', '甲二测试标题', '甲三测试标题']);

        await expect(
          provider.extract({ sessionId: handle.sessionId, selector: 'section:has-text(', mode: 'cards' }),
        ).rejects.toThrow(/选择器 .* 无法解析/u);
      } finally {
        await provider.releaseSession(handle.sessionId, 'extract-cards-scope');
      }
    }, 60_000);

    it('Issue #32 P0-1: reuses the snapshot generation for an unchanged page so earlier refs stay clickable', async () => {
      if (provider === undefined) throw new Error('provider missing');
      const params = {
        workspaceId: 'ws-ref-generation',
        ownerActorId: 'actor-ref-generation',
        mode: 'automation' as const,
        allowedDomains: [testHost],
        initialUrl: loginUrl,
        viewport: { width: 1024, height: 700 },
        maxDurationSec: 120,
        idleTimeoutSec: 120,
      };
      const handle = await provider.createSession(params);
      try {
        await provider.waitFor(handle.sessionId, { mode: 'networkidle', timeoutMs: 5_000 }).catch(() => undefined);
        const first = await provider.snapshot(handle.sessionId);
        const submit = first.elements.find((element) => element.name === 'Submit');
        expect(submit, 'Submit button should be collected').toBeTruthy();

        const second = await provider.snapshot(handle.sessionId);
        // Unchanged interactive refs must not rotate the generation/refs (Issue #32 P0-1).
        expect(second.snapshotId).toBe(first.snapshotId);
        const secondSubmit = second.elements.find((element) => element.name === 'Submit');
        expect(secondSubmit?.ref).toBe(submit!.ref);

        await expect(provider.click(handle.sessionId, { ref: submit!.ref })).resolves.toBeTruthy();
        const extracted = await provider.extract({ sessionId: handle.sessionId, mode: 'text' });
        expect(extracted.content).toContain('SUBMITTED');
      } finally {
        await provider.releaseSession(handle.sessionId, 'ref-generation');
      }
    }, 60_000);
  },
);
