import { describe, expect, it } from 'vitest';
import type {
  BrowserCheckpoint,
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
  OperatorTakeoverCheckpoint,
  SerializedBrowserState,
} from '@secondloop/core';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';

/**
 * Operator takeover at the gateway boundary (Issue #23 WP4; Issue #30 removed the 30-minute
 * idle auto-stop).
 *
 * The gateway-side half of the double gate: a browser tool boundary parks on
 * `operator_takeover` until an operator hand-back/stop or job release. The harness-side
 * `pause` and the login persistence live in the server routes.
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

/** Drain microtasks and pending immediates so an async park chain settles. */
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
    const checkpoints: OperatorTakeoverCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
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

  it('keeps a parked takeover waiting indefinitely until an operator decision (no 30-minute auto-stop)', async () => {
    const calls = newCalls();
    const gateway = createBrowserMcpGateway({ provider: fakeProvider(calls), signingSecret: SECRET });
    const token = issueToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    const sessionId = gateway.listSessions()[0]?.sessionId ?? '';
    gateway.requestOperatorTakeover(sessionId);
    let settled = false;
    const parked = callTool(gateway, token, 'browser_click', { ref: 'e1' }).then((response) => {
      settled = true;
      return response;
    });
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);
    expect(calls.released).toHaveLength(0);
    expect(gateway.resolveInterruption(sessionId, 'operator_takeover', 'resumed')).toBe(true);
    const { text } = await toolText(await parked);
    expect(text).toContain('operator_takeover_resumed');
    expect(calls.released).toHaveLength(0);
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


});

/* -------------------------------------------------------------------------- */
/* Issue #183 R1 06/07: serialization, atomic park, closed-session safety      */
/* -------------------------------------------------------------------------- */

describe('Issue #183 R1 06/07 — write serialization & interruption registration', () => {
  const CHALLENGE_WALL: NonNullable<BrowserPageSnapshot['authWall']> = {
    kind: 'captcha',
    signals: ['captcha:iframe'],
    closable: false,
    confidence: 'high',
  };

  async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async function createSession(
    gateway: ReturnType<typeof createBrowserMcpGateway>,
    token: string,
  ): Promise<string> {
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    return gateway.listSessions()[0]?.sessionId ?? '';
  }

  function challengeProvider(calls: ProviderCalls): BrowserProviderPort {
    return {
      ...fakeProvider(calls),
      currentUrl: async () => 'https://www.douyin.com/user/1',
      snapshot: async () => ({
        url: 'https://www.douyin.com/user/1',
        title: 'Douyin',
        accessibilityTree: '',
        elements: [],
        authWall: CHALLENGE_WALL,
      }),
    } as unknown as BrowserProviderPort;
  }

  it('registers pending interruption BEFORE publishing onCheckpointWaiting', async () => {
    const calls = newCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const interactiveAtPublish: boolean[] = [];
    let gateway!: ReturnType<typeof createBrowserMcpGateway>;
    gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
        interactiveAtPublish.push(gateway.isInteractiveAllowed(checkpoint.browserSessionId));
      },
    });
    const token = issueToken(gateway);
    const pending = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await waitFor(() => checkpoints.length === 1);
    expect(interactiveAtPublish).toEqual([true]);
    expect(gateway.resolveInterruption('sess-takeover', checkpoints[0]?.checkpointId, 'resumed')).toBe(
      true,
    );
    await toolText(await pending);
  });

  it('registers operator takeover pending BEFORE publishing onOperatorTakeoverWaiting', async () => {
    const calls = newCalls();
    const interactiveAtPublish: boolean[] = [];
    let gateway!: ReturnType<typeof createBrowserMcpGateway>;
    gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      onOperatorTakeoverWaiting: async (checkpoint) => {
        interactiveAtPublish.push(gateway.isInteractiveAllowed(checkpoint.browserSessionId));
      },
    });
    const token = issueToken(gateway);
    const sessionId = await createSession(gateway, token);
    expect(sessionId).toBe('sess-takeover');
    gateway.requestOperatorTakeover(sessionId);
    const parked = callTool(gateway, token, 'browser_click', { ref: 'e1' });
    await waitFor(() => interactiveAtPublish.length === 1);
    expect(interactiveAtPublish).toEqual([true]);
    expect(gateway.resolveInterruption(sessionId, 'operator_takeover', 'resumed')).toBe(true);
    await toolText(await parked);
  });

  it('does not let a second tool bypass an active operator takeover wait', async () => {
    const calls = newCalls();
    let clickCount = 0;
    const provider = {
      ...fakeProvider(calls),
      async click() {
        clickCount += 1;
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const token = issueToken(gateway);
    const sessionId = await createSession(gateway, token);
    gateway.requestOperatorTakeover(sessionId);

    let firstSettled = false;
    let secondSettled = false;
    const first = callTool(gateway, token, 'browser_click', { ref: 'e1' }).then((r) => {
      firstSettled = true;
      return r;
    });
    await flush();
    const second = callTool(gateway, token, 'browser_click', { ref: 'e2' }).then((r) => {
      secondSettled = true;
      return r;
    });
    await flush();
    // Neither tool may mutate the page while the operator owns it.
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);
    expect(clickCount).toBe(0);

    expect(gateway.resolveInterruption(sessionId, 'operator_takeover', 'resumed')).toBe(true);
    const firstResult = await toolText(await first);
    expect(firstResult.text).toContain('operator_takeover_resumed');
    // The queued second call executes only after the hand-back.
    await toolText(await second);
    expect(clickCount).toBe(1);
    expect(secondSettled).toBe(true);
  });

  it('serializes concurrent writes on the same session with no overlap', async () => {
    const calls = newCalls();
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const provider = {
      ...fakeProvider(calls),
      async click() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push('start');
        await new Promise((resolve) => setTimeout(resolve, 25));
        events.push('end');
        active -= 1;
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const token = issueToken(gateway);
    const responses = await Promise.all([
      callTool(gateway, token, 'browser_click', { ref: 'e1' }),
      callTool(gateway, token, 'browser_click', { ref: 'e2' }),
    ]);
    expect(maxActive).toBe(1);
    expect(events).toEqual(['start', 'end', 'start', 'end']);
    for (const response of responses) {
      const { isError } = await toolText(response);
      expect(isError).toBe(false);
    }
  });

  it('excludes a tool parked in a human wait from the executable in-flight count', async () => {
    const calls = newCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    let releaseFill!: () => void;
    const fillGate = new Promise<void>((resolve) => {
      releaseFill = resolve;
    });
    let fillStarted = false;
    const provider = {
      ...fakeProvider(calls),
      async fill() {
        fillStarted = true;
        await fillGate;
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = issueToken(gateway);
    const sessionId = await createSession(gateway, token);

    // While a real write is executing it counts as in flight.
    const fill = callTool(gateway, token, 'browser_fill', { ref: 'e1', value: 'hello' });
    await waitFor(() => fillStarted);
    expect(gateway.hasToolInFlight(sessionId)).toBe(true);
    releaseFill();
    await toolText(await fill);
    expect(gateway.hasToolInFlight(sessionId)).toBe(false);

    // While a tool is parked in a human wait it is not an executable in-flight write.
    const login = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await waitFor(() => checkpoints.length === 1);
    expect(gateway.hasToolInFlight(sessionId)).toBe(false);
    expect(gateway.isInteractiveAllowed(sessionId)).toBe(true);
    gateway.resolveInterruption(sessionId, checkpoints[0]?.checkpointId, 'resumed');
    await toolText(await login);
    expect(gateway.hasToolInFlight(sessionId)).toBe(false);
  });

  it('never reports a suspended_for_later challenge wait as challenge_solved_once telemetry', async () => {
    const calls = newCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const resolutions: Array<{ decision: string }> = [];
    const gateway = createBrowserMcpGateway({
      provider: challengeProvider(calls),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      onChallengeResolution: (payload) => {
        resolutions.push({ decision: payload.decision });
      },
    });
    const token = issueToken(gateway);
    const pending = callTool(gateway, token, 'browser_snapshot');
    await waitFor(() => checkpoints.length === 1);
    expect(
      gateway.resolveInterruption('sess-takeover', checkpoints[0]?.checkpointId, 'suspended_for_later'),
    ).toBe(true);
    const { text } = await toolText(await pending);
    expect(text).toContain('suspended_for_later');
    expect(resolutions.filter((r) => r.decision === 'challenge_solved_once')).toHaveLength(0);
  });

  it('abortSessionInterruptions ends a parked challenge immediately without solved_once telemetry', async () => {
    const calls = newCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const resolutions: Array<{ decision: string }> = [];
    const gateway = createBrowserMcpGateway({
      provider: challengeProvider(calls),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      onChallengeResolution: (payload) => {
        resolutions.push({ decision: payload.decision });
      },
    });
    const token = issueToken(gateway);
    const pending = callTool(gateway, token, 'browser_snapshot');
    await waitFor(() => checkpoints.length === 1);
    gateway.abortSessionInterruptions('sess-takeover', 'browser_closed');
    const { text } = await toolText(await pending);
    expect(text).toContain('suspended_for_later');
    expect(resolutions).toHaveLength(0);
  });

  it('terminates immediately when a wait is registered after the session closed', async () => {
    const calls = newCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const resolutions: Array<{ decision: string }> = [];
    let gateway!: ReturnType<typeof createBrowserMcpGateway>;
    let abortOnSnapshot = false;
    const base = fakeProvider(calls);
    const provider = {
      ...base,
      currentUrl: async () => 'https://www.douyin.com/user/1',
      snapshot: async () => {
        if (abortOnSnapshot) {
          gateway.abortSessionInterruptions('sess-takeover', 'session_closed');
        }
        return {
          url: 'https://www.douyin.com/user/1',
          title: 'Douyin',
          accessibilityTree: '',
          elements: [],
          ...(abortOnSnapshot ? { authWall: CHALLENGE_WALL } : {}),
        };
      },
    } as unknown as BrowserProviderPort;
    gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      onChallengeResolution: (payload) => {
        resolutions.push({ decision: payload.decision });
      },
    });
    const token = issueToken(gateway);
    // Create the session first (no auth wall yet).
    await toolText(await callTool(gateway, token, 'browser_snapshot'));
    abortOnSnapshot = true;
    const { text } = await toolText(await callTool(gateway, token, 'browser_snapshot'));
    expect(text).toContain('suspended_for_later');
    expect(checkpoints).toHaveLength(0);
    expect(resolutions).toHaveLength(0);
  });

  it('abortSessionInterruptions resolves a parked operator takeover wait (no hang)', async () => {
    const calls = newCalls();
    let published = false;
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      onOperatorTakeoverWaiting: async () => {
        published = true;
      },
    });
    const token = issueToken(gateway);
    const sessionId = await createSession(gateway, token);
    gateway.requestOperatorTakeover(sessionId);
    const parked = callTool(gateway, token, 'browser_click', { ref: 'e1' });
    await waitFor(() => published);
    gateway.abortSessionInterruptions(sessionId, 'browser_closed');
    const { text } = await toolText(await parked);
    expect(text).toContain('operator_takeover_stopped');
    expect(gateway.listSessions()).toHaveLength(0);
  });

  it('abortSessionInterruptions cancels a queued tool instead of running it on the closed session', async () => {
    const calls = newCalls();
    let published = false;
    let clickCount = 0;
    const provider = {
      ...fakeProvider(calls),
      async click() {
        clickCount += 1;
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onOperatorTakeoverWaiting: async () => {
        published = true;
      },
    });
    const token = issueToken(gateway);
    const sessionId = await createSession(gateway, token);
    gateway.requestOperatorTakeover(sessionId);
    const first = callTool(gateway, token, 'browser_click', { ref: 'e1' });
    await waitFor(() => published);
    let secondSettled = false;
    const second = callTool(gateway, token, 'browser_click', { ref: 'e2' }).then((r) => {
      secondSettled = true;
      return r;
    });
    await flush();
    expect(secondSettled).toBe(false);
    gateway.abortSessionInterruptions(sessionId, 'browser_closed');
    const firstResult = await toolText(await first);
    expect(firstResult.text).toContain('operator_takeover_stopped');
    const secondResult = await toolText(await second);
    expect(secondResult.text).toContain('suspended_for_later');
    expect(clickCount).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #183 R2: 06 fence, 02 reopen, 05 interactive, N5 park generations, 03 */
/* -------------------------------------------------------------------------- */

describe('Issue #183 R2 — human-pause fence / reopen binding / N5 park races', () => {
  async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it('06: a browser_click sent during request_human_login is rejected with zero provider.click calls', async () => {
    const calls = newCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    let clickCount = 0;
    const provider = {
      ...fakeProvider(calls),
      async click() {
        clickCount += 1;
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = issueToken(gateway);
    const login = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await waitFor(() => checkpoints.length === 1);

    const blocked = await toolText(await callTool(gateway, token, 'browser_click', { ref: 'e1' }));
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain('human_wait_active');
    expect(clickCount).toBe(0);

    expect(gateway.resolveInterruption('sess-takeover', checkpoints[0]?.checkpointId, 'resumed')).toBe(
      true,
    );
    const loginResult = await toolText(await login);
    expect(loginResult.isError).toBe(false);
    expect(loginResult.text).toContain('resumed');
    expect(clickCount).toBe(0);
  });

  it('06: a browser_click sent during a challenge wait is rejected with zero provider.click calls', async () => {
    const calls = newCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    let clickCount = 0;
    const challengeWall: NonNullable<BrowserPageSnapshot['authWall']> = {
      kind: 'captcha',
      signals: ['captcha:iframe'],
      closable: false,
      confidence: 'high',
    };
    const provider = {
      ...fakeProvider(calls),
      async click() {
        clickCount += 1;
        return { url: 'https://www.douyin.com/user/1', title: 'Douyin' };
      },
      async snapshot() {
        return {
          url: 'https://www.douyin.com/user/1',
          title: 'Douyin',
          accessibilityTree: '',
          elements: [],
          authWall: challengeWall,
        };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = issueToken(gateway);
    const pending = callTool(gateway, token, 'browser_snapshot');
    await waitFor(() => checkpoints.length === 1);

    const blocked = await toolText(await callTool(gateway, token, 'browser_click', { ref: 'e1' }));
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain('human_wait_active');
    expect(clickCount).toBe(0);

    expect(gateway.resolveInterruption('sess-takeover', checkpoints[0]?.checkpointId, 'resumed')).toBe(
      true,
    );
    const resumed = await toolText(await pending);
    expect(resumed.isError).toBe(false);
    expect(resumed.text).toContain('resumed');
    expect(clickCount).toBe(0);
  });

  it('06: after a human decision the original continuation completes before any new write runs', async () => {
    const calls = newCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const events: string[] = [];
    let clickCount = 0;
    const provider = {
      ...fakeProvider(calls),
      async setSessionStatus(sessionId: string, status: BrowserSessionStatus) {
        calls.statuses.push({ sessionId, status });
        events.push(`status:${status}`);
      },
      async click() {
        clickCount += 1;
        events.push('click');
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = issueToken(gateway);
    const login = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await waitFor(() => checkpoints.length === 1);
    const blocked = await toolText(await callTool(gateway, token, 'browser_click', { ref: 'e1' }));
    expect(blocked.isError).toBe(true);
    expect(events).toEqual(['status:awaiting_human_login']);

    expect(gateway.resolveInterruption('sess-takeover', checkpoints[0]?.checkpointId, 'resumed')).toBe(
      true,
    );
    await toolText(await login);
    expect(events).toEqual(['status:awaiting_human_login', 'status:active']);
    expect(clickCount).toBe(0);

    const click = await toolText(await callTool(gateway, token, 'browser_click', { ref: 'e1' }));
    expect(click.isError).toBe(false);
    expect(events).toEqual(['status:awaiting_human_login', 'status:active', 'click']);
    expect(clickCount).toBe(1);
  });

  it('02: markSessionReopened reuses the same session id after OS disconnect but not after explicit release', async () => {
    const calls = newCalls();
    const provider = {
      ...fakeProvider(calls),
      async createSession() {
        calls.created += 1;
        return { ...handle(), sessionId: `sess-${String(calls.created)}` };
      },
      async getSession(sessionId: string) {
        return { ...handle(), sessionId };
      },
      async click() {
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const token = issueToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    expect(gateway.listSessions()[0]?.sessionId).toBe('sess-1');

    // OS-level disconnect (not an explicit release) saves a recoverable binding.
    gateway.abortSessionInterruptions('sess-1', 'browser_disconnected');
    expect(gateway.listSessions()).toHaveLength(0);
    gateway.markSessionReopened('sess-1');
    expect(gateway.listSessions()[0]?.sessionId).toBe('sess-1');
    await callTool(gateway, token, 'browser_click', { ref: 'e1' });
    expect(calls.created).toBe(1);
    expect(gateway.listSessions()[0]?.sessionId).toBe('sess-1');

    // An explicit release invalidates the recoverable binding; reopen must not resurrect it.
    gateway.abortSessionInterruptions('sess-1', 'browser_disconnected');
    await gateway.releaseJobSession('ws-1', 'run-1', 'step-1', 1, 'step_finished');
    gateway.markSessionReopened('sess-1');
    expect(gateway.listSessions()).toHaveLength(0);
    await callTool(gateway, token, 'browser_click', { ref: 'e1' });
    expect(calls.created).toBe(2);
    expect(gateway.listSessions()[0]?.sessionId).toBe('sess-2');
  });

  it('05: isInteractiveAllowed fails closed except for a tracked live pending/operator wait', async () => {
    const calls = newCalls();
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(calls),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = issueToken(gateway);
    expect(gateway.isInteractiveAllowed('unknown-session')).toBe(false);

    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    const sessionId = gateway.listSessions()[0]?.sessionId ?? '';
    expect(sessionId).toBe('sess-takeover');
    expect(gateway.isInteractiveAllowed(sessionId)).toBe(false);

    // A requested-but-not-yet-parked takeover is not an interactive exemption yet.
    expect(gateway.requestOperatorTakeover(sessionId)).toBe('pausing');
    expect(gateway.isInteractiveAllowed(sessionId)).toBe(false);
    const parked = callTool(gateway, token, 'browser_click', { ref: 'e1' });
    await waitFor(() => gateway.isInteractiveAllowed(sessionId));
    expect(gateway.isInteractiveAllowed(sessionId)).toBe(true);
    expect(gateway.resolveInterruption(sessionId, 'operator_takeover', 'resumed')).toBe(true);
    await toolText(await parked);
    expect(gateway.isInteractiveAllowed(sessionId)).toBe(false);

    const login = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await waitFor(() => checkpoints.length === 1);
    expect(gateway.isInteractiveAllowed(sessionId)).toBe(true);
    expect(gateway.resolveInterruption(sessionId, checkpoints[0]?.checkpointId, 'resumed')).toBe(true);
    await toolText(await login);
    expect(gateway.isInteractiveAllowed(sessionId)).toBe(false);

    gateway.abortSessionInterruptions(sessionId, 'browser_closed');
    expect(gateway.isInteractiveAllowed(sessionId)).toBe(false);
  });

  it('N5: a late park after a quick human decision neither writes awaiting status nor leaves a dangling wait', async () => {
    const calls = newCalls();
    let releasePark!: () => void;
    const parkGate = new Promise<void>((resolve) => {
      releasePark = resolve;
    });
    let callbackEntered = false;
    let clickCount = 0;
    const provider = {
      ...fakeProvider(calls),
      async click() {
        clickCount += 1;
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async () => {
        callbackEntered = true;
        await parkGate;
      },
    });
    const token = issueToken(gateway);
    const login = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await waitFor(() => callbackEntered);

    // Decide before the slow publish callback returns.
    expect(gateway.resolveInterruption('sess-takeover', 'browser_login', 'resumed')).toBe(true);
    releasePark();
    const result = await toolText(await login);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('resumed');
    expect(calls.statuses.map((entry) => entry.status)).not.toContain('awaiting_human_login');
    expect(gateway.isInteractiveAllowed('sess-takeover')).toBe(false);

    const click = await toolText(await callTool(gateway, token, 'browser_click', { ref: 'e1' }));
    expect(click.isError).toBe(false);
    expect(clickCount).toBe(1);
  });

  it('N5: a decision during a slow awaiting-status write leaves the session active, not awaiting', async () => {
    const calls = newCalls();
    let releaseAwaiting!: () => void;
    let awaitingStarted = false;
    const awaitingGate = new Promise<void>((resolve) => {
      releaseAwaiting = resolve;
    });
    let clickCount = 0;
    const provider = {
      ...fakeProvider(calls),
      async setSessionStatus(sessionId: string, status: BrowserSessionStatus) {
        calls.statuses.push({ sessionId, status });
        if (status === 'awaiting_human_login') {
          awaitingStarted = true;
          await awaitingGate;
        }
      },
      async click() {
        clickCount += 1;
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const token = issueToken(gateway);
    const login = callTool(gateway, token, 'request_human_login', { reason: '需要登录' });
    await waitFor(() => awaitingStarted);

    expect(gateway.resolveInterruption('sess-takeover', 'browser_login', 'resumed')).toBe(true);
    releaseAwaiting();
    const result = await toolText(await login);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('resumed');
    const statuses = calls.statuses.map((entry) => entry.status);
    expect(statuses[statuses.length - 1]).toBe('active');
    expect(gateway.isInteractiveAllowed('sess-takeover')).toBe(false);

    await toolText(await callTool(gateway, token, 'browser_click', { ref: 'e1' }));
    expect(clickCount).toBe(1);
  });

  it('N5: a late operator-takeover park after hand-back does not overwrite active status', async () => {
    const calls = newCalls();
    let releasePark!: () => void;
    const parkGate = new Promise<void>((resolve) => {
      releasePark = resolve;
    });
    let callbackEntered = false;
    let clickCount = 0;
    const provider = {
      ...fakeProvider(calls),
      async click() {
        clickCount += 1;
        return { url: 'https://example.com/account', title: 'Account' };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onOperatorTakeoverWaiting: async () => {
        callbackEntered = true;
        await parkGate;
      },
    });
    const token = issueToken(gateway);
    await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' });
    const sessionId = gateway.listSessions()[0]?.sessionId ?? '';
    expect(sessionId).toBe('sess-takeover');
    gateway.requestOperatorTakeover(sessionId);
    const parked = callTool(gateway, token, 'browser_click', { ref: 'e1' });
    await waitFor(() => callbackEntered);

    expect(gateway.resolveInterruption(sessionId, 'operator_takeover', 'resumed')).toBe(true);
    releasePark();
    const result = await toolText(await parked);
    expect(result.text).toContain('operator_takeover_resumed');
    expect(calls.statuses.map((entry) => entry.status)).not.toContain('awaiting_human_login');
    expect(gateway.isInteractiveAllowed(sessionId)).toBe(false);

    await toolText(await callTool(gateway, token, 'browser_click', { ref: 'e2' }));
    expect(clickCount).toBe(1);
  });

  it('03: first-site state injection asks the provider to preserve a persistent root context', async () => {
    const calls = newCalls();
    let injectCall:
      | {
          sessionId: string;
          state: SerializedBrowserState;
          options?: { targetUrl?: string; preserveRootContext?: boolean };
        }
      | undefined;
    const provider = {
      ...fakeProvider(calls),
      async injectState(
        sessionId: string,
        state: SerializedBrowserState,
        options?: { targetUrl?: string; preserveRootContext?: boolean },
      ) {
        injectCall = { sessionId, state, ...(options === undefined ? {} : { options }) };
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      resolveSiteSession: async () => ({
        profileKey: 'site-key',
        state: {
          schemaVersion: 1,
          storageState: { cookies: [], origins: [] },
          sessionStorageByOrigin: {},
          capturedAt: new Date().toISOString(),
        },
      }),
    });
    const token = issueToken(gateway);
    const result = await toolText(
      await callTool(gateway, token, 'browser_goto', { url: 'https://example.com/account' }),
    );
    expect(result.isError).toBe(false);
    expect(injectCall?.sessionId).toBe('sess-takeover');
    expect(injectCall?.options).toEqual({
      targetUrl: 'https://example.com/account',
      preserveRootContext: true,
    });
  });
});
