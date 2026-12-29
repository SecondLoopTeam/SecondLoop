import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type {
  AuthWallEvidence,
  BrowserCheckpoint,
  CreateBrowserSessionParams,
  SerializedBrowserState,
} from '@secondloop/core';
import { createLocalBrowserProvider } from '../src/local-browser-runtime.js';
import { LocalBrowserRuntime } from '../src/local-browser-runtime.js';
import type { SelfhostBrowserProviderOptions } from '../src/browser-provider.js';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';
import { createSelfhostBrowserProfileStore } from '../src/browser-profile-store.js';
import { createLiveViewBridge, createSessionStallMonitor } from '../src/browser-live-view.js';
import { createPgliteDatabaseRuntime, type DatabaseRuntime } from '../src/db-runtime.js';

/**
 * Real-headed local-browser integration for Issue #183 (final verification slice).
 *
 * Everything below talks to a real system Chrome for Testing (headed) through the *real*
 * `createLocalBrowserProvider` + real `BrowserMcpGateway` + real `createSelfhostBrowserProfileStore`
 * (AES-256-GCM over an embedded PGlite database — no Docker). Gated behind
 * `SECONDLOOP_E2E_HEADED_BROWSER=1` so CI never needs a GUI session.
 *
 *   SECONDLOOP_E2E_HEADED_BROWSER=1 \
 *   SECONDLOOP_CFT_PATH="/…/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
 *   pnpm --filter @secondloop/adapters-selfhost exec vitest run test/local-browser.integration.test.ts
 */

const RUN = process.env['SECONDLOOP_E2E_HEADED_BROWSER'] === '1';
const EXE = process.env['SECONDLOOP_CFT_PATH'];
const SECRET = 'integration-secret';
const TEMP_PROFILE_PREFIX = '__session_tmp__:';

const MAIN_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>SL183 App</title></head>
<body>
<h1 id="h">SecondLoop #183</h1>
<p id="intro">This is a local test application for the headed browser runtime.</p>
<label for="name">Full name</label>
<input id="name" name="name" />
<label for="file">Attachment</label>
<input id="file" name="file" type="file" />
<select id="sel"><option value="a">Alpha</option><option value="b">Bravo</option></select>
<button id="btn" type="button" onclick="document.getElementById('out').textContent='clicked:'+document.getElementById('name').value">Confirm</button>
<a id="to-page2" href="/page2" target="_blank">Open page two</a>
<div id="out">none</div>
${'<p>Padding paragraph to make the document tall enough to scroll.</p>'.repeat(30)}
<script>window.__marker = 'initial';</script>
</body></html>`;

const PAGE2_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Page Two</title></head>
<body><h1 id="p2">page two heading</h1><p id="p2text">content of the second page</p></body></html>`;

const LOGIN_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head>
<body><h1>请先登录</h1>
<form><input type="password" name="password" value="secretpw-should-not-leak" />
<button type="submit">登录</button></form>
<p>密码</p></body></html>`;

const MODAL_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Promo</title></head>
<body>
<div id="content" style="padding:24px">
  <h1>Article</h1>
  <button id="under" type="button" style="position:absolute;left:45%;top:45%;width:160px;height:60px">Behind overlay</button>
  <p>Readable article body that is blocked by an interference overlay.</p>
</div>
<div id="ovl" class="overlay" style="position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,0.35)">
  <div class="card" style="position:absolute;top:24px;right:24px;width:320px;height:200px;background:#fff;padding:12px">
    <span>Subscribe to our newsletter</span>
    <button class="close" type="button" aria-label="close" onclick="document.getElementById('ovl').remove()">×</button>
  </div>
</div>
</body></html>`;

const EDGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Edge login</title></head>
<body>
<div id="page"><button id="under" type="button" style="position:absolute;top:60px;right:180px;width:160px;height:56px">Backdrop button</button></div>
<div id="loginModal" role="dialog" style="position:fixed;top:0;right:0;width:560px;height:340px;z-index:60;background:#fff;padding:16px">
  <h2>登录</h2>
  <form><input type="password" name="pw" placeholder="密码" /><button type="button">登录</button></form>
</div>
</body></html>`;

let server: Server;
let baseUrl = '';
let port = 0;
let database: DatabaseRuntime;
let store: ReturnType<typeof createSelfhostBrowserProfileStore>;
let dataDirRoot = '';

function pageFor(url: string): string {
  if (url.startsWith('/page2')) return PAGE2_HTML;
  if (url.startsWith('/login')) return LOGIN_HTML;
  if (url.startsWith('/modal')) return MODAL_HTML;
  if (url.startsWith('/edge-')) return EDGE_HTML;
  return MAIN_HTML;
}

async function startServer(): Promise<void> {
  server = createServer((req, res) => {
    const url = req.url ?? '/';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pageFor(url));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${String(port)}`;
}

function browserOptions(): {
  docker: SelfhostBrowserProviderOptions['docker'];
  image: string;
  signingSecret: string;
  extraAllowedInternalHosts: Array<{ host: string; port: number }>;
} {
  return {
    docker: { listContainersByLabel: async () => [] } as unknown as SelfhostBrowserProviderOptions['docker'],
    image: 'unused-local',
    signingSecret: SECRET,
    extraAllowedInternalHosts: [{ host: '127.0.0.1', port }],
  };
}

async function makeRuntime(): Promise<{ runtime: LocalBrowserRuntime; dataDir: string }> {
  const dataDir = await mkdtemp(join(tmpdir(), 'sl183-e2e-'));
  const runtime = new LocalBrowserRuntime({
    dataDir,
    ...(EXE === undefined ? { preferChannel: 'chrome' as const } : { executablePath: EXE }),
    discovery: {},
  });
  return { runtime, dataDir };
}

function sessionParams(overrides: Partial<CreateBrowserSessionParams> = {}): CreateBrowserSessionParams {
  return {
    workspaceId: 'ws-e2e',
    ownerActorId: 'actor-e2e',
    mode: 'automation',
    allowedDomains: ['127.0.0.1'],
    initialUrl: baseUrl,
    maxDurationSec: 600,
    idleTimeoutSec: 600,
    viewport: { width: 1280, height: 800 },
    ...overrides,
  };
}

interface ToolContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}
interface ToolResult {
  content?: ToolContent[];
  isError?: boolean;
}

let toolId = 0;
async function callTool(
  gateway: ReturnType<typeof createBrowserMcpGateway>,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Response> {
  toolId += 1;
  return gateway.handleHttpRequest(
    new Request('http://gateway.local/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: toolId,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    }),
  );
}

async function toolResult(response: Response): Promise<ToolResult> {
  const body = (await response.json()) as { result?: ToolResult };
  return body.result ?? {};
}

function textOf(result: ToolResult): string {
  return result.content?.find((entry) => entry.type === 'text')?.text ?? '';
}

function expectOk(result: ToolResult, label: string): void {
  expect(result.isError, `${label} should not be an error: ${textOf(result)}`).not.toBe(true);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(20);
  }
  if (!(await check())) throw new Error(`timed out waiting for ${label}`);
}

beforeAll(async () => {
  if (!RUN) return;
  await startServer();
  dataDirRoot = await mkdtemp(join(tmpdir(), 'sl183-e2e-db-'));
  database = await createPgliteDatabaseRuntime({ dataDir: dataDirRoot });
  await database.connect();
  await database.migrate();
  store = createSelfhostBrowserProfileStore({ db: database.db, signingSecret: SECRET });
}, 120_000);

afterAll(async () => {
  if (!RUN) return;
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await database?.close().catch(() => undefined);
  if (dataDirRoot !== '') await rm(dataDirRoot, { recursive: true, force: true }).catch(() => undefined);
});

/* ========================================================================== */
/* 1. Full 19-tool MCP surface, all calls through the real BrowserMcpGateway  */
/* ========================================================================== */

describe.skipIf(!RUN)('1. full 19-tool MCP surface via BrowserMcpGateway (real page)', () => {
  it('exercises every one of the 19 browser MCP tools against a real headed browser', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const uploadDir = await mkdtemp(join(tmpdir(), 'sl183-upload-'));
    const uploadFile = join(uploadDir, 'upload.txt');
    await writeFile(uploadFile, 'hello from a real local file');

    const checkpoints: BrowserCheckpoint[] = [];
    const provider = createLocalBrowserProvider({
      runtime,
      ...browserOptions(),
      maxConcurrency: 2,
      allowedUploadDirs: [uploadDir],
    });
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      supportsVision: 'true',
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      resolveSharedAssetPaths: async ({ sandboxPaths }) => {
        if (sandboxPaths.length !== 1 || sandboxPaths[0] !== '/workspace/input/shared/upload.txt') {
          throw new Error('unexpected sandbox asset path');
        }
        return [uploadFile];
      },
    });
    const token = gateway.issueToken({
      actorId: 'actor-e2e',
      workspaceId: 'ws-tools',
      runId: 'run-tools',
      nodeId: 'node-tools',
      attempt: 1,
      allowedDomains: ['127.0.0.1'],
      supportsVision: 'true',
    }).token;
    const sessionIdOf = (): string => gateway.listSessions()[0]?.sessionId ?? '';

    try {
      // tool 1: browser_goto
      const goto = await toolResult(await callTool(gateway, token, 'browser_goto', { url: baseUrl }));
      expectOk(goto, 'browser_goto');
      const sessionId = sessionIdOf();
      expect(sessionId).not.toBe('');

      // tool 2: browser_snapshot
      const snap = await toolResult(await callTool(gateway, token, 'browser_snapshot'));
      expectOk(snap, 'browser_snapshot');
      expect(textOf(snap)).toContain('SecondLoop');

      // tool 3: browser_fill
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_fill', { selector: '#name', value: 'Ada' })),
        'browser_fill',
      );

      // tool 4: browser_click
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_click', { selector: '#btn' })),
        'browser_click',
      );
      const page = await provider.pageFor(sessionId);
      if (page === null) throw new Error('no page');
      expect(await page.textContent('#out')).toBe('clicked:Ada');

      // tool 5: browser_hover
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_hover', { selector: '#btn' })),
        'browser_hover',
      );

      // tool 6: browser_select
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_select', { selector: '#sel', values: ['b'] })),
        'browser_select',
      );
      expect(await page.inputValue('#sel')).toBe('b');

      // tool 7: browser_scroll
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_scroll', { direction: 'down', amount: 400 })),
        'browser_scroll',
      );

      // tool 8: browser_press_key
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_press_key', { key: 'Tab' })),
        'browser_press_key',
      );

      // tool 9: browser_wait
      expectOk(
        await toolResult(
          await callTool(gateway, token, 'browser_wait', { mode: 'selector', value: '#name', timeoutMs: 3_000 }),
        ),
        'browser_wait',
      );

      // tool 10: browser_click_at (normalized viewport coordinate)
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_click_at', { x: 0.5, y: 0.55 })),
        'browser_click_at',
      );

      // tool 11: browser_file_upload (real temp host file mapped from a sandbox path)
      expectOk(
        await toolResult(
          await callTool(gateway, token, 'browser_file_upload', {
            selector: '#file',
            paths: ['/workspace/input/shared/upload.txt'],
          }),
        ),
        'browser_file_upload',
      );
      expect(
        await page.evaluate(
          () => ((globalThis as unknown as { document: any }).document.getElementById('file') as { files?: { length: number } }).files?.length,
        ),
      ).toBe(1);

      // tool 12: browser_extract
      const extracted = await toolResult(
        await callTool(gateway, token, 'browser_extract', { mode: 'text' }),
      );
      expectOk(extracted, 'browser_extract');
      expect(textOf(extracted)).toContain('SecondLoop');

      // tool 13: browser_click that opens a real second tab (target=_blank)
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_click', { selector: '#to-page2' })),
        'browser_click (new tab)',
      );
      await waitUntil(() => (gateway.listSessions().length > 0 ? true : true), 100);

      // tool 14: browser_tabs
      const tabsResult = await toolResult(await callTool(gateway, token, 'browser_tabs'));
      expectOk(tabsResult, 'browser_tabs');
      const tabs = JSON.parse(textOf(tabsResult)) as Array<{ tabId: string; active: boolean; url: string }>;
      expect(tabs.length).toBeGreaterThanOrEqual(2);
      const second = tabs.find((tab) => tab.url.includes('/page2'));
      expect(second).toBeDefined();

      // tool 15: browser_switch_tab
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_switch_tab', { tabId: second!.tabId })),
        'browser_switch_tab',
      );

      // tool 16: browser_screenshot
      const shot = await toolResult(await callTool(gateway, token, 'browser_screenshot'));
      expectOk(shot, 'browser_screenshot');
      expect(shot.content?.some((entry) => entry.type === 'image' && (entry.data ?? '') !== '')).toBe(true);

      // tools 17/18: browser_back + browser_forward (real history)
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_goto', { url: `${baseUrl}/page2` })),
        'browser_goto page2',
      );
      expectOk(await toolResult(await callTool(gateway, token, 'browser_back')), 'browser_back');
      expectOk(await toolResult(await callTool(gateway, token, 'browser_forward')), 'browser_forward');

      // tool 18 (name): request_human_login — parks, then resume.
      const pendingLogin = callTool(gateway, token, 'request_human_login', { reason: 'need a human login' });
      await waitUntil(
        () => checkpoints.some((entry) => entry.checkpointKind === 'browser_login'),
        5_000,
        'browser_login checkpoint',
      );
      const loginCp = [...checkpoints].reverse().find((entry) => entry.checkpointKind === 'browser_login')!;
      expect(gateway.isInteractiveAllowed(loginCp.browserSessionId)).toBe(true);
      expect(gateway.resolveInterruption(loginCp.browserSessionId, loginCp.checkpointId, 'resumed')).toBe(true);
      const loginResult = await toolResult(await pendingLogin);
      expectOk(loginResult, 'request_human_login');
      expect(textOf(loginResult)).toContain('resumed');

      // tool 19: request_sensitive_action — parks, then approve.
      const pendingSensitive = callTool(gateway, token, 'request_sensitive_action', {
        reason: 'publishing is irreversible',
        action: '点击「发布」',
      });
      await waitUntil(
        () => checkpoints.some((entry) => entry.checkpointKind === 'sensitive_action'),
        5_000,
        'sensitive_action checkpoint',
      );
      const sensitiveCp = [...checkpoints].reverse().find((entry) => entry.checkpointKind === 'sensitive_action')!;
      expect(gateway.resolveInterruption(sensitiveCp.browserSessionId, sensitiveCp.checkpointId, 'approve')).toBe(true);
      const sensitiveResult = await toolResult(await pendingSensitive);
      expectOk(sensitiveResult, 'request_sensitive_action');
      expect(textOf(sensitiveResult)).toContain('approved');

      // Every one of the 19 tools ran with no error.
      expect(checkpoints.length).toBeGreaterThanOrEqual(2);
    } finally {
      await gateway.cleanup().catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(uploadDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 180_000);
});

/* ========================================================================== */
/* 3. Real encrypted storageState({indexedDB:true}) four-channel roundtrip    */
/* ========================================================================== */

interface FourChannelValues {
  cookie: string | undefined;
  localStorage: string | null;
  sessionStorage: string | null;
  indexedDb: string | undefined;
}

async function readFourChannels(
  provider: ReturnType<typeof createLocalBrowserProvider>,
  sessionId: string,
): Promise<FourChannelValues> {
  const page = await provider.pageFor(sessionId);
  const context = await provider.contextFor(sessionId);
  if (page === null || context === null) throw new Error('no page/context');
  const cookies = await context.cookies(baseUrl);
  const local = await page.evaluate(() => (globalThis as unknown as { localStorage: Storage }).localStorage.getItem('sl_ls'));
  const session = await page.evaluate(() => (globalThis as unknown as { sessionStorage: Storage }).sessionStorage.getItem('sl_ss'));
  const idb = await page.evaluate(
    () =>
      new Promise<string | undefined>((resolve, reject) => {
        const g = globalThis as unknown as { indexedDB: any };
        const request = g.indexedDB.open('sl_db');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('kv')) {
            resolve(undefined);
            return;
          }
          const get = db.transaction('kv', 'readonly').objectStore('kv').get('k1');
          get.onerror = () => reject(get.error);
          get.onsuccess = () => resolve((get.result as { val?: string } | undefined)?.val);
        };
      }),
  );
  return {
    cookie: cookies.find((cookie) => cookie.name === 'sl_ck')?.value,
    localStorage: local,
    sessionStorage: session,
    indexedDb: idb,
  };
}

describe.skipIf(!RUN)('3. encrypted four-channel storageState roundtrip (real profile store)', () => {
  it('writes cookies/localStorage/sessionStorage/IndexedDB, encrypts at rest, and restores all four', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const provider = createLocalBrowserProvider({ runtime, ...browserOptions(), maxConcurrency: 2 });
    const workspaceId = 'ws-storage';
    const ownerActorId = 'actor-storage';
    const profileKey = 'p-e2e-storage';
    let created: string[] = [];
    try {
      const first = await provider.createSession(
        sessionParams({ workspaceId, ownerActorId, initialUrl: baseUrl }),
      );
      created.push(first.sessionId);
      const page = await provider.pageFor(first.sessionId);
      const context = await provider.contextFor(first.sessionId);
      if (page === null || context === null) throw new Error('no page/context');
      await context.addCookies([{ name: 'sl_ck', value: 'ck-val', url: baseUrl }]);
      await page.evaluate(async () => {
        (globalThis as any).localStorage.setItem('sl_ls', 'ls-val');
        (globalThis as any).sessionStorage.setItem('sl_ss', 'ss-val');
        await new Promise<void>((resolve, reject) => {
          const request = (globalThis as any).indexedDB.open('sl_db', 1);
          request.onupgradeneeded = () => request.result.createObjectStore('kv');
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const tx = request.result.transaction('kv', 'readwrite');
            tx.objectStore('kv').put({ val: 'idb-val' }, 'k1');
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          };
        });
      });
      const before = await readFourChannels(provider, first.sessionId);
      expect(before).toEqual({
        cookie: 'ck-val',
        localStorage: 'ls-val',
        sessionStorage: 'ss-val',
        indexedDb: 'idb-val',
      });

      const exported = await provider.exportState(first.sessionId);
      const profile = await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'E2E storage',
        startUrl: baseUrl,
        allowedDomains: ['127.0.0.1'],
      });
      const saved = await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey,
        expectedVersion: profile.stateVersion,
        state: exported,
      });
      expect(saved.stateVersion).toBe(1);

      // The stored blob is real ciphertext (v2-gz:…), never the plaintext values or version string.
      const queryResult = await database.db.execute(
        sql`select encrypted_state_blob as blob from browser_profiles where workspace_id = ${workspaceId} and owner_actor_id = ${ownerActorId} and profile_key = ${profileKey} limit 1`,
      );
      const rows = (Array.isArray(queryResult) ? queryResult : (queryResult as { rows?: unknown[] }).rows ?? []) as Array<{
        blob: string;
      }>;
      const blob = rows[0]?.blob ?? '';
      expect(blob.startsWith('v2-gz:')).toBe(true);
      expect(blob).not.toContain('idb-val');
      expect(blob).not.toContain('ls-val');

      const loaded = await store.loadDecryptedState(workspaceId, ownerActorId, profileKey);
      expect(loaded?.state).not.toBeNull();
      const restoredState = loaded!.state as SerializedBrowserState;

      // Close the first session, then start a brand new one seeded from the decrypted state.
      await provider.releaseSession(first.sessionId, 'storage-roundtrip');
      created = created.filter((id) => id !== first.sessionId);

      const second = await provider.createSession(
        sessionParams({
          workspaceId,
          ownerActorId,
          initialUrl: baseUrl,
          initialState: restoredState,
        }),
      );
      created.push(second.sessionId);
      const after = await readFourChannels(provider, second.sessionId);
      expect(after).toEqual(before);
    } finally {
      for (const id of created) await provider.releaseSession(id, 'cleanup').catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 180_000);
});

/* ========================================================================== */
/* 4. Always-headed show/hide, zero reload, form + second tab preserved       */
/* ========================================================================== */

describe.skipIf(!RUN)('4. always-headed minimize/show with zero reload + multi-tab', () => {
  it('starts minimized, preserves form/marker/second tab across hide↔show, resyncs the human tab', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const provider = createLocalBrowserProvider({ runtime, ...browserOptions(), maxConcurrency: 2 });
    let sessionId = '';
    try {
      const handle = await provider.createSession(sessionParams({ workspaceId: 'ws-window' }));
      sessionId = handle.sessionId;

      const initial = await provider.getWindowState?.(sessionId);
      expect(initial).toMatchObject({ available: true, visible: false, state: 'minimized' });
      const shown = await provider.showWindow?.(sessionId, { focus: true });
      expect(shown).toMatchObject({ available: true, visible: true, state: 'normal' });

      const page1 = await provider.pageFor(sessionId);
      if (page1 === null) throw new Error('no page');
      await provider.goto(sessionId, baseUrl);
      await page1.fill('#name', '王五');
      await page1.evaluate(() => {
        (globalThis as unknown as { __marker: string }).__marker = 'kept';
      });

      const context = await provider.contextFor(sessionId);
      if (context === null) throw new Error('no context');
      const tab2 = await context.newPage();
      await tab2.goto(`${baseUrl}/page2`);
      const tabsBefore = await provider.tabs(sessionId);
      const tab2Info = tabsBefore.find((tab) => tab.url.includes('/page2'));
      expect(tab2Info).toBeDefined();
      await provider.switchTab(sessionId, tab2Info!.tabId);

      // hide → show must not reload the document.
      const hidden = await provider.hideWindow?.(sessionId);
      expect(hidden).toMatchObject({ available: true, visible: false, state: 'minimized' });
      const reshown = await provider.showWindow?.(sessionId, { focus: true });
      expect(reshown).toMatchObject({ available: true, visible: true, state: 'normal' });

      expect(await page1.$eval('#name', (el) => (el as unknown as { value: string }).value)).toBe('王五');
      expect(
        await page1.evaluate(() => (globalThis as unknown as { __marker?: string }).__marker),
      ).toBe('kept');
      expect(await tab2.textContent('#p2text')).toBe('content of the second page');
      const tabsAfter = await provider.tabs(sessionId);
      expect(tabsAfter.length).toBeGreaterThanOrEqual(2);

      // Simulate a human switching back to the first tab while parked, then hand back to the AI:
      // resume must re-sync the active page to the human-visible tab.
      await provider.setSessionStatus(sessionId, 'awaiting_human_login');
      await page1.bringToFront();
      await provider.setSessionStatus(sessionId, 'active');
      const activeTab = (await provider.tabs(sessionId)).find((tab) => tab.active);
      expect(activeTab?.url.startsWith(baseUrl) && !activeTab?.url.includes('/page2')).toBe(true);
      expect(await provider.currentUrl(sessionId)).not.toContain('/page2');
    } finally {
      if (sessionId !== '') await provider.releaseSession(sessionId, 'cleanup').catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 180_000);
});

/* ========================================================================== */
/* 5. OS close during a pending interruption → same-id reopen + ticket rotation */
/* ========================================================================== */

describe.skipIf(!RUN)('5. OS close wakes pending interruption; reopen reuses sessionId and rotates tickets', () => {
  it('aborts the pending wait on browser disconnect, reopens under the same id and rejects the old ticket', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const workspaceId = 'ws-reopen';
    const ownerActorId = 'actor-reopen';
    const checkpoints: BrowserCheckpoint[] = [];
    const operatorWaits: unknown[] = [];
    const unexpectedCloseLog: string[] = [];

    let gateway: ReturnType<typeof createBrowserMcpGateway> | undefined;
    const provider = createLocalBrowserProvider({
      runtime,
      ...browserOptions(),
      maxConcurrency: 2,
      db: database.db,
      saveLocalSessionSnapshot: async ({ workspaceId: ws, ownerActorId: actor, sessionId, state, expiresAt, expectedGeneration }) => {
        await store.saveSessionSnapshot({
          workspaceId: ws,
          ownerActorId: actor,
          sessionId,
          state,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
        });
      },
      loadLocalSessionSnapshot: async ({ workspaceId: ws, ownerActorId: actor, sessionId }) =>
        store.loadSessionSnapshot({ workspaceId: ws, ownerActorId: actor, sessionId }).catch(() => null),
      deleteLocalSessionSnapshot: async ({ workspaceId: ws, ownerActorId: actor, sessionId }) => {
        await store.deleteSessionSnapshot({ workspaceId: ws, ownerActorId: actor, sessionId }).catch(() => undefined);
      },
      onUnexpectedSessionClose: (sessionId, reason) => {
        unexpectedCloseLog.push(reason);
        gateway?.abortSessionInterruptions(sessionId, reason);
      },
    });
    gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      supportsVision: 'true',
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      onOperatorTakeoverWaiting: async (checkpoint) => {
        operatorWaits.push(checkpoint);
      },
    });
    const token = gateway.issueToken({
      actorId: ownerActorId,
      workspaceId,
      runId: 'run-reopen',
      nodeId: 'node-reopen',
      attempt: 1,
      allowedDomains: ['127.0.0.1'],
    }).token;

    let sessionId = '';
    try {
      expectOk(await toolResult(await callTool(gateway, token, 'browser_goto', { url: baseUrl })), 'goto');
      sessionId = gateway.listSessions()[0]!.sessionId;
      const page = await provider.pageFor(sessionId);
      if (page === null) throw new Error('no page');
      await page.evaluate(() => localStorage.setItem('login_marker', 'remember-me'));

      const oldTicket = await provider.issueLiveViewTicket({
        sessionId,
        actorId: ownerActorId,
        workspaceId,
        interactive: true,
      });

      // Park a real interruption: operator takeover makes the next tool call wait.
      expect(gateway.requestOperatorTakeover(sessionId)).not.toBe('not_found');
      const pendingSnapshot = callTool(gateway, token, 'browser_snapshot');
      await waitUntil(() => operatorWaits.length > 0, 8_000, 'operator_takeover checkpoint');
      // Let the park settle (status persisted, snapshot saved) before the OS close.
      await sleep(900);

      // OS-level close: the browser context disappears mid-wait.
      const context = await provider.contextFor(sessionId);
      if (context === null) throw new Error('no context');
      // Simulate an OS-level close: tear down the whole browser (not just one tab).
      await context.browser()?.close().catch(() => undefined);
      await context.close().catch(() => undefined);
      await waitUntil(
        () => provider.getSession(sessionId).then((session) => session === null),
        15_000,
        'session closed',
      );

      // The pending tool call resolves instead of hanging.
      const closedResult = await Promise.race([
        pendingSnapshot.then((response) => toolResult(response)),
        sleep(8_000).then(() => {
          throw new Error('pending interruption was never woken by the OS close');
        }),
      ]);
      expect(closedResult.isError).not.toBe(true);
      const closedText = textOf(closedResult);
      // The pending wait resolved promptly (a human takeover aborted on disconnect), not hung.
      expect(closedText).toContain('operator_takeover_stopped');

      await waitUntil(
        async () => (await provider.getRecoverableSessionRecord!(sessionId))?.recoverable === true,
        10_000,
        'closed/recoverable session row',
      );
      const recoverable = await provider.getRecoverableSessionRecord!(sessionId);
      expect(recoverable?.recoverable, JSON.stringify(recoverable)).toBe(true);

      // Reopen the same session id, restoring the encrypted login state.
      const reopened = await provider.reopenLocalSession!(sessionId, { workspaceId, ownerActorId, focus: true });
      expect(reopened.window).toMatchObject({ available: true, state: 'normal' });
      expect(reopened.ticket).toBeDefined();

      const reopenedPage = await provider.pageFor(sessionId);
      if (reopenedPage === null) throw new Error('no reopened page');
      const marker = await reopenedPage.evaluate(() => localStorage.getItem('login_marker'));
      expect(marker).toBe('remember-me');

      // Old-generation ticket is refused; the fresh ticket from reopen is accepted.
      expect(() => provider.verifyLiveViewTicket(oldTicket.ticket, sessionId)).toThrow(
        /stale session generation/,
      );
      expect(() => provider.verifyLiveViewTicket(reopened.ticket!.ticket, sessionId)).not.toThrow();
      gateway.markSessionReopened(sessionId);
    } finally {
      await gateway.cleanup().catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 240_000);
});

/* ========================================================================== */
/* 6. Full-slot priority queue + stall probe (no false positive when hidden)  */
/* ========================================================================== */

describe.skipIf(!RUN)('6. full-slot priority queue + stall probe', () => {
  it('queues a resumed session ahead of a normal waiter, and never flags a hidden static page as stalled', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const provider = createLocalBrowserProvider({ runtime, ...browserOptions(), maxConcurrency: 1 });
    const ids: string[] = [];
    try {
      const a = await provider.createSession(sessionParams({ workspaceId: 'ws-queue', initialUrl: baseUrl }));
      ids.push(a.sessionId);
      // Park A: it frees its running slot while keeping the browser alive.
      await provider.setSessionStatus(a.sessionId, 'awaiting_human_login');

      const b = await provider.createSession(sessionParams({ workspaceId: 'ws-queue', initialUrl: baseUrl }));
      ids.push(b.sessionId);

      const resume = await provider.resumeSessionWithQueueStatus!(a.sessionId);
      expect(resume.status).toBe('queued');
      if (resume.status !== 'queued') throw new Error('expected queued');
      expect(resume.waitingAhead).toBe(0);
      expect(resume.queuePosition).toBe(1);

      // Releasing B lets the priority-resumed A take the slot first.
      await provider.releaseSession(b.sessionId, 'free-slot');
      ids.splice(ids.indexOf(b.sessionId), 1);
      await resume.ready;
      expect((await provider.getSession(a.sessionId))?.status).toBe('active');

      // Stall probe: a hidden (minimized) static page must never false-report a stall.
      const monitor = provider.getSessionStallMonitor!(a.sessionId);
      expect(monitor).not.toBeNull();
      monitor!.attachViewer();
      await provider.showWindow?.(a.sessionId, { focus: true });
      await monitor!.noteFrame();
      await provider.hideWindow?.(a.sessionId);
      await sleep(4_600);
      const hiddenInfo = provider.getSessionRuntimeInfo!(a.sessionId)!;
      expect(hiddenInfo.frameStalled).toBe(false);

      // A failing injected probe on a visible window with a live viewer flips frameStalled on.
      const faultMonitor = createSessionStallMonitor({
        thresholdMs: 3_000,
        probeTimeoutMs: 500,
        windowState: 'normal',
        probe: () => Promise.reject(new Error('injected probe failure')),
      });
      faultMonitor.attachViewer();
      faultMonitor.noteFrame();
      await sleep(3_400);
      expect(faultMonitor.getFrameHealth().frameStalled).toBe(true);
      faultMonitor.dispose();
    } finally {
      for (const id of ids) await provider.releaseSession(id, 'cleanup').catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 240_000);
});

/* ========================================================================== */
/* 2. Auth-Wall L1/L2 real pages + L3a/L3b lazy diagnosis & visual judging    */
/* ========================================================================== */

describe.skipIf(!RUN)('2a. auth-wall L1 strong login pause + L2 safe obstruction dismiss', () => {
  it('pauses on a real login wall, then auto-dismisses a no-auth obstruction overlay', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const provider = createLocalBrowserProvider({ runtime, ...browserOptions(), maxConcurrency: 2 });
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      supportsVision: 'true',
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const token = gateway.issueToken({
      actorId: 'actor-e2e',
      workspaceId: 'ws-auth',
      runId: 'run-auth',
      nodeId: 'node-auth',
      attempt: 1,
      allowedDomains: ['127.0.0.1'],
      supportsVision: 'true',
    }).token;
    try {
      // L1: a real short login page (visible password + 登录 copy) is a strong wall → pause.
      const pendingGoto = callTool(gateway, token, 'browser_goto', { url: `${baseUrl}/login` });
      await waitUntil(
        () => checkpoints.some((checkpoint) => checkpoint.checkpointKind === 'browser_login'),
        8_000,
        'login-wall checkpoint',
      );
      const loginCheckpoint = [...checkpoints].reverse().find((c) => c.checkpointKind === 'browser_login')!;
      const evidence = (loginCheckpoint as { authWallEvidence?: AuthWallEvidence }).authWallEvidence;
      expect(evidence?.kind).toBe('login_wall');
      expect((loginCheckpoint as { reason?: string }).reason ?? '').toContain('登录');
      expect(gateway.isInteractiveAllowed(loginCheckpoint.browserSessionId)).toBe(true);
      // Evidence is desensitised: the page's password value never leaks into persisted evidence.
      expect(JSON.stringify(evidence ?? {})).not.toContain('secretpw-should-not-leak');
      expect(JSON.stringify(persisted)).not.toContain('secretpw-should-not-leak');
      expect(
        gateway.resolveInterruption(loginCheckpoint.browserSessionId, loginCheckpoint.checkpointId, 'resumed'),
      ).toBe(true);
      const loginPaused = await toolResult(await pendingGoto);
      expectOk(loginPaused, 'browser_goto login');
      expect(textOf(loginPaused)).toContain('login_wall');

      // L2: a full-page no-auth interference overlay is clicked through and safely closed once.
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_goto', { url: `${baseUrl}/modal` })),
        'browser_goto modal',
      );
      const clickResult = await toolResult(
        await callTool(gateway, token, 'browser_click', { selector: '#under' }),
      );
      expectOk(clickResult, 'browser_click under overlay');
      const clickText = textOf(clickResult);
      expect(clickText).toContain('overlay_dismissed');
      const sessionId = gateway.listSessions()[0]!.sessionId;
      const page = await provider.pageFor(sessionId);
      if (page === null) throw new Error('no page');
      expect(await page.evaluate(() => (globalThis as unknown as { document: any }).document.getElementById('ovl') === null)).toBe(
        true,
      );
    } finally {
      await gateway.cleanup().catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 180_000);
});

describe.skipIf(!RUN)('2b. auth-wall L3a lazy deferred evidence + L3b visual adjudication', () => {
  it('defers a weak edge modal, then adjudicates normal / timeout / unsupported while keeping rules+lazy', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const adjudicatedUrls: string[] = [];
    const provider = createLocalBrowserProvider({ runtime, ...browserOptions(), maxConcurrency: 2 });
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      supportsVision: 'true',
      authWallVisionTimeoutMs: 2_000,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
      adjudicateAuthWall: async (request) => {
        adjudicatedUrls.push(request.url);
        if (request.url.includes('/edge-timeout')) {
          throw Object.assign(new Error('stub vision timeout'), { name: 'TimeoutError' });
        }
        if (request.url.includes('/edge-unsupported')) {
          return {
            blocking: 'unknown',
            confidence: 'low',
            state: 'unsupported',
            errorKind: 'unsupported',
            unsupportedVision: true,
          };
        }
        return { blocking: 'yes', confidence: 'high', state: 'done', modelId: 'stub-vision', latencyMs: 5 };
      },
    });
    const token = gateway.issueToken({
      actorId: 'actor-e2e',
      workspaceId: 'ws-auth-l3',
      runId: 'run-auth',
      nodeId: 'node-auth',
      attempt: 1,
      allowedDomains: ['127.0.0.1'],
      supportsVision: 'true',
    }).token;
    const sessionIdOf = (): string => gateway.listSessions()[0]?.sessionId ?? '';
    const latestCheckpoint = (): BrowserCheckpoint | undefined =>
      [...checkpoints].reverse().find((c) => c.checkpointKind === 'browser_login');
    const evidenceOf = (checkpoint: BrowserCheckpoint | undefined): AuthWallEvidence | undefined =>
      (checkpoint as { authWallEvidence?: AuthWallEvidence } | undefined)?.authWallEvidence;

    try {
      // L3a: the weak edge modal is deferred — no pause, and rules+lazy evidence with a lazy trigger.
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_goto', { url: `${baseUrl}/edge-normal` })),
        'goto edge-normal',
      );
      expect(checkpoints.filter((c) => c.checkpointKind === 'browser_login')).toHaveLength(0);
      const deferredEvidence = persisted.at(-1);
      expect(deferredEvidence?.detector).toBe('rules');
      expect(deferredEvidence?.lazy?.deferred).toBe(true);
      expect(JSON.stringify(persisted)).not.toContain('secretpw');

      // L3b (normal): an obscured click upgrades the deferred candidate; vision confirms → rules+vision park.
      const normalClick = callTool(gateway, token, 'browser_click', { selector: '#under' });
      await waitUntil(() => latestCheckpoint() !== undefined, 12_000, 'vision-normal checkpoint');
      const normalEvidence = evidenceOf(latestCheckpoint());
      expect(normalEvidence?.detector).toBe('rules+vision');
      expect(normalEvidence?.vision?.state).toBe('done');
      expect(adjudicatedUrls.some((url) => url.includes('/edge-normal'))).toBe(true);
      expect(gateway.resolveInterruption(sessionIdOf(), latestCheckpoint()!.checkpointId, 'resumed')).toBe(true);
      await toolResult(await normalClick);

      // L3b (timeout): a vision timeout preserves the rules+lazy conclusion and still parks.
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_goto', { url: `${baseUrl}/edge-timeout` })),
        'goto edge-timeout',
      );
      const timeoutClick = callTool(gateway, token, 'browser_click', { selector: '#under' });
      await waitUntil(
        () => evidenceOf(latestCheckpoint())?.vision?.state === 'error',
        12_000,
        'vision-timeout checkpoint',
      );
      const timeoutEvidence = evidenceOf(latestCheckpoint());
      expect(timeoutEvidence?.detector).toBe('rules+lazy');
      expect(timeoutEvidence?.vision?.errorKind).toBe('timeout');
      expect(gateway.resolveInterruption(sessionIdOf(), latestCheckpoint()!.checkpointId, 'resumed')).toBe(true);
      await toolResult(await timeoutClick);

      // L3b (unsupported): unsupported vision also degrades to rules+lazy and parks.
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_goto', { url: `${baseUrl}/edge-unsupported` })),
        'goto edge-unsupported',
      );
      const unsupportedClick = callTool(gateway, token, 'browser_click', { selector: '#under' });
      await waitUntil(
        () => evidenceOf(latestCheckpoint())?.vision?.state === 'unsupported',
        12_000,
        'vision-unsupported checkpoint',
      );
      const unsupportedEvidence = evidenceOf(latestCheckpoint());
      expect(unsupportedEvidence?.detector).toBe('rules+lazy');
      expect(unsupportedEvidence?.vision?.state).toBe('unsupported');
      expect(gateway.resolveInterruption(sessionIdOf(), latestCheckpoint()!.checkpointId, 'resumed')).toBe(true);
      await toolResult(await unsupportedClick);
    } finally {
      await gateway.cleanup().catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 240_000);
});

/* ========================================================================== */
/* Shared helpers for Wave 3C real-integration scenarios                      */
/* ========================================================================== */

type LocalProvider = ReturnType<typeof createLocalBrowserProvider>;

function minimalState(): SerializedBrowserState {
  return {
    schemaVersion: 1,
    storageState: { cookies: [], origins: [] },
    sessionStorageByOrigin: {},
    capturedAt: new Date().toISOString(),
  };
}

/** Wire a local provider exactly like apps/selfhost-server/src/deps.ts does (session-private sink). */
function sessionPrivateProvider(
  runtime: LocalBrowserRuntime,
  extra: Partial<SelfhostBrowserProviderOptions> = {},
): LocalProvider {
  return createLocalBrowserProvider({
    runtime,
    ...browserOptions(),
    db: database.db,
    saveLocalSessionSnapshot: async ({ workspaceId, ownerActorId, sessionId, state, expiresAt, expectedGeneration }) => {
      await store.saveSessionSnapshot({
        workspaceId,
        ownerActorId,
        sessionId,
        state,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
      });
    },
    loadLocalSessionSnapshot: async ({ workspaceId, ownerActorId, sessionId }) =>
      store.loadSessionSnapshot({ workspaceId, ownerActorId, sessionId }).catch(() => null),
    deleteLocalSessionSnapshot: async ({ workspaceId, ownerActorId, sessionId }) => {
      await store.deleteSessionSnapshot({ workspaceId, ownerActorId, sessionId }).catch(() => undefined);
    },
    ...extra,
  });
}

/** Simulate an OS-level close of the whole browser (not one tab) and wait for teardown. */
async function osCloseSession(provider: LocalProvider, sessionId: string): Promise<void> {
  const context = await provider.contextFor(sessionId);
  if (context === null) throw new Error('no context to close');
  await context.browser()?.close().catch(() => undefined);
  await context.close().catch(() => undefined);
  await waitUntil(async () => (await provider.getSession(sessionId)) === null, 15_000, 'session closed');
}

interface RawProfileRow {
  blob: string | null;
  status: string;
  lastVerifiedAt: string | null;
  expiresAt: string | null;
}

async function rawProfileRow(
  workspaceId: string,
  ownerActorId: string,
  profileKey: string,
): Promise<RawProfileRow | null> {
  const result = await database.db.execute(
    sql`select encrypted_state_blob as blob, status, last_verified_at as "lastVerifiedAt", expires_at as "expiresAt" from browser_profiles where workspace_id = ${workspaceId} and owner_actor_id = ${ownerActorId} and profile_key = ${profileKey} limit 1`,
  );
  const rows = (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as Array<
    Record<string, unknown>
  >;
  const row = rows[0];
  if (row === undefined) return null;
  const ts = (value: unknown): string | null =>
    value === null || value === undefined
      ? null
      : value instanceof Date
        ? value.toISOString()
        : String(value);
  return {
    blob: (row['blob'] as string | null | undefined) ?? null,
    status: String(row['status'] ?? ''),
    lastVerifiedAt: ts(row['lastVerifiedAt'] ?? row['last_verified_at']),
    expiresAt: ts(row['expiresAt'] ?? row['expires_at']),
  };
}

/* ========================================================================== */
/* 06. request_human_login rejects a concurrent browser_click (click count 0) */
/* ========================================================================== */

describe.skipIf(!RUN)('06. concurrent tool during request_human_login is rejected, never executed', () => {
  it('fails a concurrent browser_click with human_wait_active and leaves the page untouched', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = createLocalBrowserProvider({ runtime, ...browserOptions(), maxConcurrency: 2 });
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      supportsVision: 'true',
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = gateway.issueToken({
      actorId: 'actor-e2e',
      workspaceId: 'ws-06',
      runId: 'run-06',
      nodeId: 'node-06',
      attempt: 1,
      allowedDomains: ['127.0.0.1'],
      supportsVision: 'true',
    }).token;
    try {
      expectOk(await toolResult(await callTool(gateway, token, 'browser_goto', { url: baseUrl })), 'goto');
      const sessionId = gateway.listSessions()[0]!.sessionId;
      const page = await provider.pageFor(sessionId);
      if (page === null) throw new Error('no page');
      expect(await page.textContent('#out')).toBe('none');

      // Park a real human login: the login call holds the tool open, the write lock is released.
      const pendingLogin = callTool(gateway, token, 'request_human_login', { reason: '需要人工登录 06' });
      await waitUntil(
        () => checkpoints.some((checkpoint) => checkpoint.checkpointKind === 'browser_login'),
        8_000,
        'browser_login checkpoint',
      );

      // Same token fires a mutation mid-wait: it must fail fast with a fence error, not run.
      const clickResponse = await Promise.race([
        callTool(gateway, token, 'browser_click', { selector: '#btn' }),
        sleep(8_000).then(() => {
          throw new Error('concurrent browser_click was not rejected while a human wait was active');
        }),
      ]);
      const clickResult = await toolResult(clickResponse);
      expect(clickResult.isError, textOf(clickResult)).toBe(true);
      expect(textOf(clickResult)).toMatch(/human_wait_active|人工操作/);
      // Click count === 0: the #out marker is still `none`, the onclick never fired.
      expect(await page.textContent('#out')).toBe('none');

      const loginCheckpoint = [...checkpoints].reverse().find((c) => c.checkpointKind === 'browser_login')!;
      expect(gateway.resolveInterruption(sessionId, loginCheckpoint.checkpointId, 'resumed')).toBe(true);
      expectOk(await toolResult(await pendingLogin), 'request_human_login');
    } finally {
      await gateway.cleanup().catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 180_000);
});

/* ========================================================================== */
/* N1 / N3. Revoked explicit account isolation + session-private snapshot rows */
/* ========================================================================== */

describe.skipIf(!RUN)('N1/N3. revoked explicit account stays isolated; temp snapshots are private', () => {
  it('never revives a revoked account, keeps listProfiles clean, and purges expired temp rows', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const workspaceId = 'ws-n1n3';
    const ownerActorId = 'actor-n1n3';
    const profileKey = 'acct-e2e';
    const provider = sessionPrivateProvider(runtime);
    let sessionId = '';
    try {
      const profile = await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'E2E account',
        startUrl: baseUrl,
        allowedDomains: ['127.0.0.1'],
      });
      await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey,
        expectedVersion: profile.stateVersion,
        state: minimalState(),
      });
      const active = await store.getProfile(workspaceId, ownerActorId, profileKey);
      expect(active?.status).toBe('active');

      // Bind a live session to the explicit account.
      const handle = await provider.createSession(
        sessionParams({ workspaceId, ownerActorId, profileId: active!.id, initialUrl: baseUrl }),
      );
      sessionId = handle.sessionId;

      // Revoke the bound account: status revoked, ciphertext erased.
      await store.markStatus(workspaceId, ownerActorId, profileKey, 'revoked');
      const revoked = await rawProfileRow(workspaceId, ownerActorId, profileKey);
      expect(revoked?.status).toBe('revoked');
      expect(revoked?.blob).toBeNull();

      // The old page keeps navigating → a snapshot boundary fires.
      await provider.goto(sessionId, `${baseUrl}/page2`);

      // The explicit account must be untouched: still revoked, blob null, TTL/verified unchanged.
      const after = await rawProfileRow(workspaceId, ownerActorId, profileKey);
      expect(after?.status).toBe('revoked');
      expect(after?.blob).toBeNull();
      expect(after?.lastVerifiedAt).toBe(revoked?.lastVerifiedAt);
      expect(after?.expiresAt).toBe(revoked?.expiresAt);

      // The snapshot landed in the session-private `__session_tmp__:<sid>` row instead.
      const tmpKey = `${TEMP_PROFILE_PREFIX}${sessionId}`;
      const tmpRow = await rawProfileRow(workspaceId, ownerActorId, tmpKey);
      expect(tmpRow).not.toBeNull();
      expect(tmpRow?.blob).not.toBeNull();

      // listProfiles never surfaces the reserved session-private rows.
      const list = await store.listProfiles(workspaceId, ownerActorId);
      expect(list.some((entry) => entry.profileKey.startsWith(TEMP_PROFILE_PREFIX))).toBe(false);

      // purge physically deletes expired temp rows (not just relabel).
      await database.db.execute(
        sql`update browser_profiles set expires_at = ${new Date(Date.now() - 60_000).toISOString()} where workspace_id = ${workspaceId} and owner_actor_id = ${ownerActorId} and profile_key = ${tmpKey}`,
      );
      const removed = await store.purgeExpiredSessionSnapshots({ workspaceId });
      expect(removed).toBeGreaterThanOrEqual(1);
      expect(await rawProfileRow(workspaceId, ownerActorId, tmpKey)).toBeNull();
    } finally {
      if (sessionId !== '') await provider.releaseSession(sessionId, 'cleanup').catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 180_000);
});

/* ========================================================================== */
/* 02. First tool after reopen reuses the same sessionId (no new createSession) */
/* ========================================================================== */

describe.skipIf(!RUN)('02. first tool after reopen reuses the same sessionId (createSession count flat)', () => {
  it('reopens under the same id and runs browser_snapshot/extract without creating a session', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const workspaceId = 'ws-02';
    const ownerActorId = 'actor-02';
    let gateway: ReturnType<typeof createBrowserMcpGateway> | undefined;
    const provider = sessionPrivateProvider(runtime, {
      onUnexpectedSessionClose: (sessionId, reason) => {
        gateway?.abortSessionInterruptions(sessionId, reason);
      },
    });
    const originalCreate = provider.createSession.bind(provider);
    let createCount = 0;
    (provider as unknown as { createSession: typeof provider.createSession }).createSession = async (
      p,
      o,
    ) => {
      createCount += 1;
      return originalCreate(p, o);
    };
    gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET, supportsVision: 'true' });
    const token = gateway.issueToken({
      actorId: ownerActorId,
      workspaceId,
      runId: 'run-02',
      nodeId: 'node-02',
      attempt: 1,
      allowedDomains: ['127.0.0.1'],
      supportsVision: 'true',
    }).token;
    try {
      expectOk(await toolResult(await callTool(gateway, token, 'browser_goto', { url: baseUrl })), 'goto');
      const sessionId = gateway.listSessions()[0]!.sessionId;
      expect(createCount).toBe(1);

      // OS-level close → the gateway parks a recoverable binding for the same id.
      await osCloseSession(provider, sessionId);
      await waitUntil(
        async () => (await provider.getRecoverableSessionRecord!(sessionId))?.recoverable === true,
        10_000,
        'recoverable session row',
      );

      const reopened = await provider.reopenLocalSession!(sessionId, { workspaceId, ownerActorId, focus: true });
      expect(reopened.window).toMatchObject({ available: true, state: 'normal' });
      gateway.markSessionReopened(sessionId);

      const baseline = createCount;
      expect(baseline).toBe(1);

      // First real tools after reopen: same session id, no provider.createSession.
      expectOk(await toolResult(await callTool(gateway, token, 'browser_snapshot')), 'browser_snapshot after reopen');
      expectOk(
        await toolResult(await callTool(gateway, token, 'browser_extract', { mode: 'text' })),
        'browser_extract after reopen',
      );

      expect(createCount).toBe(baseline);
      expect(gateway.listSessions()[0]!.sessionId).toBe(sessionId);
    } finally {
      await gateway?.cleanup().catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 240_000);
});

/* ========================================================================== */
/* N4. reopenGeneration strictly increases across provider instances           */
/* ========================================================================== */

describe.skipIf(!RUN)('N4. reopenGeneration strictly increases across provider restarts', () => {
  it('never resets the generation to 1 and rejects the previous generation ticket', async () => {
    const dataDirs: string[] = [];
    let p1: LocalProvider | undefined;
    let p2: LocalProvider | undefined;
    let p3: LocalProvider | undefined;
    const workspaceId = 'ws-n4';
    const ownerActorId = 'actor-n4';
    try {
      const r1 = await makeRuntime();
      dataDirs.push(r1.dataDir);
      p1 = sessionPrivateProvider(r1.runtime);
      const handle = await p1.createSession(
        sessionParams({ workspaceId, ownerActorId, initialUrl: baseUrl }),
      );
      const sessionId = handle.sessionId;
      const t0 = await p1.issueLiveViewTicket({ sessionId, actorId: ownerActorId, workspaceId, interactive: false, ttlSec: 600 });

      await osCloseSession(p1, sessionId);
      await waitUntil(
        async () => (await p1!.getRecoverableSessionRecord!(sessionId))?.recoverable === true,
        10_000,
        'recoverable after p1 close',
      );
      const gen0 = (await p1.getRecoverableSessionRecord!(sessionId))?.reopenGeneration ?? 0;
      expect(gen0).toBe(0);
      await p1.dispose();
      p1 = undefined;

      // Provider #2 reopens the persisted row on the same PGlite DB → generation 1.
      const r2 = await makeRuntime();
      dataDirs.push(r2.dataDir);
      p2 = sessionPrivateProvider(r2.runtime);
      expect((await p2.getRecoverableSessionRecord!(sessionId))?.reopenGeneration ?? 0).toBe(0);
      const reopened2 = await p2.reopenLocalSession!(sessionId, { workspaceId, ownerActorId, focus: true });
      expect(reopened2.window).toMatchObject({ available: true, state: 'normal' });
      // The prior generation's ticket is refused by the new instance.
      expect(() => p2!.verifyLiveViewTicket(t0.ticket, sessionId)).toThrow(/stale session generation/);
      const t1 = await p2.issueLiveViewTicket({ sessionId, actorId: ownerActorId, workspaceId, interactive: false, ttlSec: 600 });

      await osCloseSession(p2, sessionId);
      await waitUntil(
        async () => (await p2!.getRecoverableSessionRecord!(sessionId))?.recoverable === true,
        10_000,
        'recoverable after p2 close',
      );
      const gen1 = (await p2.getRecoverableSessionRecord!(sessionId))?.reopenGeneration ?? 0;
      expect(gen1).toBe(1);
      await p2.dispose();
      p2 = undefined;

      // Provider #3 reopens again → generation 2, strictly greater (never reset to 1).
      const r3 = await makeRuntime();
      dataDirs.push(r3.dataDir);
      p3 = sessionPrivateProvider(r3.runtime);
      expect((await p3.getRecoverableSessionRecord!(sessionId))?.reopenGeneration ?? 0).toBe(1);
      const reopened3 = await p3.reopenLocalSession!(sessionId, { workspaceId, ownerActorId, focus: true });
      expect(reopened3.window).toMatchObject({ available: true, state: 'normal' });
      const genAfterReopen3 = (await p3.getRecoverableSessionRecord!(sessionId))?.reopenGeneration ?? 0;
      expect(genAfterReopen3).toBe(2);
      expect(genAfterReopen3).toBeGreaterThan(gen1);
      expect(() => p3!.verifyLiveViewTicket(t1.ticket, sessionId)).toThrow(/stale session generation/);
      expect(() => p3!.verifyLiveViewTicket(t0.ticket, sessionId)).toThrow(/stale session generation/);
    } finally {
      for (const p of [p1, p2, p3]) if (p !== undefined) await p.dispose().catch(() => undefined);
      for (const dir of dataDirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 240_000);
});

/* ========================================================================== */
/* 10. One-slot priority queue: resumed A overtakes the normal competitor C    */
/* ========================================================================== */

describe.skipIf(!RUN)('10. resumed session takes the freed slot before a normal competitor', () => {
  it('queues A at position 1, puts C behind A, and lets A win when B frees the slot', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const queued: Array<{ runId: string; waitingAhead?: number }> = [];
    const provider = createLocalBrowserProvider({
      runtime,
      ...browserOptions(),
      maxConcurrency: 1,
      onSessionQueued: (info) => {
        queued.push({ runId: info.runId, waitingAhead: info.waitingAhead });
      },
    });
    let idA = '';
    let idB = '';
    let idC = '';
    try {
      const a = await provider.createSession(sessionParams({ workspaceId: 'ws-10', initialUrl: baseUrl }));
      idA = a.sessionId;
      await provider.setSessionStatus(idA, 'awaiting_human_login');

      const b = await provider.createSession(sessionParams({ workspaceId: 'ws-10', initialUrl: baseUrl }));
      idB = b.sessionId;

      // Normal competitor C arrives FIRST and queues behind B (the slot holder).
      let cResolved = false;
      let cHandle: { sessionId: string } | undefined;
      const cPromise = provider
        .createSession({ ...sessionParams({ workspaceId: 'ws-10', initialUrl: baseUrl }), runContext: { runId: 'run-C', nodeId: 'node-C', attempt: 1 } })
        .then((handle) => {
          cResolved = true;
          cHandle = handle;
          return handle;
        });
      await waitUntil(() => queued.some((entry) => entry.runId === 'run-C'), 5_000, 'C queued');
      const cQueued = queued.find((entry) => entry.runId === 'run-C')!;
      expect(cQueued.waitingAhead).toBe(0); // C is first in line behind B

      // A hands back as a PRIORITY resumer: it must jump AHEAD of the already-queued C.
      const resume = await provider.resumeSessionWithQueueStatus!(idA);
      expect(resume.status).toBe('queued');
      if (resume.status !== 'queued') throw new Error('expected queued');
      expect(resume.waitingAhead).toBe(0); // A is at the front despite C queuing first
      expect(resume.queuePosition).toBe(1);

      // B frees the single slot: the priority resumer A must win it, C stays queued.
      await provider.releaseSession(idB, 'free-slot');
      idB = '';
      await resume.ready;
      expect((await provider.getSession(idA))?.status).toBe('active');
      const cStillPending = await Promise.race([
        cPromise.then(() => false),
        sleep(400).then(() => true),
      ]);
      expect(cStillPending).toBe(true);
      expect(cResolved).toBe(false);

      // Releasing A lets C finally acquire the slot.
      await provider.releaseSession(idA, 'let-C-in');
      idA = '';
      const c = await cPromise;
      idC = c.sessionId;
      expect((await provider.getSession(idC))?.status).toBe('active');
    } finally {
      for (const id of [idA, idB, idC]) if (id !== '') await provider.releaseSession(id, 'cleanup').catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 240_000);
});

/* ========================================================================== */
/* 08. Production createLiveViewBridge frame-stall probe flips + clears        */
/* ========================================================================== */

describe.skipIf(!RUN)('08. production LiveView bridge frame-stall probe flips on then clears', () => {
  it('marks a normal window with a live viewer stalled via a failing CDP probe, then clears on minimize', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const provider = createLocalBrowserProvider({ runtime, ...browserOptions(), maxConcurrency: 2 });
    let sessionId = '';
    const monitor = createSessionStallMonitor({
      thresholdMs: 3_000,
      probeTimeoutMs: 500,
      windowState: 'normal',
      // A failing CDP probe: the page is silent past the threshold, so it is reported stalled.
      probe: () => Promise.resolve(false),
    });
    let bridge: Awaited<ReturnType<typeof createLiveViewBridge>> | undefined;
    try {
      const handle = await provider.createSession(sessionParams({ workspaceId: 'ws-08', initialUrl: baseUrl }));
      sessionId = handle.sessionId;
      const context = await provider.contextFor(sessionId);
      const page = await provider.pageFor(sessionId);
      if (context === null || page === null) throw new Error('no context/page for bridge');

      bridge = await createLiveViewBridge({
        context,
        page,
        sink: { onFrame: () => undefined },
        stallMonitor: monitor,
      });
      await bridge.start({ maxWidth: 640, maxHeight: 400, quality: 40 });
      bridge.attachViewer();
      // Give Chrome a moment to deliver the initial screencast keyframe(s), then go silent.
      await sleep(600);

      await waitUntil(() => monitor.getFrameHealth().frameStalled === true, 10_000, 'frameStalled true');
      expect(monitor.getFrameHealth().frameStalled).toBe(true);
      expect(monitor.getFrameHealth().lastFrameAtMs === null || typeof monitor.getFrameHealth().lastFrameAtMs === 'number').toBe(true);

      // Minimized/hidden windows are expected to be silent: the stall clears, never a false positive.
      bridge.setWindowState('minimized');
      await waitUntil(() => monitor.getFrameHealth().frameStalled === false, 5_000, 'frameStalled cleared');
      expect(monitor.getFrameHealth().frameStalled).toBe(false);
    } finally {
      await bridge?.stop().catch(() => undefined);
      monitor.dispose();
      if (sessionId !== '') await provider.releaseSession(sessionId, 'cleanup').catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 180_000);
});

/* ========================================================================== */
/* 11. Explicit release after an OS close terminalizes the recoverable row     */
/* ========================================================================== */

describe.skipIf(!RUN)('11. operator release of a recovered-closed row refuses reopen', () => {
  it('moves a user_closed row to operator_release via releaseClosedLocalSession and is idempotent', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const provider = sessionPrivateProvider(runtime);
    let sessionId = '';
    try {
      const handle = await provider.createSession(
        sessionParams({ workspaceId: 'ws-11', initialUrl: baseUrl }),
      );
      sessionId = handle.sessionId;

      // OS/browser close: the session row is closed but still recoverable (`user_closed`).
      await osCloseSession(provider, sessionId);
      await waitUntil(
        async () => (await provider.getRecoverableSessionRecord!(sessionId))?.recoverable === true,
        15_000,
        'recoverable after OS close',
      );
      const before = await provider.getRecoverableSessionRecord!(sessionId);
      expect(before?.closeReason).toBe('user_closed');
      expect(before?.recoverable).toBe(true);

      // Operator release on the already-closed row (owner-verified path; no in-memory record).
      const applied = await provider.releaseClosedLocalSession!(sessionId, {
        workspaceId: 'ws-11',
        ownerActorId: 'actor-e2e',
        reason: 'operator_release',
      });
      expect(applied).toBe(true);

      const after = await provider.getRecoverableSessionRecord!(sessionId);
      expect(after?.closeReason).toBe('operator_release');
      expect(after?.recoverable).toBe(false);
      await expect(
        provider.reopenLocalSession!(sessionId, { workspaceId: 'ws-11', ownerActorId: 'actor-e2e' }),
      ).rejects.toThrow();

      // A second explicit release is an idempotent no-op (already terminal → false).
      const again = await provider.releaseClosedLocalSession!(sessionId, {
        workspaceId: 'ws-11',
        ownerActorId: 'actor-e2e',
        reason: 'operator_release',
      });
      expect(again).toBe(false);
    } finally {
      if (sessionId !== '') await provider.releaseSession(sessionId, 'cleanup').catch(() => undefined);
      await provider.dispose().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 120_000);
});

/* ========================================================================== */
/* N3. Store-level generation guard: an old-generation late save is discarded  */
/* ========================================================================== */

describe.skipIf(!RUN)('N3. saveSessionSnapshot drops a stale-generation late save', () => {
  it('drops expectedGeneration 0 once the row advanced to generation 1 and keeps the new snapshot', async () => {
    const workspaceId = 'ws-n3';
    const ownerActorId = 'actor-n3';
    const sessionId = 'sess-n3-gen';
    await database.db.execute(sql`
      INSERT INTO "browser_sessions"
        ("id", "workspace_id", "owner_actor_id", "mode", "status", "provider_kind",
         "provider_session_ref", "expires_at", "checkpoint_meta")
      VALUES
        (${sessionId}, ${workspaceId}, ${ownerActorId}, 'automation', 'closed', 'selfhost_playwright',
         'ref-n3', ${new Date(Date.now() + 3_600_000).toISOString()}::timestamptz,
         ${JSON.stringify({ runtime: 'local', closeReason: 'user_closed', reopenGeneration: 1 })}::jsonb)
    `);
    const key = { workspaceId, ownerActorId, sessionId };
    const newGenState: SerializedBrowserState = { ...minimalState(), capturedAt: '2020-05-05T00:00:00.000Z' };
    const oldGenState: SerializedBrowserState = { ...minimalState(), capturedAt: '2019-01-01T00:00:00.000Z' };

    // New-generation write is accepted.
    await store.saveSessionSnapshot({ ...key, state: newGenState, expectedGeneration: 1 });
    expect((await store.loadSessionSnapshot(key))?.capturedAt).toBe('2020-05-05T00:00:00.000Z');

    // A late save that captured the OLD generation (0) must be discarded, not overwrite.
    await store.saveSessionSnapshot({ ...key, state: oldGenState, expectedGeneration: 0 });
    expect((await store.loadSessionSnapshot(key))?.capturedAt).toBe('2020-05-05T00:00:00.000Z');

    // A save for a session row that does not exist is dropped (no orphan snapshot).
    const orphanKey = { workspaceId, ownerActorId, sessionId: 'sess-n3-missing' };
    await store.saveSessionSnapshot({ ...orphanKey, state: oldGenState, expectedGeneration: 0 });
    expect(await store.loadSessionSnapshot(orphanKey)).toBeNull();
  }, 60_000);
});
