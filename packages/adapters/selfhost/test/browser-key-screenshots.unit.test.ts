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
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';
import type { BrowserScreenshotResult } from '../src/browser-provider.js';

/**
 * Browser step key-screenshot persistence (Issue #52 A-3).
 *
 * A step captures only key nodes: the login wall that tripped it, the final page on success,
 * the page at failure/timeout. Every capture is best-effort (a broken provider or store must
 * never break the step) and each step is bounded so a looping wall cannot flood storage.
 *
 * These drive the gateway with a fake provider + a recording storage — no browser container.
 */

const SECRET = '{{SECRET_keyshottest}}';
const WORKSPACE = 'ws-1';
const RUN = 'run-1';
const NODE = 'node-1';
const ATTEMPT = 1;

const SNAPSHOT: BrowserPageSnapshot = {
  url: 'https://example.com/account',
  title: 'Account',
  accessibilityTree: '正常的页面内容',
  elements: [],
};

function handle(): BrowserSessionHandle {
  return {
    sessionId: 'sess-shot',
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
  };
}

interface ProviderState {
  /** When true, `screenshot()` throws — used to prove a capture failure is tolerated. */
  screenshotThrows: boolean;
  screenshotCalls: number;
  released: string[];
  /** Options the gateway passed to the most recent `screenshot()` call. */
  lastScreenshotOptions?: { mask?: readonly string[] };
}

function fakeProvider(state: ProviderState): BrowserProviderPort & {
  screenshot(sessionId: string): Promise<BrowserScreenshotResult>;
} {
  const h = handle();
  return {
    async createSession() {
      return h;
    },
    async getSession() {
      return h;
    },
    async releaseSession(sessionId: string) {
      state.released.push(sessionId);
    },
    async setSessionStatus(_sessionId: string, _status: BrowserSessionStatus) {},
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
      return { url: SNAPSHOT.url, title: SNAPSHOT.title };
    },
    async snapshot() {
      return SNAPSHOT;
    },
    async click(): Promise<BrowserActionResult> {
      return { url: SNAPSHOT.url, title: SNAPSHOT.title };
    },
    async fill(): Promise<BrowserActionResult> {
      return { url: SNAPSHOT.url, title: SNAPSHOT.title };
    },
    async extract() {
      return { content: '', truncated: false, url: SNAPSHOT.url };
    },
    async screenshot(_sessionId: string, options?: { mask?: readonly string[] }) {
      state.screenshotCalls += 1;
      state.lastScreenshotOptions = options;
      if (state.screenshotThrows) {
        throw new Error('browser page is gone');
      }
      return {
        metadata: {
          url: SNAPSHOT.url,
          title: SNAPSHOT.title,
          viewport: { width: 1280, height: 800 },
          scroll: { x: 0, y: 0 },
          fullPage: false,
          // The real selfhost provider emits JPEG (BROWSER_SCREENSHOT_MIME), so mirror that.
          mimeType: 'image/jpeg',
        },
        base64: '/9j/2Q==',
      };
    },
  };
}

interface StoredObject {
  key: string;
  contentType: string;
  bytes: number;
}

function fakeStorage(state: { putThrows: boolean }): StoragePort & { puts: StoredObject[] } {
  const puts: StoredObject[] = [];
  return {
    puts,
    async createUploadTarget() {
      throw new Error('not used');
    },
    async putObject(key: string, body: ArrayBuffer | ReadableStream, contentType: string) {
      if (state.putThrows) throw new Error('storage down');
      const bytes = body instanceof ArrayBuffer ? body.byteLength : 0;
      puts.push({ key, contentType, bytes });
      return `sl://local/${key}`;
    },
    async getDownloadUrl(key: string) {
      return `http://storage.local/objects?key=${encodeURIComponent(key)}`;
    },
    async deleteObject() {},
    async listObjects() {
      return puts.map((entry) => ({ key: entry.key, size: entry.bytes }));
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

function setup(options: {
  screenshotThrows?: boolean;
  putThrows?: boolean;
}) {
  const providerState: ProviderState = {
    screenshotThrows: options.screenshotThrows ?? false,
    screenshotCalls: 0,
    released: [],
    lastScreenshotOptions: undefined,
  };
  const storageState = { putThrows: options.putThrows ?? false };
  const storage = fakeStorage(storageState);
  const gateway = createBrowserMcpGateway({
    provider: fakeProvider(providerState),
    signingSecret: SECRET,
    storage,
  });
  const { token } = gateway.issueToken({
    actorId: 'actor-1',
    workspaceId: WORKSPACE,
    runId: RUN,
    nodeId: NODE,
    attempt: ATTEMPT,
    allowedDomains: ['example.com'],
  });
  return { gateway, token, storage, providerState };
}

/** Create the gateway session for the job (a plain goto does it without tripping a wall). */
async function openSession(
  gateway: ReturnType<typeof createBrowserMcpGateway>,
  token: string,
): Promise<void> {
  await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
}

describe('browser step key screenshots (Issue #52 A-3)', () => {
  it('persists a final screenshot under the run/node/attempt shots key on success', async () => {
    const { gateway, token, storage } = setup({});
    await openSession(gateway, token);

    await gateway.captureStepShots({
      workspaceId: WORKSPACE,
      runId: RUN,
      nodeId: NODE,
      attempt: ATTEMPT,
      status: 'succeeded',
    });

    expect(storage.puts).toHaveLength(1);
    expect(storage.puts[0]!.key).toBe(`ws/${WORKSPACE}/runs/${RUN}/${NODE}/${ATTEMPT}/shots/final-0.jpg`);
    expect(storage.puts[0]!.contentType).toBe('image/jpeg');
    expect(storage.puts[0]!.bytes).toBeGreaterThan(0);
  });

  it('masks sensitive inputs when capturing a key screenshot (Issue #52 P1-6b)', async () => {
    const { gateway, token, providerState } = setup({});
    await openSession(gateway, token);

    await gateway.captureStepShots({
      workspaceId: WORKSPACE,
      runId: RUN,
      nodeId: NODE,
      attempt: ATTEMPT,
      status: 'succeeded',
    });

    const mask = providerState.lastScreenshotOptions?.mask;
    expect(mask).toBeDefined();
    // A password field and every credential-looking name/id/aria-label must be masked so
    // a typed secret never lands on disk in plaintext.
    expect(mask).toContain('input[type="password"]');
    for (const needle of ['token', 'secret', 'key', 'otp', 'code', 'pass']) {
      expect(mask).toContain(`input[name*="${needle}" i]`);
    }
    // Elements that render a secret as text are masked too (best-effort container text).
    expect(mask).toContain('[class*="token" i]');
    expect(mask).toContain('[class*="api-key" i]');
  });

  it('persists a failure screenshot on a non-success terminal status', async () => {
    const { gateway, token, storage } = setup({});
    await openSession(gateway, token);

    await gateway.captureStepShots({
      workspaceId: WORKSPACE,
      runId: RUN,
      nodeId: NODE,
      attempt: ATTEMPT,
      status: 'timed_out',
    });

    expect(storage.puts.map((entry) => entry.key)).toEqual([
      `ws/${WORKSPACE}/runs/${RUN}/${NODE}/${ATTEMPT}/shots/failure-0.jpg`,
    ]);
  });

  it('treats every non-success terminal status as a failure capture (Issue #52 P1-6a)', async () => {
    for (const status of ['failed', 'timed_out', 'aborted'] as const) {
      const { gateway, token, storage } = setup({});
      await openSession(gateway, token);
      await gateway.captureStepShots({
        workspaceId: WORKSPACE,
        runId: RUN,
        nodeId: NODE,
        attempt: ATTEMPT,
        status,
      });
      expect(storage.puts.map((entry) => entry.key)).toEqual([
        `ws/${WORKSPACE}/runs/${RUN}/${NODE}/${ATTEMPT}/shots/failure-0.jpg`,
      ]);
    }
  });

  it('does not block the step when the screenshot capture fails', async () => {
    const { gateway, token, storage } = setup({ screenshotThrows: true });
    await openSession(gateway, token);

    await expect(
      gateway.captureStepShots({
        workspaceId: WORKSPACE,
        runId: RUN,
        nodeId: NODE,
        attempt: ATTEMPT,
        status: 'succeeded',
      }),
    ).resolves.toBeUndefined();
    expect(storage.puts).toHaveLength(0);
  });

  it('does not block the step when the storage write fails', async () => {
    const { gateway, token } = setup({ putThrows: true });
    await openSession(gateway, token);

    await expect(
      gateway.captureStepShots({
        workspaceId: WORKSPACE,
        runId: RUN,
        nodeId: NODE,
        attempt: ATTEMPT,
        status: 'failed',
      }),
    ).resolves.toBeUndefined();
  });

  it('is a no-op when there is no live session (non-browser or already released)', async () => {
    const { gateway, storage } = setup({});
    // No tool call, so no session was created; capturing must simply do nothing.
    await expect(
      gateway.captureStepShots({
        workspaceId: WORKSPACE,
        runId: RUN,
        nodeId: NODE,
        attempt: ATTEMPT,
        status: 'succeeded',
      }),
    ).resolves.toBeUndefined();
    expect(storage.puts).toHaveLength(0);
  });

  it('caps the number of screenshots per step at 3', async () => {
    const { gateway, token, storage } = setup({});
    await openSession(gateway, token);

    // Each goto advances the page version, so a fresh capture is allowed each time — until
    // the per-step cap stops it. (In real use captureStepShots runs once at the terminal, but
    // this exercises the ceiling directly.)
    for (let round = 0; round < 5; round += 1) {
      if (round > 0) await callTool(gateway, token, 'browser_goto', { url: `https://example.com/p${round}` });
      await gateway.captureStepShots({
        workspaceId: WORKSPACE,
        runId: RUN,
        nodeId: NODE,
        attempt: ATTEMPT,
        status: 'succeeded',
      });
    }

    expect(storage.puts).toHaveLength(3);
    expect(storage.puts.map((entry) => entry.key)).toEqual([
      `ws/${WORKSPACE}/runs/${RUN}/${NODE}/${ATTEMPT}/shots/final-0.jpg`,
      `ws/${WORKSPACE}/runs/${RUN}/${NODE}/${ATTEMPT}/shots/final-1.jpg`,
      `ws/${WORKSPACE}/runs/${RUN}/${NODE}/${ATTEMPT}/shots/final-2.jpg`,
    ]);
  });

  it('dedupes a re-capture on the same unchanged page', async () => {
    const { gateway, token, storage } = setup({});
    await openSession(gateway, token);

    for (let round = 0; round < 3; round += 1) {
      await gateway.captureStepShots({
        workspaceId: WORKSPACE,
        runId: RUN,
        nodeId: NODE,
        attempt: ATTEMPT,
        status: 'succeeded',
      });
    }

    expect(storage.puts).toHaveLength(1);
  });
});

describe('browser step key screenshots: login wall (Issue #52 A-3)', () => {
  it('persists a login_wall screenshot when an auth wall is detected', async () => {
    const providerState: ProviderState = { screenshotThrows: false, screenshotCalls: 0, released: [] };
    const storage = fakeStorage({ putThrows: false });
    const wallSnapshot = {
      ...SNAPSHOT,
      authWall: { kind: 'captcha', signals: ['captcha'], closable: false },
    };
    const base = fakeProvider(providerState);
    const gateway = createBrowserMcpGateway({
      provider: { ...base, async snapshot() { return wallSnapshot as never; } },
      signingSecret: SECRET,
      storage,
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: WORKSPACE,
      runId: RUN,
      nodeId: NODE,
      attempt: ATTEMPT,
      allowedDomains: ['example.com'],
    });

    // The wall parks the tool on a human-login checkpoint, so do not await it.
    const pending = callTool(gateway, token, 'browser_goto', { url: 'https://example.com/login' });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(storage.puts.map((entry) => entry.key)).toContain(
      `ws/${WORKSPACE}/runs/${RUN}/${NODE}/${ATTEMPT}/shots/login_wall-0.jpg`,
    );

    // Release the parked challenge so the test leaves no dangling promise.
    gateway.resolveInterruption('sess-shot', 'challenge', 'challenge_solved_once');
    await pending;
  });
});
