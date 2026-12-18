import { describe, expect, it } from 'vitest';
import type {
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
} from '@secondloop/core';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';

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
  result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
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

    const { text, isError } = await toolText(await callTool(gateway, token, 'browser_snapshot'));
    expect(isError).toBe(false);
    expect(text).not.toContain('bearer-token-value');
    expect(text).not.toContain('cookie-session-value');
    expect(text).not.toContain('json-token-value');
    expect(text).not.toContain('json-secret-value');
    expect(text).not.toContain('payload.signature');
    expect(text).not.toContain('element-name-token');
    expect(text).toContain('[redacted]');
    // The binary field is not text and must survive intact.
    expect(text).toContain('"screenshotBase64":"QUJDREVGRw=="');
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

  it('parks the session as awaiting_human_login for the wait window and restores active', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      humanLoginWaitMs: 30,
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: ['example.com'],
    });

    const { text } = await toolText(await callTool(gateway, token, 'request_human_login', { reason: '需要登录' }));
    expect(text).toContain('suspended_for_later');
    expect(calls.statuses.map((entry) => entry.status)).toEqual(['awaiting_human_login', 'active']);
    // Path B releases the container when nobody logs in.
    expect(calls.released).toContain('sess-unit');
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
});

describe('abandoning a human login does not resurrect a suspended checkpoint (F-02)', () => {
  it('resolves the pending wait as aborted and never re-publishes checkpoint_waiting', async () => {
    const calls = newCalls();
    const checkpoints: unknown[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      humanLoginWaitMs: 10_000,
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
      humanLoginWaitMs: 20,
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

  it('summarises a click and a fill in Chinese without the filled value', async () => {
    const { gateway, events } = captureGateway();

    await callTool(gateway, newToken(gateway), 'browser_click', { ref: 'e1' });
    await callTool(gateway, newToken(gateway), 'browser_fill', {
      selector: '#account-field',
      value: 'hunter2-do-not-leak',
    });

    expect(events[0]?.['detail']).toBe('点击元素 e1');
    expect(events[2]?.['detail']).toBe('填写 #account-field');
    expect(JSON.stringify(events)).not.toContain('hunter2-do-not-leak');
    expect(JSON.stringify(events)).not.toContain('selector:');
    expect(JSON.stringify(events)).not.toContain('ref:');
  });

  it('summarises an extract in Chinese', async () => {
    const { gateway, events } = captureGateway();
    await callTool(gateway, newToken(gateway), 'browser_extract', { mode: 'table_json' });
    expect(events[0]?.['detail']).toBe('提取（table_json）');
    expect(JSON.stringify(events)).not.toContain('mode:');
  });

  it('emits a start before a login wait and an end after it settles', async () => {
    const { gateway, events } = captureGateway();
    await callTool(gateway, newToken(gateway), 'request_human_login', { reason: '需要登录' });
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
    await callTool(gateway, newToken(gateway), 'request_human_login', {
      reason:
        'open ws://127.0.0.1:9222/devtools/browser/abc?token=cdp-secret then data:image/png;base64,AAAABBBBCCCC',
    });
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
