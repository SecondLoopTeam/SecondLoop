import { describe, expect, it, vi } from 'vitest';
import type {
  AuthWallEvidence,
  BrowserCheckpoint,
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
} from '@secondloop/core';
import {
  AUTH_WALL_PENDING_TTL_MS,
  classifyAuthWallUrgency,
  createBrowserMcpGateway,
  shouldAdjudicateWithVision,
} from '../src/browser-mcp-gateway.js';
import type { AuthWallDismissResult, SelfhostBrowserSnapshot } from '../src/browser-provider.js';

/**
 * Gateway-side auth-wall flow (Issue #25 Cap2 / #111 L2), with fake snapshots and timers.
 *
 * The behaviours that matter after #111:
 *  - a *real* login modal (visible auth control) is never auto-clicked (`unsafe_real_wall`);
 *  - a provably-safe non-blocking overlay is clicked ONCE, then short-polled; still-present →
 *    park, cleared → continue;
 *  - per-session signature dedupe: a repeat signature is not re-clicked (`already_attempted`), a
 *    re-appearance after a clear is not clicked (`reappeared`), and the auto-dismiss cap holds;
 *  - the sanitised `AuthWallEvidence` reaches all three faces: the DB persist callback, the
 *    checkpoint payload and the tool result.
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

type Wall = NonNullable<BrowserPageSnapshot['authWall']>;

/** Issue #111 L2: a provably-safe, non-blocking login overlay (no real auth control). */
function safeLoginModal(overrides: Partial<Wall> = {}): Wall {
  return {
    kind: 'login_modal',
    signals: ['login-modal', 'close-control'],
    closable: true,
    confidence: 'high',
    evidence: {
      schemaVersion: 1,
      evaluatedAt: new Date(0).toISOString(),
      detector: 'rules',
      branch: 'login_modal',
      kind: 'login_modal',
      confidence: 'high',
      signals: ['login_modal', 'login'],
      candidate: {
        descriptor: 'div role=dialog',
        coveredRatio: 0.1,
        hitRatio: 0.1,
        viewportRatio: 0.12,
        ariaModal: false,
        hasVisiblePassword: false,
        hasVisibleQr: false,
        hasVisibleSso: false,
        hasVisibleAuthControl: false,
        closable: true,
      },
    },
    ...overrides,
  };
}

/** A real login modal: it carries a visible password field, so it must never be auto-clicked. */
const REAL_LOGIN_MODAL: Wall = {
  kind: 'login_modal',
  signals: ['login-modal', 'password-input', 'close-control'],
  closable: true,
  confidence: 'high',
  evidence: {
    schemaVersion: 1,
    evaluatedAt: new Date(0).toISOString(),
    detector: 'rules',
    branch: 'login_modal',
    kind: 'login_modal',
    confidence: 'high',
    signals: ['login_modal', 'login', 'login_form'],
    candidate: {
      descriptor: 'div role=dialog',
      coveredRatio: 1,
      hitRatio: 0.4,
      viewportRatio: 1,
      ariaModal: true,
      hasVisiblePassword: true,
      hasVisibleQr: false,
      hasVisibleSso: false,
      hasVisibleAuthControl: true,
      closable: true,
    },
  },
};

const CAPTCHA_WALL: Wall = {
  kind: 'captcha',
  signals: ['captcha:iframe'],
  closable: false,
};

interface FakeState {
  /** Each call to snapshot() pops the next entry; the last entry repeats. */
  snapshots: Array<SelfhostBrowserSnapshot>;
  dismissReturns: boolean;
  dismissCalls: number;
  /** Optional queue for `detectAuthWallForSession` (poll path); last entry repeats. */
  detectSequence?: Array<Wall | null>;
  /** Optional override for the detailed dismiss result. */
  dismissDetailed?: AuthWallDismissResult;
  statuses: BrowserSessionStatus[];
  released: string[];
}

function fakeProvider(
  state: FakeState,
): BrowserProviderPort & {
  dismissAuthWall(sessionId: string): Promise<boolean>;
  dismissAuthWallDetailed?(sessionId: string): Promise<AuthWallDismissResult>;
  detectAuthWallForSession?(sessionId: string): Promise<Wall | null>;
  screenshotForAdjudication(sessionId: string): Promise<{ base64: string; mimeType: string }>;
} {
  const h = handle();
  const base: BrowserProviderPort & {
    dismissAuthWall(sessionId: string): Promise<boolean>;
    dismissAuthWallDetailed?(sessionId: string): Promise<AuthWallDismissResult>;
    detectAuthWallForSession?(sessionId: string): Promise<Wall | null>;
    screenshotForAdjudication(sessionId: string): Promise<{ base64: string; mimeType: string }>;
  } = {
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
    async screenshotForAdjudication() {
      return { base64: 'ZmFrZS1zY3JlZW4=', mimeType: 'image/jpeg' };
    },
  };
  if (state.dismissDetailed !== undefined) {
    const detailed = state.dismissDetailed;
    base.dismissAuthWallDetailed = async () => {
      state.dismissCalls += 1;
      return detailed;
    };
  }
  if (state.detectSequence !== undefined) {
    const seq = state.detectSequence;
    base.detectAuthWallForSession = async () => {
      const next = seq.length > 1 ? seq.shift() : seq[0];
      return next ?? null;
    };
  }
  return base;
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
  const deadline = Date.now() + 5_000;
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

describe('gateway auth-wall flow — safe closable modal', () => {
  it('tries ONE close, still present → pauses for human login', async () => {
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: safeLoginModal() } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, authWall: safeLoginModal() } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });

    const pending = callTool(gateway, token(gateway), 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    // Exactly one deterministic close attempt, never a loop.
    expect(state.dismissCalls).toBe(1);
    expect(liveCheckpoints(checkpoints)).toHaveLength(1);
    expect(liveCheckpoints(checkpoints)[0]?.checkpointKind).toBe('browser_login');
    // The sanitised evidence reached the DB persist callback and the checkpoint payload.
    expect(persisted.length).toBeGreaterThanOrEqual(1);
    expect(persisted[persisted.length - 1]?.kind).toBe('login_modal');
    const checkpointEvidence = (liveCheckpoints(checkpoints)[0] as { authWallEvidence?: AuthWallEvidence })
      .authWallEvidence;
    expect(checkpointEvidence?.kind).toBe('login_modal');
    const checkpointId = liveCheckpoints(checkpoints)[0]?.checkpointId ?? '';
    expect(gateway.resolveInterruption('sess-auth', checkpointId, 'resumed')).toBe(true);
    const { text } = await toolText(await pending);
    expect(text).toContain('resumed');
    expect(text).toContain('login_modal');
    // Tool result also carries the sanitised evidence.
    expect(text).toContain('"evidence"');
  });

  it('tries ONE close, now clear → returns the fresh snapshot without pausing', async () => {
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: safeLoginModal() } as SelfhostBrowserSnapshot,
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

describe('gateway auth-wall flow — real login modal is never auto-clicked (unsafe_real_wall)', () => {
  it('does not close a real login modal with a visible password field', async () => {
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: REAL_LOGIN_MODAL } as SelfhostBrowserSnapshot],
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
    expect(liveCheckpoints(checkpoints)[0]?.checkpointKind).toBe('browser_login');
    expect((liveCheckpoints(checkpoints)[0] as { reason?: string }).reason).toContain('禁止自动关闭');
    const checkpointId = liveCheckpoints(checkpoints)[0]?.checkpointId ?? '';
    expect(gateway.resolveInterruption('sess-auth', checkpointId, 'resumed')).toBe(true);
    const { text } = await toolText(await pending);
    expect(text).toContain('login_modal');
    // The dismiss reason recorded on the tool result is the explicit unsafe code.
    expect(text).toContain('unsafe_real_wall');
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
    const LOW_SLIDER: Wall = {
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

    await toolText(await callTool(gateway, token(gateway), 'browser_snapshot'));
    expect(checkpoints).toHaveLength(0);
    expect(detected).toHaveLength(1);
  });
});

describe('gateway auth-wall recheck throttle is cleared after a challenge resolves (R3 P2-1)', () => {
  it('rechecks immediately on the next same-URL action instead of being blind for 3s', async () => {
    const HIGH_CAPTCHA: Wall = {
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

    await toolText(await callTool(gateway, sharedToken, 'browser_click', { selector: '#go' }));
    expect(snapshotCalls).toBe(2);
  });
});

describe('gateway auth-wall recheck — lightweight detector (Issue #57 M5)', () => {
  const SLIDER_WALL: Wall = {
    kind: 'slider',
    signals: ['slider:widget'],
    closable: false,
    confidence: 'high',
  };
  const LOGIN_WALL: Wall = {
    kind: 'login_wall',
    signals: ['url:login', 'password-input', 'login-text'],
    closable: false,
    confidence: 'medium',
    evidence: {
      schemaVersion: 1,
      evaluatedAt: new Date(0).toISOString(),
      detector: 'rules',
      branch: 'login_wall',
      kind: 'login_wall',
      confidence: 'medium',
      signals: ['login_wall', 'login', 'login_form'],
      candidate: {
        hasVisiblePassword: true,
        hasVisibleAuthControl: true,
        closable: false,
      },
    },
  };

  function providerWithDetector(
    detected: Wall | undefined,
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

  const cases: Array<[string, Wall, string, string]> = [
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

      gateway.resolveInterruption(
        'sess-auth',
        live[0]?.checkpointId ?? '',
        checkpointKind === 'browser_login' ? 'resumed' : 'challenge_solved_once',
      );
      await toolText(await pending);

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

describe('gateway auth-wall flow — short-poll clear, timeout and reappear (Issue #111 L2)', () => {
  it('first check present, second check gone → cleared via the lightweight poll', async () => {
    // snapshot(): first returns the wall, then the plain page. detectAuthWallForSession: wall on
    // the first poll, then no wall twice → cleared.
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: safeLoginModal() } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, title: '已关闭' } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
      detectSequence: [safeLoginModal(), null],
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
    expect(text).toContain('已关闭');
  });

  it('dismiss that never clears → park once; the same signature is not clicked again', async () => {
    // Always-present wall → the short poll times out, park. A second call at the same URL/signature
    // must NOT click again (already_attempted) and park immediately.
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: safeLoginModal() } as SelfhostBrowserSnapshot],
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
    const sharedToken = token(gateway);

    const first = callTool(gateway, sharedToken, 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    expect(state.dismissCalls).toBe(1);
    gateway.resolveInterruption('sess-auth', liveCheckpoints(checkpoints)[0]?.checkpointId ?? '', 'resumed');
    const firstText = await toolText(await first);
    expect(firstText.text).toContain('login_modal');

    // Second observation of the SAME signature: no second click.
    const second = callTool(gateway, sharedToken, 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 2);
    expect(state.dismissCalls).toBe(1);
    const secondLive = liveCheckpoints(checkpoints)[1];
    expect(secondLive?.checkpointKind).toBe('browser_login');
    expect((secondLive as { reason?: string }).reason).toContain('不再重复点击');
    gateway.resolveInterruption('sess-auth', secondLive?.checkpointId ?? '', 'resumed');
    const secondText = await toolText(await second);
    expect(secondText.text).toContain('already_attempted');
  });

  it('re-detect after a clear → reappeared, not clicked again', async () => {
    // First call: clears.
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: safeLoginModal() } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, title: '已关闭' } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, authWall: safeLoginModal() } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
      detectSequence: [null],
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const sharedToken = token(gateway);

    const first = await toolText(await callTool(gateway, sharedToken, 'browser_snapshot'));
    expect(state.dismissCalls).toBe(1);
    expect(first.text).toContain('已关闭');

    // The wall re-appears; the gateway parks without a second click.
    const second = callTool(gateway, sharedToken, 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    expect(state.dismissCalls).toBe(1);
    const live = liveCheckpoints(checkpoints)[0];
    expect(live?.checkpointKind).toBe('browser_login');
    expect((live as { reason?: string }).reason).toContain('再次弹出');
    gateway.resolveInterruption('sess-auth', live?.checkpointId ?? '', 'resumed');
    const secondText = await toolText(await second);
    expect(secondText.text).toContain('reappeared');
  });

  it('records the sanitised evidence on all three faces without raw page text', async () => {
    // A raw-value-bearing descriptor is smuggled into the candidate; the sanitizer must strip
    // every non-whitelisted token, so it never survives on any face (DB / checkpoint / tool).
    const RAW = 'example@secret.test hunter2';
    const base = safeLoginModal();
    const wall = {
      ...base,
      evidence: {
        ...base.evidence!,
        candidate: { ...base.evidence!.candidate!, descriptor: `div ${RAW}` },
      },
    } as Wall;
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const pending = callTool(gateway, token(gateway), 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    const live = liveCheckpoints(checkpoints)[0];
    const checkpointEvidence = (live as { authWallEvidence?: AuthWallEvidence }).authWallEvidence;

    // Face 1: DB persist callback. Face 2: checkpoint payload. Both sanitised.
    expect(persisted.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(persisted[persisted.length - 1])).not.toContain('hunter2');
    expect(JSON.stringify(persisted[persisted.length - 1])).not.toContain('example@secret.test');
    expect(checkpointEvidence?.kind).toBe('login_modal');
    expect(JSON.stringify(checkpointEvidence)).not.toContain('hunter2');

    gateway.resolveInterruption('sess-auth', live?.checkpointId ?? '', 'resumed');
    const { text } = await toolText(await pending);
    // Face 3: tool result — the sanitised evidence is present and carries no raw value.
    expect(text).toContain('"evidence"');
    expect(text).toContain('login_modal');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('example@secret.test');
  });
});

function safeWallWithDescriptor(descriptor: string): Wall {
  const base = safeLoginModal();
  return {
    ...base,
    evidence: {
      ...base.evidence!,
      candidate: { ...base.evidence!.candidate!, descriptor },
    },
  };
}

describe('gateway auth-wall flow — edge medium login_modal is an L3 hand-off (Issue #111 P0-2)', () => {
  it('persists the evidence and proceeds without clicking or parking', async () => {
    const base = safeLoginModal();
    const edgeWall: Wall = {
      ...base,
      confidence: 'medium',
      evidence: {
        ...base.evidence!,
        confidence: 'medium',
        candidate: {
          ...base.evidence!.candidate!,
          descriptor: 'div role=dialog',
          edge: 'center',
          coveredRatio: 0.2,
        },
      },
    };
    const state = newState({
      snapshots: [
        {
          ...BASE_SNAPSHOT,
          title: '边缘候选页面',
          authWall: edgeWall,
        } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const { text, isError } = await toolText(
      await callTool(gateway, token(gateway), 'browser_snapshot'),
    );
    expect(isError).toBe(false);
    expect(text).toContain('边缘候选页面');
    expect(checkpoints).toHaveLength(0);
    expect(state.dismissCalls).toBe(0);
    expect(persisted.length).toBeGreaterThanOrEqual(1);
    const evidence = persisted[persisted.length - 1];
    expect(evidence?.kind).toBe('login_modal');
    expect(evidence?.confidence).toBe('medium');
    expect(evidence?.candidate?.edge).toBe('center');
  });
});

describe('gateway auth-wall flow — poll failures never clear (Issue #111 P1-1)', () => {
  it('treats a throwing detector as not cleared and parks with settle_timeout', async () => {
    const wall = safeLoginModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
      dismissReturns: true,
    });
    const base = fakeProvider(state);
    let detectCalls = 0;
    const provider = {
      ...base,
      async detectAuthWallForSession(): Promise<Wall | null> {
        detectCalls += 1;
        throw new Error('detect failed');
      },
    };
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: provider as BrowserProviderPort,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const pending = callTool(gateway, token(gateway), 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    expect(state.dismissCalls).toBe(1);
    expect(detectCalls).toBeGreaterThanOrEqual(1);
    const live = liveCheckpoints(checkpoints)[0];
    expect(live?.checkpointKind).toBe('browser_login');
    gateway.resolveInterruption('sess-auth', live?.checkpointId ?? '', 'resumed');
    const { text } = await toolText(await pending);
    expect(text).toContain('settle_timeout');
    expect(text).toContain('still_present');
  });
});

describe('gateway auth-wall flow — secondary snapshot still sees the wall (Issue #111 P1-2①)', () => {
  it('withdraws cleared, records still_present + afterKind, and the repeat is already_attempted', async () => {
    const wall = safeLoginModal();
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, title: '仍见墙', authWall: wall } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
      // Lightweight poll says "no wall" twice, but the secondary snapshot still sees it.
      detectSequence: [null],
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const sharedToken = token(gateway);

    const firstPending = callTool(gateway, sharedToken, 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    expect(state.dismissCalls).toBe(1);
    const live = liveCheckpoints(checkpoints)[0];
    expect(live?.checkpointKind).toBe('browser_login');
    expect((live as { reason?: string }).reason).toContain('登录浮层');
    gateway.resolveInterruption('sess-auth', live?.checkpointId ?? '', 'resumed');
    const firstText = await toolText(await firstPending);
    expect(firstText.text).toContain('still_present');
    expect(firstText.text).toContain('afterKind');
    expect(firstText.text).toContain('login_modal');
    const evidence = persisted[persisted.length - 1];
    expect(evidence?.dismiss?.outcome).toBe('still_present');
    expect(evidence?.dismiss?.afterKind).toBe('login_modal');

    // Because `cleared` was withdrawn, the repeated signature is already_attempted (not reappeared).
    const secondPending = callTool(gateway, sharedToken, 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 2);
    expect(state.dismissCalls).toBe(1);
    const live2 = liveCheckpoints(checkpoints)[1];
    gateway.resolveInterruption('sess-auth', live2?.checkpointId ?? '', 'resumed');
    const secondText = await toolText(await secondPending);
    expect(secondText.text).toContain('already_attempted');
    expect(secondText.text).not.toContain('reappeared');
  });
});

describe('gateway auth-wall flow — settle_timeout evidence + Chinese reason (Issue #111 P1-2②③④)', () => {
  it('records settle_timeout reason + attempts/polls/settleMs/afterKind and a Chinese checkpoint reason', async () => {
    const wall = safeLoginModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
      dismissReturns: true,
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const pending = callTool(gateway, token(gateway), 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    const live = liveCheckpoints(checkpoints)[0] as {
      checkpointId?: string;
      reason?: string;
      hint?: string;
    };
    expect(live.reason).toContain('自动关闭后轮询复核超时');
    expect(live.hint).toContain('自动关闭后轮询复核超时');

    const evidence = persisted[persisted.length - 1];
    expect(evidence?.dismiss?.outcome).toBe('still_present');
    expect(evidence?.dismiss?.reasonCode).toBe('settle_timeout');
    expect(evidence?.dismiss?.attempts).toBe(1);
    expect(evidence?.dismiss?.polls).toBeGreaterThanOrEqual(1);
    expect(evidence?.dismiss?.settleMs).toBe(280);
    expect(evidence?.dismiss?.afterKind).toBe('login_modal');

    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    const { text } = await toolText(await pending);
    expect(text).toContain('settle_timeout');
    expect(text).toContain('"polls"');
    expect(text).toContain('"settleMs"');
  });
});

describe('gateway auth-wall flow — dismissAuthWallDetailed path (Issue #111 P1-4)', () => {
  it('uses the detailed result and records clickMode / sameLayerVerified / controlDescriptor', async () => {
    const wall = safeLoginModal();
    const detailed: AuthWallDismissResult = {
      attempted: true,
      allowed: true,
      clicked: true,
      clickMode: 'selector',
      sameLayerVerified: true,
      outcome: 'dismissed',
      controlDescriptor: 'button role=button',
      attempts: 1,
    };
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, title: '已关闭' } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: false,
      dismissDetailed: detailed,
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const { text } = await toolText(await callTool(gateway, token(gateway), 'browser_snapshot'));
    expect(state.dismissCalls).toBe(1);
    expect(checkpoints).toHaveLength(0);
    expect(text).toContain('已关闭');
    const evidence = persisted[persisted.length - 1];
    expect(evidence?.dismiss?.outcome).toBe('dismissed');
    expect(evidence?.dismiss?.clickMode).toBe('selector');
    expect(evidence?.dismiss?.sameLayerVerified).toBe(true);
    expect(evidence?.dismiss?.controlDescriptor).toContain('button');
    expect(evidence?.dismiss?.attempts).toBe(1);
    expect(evidence?.dismiss?.settleMs).toBe(280);
  });
});

describe('gateway auth-wall flow — per-session auto-dismiss cap (Issue #111 P1-4)', () => {
  it('caps at 3 automatic dismissals per session (capped, no 4th click)', async () => {
    const wall1 = safeWallWithDescriptor('div role=dialog 1');
    const wall2 = safeWallWithDescriptor('div role=dialog 2');
    const wall3 = safeWallWithDescriptor('div role=dialog 3');
    const wall4 = safeWallWithDescriptor('div role=dialog 4');
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: wall1 } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, title: 'p1' } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, authWall: wall2 } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, title: 'p2' } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, authWall: wall3 } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, title: 'p3' } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, authWall: wall4 } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
      detectSequence: [null],
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const sharedToken = token(gateway);

    for (let i = 0; i < 3; i += 1) {
      const result = await toolText(await callTool(gateway, sharedToken, 'browser_snapshot'));
      expect(result.isError).toBe(false);
      expect(result.text).not.toContain('suspended_for_later');
    }
    expect(state.dismissCalls).toBe(3);

    // 4th distinct wall: capped → parks without a click.
    const fourth = callTool(gateway, sharedToken, 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    expect(state.dismissCalls).toBe(3);
    const live = liveCheckpoints(checkpoints)[0] as { checkpointId?: string; reason?: string };
    expect(live.reason).toContain('自动关闭次数已达上限');
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    const text = await toolText(await fourth);
    expect(text.text).toContain('capped');
  }, 15_000);
});

describe('gateway auth-wall flow — failed snapshot poll never clears (Issue #111 P1-1b)', () => {
  it('treats a null snapshot from the poll as not cleared and parks with settle_timeout', async () => {
    const wall = safeLoginModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
      dismissReturns: true,
    });
    const base = fakeProvider(state);
    let snapshotCalls = 0;
    const provider = {
      ...base,
      async snapshot() {
        snapshotCalls += 1;
        if (snapshotCalls > 1) throw new Error('snapshot failed');
        return base.snapshot('sess-auth');
      },
    };
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: provider as BrowserProviderPort,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const pending = callTool(gateway, token(gateway), 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    expect(state.dismissCalls).toBe(1);
    expect(snapshotCalls).toBeGreaterThanOrEqual(2);
    const live = liveCheckpoints(checkpoints)[0];
    expect(live?.checkpointKind).toBe('browser_login');
    gateway.resolveInterruption('sess-auth', live?.checkpointId ?? '', 'resumed');
    const { text } = await toolText(await pending);
    expect(text).toContain('settle_timeout');
  });
});


// ---------------------------------------------------------------------------
// Issue #112 L3a + L3b (gateway)
// ---------------------------------------------------------------------------

function deferredAuthModal(overrides: Partial<Wall> = {}): Wall {
  const base = safeLoginModal();
  return {
    ...base,
    confidence: 'medium',
    evidence: {
      ...base.evidence!,
      confidence: 'medium',
      candidate: {
        ...base.evidence!.candidate!,
        descriptor: 'div role=dialog',
        hasVisiblePassword: true,
        hasVisibleAuthControl: true,
        coveredRatio: 0.2,
        viewportRatio: 0.2,
        edge: 'center',
      },
    },
    ...overrides,
  };
}

function deferredObstructionModal(): Wall {
  const base = safeLoginModal();
  return {
    ...base,
    confidence: 'medium',
    evidence: { ...base.evidence!, confidence: 'medium' },
  };
}

/** Truly high-ambiguity candidate (weak cross-origin iframe, no readable auth control). */
function ambiguousWeakIframeWall(): Wall {
  return {
    kind: 'login_wall',
    signals: ['frame:auth', 'frame:login-text'],
    closable: false,
    confidence: 'medium',
    frameUrl: 'https://passport.example.com/login',
  };
}

function providerWithObstructedClick(
  base: BrowserProviderPort,
  message = '目标元素被上层弹窗或遮罩遮挡',
): BrowserProviderPort {
  return {
    ...base,
    async click() {
      throw new Error(message);
    },
  } as BrowserProviderPort;
}

describe('Issue #112 classifyAuthWallUrgency / shouldAdjudicateWithVision', () => {
  it('parks strong walls immediately and defers weak/edge candidates', () => {
    expect(classifyAuthWallUrgency(CAPTCHA_WALL)).toBe('strong');
    expect(
      classifyAuthWallUrgency({ kind: 'slider', signals: [], closable: false, confidence: 'high' }),
    ).toBe('strong');
    expect(classifyAuthWallUrgency({ kind: 'qr', signals: [], closable: false, confidence: 'high' })).toBe(
      'strong',
    );
    expect(classifyAuthWallUrgency(deferredAuthModal())).toBe('deferred');
    expect(classifyAuthWallUrgency({ kind: 'login_wall', signals: ['login-text'], closable: false, confidence: 'medium' })).toBe(
      'deferred',
    );
    expect(classifyAuthWallUrgency(null)).toBe('none');
  });

  it('only allows ambiguous edge/frame/canvas candidates through the vision gate', () => {
    expect(shouldAdjudicateWithVision(CAPTCHA_WALL, { supportsVision: 'true' })).toBe(false);
    expect(
      shouldAdjudicateWithVision(
        { kind: 'slider', signals: [], closable: false, confidence: 'high' },
        { supportsVision: 'true' },
      ),
    ).toBe(false);
    expect(shouldAdjudicateWithVision(deferredAuthModal(), { supportsVision: 'true' })).toBe(true);
    expect(shouldAdjudicateWithVision(deferredAuthModal(), { supportsVision: 'false' })).toBe(false);
    expect(
      shouldAdjudicateWithVision(REAL_LOGIN_MODAL, { supportsVision: 'true' }),
    ).toBe(false);
    expect(
      shouldAdjudicateWithVision(
        {
          kind: 'login_wall',
          signals: ['frame:auth', 'frame:login-text'],
          closable: false,
          confidence: 'medium',
          frameUrl: 'https://passport.example.com/login',
        },
        { supportsVision: 'true' },
      ),
    ).toBe(true);
  });
});

describe('Issue #112 L3a deferred landing and five block triggers', () => {
  it('stores a non-strong candidate on landing without parking', async () => {
    const wall = deferredAuthModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(state),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const result = await toolText(await callTool(gateway, token(gateway), 'browser_snapshot'));
    expect(result.isError).toBe(false);
    expect(checkpoints).toHaveLength(0);
    expect(persisted.at(-1)?.lazy?.deferred).toBe(true);
    expect(AUTH_WALL_PENDING_TTL_MS).toBe(120_000);
  });

  it('obscured_action triggers diagnosis and parks with lazy evidence', async () => {
    const wall = deferredAuthModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: providerWithObstructedClick(fakeProvider(state)),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const pendingClick = callTool(gateway, t, 'browser_click', { selector: '#go' });
    await waitForCheckpoints(checkpoints, 1);
    const live = liveCheckpoints(checkpoints)[0] as {
      checkpointId?: string;
      checkpointKind?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(live.checkpointKind).toBe('browser_login');
    expect(live.authWallEvidence?.detector).toBe('rules+lazy');
    expect(live.authWallEvidence?.lazy?.triggers).toContain('obscured_action');
    expect(persisted.at(-1)?.lazy?.triggers).toContain('obscured_action');
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    await toolText(await pendingClick);
  });

  it('repeated_action_failure only fires from the second consecutive failure', async () => {
    const wall = deferredAuthModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: providerWithObstructedClick(fakeProvider(state), '目标元素当前不可交互'),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const first = await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
    expect(first.isError).toBe(true);
    expect(checkpoints).toHaveLength(0);
    const secondPending = callTool(gateway, t, 'browser_click', { selector: '#go' });
    await waitForCheckpoints(checkpoints, 1);
    const live = liveCheckpoints(checkpoints)[0] as {
      checkpointId?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(live.authWallEvidence?.lazy?.triggers).toContain('repeated_action_failure');
    expect(live.authWallEvidence?.lazy?.actionFailures).toBe(2);
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    await toolText(await secondPending);
  });

  it('auth_copy triggers on restricted copy and parks', async () => {
    const wall = deferredAuthModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const base = fakeProvider(state);
    const provider = {
      ...base,
      async extract() {
        return { content: '请先登录查看完整内容', truncated: false, url: BASE_SNAPSHOT.url };
      },
    } as unknown as BrowserProviderPort;
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const pending = callTool(gateway, t, 'browser_extract', { mode: 'text' });
    await waitForCheckpoints(checkpoints, 1);
    const live = liveCheckpoints(checkpoints)[0] as {
      checkpointId?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(live.authWallEvidence?.lazy?.triggers).toContain('auth_copy');
    expect(live.authWallEvidence?.lazy?.authCopyMatched).toBe(true);
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    await toolText(await pending);
  });

  it('extract_empty triggers with a pending candidate, but a legal empty page does not', async () => {
    const wall = deferredAuthModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const base = fakeProvider(state);
    const provider = {
      ...base,
      async extract() {
        return { content: '   ', truncated: false, url: BASE_SNAPSHOT.url };
      },
    } as unknown as BrowserProviderPort;
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const pending = callTool(gateway, t, 'browser_extract', { mode: 'text' });
    await waitForCheckpoints(checkpoints, 1);
    const live = liveCheckpoints(checkpoints)[0] as {
      checkpointId?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(live.authWallEvidence?.lazy?.triggers).toContain('extract_empty');
    expect(live.authWallEvidence?.lazy?.extractEmpty).toBe(true);
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    await toolText(await pending);

    // No candidate + non-login URL: an empty list page never triggers a checkpoint.
    const cleanState = newState({
      snapshots: [BASE_SNAPSHOT as SelfhostBrowserSnapshot],
    });
    const cleanBase = fakeProvider(cleanState);
    const cleanProvider = {
      ...cleanBase,
      async extract() {
        return { content: '', truncated: false, url: 'https://example.com/list' };
      },
    } as unknown as BrowserProviderPort;
    const cleanCheckpoints: BrowserCheckpoint[] = [];
    const cleanGateway = createBrowserMcpGateway({
      provider: cleanProvider,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        cleanCheckpoints.push(checkpoint);
      },
    });
    const cleanResult = await toolText(
      await callTool(cleanGateway, token(cleanGateway), 'browser_extract', { mode: 'text' }),
    );
    expect(cleanResult.isError).toBe(false);
    expect(cleanCheckpoints).toHaveLength(0);
  });

  it('obscured_snapshot triggers when >=2 in-viewport interactive elements are obscured and ratio >= 0.5', async () => {
    const wall = deferredAuthModal();
    const state = newState({
      snapshots: [
        {
          ...BASE_SNAPSHOT,
          authWall: wall,
          elements: [
            {
              ref: 'e1',
              role: 'button',
              name: 'A',
              tag: 'button',
              inViewport: true,
              visible: true,
              obscuredBy: 'div「登录浮层」',
            },
            {
              ref: 'e2',
              role: 'button',
              name: 'B',
              tag: 'button',
              inViewport: true,
              visible: true,
              obscuredBy: 'div「登录浮层」',
            },
          ],
        } as SelfhostBrowserSnapshot,
      ],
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
    const live = liveCheckpoints(checkpoints)[0] as {
      checkpointId?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(live.authWallEvidence?.lazy?.triggers).toContain('obscured_snapshot');
    expect(live.authWallEvidence?.lazy?.obscuredInteractiveRatio).toBe(1);
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    await toolText(await pending);
  });
});

describe('Issue #112 L3a→L2 interference overlay clearing loop', () => {
  it('safely clicks the same-layer close control and short-poll clears without parking', async () => {
    const obstruction = deferredObstructionModal();
    const state = newState({
      snapshots: [
        { ...BASE_SNAPSHOT, authWall: obstruction } as SelfhostBrowserSnapshot,
        { ...BASE_SNAPSHOT, title: '遮挡已清除' } as SelfhostBrowserSnapshot,
      ],
      dismissReturns: true,
      detectSequence: [null],
    });
    const detailed: AuthWallDismissResult = {
      attempted: true,
      allowed: true,
      clicked: true,
      clickMode: 'selector',
      sameLayerVerified: true,
      outcome: 'dismissed',
      controlDescriptor: 'button role=button',
      attempts: 1,
    };
    state.dismissDetailed = detailed;
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: providerWithObstructedClick(fakeProvider(state)),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const clickResult = await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
    expect(state.dismissCalls).toBe(1);
    expect(checkpoints).toHaveLength(0);
    expect(clickResult.isError).toBe(false);
    expect(clickResult.text).toContain('overlay_dismissed');
  });

  it('dismiss failure / still present parks safely with still_present and does not click again', async () => {
    const obstruction = deferredObstructionModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: obstruction } as SelfhostBrowserSnapshot],
      dismissReturns: true,
      detectSequence: [obstruction],
    });
    const detailed: AuthWallDismissResult = {
      attempted: true,
      allowed: true,
      clicked: true,
      clickMode: 'selector',
      sameLayerVerified: true,
      outcome: 'dismissed',
      attempts: 1,
    };
    state.dismissDetailed = detailed;
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: providerWithObstructedClick(fakeProvider(state)),
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const pending = callTool(gateway, t, 'browser_click', { selector: '#go' });
    await waitForCheckpoints(checkpoints, 1);
    expect(state.dismissCalls).toBe(1);
    const live = liveCheckpoints(checkpoints)[0] as {
      checkpointId?: string;
      checkpointKind?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(live.checkpointKind).toBe('browser_login');
    expect(live.authWallEvidence?.dismiss?.reasonCode).toBe('still_present');
    expect(live.authWallEvidence?.lazy?.triggers).toContain('obscured_action');
    expect(persisted.at(-1)?.dismiss?.reasonCode).toBe('still_present');
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    await toolText(await pending);
  });
});

describe('Issue #112 L3b visual adjudication via gateway', () => {
  function gatewayWithVision(options: {
    state: FakeState;
    supportsVision?: 'true' | 'false' | 'unknown';
    timeoutMs?: number;
    adjudicate: (request: unknown) => Promise<Record<string, unknown>>;
  }): {
    gateway: ReturnType<typeof createBrowserMcpGateway>;
    checkpoints: BrowserCheckpoint[];
    persisted: AuthWallEvidence[];
  } {
    const checkpoints: BrowserCheckpoint[] = [];
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider: providerWithObstructedClick(fakeProvider(options.state)),
      signingSecret: SECRET,
      supportsVision: options.supportsVision ?? 'true',
      ...(options.timeoutMs === undefined ? {} : { authWallVisionTimeoutMs: options.timeoutMs }),
      adjudicateAuthWall: async (request) =>
        (await options.adjudicate(request)) as never,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    return { gateway, checkpoints, persisted };
  }

  it('high-confidence blocking upgrades the park to detector rules+vision with sanitised vision evidence', async () => {
    const wall = deferredAuthModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const adjudicatorCalls: unknown[] = [];
    const { gateway, checkpoints, persisted } = gatewayWithVision({
      state,
      adjudicate: async (request) => {
        adjudicatorCalls.push(request);
        return {
          blocking: 'yes',
          confidence: 'high',
          reason: '确有登录遮罩',
          state: 'done',
          modelId: 'deepseek-chat',
          latencyMs: 42,
          tokensIn: 120,
          tokensOut: 12,
        };
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const pending = callTool(gateway, t, 'browser_click', { selector: '#go' });
    await waitForCheckpoints(checkpoints, 1);
    expect(adjudicatorCalls).toHaveLength(1);
    const live = liveCheckpoints(checkpoints)[0] as {
      checkpointId?: string;
      checkpointKind?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(live.checkpointKind).toBe('browser_login');
    expect(live.authWallEvidence?.detector).toBe('rules+vision');
    expect(live.authWallEvidence?.vision?.state).toBe('done');
    expect(live.authWallEvidence?.vision?.verdict).toBe('wall');
    expect(live.authWallEvidence?.vision?.modelId).toBe('deepseek-chat');
    expect(live.authWallEvidence?.vision?.screenshotHash).toMatch(/^[a-f0-9]{16}$/);
    expect(live.authWallEvidence?.lazy?.triggers).toContain('obscured_action');
    expect(persisted.at(-1)?.detector).toBe('rules+vision');
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    await toolText(await pending);
  });

  it('caches by (url, screenshotHash) so the same frame is never adjudicated twice', async () => {
    const wall = ambiguousWeakIframeWall();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    let calls = 0;
    const { gateway, checkpoints, persisted } = gatewayWithVision({
      state,
      adjudicate: async () => {
        calls += 1;
        return { blocking: 'unknown', confidence: 'low', state: 'done' };
      },
    });
    const realNow = Date.now;
    let fakeNow = realNow();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const t = token(gateway);
      await toolText(await callTool(gateway, t, 'browser_snapshot'));
      await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(calls).toBe(1);
      fakeNow += 1_100;
      await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(calls).toBe(1);
      expect(persisted.at(-1)?.vision?.state).toBe('done');
      expect(checkpoints).toHaveLength(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('high-ambiguity weak iframe with timeout degrades without parking', async () => {
    const wall = ambiguousWeakIframeWall();
    const timeoutState = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const timeoutGateway = gatewayWithVision({
      state: timeoutState,
      timeoutMs: 25,
      adjudicate: () => new Promise(() => undefined),
    });
    const timeoutToken = token(timeoutGateway.gateway);
    await toolText(await callTool(timeoutGateway.gateway, timeoutToken, 'browser_snapshot'));
    const timeoutResult = await toolText(
      await callTool(timeoutGateway.gateway, timeoutToken, 'browser_click', { selector: '#go' }),
    );
    expect(timeoutResult.isError).toBe(true);
    expect(timeoutGateway.checkpoints).toHaveLength(0);
    expect(timeoutGateway.persisted.at(-1)?.vision?.errorKind).toBe('timeout');
  });

  it('P1-1: production wiring (adjudicator injected) still parks a rules-confirmed edge modal when supportsVision=false', async () => {
    const wall = deferredAuthModal();
    let calls = 0;
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const { gateway, checkpoints, persisted } = gatewayWithVision({
      state,
      supportsVision: 'false',
      adjudicate: async () => {
        calls += 1;
        return { blocking: 'yes', confidence: 'high', state: 'done' };
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const pending = callTool(gateway, t, 'browser_click', { selector: '#go' });
    await waitForCheckpoints(checkpoints, 1);
    expect(calls).toBe(0);
    const live = liveCheckpoints(checkpoints)[0] as {
      checkpointId?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(live.authWallEvidence?.detector).toBe('rules+lazy');
    expect(live.authWallEvidence?.vision?.state).toBe('skipped');
    expect(persisted.at(-1)?.detector).toBe('rules+lazy');
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    await toolText(await pending);

    // Same rules conclusion with no adjudicator injected (no production wiring).
    const noAdjudicatorState = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const noAdjudicatorCheckpoints: BrowserCheckpoint[] = [];
    const noAdjudicatorGateway = createBrowserMcpGateway({
      provider: providerWithObstructedClick(fakeProvider(noAdjudicatorState)),
      signingSecret: SECRET,
      supportsVision: 'false',
      onCheckpointWaiting: async (checkpoint) => {
        noAdjudicatorCheckpoints.push(checkpoint);
      },
    });
    const pendingNoAdj = callTool(noAdjudicatorGateway, token(noAdjudicatorGateway), 'browser_click', { selector: '#go' });
    await waitForCheckpoints(noAdjudicatorCheckpoints, 1);
    expect(noAdjudicatorCheckpoints).toHaveLength(1);
    noAdjudicatorGateway.resolveInterruption(
      'sess-auth',
      liveCheckpoints(noAdjudicatorCheckpoints)[0]?.checkpointId ?? '',
      'resumed',
    );
    await toolText(await pendingNoAdj);
  });

  it('P1-1: rules-confirmed edge modal parks with rules+lazy fallback on vision timeout and unknown', async () => {
    const wall = deferredAuthModal();
    const timeoutState = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const timeoutGateway = gatewayWithVision({
      state: timeoutState,
      timeoutMs: 25,
      adjudicate: () => new Promise(() => undefined),
    });
    const timeoutToken = token(timeoutGateway.gateway);
    await toolText(await callTool(timeoutGateway.gateway, timeoutToken, 'browser_snapshot'));
    const timeoutPending = callTool(timeoutGateway.gateway, timeoutToken, 'browser_click', { selector: '#go' });
    await waitForCheckpoints(timeoutGateway.checkpoints, 1);
    const timeoutLive = liveCheckpoints(timeoutGateway.checkpoints)[0] as {
      checkpointId?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(timeoutLive.authWallEvidence?.detector).toBe('rules+lazy');
    expect(timeoutLive.authWallEvidence?.vision?.errorKind).toBe('timeout');
    timeoutGateway.gateway.resolveInterruption('sess-auth', timeoutLive.checkpointId ?? '', 'resumed');
    await toolText(await timeoutPending);

    const unknownState = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const unknownGateway = gatewayWithVision({
      state: unknownState,
      adjudicate: async () => ({ blocking: 'unknown', confidence: 'low', state: 'done' }),
    });
    const unknownToken = token(unknownGateway.gateway);
    await toolText(await callTool(unknownGateway.gateway, unknownToken, 'browser_snapshot'));
    const unknownPending = callTool(unknownGateway.gateway, unknownToken, 'browser_click', { selector: '#go' });
    await waitForCheckpoints(unknownGateway.checkpoints, 1);
    const unknownLive = liveCheckpoints(unknownGateway.checkpoints)[0] as {
      checkpointId?: string;
      authWallEvidence?: AuthWallEvidence;
    };
    expect(unknownLive.authWallEvidence?.detector).toBe('rules+lazy');
    expect(unknownLive.authWallEvidence?.vision?.verdict).toBe('uncertain');
    unknownGateway.gateway.resolveInterruption('sess-auth', unknownLive.checkpointId ?? '', 'resumed');
    await toolText(await unknownPending);
  });

  it('latches unsupported vision (422 capability rejection) so later diagnoses skip vision', async () => {
    const wall = ambiguousWeakIframeWall();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    let calls = 0;
    const { gateway, checkpoints, persisted } = gatewayWithVision({
      state,
      adjudicate: async () => {
        calls += 1;
        throw Object.assign(new Error('unsupported image input'), {
          statusCode: 422,
          responseBody: 'model does not support image input',
        });
      },
    });
    const realNow = Date.now;
    let fakeNow = realNow();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const t = token(gateway);
      await toolText(await callTool(gateway, t, 'browser_snapshot'));
      await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(calls).toBe(1);
      expect(checkpoints).toHaveLength(0);
      expect(persisted.at(-1)?.vision?.state).toBe('unsupported');
      fakeNow += 3_500;
      await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(calls).toBe(1);
      expect(checkpoints).toHaveLength(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('never calls vision for captcha / slider / strong walls', async () => {
    let calls = 0;
    const captchaState = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: CAPTCHA_WALL } as SelfhostBrowserSnapshot],
    });
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(captchaState),
      signingSecret: SECRET,
      supportsVision: 'true',
      adjudicateAuthWall: async () => {
        calls += 1;
        return { blocking: 'yes', confidence: 'high', state: 'done' };
      },
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const pending = callTool(gateway, token(gateway), 'browser_snapshot');
    await waitForCheckpoints(checkpoints, 1);
    expect(calls).toBe(0);
    gateway.resolveInterruption('sess-auth', liveCheckpoints(checkpoints)[0]?.checkpointId ?? '', 'challenge_solved_once');
    await toolText(await pending);
  });
});

describe('Issue #112 L3a diagnosis throttle and per-candidate cap', () => {
  it('throttles same-URL diagnosis for 1s and caps at 3 diagnostics per candidate', async () => {
    const wall = ambiguousWeakIframeWall();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    let calls = 0;
    let screenshotCounter = 0;
    const base = providerWithObstructedClick(fakeProvider(state));
    const provider = {
      ...base,
      async screenshotForAdjudication() {
        screenshotCounter += 1;
        return { base64: `c2NyZWVuLQ==${screenshotCounter}`, mimeType: 'image/jpeg' };
      },
    } as BrowserProviderPort;
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      supportsVision: 'true',
      adjudicateAuthWall: async () => {
        calls += 1;
        return { blocking: 'unknown', confidence: 'low', state: 'done' };
      },
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const realNow = Date.now;
    let fakeNow = realNow();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const t = token(gateway);
      await toolText(await callTool(gateway, t, 'browser_snapshot'));
      // 1st failure: diagnosis runs once.
      await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(calls).toBe(1);
      // 2nd failure within <1s: same-URL throttle blocks both triggers.
      await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(calls).toBe(1);
      // Advance past the 1s throttle: 2nd and 3rd diagnostics run, then the cap holds.
      fakeNow += 3_100;
      await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(calls).toBe(2);
      fakeNow += 3_100;
      await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(calls).toBe(3);
      fakeNow += 3_100;
      await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(calls).toBe(3);
      expect(checkpoints).toHaveLength(0);
    } finally {
      nowSpy.mockRestore();
    }
  });
});


describe('Issue #112 review rework P0-2 / P1-2 / P1-3 / P2-1 / P2-7', () => {
  it('P1-3: actionError suffix "先关闭上层弹窗后再试" is not obscured; repeated-failure gate still applies', async () => {
    const wall = deferredAuthModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const base = providerWithObstructedClick(
      fakeProvider(state),
      '点击未完成：目标元素已从页面移除，请重新获取页面快照或先关闭上层弹窗后再试。',
    );
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: base,
      signingSecret: SECRET,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const first = await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
    expect(first.isError).toBe(true);
    expect(first.text).not.toContain('"reason":"obscured"');
    expect(first.text).toContain('"reason":"action_failed"');
    expect(checkpoints).toHaveLength(0);
    const pending = callTool(gateway, t, 'browser_click', { selector: '#go' });
    await waitForCheckpoints(checkpoints, 1);
    expect(liveCheckpoints(checkpoints)).toHaveLength(1);
    const live = liveCheckpoints(checkpoints)[0] as { checkpointId?: string };
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    await toolText(await pending);
  });

  it('P0-2: adjudicator rejects asynchronously with AbortError after gateway timeout without unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const wall = ambiguousWeakIframeWall();
      const state = newState({
        snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
      });
      const gatewayWithVision = (abortAware: boolean) => {
        const checkpoints: BrowserCheckpoint[] = [];
        const persisted: AuthWallEvidence[] = [];
        const gateway = createBrowserMcpGateway({
          provider: providerWithObstructedClick(fakeProvider(state)),
          signingSecret: SECRET,
          supportsVision: 'true',
          authWallVisionTimeoutMs: 20,
          adjudicateAuthWall: (request) => {
            if (!abortAware) return new Promise(() => undefined);
            return new Promise((_resolve, reject) => {
              request.signal?.addEventListener('abort', () => {
                setTimeout(() => {
                  reject(Object.assign(new Error('aborted by signal'), { name: 'AbortError' }));
                }, 5);
              });
            });
          },
          onCheckpointWaiting: async (checkpoint) => {
            checkpoints.push(checkpoint);
          },
          persistAuthWallEvidence: async (_sessionId, evidence) => {
            persisted.push(evidence);
          },
        });
        return { gateway, checkpoints, persisted };
      };
      const { gateway, checkpoints, persisted } = gatewayWithVision(true);
      const t = token(gateway);
      await toolText(await callTool(gateway, t, 'browser_snapshot'));
      const result = await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
      expect(result.isError).toBe(true);
      expect(persisted.at(-1)?.vision?.errorKind).toBe('timeout');
      expect(checkpoints).toHaveLength(0);
      await sleep(40);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('P2-1: a hanging screenshot is bounded by the same vision timeout budget', async () => {
    const wall = ambiguousWeakIframeWall();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    let adjudicatorCalls = 0;
    const base = providerWithObstructedClick(fakeProvider(state));
    const provider = {
      ...base,
      screenshotForAdjudication() {
        return new Promise(() => undefined);
      },
    } as BrowserProviderPort;
    const persisted: AuthWallEvidence[] = [];
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      supportsVision: 'true',
      authWallVisionTimeoutMs: 25,
      adjudicateAuthWall: async () => {
        adjudicatorCalls += 1;
        return { blocking: 'unknown', confidence: 'low', state: 'done' };
      },
      persistAuthWallEvidence: async (_sessionId, evidence) => {
        persisted.push(evidence);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const started = Date.now();
    const result = await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
    const elapsed = Date.now() - started;
    expect(result.isError).toBe(true);
    expect(elapsed).toBeLessThan(600);
    expect(adjudicatorCalls).toBe(0);
    expect(persisted.at(-1)?.vision?.errorKind).toBe('timeout');
  });

  it('P1-2: concurrent obscured clicks only create one diagnosis/checkpoint (single-flight per session)', async () => {
    const wall = deferredAuthModal();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    let adjudicatorCalls = 0;
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: providerWithObstructedClick(fakeProvider(state)),
      signingSecret: SECRET,
      supportsVision: 'false',
      adjudicateAuthWall: async () => {
        adjudicatorCalls += 1;
        return { blocking: 'yes', confidence: 'high', state: 'done' };
      },
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    const responsesPromise = Promise.all(
      Array.from({ length: 4 }, () => callTool(gateway, t, 'browser_click', { selector: '#go' })),
    );
    await waitForCheckpoints(checkpoints, 1);
    await sleep(20);
    expect(liveCheckpoints(checkpoints)).toHaveLength(1);
    expect(adjudicatorCalls).toBe(0);
    const live = liveCheckpoints(checkpoints)[0] as { checkpointId?: string };
    gateway.resolveInterruption('sess-auth', live.checkpointId ?? '', 'resumed');
    const responses = await responsesPromise;
    const results = await Promise.all(responses.map((r) => toolText(r)));
    // The one click that reached the checkpoint returns the paused result; the other concurrent
    // callers fail fast and do not create a second checkpoint.
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
  });

  it('P1-2: concurrent calls with different screenshots still cannot exceed the synchronous budget reservation', async () => {
    const wall = ambiguousWeakIframeWall();
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: wall } as SelfhostBrowserSnapshot],
    });
    let adjudicatorCalls = 0;
    let screenshotCounter = 0;
    const base = providerWithObstructedClick(fakeProvider(state));
    const provider = {
      ...base,
      async screenshotForAdjudication() {
        screenshotCounter += 1;
        const n = screenshotCounter;
        await sleep(15);
        return { base64: `c2NyZWVuLQ==${n}`, mimeType: 'image/jpeg' };
      },
    } as BrowserProviderPort;
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      supportsVision: 'true',
      adjudicateAuthWall: async () => {
        adjudicatorCalls += 1;
        await sleep(10);
        return { blocking: 'unknown', confidence: 'low', state: 'done' };
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    // Different URLs/steps bypass the per-URL throttle, exercising the step/session budget only.
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        callTool(gateway, token(gateway), 'browser_click', { selector: `#go-${i}` }),
      ),
    );
    const texts = await Promise.all(results.map((r) => toolText(r)));
    expect(texts.every((r) => r.isError)).toBe(true);
    // Each token has its own step key but shares the session; single-flight diagnosis + throttle
    // still keeps model calls bounded (never > per-step cap of 3).
    expect(adjudicatorCalls).toBeLessThanOrEqual(3);
  });

  it('P2-7: sanitised URL/frameUrl (no query/fragment) reaches vision and cache keys', async () => {
    const wall: Wall = {
      ...ambiguousWeakIframeWall(),
      frameUrl: 'https://passport.example.com/login?token=frame-secret#frag',
    };
    const urlWithSecret = 'https://example.com/feed?token=page-secret#hash';
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, url: urlWithSecret, authWall: wall } as SelfhostBrowserSnapshot],
    });
    const seen: Array<{ url: string; frameUrl?: string }> = [];
    const gateway = createBrowserMcpGateway({
      provider: providerWithObstructedClick(fakeProvider(state)),
      signingSecret: SECRET,
      supportsVision: 'true',
      adjudicateAuthWall: async (request) => {
        seen.push({ url: request.url, ...(request.frameUrl === undefined ? {} : { frameUrl: request.frameUrl }) });
        return { blocking: 'unknown', confidence: 'low', state: 'done' };
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    await toolText(await callTool(gateway, t, 'browser_click', { selector: '#go' }));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      url: 'https://example.com/feed',
      frameUrl: 'https://passport.example.com/login',
    });
    expect(JSON.stringify(seen[0])).not.toContain('secret');
  });
});


describe('Issue #112 Round2 P2 — session cleanup and vision cache semantics', () => {
  it('P2-2: ensureSession clears the adjudicator state when the provider session disappeared', async () => {
    const state = newState({
      snapshots: [{ ...BASE_SNAPSHOT, authWall: ambiguousWeakIframeWall() } as SelfhostBrowserSnapshot],
    });
    const base = fakeProvider(state);
    const provider = {
      ...base,
      async getSession() {
        return null;
      },
    } as BrowserProviderPort;
    const cleared: string[] = [];
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      clearAuthWallAdjudicatorSession: (sessionId) => {
        cleared.push(sessionId);
      },
    });
    const t = token(gateway);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    expect(cleared).toHaveLength(0);
    await toolText(await callTool(gateway, t, 'browser_snapshot'));
    expect(cleared).toContain('sess-auth');
  });
});
