import { describe, expect, it, vi } from 'vitest';
import {
  PendingApprovalNotifier,
  buildMigrationDeepLinkPayload,
  describePendingNotification,
  pendingApprovalNotificationId,
  type PendingApprovalLike,
  type PendingNotification,
} from './notifications.js';

const ORIGIN = 'http://127.0.0.1:51234';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function approval(overrides: Partial<PendingApprovalLike> = {}): PendingApprovalLike {
  return {
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    stepLabel: '抓取竞品',
    ...overrides,
  };
}

describe('pending approval notification helpers', () => {
  it('builds stable ids, preferring checkpointId', () => {
    const first = pendingApprovalNotificationId(
      approval({ checkpointId: 'cp-123', checkpointKind: 'browser_login' }),
    );
    const second = pendingApprovalNotificationId(
      approval({ checkpointId: 'cp-123', checkpointKind: 'browser_login', stepLabel: 'changed' }),
    );
    expect(first).toBe('checkpoint:cp-123');
    expect(second).toBe(first);

    const plainA = pendingApprovalNotificationId(approval());
    const plainB = pendingApprovalNotificationId(approval({ nodeId: 'node-2' }));
    expect(plainA).not.toBe(plainB);
    expect(plainA).toContain('run-1');
  });

  it('describes ordinary approvals and browser takeover checkpoints in Chinese', () => {
    expect(describePendingNotification(approval())).toEqual({
      title: '有新的待审批事项',
      body: '抓取竞品 正在等待你的审批',
    });
    const login = describePendingNotification(
      approval({
        checkpointKind: 'browser_login',
        stepLabel: '登录后台',
        siteDomain: 'example.com',
      }),
    );
    expect(login.title).toContain('登录');
    expect(login.body).toContain('登录后台');
    expect(login.body).toContain('example.com');
    const takeover = describePendingNotification(
      approval({ checkpointKind: 'operator_takeover', stepLabel: '发布' }),
    );
    expect(takeover.title).toBe('任务等待人工接管');
    const stalled = describePendingNotification(
      approval({ checkpointKind: 'stalled', stepLabel: '提交表单' }),
    );
    expect(stalled.title).toBe('任务停滞等待人工处理');
    expect(stalled.body).toContain('提交表单');
  });

  it('builds a complete deep-link payload for notification click callbacks', () => {
    const payload = buildMigrationDeepLinkPayload(
      approval({
        graphId: 'graph-42',
        checkpointKind: 'browser_login',
        browserSessionId: 'browser-session-7',
      }),
    );
    expect(payload).toEqual({
      graphId: 'graph-42',
      runId: 'run-1',
      nodeId: 'node-1',
      checkpointKind: 'browser_login',
      browserSessionId: 'browser-session-7',
    });
  });
});

describe('PendingApprovalNotifier', () => {
  it('polls the loopback endpoint with bearer auth and notifies each id once', async () => {
    const first = approval();
    const login = approval({
      graphId: 'graph-login',
      runId: 'run-2',
      nodeId: 'node-2',
      checkpointKind: 'browser_login',
      checkpointId: 'cp-login-1',
      stepLabel: '登录',
      siteDomain: 'example.com',
      browserSessionId: 'bs-login-1',
    });
    let pending: PendingApprovalLike[] = [first, login];
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({ approvals: pending }),
    );
    const notified: PendingNotification[] = [];
    const errors: unknown[] = [];
    const notifier = new PendingApprovalNotifier({
      controlPlaneUrl: ORIGIN,
      token: 'test-operator-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      notify: (notification) => notified.push(notification),
      onError: (error) => errors.push(error),
    });

    const firstPoll = await notifier.pollOnce();
    expect(firstPoll).toHaveLength(2);
    expect(notified).toHaveLength(2);
    expect(errors).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(`${ORIGIN}/api/approvals/pending`);
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)['authorization']).toBe(
      'Bearer test-operator-token',
    );
    expect(notified.some((entry) => entry.id === 'checkpoint:cp-login-1')).toBe(true);
    const loginNotification = notified.find((entry) => entry.id === 'checkpoint:cp-login-1');
    expect(loginNotification?.item.graphId).toBe('graph-login');
    expect(loginNotification?.item.browserSessionId).toBe('bs-login-1');
    expect(
      loginNotification === undefined
        ? undefined
        : buildMigrationDeepLinkPayload(loginNotification.item),
    ).toEqual({
      graphId: 'graph-login',
      runId: 'run-2',
      nodeId: 'node-2',
      checkpointKind: 'browser_login',
      browserSessionId: 'bs-login-1',
    });

    const secondPoll = await notifier.pollOnce();
    expect(secondPoll).toEqual([]);
    expect(notified).toHaveLength(2);

    pending = [
      ...pending,
      approval({ runId: 'run-3', nodeId: 'node-3', checkpointId: 'cp-login-2' }),
    ];
    const thirdPoll = await notifier.pollOnce();
    expect(thirdPoll).toHaveLength(1);
    expect(notified).toHaveLength(3);
  });

  it('ignores malformed items and swallows HTTP/network failures through onError', async () => {
    const errors: unknown[] = [];
    const notified: PendingNotification[] = [];
    const failing = new PendingApprovalNotifier({
      controlPlaneUrl: ORIGIN,
      token: 't',
      fetchImpl: vi.fn(async () => jsonResponse({ error: 'nope' }, 500)) as unknown as typeof fetch,
      notify: (notification) => notified.push(notification),
      onError: (error) => errors.push(error),
    });
    await expect(failing.pollOnce()).resolves.toEqual([]);
    expect(errors).toHaveLength(1);
    expect(notified).toEqual([]);

    const rejecting = new PendingApprovalNotifier({
      controlPlaneUrl: ORIGIN,
      token: 't',
      fetchImpl: vi.fn(async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
      notify: () => undefined,
      onError: (error) => errors.push(error),
    });
    await expect(rejecting.pollOnce()).resolves.toEqual([]);
    expect(errors).toHaveLength(2);

    const malformed = new PendingApprovalNotifier({
      controlPlaneUrl: ORIGIN,
      token: 't',
      fetchImpl: vi.fn(async () =>
        jsonResponse({ approvals: [{ nope: true }, approval({ nodeId: 'ok' })] }),
      ) as unknown as typeof fetch,
      notify: (notification) => notified.push(notification),
    });
    const result = await malformed.pollOnce();
    expect(result).toHaveLength(1);
    expect(result[0]?.item.nodeId).toBe('ok');
  });

  it('refuses to poll non-loopback origins and can be started/stopped safely', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ approvals: [] }));
    const errors: unknown[] = [];
    const notifier = new PendingApprovalNotifier({
      controlPlaneUrl: 'https://evil.example',
      token: 't',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      notify: () => undefined,
      onError: (error) => errors.push(error),
    });
    await expect(notifier.pollOnce()).resolves.toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);

    const okFetch = vi.fn(async () => jsonResponse({ approvals: [] }));
    const live = new PendingApprovalNotifier({
      controlPlaneUrl: ORIGIN,
      token: 't',
      intervalMs: 1000,
      fetchImpl: okFetch as unknown as typeof fetch,
      notify: () => undefined,
    });
    live.start();
    expect(live.isRunning()).toBe(true);
    live.stop();
    expect(live.isRunning()).toBe(false);
    await Promise.resolve();
  });
});
