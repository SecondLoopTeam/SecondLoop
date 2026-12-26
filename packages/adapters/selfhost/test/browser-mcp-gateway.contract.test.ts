import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { Buffer } from 'node:buffer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpClient, StreamableHttpTransport } from '@earendil-works/pi-mcp';
import type { BrowserCheckpoint, BrowserPointerPayload, SerializedBrowserState } from '@secondloop/core';
import type { DockerEngine } from '../src/docker.js';
import { createSelfhostBrowserProvider, type SelfhostBrowserProvider } from '../src/browser-provider.js';
import {
  createBrowserMcpGateway,
  type BrowserMcpGateway,
} from '../src/browser-mcp-gateway.js';
import { deriveSecret, hmacSha256Base64Url } from '../src/signing.js';
import { browserImage, probeBrowserDocker } from './support/docker.js';

/**
 * Zero-key Browser MCP Gateway, exercised through the exact `@earendil-works/pi-mcp`
 * `StreamableHttpTransport` the Skill sandbox uses. `fetch` is wired straight to
 * `gateway.handleHttpRequest`, so no extra HTTP listener is involved — the transport still
 * speaks its real wire protocol (initialize / tools/list / tools/call, bearer header) and a
 * real browser container sits behind the tools.
 */

const IMAGE = browserImage();
const ROOT_SECRET = 'contract-root-secret';

const docker = await probeBrowserDocker();
const engine: DockerEngine | undefined = docker.engine;
const available = docker.available;
const reason = docker.available ? '' : docker.reason;

let provider: SelfhostBrowserProvider | undefined;

/** Issue #26: clicks emit a control-plane-only pointer highlight; captured for assertions. */
const pointerEvents: BrowserPointerPayload[] = [];

let server: Server | undefined;
const testHost = 'host.docker.internal';
let base = '';
let port = 0;

beforeAll(async () => {
  if (!available || engine === undefined) return;
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/offsite') {
      res.writeHead(302, { Location: 'https://evil.example.invalid/steal' });
      res.end();
      return;
    }
    if (url.pathname === '/to-local') {
      res.writeHead(302, { Location: `http://localhost:${String(port)}/login` });
      res.end();
      return;
    }
    if (url.pathname === '/slow-asset') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'image/gif' });
        res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
      }, 400);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (url.pathname === '/long') {
      const items = Array.from({ length: 40 }, (_, index) => `<div class="item" style="height:60px">条目 ${index + 1}</div>`).join('');
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Long List</title></head><body>
         <div id="list">${items}</div>
         <button id="more">加载更多</button>
         <script>document.getElementById('more').onclick=()=>{const list=document.getElementById('list');for(let i=0;i<10;i++){const div=document.createElement('div');div.className='item';div.style.height='60px';div.textContent='新条目 '+i;list.appendChild(div);}};</script>
         </body></html>`,
      );
      return;
    }
    if (url.pathname === '/inner') {
      // Window is locked (html/body overflow hidden); the only scroll surface is an inner panel.
      const rows = Array.from({ length: 60 }, (_, index) => `<div style="height:40px">评论 ${index + 1}</div>`).join('');
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden}</style></head><body>
         <div id="panel" class="comments" style="height:400px;overflow-y:auto;border:1px solid #ccc">${rows}</div>
         </body></html>`,
      );
      return;
    }
    if (url.pathname === '/form') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Form Page</title></head><body>
         <input id="username" placeholder="type here" />
         <select id="color"><option value="red">红</option><option value="blue">蓝</option></select>
         <button id="submit">Submit</button><div id="result">(none)</div>
         <div id="hover-target" style="padding:4px">悬停菜单</div><div id="hover-menu" style="display:none">菜单内容</div>
         <a id="open-new" href="/popup" target="_blank">打开新标签</a>
         <iframe src="/frame" width="300" height="100"></iframe>
         <script>
           document.getElementById('submit').onclick=()=>{document.getElementById('result').textContent='SUBMITTED '+document.getElementById('username').value;};
           document.getElementById('hover-target').addEventListener('mouseenter',()=>{document.getElementById('hover-menu').style.display='block';});
         </script>
         </body></html>`,
      );
      return;
    }
    if (url.pathname === '/popup') {
      res.end('<!doctype html><html><head><meta charset="utf-8"><title>Popup Page</title></head><body><div>POPUP-CONTENT</div></body></html>');
      return;
    }
    if (url.pathname === '/frame') {
      res.end('<!doctype html><html><head><meta charset="utf-8"><title>Frame Page</title></head><body><div>IFRAME-CONTENT-MARKER</div></body></html>');
      return;
    }
    if (url.pathname === '/slow') {
      res.end('<!doctype html><html><head><meta charset="utf-8"><title>Slow Page</title></head><body><img src="/slow-asset" width="1" height="1" /><div>SLOW</div></body></html>');
      return;
    }
    if (url.pathname === '/danger') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Danger Page</title></head><body>
         <button id="pay">立即支付</button>
         <button id="del">删除</button>
         <button id="publish" role="button" aria-label="发布">发布</button>
         <div id="danger-result">未执行</div>
         <script>
           document.getElementById('pay').onclick=()=>{document.getElementById('danger-result').textContent='已支付';};
           document.getElementById('del').onclick=()=>{document.getElementById('danger-result').textContent='已删除';};
           document.getElementById('publish').onclick=()=>{document.getElementById('danger-result').textContent='已发布';};
         </script>
         </body></html>`,
      );
      return;
    }
    if (url.pathname === '/wide') {
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>Wide Page</title></head><body style="margin:0"><div style="width:2600px;height:1200px;background:#123456">WIDE</div></body></html>',
      );
      return;
    }
    // Issue #26: bare `×` close icon with no text/aria — only cursor:pointer + addEventListener.
    if (url.pathname === '/icon') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Icon Page</title></head><body>
         <span id="x" style="cursor:pointer;display:inline-block;width:28px;height:28px;line-height:28px;text-align:center">×</span>
         <i id="info" style="cursor:pointer;display:inline-block;width:28px;height:28px;background:#ddd"></i>
         <svg id="star" style="cursor:pointer" width="28" height="28"></svg>
         <div id="icon-result">未点击</div>
         <script>document.getElementById('x').addEventListener('click',()=>{document.getElementById('icon-result').textContent='图标已点击';});</script>
         </body></html>`,
      );
      return;
    }
    // Issue #26: open Shadow DOM button.
    if (url.pathname === '/shadow') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Shadow Page</title></head><body>
         <div id="host"></div><div id="shadow-result">未点击</div>
         <script>
           const host=document.getElementById('host');
           const root=host.attachShadow({mode:'open'});
           const btn=document.createElement('button');
           btn.textContent='Shadow 按钮';btn.style.cssText='padding:8px 12px';
           btn.addEventListener('click',()=>{document.getElementById('shadow-result').textContent='Shadow 已点击';});
           root.appendChild(btn);
         </script>
         </body></html>`,
      );
      return;
    }
    // Issue #26: same-origin accessible iframe whose inner button posts back to the host.
    if (url.pathname === '/iframe') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Iframe Host</title></head><body>
         <iframe src="/inner-btn" width="420" height="160"></iframe>
         <div id="iframe-result">未点击</div>
         <script>window.addEventListener('message',(e)=>{if(e.data==='iframe-clicked'){document.getElementById('iframe-result').textContent='iframe 已点击';}});</script>
         </body></html>`,
      );
      return;
    }
    if (url.pathname === '/inner-btn') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Inner</title></head><body style="margin:8px">
         <button id="inner" style="padding:8px 12px">iframe 内的按钮</button>
         <script>document.getElementById('inner').addEventListener('click',()=>{parent.postMessage('iframe-clicked','*');});</script>
         </body></html>`,
      );
      return;
    }
    // Issue #26: 320 document-order links plus a top-layer modal close button that must be
    // collected first by tier sorting even though the cap (300) drops most links.
    if (url.pathname === '/dialog') {
      const links = Array.from({ length: 320 }, (_, index) => `<a href="#l${index}">link${index}</a>`).join('');
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Dialog Page</title></head><body>
         <div id="links">${links}</div>
         <div role="dialog" aria-modal="true" style="position:fixed;top:0;left:0;z-index:9999;background:#fff;padding:24px;border:2px solid #333">
           <button id="close-dialog" aria-label="关闭弹窗">×</button>
         </div>
         </body></html>`,
      );
      return;
    }
    // Issue #26: a target button covered by a full-viewport overlay.
    if (url.pathname === '/obscured') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Obscured</title></head><body style="margin:0">
         <button id="target" style="position:absolute;top:60px;left:60px;width:140px;height:44px">目标按钮</button>
         <div id="cover" style="position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.45);z-index:9999"></div>
         <div id="obs-result">未点击</div>
         <script>document.getElementById('target').addEventListener('click',()=>{document.getElementById('obs-result').textContent='目标已点击';});</script>
         </body></html>`,
      );
      return;
    }
    // Issue #26: pure canvas hotspot with no DOM semantics — only coordinate click can hit it.
    if (url.pathname === '/canvas') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Canvas Page</title></head><body style="margin:0">
         <canvas id="board" width="400" height="300" style="display:block"></canvas>
         <div id="canvas-result">未点击</div>
         <script>
           const cv=document.getElementById('board');const ctx=cv.getContext('2d');
           ctx.fillStyle='#2563eb';ctx.fillRect(0,0,400,300);
           ctx.fillStyle='#ffffff';ctx.fillRect(150,120,100,50);
           cv.addEventListener('click',(e)=>{const r=cv.getBoundingClientRect();const x=Math.round((e.clientX-r.left)*(cv.width/r.width));const y=Math.round((e.clientY-r.top)*(cv.height/r.height));document.getElementById('canvas-result').textContent='画布点击 '+x+','+y;});
         </script>
         </body></html>`,
      );
      return;
    }
    // Issue #30: site-agnostic card list with page-provided aria-label metrics.
    if (url.pathname === '/cards') {
      const card = (index: number, label: string, value: string) =>
        `<article style="display:block;padding:8px">
           <h3>作品 ${index}</h3>
           <div><svg role="img" aria-label="${label}" width="16" height="16"></svg><span>${value}</span></div>
           <a href="/video/${index}">观看作品 ${index}</a>
         </article>`;
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Cards Page</title></head><body>
         ${card(1, '点赞', '5883')}
         ${card(2, '点赞', '12.4万')}
         ${card(3, '点赞', '1024')}
         </body></html>`,
      );
      return;
    }
    // Issue #30: same structure but the numeric icons carry NO aria-label/title.
    if (url.pathname === '/cards-unlabeled') {
      const card = (index: number, value: string) =>
        `<article style="display:block;padding:8px">
           <h3>作品 ${index}</h3>
           <div><svg width="16" height="16"></svg><span>${value}</span></div>
           <a href="/unlabeled/${index}">观看作品 ${index}</a>
         </article>`;
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Unlabeled Cards Page</title></head><body>
         ${card(1, '5883')}
         ${card(2, '12.4万')}
         ${card(3, '1024')}
         </body></html>`,
      );
      return;
    }
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>MCP Test Site</title></head><body>
       <input id="username" placeholder="type here" />
       <button id="submit">Submit</button><div id="result">(none)</div>
       <script>document.getElementById('submit').onclick=()=>{document.getElementById('result').textContent='SUBMITTED '+document.getElementById('username').value;};</script>
       </body></html>`,
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, '0.0.0.0', resolve));
  const address = server.address();
  port = typeof address === 'object' && address !== null ? address.port : 0;
  base = `http://${testHost}:${port}`;
  provider = createSelfhostBrowserProvider({
    docker: engine,
    image: IMAGE,
    signingSecret: ROOT_SECRET,
    maxConcurrency: 4,
    extraAllowedInternalHosts: [{ host: testHost, port }],
    onPointerEvent: (payload) => {
      pointerEvents.push(payload);
    },
  });
  await provider.reapOrphans();
});

afterAll(async () => {
  if (provider !== undefined) await provider.dispose();
  if (server !== undefined) await new Promise<void>((resolve) => server?.close(() => resolve()));
});

interface GatewayHarness {
  gateway: BrowserMcpGateway;
  checkpoints: BrowserCheckpoint[];
  resolved: Array<{ checkpointId: string; kind: string; decision: string }>;
}

function makeGateway(): GatewayHarness {
  if (provider === undefined) throw new Error('provider missing');
  const checkpoints: BrowserCheckpoint[] = [];
  const resolved: Array<{ checkpointId: string; kind: string; decision: string }> = [];
  const gateway = createBrowserMcpGateway({
    provider,
    signingSecret: ROOT_SECRET,
    onCheckpointWaiting: async (checkpoint) => {
      checkpoints.push(checkpoint);
    },
    onCheckpointResolved: (checkpointId, checkpointKind, decision) => {
      resolved.push({ checkpointId, kind: checkpointKind, decision });
    },
  });
  return { gateway, checkpoints, resolved };
}

async function connectClient(gateway: BrowserMcpGateway, token: string): Promise<McpClient> {
  const transport = new StreamableHttpTransport({
    url: 'http://gateway.local/mcp',
    headers: token === '' ? {} : { Authorization: `Bearer ${token}` },
    fetch: (input: string | URL | Request, init?: RequestInit) =>
      gateway.handleHttpRequest(new Request(input as string, init)),
  });
  const client = new McpClient({ name: 'secondloop-skill-runner', version: '0.1.0', requestTimeoutMs: 30_000 });
  await client.connect(transport);
  return client;
}

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

/** The first text block only — error results append a second Chinese next-step block. */
function firstTextOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).find((block) => block.type === 'text')?.text ?? '';
}

function issueToken(gateway: BrowserMcpGateway, overrides: Record<string, unknown> = {}): string {
  return gateway.issueToken({
    actorId: 'actor-mcp',
    workspaceId: 'ws-mcp',
    runId: 'run-mcp',
    nodeId: 'node-mcp',
    attempt: 1,
    allowedDomains: [testHost],
    ...overrides,
  }).token;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Parse JPEG SOF dimensions from a base64/binary payload. */
function jpegDimensions(buffer: Buffer): { width: number; height: number } {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === undefined) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        height: buffer.readUInt16BE(offset + 5),
        width: buffer.readUInt16BE(offset + 7),
      };
    }
    const length = buffer.readUInt16BE(offset + 2);
    offset += 2 + length;
  }
  throw new Error('JPEG has no SOF marker');
}

describe.skipIf(!available)(`browser MCP gateway (${reason === '' ? 'docker + browser image' : reason})`, () => {
  if (reason !== '') console.warn(`browser MCP gateway skipped: ${reason}`);

  it('exposes the full controlled tool set and runs goto/snapshot/fill/click/extract end-to-end', async () => {
    const { gateway } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway));
    try {
      const tools = await client.listTools();
      // Issue #30 L1: every tool carries MCP annotations; L2: initialize returns instructions.
      for (const tool of tools) {
        const annotations = (tool as unknown as { annotations?: Record<string, unknown> }).annotations;
        expect(annotations, `${tool.name} should carry annotations`).toBeTruthy();
        expect(typeof annotations?.['readOnlyHint']).toBe('boolean');
        expect(typeof annotations?.['destructiveHint']).toBe('boolean');
        expect(typeof annotations?.['openWorldHint']).toBe('boolean');
      }
      expect(typeof client.instructions).toBe('string');
      expect(client.instructions).toContain('browser_snapshot');
      expect(tools.map((tool) => tool.name).sort()).toEqual(
        [
          'browser_goto',
          'browser_snapshot',
          'browser_click',
          'browser_click_at',
          'browser_fill',
          'browser_file_upload',
          'browser_extract',
          'browser_scroll',
          'browser_press_key',
          'browser_wait',
          'browser_back',
          'browser_forward',
          'browser_hover',
          'browser_select',
          'browser_tabs',
          'browser_switch_tab',
          'browser_screenshot',
          'request_human_login',
          'request_sensitive_action',
        ].sort(),
      );

      const goto = await client.callTool('browser_goto', { url: `${base}/login` });
      expect(goto.isError ?? false).toBe(false);
      expect(JSON.parse(textOf(goto)).url).toContain('/login');

      const snapshot = await client.callTool('browser_snapshot', {});
      const snapshotPayload = JSON.parse(textOf(snapshot)) as {
        elements: unknown[];
        axSummary?: string;
      };
      expect(snapshotPayload.elements.length).toBeGreaterThan(0);
      expect(typeof snapshotPayload.axSummary).toBe('string');
      expect(snapshotPayload.axSummary).toContain('Submit');

      const fill = await client.callTool('browser_fill', { selector: '#username', value: 'hello mcp' });
      expect(fill.isError ?? false).toBe(false);
      const click = await client.callTool('browser_click', { selector: '#submit' });
      expect(click.isError ?? false).toBe(false);

      const extract = await client.callTool('browser_extract', { mode: 'text' });
      expect(textOf(extract)).toContain('SUBMITTED hello mcp');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  });

  it('rejects a missing, forged, expired token and a cross-purpose LLM proxy token with 401', async () => {
    const { gateway } = makeGateway();
    await expect(connectClient(gateway, '')).rejects.toThrow();
    await expect(connectClient(gateway, 'slpx.forged.signature')).rejects.toThrow();

    const expired = gateway.issueToken({
      actorId: 'a', workspaceId: 'ws-mcp', runId: 'r', nodeId: 'n', attempt: 1,
      allowedDomains: [testHost], ttlSec: -5,
    }).token;
    await expect(connectClient(gateway, expired)).rejects.toThrow();

    // An LLM proxy token: same slpx shape, but signed under the OTHER purpose subkey.
    const llmKey = deriveSecret(ROOT_SECRET, 'sandbox-proxy-token');
    const llmClaims = Buffer.from(
      JSON.stringify({ version: 1, actorId: 'a', runId: 'r', nodeId: 'n', attempt: 1, budget: {}, expiresAtSec: Math.floor(Date.now() / 1000) + 600 }),
      'utf8',
    ).toString('base64url');
    const llmToken = `slpx.${llmClaims}.${hmacSha256Base64Url(llmKey, llmClaims)}`;
    await expect(connectClient(gateway, llmToken)).rejects.toThrow();
    await gateway.cleanup();
  });

  it('refuses a non-allowlisted domain, a 302 redirect off the allowlist, and SSRF targets', async () => {
    const { gateway } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-ssrf' }));
    try {
      for (const url of [
        'http://example.org/',
        `${base}/offsite`,
        'http://127.0.0.1:9222/json/version',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/',
        'http://192.168.1.1/',
        'http://postgres:5432/',
      ]) {
        const result = await client.callTool('browser_goto', { url });
        expect(result.isError, `goto ${url} should be refused`).toBe(true);
      }
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  });

  it('request_human_login resumes in place when woken (path A) and passes hint through', async () => {
    const { gateway, checkpoints } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-login-a' }));
    try {
      const pending = client.callTool('request_human_login', {
        reason: 'login wall',
        hint: '请扫码完成验证',
      });
      // Wait for the checkpoint to be published, then resume it.
      const deadline = Date.now() + 20_000;
      while (checkpoints.length === 0 && Date.now() < deadline) await sleep(100);
      expect(checkpoints.length).toBeGreaterThan(0);
      expect(checkpoints[0]).toMatchObject({
        checkpointKind: 'browser_login',
        reason: 'login wall',
        hint: '请扫码完成验证',
      });
      expect(typeof checkpoints[0]!.checkpointId).toBe('string');
      const sessionId = checkpoints[0]!.browserSessionId;
      await sleep(150);
      expect(gateway.resumePendingLogin(sessionId, `${base}/after-login`)).toBe(true);
      const result = await pending;
      const payload = JSON.parse(textOf(result));
      expect(payload.status).toBe('resumed');
      expect(payload.currentUrl).toContain('/after-login');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  });

  it('passes waitUntil through so networkidle waits for a slow subresource', async () => {
    const { gateway } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-waituntil' }));
    try {
      const dcl = await client.callTool('browser_goto', {
        url: `${base}/slow`,
        waitUntil: 'domcontentloaded',
      });
      expect(dcl.isError ?? false).toBe(false);

      const startedIdle = Date.now();
      const idle = await client.callTool('browser_goto', {
        url: `${base}/slow?again=1`,
        waitUntil: 'networkidle',
      });
      expect(idle.isError ?? false).toBe(false);
      const idleMs = Date.now() - startedIdle;
      // The slow image takes 400ms and networkidle adds a 500ms quiet window, so a dropped
      // waitUntil lands near domcontentloaded (~150ms) and misses this floor. An absolute bound
      // is used rather than `idleMs > dclMs`: that comparison made the first navigation, which
      // also pays container + CDP warmup, decide the outcome, and it flaked for that reason.
      expect(idleMs).toBeGreaterThanOrEqual(900);
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 60_000);

  it('runs scroll, wait, hover, select, press_key, back/forward and reads iframe content', async () => {
    const { gateway } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-tools' }));
    try {
      const goto = await client.callTool('browser_goto', { url: `${base}/long` });
      expect(goto.isError ?? false).toBe(false);

      const scrolled = await client.callTool('browser_scroll', {
        direction: 'bottom',
        maxScrolls: 3,
      });
      expect(scrolled.isError ?? false).toBe(false);
      const scrollPayload = JSON.parse(textOf(scrolled));
      expect(scrollPayload.scrollY).toBeGreaterThan(0);
      expect(scrollPayload.scrollHeight).toBeGreaterThan(scrollPayload.viewportHeight);

      const waited = await client.callTool('browser_wait', {
        mode: 'text',
        value: '条目 1',
        timeoutMs: 5_000,
      });
      expect(waited.isError ?? false).toBe(false);

      const form = await client.callTool('browser_goto', { url: `${base}/form` });
      expect(form.isError ?? false).toBe(false);

      const hovered = await client.callTool('browser_hover', { selector: '#hover-target' });
      expect(hovered.isError ?? false).toBe(false);

      const selected = await client.callTool('browser_select', {
        selector: '#color',
        values: ['blue'],
      });
      expect(selected.isError ?? false).toBe(false);
      expect(JSON.parse(textOf(selected)).selected).toEqual(['blue']);

      const snapshot = await client.callTool('browser_snapshot', { mode: 'structured' });
      expect(snapshot.isError ?? false).toBe(false);
      const snapshotPayload = JSON.parse(textOf(snapshot));
      expect(JSON.stringify(snapshotPayload)).toContain('IFRAME-CONTENT-MARKER');
      expect(Array.isArray(snapshotPayload.tabs)).toBe(true);
      expect(snapshotPayload.tabs.length).toBeGreaterThanOrEqual(1);

      const fill = await client.callTool('browser_fill', {
        selector: '#username',
        value: 'hello keys',
      });
      expect(fill.isError ?? false).toBe(false);
      const pressed = await client.callTool('browser_press_key', { key: 'Tab' });
      expect(pressed.isError ?? false).toBe(false);

      const back = await client.callTool('browser_back', {});
      expect(back.isError ?? false).toBe(false);
      expect(JSON.parse(textOf(back)).url).toContain('/long');
      const forward = await client.callTool('browser_forward', {});
      expect(forward.isError ?? false).toBe(false);
      expect(JSON.parse(textOf(forward)).url).toContain('/form');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 90_000);

  it('reports a new tab from browser_click and switches to it', async () => {
    const { gateway } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-tabs' }));
    try {
      await client.callTool('browser_goto', { url: `${base}/form` });
      const clicked = await client.callTool('browser_click', { selector: '#open-new' });
      expect(clicked.isError ?? false).toBe(false);
      const clickPayload = JSON.parse(textOf(clicked));
      expect(clickPayload.newTab?.tabId).toBeTruthy();
      expect(clickPayload.newTab?.url).toContain('/popup');
      expect(clickPayload.notice).toContain('新标签页');

      const tabs = await client.callTool('browser_tabs', {});
      const tabPayload = JSON.parse(textOf(tabs)) as Array<{
        tabId: string;
        url: string;
        active: boolean;
      }>;
      expect(tabPayload.length).toBeGreaterThanOrEqual(2);
      const popup = tabPayload.find((tab) => tab.url.includes('/popup'));
      expect(popup).toBeTruthy();
      if (popup === undefined) throw new Error('popup tab missing');

      const switched = await client.callTool('browser_switch_tab', { tabId: popup.tabId });
      expect(switched.isError ?? false).toBe(false);
      expect(JSON.parse(textOf(switched)).url).toContain('/popup');
      const extracted = await client.callTool('browser_extract', { mode: 'text' });
      expect(textOf(extracted)).toContain('POPUP-CONTENT');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 60_000);

  it('returns a real JPEG image block for browser_screenshot', async () => {
    const { gateway } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-shot' }));
    try {
      await client.callTool('browser_goto', { url: `${base}/form` });
      const shot = await client.callTool('browser_screenshot', {});
      expect(shot.isError ?? false).toBe(false);
      const content = (shot.content ?? []) as Array<{
        type: string;
        text?: string;
        data?: string;
        mimeType?: string;
      }>;
      expect(content.map((block) => block.type)).toEqual(['text', 'image']);
      const meta = JSON.parse(content[0]?.text ?? '{}');
      expect(meta.mimeType).toBe('image/jpeg');
      expect(meta.url).toContain('/form');
      expect(content[0]?.text ?? '').not.toContain(content[1]?.data ?? '###');
      const image = content[1];
      if (image === undefined) throw new Error('image block missing');
      expect(image.mimeType).toBe('image/jpeg');
      const bytes = Buffer.from(image.data ?? '', 'base64');
      // JPEG magic bytes: FF D8 … FF D9
      expect(bytes[0]).toBe(0xff);
      expect(bytes[1]).toBe(0xd8);
      expect(bytes.length).toBeGreaterThan(500);

      // A full-page capture goes through the CDP clip+scale path and stays within 1280px.
      const full = await client.callTool('browser_screenshot', { fullPage: true });
      const fullContent = (full.content ?? []) as Array<{ type: string; text?: string; data?: string }>;
      expect(fullContent.map((block) => block.type)).toEqual(['text', 'image']);
      expect(JSON.parse(fullContent[0]?.text ?? '{}').fullPage).toBe(true);
      expect(Buffer.from(fullContent[1]?.data ?? '', 'base64')[0]).toBe(0xff);

      // `browser_snapshot includeScreenshot` returns the same [text, image] shape.
      const snap = await client.callTool('browser_snapshot', { includeScreenshot: true });
      const snapContent = (snap.content ?? []) as Array<{ type: string; text?: string; data?: string }>;
      expect(snapContent.map((block) => block.type)).toEqual(['text', 'image']);
      expect(snapContent[0]?.text ?? '').not.toContain('screenshotBase64');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 60_000);

  it('pauses a keyword click for sensitive_action confirmation and approves in place', async () => {
    const { gateway, checkpoints } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-sensitive' }));
    try {
      await client.callTool('browser_goto', { url: `${base}/danger` });
      const pending = client.callTool('browser_click', { selector: '#publish' });
      const deadline = Date.now() + 10_000;
      while (checkpoints.length === 0 && Date.now() < deadline) await sleep(50);
      expect(checkpoints[0]?.checkpointKind).toBe('sensitive_action');
      const checkpoint = checkpoints[0];
      if (checkpoint === undefined) throw new Error('sensitive checkpoint missing');
      expect(checkpoint).toMatchObject({ elementSummary: expect.stringContaining('发布') });
      expect(
        gateway.resolveInterruption(checkpoint.browserSessionId, checkpoint.checkpointId, 'approve'),
      ).toBe(true);
      const result = await pending;
      expect(result.isError ?? false).toBe(false);
      const extracted = await client.callTool('browser_extract', { mode: 'text' });
      expect(textOf(extracted)).toContain('已发布');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 60_000);

  it('pauses a localhost navigation for local_network_access and continues in place after allow_once', async () => {
    const { gateway, checkpoints } = makeGateway();
    const client = await connectClient(
      gateway,
      issueToken(gateway, { runId: 'run-local', allowedDomains: [] }),
    );
    try {
      const pending = client.callTool('browser_goto', {
        url: `http://localhost:${String(port)}/login`,
      });
      const deadline = Date.now() + 10_000;
      while (checkpoints.length === 0 && Date.now() < deadline) await sleep(50);
      const checkpoint = checkpoints[0];
      expect(checkpoint?.checkpointKind).toBe('local_network_access');
      if (checkpoint === undefined) throw new Error('local access checkpoint missing');
      expect(checkpoint).toMatchObject({
        origin: `http://localhost:${String(port)}`,
        host: 'localhost',
        port,
        protocol: 'http:',
      });
      expect(
        gateway.resolveInterruption(checkpoint.browserSessionId, checkpoint.checkpointId, 'allow_once'),
      ).toBe(true);
      const result = await pending;
      expect(result.isError ?? false).toBe(false);
      const payload = JSON.parse(textOf(result));
      expect(payload.url).toBe(`http://localhost:${String(port)}/login`);

      // A hard-blocked infrastructure port fails without ever producing a checkpoint.
      const before = checkpoints.length;
      const blocked = await client.callTool('browser_goto', {
        url: 'http://localhost:9222/json/version',
      });
      expect(blocked.isError).toBe(true);
      expect(checkpoints.length).toBe(before);
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 60_000);

  it('request_human_login waits indefinitely (no human-login timeout) and resumes in place', async () => {
    const { gateway, checkpoints } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-login-b' }));
    try {
      const pending = client.callTool('request_human_login', { reason: '2FA required' });
      const deadline = Date.now() + 10_000;
      while (checkpoints.length === 0 && Date.now() < deadline) await sleep(50);
      expect(checkpoints[0]?.checkpointKind).toBe('browser_login');
      // Longer than the old 300ms test window: the wait must still be parked, not timed out.
      await sleep(450);
      expect(checkpoints).toHaveLength(1);
      const sessionId = checkpoints[0]?.browserSessionId ?? '';
      expect(gateway.resumePendingLogin(sessionId)).toBe(true);
      const result = await pending;
      const payload = JSON.parse(textOf(result));
      expect(payload.status).toBe('resumed');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  });

  it('blocks Playwright-selector sensitive targets and never clicks them on cancel', async () => {
    const { gateway, checkpoints } = makeGateway();
    const client = await connectClient(
      gateway,
      issueToken(gateway, { runId: 'run-sensitive-selectors' }),
    );
    try {
      for (const selector of ['text=立即支付', 'button:has-text("删除")', 'role=button[name="发布"]']) {
        await client.callTool('browser_goto', { url: `${base}/danger` });
        const before = checkpoints.length;
        const pending = client.callTool('browser_click', { selector });
        const deadline = Date.now() + 10_000;
        while (checkpoints.length === before && Date.now() < deadline) await sleep(50);
        const checkpoint = checkpoints[before];
        expect(checkpoint?.checkpointKind, selector).toBe('sensitive_action');
        if (checkpoint === undefined) throw new Error(`checkpoint missing for ${selector}`);
        expect(
          gateway.resolveInterruption(
            checkpoint.browserSessionId,
            checkpoint.checkpointId,
            'cancel',
          ),
        ).toBe(true);
        const result = await pending;
        expect(textOf(result), selector).toContain('denied');
        const extracted = await client.callTool('browser_extract', { mode: 'text' });
        expect(textOf(extracted), selector).toContain('未执行');
      }
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 90_000);

  it('keeps the session alive when a local_network_access wait is denied after a long wait', async () => {
    const { gateway, checkpoints } = makeGateway();
    const client = await connectClient(
      gateway,
      issueToken(gateway, { runId: 'run-local-timeout', allowedDomains: [] }),
    );
    try {
      const pending = client.callTool('browser_goto', {
        url: `http://localhost:${String(port)}/login`,
      });
      const deadline = Date.now() + 10_000;
      while (checkpoints.length === 0 && Date.now() < deadline) await sleep(50);
      expect(checkpoints).toHaveLength(1);
      expect(checkpoints[0]?.checkpointKind).toBe('local_network_access');
      // No timeout: a 450ms wait is still parked (old test used a 300ms timeout).
      await sleep(450);
      expect(checkpoints).toHaveLength(1);
      const checkpoint = checkpoints[0];
      if (checkpoint === undefined) throw new Error('local access checkpoint missing');
      expect(
        gateway.resolveInterruption(checkpoint.browserSessionId, checkpoint.checkpointId, 'deny'),
      ).toBe(true);
      const result = await pending;
      expect(result.isError).toBe(true);
      const session = await provider?.getSession(checkpoint.browserSessionId);
      expect(session).not.toBeNull();
      expect(session?.status).toBe('active');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 60_000);

  it('keeps the session alive when a sensitive_action wait is cancelled after a long wait', async () => {
    const { gateway, checkpoints } = makeGateway();
    const client = await connectClient(
      gateway,
      issueToken(gateway, { runId: 'run-sensitive-timeout' }),
    );
    try {
      await client.callTool('browser_goto', { url: `${base}/login` });
      const pending = client.callTool('request_sensitive_action', {
        reason: '准备删除',
        action: '点击「删除」',
      });
      const deadline = Date.now() + 10_000;
      while (checkpoints.length === 0 && Date.now() < deadline) await sleep(50);
      expect(checkpoints).toHaveLength(1);
      await sleep(450);
      expect(checkpoints).toHaveLength(1);
      const checkpoint = checkpoints[0];
      if (checkpoint === undefined) throw new Error('sensitive checkpoint missing');
      expect(
        gateway.resolveInterruption(checkpoint.browserSessionId, checkpoint.checkpointId, 'cancel'),
      ).toBe(true);
      const result = await pending;
      expect(textOf(result)).toContain('denied');
      const session = await provider?.getSession(checkpoint.browserSessionId);
      expect(session).not.toBeNull();
      expect(session?.status).toBe('active');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 60_000);

  it('cleans up a pending local-access wait when the navigation times out', async () => {
    const { gateway, checkpoints, resolved } = makeGateway();
    const client = await connectClient(
      gateway,
      issueToken(gateway, { runId: 'run-redirect-abort', allowedDomains: [] }),
    );
    try {
      const result = await client.callTool('browser_goto', {
        url: `${base}/to-local`,
        timeoutMs: 1_000,
      });
      expect(result.isError).toBe(true);
      expect(checkpoints).toHaveLength(1);
      const checkpoint = checkpoints[0];
      expect(checkpoint?.checkpointKind).toBe('local_network_access');
      if (checkpoint === undefined) throw new Error('local checkpoint missing');
      expect(
        gateway.resolveInterruption(
          checkpoint.browserSessionId,
          checkpoint.checkpointId,
          'allow_once',
        ),
      ).toBe(false);
      const session = await provider?.getSession(checkpoint.browserSessionId);
      expect(session).not.toBeNull();
      expect(resolved).toEqual([
        { checkpointId: checkpoint.checkpointId, kind: 'local_network_access', decision: 'deny' },
      ]);
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 60_000);

  it('scales a wide fullPage screenshot down to the 1280px edge limit', async () => {
    const { gateway } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-wide' }));
    try {
      await client.callTool('browser_goto', { url: `${base}/wide` });
      const result = await client.callTool('browser_screenshot', { fullPage: true });
      expect(result.isError ?? false).toBe(false);
      const image = (result.content ?? []).find((block) => block.type === 'image') as
        | { data?: string; mimeType?: string }
        | undefined;
      expect(image?.mimeType).toBe('image/jpeg');
      const dims = jpegDimensions(Buffer.from(image?.data ?? '', 'base64'));
      expect(dims.width).toBeLessThanOrEqual(1280);
      expect(dims.height).toBeLessThanOrEqual(1280);
      expect(dims.width).toBeGreaterThan(1000);
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 60_000);

  it('filters exportState to the bound profile scope and to an explicit target site', async () => {
    if (provider === undefined) throw new Error('provider missing');
    const explicit = await provider.createSession({
      workspaceId: 'ws-export',
      ownerActorId: 'actor-export',
      mode: 'automation',
      allowedDomains: [testHost],
      initialUrl: `${base}/login`,
      maxDurationSec: 120,
      idleTimeoutSec: 120,
    });
    try {
      const context = await provider.contextFor(explicit.sessionId);
      if (context === null) throw new Error('context missing');
      await context.addCookies([
        {
          name: 'site_sid',
          value: 'SITE',
          domain: testHost,
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        },
        {
          name: 'foreign_sid',
          value: 'FOREIGN',
          domain: 'other.example.com',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        },
      ]);
      await provider.goto(explicit.sessionId, `${base}/login`);
      const page = await provider.pageFor(explicit.sessionId);
      if (page === null) throw new Error('page missing');
      await page.evaluate(() => sessionStorage.setItem('site_ss', '1'));
      const scoped = await provider.exportState(explicit.sessionId);
      expect(scoped.storageState.cookies.map((cookie) => cookie['name'])).toEqual(['site_sid']);
      expect(Object.keys(scoped.sessionStorageByOrigin)).toEqual([
        `http://${testHost}:${String(port)}`,
      ]);
    } finally {
      await provider.releaseSession(explicit.sessionId, 'export-test');
    }

    const anon = await provider.createSession({
      workspaceId: 'ws-export',
      ownerActorId: 'actor-export',
      mode: 'automation',
      allowedDomains: [],
      initialUrl: `${base}/login`,
      maxDurationSec: 120,
      idleTimeoutSec: 120,
    });
    try {
      const context = await provider.contextFor(anon.sessionId);
      if (context === null) throw new Error('context missing');
      await context.addCookies([
        {
          name: 'a_sid',
          value: 'A',
          domain: 'a.example.com',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        },
        {
          name: 'b_sid',
          value: 'B',
          domain: 'b.other.org',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        },
      ]);
      const scoped = await provider.exportState(anon.sessionId, {
        targetUrl: 'https://www.b.other.org/login',
      });
      expect(scoped.storageState.cookies.map((cookie) => cookie['name'])).toEqual(['b_sid']);
    } finally {
      await provider.releaseSession(anon.sessionId, 'export-test');
    }
  }, 60_000);

  it('injects cookies, localStorage, sessionStorage and IndexedDB into a non-pristine session', async () => {
    if (provider === undefined) throw new Error('provider missing');
    const session = await provider.createSession({
      workspaceId: 'ws-inject',
      ownerActorId: 'actor-inject',
      mode: 'automation',
      allowedDomains: [testHost],
      initialUrl: `${base}/long`,
      maxDurationSec: 120,
      idleTimeoutSec: 120,
    });
    try {
      await provider.goto(session.sessionId, `${base}/long`);
      const origin = new URL(base).origin;
      const state: SerializedBrowserState = {
        schemaVersion: 1,
        storageState: {
          cookies: [
            {
              name: 'injected_sid',
              value: 'INJ-SID',
              domain: testHost,
              path: '/',
              expires: -1,
              httpOnly: false,
              secure: false,
              sameSite: 'Lax',
            },
            {
              name: 'foreign_sid',
              value: 'FOREIGN',
              domain: 'evil.example.com',
              path: '/',
              expires: -1,
              httpOnly: false,
              secure: false,
              sameSite: 'Lax',
            },
          ],
          origins: [
            {
              origin,
              localStorage: [{ name: 'inj_ls', value: 'LS-VAL' }],
              indexedDB: [
                {
                  name: 'inj-db',
                  version: 1,
                  stores: [
                    {
                      name: 'tokens',
                      autoIncrement: false,
                      keyPath: 'k',
                      indexes: [],
                      records: [{ value: { k: 'token', v: 'IDB-VAL' } }],
                    },
                  ],
                },
              ],
            },
            {
              origin: 'https://evil.example.com',
              localStorage: [{ name: 'evil_ls', value: 'EVIL' }],
              indexedDB: [],
            },
          ],
        },
        sessionStorageByOrigin: {
          [origin]: { inj_ss: 'SS-VAL' },
          'https://evil.example.com': { evil_ss: 'EVIL' },
        },
        capturedAt: new Date().toISOString(),
      };
      await provider.injectState(session.sessionId, state, { targetUrl: `${base}/form` });
      await provider.goto(session.sessionId, `${base}/form`);
      const context = await provider.contextFor(session.sessionId);
      if (context === null) throw new Error('context missing');
      const cookies = await context.cookies();
      expect(cookies.map((cookie) => cookie.name)).toContain('injected_sid');
      expect(cookies.map((cookie) => cookie.name)).not.toContain('foreign_sid');
      const page = await provider.pageFor(session.sessionId);
      if (page === null) throw new Error('page missing');
      const observed = await page.evaluate(async () => {
        interface IdbRequest {
          onerror: (() => void) | null;
          onsuccess: (() => void) | null;
          error: unknown;
          result: unknown;
        }
        interface IdbFactoryLike {
          open(name: string): IdbRequest;
        }
        const idb = (globalThis as unknown as { indexedDB: IdbFactoryLike }).indexedDB;
        const idbValue = await new Promise<string>((resolve, reject) => {
          const request = idb.open('inj-db');
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const db = request.result as {
              close(): void;
              transaction(name: string, mode: string): {
                objectStore(name: string): { get(key: string): IdbRequest };
              };
            };
            const tx = db.transaction('tokens', 'readonly');
            const get = tx.objectStore('tokens').get('token');
            get.onerror = () => reject(get.error);
            get.onsuccess = () => {
              db.close();
              resolve(((get.result as { v?: string } | undefined)?.v ?? ''));
            };
          };
        });
        return {
          ls: localStorage.getItem('inj_ls'),
          ss: sessionStorage.getItem('inj_ss'),
          evilLs: localStorage.getItem('evil_ls'),
          evilSs: sessionStorage.getItem('evil_ss'),
          idb: idbValue,
        };
      });
      expect(observed).toEqual({
        ls: 'LS-VAL',
        ss: 'SS-VAL',
        evilLs: null,
        evilSs: null,
        idb: 'IDB-VAL',
      });
    } finally {
      await provider.releaseSession(session.sessionId, 'inject-test');
    }
  }, 90_000);

  describe('Issue #26 structured snapshot · quick-fail · SoM · coordinate click · pointer events', () => {
    it('collects a bare `×` icon (cursor:pointer + addEventListener, no text label) and clicks it by ref', async () => {
      const { gateway } = makeGateway();
      const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-icon' }));
      try {
        await client.callTool('browser_goto', { url: `${base}/icon` });
        const snap = await client.callTool('browser_snapshot', {});
        const payload = JSON.parse(textOf(snap)) as {
          elements: Array<{ ref: string; tag: string; name: string; rect?: { width: number; height: number } }>;
        };
        const icon = payload.elements.find((el) => el.tag === 'span' && (el.rect?.width ?? 0) > 0);
        expect(icon, 'bare × span (only cursor:pointer + click listener) should be collected with a rect').toBeTruthy();
        expect(icon?.ref).toBeTruthy();
        const click = await client.callTool('browser_click', { ref: icon!.ref });
        expect(click.isError ?? false).toBe(false);
        const extract = await client.callTool('browser_extract', { mode: 'text' });
        expect(textOf(extract)).toContain('图标已点击');
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 60_000);

    it('collects an open-shadow button and a same-origin iframe button and clicks both by ref', async () => {
      const { gateway } = makeGateway();
      const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-shadow-iframe' }));
      try {
        await client.callTool('browser_goto', { url: `${base}/shadow` });
        const shadowSnap = await client.callTool('browser_snapshot', {});
        const shadowPayload = JSON.parse(textOf(shadowSnap)) as {
          elements: Array<{ ref: string; name: string; tag: string }>;
        };
        const shadowBtn = shadowPayload.elements.find((el) => el.name === 'Shadow 按钮');
        expect(shadowBtn, 'open shadow-root button should be pierced and collected').toBeTruthy();
        const shadowClick = await client.callTool('browser_click', { ref: shadowBtn!.ref });
        expect(shadowClick.isError ?? false, textOf(shadowClick)).toBe(false);
        expect(textOf(await client.callTool('browser_extract', { mode: 'text' }))).toContain('Shadow 已点击');

        await client.callTool('browser_goto', { url: `${base}/iframe` });
        const iframeSnap = await client.callTool('browser_snapshot', {});
        const iframePayload = JSON.parse(textOf(iframeSnap)) as {
          elements: Array<{ ref: string; name: string; tag: string; frame?: string; clickable?: boolean }>;
        };
        const innerBtn = iframePayload.elements.find((el) => el.name === 'iframe 内的按钮');
        expect(innerBtn, 'same-origin iframe button should be collected').toBeTruthy();
        expect(innerBtn?.frame, 'iframe element should carry a frame path').toBeTruthy();
        expect(innerBtn?.clickable ?? true).toBe(true);
        const innerClick = await client.callTool('browser_click', { ref: innerBtn!.ref });
        expect(innerClick.isError ?? false, textOf(innerClick)).toBe(false);
        const deadline = Date.now() + 2_000;
        let hostText = '';
        while (Date.now() < deadline) {
          hostText = textOf(await client.callTool('browser_extract', { mode: 'text' }));
          if (hostText.includes('iframe 已点击')) break;
          await sleep(100);
        }
        expect(hostText).toContain('iframe 已点击');
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 90_000);

    it('keeps a top-layer dialog close button ahead of 320 document links under the 300 cap (tier)', async () => {
      const { gateway } = makeGateway();
      const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-tier' }));
      try {
        await client.callTool('browser_goto', { url: `${base}/dialog` });
        const snap = await client.callTool('browser_snapshot', {});
        const payload = JSON.parse(textOf(snap)) as {
          elements: Array<{ ref: string; name: string; tag: string }>;
          elementsTruncated?: boolean;
          truncated?: boolean;
        };
        expect(payload.elementsTruncated ?? payload.truncated).toBe(true);
        // Issue #30: the total payload budget (~18 KiB) may trim elements below the 300 cap,
        // but structured fields stay in front and the top-layer dialog close button survives.
        expect(payload.elements.length).toBeGreaterThan(0);
        expect(payload.elements.length).toBeLessThanOrEqual(300);
        expect(payload.elements.slice(0, 2).some((el) => el.name === '关闭弹窗' && el.tag === 'button')).toBe(true);
        expect(Buffer.byteLength(textOf(snap), 'utf8')).toBeLessThanOrEqual(20 * 1024);
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 60_000);

    it('fails a stale ref and an obscured element within ~2s with Chinese structured diagnosis', async () => {
      const { gateway } = makeGateway();
      const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-quickfail' }));
      try {
        await client.callTool('browser_goto', { url: `${base}/form` });
        const snap1 = await client.callTool('browser_snapshot', {});
        const p1 = JSON.parse(textOf(snap1)) as { elements: Array<{ ref: string; name: string }> };
        const submit = p1.elements.find((el) => el.name === 'Submit');
        expect(submit, 'Submit button should be collected').toBeTruthy();
        // Navigating to a different page rotates the snapshot generation, so the old ref is stale.
        await client.callTool('browser_goto', { url: `${base}/long` });
        await client.callTool('browser_snapshot', {});
        const staleStart = Date.now();
        const stale = await client.callTool('browser_click', { ref: submit!.ref });
        const staleMs = Date.now() - staleStart;
        const staleBody = JSON.parse(firstTextOf(stale)) as { status: string; reason: string; message: string };
        expect(stale.isError ?? false).toBe(true);
        expect(staleMs, 'stale ref must fail fast (<3s)').toBeLessThan(3_000);
        expect(staleBody.reason).toBe('stale_ref');
        expect(staleBody.message).toContain('过期');

        await client.callTool('browser_goto', { url: `${base}/obscured` });
        const snap2 = await client.callTool('browser_snapshot', {});
        const p2 = JSON.parse(textOf(snap2)) as { elements: Array<{ ref: string; name: string }> };
        const target = p2.elements.find((el) => el.name === '目标按钮');
        expect(target, 'covered target is still collected so its ref can be diagnosed').toBeTruthy();
        const blockedStart = Date.now();
        const blocked = await client.callTool('browser_click', { ref: target!.ref });
        const blockedMs = Date.now() - blockedStart;
        const blockedBody = JSON.parse(firstTextOf(blocked)) as { status: string; reason: string; message: string };
        expect(blocked.isError ?? false).toBe(true);
        expect(blockedMs, 'obscured click must fail fast (<3s)').toBeLessThan(3_000);
        expect(blockedBody.reason).toBe('obscured');
        expect(blockedBody.message).toContain('遮挡');
        // The covered click must never have fired.
        expect(textOf(await client.callTool('browser_extract', { mode: 'text' }))).toContain('未点击');
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 90_000);

    it('annotates a screenshot with SoM labels matching the latest snapshot refs, and skips for vision=false', async () => {
      const { gateway } = makeGateway();
      const visionClient = await connectClient(
        gateway,
        issueToken(gateway, { runId: 'run-som', supportsVision: 'true' }),
      );
      try {
        await visionClient.callTool('browser_goto', { url: `${base}/form` });
        const snap = await visionClient.callTool('browser_snapshot', {});
        const snapPayload = JSON.parse(textOf(snap)) as { elements: Array<{ ref: string }> };
        const refs = new Set(snapPayload.elements.map((el) => el.ref));
        const shot = await visionClient.callTool('browser_screenshot', { annotate: true });
        const content = (shot.content ?? []) as Array<{ type: string; text?: string; data?: string }>;
        expect(content.map((b) => b.type)).toEqual(['text', 'image']);
        const meta = JSON.parse(content.find((b) => b.type === 'text')?.text ?? '{}') as {
          som?: { snapshotId: string; labels: Array<{ label: string; ref: string }> };
        };
        expect(meta.som, 'vision model should receive som metadata').toBeTruthy();
        expect(meta.som!.labels.length).toBeGreaterThan(0);
        for (const [index, entry] of meta.som!.labels.entries()) {
          expect(entry.label).toBe(`e${index + 1}`);
          expect(refs.has(entry.ref), `label ${entry.label} → ${entry.ref} must match a snapshot ref`).toBe(true);
        }

        // Pure-text model: annotate is skipped and coordinate click is refused.
        const textClient = await connectClient(
          gateway,
          issueToken(gateway, { runId: 'run-text', supportsVision: 'false' }),
        );
        try {
          await textClient.callTool('browser_goto', { url: `${base}/form` });
          await textClient.callTool('browser_snapshot', {});
          const plain = await textClient.callTool('browser_screenshot', { annotate: true });
          const plainMeta = JSON.parse(
            ((plain.content ?? []).find((b: { type: string }) => b.type === 'text') as { text?: string }).text ?? '{}',
          ) as { annotationSkipped?: boolean; som?: unknown };
          expect(plainMeta.annotationSkipped).toBe(true);
          expect(plainMeta.som).toBeUndefined();
          const rejected = await textClient.callTool('browser_click_at', { x: 0.5, y: 0.5 });
          expect(rejected.isError ?? false).toBe(true);
          expect(textOf(rejected)).toContain('browser_click');
        } finally {
          await textClient.close().catch(() => undefined);
        }
      } finally {
        await visionClient.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 90_000);

    it('clicks a canvas hotspot via normalized coordinates and gates a sensitive coordinate target', async () => {
      const { gateway, checkpoints } = makeGateway();
      const client = await connectClient(
        gateway,
        issueToken(gateway, { runId: 'run-clickat', supportsVision: 'true' }),
      );
      try {
        await client.callTool('browser_goto', { url: `${base}/canvas` });
        const shot = await client.callTool('browser_screenshot', {});
        const viewport = JSON.parse(
          ((shot.content ?? []).find((b: { type: string }) => b.type === 'text') as { text?: string }).text ?? '{}',
        ).viewport as { width: number; height: number };
        // The white hotspot sits at (150..250, 120..170) in the 400×300 canvas at the page origin.
        const canvasClick = await client.callTool('browser_click_at', {
          x: 200 / viewport.width,
          y: 145 / viewport.height,
        });
        expect(canvasClick.isError ?? false).toBe(false);
        expect(textOf(await client.callTool('browser_extract', { mode: 'text' }))).toContain('画布点击');

        await client.callTool('browser_goto', { url: `${base}/danger` });
        const snap = await client.callTool('browser_snapshot', {});
        const publish = (JSON.parse(textOf(snap)) as {
          elements: Array<{ ref: string; name: string; rect?: { x: number; y: number; width: number; height: number } }>;
        }).elements.find((el) => el.name === '发布');
        expect(publish?.rect, 'publish button rect should be present').toBeTruthy();
        const rect = publish!.rect!;
        const before = checkpoints.length;
        const pending = client.callTool('browser_click_at', {
          x: (rect.x + rect.width / 2) / viewport.width,
          y: (rect.y + rect.height / 2) / viewport.height,
        });
        const deadline = Date.now() + 10_000;
        while (checkpoints.length === before && Date.now() < deadline) await sleep(50);
        const checkpoint = checkpoints[before];
        expect(checkpoint?.checkpointKind, 'coordinate click on 发布 must pause for sensitive confirmation').toBe('sensitive_action');
        const checkpointAction = (checkpoint as unknown as { action?: string } | undefined)?.action ?? '';
        expect(checkpointAction).toContain('发布');
        if (checkpoint === undefined) throw new Error('sensitive checkpoint missing');
        expect(
          gateway.resolveInterruption(checkpoint.browserSessionId, checkpoint.checkpointId, 'approve'),
        ).toBe(true);
        const result = await pending;
        expect(result.isError ?? false).toBe(false);
        expect(textOf(await client.callTool('browser_extract', { mode: 'text' }))).toContain('已发布');
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 90_000);

    it('emits a browser_pointer event for browser_click and browser_click_at without leaking it into the tool result', async () => {
      const { gateway } = makeGateway();
      const client = await connectClient(
        gateway,
        issueToken(gateway, { runId: 'run-pointer', supportsVision: 'true' }),
      );
      try {
        await client.callTool('browser_goto', { url: `${base}/form` });
        const snap = await client.callTool('browser_snapshot', {});
        const submit = (JSON.parse(textOf(snap)) as { elements: Array<{ ref: string; name: string }> }).elements.find(
          (el) => el.name === 'Submit',
        );
        expect(submit).toBeTruthy();
        const marker = pointerEvents.length;
        const clickRes = await client.callTool('browser_click', { ref: submit!.ref });
        expect(clickRes.isError ?? false).toBe(false);

        await client.callTool('browser_goto', { url: `${base}/canvas` });
        const shot = await client.callTool('browser_screenshot', {});
        const viewport = JSON.parse(
          ((shot.content ?? []).find((b: { type: string }) => b.type === 'text') as { text?: string }).text ?? '{}',
        ).viewport as { width: number; height: number };
        const atRes = await client.callTool('browser_click_at', { x: 200 / viewport.width, y: 145 / viewport.height });
        expect(atRes.isError ?? false).toBe(false);

        const emitted = pointerEvents.slice(marker);
        const clickEvent = emitted.find((event) => event.tool === 'browser_click');
        const atEvent = emitted.find((event) => event.tool === 'browser_click_at');
        expect(clickEvent, 'browser_click should emit a browser_pointer event').toBeTruthy();
        expect(atEvent, 'browser_click_at should emit a browser_pointer event').toBeTruthy();
        for (const event of [clickEvent!, atEvent!]) {
          expect(typeof event.browserSessionId).toBe('string');
          expect(event.browserSessionId.length).toBeGreaterThan(0);
          expect(event.nx).toBeGreaterThanOrEqual(0);
          expect(event.nx).toBeLessThanOrEqual(1);
          expect(event.ny).toBeGreaterThanOrEqual(0);
          expect(event.ny).toBeLessThanOrEqual(1);
          expect(event.vw).toBe(viewport.width);
          expect(event.vh).toBe(viewport.height);
        }
        // The normalized coordinate round-trips to the requested canvas hotspot.
        expect(atEvent!.nx).toBeCloseTo(200 / viewport.width, 3);
        expect(atEvent!.ny).toBeCloseTo(145 / viewport.height, 3);
        // The pointer highlight is control-plane only: it never enters the model-visible result.
        expect(textOf(clickRes)).not.toContain('browserSessionId');
        expect(textOf(atRes)).not.toContain('browserSessionId');
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 60_000);
  });

  describe('Issue #30 list/card semantics (site-agnostic)', () => {
    it('extracts semantic cards with paired aria-label metrics and honest label:null when unlabeled', async () => {
      const { gateway } = makeGateway();
      const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-cards' }));
      try {
        await client.callTool('browser_goto', { url: `${base}/cards` });
        const structured = await client.callTool('browser_snapshot', { mode: 'structured' });
        expect(structured.isError ?? false).toBe(false);
        const snapshotPayload = JSON.parse(textOf(structured)) as {
          cards?: Array<{
            title: string;
            text: string;
            href?: string;
            groupBy?: string;
            labels?: string[];
            metrics?: Array<{ label: string | null; labelSource: string; value: string; paired: boolean }>;
          }>;
          visibleText?: string;
        };
        expect(snapshotPayload.visibleText).toBeUndefined();
        expect(snapshotPayload.cards).toHaveLength(3);
        expect(snapshotPayload.cards?.[0]?.groupBy).toBe('semantic');
        expect(snapshotPayload.cards?.[0]?.title).toBe('作品 1');
        expect(snapshotPayload.cards?.[0]?.metrics).toEqual([
          { label: '点赞', labelSource: 'aria-label', value: '5883', paired: true },
        ]);
        expect(snapshotPayload.cards?.[0]?.labels).toContain('点赞');

        const extracted = await client.callTool('browser_extract', { mode: 'cards' });
        expect(extracted.isError ?? false).toBe(false);
        const extractPayload = JSON.parse(textOf(extracted)) as { content: string };
        const cards = JSON.parse(extractPayload.content) as Array<{
          title: string;
          metrics?: Array<{ label: string | null; labelSource: string; value: string; paired: boolean }>;
        }>;
        expect(cards).toHaveLength(3);
        expect(cards[0]?.title).toBe('作品 1');
        expect(cards[0]?.metrics?.[0]).toEqual({
          label: '点赞',
          labelSource: 'aria-label',
          value: '5883',
          paired: true,
        });
        expect(cards[1]?.metrics?.[0]?.value).toBe('12.4万');

        await client.callTool('browser_goto', { url: `${base}/cards-unlabeled` });
        const unlabeledSnap = await client.callTool('browser_snapshot', { mode: 'structured' });
        const unlabeledPayload = JSON.parse(textOf(unlabeledSnap)) as {
          cards?: Array<{
            metrics?: Array<{ label: string | null; labelSource: string; value: string; paired: boolean }>;
          }>;
        };
        expect(unlabeledPayload.cards).toHaveLength(3);
        expect(unlabeledPayload.cards?.[0]?.metrics).toEqual([
          { label: null, labelSource: 'none', value: '5883', paired: false },
        ]);

        const unlabeledExtract = await client.callTool('browser_extract', { mode: 'cards' });
        const unlabeledExtractPayload = JSON.parse(textOf(unlabeledExtract)) as { content: string };
        const unlabeledCards = JSON.parse(unlabeledExtractPayload.content) as Array<{
          metrics?: Array<{ label: string | null; labelSource: string; value: string; paired: boolean }>;
        }>;
        expect(unlabeledCards).toHaveLength(3);
        expect(unlabeledCards[0]?.metrics).toEqual([
          { label: null, labelSource: 'none', value: '5883', paired: false },
        ]);
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 90_000);
  });

  describe('Issue #32 same-page dedup and selector correction (site-agnostic)', () => {
    it('dedups an identical repeated extract and returns fresh content after scroll/goto', async () => {
      const { gateway } = makeGateway();
      const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-dedup' }));
      try {
        await client.callTool('browser_goto', { url: `${base}/form` });
        const first = textOf(await client.callTool('browser_extract', { mode: 'text' }));
        expect(first).toContain('Submit');

        const second = textOf(await client.callTool('browser_extract', { mode: 'text' }));
        expect(second).toContain('[页面未变化]');
        expect(second).toContain('browser_extract');
        expect(second.length).toBeLessThan(160);
        expect(second).not.toContain('/workspace');
        expect(second).not.toContain('mcp-output');

        const scrolled = await client.callTool('browser_scroll', { direction: 'down' });
        expect(scrolled.isError ?? false).toBe(false);
        const afterScroll = textOf(await client.callTool('browser_extract', { mode: 'text' }));
        expect(afterScroll).toContain('Submit');
        expect(afterScroll).not.toContain('[页面未变化]');

        await client.callTool('browser_goto', { url: `${base}/long` });
        const afterGoto = textOf(await client.callTool('browser_extract', { mode: 'text' }));
        expect(afterGoto).toContain('条目 1');
        expect(afterGoto).not.toContain('[页面未变化]');
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 60_000);

    it('keeps the first snapshot refs valid when a second same-page snapshot is deduped (P0-1)', async () => {
      const { gateway } = makeGateway();
      const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-ref-dedup' }));
      try {
        await client.callTool('browser_goto', { url: `${base}/form` });
        const first = await client.callTool('browser_snapshot', {});
        const firstPayload = JSON.parse(textOf(first)) as {
          elements: Array<{ ref: string; name: string }>;
        };
        const submit = firstPayload.elements.find((element) => element.name === 'Submit');
        expect(submit, 'Submit button should be collected').toBeTruthy();

        const second = await client.callTool('browser_snapshot', {});
        expect(textOf(second)).toContain('[页面未变化]');

        // The dedup-suppressed snapshot must not invalidate the refs it already returned.
        const click = await client.callTool('browser_click', { ref: submit!.ref });
        expect(click.isError ?? false, textOf(click)).toBe(false);
        expect(textOf(await client.callTool('browser_extract', { mode: 'text' }))).toContain('SUBMITTED');
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 60_000);

    it('returns a structured Chinese selector correction instead of a raw querySelector error', async () => {
      const { gateway } = makeGateway();
      const client = await connectClient(
        gateway,
        issueToken(gateway, { runId: 'run-selector-correction' }),
      );
      try {
        await client.callTool('browser_goto', { url: `${base}/form` });
        const res = await client.callTool('browser_extract', {
          selector: 'span:has-text("不存在的文案")',
          mode: 'text',
        });
        expect(res.isError ?? false).toBe(true);
        const body = textOf(res);
        expect(body).toContain('选择器');
        expect(body).toContain('Playwright');
        expect(body).toContain('invalid_selector');
        expect(body).not.toContain('querySelector');
        expect(body).not.toContain('SyntaxError');
      } finally {
        await client.close().catch(() => undefined);
        await gateway.cleanup();
      }
    }, 60_000);
  });
});


describe.skipIf(!available)('browser_scroll real browser — inner container with the window locked', () => {
  it('picks the inner panel by geometry (anonymous) with and without a click point', async () => {
    const { gateway } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-scroll-inner' }));
    try {
      const goto = await client.callTool('browser_goto', { url: `${base}/inner` });
      expect(goto.isError ?? false).toBe(false);
      const first = JSON.parse(textOf(await client.callTool('browser_scroll', { direction: 'down', amount: 200 }))) as {
        status?: string;
        delta?: number;
        target?: { kind?: string; label?: string };
      };
      expect(first.status).toBe('ok');
      expect(first.target?.kind).toBe('element');
      expect(first.delta ?? 0).toBeGreaterThan(0);
      expect(first.target?.label ?? '').not.toContain('panel');

      // A click inside the panel makes the no-selector scroll reuse the click point.
      await client.callTool('browser_click', { selector: '#panel' });
      const second = JSON.parse(textOf(await client.callTool('browser_scroll', { direction: 'down', amount: 200 }))) as {
        delta?: number;
        target?: { kind?: string };
      };
      expect(second.target?.kind).toBe('element');
      expect(second.delta ?? 0).toBeGreaterThan(0);
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  }, 90_000);
});
