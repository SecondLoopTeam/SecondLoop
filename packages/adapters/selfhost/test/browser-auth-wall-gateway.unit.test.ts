import { describe, expect, it } from 'vitest';
import type {
  BrowserCheckpoint,
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
} from '@secondloop/core';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';
import type { SelfhostBrowserSnapshot } from '../src/browser-provider.js';

/**
 * Gateway-side auth-wall flow (Issue #25 Cap2), with fake snapshots and timers.
 *
 * The two behaviours that matter: a `closable` wall gets exactly ONE deterministic close
 * attempt, and anything still blocked (forced login / captcha / slider / QR / a close that did
 * not clear it) immediately parks on a `browser_login` checkpoint instead of letting the model
 * loop. These run without a real browser by faking the provider's snapshot sequence.
 */

const SECRET = '{{SECRET_authwalltest}}';

const BASE_SNAPSHOT: BrowserPageSnapshot = {
  url: 'https://example.com/feed',
  title: 'Feed',
  accessibilityTree: '正常的页面内容',
  elements: [],
};

function handle(): BrowserSessionHandle {
  return {
    sessionId: 'sess-auth',
    providerKind: 'selfhost_playwright',
    workspaceId: 'ws-1',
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

interface FakeState {
  /** Each call to snapshot() pops the next entry; the last entry repeats. */
  snapshots: Array<SelfhostBrowserSnapshot>;
  dismissReturns: boolean;
  dismissCalls: number;
  statuses: BrowserSessionStatus[];
  released: string[];
}

function fakeProvider(state: FakeState): BrowserProviderPort & {
  dismissAuthWall(sessionId: string): Promise<boolean>;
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
    async setSessionStatus(_sessionId: string, status: BrowserSessionStatus) {
      state.statuses.push(status);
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
      return { url: BASE_SNAPSHOT.url, title: BASE_SNAPSHOT.title };
    },
    async snapshot() {
      const next = state.snapshots.length > 1 ? state.snapshots.shift() : state.snapshots[0];
      return next as SelfhostBrowserSnapshot;
    },
    async click() {
      return { url: BASE_SNAPSHOT.url, title: BASE_SNAPSHOT.title };
    },
    async fill() {
      return { url: BASE_SNAPSHOT.url, title: BASE_SNAPSHOT.title };
    },
    async extract() {
      return { content: '', truncated: false, url: BASE_SNAPSHOT.url };
    },
    async dismissAuthWall() {
      state.dismissCalls += 1;
      return state.dismissReturns;
    },
  };
}

function newState(overrides: Partial<FakeState>): FakeState {
  return {
    snapshots: [BASE_SNAPSHOT as SelfhostBrowserSnapshot],
    dismissReturns: false,
    dismissCalls: 0,
    statuses: [],
    released: [],
    ...overrides,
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
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    }),
  );
}

async function toolText(response: Response): Promise<{ text: string; isError: boolean }> {
  const body = (await response.json()) as {
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  };
  const first = body.result?.content?.[0];
  return { text: first?.text ?? '', isError: body.result?.isError === true };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForCheckpoints(checkpoints: BrowserCheckpoint[], count: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (checkpoints.length < count && Date.now() < deadline) await sleep(10);
}

function token(gateway: ReturnType<typeof createBrowserMcpGateway>): string {
  return gateway.issueToken({
    actorId: 'actor-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    allowedDomains: ['example.com'],
  }).token;
}

/**
 * A login pause re-publishes its checkpoint once as `suspended: true` after the wait elapses,
 * so the same pause appears twice. Count only the live (non-suspended) publish here.
 */
function liveCheckpoints(checkpoints: BrowserCheckpoint[]): BrowserCheckpoint[] {
  return checkpoints.filter(
    (checkpoint) => (checkpoint as { suspended?: boolean }).suspended !== true,
  );
}

const LOGIN_MODAL: NonNullable<BrowserPageSnapshot['authWall']> = {
  kind: 'login_modal',
  signals: ['login-modal', 'password-input', 'close-control'],
  closable: true,
};
const CAPTCHA_WALL: NonNullable<BrowserPageSnapshot['authWall']> = {
  kind: 'captcha',
  signals: ['captcha:iframe'],
  closable: false,
};

describe('gateway auth-wall flow — closable modal', () => {
  it('tries ONE close, still present → pauses for human login', async () => {
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: LOGIN_MODAL } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, authWall: LOGIN_MODAL } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });

    const pending = callTool(gateway, token(gateway), 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    // Exactly one deterministic close attempt, never a loop.
    expect(state.dismissCalls).toBe(1);
    // Still blocked → a browser_login checkpoint was published and the tool stays parked
    // (Issue #30: no human-login timeout).
    expect(liveCheckpoints(checkpoints)).toHaveLength(1);
    expect(liveCheckpoints(checkpoints)[0]?.checkpointKind).toBe('browser_login');
    await sleep(40);
    expect(state.released).toEqual([]);
    const checkpointId = liveCheckpoints(checkpoints)[0]?.checkpointId ?? '';
    expect(gateway.resolveInterruption('sess-auth', checkpointId, 'resumed')).toBe(true);
    const { text } = await toolText(await pending);
    expect(text).toContain('resumed');
    expect(text).toContain('login_modal');
    expect(text).toContain('browser_snapshot');
  });

  it('tries ONE close, now clear → returns the fresh snapshot without pausing', async () => {
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: LOGIN_MODAL } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, title: '已关闭遮罩' } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });

    const { text } = await toolText(await callTool(gateway, token(gateway), 'browser_snapshot'));

    expect(state.dismissCalls).toBe(1);
    expect(checkpoints).toHaveLength(0);
    expect(text).toContain('已关闭遮罩');
    expect(text).not.toContain('suspended_for_later');
  });
});

describe('gateway auth-wall flow — forced wall', () => {
  it('does not attempt to close a non-closable captcha and pauses immediately', async () => {
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: CAPTCHA_WALL } as SelfhostBrowserSnapshot],
      dismissReturns: true,
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });

    const pending = callTool(gateway, token(gateway), 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    expect(state.dismissCalls).toBe(0);
    expect(liveCheckpoints(checkpoints)).toHaveLength(1);
    expect(liveCheckpoints(checkpoints)[0]?.checkpointKind).toBe('challenge');
    const checkpointId = liveCheckpoints(checkpoints)[0]?.checkpointId ?? '';
    expect(gateway.resolveInterruption('sess-auth', checkpointId, 'resumed')).toBe(true);
    const { text } = await toolText(await pending);
    expect(text).toContain('resumed');
    expect(text).toContain('captcha');
  });

  it('also detects the wall after a goto navigation', async () => {
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: CAPTCHA_WALL } as SelfhostBrowserSnapshot],
      dismissReturns: false,
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });

    const pending = callTool(gateway, token(gateway), 'browser_goto', { url: 'https://example.com/feed' });
    await waitForCheckpoints(checkpoints, 1);
    expect(liveCheckpoints(checkpoints)).toHaveLength(1);
    expect(liveCheckpoints(checkpoints)[0]?.checkpointKind).toBe('challenge');
    const checkpointId = liveCheckpoints(checkpoints)[0]?.checkpointId ?? '';
    expect(gateway.resolveInterruption('sess-auth', checkpointId, 'resumed')).toBe(true);
    const { text } = await toolText(await pending);
    expect(text).toContain('resumed');
  });
});

describe('gateway auth-wall flow — low-confidence geometry never parks (R3 P0-4)', () => {
  it('emits challenge_detected once but lets the tool proceed (no checkpoint)', async () => {
    const LOW_SLIDER: NonNullable<BrowserPageSnapshot['authWall']> = {
      kind: 'slider',
      signals: ['slider:geometry'],
      closable: false,
      confidence: 'low',
    };
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: LOW_SLIDER } as SelfhostBrowserSnapshot],
    });
    const detected: Array<Record<string, unknown>> = [];
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onChallengeDetected: async (payload) => {
        detected.push(payload as Record<string, unknown>);
      },
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });

    const first = await toolText(await callTool(gateway, token(gateway), 'browser_snapshot'));
    expect(first.isError).toBe(false);
    expect(first.text).toContain('Feed');
    expect(checkpoints).toHaveLength(0);
    expect(detected).toHaveLength(1);
    expect(detected[0]).toMatchObject({ kind: 'slider', confidence: 'low' });

    // Second observation of the same URL does not spam the hint again.
    await toolText(await callTool(gateway, token(gateway), 'browser_snapshot'));
    expect(checkpoints).toHaveLength(0);
    expect(detected).toHaveLength(1);
  });
});

describe('gateway auth-wall recheck throttle is cleared after a challenge resolves (R3 P2-1)', () => {
  it('rechecks immediately on the next same-URL action instead of being blind for 3s', async () => {
    const HIGH_CAPTCHA: NonNullable<BrowserPageSnapshot['authWall']> = {
      kind: 'captcha',
      signals: ['captcha:iframe'],
      closable: false,
      confidence: 'high',
    };
    let snapshotCalls = 0;
    const checkpoints: BrowserCheckpoint[] = [];
    const baseProvider = fakeProvider(newState({}));
    const provider = {
      ...baseProvider,
      currentUrl: async () => BASE_SNAPSHOT.url,
      async snapshot() {
        snapshotCalls += 1;
        if (snapshotCalls === 1) {
          return { ...BASE_SNAPSHOT, authWall: HIGH_CAPTCHA } as SelfhostBrowserSnapshot;
        }
        return BASE_SNAPSHOT as SelfhostBrowserSnapshot;
      },
    } as unknown as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const sharedToken = token(gateway);

    // First click: the post-action recheck sees a challenge and parks on it.
    const first = callTool(gateway, sharedToken, 'browser_click', { selector: '#go' });
    await waitForCheckpoints(checkpoints, 1);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.checkpointKind).toBe('challenge');
    const checkpointId = checkpoints[0]?.checkpointId ?? '';
    expect(gateway.resolveInterruption('sess-auth', checkpointId, 'challenge_solved_once')).toBe(
      true,
    );
    await toolText(await first);
    expect(snapshotCalls).toBe(1);

    // Second click at the SAME URL within 3s must still recheck (throttle was cleared).
    await toolText(await callTool(gateway, sharedToken, 'browser_click', { selector: '#go' }));
    expect(snapshotCalls).toBe(2);
  });
});

describe('gateway auth-wall recheck — lightweight detector (Issue #57 M5)', () => {
  const SLIDER_WALL: NonNullable<BrowserPageSnapshot['authWall']> = {
    kind: 'slider',
    signals: ['slider:widget'],
    closable: false,
    confidence: 'high',
  };
  const LOGIN_WALL: NonNullable<BrowserPageSnapshot['authWall']> = {
    kind: 'login_wall',
    signals: ['login-text'],
    closable: false,
    confidence: 'medium',
  };

  function providerWithDetector(
    detected: SelfhostBrowserSnapshot['authWall'],
    counters: { snapshotCalls: number },
  ): BrowserProviderPort {
    const base = fakeProvider(newState({}));
    return {
      ...base,
      currentUrl: async () => BASE_SNAPSHOT.url,
      async snapshot() {
        counters.snapshotCalls += 1;
        return BASE_SNAPSHOT as SelfhostBrowserSnapshot;
      },
      async detectAuthWallForSession() {
        return detected ?? null;
      },
    } as unknown as BrowserProviderPort;
  }

  const cases: Array<[string, NonNullable<BrowserPageSnapshot['authWall']>, string, string]> = [
    ['captcha', CAPTCHA_WALL, 'challenge', 'captcha'],
    ['slider', SLIDER_WALL, 'challenge', 'slider'],
    ['login wall', LOGIN_WALL, 'browser_login', ''],
  ];

  for (const [label, wall, checkpointKind, challengeKind] of cases) {
    it(`still parks on a ${label} after click via detectAuthWallForSession, without a full snapshot`, async () => {
      const counters = { snapshotCalls: 0 };
      const checkpoints: BrowserCheckpoint[] = [];
      const gateway = createBrowserMcpGateway({
        provider: providerWithDetector(wall, counters),
        signingSecret: SECRET,
        onCheckpointWaiting: async (checkpoint) => {
          checkpoints.push(checkpoint);
        },
      });
      const sharedToken = token(gateway);

      const pending = callTool(gateway, sharedToken, 'browser_click', { selector: '#go' });
      await waitForCheckpoints(checkpoints, 1);
      const live = liveCheckpoints(checkpoints);
      expect(live[0]?.checkpointKind).toBe(checkpointKind);
      if (challengeKind !== '') {
        expect((live[0] as { challengeKind?: string }).challengeKind).toBe(challengeKind);
      }

      // Resolve so the parked tool call settles before the test ends.
      gateway.resolveInterruption(
        'sess-auth',
        live[0]?.checkpointId ?? '',
        checkpointKind === 'browser_login' ? 'resumed' : 'challenge_solved_once',
      );
      await toolText(await pending);

      // The lightweight detector replaced the whole-page snapshot on the recheck path.
      expect(counters.snapshotCalls).toBe(0);
    });
  }

  it('does not pause when the lightweight detector reports no wall', async () => {
    const counters = { snapshotCalls: 0 };
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: providerWithDetector(undefined, counters),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });

    const result = await toolText(
      await callTool(gateway, token(gateway), 'browser_click', { selector: '#go' }),
    );
    expect(result.isError).toBe(false);
    expect(liveCheckpoints(checkpoints)).toHaveLength(0);
    expect(counters.snapshotCalls).toBe(0);
  });
});
