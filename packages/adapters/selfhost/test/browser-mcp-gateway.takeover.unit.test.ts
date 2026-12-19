import { describe, expect, it } from 'vitest';
import type {
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
  OperatorTakeoverCheckpoint,
  SerializedBrowserState,
} from '@secondloop/core';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';

/**
 * Operator takeover at the gateway boundary (Issue #23 WP4).
 *
 * Two of the four locks live here: the gateway-side half of the double gate (a browser tool
 * boundary parks on `operator_takeover`) and the 30-minute zero-input auto-stop (裁定 4). The
 * harness-side `pause` and the login persistence live in the server routes.
 */

const SECRET = 'gateway-takeover-test-secret';

function handle(): BrowserSessionHandle {
  return {
    sessionId: 'sess-takeover',
    providerKind: 'selfhost_playwright',
    workspaceId: 'ws-1',
    ownerActorId: 'actor-1',
    mode: 'automation',
    status: 'active',
    allowedDomains: [],
    viewport: { width: 1280, height: 800 },
    providerSessionRef: 'container-1',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

interface ProviderCalls {
  created: number;
  released: Array<{ sessionId: string; reason: string }>;
  statuses: Array<{ sessionId: string; status: BrowserSessionStatus }>;
  currentUrlCalls: number;
  userActivity: number;
}

function fakeProvider(calls: ProviderCalls): BrowserProviderPort {
  return {
    async createSession() {
      calls.created += 1;
      return handle();
    },
    async getSession() {
      return handle();
    },
    async releaseSession(sessionId: string, reason: string) {
      calls.released.push({ sessionId, reason });
    },
    async setSessionStatus(sessionId: string, status: BrowserSessionStatus) {
      calls.statuses.push({ sessionId, status });
    },
    async exportState(): Promise<SerializedBrowserState> {
      return {
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      };
    },
    async issueLiveViewTicket(params: { sessionId: string; interactive: boolean }) {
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
      return { url: 'https://example.com/account', title: 'Account', accessibilityTree: '', elements: [] };
    },
    async click() {
      return { url: 'https://example.com/account', title: 'Account' };
    },
    async fill() {
      return { url: 'https://example.com/account', title: 'Account' };
    },
    async extract() {
      return { content: '', truncated: false, url: 'https://example.com/account' };
    },
    // Extras the gateway uses through its optional cast.
    currentUrl: async () => {
      calls.currentUrlCalls += 1;
      return 'https://www.douyin.com/user/1';
    },
    noteUserActivity: () => {
      calls.userActivity += 1;
    },
  } as unknown as BrowserProviderPort;
}

function newCalls(): ProviderCalls {
  return { created: 0, released: [], statuses: [], currentUrlCalls: 0, userActivity: 0 };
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
  const text = (body.result?.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
  return { text, isError: body.result?.isError === true };
}

/** A fake node clock so the 30-minute idle window is deterministic. */
function makeClock() {
  let now = 1_000_000;
  let seq = 0;
  const timers = new Map<number, { due: number; fn: () => void; cleared: boolean }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      seq += 1;
      const id = seq;
      timers.set(id, { due: now + ms, fn, cleared: false });
      return { id, unref() {} } as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer: ReturnType<typeof setTimeout>) => {
      const id = (timer as unknown as { id: number }).id;
      const entry = timers.get(id);
      if (entry !== undefined) entry.cleared = true;
    },
    async advance(ms: number) {
      now += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (!entry.cleared && entry.due <= now) {
          entry.cleared = true;
          entry.fn();
          await flush();
          void id;
        }
      }
    },
    pending: () => [...timers.values()].filter((entry) => !entry.cleared).length,
  };
}

/** Drain microtasks and pending immediates so an async park/idle chain settles. */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function issueToken(gateway: ReturnType<typeof createBrowserMcpGateway>) {
  return gateway.issueToken({
    actorId: 'actor-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    nodeId: 'step-1',
    attempt: 1,
    allowedDomains: [],
  }).token;
}

describe('browser MCP gateway — operator takeover (WP4)', () => {
  it('announces a newly created session via onSessionCreated', async () => {
    const calls = newCalls();
    const created: Array<{ browserSessionId: string; currentUrl?: string; runId: string }> = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      onSessionCreated: (info) => {
        created.push(info);
      },
    });
    const token = issueToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    expect(created).toHaveLength(1);
    expect(created[0]?.browserSessionId).toBe('sess-takeover');
    expect(created[0]?.currentUrl).toBe('https://www.douyin.com/user/1');
    expect(created[0]?.runId).toBe('run-1');
  });

  it('parks the next browser tool on an operator_takeover wait and resumes with a re-snapshot notice', async () => {
    const calls = newCalls();
    const clock = makeClock();
    const checkpoints: OperatorTakeoverCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      operatorTakeoverIdleMs: 30 * 60 * 1000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onOperatorTakeoverWaiting: (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = issueToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    const sessionId = gateway.listSessions()[0]?.sessionId ?? '';
    expect(sessionId).toBe('sess-takeover');

    // The takeover request is accepted but nothing is parked yet.
    expect(gateway.requestOperatorTakeover(sessionId)).toBe('pausing');

    let settled = false;
    const parked = callTool(gateway, token, 'browser_click', { ref: 'e1' }).then((response) => {
      settled = true;
      return response;
    });
    // Let the microtask that publishes the checkpoint run; the tool must still be parked.
    await flush();
    expect(settled).toBe(false);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.checkpointKind).toBe('operator_takeover');
    expect(checkpoints[0]?.browserSessionId).toBe('sess-takeover');
    // A subsequent request now reports the wait is active.
    expect(gateway.requestOperatorTakeover(sessionId)).toBe('paused');

    // The operator hands control back; the parked tool returns the re-snapshot instruction.
    expect(gateway.resolveInterruption(sessionId, 'operator_takeover', 'resumed')).toBe(true);
    const { text, isError } = await toolText(await parked);
    expect(isError).toBe(false);
    expect(text).toContain('operator_takeover_resumed');
    expect(text).toContain('browser_snapshot');
  });

  it('a hand-back with no parked wait clears the flag so the next tool does not park', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const token = issueToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    const sessionId = gateway.listSessions()[0]?.sessionId ?? '';
    expect(gateway.requestOperatorTakeover(sessionId)).toBe('pausing');
    // No browser tool reached a boundary, so this resolves nothing but must clear the flag.
    expect(gateway.resolveInterruption(sessionId, 'operator_takeover', 'resumed')).toBe(false);

    let settled = false;
    const click = callTool(gateway, token, 'browser_click', { ref: 'e1' }).then((r) => {
      settled = true;
      return r;
    });
    await flush();
    expect(settled).toBe(true);
    const { isError } = await toolText(await click);
    expect(isError).toBe(false);
  });

  it('auto-stops and releases after the idle window elapses with no input', async () => {
    const calls = newCalls();
    const clock = makeClock();
    const idleStops: Array<{ browserSessionId: string; message: string }> = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      operatorTakeoverIdleMs: 30 * 60 * 1000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onOperatorIdleStop: (info) => {
        idleStops.push(info);
      },
    });
    const token = issueToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    const sessionId = gateway.listSessions()[0]?.sessionId ?? '';
    gateway.requestOperatorTakeover(sessionId);

    const parked = callTool(gateway, token, 'browser_click', { ref: 'e1' });
    await flush();

    // Just short of the window: nothing happens.
    await clock.advance(30 * 60 * 1000 - 1);
    expect(calls.released).toHaveLength(0);

    // Cross the window: the container is released and the idle-stop recorded.
    await clock.advance(1);
    const { text } = await toolText(await parked);
    expect(text).toContain('operator_takeover_stopped');
    expect(calls.released).toEqual([
      { sessionId: 'sess-takeover', reason: 'operator_takeover_idle_timeout' },
    ]);
    expect(idleStops).toHaveLength(1);
    expect(idleStops[0]?.message).toContain('人工接管 30 分钟无操作');
  });

  it('graces an expired browser MCP token by accumulated human-pause time (P0-3)', async () => {
    const calls = newCalls();
    const expiredToken = (gateway: ReturnType<typeof createBrowserMcpGateway>) =>
      gateway.issueToken({
        actorId: 'actor-1',
        workspaceId: 'ws-1',
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        allowedDomains: [],
        ttlSec: -5,
      }).token;

    const strict = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const denied = await callTool(strict, expiredToken(strict), 'browser_goto', {
      url: 'https://example.com/account',
    });
    expect(denied.status).toBe(401);

    const graced = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      pausedGraceMs: () => 60_000,
    });
    const accepted = await callTool(graced, expiredToken(graced), 'browser_goto', {
      url: 'https://example.com/account',
    });
    expect(accepted.status).toBe(200);
  });

  it('resets the idle window on user input so a driven takeover is not reaped', async () => {
    const calls = newCalls();
    const clock = makeClock();
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      operatorTakeoverIdleMs: 30 * 60 * 1000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    const token = issueToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    const sessionId = gateway.listSessions()[0]?.sessionId ?? '';
    gateway.requestOperatorTakeover(sessionId);
    const parked = callTool(gateway, token, 'browser_click', { ref: 'e1' });
    await flush();

    // Drive the idle window right to its edge, then a live input arrives and re-arms it.
    await clock.advance(30 * 60 * 1000 - 1);
    gateway.recordUserInput(sessionId);
    expect(calls.released).toHaveLength(0);

    // A further full window must pass before the re-armed timer stops it.
    await clock.advance(30 * 60 * 1000 - 1);
    expect(calls.released).toHaveLength(0);
    await clock.advance(1);
    const { text } = await toolText(await parked);
    expect(text).toContain('operator_takeover_stopped');
    expect(calls.userActivity).toBe(1);
  });
});
