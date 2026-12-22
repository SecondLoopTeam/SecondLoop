import { describe, expect, it } from 'vitest';
import type {
  BrowserActionResult,
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
  SerializedBrowserState,
  StoragePort,
} from '@secondloop/core';
import {
  createBrowserMcpGateway,
  DEFAULT_BROWSER_CRASH_FAIL_THRESHOLD,
  isBrowserCrashError,
  resolveBrowserCrashFailThreshold,
} from '../src/browser-mcp-gateway.js';
import type { BrowserScreenshotResult } from '../src/browser-provider.js';

const SECRET = 'crash-fast-fail-secret';
const WORKSPACE = 'ws-1';
const RUN = 'run-1';
const NODE = 'node-1';
const ATTEMPT = 1;

const SNAPSHOT: BrowserPageSnapshot = {
  url: 'https://example.com/account',
  title: 'Account',
  accessibilityTree: 'ok',
  elements: [],
};

function handle(overrides: Partial<BrowserSessionHandle> = {}): BrowserSessionHandle {
  return {
    sessionId: 'sess-crash',
    providerKind: 'selfhost_playwright',
    workspaceId: WORKSPACE,
    ownerActorId: 'actor-1',
    mode: 'automation',
    status: 'active',
    allowedDomains: ['example.com'],
    viewport: { width: 1280, height: 800 },
    providerSessionRef: 'container-1',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

interface ProviderState {
  created: number;
  released: string[];
  crash: boolean;
  status: BrowserSessionStatus;
  screenshot: 'ok' | 'hang';
  screenshotCalls: number;
}

function fakeProvider(state: ProviderState): BrowserProviderPort & {
  screenshot(): Promise<BrowserScreenshotResult>;
} {
  const h = handle();
  return {
    async createSession() {
      state.created += 1;
      return { ...h, sessionId: `sess-crash-${state.created}` };
    },
    async getSession(sessionId: string) {
      return { ...h, sessionId, status: state.status };
    },
    async releaseSession(sessionId: string) {
      state.released.push(sessionId);
    },
    async setSessionStatus() {},
    async exportState(): Promise<SerializedBrowserState> {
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
    async goto(): Promise<BrowserActionResult> {
      if (state.crash) throw new Error('page.goto: Page crashed');
      return { url: SNAPSHOT.url, title: SNAPSHOT.title };
    },
    async snapshot() {
      if (state.crash) throw new Error('page.evaluateHandle: Target crashed');
      return SNAPSHOT;
    },
    async click() {
      return { url: SNAPSHOT.url, title: SNAPSHOT.title };
    },
    async fill() {
      return { url: SNAPSHOT.url, title: SNAPSHOT.title };
    },
    async extract() {
      return { content: '', truncated: false, url: SNAPSHOT.url };
    },
    async screenshot(): Promise<BrowserScreenshotResult> {
      state.screenshotCalls += 1;
      if (state.screenshot === 'hang') {
        return await new Promise<BrowserScreenshotResult>(() => {});
      }
      return {
        metadata: {
          url: SNAPSHOT.url,
          title: SNAPSHOT.title,
          viewport: { width: 1280, height: 800 },
          scroll: { x: 0, y: 0 },
          fullPage: false,
          mimeType: 'image/jpeg',
        },
        base64: '/9j/2Q==',
      };
    },
  };
}

function fakeStorage(): StoragePort & { puts: Array<{ key: string }> } {
  const puts: Array<{ key: string }> = [];
  return {
    puts,
    async createUploadTarget() {
      throw new Error('not used');
    },
    async putObject(key: string) {
      puts.push({ key });
      return `sl://local/${key}`;
    },
    async getDownloadUrl(key: string) {
      return `http://storage.local/objects?key=${encodeURIComponent(key)}`;
    },
    async deleteObject() {},
    async listObjects() {
      return [];
    },
    async deleteObjects() {
      return 0;
    },
    async readObject() {
      return new Uint8Array();
    },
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

async function toolText(response: Response): Promise<{ text: string; isError: boolean }> {
  const body = (await response.json()) as {
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  };
  return { text: body.result?.content?.[0]?.text ?? '', isError: body.result?.isError === true };
}

function setup(options: {
  crashFailThreshold?: number;
  captureStepShotTimeoutMs?: number;
  screenshot?: 'ok' | 'hang';
} = {}) {
  const state: ProviderState = {
    created: 0,
    released: [],
    crash: true,
    status: 'active',
    screenshot: options.screenshot ?? 'ok',
    screenshotCalls: 0,
  };
  const storage = fakeStorage();
  const gateway = createBrowserMcpGateway({
    provider: fakeProvider(state),
    signingSecret: SECRET,
    storage,
    ...(options.crashFailThreshold === undefined
      ? {}
      : { crashFailThreshold: options.crashFailThreshold }),
    ...(options.captureStepShotTimeoutMs === undefined
      ? {}
      : { captureStepShotTimeoutMs: options.captureStepShotTimeoutMs }),
  });
  const { token } = gateway.issueToken({
    actorId: 'actor-1',
    workspaceId: WORKSPACE,
    runId: RUN,
    nodeId: NODE,
    attempt: ATTEMPT,
    allowedDomains: ['example.com'],
  });
  return { gateway, token, state, storage };
}

describe('browser crash detection helpers', () => {
  it('classifies crash-class page errors and ignores ordinary selector errors', () => {
    expect(isBrowserCrashError('page.evaluateHandle: Target crashed')).toBe(true);
    expect(isBrowserCrashError('page.goto: Page crashed')).toBe(true);
    expect(isBrowserCrashError('Target page, context or browser has been closed')).toBe(true);
    expect(isBrowserCrashError('选择器 ".foo" 无法解析')).toBe(false);
  });

  it('resolves a configurable threshold with a safe default', () => {
    expect(DEFAULT_BROWSER_CRASH_FAIL_THRESHOLD).toBe(3);
    expect(resolveBrowserCrashFailThreshold(undefined)).toBe(3);
    expect(resolveBrowserCrashFailThreshold('')).toBe(3);
    expect(resolveBrowserCrashFailThreshold('5')).toBe(5);
    expect(resolveBrowserCrashFailThreshold('0')).toBe(3);
    expect(resolveBrowserCrashFailThreshold('abc')).toBe(3);
  });
});

describe('browser MCP gateway consecutive-crash fast fail', () => {
  it('releases the dead session and fails fast on the Nth consecutive crash, then rebuilds', async () => {
    const { gateway, token, state } = setup({ crashFailThreshold: 3 });

    // First two crash failures are ordinary tool errors; the session is kept.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const { isError, text } = await toolText(await callTool(gateway, token, 'browser_snapshot'));
      expect(isError).toBe(true);
      expect(text).toContain('Target crashed');
      expect(state.released).toEqual([]);
      expect(gateway.listSessions()).toHaveLength(1);
    }

    const tripped = await toolText(await callTool(gateway, token, 'browser_snapshot'));
    expect(tripped.isError).toBe(true);
    expect(tripped.text).toContain('page_crashed');
    expect(tripped.text).toContain('连续 3 次');
    expect(state.released).toEqual(['sess-crash-1']);
    expect(gateway.listSessions()).toEqual([]);

    // The next call rebuilds a fresh session/container instead of spinning on the dead page.
    state.crash = false;
    const recovered = await toolText(await callTool(gateway, token, 'browser_snapshot'));
    expect(recovered.isError).toBe(false);
    expect(state.created).toBe(2);
    expect(gateway.listSessions()).toHaveLength(1);
  });

  it('resets the streak after a successful tool call', async () => {
    const { gateway, token, state } = setup({ crashFailThreshold: 2 });

    await callTool(gateway, token, 'browser_snapshot');
    state.crash = false;
    expect((await toolText(await callTool(gateway, token, 'browser_snapshot'))).isError).toBe(false);

    state.crash = true;
    await callTool(gateway, token, 'browser_snapshot');
    expect(state.released).toEqual([]);
    const second = await toolText(await callTool(gateway, token, 'browser_snapshot'));
    expect(second.text).toContain('连续 2 次');
    expect(state.released).toEqual(['sess-crash-1']);
  });

  it('honours a configured threshold of 1', async () => {
    const { gateway, token, state } = setup({ crashFailThreshold: 1 });
    const result = await toolText(await callTool(gateway, token, 'browser_snapshot'));
    expect(result.text).toContain('连续 1 次');
    expect(state.released).toEqual(['sess-crash-1']);
  });
});

describe('browser key screenshot guards', () => {
  it('skips captureStepShots after the page crashed instead of hanging on the dead renderer', async () => {
    const { gateway, token, state, storage } = setup({ crashFailThreshold: 5 });
    await callTool(gateway, token, 'browser_snapshot');
    expect(state.screenshotCalls).toBe(0);

    await gateway.captureStepShots({
      workspaceId: WORKSPACE,
      runId: RUN,
      nodeId: NODE,
      attempt: ATTEMPT,
      status: 'aborted',
    });

    expect(state.screenshotCalls).toBe(0);
    expect(storage.puts).toEqual([]);
  });

  it('skips captureStepShots when the provider session is already closed', async () => {
    const { gateway, token, state, storage } = setup({});
    // Open a session without triggering a crash, then mark it closed.
    state.crash = false;
    await callTool(gateway, token, 'browser_snapshot');
    state.status = 'closed';

    await gateway.captureStepShots({
      workspaceId: WORKSPACE,
      runId: RUN,
      nodeId: NODE,
      attempt: ATTEMPT,
      status: 'succeeded',
    });

    expect(state.screenshotCalls).toBe(0);
    expect(storage.puts).toEqual([]);
  });

  it('bounds a hung screenshot capture with a short timeout', async () => {
    const { gateway, token, state, storage } = setup({
      screenshot: 'hang',
      captureStepShotTimeoutMs: 40,
    });
    state.crash = false;
    await callTool(gateway, token, 'browser_snapshot');

    const started = Date.now();
    await gateway.captureStepShots({
      workspaceId: WORKSPACE,
      runId: RUN,
      nodeId: NODE,
      attempt: ATTEMPT,
      status: 'aborted',
    });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(state.screenshotCalls).toBe(1);
    expect(storage.puts).toEqual([]);
  });
});
