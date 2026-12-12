import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { Buffer } from 'node:buffer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpClient, StreamableHttpTransport } from '@earendil-works/pi-mcp';
import type { BrowserLoginCheckpoint } from '@secondloop/core';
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

let server: Server | undefined;
const testHost = 'host.docker.internal';
let base = '';

beforeAll(async () => {
  if (!available || engine === undefined) return;
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/offsite') {
      res.writeHead(302, { Location: 'https://evil.example.invalid/steal' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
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
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  base = `http://${testHost}:${port}`;
  provider = createSelfhostBrowserProvider({
    docker: engine,
    image: IMAGE,
    signingSecret: ROOT_SECRET,
    maxConcurrency: 4,
    extraAllowedInternalHosts: [testHost],
    reaperIntervalMs: 1_000,
  });
  await provider.reapOrphans();
});

afterAll(async () => {
  if (provider !== undefined) await provider.dispose();
  if (server !== undefined) await new Promise<void>((resolve) => server?.close(() => resolve()));
});

interface GatewayHarness {
  gateway: BrowserMcpGateway;
  checkpoints: BrowserLoginCheckpoint[];
}

function makeGateway(opts: { humanLoginWaitMs?: number } = {}): GatewayHarness {
  if (provider === undefined) throw new Error('provider missing');
  const checkpoints: BrowserLoginCheckpoint[] = [];
  const gateway = createBrowserMcpGateway({
    provider,
    signingSecret: ROOT_SECRET,
    ...(opts.humanLoginWaitMs === undefined ? {} : { humanLoginWaitMs: opts.humanLoginWaitMs }),
    onCheckpointWaiting: async (checkpoint) => {
      checkpoints.push(checkpoint);
    },
  });
  return { gateway, checkpoints };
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

describe.skipIf(!available)(`browser MCP gateway (${reason === '' ? 'docker + browser image' : reason})`, () => {
  if (reason !== '') console.warn(`browser MCP gateway skipped: ${reason}`);

  it('exposes exactly the six controlled tools and runs goto/snapshot/fill/click/extract end-to-end', async () => {
    const { gateway } = makeGateway();
    const client = await connectClient(gateway, issueToken(gateway));
    try {
      const tools = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(
        [
          'browser_goto',
          'browser_snapshot',
          'browser_click',
          'browser_fill',
          'browser_extract',
          'request_human_login',
        ].sort(),
      );

      const goto = await client.callTool('browser_goto', { url: `${base}/login` });
      expect(goto.isError ?? false).toBe(false);
      expect(JSON.parse(textOf(goto)).url).toContain('/login');

      const snapshot = await client.callTool('browser_snapshot', {});
      expect(JSON.parse(textOf(snapshot)).elements.length).toBeGreaterThan(0);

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

  it('request_human_login resumes in place when woken (path A)', async () => {
    const { gateway, checkpoints } = makeGateway({ humanLoginWaitMs: 60_000 });
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-login-a' }));
    try {
      const pending = client.callTool('request_human_login', { reason: 'login wall' });
      // Wait for the checkpoint to be published, then resume it.
      const deadline = Date.now() + 20_000;
      while (checkpoints.length === 0 && Date.now() < deadline) await sleep(100);
      expect(checkpoints.length).toBeGreaterThan(0);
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

  it('request_human_login suspends and releases when nobody logs in (path B)', async () => {
    const { gateway } = makeGateway({ humanLoginWaitMs: 400 });
    const client = await connectClient(gateway, issueToken(gateway, { runId: 'run-login-b' }));
    try {
      const result = await client.callTool('request_human_login', { reason: '2FA required' });
      const payload = JSON.parse(textOf(result));
      expect(payload.status).toBe('suspended_for_later');
    } finally {
      await client.close().catch(() => undefined);
      await gateway.cleanup();
    }
  });
});
