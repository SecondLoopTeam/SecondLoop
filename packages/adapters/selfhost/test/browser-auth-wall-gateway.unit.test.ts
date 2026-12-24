import { describe, expect, it } from 'vitest';
import type {
  AuthWallEvidence,
  BrowserCheckpoint,
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
} from '@secondloop/core';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';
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
} {
  const h = handle();
  const base: BrowserProviderPort & {
    dismissAuthWall(sessionId: string): Promise<boolean>;
    dismissAuthWallDetailed?(sessionId: string): Promise<AuthWallDismissResult>;
    detectAuthWallForSession?(sessionId: string): Promise<Wall | null>;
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
    signals: ['login-text'],
    closable: false,
    confidence: 'medium',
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
