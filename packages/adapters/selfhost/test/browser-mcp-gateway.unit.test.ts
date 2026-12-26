import { describe, expect, it } from 'vitest';
import type {
  BrowserCheckpoint,
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
  SerializedBrowserState,
} from '@secondloop/core';
import {
  createBrowserMcpGateway,
  explicitProfileKey,
  type BrowserMcpTokenClaims,
} from '../src/browser-mcp-gateway.js';
import type { LocalAccessDecision, LocalAccessRequest } from '../src/browser-local-access.js';
import { classifyBrowserTarget } from '../src/browser-local-access.js';
import { filterBrowserStateForScope } from '../src/browser-provider.js';

/**
 * Gateway behaviour that needs no browser container: output redaction, transport methods and
 * the two "fail loudly" rules (a corrupt login state must not be swallowed, and a released
 * session must not keep a concurrency slot).
 *
 * These ran only end-to-end before, which is why the redaction hole survived: every real tool
 * returns an object, and the object branch skipped `redact()` entirely.
 */

const SECRET = 'unit-test-signing-secret';

const SNAPSHOT: BrowserPageSnapshot = {
  url: 'https://example.com/account',
  title: 'Account',
  accessibilityTree: [
    'Authorization: Bearer bearer-token-value',
    'Cookie: session-cookie-value; other=1',
    '{"token":"json-token-value","secret":"json-secret-value"}',
    'raw slpx.payload.signature value',
  ].join('\n'),
  elements: [
    {
      ref: 'e1',
      role: 'textbox',
      name: 'Bearer element-name-token',
      tag: 'input',
      inputType: 'text',
    },
  ],
  screenshotBase64: 'QUJDREVGRw==',
};

function handleFor(params: {
  workspaceId: string;
  ownerActorId: string;
  mode?: 'automation' | 'human_login';
}): BrowserSessionHandle {
  return {
    sessionId: 'sess-unit',
    providerKind: 'selfhost_playwright',
    workspaceId: params.workspaceId,
    ownerActorId: params.ownerActorId,
    mode: params.mode ?? 'automation',
    status: 'active',
    allowedDomains: ['example.com'],
    viewport: { width: 1280, height: 800 },
    providerSessionRef: 'container-1',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

function fakeProvider(calls: {
  statuses: Array<{ sessionId: string; status: BrowserSessionStatus }>;
  released: string[];
  created: number;
}): BrowserProviderPort {
  return {
    async createSession(params) {
      calls.created += 1;
      return handleFor(params);
    },
    async getSession() {
      return null;
    },
    async releaseSession(sessionId) {
      calls.released.push(sessionId);
    },
    async setSessionStatus(sessionId, status) {
      calls.statuses.push({ sessionId, status });
    },
    async exportState() {
      return {
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      };
    },
    async issueLiveViewTicket(params) {
      return {
        ticket: 'tkt',
        sessionId: params.sessionId,
        embedUrl: `/api/browser/sessions/${params.sessionId}/live-view?ticket=tkt`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interactive: params.interactive,
      };
    },
    async goto() {
      return { url: 'https://example.com/account', title: 'Account' };
    },
    async snapshot() {
      return SNAPSHOT;
    },
    async click() {
      return { url: 'https://example.com/account', title: 'Account' };
    },
    async fill() {
      return { url: 'https://example.com/account', title: 'Account' };
    },
    async extract() {
      return { content: 'Authorization: Bearer extract-token-value', truncated: false, url: 'https://example.com/account' };
    },
  };
}

function newCalls() {
  return { statuses: [], released: [], created: 0 } as {
    statuses: Array<{ sessionId: string; status: BrowserSessionStatus }>;
    released: string[];
    created: number;
  };
}

function callTool(
  gateway: ReturnType<typeof createBrowserMcpGateway>,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Response> {
  return gateway.handleHttpRequest(
    new Request('http://gateway.local/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
}

interface ToolResponse {
  result?: {
    content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    isError?: boolean;
  };
}

async function toolText(response: Response): Promise<{ text: string; isError: boolean }> {
  const body = (await response.json()) as ToolResponse;
  const first = body.result?.content?.[0];
  return { text: first?.text ?? '', isError: body.result?.isError === true };
}

describe('browser MCP gateway output redaction', () => {
  it('redacts credential shapes inside an object result and keeps the screenshot', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });

    const response = await callTool(gateway, token, 'browser_snapshot');
    const body = (await response.json()) as ToolResponse;
    const blocks = body.result?.content ?? [];
    const text = blocks.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('\n');
    const image = blocks.find((block) => block.type === 'image') as
      | { type: 'image'; data?: string; mimeType?: string }
      | undefined;
    expect(body.result?.isError === true).toBe(false);
    expect(text).not.toContain('bearer-token-value');
    expect(text).not.toContain('cookie-session-value');
    expect(text).not.toContain('json-token-value');
    expect(text).not.toContain('json-secret-value');
    expect(text).not.toContain('payload.signature');
    expect(text).not.toContain('element-name-token');
    expect(text).toContain('[redacted]');
    // A screenshot travels as a native MCP image block (never base64 inside the text JSON).
    expect(text).not.toContain('screenshotBase64');
    expect(text).not.toContain('QUJDREVGRw==');
    expect(image?.mimeType).toBe('image/jpeg');
    expect(image?.data).toBe('QUJDREVGRw==');
  });

  it('redacts a string result too', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });

    const { text } = await toolText(await callTool(gateway, token, 'browser_extract'));
    expect(text).not.toContain('extract-token-value');
    expect(text).toContain('[redacted]');
  });
});

describe('browser MCP gateway transport', () => {
  const calls = newCalls();
  const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
  const { token } = gateway.issueToken({
    actorId: 'actor-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    allowedDomains: ['example.com'],
  });

  it('answers GET with 405 so the client knows there is no server stream', async () => {
    const response = await gateway.handleHttpRequest(new Request('http://gateway.local/mcp', { method: 'GET' }));
    expect(response.status).toBe(405);
  });

  it('refuses DELETE without a valid job token', async () => {
    const anonymous = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', { method: 'DELETE' }),
    );
    expect(anonymous.status).toBe(401);

    const forged = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'DELETE',
        headers: { authorization: 'Bearer slpx.forged.sig' },
      }),
    );
    expect(forged.status).toBe(401);
  });

  it('accepts DELETE with a valid job token', async () => {
    const response = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(204);
  });
});

describe('browser MCP gateway failure handling', () => {
  it('propagates a decryption failure instead of degrading to an anonymous session', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      profileStore: {
        listProfiles: async () => [],
        getProfile: async () => null,
        upsertProfile: async () => {
          throw new Error('not used');
        },
        loadDecryptedState: async () => {
          throw new Error('browser state failed its authentication tag');
        },
        saveEncryptedState: async () => {
          throw new Error('not used');
        },
        markStatus: async () => undefined,
        deleteProfile: async () => undefined,
      },
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      profileKey: 'github',
      allowedDomains: ['example.com'],
    });

    const { text, isError } = await toolText(await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/' }));
    expect(isError).toBe(true);
    expect(text).toContain('authentication tag');
    // The point of failing loudly: no session was started with an empty login state.
    expect(calls.created).toBe(0);
  });

  it('parks the session as awaiting_human_login indefinitely and restores active on resume', async () => {
    const calls = newCalls();
    const resolved: unknown[] = [];
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      onCheckpointResolved: (...args) => {
        resolved.push(args);
      },
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });

    const pending = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);
    expect(calls.statuses.map((entry) => entry.status)).toEqual(['awaiting_human_login']);
    // No timeout: the container is not released while waiting for a human.
    expect(calls.released).not.toContain('sess-unit');
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'resumed')).toBe(true);
    const { text } = await toolText(await pending);
    expect(text).toContain('resumed');
    expect(calls.statuses.map((entry) => entry.status)).toEqual(['awaiting_human_login', 'active']);
    // Login pauses never emit checkpoint_resolved (the routes publish that themselves).
    expect(resolved).toEqual([]);
  });

  it('releases a job session by its token identity', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/' });

    await expect(gateway.releaseJobSession('ws-1', 'run-1', 'node-1', 1, 'step_finished')).resolves.toBe(true);
    expect(calls.released).toContain('sess-unit');
    // Already gone: a second release is a no-op, not a second container removal.
    await expect(gateway.releaseJobSession('ws-1', 'run-1', 'node-1', 1, 'step_finished')).resolves.toBe(false);
    // A different workspace must never reach it.
    await expect(gateway.releaseJobSession('ws-2', 'run-1', 'node-1', 1, 'step_finished')).resolves.toBe(false);
  });

  function initializeInstructions(
    gateway: ReturnType<typeof createBrowserMcpGateway>,
    token: string,
  ): Promise<string> {
    return gateway
      .handleHttpRequest(
        new Request('http://gateway.local/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
        }),
      )
      .then((response) => response.json())
      .then((body) => {
        const parsed = body as { result?: { instructions?: string } };
        return parsed.result?.instructions ?? '';
      });
  }

  it('clears plainEnvByJob when a token was issued but no browser session was ever created (R2-P2-2)', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
      plainEnv: { PLAIN_VAR: 'visible-value' },
    });
    expect(await initializeInstructions(gateway, token)).toContain('PLAIN_VAR=visible-value');
    // No browser tool call happens, so `sessions` stays empty; the release must still drop the
    // control-plane memory entry by its own job identity rather than relying on a session.
    await expect(gateway.releaseJobSession('ws-1', 'run-1', 'node-1', 1, 'step_failed')).resolves.toBe(false);
    expect(await initializeInstructions(gateway, token)).not.toContain('visible-value');
  });

  it('clears plainEnvByJob for every attempt of the node when attempt is 0 (R2-P2-2)', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const base = {
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      allowedDomains: ['example.com'],
    };
    const t1 = gateway.issueToken({ ...base, attempt: 1, plainEnv: { A: 'attempt-one' } }).token;
    const t2 = gateway.issueToken({ ...base, attempt: 2, plainEnv: { B: 'attempt-two' } }).token;
    expect(await initializeInstructions(gateway, t1)).toContain('attempt-one');
    expect(await initializeInstructions(gateway, t2)).toContain('attempt-two');
    await expect(gateway.releaseJobSession('ws-1', 'run-1', 'node-1', 0, 'aborted')).resolves.toBe(false);
    expect(await initializeInstructions(gateway, t1)).not.toContain('attempt-one');
    expect(await initializeInstructions(gateway, t2)).not.toContain('attempt-two');
  });
});

describe('abandoning a human login does not resurrect a suspended checkpoint (F-02)', () => {
  it('resolves the pending wait as aborted and never re-publishes checkpoint_waiting', async () => {
    const calls = newCalls();
    const checkpoints: unknown[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });

    const pending = callTool(gateway, token, 'request_human_login', { reason: 'login wall' });
    // Give the tool a tick to create the session and publish its waiting checkpoint.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);

    await expect(
      gateway.releaseJobSession('ws-1', 'run-1', 'node-1', 1, 'login_aborted_by_operator'),
    ).resolves.toBe(true);

    const { text } = await toolText(await pending);
    expect(text).toContain('aborted');
    expect(text).not.toContain('suspended_for_later');
    // Only the original waiting checkpoint exists — no `{ suspicious }` / `suspended: true` one.
    expect(checkpoints).toHaveLength(1);
  });
});

/**
 * Execution-log observability: every browser tool call emits a redacted start/end pair so the
 * operator can watch a browser step while it runs. The event must never carry a filled value,
 * a query string, a cookie or a screenshot — only a coarse summary and the call identity.
 */
describe('browser MCP gateway tool events', () => {
  function newToken(gateway: ReturnType<typeof createBrowserMcpGateway>): string {
    return gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 3,
      allowedDomains: ['example.com'],
    }).token;
  }

  function captureGateway(overrides: { provider?: BootstrapProvider } = {}): {
    gateway: ReturnType<typeof createBrowserMcpGateway>;
    events: Array<Record<string, unknown>>;
  } {
    const events: Array<Record<string, unknown>> = [];
    const gateway = createBrowserMcpGateway({
      provider: overrides.provider ?? fakeProvider(newCalls()),
      signingSecret: SECRET,
      onToolEvent: (event) => {
        events.push(event as unknown as Record<string, unknown>);
      },
    });
    return { gateway, events };
  }

  type BootstrapProvider = ReturnType<typeof fakeProvider>;

  it('emits a Chinese start and end for goto carrying only host+path', async () => {
    const { gateway, events } = captureGateway();

    await callTool(gateway, newToken(gateway), 'browser_goto', {
      url: 'https://example.com/account?token=super-secret-value#frag',
    });

    expect(events.map((event) => event['phase'])).toEqual(['start', 'end']);
    expect(events[0]).toMatchObject({
      tool: 'browser_goto',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 3,
      detail: '打开 example.com/account',
    });
    expect(events[1]).toMatchObject({ phase: 'end', ok: true });
    // The query string (a token) must not survive into the event.
    expect(JSON.stringify(events)).not.toContain('super-secret-value');
    expect(JSON.stringify(events)).not.toContain('frag');
  });

  it('carries the landed page URL on the navigation end event, never on start (P1-3)', async () => {
    const { gateway, events } = captureGateway();

    await callTool(gateway, newToken(gateway), 'browser_goto', {
      url: 'https://example.com/account',
    });

    // The start event has no URL (the page has not moved yet); the end carries where it landed
    // so the run-state can update its live URL for the Live Watch top bar.
    expect(events[0]).not.toHaveProperty('currentUrl');
    expect(events[1]).toMatchObject({
      phase: 'end',
      ok: true,
      currentUrl: 'https://example.com/account',
    });
  });

  it('summarises a click and a fill in Chinese without the filled value', async () => {
    const { gateway, events } = captureGateway();

    await callTool(gateway, newToken(gateway), 'browser_click', { ref: 'e1' });
    await callTool(gateway, newToken(gateway), 'browser_fill', {
      selector: '#account-field',
      value: 'hunter2-do-not-leak',
    });

    expect(events[0]?.['detail']).toBe('点击页面元素');
    expect(events[2]?.['detail']).toBe('填写页面输入框');
    expect(JSON.stringify(events)).not.toContain('hunter2-do-not-leak');
    expect(JSON.stringify(events)).not.toContain('selector:');
    expect(JSON.stringify(events)).not.toContain('ref:');
  });

  it('summarises an extract in Chinese', async () => {
    const { gateway, events } = captureGateway();
    await callTool(gateway, newToken(gateway), 'browser_extract', { mode: 'table_json' });
    expect(events[0]?.['detail']).toBe('提取表格数据');
    expect(JSON.stringify(events)).not.toContain('mode:');
    expect(JSON.stringify(events)).not.toContain('table_json');
    await callTool(gateway, newToken(gateway), 'browser_extract', { mode: 'links' });
    expect(events[2]?.['detail']).toBe('提取页面链接');
    await callTool(gateway, newToken(gateway), 'browser_extract', { mode: 'markdown' });
    expect(events[4]?.['detail']).toBe('提取网页内容');
  });

  it('emits a start before a login wait and an end after it settles', async () => {
    const { gateway, events } = captureGateway();
    const pending = callTool(gateway, newToken(gateway), 'request_human_login', { reason: '需要登录' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gateway.resolveInterruption('sess-unit', 'browser_login', 'resumed')).toBe(true);
    await pending;
    expect(events.map((event) => event['phase'])).toEqual(['start', 'end']);
    expect(events[0]?.['detail']).toBe('需要登录');
  });

  it('strips query/hash from a malformed goto URL instead of leaking it', async () => {
    const { gateway, events } = captureGateway();
    // No scheme, so `new URL` throws and the fallback runs: it must drop `?code=…`.
    await callTool(gateway, newToken(gateway), 'browser_goto', {
      url: 'example.com/path?code=leaked-auth-code#frag',
    });
    expect(events[0]?.['detail']).toBe('打开 example.com/path');
    expect(JSON.stringify(events)).not.toContain('leaked-auth-code');
    expect(JSON.stringify(events)).not.toContain('code=');
  });

  it('redacts a CDP devtools endpoint and a base64 image echoed in the reason', async () => {
    const { gateway, events } = captureGateway();
    const pending = callTool(gateway, newToken(gateway), 'request_human_login', {
      reason:
        'open ws://127.0.0.1:9222/devtools/browser/abc?token=cdp-secret then data:image/png;base64,AAAABBBBCCCC',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gateway.resolveInterruption('sess-unit', 'browser_login', 'resumed')).toBe(true);
    await pending;
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('devtools/browser/abc');
    expect(serialized).not.toContain('cdp-secret');
    expect(serialized).not.toContain('AAAABBBBCCCC');
    expect(events[0]?.['detail']).toContain('[redacted]');
  });

  it('carries a redacted short error in the end event when a tool fails', async () => {
    const provider = fakeProvider(newCalls());
    provider.goto = async () => {
      throw new Error('页面需要登录后才能访问');
    };
    const { gateway, events } = captureGateway({ provider });
    await callTool(gateway, newToken(gateway), 'browser_goto', { url: 'https://example.com/x' });

    expect(events.map((event) => event['phase'])).toEqual(['start', 'end']);
    expect(events[1]).toMatchObject({ phase: 'end', ok: false, detail: '页面需要登录后才能访问' });
  });

  it('marks an isError result as a failed end with its reason', async () => {
    const { gateway, events } = captureGateway();
    // Missing `url` is an `isError` result, not a thrown error.
    await callTool(gateway, newToken(gateway), 'browser_goto', {});
    expect(events[1]).toMatchObject({ phase: 'end', ok: false });
    expect(String(events[1]?.['detail'])).toContain('url');
  });

  it('never lets a throwing observer break the tool call', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      onToolEvent: () => {
        throw new Error('observer exploded');
      },
    });

    const { isError } = await toolText(await callTool(gateway, newToken(gateway), 'browser_snapshot'));
    expect(isError).toBe(false);
  });
});

/**
 * Issue #20: the gateway's unified pause channel, high-risk action safety net, screenshot
 * image blocks, new semantic tools and lazy site-session injection. These use a fake provider
 * so they run without Docker; the container-backed behaviour lives in the contract suite.
 */
describe('browser MCP gateway unified interruptions', () => {
  interface RichCalls {
    statuses: Array<{ sessionId: string; status: BrowserSessionStatus }>;
    released: string[];
    created: number;
    clicks: number;
    localHandler?: (request: LocalAccessRequest) => Promise<LocalAccessDecision>;
  }

  function richCalls(): RichCalls {
    return { statuses: [], released: [], created: 0, clicks: 0 };
  }

  function richProvider(calls: RichCalls): BrowserProviderPort {
    const base = fakeProvider(calls);
    return Object.assign(base, {
      setLocalAccessHandler(handler: (request: LocalAccessRequest) => Promise<LocalAccessDecision>) {
        calls.localHandler = handler;
      },
      async click() {
        calls.clicks += 1;
        return { url: 'https://example.com/account', title: 'Account' };
      },
      async describeTarget() {
        return { summary: '发布', text: '发布', tag: 'button' };
      },
      async currentUrl() {
        return 'https://example.com/account';
      },
      async scroll() {
        return {
          url: 'https://example.com/account',
          title: 'Account',
          scrollY: 400,
          scrollHeight: 2000,
          viewportHeight: 800,
        };
      },
      async pressKey() {
        return { url: 'https://example.com/account', title: 'Account' };
      },
      async waitFor() {
        return { url: 'https://example.com/account', title: 'Account', ok: true, waitedMs: 5 };
      },
      async back() {
        return { url: 'https://example.com/account', title: 'Account' };
      },
      async forward() {
        return { url: 'https://example.com/account', title: 'Account' };
      },
      async hover() {
        return { url: 'https://example.com/account', title: 'Account' };
      },
      async select() {
        return { url: 'https://example.com/account', title: 'Account', selected: ['red'] };
      },
      async tabs() {
        return [{ tabId: 't1', url: 'https://example.com/account', title: 'Account', active: true }];
      },
      async switchTab() {
        return { url: 'https://example.com/account', title: 'Account' };
      },
      async screenshot() {
        return {
          metadata: {
            url: 'https://example.com/account',
            title: 'Account',
            viewport: { width: 1280, height: 800 },
            scroll: { x: 0, y: 0 },
            fullPage: false,
            mimeType: 'image/jpeg',
          },
          base64: 'RAW-SCREENSHOT-BYTES',
        };
      },
    });
  }

  function newToken(gateway: ReturnType<typeof createBrowserMcpGateway>): string {
    return gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: [],
    }).token;
  }

  it('routes a provider local-access request through the unified channel and resolves allow_once', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/' });
    expect(typeof calls.localHandler).toBe('function');

    const decision = calls.localHandler!({
      sessionId: 'sess-unit',
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      url: 'http://localhost:3000/page',
      origin: 'http://localhost:3000',
      host: 'localhost',
      port: 3000,
      protocol: 'http:',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      checkpointKind: 'local_network_access',
      browserSessionId: 'sess-unit',
      origin: 'http://localhost:3000',
      host: 'localhost',
      port: 3000,
      protocol: 'http:',
    });
    const checkpointId = checkpoints[0]?.checkpointId;
    expect(typeof checkpointId).toBe('string');
    expect(gateway.resolveInterruption('sess-unit', checkpointId, 'allow_once')).toBe(true);
    await expect(decision).resolves.toBe('allow_once');
    // A resolved interruption restores the session to active.
    expect(calls.statuses.map((entry) => entry.status)).toEqual(['awaiting_human_login', 'active']);
  });

  it('denies local access when the operator denies, without destroying the session', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/' });
    const decision = calls.localHandler!({
      sessionId: 'sess-unit',
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      url: 'http://localhost:3000/page',
      origin: 'http://localhost:3000',
      host: 'localhost',
      port: 3000,
      protocol: 'http:',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ checkpointKind: 'local_network_access' });
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'deny')).toBe(true);
    await expect(decision).resolves.toBe('deny');
    expect(calls.released).not.toContain('sess-unit');
    // The session was parked and restored, never torn down.
    expect(calls.statuses.map((entry) => entry.status)).toEqual(['awaiting_human_login', 'active']);
  });

  it('cancels a local-access wait on abort without suspending or releasing the session', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const resolved: Array<{ checkpointId: string; kind: string; decision: string }> = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      onCheckpointResolved: (checkpointId, checkpointKind, decision) => {
        resolved.push({ checkpointId, kind: checkpointKind, decision });
      },
    });
    const token = newToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/' });
    const controller = new AbortController();
    const decision = calls.localHandler!({
      sessionId: 'sess-unit',
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      url: 'http://localhost:3000/page',
      origin: 'http://localhost:3000',
      host: 'localhost',
      port: 3000,
      protocol: 'http:',
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);
    controller.abort();
    await expect(decision).resolves.toBe('deny');
    expect(checkpoints).toHaveLength(1);
    expect(calls.released).not.toContain('sess-unit');
    // The pending checkpoint was removed, so a late decision finds nothing.
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'allow_once')).toBe(false);
    expect(resolved).toEqual([
      { checkpointId: checkpoints[0]?.checkpointId, kind: 'local_network_access', decision: 'deny' },
    ]);
  });

  it('cancels a sensitive_action wait when the operator cancels, without destroying the session', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    const pending = callTool(gateway, token, 'request_sensitive_action', {
      reason: '准备支付',
      action: '点击「确认支付」',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'cancel')).toBe(true);
    const result = await toolText(await pending);
    expect(result.text).toContain('denied');
    expect(calls.released).not.toContain('sess-unit');
  });

  it('keeps concurrent interruptions of different kinds apart and resolves each by id/kind', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);

    const loginPending = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints[0]).toMatchObject({ checkpointKind: 'browser_login', reason: '需要登录' });

    const localPending = calls.localHandler!({
      sessionId: 'sess-unit',
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      url: 'http://localhost:3000/page',
      origin: 'http://localhost:3000',
      host: 'localhost',
      port: 3000,
      protocol: 'http:',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[1]).toMatchObject({ checkpointKind: 'local_network_access' });
    // Different checkpoint ids: the two pauses do not collide.
    expect(checkpoints[0]?.checkpointId).not.toBe(checkpoints[1]?.checkpointId);

    expect(gateway.resolveInterruption('sess-unit', 'local_network_access', 'deny')).toBe(true);
    await expect(localPending).resolves.toBe('deny');
    // The login pause is still pending and resolves by its checkpoint id.
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'resumed', { currentUrl: 'https://example.com/after' })).toBe(true);
    const loginResult = await toolText(await loginPending);
    expect(loginResult.text).toContain('resumed');
    expect(loginResult.text).toContain('https://example.com/after');
    // An unknown checkpoint id resolves nothing.
    expect(gateway.resolveInterruption('sess-unit', 'missing-id', 'resumed')).toBe(false);
  });

  it('pauses a keyword click for sensitive_action confirmation and cancels without clicking', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    const pending = callTool(gateway, token, 'browser_click', { selector: '#publish' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      checkpointKind: 'sensitive_action',
      elementSummary: '发布',
      targetSite: 'example.com',
    });
    expect(calls.clicks).toBe(0);
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'cancel')).toBe(true);
    const result = await toolText(await pending);
    expect(result.text).toContain('denied');
    expect(calls.clicks).toBe(0);
  });

  it('approves a keyword click once resolved and proceeds with the click', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    const pending = callTool(gateway, token, 'browser_click', { selector: '#publish' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'approve')).toBe(true);
    const result = await toolText(await pending);
    expect(result.isError).toBe(false);
    expect(calls.clicks).toBe(1);
  });

  it('pauses browser_fill(pressEnter) when the field hits a sensitive keyword', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    const pending = callTool(gateway, token, 'browser_fill', {
      selector: '#message',
      value: 'hello',
      pressEnter: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ checkpointKind: 'sensitive_action' });
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'cancel')).toBe(true);
    const result = await toolText(await pending);
    expect(result.text).toContain('denied');
  });

  it('does not re-prompt after an explicit request_sensitive_action approval', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    const request = callTool(gateway, token, 'request_sensitive_action', {
      reason: '准备发布内容',
      action: '点击「发布」按钮',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints[0]).toMatchObject({
      checkpointKind: 'sensitive_action',
      action: '点击「发布」按钮',
      intent: '准备发布内容',
    });
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'approve')).toBe(true);
    const approved = await toolText(await request);
    expect(approved.text).toContain('approved');

    // The following click on the same keyword must proceed without a second checkpoint.
    const click = await toolText(await callTool(gateway, token, 'browser_click', { selector: '#publish' }));
    expect(click.isError).toBe(false);
    expect(checkpoints).toHaveLength(1);
    expect(calls.clicks).toBe(1);
  });

  it('blocks a Playwright-only selector whose element description fails to resolve (P0-3)', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = Object.assign(richProvider(calls), {
      async describeTarget() {
        throw new Error('locator evaluation failed');
      },
    });
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    const pending = callTool(gateway, token, 'browser_click', { selector: 'text=立即支付' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ checkpointKind: 'sensitive_action' });
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'cancel')).toBe(true);
    const result = await toolText(await pending);
    expect(result.text).toContain('denied');
    expect(calls.clicks).toBe(0);
  });

  it('blocks a keyword selector even when the provider has no describeTarget capability', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = fakeProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    const pending = callTool(gateway, token, 'browser_click', { selector: 'button:has-text("删除")' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ checkpointKind: 'sensitive_action' });
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'cancel')).toBe(true);
    await pending;
  });

  it('returns denied from request_sensitive_action when the operator cancels', async () => {
    const calls = richCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const provider = richProvider(calls);
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = newToken(gateway);
    const pending = callTool(gateway, token, 'request_sensitive_action', {
      reason: '准备支付',
      action: '点击「确认支付」',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gateway.resolveInterruption('sess-unit', checkpoints[0]?.checkpointId, 'cancel')).toBe(true);
    const result = await toolText(await pending);
    expect(result.text).toContain('denied');
  });
});

describe('browser MCP gateway Issue #20 tools, image blocks and lazy site injection', () => {
  interface ToolCalls {
    statuses: Array<{ sessionId: string; status: BrowserSessionStatus }>;
    released: string[];
    created: number;
    injected: string[];
    injectedTargets: string[];
  }

  function toolCalls(): ToolCalls {
    return { statuses: [], released: [], created: 0, injected: [], injectedTargets: [] };
  }

  function toolProvider(calls: ToolCalls): BrowserProviderPort {
    const base = fakeProvider(calls);
    return Object.assign(base, {
      async injectState(
        _sessionId: string,
        state: SerializedBrowserState,
        options?: { targetUrl?: string },
      ) {
        calls.injected.push(state.capturedAt);
        calls.injectedTargets.push(options?.targetUrl ?? '');
      },
      async snapshot() {
        return {
          ...SNAPSHOT,
          tabs: [{ tabId: 't1', url: 'https://example.com/account', title: 'Account', active: true }],
          frames: [{ path: 'https://example.com/frame', url: 'https://example.com/frame', title: 'Frame', text: 'FRAME TEXT' }],
        };
      },
      async scroll() {
        return { url: 'https://example.com/account', title: 'Account', scrollY: 800, scrollHeight: 3000, viewportHeight: 800 };
      },
      async pressKey() {
        return { url: 'https://example.com/account', title: 'Account' };
      },
      async waitFor() {
        return { url: 'https://example.com/account', title: 'Account', ok: true, waitedMs: 12 };
      },
      async back() {
        return { url: 'https://example.com/prev', title: 'Prev' };
      },
      async forward() {
        return { url: 'https://example.com/next', title: 'Next' };
      },
      async hover() {
        return { url: 'https://example.com/account', title: 'Account' };
      },
      async select() {
        return { url: 'https://example.com/account', title: 'Account', selected: ['blue'] };
      },
      async tabs() {
        return [
          { tabId: 't1', url: 'https://example.com/account', title: 'Account', active: true },
          { tabId: 't2', url: 'https://example.com/popup', title: 'Popup', active: false },
        ];
      },
      async switchTab() {
        return { url: 'https://example.com/popup', title: 'Popup' };
      },
      async screenshot() {
        return {
          metadata: {
            url: 'https://example.com/account',
            title: 'Account',
            viewport: { width: 1280, height: 800 },
            scroll: { x: 0, y: 120 },
            fullPage: false,
            mimeType: 'image/jpeg',
          },
          base64: 'RAW-SCREENSHOT-BYTES',
        };
      },
      async click() {
        return {
          url: 'https://example.com/account',
          title: 'Account',
          newTab: { tabId: 't2', url: 'https://example.com/popup', title: 'Popup' },
        };
      },
    });
  }

  function tokenFor(gateway: ReturnType<typeof createBrowserMcpGateway>, extra: Record<string, unknown> = {}): string {
    return gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: [],
      ...extra,
    }).token;
  }

  it('emits Chinese execution-log summaries for every new tool', async () => {
    const events: Array<Record<string, unknown>> = [];
    const gateway = createBrowserMcpGateway({
      provider: toolProvider(toolCalls()),
      signingSecret: SECRET,
      onToolEvent: (event) => {
        events.push(event as unknown as Record<string, unknown>);
      },
    });
    const token = tokenFor(gateway);
    await callTool(gateway, token, 'browser_scroll', { direction: 'bottom' });
    await callTool(gateway, token, 'browser_press_key', { key: 'Enter' });
    await callTool(gateway, token, 'browser_wait', { mode: 'text', value: '完成' });
    await callTool(gateway, token, 'browser_back');
    await callTool(gateway, token, 'browser_forward');
    await callTool(gateway, token, 'browser_hover', { ref: 'e3' });
    await callTool(gateway, token, 'browser_select', { ref: 'e4', values: ['blue'] });
    await callTool(gateway, token, 'browser_tabs');
    await callTool(gateway, token, 'browser_switch_tab', { tabId: 't2' });
    await callTool(gateway, token, 'browser_screenshot');
    const sensitivePending = callTool(gateway, token, 'request_sensitive_action', {
      reason: '准备发布',
      action: '点击「发布」',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    gateway.resolveInterruption('sess-unit', 'sensitive_action', 'cancel');
    await sensitivePending;
    await callTool(gateway, token, 'browser_snapshot');
    const details = events.filter((event) => event['phase'] === 'start').map((event) => event['detail']);
    expect(details).toEqual([
      '滚动到页面底部',
      '按下按键 Enter',
      '等待页面出现指定文本',
      '后退到上一页',
      '前进到下一页',
      '悬停页面元素',
      '选择下拉选项',
      '查看标签页',
      '切换标签页 t2',
      '查看页面截图',
      '请求确认高危操作：点击「发布」',
      '读取页面快照',
    ]);
    expect(JSON.stringify(events)).not.toContain('RAW-SCREENSHOT-BYTES');
  });

  it('returns screenshot results as a native [text, image] block pair', async () => {
    const gateway = createBrowserMcpGateway({
      provider: toolProvider(toolCalls()),
      signingSecret: SECRET,
    });
    const token = tokenFor(gateway);
    const response = await callTool(gateway, token, 'browser_screenshot', { fullPage: false });
    const body = (await response.json()) as ToolResponse;
    const blocks = body.result?.content ?? [];
    expect(blocks.map((block) => block.type)).toEqual(['text', 'image']);
    expect(blocks[0]?.text).toContain('"mimeType":"image/jpeg"');
    expect(blocks[0]?.text).not.toContain('RAW-SCREENSHOT-BYTES');
    expect(blocks[1]).toMatchObject({ type: 'image', data: 'RAW-SCREENSHOT-BYTES', mimeType: 'image/jpeg' });
  });

  it('reports a newly opened tab from browser_click with a Chinese notice', async () => {
    const gateway = createBrowserMcpGateway({
      provider: toolProvider(toolCalls()),
      signingSecret: SECRET,
    });
    const token = tokenFor(gateway);
    const { text } = await toolText(await callTool(gateway, token, 'browser_click', { selector: '#open' }));
    const payload = JSON.parse(text) as { newTab?: { tabId: string; url: string; title: string }; notice?: string };
    expect(payload.newTab).toEqual({ tabId: 't2', url: 'https://example.com/popup', title: 'Popup' });
    expect(payload.notice).toContain('新标签页');
  });

  it('lazily resolves and injects a site session once per domain for anonymous sessions', async () => {
    const calls = toolCalls();
    const resolvedFor: string[] = [];
    const gateway = createBrowserMcpGateway({
      provider: toolProvider(calls),
      signingSecret: SECRET,
      resolveSiteSession: async ({ registrableDomain }) => {
        resolvedFor.push(registrableDomain);
        if (registrableDomain !== 'example.com') return null;
        return {
          profileKey: 'auto.example.com',
          state: {
            schemaVersion: 1,
            storageState: { cookies: [], origins: [] },
            sessionStorageByOrigin: {},
            capturedAt: 'injected-at',
          },
        };
      },
    });
    const token = tokenFor(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://www.example.com/a' });
    await callTool(gateway, token, 'browser_goto', { url: 'https://shop.example.com/b' });
    await callTool(gateway, token, 'browser_goto', { url: 'https://other.org/' });
    expect(resolvedFor).toEqual(['example.com', 'other.org']);
    expect(calls.injected).toEqual(['injected-at']);
  });

  it('fails the navigation loudly when the site-session resolver throws (no anonymous fallback)', async () => {
    const calls = toolCalls();
    let gotoCalls = 0;
    const provider = Object.assign(toolProvider(calls), {
      async goto() {
        gotoCalls += 1;
        return { url: 'https://www.example.com/a', title: 'Example' };
      },
    });
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      resolveSiteSession: async () => {
        throw new Error('browser state failed its authentication tag');
      },
    });
    const token = tokenFor(gateway);
    const { text, isError } = await toolText(
      await callTool(gateway, token, 'browser_goto', { url: 'https://www.example.com/a' }),
    );
    expect(isError).toBe(true);
    expect(text).toContain('读取已记住的网站会话失败');
    expect(text).toContain('authentication tag');
    // The navigation never ran anonymously.
    expect(gotoCalls).toBe(0);
  });

  it('skips lazy site resolution when the token is bound to an explicit profile', async () => {
    const calls = toolCalls();
    let resolverCalls = 0;
    const gateway = createBrowserMcpGateway({
      provider: toolProvider(calls),
      signingSecret: SECRET,
      resolveSiteSession: async () => {
        resolverCalls += 1;
        return null;
      },
    });
    const token = tokenFor(gateway, { profileKey: 'github' });
    await callTool(gateway, token, 'browser_goto', { url: 'https://www.example.com/a' });
    expect(resolverCalls).toBe(0);
    expect(calls.injected).toEqual([]);
  });

  it('treats an implicit auto.<domain> claim as anonymous: no profile binding, per-domain lazy injection', async () => {
    const calls = toolCalls();
    const createParams: Array<Record<string, unknown>> = [];
    let loadCalls = 0;
    const base = toolProvider(calls);
    const provider = Object.assign(base, {
      async createSession(params: Record<string, unknown>) {
        calls.created += 1;
        createParams.push(params);
        return handleFor(params as { workspaceId: string; ownerActorId: string });
      },
    });
    const resolvedFor: string[] = [];
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      profileStore: {
        listProfiles: async () => [],
        getProfile: async () => null,
        upsertProfile: async () => {
          throw new Error('not used');
        },
        loadDecryptedState: async () => {
          loadCalls += 1;
          return null;
        },
        saveEncryptedState: async () => {
          throw new Error('not used');
        },
        markStatus: async () => undefined,
        deleteProfile: async () => undefined,
      },
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      resolveSiteSession: async ({ registrableDomain, url }) => {
        resolvedFor.push(registrableDomain);
        return {
          profileKey: `auto.${registrableDomain}`,
          state: {
            schemaVersion: 1,
            storageState: { cookies: [], origins: [] },
            sessionStorageByOrigin: {},
            capturedAt: `${registrableDomain}:${url}`,
          },
        };
      },
    });
    const token = tokenFor(gateway, { profileKey: 'auto.example.com' });
    await callTool(gateway, token, 'browser_goto', { url: 'https://www.example.com/a' });
    await callTool(gateway, token, 'browser_goto', { url: 'https://other.org/b' });
    // An implicit auto.<domain> key never binds the context to a profile...
    expect(loadCalls).toBe(0);
    expect(createParams[0]?.['profileId']).toBeUndefined();
    expect(createParams[0]?.['initialState']).toBeUndefined();
    // ...instead every navigation target domain is resolved and injected independently.
    expect(resolvedFor).toEqual(['example.com', 'other.org']);
    expect(calls.injectedTargets).toEqual([
      'https://www.example.com/a',
      'https://other.org/b',
    ]);
    // A login checkpoint on the anonymous session carries no profileKey (server derives it
    // from the current page's registrable domain, never auto.<A>).
    const login = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkpoints.at(-1)).toMatchObject({ checkpointKind: 'browser_login' });
    expect((checkpoints.at(-1) as { profileKey?: string }).profileKey).toBeUndefined();
    gateway.resolveInterruption('sess-unit', checkpoints.at(-1)?.checkpointId, 'resumed');
    await login;
  });

  it('honours an explicit profileBinding flag even for a non-auto key', async () => {
    const calls = toolCalls();
    let resolverCalls = 0;
    const gateway = createBrowserMcpGateway({
      provider: toolProvider(calls),
      signingSecret: SECRET,
      resolveSiteSession: async () => {
        resolverCalls += 1;
        return null;
      },
    });
    const token = tokenFor(gateway, { profileKey: 'github', profileBinding: 'implicit' });
    await callTool(gateway, token, 'browser_goto', { url: 'https://www.example.com/a' });
    expect(resolverCalls).toBe(1);
  });
});

/**
 * P0-1/P0-2: serialized state scoping is the core of cross-site credential isolation.
 */
describe('browser state scoping (P0-1/P0-2)', () => {
  function mixedState(): SerializedBrowserState {
    return {
      schemaVersion: 1,
      storageState: {
        cookies: [
          { name: 'a_sid', value: 'a', domain: '.a.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
          { name: 'b_sid', value: 'b', domain: 'b.other.org', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
          { name: 'other', value: 'c', domain: '.third.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
        ],
        origins: [
          {
            origin: 'https://a.example.com',
            localStorage: [{ name: 'a_ls', value: '1' }],
            indexedDB: [{ name: 'a_db', version: 1, stores: [] }],
          },
          {
            origin: 'https://b.other.org',
            localStorage: [{ name: 'b_ls', value: '2' }],
            indexedDB: [{ name: 'b_db', version: 1, stores: [] }],
          },
        ],
      },
      sessionStorageByOrigin: {
        'https://a.example.com': { a_ss: '1' },
        'https://b.other.org': { b_ss: '2' },
      },
      capturedAt: 'now',
    };
  }

  it('keeps only the target site across cookies, localStorage, IndexedDB and sessionStorage', () => {
    const filtered = filterBrowserStateForScope(mixedState(), {
      targetUrl: 'https://www.b.other.org/login',
    });
    expect(filtered.storageState.cookies.map((cookie) => cookie['name'])).toEqual(['b_sid']);
    expect(filtered.storageState.origins.map((origin) => origin.origin)).toEqual([
      'https://b.other.org',
    ]);
    expect(filtered.storageState.origins[0]?.indexedDB).toHaveLength(1);
    expect(filtered.sessionStorageByOrigin).toEqual({ 'https://b.other.org': { b_ss: '2' } });
  });

  it('keeps only allowedDomains when an explicit profile scope is given', () => {
    const filtered = filterBrowserStateForScope(mixedState(), {
      allowedDomains: ['a.example.com', '*.a.example.com'],
      targetUrl: 'https://www.b.other.org/login',
    });
    expect(filtered.storageState.cookies.map((cookie) => cookie['name'])).toEqual(['a_sid']);
    expect(filtered.storageState.origins.map((origin) => origin.origin)).toEqual([
      'https://a.example.com',
    ]);
    expect(filtered.sessionStorageByOrigin).toEqual({ 'https://a.example.com': { a_ss: '1' } });
  });

  it('returns an empty state when no scope can be resolved (fail closed)', () => {
    const filtered = filterBrowserStateForScope(mixedState(), { targetUrl: 'http://localhost:3000/' });
    expect(filtered.storageState.cookies).toEqual([]);
    expect(filtered.storageState.origins).toEqual([]);
    expect(filtered.sessionStorageByOrigin).toEqual({});
  });
});

/**
 * P1-2: single classification helper behaviour against the new core contract.
 */
describe('browser target classification (P1-2)', () => {
  it('does not hard-block a public host on an infrastructure port', () => {
    expect(
      classifyBrowserTarget({ url: 'https://example.com:3000/a', portBlacklist: [3000] }),
    ).toBe('public');
    expect(
      classifyBrowserTarget({ url: 'https://shop.example.com:9222/a', portBlacklist: [9222] }),
    ).toBe('public');
  });

  it('hard-blocks an infrastructure port on an internal or host-interface IP', () => {
    expect(
      classifyBrowserTarget({ url: 'http://192.168.1.5:3099/api', portBlacklist: [3099] }),
    ).toBe('hard_block');
    expect(
      classifyBrowserTarget({
        url: 'http://203.0.113.10:5432/',
        portBlacklist: [5432],
        hostInterfaceIps: ['203.0.113.10'],
      }),
    ).toBe('hard_block');
    // A non-infrastructure port on the host's own interface IP is a grantable local target.
    expect(
      classifyBrowserTarget({
        url: 'http://203.0.113.10:8080/',
        portBlacklist: [5432],
        hostInterfaceIps: ['203.0.113.10'],
      }),
    ).toBe('local_private');
  });

  it('promotes host-interface and local targets to hard_block in cloud mode', () => {
    expect(
      classifyBrowserTarget({
        url: 'http://203.0.113.10:8080/',
        mode: 'cloud',
        hostInterfaceIps: ['203.0.113.10'],
      }),
    ).toBe('hard_block');
    expect(classifyBrowserTarget({ url: 'http://localhost:3000/', mode: 'cloud' })).toBe('hard_block');
  });
});

/**
 * Issue #23 WP2 (decision 3): `browser_scroll` must return real change signals so the
 * harness's result-state guard can tell "the list grew" from "the page is dead". A scroll
 * that only moved the viewport used to be indistinguishable from a stuck one.
 */
describe('browser_scroll real change signal', () => {
  it('surfaces scrollY, scrollHeight, viewportHeight, contentChanged and visibleSummary', async () => {
    const calls = newCalls();
    const base = fakeProvider(calls) as unknown as Record<string, unknown>;
    const provider = {
      ...base,
      async scroll() {
        return {
          url: 'https://example.com/list',
          title: 'List',
          scrollY: 1600,
          scrollHeight: 8000,
          viewportHeight: 800,
          contentChanged: true,
          visibleSummary: 'item 21 item 22 item 23',
        };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });

    const { text, isError } = await toolText(
      await callTool(gateway, token, 'browser_scroll', { direction: 'down' }),
    );
    expect(isError).toBe(false);
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload.scrollY).toBe(1600);
    expect(payload.scrollHeight).toBe(8000);
    expect(payload.viewportHeight).toBe(800);
    expect(payload.contentChanged).toBe(true);
    expect(payload.visibleSummary).toBe('item 21 item 22 item 23');
  });
});

/**
 * The `end` tool event drives the Live Watch backend action summary. A scroll must say what
 * actually happened (real displacement / unmoved / at boundary / selector miss), never echo
 * the static "向下滚动页面" as if it succeeded.
 */
describe('browser_scroll end action summary', () => {
  function setup(scrollResult: Record<string, unknown>) {
    const calls = newCalls();
    const base = fakeProvider(calls) as unknown as Record<string, unknown>;
    const events: Array<Record<string, unknown>> = [];
    const provider = {
      ...base,
      async scroll() {
        return scrollResult;
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onToolEvent: (event) => {
        events.push(event as unknown as Record<string, unknown>);
      },
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });
    return { gateway, token, events };
  }

  it('keeps interrupted displacement and pairs concurrent calls with the same RPC id', async () => {
    const { gateway, token, events } = setup({
      status: 'not_scrollable', reason: 'target_detached', moved: true, delta: 200,
    });
    await Promise.all(['down', 'up'].map((direction) =>
      callTool(gateway, token, 'browser_scroll', { direction })));
    const ends = events.filter((event) => event.phase === 'end');
    expect(new Set(ends.map((event) => event.toolCallId)).size).toBe(2);
    for (const end of ends) expect(end.detail).toMatch(/位移 200px.*脱离/u);
  });

  it('reports the real displacement when the scroll moved', async () => {
    const { gateway, token, events } = setup({
      url: 'https://example.com/list',
      title: 'List',
      scrollY: 1800,
      scrollHeight: 6000,
      viewportHeight: 800,
      contentChanged: true,
      visibleSummary: 'items',
      moved: true,
      delta: 600,
      before: 1200,
      after: 1800,
      atTop: false,
      atBottom: false,
      status: 'ok',
      target: { kind: 'element', label: 'div#comments', nested: false },
      remaining: 3400,
    });
    await callTool(gateway, token, 'browser_scroll', { direction: 'down' });
    const end = events.find((event) => event['phase'] === 'end' && event['tool'] === 'browser_scroll');
    expect(String(end?.['detail'])).toContain('位移');
    expect(String(end?.['detail'])).toContain('600');
  });

  it('states a zero-displacement boundary instead of a fake success', async () => {
    const { gateway, token, events } = setup({
      url: 'https://example.com/list',
      title: 'List',
      scrollY: 1600,
      scrollHeight: 2000,
      viewportHeight: 400,
      contentChanged: false,
      visibleSummary: 'items',
      moved: false,
      delta: 0,
      before: 1600,
      after: 1600,
      atTop: false,
      atBottom: true,
      status: 'already_at_boundary',
      remaining: 0,
      message: '已到可滚动内容的底部，没有更多内容可向下滚动（already_at_boundary）。',
    });
    await callTool(gateway, token, 'browser_scroll', { direction: 'down' });
    const end = events.find((event) => event['phase'] === 'end' && event['tool'] === 'browser_scroll');
    expect(String(end?.['detail'])).toContain('边界');
    expect(String(end?.['detail'])).not.toContain('实际位移');
  });
});

describe('browser_fill structured quick-fail (P2-4)', () => {
  it('returns {status,reason,nextStep} when fill fails instead of throwing a bare error', async () => {
    const calls = newCalls();
    const base = fakeProvider(calls) as unknown as Record<string, unknown>;
    const provider = {
      ...base,
      async fill() {
        throw new Error('未找到目标元素，请重新获取页面快照');
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });

    const { text, isError } = await toolText(
      await callTool(gateway, token, 'browser_fill', { ref: 'g1:secret-ref', value: 'hello' }),
    );
    expect(isError).toBe(true);
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload.status).toBe('failed');
    expect(payload.reason).toBe('not_actionable');
    expect(typeof payload.nextStep).toBe('string');
    // The failing result echoes a Chinese diagnosis, never the raw ref.
    expect(text).not.toContain('g1:secret-ref');
  });
});

describe('browser_click_at fail-closed when describePoint cannot resolve (P0-1)', () => {
  function coordinateProvider(describePoint: () => Promise<{ summary: string; text: string; tag: string }>) {
    const calls = newCalls();
    const base = fakeProvider(calls) as unknown as Record<string, unknown>;
    const state = { clicked: 0 };
    const checkpoints: Array<{ checkpointKind: string }> = [];
    const provider = {
      ...base,
      describePoint,
      async clickAt() {
        state.clicked += 1;
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint as unknown as { checkpointKind: string });
      },
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
      supportsVision: 'true',
    });
    return { gateway, token, state, checkpoints };
  }

  async function resolveSensitive(
    gateway: ReturnType<typeof createBrowserMcpGateway>,
    token: string,
    args: Record<string, unknown>,
    checkpoints: Array<{ checkpointKind: string }>,
  ): Promise<void> {
    const pending = callTool(gateway, token, 'browser_click_at', args);
    const deadline = Date.now() + 2_000;
    while (checkpoints.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(checkpoints.some((entry) => entry.checkpointKind === 'sensitive_action')).toBe(true);
    expect(gateway.resolveInterruption('sess-unit', 'sensitive_action', 'cancel')).toBe(true);
    await pending;
  }

  it('forces a sensitive_action confirmation when describePoint throws', async () => {
    const { gateway, token, state, checkpoints } = coordinateProvider(async () => {
      throw new Error('describePoint boom');
    });
    await resolveSensitive(gateway, token, { x: 0.5, y: 0.5 }, checkpoints);
    expect(state.clicked).toBe(0);
  });

  it('forces a sensitive_action confirmation when describePoint returns an empty description', async () => {
    const { gateway, token, state, checkpoints } = coordinateProvider(async () => ({
      summary: '',
      text: '',
      tag: '',
    }));
    await resolveSensitive(gateway, token, { x: 0.4, y: 0.6 }, checkpoints);
    expect(state.clicked).toBe(0);
  });
});

describe('browser MCP gateway Issue #30 L1/L2 progressive disclosure', () => {
  const calls = newCalls();
  const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
  const { token } = gateway.issueToken({
    actorId: 'actor-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    allowedDomains: ['example.com'],
  });

  it('returns initialize.instructions within 4096 UTF-8 bytes with a self-contained first 512 chars', async () => {
    const response = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
    );
    const body = (await response.json()) as { result?: { instructions?: string } };
    const instructions = body.result?.instructions;
    expect(typeof instructions).toBe('string');
    const text = instructions ?? '';
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4096);
    const first512 = text.slice(0, 512);
    // Identity, default public browsing, snapshot-first, list-page direct extraction/citation,
    // no detail-page crawl, human-login and high-risk handoff are all in the first 512 chars.
    expect(first512).toContain('browser_snapshot');
    expect(first512).toContain('公开网站');
    expect(first512).toContain('列表页');
    expect(first512).toContain('详情页');
    expect(first512).toContain('抽查 1 条');
    expect(first512).toContain('request_human_login');
    expect(first512).toContain('request_sensitive_action');
    // Issue #32: conditional-wait guidance is appended later and stays concise.
    expect(text).toContain('browser_wait');
    expect(text).toContain('networkidle');
    expect(text).toContain("mode:'selector'");
    expect(text).toContain("mode:'timeout'");
  });

  it('publishes annotations on all 19 tools and the cards enum on browser_extract', async () => {
    const response = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      }),
    );
    const body = (await response.json()) as {
      result?: {
        tools?: Array<{
          name: string;
          description?: string;
          inputSchema?: { properties?: Record<string, { enum?: string[]; description?: string }> };
          annotations?: Record<string, unknown>;
        }>;
      };
    };
    const tools = body.result?.tools ?? [];
    expect(tools).toHaveLength(19);
    for (const tool of tools) {
      expect(tool.annotations, `${tool.name} annotations`).toBeTruthy();
      expect(typeof tool.annotations?.['readOnlyHint']).toBe('boolean');
      expect(typeof tool.annotations?.['destructiveHint']).toBe('boolean');
      expect(typeof tool.annotations?.['openWorldHint']).toBe('boolean');
    }
    const extract = tools.find((tool) => tool.name === 'browser_extract');
    expect(extract?.inputSchema?.properties?.['mode']?.enum).toContain('cards');
    expect(extract?.description).toContain('cards');
    // Issue #32: selector description advertises CSS or Playwright selectors.
    expect(extract?.inputSchema?.properties?.['selector']?.description).toContain('Playwright');
    const snapshot = tools.find((tool) => tool.name === 'browser_snapshot');
    expect(snapshot?.description).toContain('structured');
    expect(snapshot?.inputSchema?.properties?.['mode']?.description).toBeTruthy();
  });
});

describe('browser MCP gateway Issue #30 extract cards', () => {
  it('passes mode:cards through, redacts credentials and summarises it in Chinese', async () => {
    const calls = newCalls();
    const events: Array<Record<string, unknown>> = [];
    const provider = fakeProvider(calls);
    const seenModes: string[] = [];
    provider.extract = async (params) => {
      seenModes.push(params.mode);
      return {
        content: JSON.stringify([
          {
            title: '作品一',
            text: 'Authorization: Bearer card-token-value',
            metrics: [{ label: '点赞', labelSource: 'aria-label', value: '5883', paired: true }],
            groupBy: 'semantic',
          },
        ]),
        truncated: false,
        url: 'https://example.com/cards',
      };
    };
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onToolEvent: (event) => {
        events.push(event as unknown as Record<string, unknown>);
      },
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });
    const { text, isError } = await toolText(await callTool(gateway, token, 'browser_extract', { mode: 'cards' }));
    expect(isError).toBe(false);
    expect(seenModes).toEqual(['cards']);
    expect(text).toContain('作品一');
    expect(text).toContain('点赞');
    expect(text).not.toContain('card-token-value');
    expect(text).toContain('[redacted]');
    expect(events[0]?.['detail']).toBe('提取卡片列表');
  });
});

describe('browser MCP gateway Issue #30 token active-job renewal', () => {
  function expiredToken(gateway: ReturnType<typeof createBrowserMcpGateway>): string {
    return gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-active',
      nodeId: 'node-1',
      attempt: 2,
      allowedDomains: [],
      ttlSec: -5,
    }).token;
  }

  function freshToken(gateway: ReturnType<typeof createBrowserMcpGateway>): string {
    return gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-active',
      nodeId: 'node-1',
      attempt: 2,
      allowedDomains: [],
      ttlSec: 600,
    }).token;
  }

  async function ping(gateway: ReturnType<typeof createBrowserMcpGateway>, token: string): Promise<Response> {
    return gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    );
  }

  it('accepts an expired token while its job is active and rejects an inactive job', async () => {
    const calls = newCalls();
    const checked: Array<{ runId: string; nodeId: string; attempt: number }> = [];
    const activeGateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      isJobActive: async (claims) => {
        checked.push(claims);
        return true;
      },
    });
    const accepted = await ping(activeGateway, expiredToken(activeGateway));
    expect(accepted.status).toBe(200);
    expect(checked).toEqual([{ runId: 'run-active', nodeId: 'node-1', attempt: 2 }]);

    const inactiveGateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      isJobActive: async () => false,
    });
    expect((await ping(inactiveGateway, expiredToken(inactiveGateway))).status).toBe(401);

    // Fail closed when the active-job check throws.
    const throwingGateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      isJobActive: async () => {
        throw new Error('db down');
      },
    });
    expect((await ping(throwingGateway, expiredToken(throwingGateway))).status).toBe(401);

    // Without the option, an expired token is still rejected.
    const strictGateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    expect((await ping(strictGateway, expiredToken(strictGateway))).status).toBe(401);
  });

  it('checks isJobActive even inside the unexpired TTL window (immediate revocation)', async () => {
    const calls = newCalls();
    let active = true;
    const checks: Array<{ runId: string; nodeId: string; attempt: number }> = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      isJobActive: async (claims) => {
        checks.push(claims);
        return active;
      },
    });
    // Fresh (unexpired) token: active job passes and the authority was consulted.
    expect((await ping(gateway, freshToken(gateway))).status).toBe(200);
    expect(checks).toHaveLength(1);
    // Same fresh token, job now finished/aborted: rejected immediately without waiting for TTL.
    active = false;
    expect((await ping(gateway, freshToken(gateway))).status).toBe(401);
    expect(checks).toHaveLength(2);

    // Without isJobActive injected, an unexpired token still passes on expiresAtSec alone.
    const strictGateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    expect((await ping(strictGateway, freshToken(strictGateway))).status).toBe(200);
  });
});

describe('browser MCP gateway Issue #30 profile allowlist defense in depth', () => {
  it('falls back to the bound profile allowlist when the step token carries an empty list', async () => {
    const calls = newCalls();
    const createParams: Array<Record<string, unknown>> = [];
    const provider = fakeProvider(calls);
    provider.createSession = async (params) => {
      calls.created += 1;
      createParams.push(params as unknown as Record<string, unknown>);
      return handleFor(params);
    };
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      profileStore: {
        listProfiles: async () => [],
        getProfile: async () => null,
        upsertProfile: async () => {
          throw new Error('not used');
        },
        loadDecryptedState: async () => ({
          profile: {
            id: 'profile-1',
            workspaceId: 'ws-1',
            ownerActorId: 'actor-1',
            profileKey: 'github',
            displayName: 'GitHub',
            startUrl: 'https://github.com/',
            allowedDomains: ['github.com', '*.github.com'],
            status: 'active',
            stateVersion: 1,
            updatedAt: new Date().toISOString(),
          },
          state: {
            schemaVersion: 1,
            storageState: { cookies: [], origins: [] },
            sessionStorageByOrigin: {},
            capturedAt: new Date().toISOString(),
          },
        }),
        saveEncryptedState: async () => {
          throw new Error('not used');
        },
        markStatus: async () => undefined,
        deleteProfile: async () => undefined,
      },
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      profileKey: 'github',
      profileBinding: 'explicit',
      allowedDomains: [],
    });
    await callTool(gateway, token, 'browser_goto', { url: 'https://github.com/' });
    expect(createParams[0]?.['allowedDomains']).toEqual(['github.com', '*.github.com']);
  });
});

/**
 * Issue #32 WP-B: deterministic same-page capture dedup, selector error correction and the
 * conditional-wait guidance in `initialize.instructions`.
 */
describe('browser MCP gateway Issue #32 same-page capture dedup', () => {
  const LONG_CONTENT = `FIRST-PAGE-CONTENT-${'x'.repeat(4_000)}`;

  function dedupSetup() {
    const calls = newCalls();
    const provider = fakeProvider(calls);
    // A live session keeps its gateway-level state across tool calls (the fake returns null
    // by default, which makes every call look like a freshly created container).
    provider.getSession = async () => handleFor({ workspaceId: 'ws-1', ownerActorId: 'actor-1' });
    let extractContent = LONG_CONTENT;
    let snapshotCalls = 0;
    provider.extract = async () => ({
      content: extractContent,
      truncated: false,
      url: 'https://example.com/account',
    });
    provider.snapshot = async () => {
      snapshotCalls += 1;
      return SNAPSHOT;
    };
    (provider as unknown as { scroll: () => Promise<Record<string, unknown>> }).scroll = async () => ({
      url: 'https://example.com/account',
      title: 'Account',
      scrollY: 800,
      scrollHeight: 4_000,
      viewportHeight: 800,
      contentChanged: true,
    });
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-dedup',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });
    return {
      gateway,
      token,
      setExtractContent: (value: string) => {
        extractContent = value;
      },
      snapshotCalls: () => snapshotCalls,
    };
  }

  it('returns a short Chinese anti-duplicate hint for an identical repeated browser_extract and never invents a sandbox path', async () => {
    const { gateway, token } = dedupSetup();
    const first = await toolText(await callTool(gateway, token, 'browser_extract'));
    expect(first.isError).toBe(false);
    expect(first.text).toContain('FIRST-PAGE-CONTENT');

    const second = await toolText(await callTool(gateway, token, 'browser_extract'));
    expect(second.isError).toBe(false);
    expect(second.text).toContain('[页面未变化]');
    expect(second.text).toContain('browser_extract');
    expect(second.text).toContain('不要重复提取');
    expect(second.text.length).toBeLessThan(160);
    expect(second.text).not.toContain('FIRST-PAGE-CONTENT');
    // The gateway cannot know the sandbox-side mcp-output path, so it must never fabricate one.
    expect(second.text).not.toContain('/workspace');
    expect(second.text).not.toContain('mcp-output');
  });

  it('returns fresh content after scroll or goto advances the page version', async () => {
    const { gateway, token } = dedupSetup();
    await callTool(gateway, token, 'browser_extract');
    const duplicate = await toolText(await callTool(gateway, token, 'browser_extract'));
    expect(duplicate.text).toContain('[页面未变化]');

    const scrolled = await toolText(await callTool(gateway, token, 'browser_scroll', { direction: 'down' }));
    expect(scrolled.isError).toBe(false);
    const afterScroll = await toolText(await callTool(gateway, token, 'browser_extract'));
    expect(afterScroll.text).toContain('FIRST-PAGE-CONTENT');
    expect(afterScroll.text).not.toContain('[页面未变化]');

    const went = await toolText(await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' }));
    expect(went.isError).toBe(false);
    const afterGoto = await toolText(await callTool(gateway, token, 'browser_extract'));
    expect(afterGoto.text).toContain('FIRST-PAGE-CONTENT');
    expect(afterGoto.text).not.toContain('[页面未变化]');
  });

  it('returns fresh content when the page changed without a version bump (content hash mismatch)', async () => {
    const { gateway, token, setExtractContent } = dedupSetup();
    const first = await toolText(await callTool(gateway, token, 'browser_extract'));
    expect(first.text).toContain('FIRST-PAGE-CONTENT');

    setExtractContent(`SECOND-PAGE-CONTENT-${'y'.repeat(4_000)}`);
    const second = await toolText(await callTool(gateway, token, 'browser_extract'));
    expect(second.text).toContain('SECOND-PAGE-CONTENT');
    expect(second.text).not.toContain('[页面未变化]');
  });

  it('dedups repeated browser_snapshot including mode:structured while still refreshing provider refs', async () => {
    const { gateway, token, snapshotCalls } = dedupSetup();
    const first = await toolText(
      await callTool(gateway, token, 'browser_snapshot', { mode: 'structured' }),
    );
    expect(first.text).toContain('example.com/account');

    const second = await toolText(
      await callTool(gateway, token, 'browser_snapshot', { mode: 'structured' }),
    );
    expect(second.isError).toBe(false);
    expect(second.text).toContain('[页面未变化]');
    expect(second.text).toContain('browser_snapshot');
    expect(second.text.length).toBeLessThan(160);
    expect(second.text).not.toContain('example.com/account');
    // The provider snapshot still ran so its ref generation advanced.
    expect(snapshotCalls()).toBe(2);

    // A different mode is a different dedup key.
    const textMode = await toolText(await callTool(gateway, token, 'browser_snapshot'));
    expect(textMode.text).not.toContain('[页面未变化]');
    expect(textMode.text).toContain('example.com/account');
  });

  it('turns a raw selector SyntaxError from the provider into a structured Chinese correction', async () => {
    const calls = newCalls();
    const provider = fakeProvider(calls);
    provider.getSession = async () => handleFor({ workspaceId: 'ws-1', ownerActorId: 'actor-1' });
    provider.extract = async () => {
      throw new SyntaxError(
        `Failed to execute 'querySelector' on 'Document': 'span:has-text("x")' is not a valid selector`,
      );
    };
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-selector',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });
    const { text, isError } = await toolText(
      await callTool(gateway, token, 'browser_extract', {
        selector: 'span:has-text("x")',
        mode: 'text',
      }),
    );
    expect(isError).toBe(true);
    expect(text).not.toContain('querySelector');
    expect(text).not.toContain('SyntaxError');
    expect(text).not.toContain('Failed to execute');
    expect(text).toContain('选择器');
    expect(text).toContain('Playwright');
    expect(text).toContain("mode:'text'");
    const parsed = JSON.parse(text) as { status?: string; reason?: string; message?: string };
    expect(parsed.status).toBe('failed');
    expect(parsed.reason).toBe('invalid_selector');
    expect(parsed.message).toContain('选择器 "span:has-text(\"x\")"');
  });

  it('does not dedup a snapshot when only the screenshot image changed', async () => {
    const calls = newCalls();
    const provider = fakeProvider(calls);
    provider.getSession = async () => handleFor({ workspaceId: 'ws-1', ownerActorId: 'actor-1' });
    let shot = 'AAAA';
    provider.snapshot = async () => ({ ...SNAPSHOT, screenshotBase64: shot });
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-shot-dedup',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });

    const first = (await (await callTool(gateway, token, 'browser_snapshot', { includeScreenshot: true })).json()) as ToolResponse;
    expect(first.result?.content?.find((block) => block.type === 'image')?.data).toBe('AAAA');
    const second = (await (await callTool(gateway, token, 'browser_snapshot', { includeScreenshot: true })).json()) as ToolResponse;
    expect(second.result?.content?.some((block) => (block.text ?? '').includes('[页面未变化]'))).toBe(true);

    shot = 'BBBB';
    const third = (await (await callTool(gateway, token, 'browser_snapshot', { includeScreenshot: true })).json()) as ToolResponse;
    expect(third.result?.content?.some((block) => (block.text ?? '').includes('[页面未变化]'))).toBe(false);
    expect(third.result?.content?.find((block) => block.type === 'image')?.data).toBe('BBBB');
  });
});

describe('browser MCP gateway — plain env stays out of the token (P1-5)', () => {
  it('never embeds plainEnv in the bearer token but still serves a small manifest via initialize', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-plain',
      nodeId: 'node-plain',
      attempt: 1,
      allowedDomains: ['example.com'],
      plainEnv: { FEISHU_GROUP_NAME: '运营群' },
    });

    const payload = JSON.parse(
      Buffer.from(String(token.split('.')[1]), 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(payload['plainEnv']).toBeUndefined();

    const initialize = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
    );
    const body = (await initialize.json()) as { result?: { instructions?: string } };
    expect(body.result?.instructions ?? '').toContain('FEISHU_GROUP_NAME');
  });

  it('keeps an oversized plain env value out of the header and truncates instructions', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-huge',
      nodeId: 'node-huge',
      attempt: 1,
      allowedDomains: ['example.com'],
      plainEnv: { BIG_VALUE: 'x'.repeat(20_000) },
    });
    expect(token.length).toBeLessThan(12 * 1024);
    const initialize = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
    );
    const body = (await initialize.json()) as { result?: { instructions?: string } };
    expect((body.result?.instructions ?? '').length).toBeLessThan(8_000);
  });
});

describe('browser MCP gateway — explicit account fail-closed (P1-3)', () => {
  it('aborts a navigation when the explicitly-bound account has been deleted', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      browserAccount: {
        list: async () => [],
        describe: async () => null,
      } as unknown as Parameters<typeof createBrowserMcpGateway>[0]['browserAccount'],
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-gone',
      nodeId: 'node-gone',
      attempt: 1,
      allowedDomains: ['example.com'],
      profileKey: 'account.deleted',
    });
    const { text, isError } = await toolText(
      await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/x' }),
    );
    expect(isError).toBe(true);
    expect(text).toContain('不存在');
  });

  it('aborts a navigation when the account lookup throws (no silent anonymous fallback)', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      browserAccount: {
        list: async () => [],
        describe: async () => {
          throw new Error('db down');
        },
      } as unknown as Parameters<typeof createBrowserMcpGateway>[0]['browserAccount'],
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-throw',
      nodeId: 'node-throw',
      attempt: 1,
      allowedDomains: ['example.com'],
      profileKey: 'account.boom',
    });
    const { text, isError } = await toolText(
      await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/x' }),
    );
    expect(isError).toBe(true);
    expect(text).toContain('失败');
  });
});

/**
 * Issue #52 stage B review P0-4: two element items of one node run attempt 1 concurrently.
 *
 * Without the item dimension in the token claims, the session identity and the active-job
 * check, both items mapped to one browser session: they shared a container and a page, the
 * first one's release killed the second's browser, and `isJobActive` answered about whichever
 * `active_jobs` row it happened to read.
 */
describe('browser MCP gateway per-item isolation', () => {
  it('keys sessions, releases and the active-job check by itemKey', async () => {
    const sessions = new Map<string, BrowserSessionHandle>();
    const released: string[] = [];
    const activeChecks: Array<{ nodeId: string; itemKey?: string; attempt: number }> = [];
    let created = 0;
    const provider: BrowserProviderPort = {
      ...fakeProvider(newCalls()),
      async createSession(params) {
        created += 1;
        const handle = { ...handleFor(params), sessionId: `sess-item-${String(created)}` };
        sessions.set(handle.sessionId, handle);
        return handle;
      },
      async getSession(sessionId: string) {
        return sessions.get(sessionId) ?? null;
      },
      async releaseSession(sessionId: string) {
        released.push(sessionId);
        sessions.delete(sessionId);
      },
    };
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      isJobActive: async (claims) => {
        activeChecks.push({
          nodeId: claims.nodeId,
          attempt: claims.attempt,
          ...(claims.itemKey === undefined ? {} : { itemKey: claims.itemKey }),
        });
        return true;
      },
    });
    const tokenFor = (itemKey: string): string =>
      gateway.issueToken({
        actorId: 'actor-1',
        workspaceId: 'ws-1',
        runId: 'run-item',
        nodeId: 'node-item',
        itemKey,
        attempt: 1,
        allowedDomains: ['example.com'],
      }).token;

    for (const itemKey of ['e1', 'e2']) {
      const { isError } = await toolText(
        await callTool(gateway, tokenFor(itemKey), 'browser_snapshot'),
      );
      expect(isError).toBe(false);
    }

    // Two live sessions, one per item, each tagged with its own item key.
    expect(created).toBe(2);
    const live = gateway.listSessions();
    expect(live).toHaveLength(2);
    expect(live.map((session) => session.itemKey).sort()).toEqual(['e1', 'e2']);

    // The active-job check is asked with the item, so one item's finished job can no longer
    // 401 its still-live sibling.
    expect(activeChecks.map((check) => check.itemKey).sort()).toEqual(['e1', 'e2']);
    for (const check of activeChecks) {
      expect(check.nodeId).toBe('node-item');
      expect(check.attempt).toBe(1);
    }

    // Releasing the finished item leaves the sibling's container alone.
    await expect(
      gateway.releaseJobSession('ws-1', 'run-item', 'node-item', 1, 'step_finished', 'e1'),
    ).resolves.toBe(true);
    expect(released).toHaveLength(1);
    expect(gateway.listSessions().map((session) => session.itemKey)).toEqual(['e2']);

    // A node-wide release (no item key) is still allowed, which is what the abort routes rely on.
    await expect(
      gateway.releaseJobSession('ws-1', 'run-item', 'node-item', 1, 'node_aborted'),
    ).resolves.toBe(true);
    expect(released).toHaveLength(2);
    expect(gateway.listSessions()).toHaveLength(0);
  });
});

/**
 * Issue #52 stage B review 复审 #1: the local-access lookup must speak the same 5-segment
 * identity as `claimIdentity`.
 *
 * It still built a 4-segment `(ws, run, node, attempt)` key after the identity grew the item
 * dimension, so a `local_network_access` prompt raised while a session was being created never
 * found its in-flight claim and was denied outright. These drive the real handler from inside
 * `createSession`, which is the only window where `creatingClaims` — and nothing else — can
 * identify the session.
 */
describe('browser MCP gateway local-access lookup during session creation (review 复审 #1)', () => {
  function localAccessRequest(
    sessionId: string,
    runContext: LocalAccessRequest['runContext'],
  ): LocalAccessRequest {
    return {
      sessionId,
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      url: 'http://192.168.1.5/page',
      origin: 'http://192.168.1.5',
      host: '192.168.1.5',
      port: 80,
      protocol: 'http:',
      ...(runContext === undefined ? {} : { runContext }),
      // Already aborted so the pause resolves immediately as `deny`; the assertion is that a
      // checkpoint was published at all, which a lookup miss would not do.
      signal: AbortSignal.abort(),
    };
  }

  it('matches a per-item claim and a whole-step claim exactly', async () => {
    const checkpoints: BrowserCheckpoint[] = [];
    const sessions = new Map<string, BrowserSessionHandle>();
    let localHandler: ((request: LocalAccessRequest) => Promise<LocalAccessDecision>) | undefined;
    let created = 0;
    const provider = Object.assign(fakeProvider(newCalls()), {
      setLocalAccessHandler(handler: (request: LocalAccessRequest) => Promise<LocalAccessDecision>) {
        localHandler = handler;
      },
      async createSession(params: Parameters<BrowserProviderPort['createSession']>[0]) {
        created += 1;
        const handle = { ...handleFor(params), sessionId: `sess-create-${String(created)}` };
        sessions.set(handle.sessionId, handle);
        // A page asking for local access mid-creation: the claim is still only in flight.
        await localHandler!(localAccessRequest(handle.sessionId, params.runContext));
        return handle;
      },
      async getSession(sessionId: string) {
        return sessions.get(sessionId) ?? null;
      },
    });
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const tokenFor = (itemKey?: string): string =>
      gateway.issueToken({
        actorId: 'actor-1',
        workspaceId: 'ws-1',
        runId: 'run-create',
        nodeId: 'node-create',
        ...(itemKey === undefined ? {} : { itemKey }),
        attempt: 1,
        allowedDomains: [],
      }).token;

    await callTool(gateway, tokenFor('e1'), 'browser_snapshot');
    await callTool(gateway, tokenFor('e2'), 'browser_snapshot');
    // A whole-step session carries no itemKey and must still resolve (the 5th segment is empty).
    await callTool(gateway, tokenFor(), 'browser_snapshot');

    expect(checkpoints).toHaveLength(3);
    expect(checkpoints.map((checkpoint) => checkpoint.itemKey)).toEqual(['e1', 'e2', undefined]);
    expect(checkpoints.every((checkpoint) => checkpoint.checkpointKind === 'local_network_access')).toBe(
      true,
    );
  });

  it('denies instead of guessing when several items are mid-creation and none is named', async () => {
    const checkpoints: BrowserCheckpoint[] = [];
    const sessions = new Map<string, BrowserSessionHandle>();
    const decisions: LocalAccessDecision[] = [];
    let localHandler: ((request: LocalAccessRequest) => Promise<LocalAccessDecision>) | undefined;
    let created = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let bothCreating!: () => void;
    const both = new Promise<void>((resolve) => {
      bothCreating = resolve;
    });
    const provider = Object.assign(fakeProvider(newCalls()), {
      setLocalAccessHandler(handler: (request: LocalAccessRequest) => Promise<LocalAccessDecision>) {
        localHandler = handler;
      },
      async createSession(params: Parameters<BrowserProviderPort['createSession']>[0]) {
        created += 1;
        const handle = { ...handleFor(params), sessionId: `sess-amb-${String(created)}` };
        sessions.set(handle.sessionId, handle);
        if (created === 2) bothCreating();
        await gate;
        // The page names no item, and two items are in flight: the gateway must refuse rather
        // than park the prompt on whichever container happened to be first.
        decisions.push(
          await localHandler!(
            localAccessRequest(handle.sessionId, {
              runId: 'run-create',
              nodeId: 'node-create',
              attempt: 1,
            }),
          ),
        );
        return handle;
      },
      async getSession(sessionId: string) {
        return sessions.get(sessionId) ?? null;
      },
    });
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const tokenFor = (itemKey: string): string =>
      gateway.issueToken({
        actorId: 'actor-1',
        workspaceId: 'ws-1',
        runId: 'run-create',
        nodeId: 'node-create',
        itemKey,
        attempt: 1,
        allowedDomains: [],
      }).token;

    const first = callTool(gateway, tokenFor('e1'), 'browser_snapshot');
    const second = callTool(gateway, tokenFor('e2'), 'browser_snapshot');
    await both;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(checkpoints).toHaveLength(0);
    release();
    await Promise.all([first, second]);
    expect(checkpoints).toHaveLength(0);
    expect(decisions).toEqual(['deny', 'deny']);
  });
});

describe('light human pacing for ref targets (Issue #57 M5 / R3 P1-7)', () => {
  function pacingHarness() {
    const calls = newCalls();
    const clicks: Array<{ target: unknown; options: unknown }> = [];
    const fills: Array<{ target: unknown; value: string; options: unknown }> = [];
    const base = fakeProvider(calls);
    const provider = {
      ...base,
      currentUrl: async () => 'https://paced.example.com/page',
      async click(
        _sessionId: string,
        target: { ref?: string; selector?: string },
        options?: { humanize?: boolean },
      ) {
        clicks.push({ target, options });
        return { url: 'https://paced.example.com/page', title: 'Paced' };
      },
      async fill(
        _sessionId: string,
        target: { ref?: string; selector?: string },
        value: string,
        options?: { clear?: boolean; pressEnter?: boolean; humanize?: boolean },
      ) {
        fills.push({ target, value, options });
        return { url: 'https://paced.example.com/page', title: 'Paced' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const tokenFor = (humanizePacing: boolean): string =>
      gateway.issueToken({
        actorId: 'actor-1',
        workspaceId: 'ws-1',
        runId: 'run-pace',
        nodeId: 'node-pace',
        attempt: 1,
        allowedDomains: ['example.com'],
        humanizePacing,
      }).token;
    return { gateway, clicks, fills, tokenOn: tokenFor(true), tokenOff: tokenFor(false) };
  }

  it('passes {humanize:true} into provider.click for a REF target when pacing is ON', async () => {
    const { gateway, clicks, tokenOn } = pacingHarness();
    await toolText(await callTool(gateway, tokenOn, 'browser_click', { ref: 'e1' }));
    expect(clicks[0]?.target).toEqual({ ref: 'e1' });
    expect(clicks[0]?.options).toEqual({ humanize: true });
  });

  it('passes NO humanize option for a REF target when pacing is OFF (zero regression)', async () => {
    const { gateway, clicks, tokenOff } = pacingHarness();
    await toolText(await callTool(gateway, tokenOff, 'browser_click', { ref: 'e1' }));
    expect(clicks[0]?.options).toBeUndefined();
  });

  it('passes {humanize:true} into provider.fill for a REF target when pacing is ON', async () => {
    const { gateway, fills, tokenOn } = pacingHarness();
    await toolText(await callTool(gateway, tokenOn, 'browser_fill', { ref: 'e1', value: '短输入' }));
    expect(fills[0]?.target).toEqual({ ref: 'e1' });
    expect(fills[0]?.value).toBe('短输入');
    expect(fills[0]?.options).toMatchObject({ humanize: true });
  });

  it('omits humanize from provider.fill when pacing is OFF', async () => {
    const { gateway, fills, tokenOff } = pacingHarness();
    await toolText(await callTool(gateway, tokenOff, 'browser_fill', { ref: 'e1', value: '短输入' }));
    const options = fills[0]?.options as Record<string, unknown> | undefined;
    expect(options?.['humanize']).toBeUndefined();
  });
});

describe('device-trust export on release (Issue #57 M5 / R3 P0-5)', () => {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const CHALLENGE_WALL: NonNullable<BrowserPageSnapshot['authWall']> = {
    kind: 'captcha',
    signals: ['captcha:iframe'],
    closable: false,
    confidence: 'high',
  };

  function releaseHarness(
    options: {
      authWall?: BrowserPageSnapshot['authWall'];
      /** Simulated pre-existing `device.douyin.com` row (e.g. written by trust-now). */
      existingDeviceTrustLastVerifiedAt?: string;
    } = {},
  ) {
    const calls = newCalls();
    const upserts: Array<Record<string, unknown>> = [];
    const saves: Array<Record<string, unknown>> = [];
    const checkpoints: BrowserCheckpoint[] = [];
    const base = fakeProvider(calls);
    const snapshotWithWall: BrowserPageSnapshot =
      options.authWall === undefined
        ? SNAPSHOT
        : { ...SNAPSHOT, url: 'https://www.douyin.com/user/1', authWall: options.authWall };
    const provider = {
      ...base,
      currentUrl: async () => 'https://www.douyin.com/user/1',
      snapshot: async () => snapshotWithWall,
    } as unknown as BrowserProviderPort;
    const profileStore = {
      listProfiles: async () => [],
      getProfile: async (
        _workspaceId: string,
        _ownerActorId: string,
        profileKey: string,
      ) => {
        if (
          options.existingDeviceTrustLastVerifiedAt !== undefined &&
          profileKey.startsWith('device.')
        ) {
          return {
            id: 'p-device',
            workspaceId: 'ws-1',
            ownerActorId: 'actor-1',
            profileKey,
            displayName: 'douyin.com',
            startUrl: 'https://www.douyin.com/user/1',
            allowedDomains: ['douyin.com'],
            status: 'active' as const,
            stateVersion: 1,
            lastVerifiedAt: options.existingDeviceTrustLastVerifiedAt,
            updatedAt: new Date().toISOString(),
          };
        }
        return null;
      },
      upsertProfile: async (params: Record<string, unknown>) => {
        upserts.push(params);
        return {
          id: 'p-device',
          workspaceId: params['workspaceId'],
          ownerActorId: params['ownerActorId'],
          profileKey: params['profileKey'],
          displayName: params['displayName'],
          startUrl: params['startUrl'],
          allowedDomains: params['allowedDomains'],
          status: 'active' as const,
          stateVersion: 0,
          updatedAt: new Date().toISOString(),
        };
      },
      loadDecryptedState: async () => null,
      saveEncryptedState: async (params: Record<string, unknown>) => {
        saves.push(params);
        return {
          profileKey: params['profileKey'],
          stateVersion: 1,
          lastVerifiedAt: new Date().toISOString(),
        };
      },
      markStatus: async () => undefined,
      deleteProfile: async () => undefined,
    };
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      profileStore: profileStore as unknown as NonNullable<
        Parameters<typeof createBrowserMcpGateway>[0]['profileStore']
      >,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-p05',
      nodeId: 'node-p05',
      attempt: 1,
      allowedDomains: ['example.com'],
    }).token;
    return { gateway, token, calls, upserts, saves, checkpoints, profileStore };
  }

  async function waitForCheckpoint(checkpoints: BrowserCheckpoint[]): Promise<string> {
    const deadline = Date.now() + 2_000;
    while (checkpoints.length < 1 && Date.now() < deadline) await sleep(10);
    return checkpoints[0]?.checkpointId ?? '';
  }

  it('a normal release exports device.<domain> once (no challenge required)', async () => {
    const h = releaseHarness();
    await toolText(await callTool(h.gateway, h.token, 'browser_snapshot'));
    await h.gateway.releaseJobSession('ws-1', 'run-p05', 'node-p05', 1, 'step_finished');
    expect(h.saves).toHaveLength(1);
    expect(h.saves[0]).toMatchObject({ profileKey: 'device.douyin.com' });
    expect(h.upserts[0]).toMatchObject({ profileKey: 'device.douyin.com' });
  });

  it('challenge_solved_once: a later release does NOT export device trust', async () => {
    const h = releaseHarness({ authWall: CHALLENGE_WALL });
    const pending = callTool(h.gateway, h.token, 'browser_snapshot');
    const checkpointId = await waitForCheckpoint(h.checkpoints);
    expect(h.gateway.resolveInterruption('sess-unit', checkpointId, 'challenge_solved_once')).toBe(
      true,
    );
    await toolText(await pending);
    await h.gateway.releaseJobSession('ws-1', 'run-p05', 'node-p05', 1, 'step_finished');
    expect(h.saves).toHaveLength(0);
  });

  it('stopped: a later release does NOT export device trust', async () => {
    const h = releaseHarness({ authWall: CHALLENGE_WALL });
    const pending = callTool(h.gateway, h.token, 'browser_snapshot');
    const checkpointId = await waitForCheckpoint(h.checkpoints);
    expect(h.gateway.resolveInterruption('sess-unit', checkpointId, 'stopped')).toBe(true);
    await toolText(await pending);
    await h.gateway.releaseJobSession('ws-1', 'run-p05', 'node-p05', 1, 'step_finished');
    expect(h.saves).toHaveLength(0);
  });

  it('challenge_solved_trust: release does not duplicate the row the trust-now path wrote', async () => {
    const h = releaseHarness({ authWall: CHALLENGE_WALL });
    const pending = callTool(h.gateway, h.token, 'browser_snapshot');
    const checkpointId = await waitForCheckpoint(h.checkpoints);
    // Simulate the /trust-now route writing the device row while the challenge is parked.
    await h.profileStore.saveEncryptedState({
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      profileKey: 'device.douyin.com',
    });
    expect(h.gateway.resolveInterruption('sess-unit', checkpointId, 'challenge_solved_trust')).toBe(
      true,
    );
    await toolText(await pending);
    await h.gateway.releaseJobSession('ws-1', 'run-p05', 'node-p05', 1, 'step_finished');
    // The operator path already wrote `device.douyin.com`: still exactly one row.
    expect(h.saves).toHaveLength(1);
    expect(h.saves[0]).toMatchObject({ profileKey: 'device.douyin.com' });
  });

  it('skips a duplicate when trust-now just wrote the same domain (fresh row)', async () => {
    const h = releaseHarness({
      existingDeviceTrustLastVerifiedAt: new Date().toISOString(),
    });
    await toolText(await callTool(h.gateway, h.token, 'browser_snapshot'));
    await h.gateway.releaseJobSession('ws-1', 'run-p05', 'node-p05', 1, 'step_finished');
    expect(h.saves).toHaveLength(0);
  });

  it('refreshes the row on a normal release when the existing one is stale', async () => {
    const h = releaseHarness({
      existingDeviceTrustLastVerifiedAt: new Date(Date.now() - 10 * 24 * 3600_000).toISOString(),
    });
    await toolText(await callTool(h.gateway, h.token, 'browser_snapshot'));
    await h.gateway.releaseJobSession('ws-1', 'run-p05', 'node-p05', 1, 'step_finished');
    expect(h.saves).toHaveLength(1);
    expect(h.saves[0]).toMatchObject({ profileKey: 'device.douyin.com' });
  });

  it('does NOT export on abnormal / abort teardown reasons', async () => {
    for (const reason of [
      'run_aborted',
      'node_aborted',
      'stalled_timeout',
      'stalled_stop',
      'login_aborted_by_operator',
      'operator_takeover_stopped',
      'gateway_cleanup',
    ]) {
      const h = releaseHarness();
      await toolText(await callTool(h.gateway, h.token, 'browser_snapshot'));
      await h.gateway.releaseJobSession('ws-1', 'run-p05', 'node-p05', 1, reason);
      expect(h.saves, reason).toHaveLength(0);
    }
  });
});


describe('explicitProfileKey device-trust guard (Issue #57 R9 P2)', () => {
  const claims = (profileKey: string, profileBinding?: 'explicit' | 'implicit') =>
    ({ profileKey, ...(profileBinding === undefined ? {} : { profileBinding }) }) as BrowserMcpTokenClaims;

  it('refuses a device.* binding with a Chinese error instead of loading trust state', () => {
    expect(() => explicitProfileKey(claims('device.douyin.com'))).toThrow(
      /设备信任态由网络代理与反爬分区管理，不能绑定到工作流步骤/u,
    );
  });

  it('leaves auto.* and explicit profile.* bindings unchanged', () => {
    expect(explicitProfileKey(claims('auto.douyin.com'))).toBeUndefined();
    expect(explicitProfileKey(claims('auto.douyin.com', 'implicit'))).toBeUndefined();
    expect(explicitProfileKey(claims('profile.acc-1'))).toBe('profile.acc-1');
    expect(explicitProfileKey(claims('profile.acc-1', 'implicit'))).toBeUndefined();
    expect(explicitProfileKey(claims(''))).toBeUndefined();
  });
});

describe('browser_scroll — blank explicit selector is preserved', () => {
  it('forwards a blank/whitespace selector to the provider instead of dropping it (which would fall back to the window)', async () => {
    const calls = newCalls();
    const base = fakeProvider(calls) as unknown as Record<string, unknown>;
    const captured: Array<Record<string, unknown>> = [];
    const provider = {
      ...base,
      async scroll(_sessionId: string, options: Record<string, unknown>) {
        captured.push(options);
        return {
          url: 'https://example.com/long',
          title: 'Long',
          scrollY: 0,
          scrollHeight: 4000,
          viewportHeight: 800,
          contentChanged: false,
          visibleSummary: '',
          moved: false,
          delta: 0,
          before: 0,
          after: 0,
          atTop: true,
          atBottom: false,
          status: 'selector_not_found',
          reason: 'blank_selector',
        };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });
    await callTool(gateway, token, 'browser_scroll', { direction: 'down', selector: '   ' });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.['selector']).toBe('   ');
  });
});
