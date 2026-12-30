/** Lightweight polling of local pending approvals + native notification dedupe. */

export interface PendingApprovalLike {
  runId: string;
  nodeId: string;
  attempt: number;
  itemKey?: string;
  artifactNodeId?: string;
  checkpointKind?: string;
  checkpointId?: string;
  stepLabel?: string;
  siteDomain?: string;
  profileDisplayName?: string;
  hint?: string;
}

export interface PendingNotification {
  /** Stable dedupe id for this pending approval / browser takeover. */
  id: string;
  title: string;
  body: string;
  item: PendingApprovalLike;
}

export interface PendingApprovalNotifierOptions {
  controlPlaneUrl: string;
  token: string;
  /** Poll interval in milliseconds (default 5000). */
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  notify: (notification: PendingNotification, item: PendingApprovalLike) => void;
  onError?: (error: unknown) => void;
  now?: () => Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function asPendingApproval(value: unknown): PendingApprovalLike | undefined {
  if (!isRecord(value)) return undefined;
  const runId = asString(value['runId']);
  const nodeId = asString(value['nodeId']);
  const attempt = value['attempt'];
  if (runId === undefined || nodeId === undefined || typeof attempt !== 'number') return undefined;
  const item: PendingApprovalLike = { runId, nodeId, attempt };
  const itemKey = asString(value['itemKey']);
  if (itemKey !== undefined) item.itemKey = itemKey;
  const artifactNodeId = asString(value['artifactNodeId']);
  if (artifactNodeId !== undefined) item.artifactNodeId = artifactNodeId;
  const checkpointKind = asString(value['checkpointKind']);
  if (checkpointKind !== undefined) item.checkpointKind = checkpointKind;
  const checkpointId = asString(value['checkpointId']);
  if (checkpointId !== undefined) item.checkpointId = checkpointId;
  const stepLabel = asString(value['stepLabel']);
  if (stepLabel !== undefined) item.stepLabel = stepLabel;
  const siteDomain = asString(value['siteDomain']);
  if (siteDomain !== undefined) item.siteDomain = siteDomain;
  const profileDisplayName = asString(value['profileDisplayName']);
  if (profileDisplayName !== undefined) item.profileDisplayName = profileDisplayName;
  const hint = asString(value['hint']);
  if (hint !== undefined) item.hint = hint;
  return item;
}

/** Stable dedupe key, preferring the server's unique checkpoint id when present. */
export function pendingApprovalNotificationId(item: PendingApprovalLike): string {
  if (item.checkpointId !== undefined && item.checkpointId.trim() !== '') {
    return `checkpoint:${item.checkpointId.trim()}`;
  }
  const parts = [
    item.runId,
    item.nodeId,
    String(item.attempt),
    item.itemKey ?? '',
    item.checkpointKind ?? 'approval',
    item.artifactNodeId ?? '',
  ];
  return `approval:${parts.join(':')}`;
}

function isBrowserTakeoverKind(kind: string | undefined): boolean {
  return (
    kind === 'browser_login' ||
    kind === 'challenge' ||
    kind === 'local_network_access' ||
    kind === 'sensitive_action' ||
    kind === 'account_selection' ||
    kind === 'operator_takeover'
  );
}

/** Human-facing Chinese title/body for one pending approval or browser takeover. */
export function describePendingNotification(item: PendingApprovalLike): {
  title: string;
  body: string;
} {
  const step = item.stepLabel ?? '某个步骤';
  const site = item.siteDomain ?? item.profileDisplayName;
  if (item.checkpointKind === 'browser_login' || item.checkpointKind === 'challenge') {
    return {
      title: '浏览器登录等待人工接管',
      body: site === undefined ? `${step} 正在等待你在浏览器中完成登录/验证` : `${step}（${site}）正在等待你在浏览器中完成登录/验证`,
    };
  }
  if (item.checkpointKind === 'operator_takeover') {
    return {
      title: '任务等待人工接管',
      body: site === undefined ? `${step} 已暂停并等待你接管` : `${step}（${site}）已暂停并等待你接管`,
    };
  }
  if (isBrowserTakeoverKind(item.checkpointKind)) {
    return {
      title: '浏览器操作等待确认',
      body:
        site === undefined
          ? `${step} 需要你在浏览器中做出选择或确认`
          : `${step}（${site}）需要你在浏览器中做出选择或确认`,
    };
  }
  return {
    title: '有新的待审批事项',
    body: `${step} 正在等待你的审批`,
  };
}

function isLoopbackControlPlaneOrigin(origin: string): boolean {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/u.exec(origin);
  if (match === null) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Periodic poller for `GET /api/approvals/pending`.
 *
 * Only approvals whose stable id has never been seen before trigger a notification, so a
 * still-pending item is announced exactly once. Network / HTTP failures are swallowed via
 * `onError` and never crash the main process.
 */
export class PendingApprovalNotifier {
  private readonly options: PendingApprovalNotifierOptions;
  private readonly seen = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  private stopped = false;

  constructor(options: PendingApprovalNotifierOptions) {
    this.options = options;
  }

  /** @param onPoll Optional hook used by tests; production callers can ignore it. */
  start(): void {
    if (this.stopped || this.timer !== undefined) return;
    void this.pollOnce();
    const intervalMs = Math.max(1000, this.options.intervalMs ?? 5000);
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  isRunning(): boolean {
    return this.timer !== undefined && !this.stopped;
  }

  resetDedupe(): void {
    this.seen.clear();
  }

  async pollOnce(): Promise<PendingNotification[]> {
    if (this.polling || this.stopped) return [];
    if (this.options.token.trim() === '') {
      this.options.onError?.(new Error('missing operator token for notifications'));
      return [];
    }
    let origin: string;
    try {
      origin = new URL(this.options.controlPlaneUrl).origin;
    } catch {
      this.options.onError?.(new Error('invalid control plane URL'));
      return [];
    }
    if (!isLoopbackControlPlaneOrigin(origin)) {
      this.options.onError?.(new Error('notifications only poll the loopback control plane'));
      return [];
    }

    this.polling = true;
    try {
      const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
      if (typeof fetchImpl !== 'function') {
        throw new Error('fetch is unavailable');
      }
      const url = `${origin}/api/approvals/pending`;
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(5000)
          : undefined;
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${this.options.token}`,
        },
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok) {
        throw new Error(`pending approvals request failed with HTTP ${String(response.status)}`);
      }
      const payload: unknown = await response.json();
      if (!isRecord(payload) || !Array.isArray(payload['approvals'])) return [];
      const newly: PendingNotification[] = [];
      for (const raw of payload['approvals']) {
        const item = asPendingApproval(raw);
        if (item === undefined) continue;
        const id = pendingApprovalNotificationId(item);
        if (this.seen.has(id)) continue;
        this.seen.add(id);
        const description = describePendingNotification(item);
        if (this.stopped) break;
        const notification: PendingNotification = {
          id,
          title: description.title,
          body: description.body,
          item,
        };
        newly.push(notification);
        try {
          this.options.notify(notification, item);
        } catch (error: unknown) {
          this.options.onError?.(error);
        }
      }
      return newly;
    } catch (error: unknown) {
      this.options.onError?.(error);
      return [];
    } finally {
      this.polling = false;
    }
  }
}
