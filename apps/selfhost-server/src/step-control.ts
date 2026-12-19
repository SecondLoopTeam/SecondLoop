import { randomUUID } from 'node:crypto';
import type {
  StepCheckpointKind,
  StepControlCommand,
  StallDecision,
  StallReport,
} from '@secondloop/core';

/**
 * The step-internal control hub (Issue #23 WP2/WP4).
 *
 * Owns the two in-memory pieces the `/internal/*` routes and the operator decision routes
 * share:
 *
 * - a per-`(run,node,attempt)` queue of typed `StepControlCommand`s the container drains on
 *   its poll, and
 * - the live step checkpoint: a `stalled` soft pause (10-minute unattended timer) or an
 *   `operator_takeover` attended pause (30-minute zero-input idle timer, refreshed by user
 *   input).
 *
 * Both gates of the operator-takeover double lock converge here: the gateway-side gate
 * reports through `beginOperatorTakeover` when a browser tool boundary parks, and the
 * harness-side gate reports through `reportHarnessPaused` when the container itself consumes
 * a `pause` command first. Deduplication is per step so a checkpoint is never published or
 * timed twice.
 *
 * All side effects (pause/resume the job clock, publish canvas events, set the browser
 * session status, abort/release the step) are injected, so the decision and timeout logic can
 * be tested without a database, Docker, or Inngest.
 */

export interface StepLocation {
  runId: string;
  nodeId: string;
  attempt: number;
}

export interface BrowserSessionRef {
  sessionId: string;
  runId: string;
  nodeId: string;
  attempt: number;
}

export interface StalledCheckpoint {
  checkpointId: string;
  location: StepLocation;
  /** The current kind: `stalled` until taken over, then `operator_takeover`. */
  checkpointKind: StepCheckpointKind;
  stallReason: string;
  recentActions: string[];
  currentUrl?: string;
  browserSessionId?: string;
  /** Registrable site domain the takeover concerns, when known. */
  siteDomain?: string;
  /** Explicit profile binding carried by the gateway checkpoint, when known. */
  profileKey?: string;
  deadlineAtMs: number;
  /** Set once the operator takes over; suppresses the unattended timeout. */
  operatorTakeover: boolean;
}

type CheckpointEntry = StalledCheckpoint & {
  unattendedTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Incremented on every re-arm/clear so a stale timeout callback is a no-op. */
  idleGeneration?: number;
};

export interface StepControlHubDeps {
  unattendedTimeoutMs: number;
  /** Zero-input idle window for an attended operator takeover. Defaults to 30 minutes. */
  operatorIdleTimeoutMs?: number;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  pauseClock: (location: StepLocation) => void;
  resumeClock: (location: StepLocation) => void;
  /** Publish `checkpoint_waiting` for the given kind. */
  publishCheckpointWaiting: (params: {
    location: StepLocation;
    checkpointId: string;
    checkpointKind: StepCheckpointKind;
    stallReason: string;
    recentActions: string[];
    currentUrl?: string;
    browserSessionId?: string;
    siteDomain?: string;
    profileKey?: string;
    deadlineAtMs: number;
  }) => Promise<void>;
  /** Publish `checkpoint_resolved` for the given decision. */
  publishCheckpointResolved: (params: {
    location: StepLocation;
    checkpointId: string;
    checkpointKind: StepCheckpointKind;
    decision: string;
  }) => Promise<void>;
  /** Abort the sandbox job and release the browser session for a hard stop. */
  stopStep: (location: StepLocation, reason: string) => Promise<void>;
  /** Live browser sessions, used to annotate/freeze the session a step owns. */
  listBrowserSessions?: () => readonly BrowserSessionRef[];
  /** Mark the associated browser session `awaiting_human_login` / `active`. */
  setBrowserSessionStatus?: (
    sessionId: string,
    status: 'awaiting_human_login' | 'active',
  ) => void | Promise<void>;
  /**
   * Called when a control-plane-owned attended takeover idles out (no user input for the
   * idle window). The caller aborts the job, releases the browser session and records the
   * Chinese reason.
   */
  onOperatorIdleStop?: (params: {
    location: StepLocation;
    browserSessionId?: string;
    message: string;
  }) => void | Promise<void>;
}

function keyOf(location: StepLocation): string {
  return `${location.runId}\u0000${location.nodeId}\u0000${String(location.attempt)}`;
}

export class StepControlHub {
  private readonly deps: StepControlHubDeps;
  private readonly queues = new Map<string, StepControlCommand[]>();
  private readonly stalled = new Map<string, CheckpointEntry>();
  private readonly idleTimeoutMs: number;

  constructor(deps: StepControlHubDeps) {
    this.deps = deps;
    this.idleTimeoutMs = deps.operatorIdleTimeoutMs ?? 30 * 60 * 1000;
  }

  /**
   * Queue a command for the container to pick up on its next poll.
   *
   * Any pending `pause` is dropped when a resume-like command (`resume` / `hint` / `stop`)
   * is queued: a hand-back supersedes the freeze it answers, so an unconsumed `pause` can
   * never sit ahead of the hand-back and re-park the harness (Issue #23 P0-1).
   */
  queueCommand(location: StepLocation, command: StepControlCommand): void {
    const key = keyOf(location);
    let queue = this.queues.get(key);
    if (queue === undefined) {
      queue = [];
      this.queues.set(key, queue);
    }
    if (command.kind === 'resume' || command.kind === 'hint' || command.kind === 'stop') {
      const remaining = queue.filter((entry) => entry.kind !== 'pause');
      queue.length = 0;
      queue.push(...remaining);
    }
    queue.push(command);
  }

  /** Take and clear the typed commands queued for one step. */
  drainCommands(location: StepLocation): StepControlCommand[] {
    const key = keyOf(location);
    const queue = this.queues.get(key) ?? [];
    this.queues.delete(key);
    return queue;
  }

  /** The live checkpoint for a step, if any (for tests / status). */
  stalledFor(location: StepLocation): StalledCheckpoint | undefined {
    const entry = this.stalled.get(keyOf(location));
    if (entry === undefined) return undefined;
    const { unattendedTimer: _unattended, idleTimer: _idle, ...rest } = entry;
    void _unattended;
    void _idle;
    return rest;
  }

  /**
   * Open the stalled checkpoint: pause the step clock, publish `checkpoint_waiting` and start
   * the unattended timer. Idempotent per step — a second report while one is live returns the
   * existing checkpoint rather than opening a second countdown.
   */
  async reportStall(report: StallReport, location: StepLocation): Promise<{ checkpointId: string }> {
    const key = keyOf(location);
    const existing = this.stalled.get(key);
    if (existing !== undefined) return { checkpointId: existing.checkpointId };

    const checkpointId = randomUUID();
    const deadlineAtMs = this.deps.now() + this.deps.unattendedTimeoutMs;
    const browserSessionId = this.resolveBrowserSession(location, report.browserSessionId);
    this.deps.pauseClock(location);
    const entry: CheckpointEntry = {
      checkpointId,
      location,
      checkpointKind: 'stalled',
      stallReason: report.stallReason,
      recentActions: report.recentActions,
      ...(report.currentUrl === undefined ? {} : { currentUrl: report.currentUrl }),
      ...(browserSessionId === undefined ? {} : { browserSessionId }),
      deadlineAtMs,
      operatorTakeover: false,
    };
    entry.unattendedTimer = this.deps.setTimer(() => {
      void this.onTimeout(key, checkpointId);
    }, this.deps.unattendedTimeoutMs);
    this.stalled.set(key, entry);

    // A stalled step's browser session must not be idle-reaped while the operator is
    // deciding; mark it as waiting for a human and restore it on continue/stop/timeout.
    await this.setBrowserStatus(browserSessionId, 'awaiting_human_login');

    await this.deps.publishCheckpointWaiting({
      location,
      checkpointId,
      checkpointKind: 'stalled',
      stallReason: report.stallReason,
      recentActions: report.recentActions,
      ...(report.currentUrl === undefined ? {} : { currentUrl: report.currentUrl }),
      ...(browserSessionId === undefined ? {} : { browserSessionId }),
      deadlineAtMs,
    });
    return { checkpointId };
  }

  /**
   * Apply an operator decision to a live checkpoint.
   *
   * - `continue`: queue a `hint` (or a plain `resume` when no hint was given), resume the
   *   clock, restore the browser session and resolve the checkpoint as `resumed`.
   * - `takeover`: keep the step paused for interactive control, cancel the unattended timer
   *   (a human is now attending), publish as `operator_takeover` and arm the 30-minute idle
   *   timer. A later `continue`/`stop` finishes it.
   * - `stop`: queue `stop`, abort/release the step and resolve as `stopped`.
   *
   * Returns false when there is no live checkpoint for the location.
   */
  async decide(
    location: StepLocation,
    decision: StallDecision,
    hint?: string,
  ): Promise<boolean> {
    const key = keyOf(location);
    const entry = this.stalled.get(key);
    if (entry === undefined) return false;

    if (decision === 'takeover') {
      entry.operatorTakeover = true;
      entry.checkpointKind = 'operator_takeover';
      if (entry.unattendedTimer !== undefined) {
        this.deps.clearTimer(entry.unattendedTimer);
        entry.unattendedTimer = undefined;
      }
      const browserSessionId =
        entry.browserSessionId ?? this.resolveBrowserSession(location, undefined);
      if (browserSessionId !== undefined) entry.browserSessionId = browserSessionId;
      await this.setBrowserStatus(entry.browserSessionId, 'awaiting_human_login');
      this.queueCommand(location, { id: randomUUID(), kind: 'pause' });
      this.armIdleTimer(key, entry);
      await this.deps.publishCheckpointWaiting({
        location,
        checkpointId: entry.checkpointId,
        checkpointKind: 'operator_takeover',
        stallReason: entry.stallReason,
        recentActions: entry.recentActions,
        ...(entry.currentUrl === undefined ? {} : { currentUrl: entry.currentUrl }),
        ...(entry.browserSessionId === undefined
          ? {}
          : { browserSessionId: entry.browserSessionId }),
        ...(entry.siteDomain === undefined ? {} : { siteDomain: entry.siteDomain }),
        ...(entry.profileKey === undefined ? {} : { profileKey: entry.profileKey }),
        deadlineAtMs: entry.deadlineAtMs,
      });
      return true;
    }

    this.clearTimers(entry);
    this.stalled.delete(key);
    await this.setBrowserStatus(entry.browserSessionId, 'active');
    this.deps.resumeClock(location);

    if (decision === 'continue') {
      if (hint !== undefined && hint.trim() !== '') {
        this.queueCommand(location, { id: randomUUID(), kind: 'hint', instruction: hint });
      } else {
        this.queueCommand(location, { id: randomUUID(), kind: 'resume' });
      }
      await this.deps.publishCheckpointResolved({
        location,
        checkpointId: entry.checkpointId,
        checkpointKind: entry.checkpointKind,
        decision: 'resumed',
      });
      return true;
    }

    // stop
    const reason = '用户已停止';
    this.queueCommand(location, { id: randomUUID(), kind: 'stop', reason });
    await this.deps.stopStep(location, reason).catch(() => undefined);
    await this.deps.publishCheckpointResolved({
      location,
      checkpointId: entry.checkpointId,
      checkpointKind: entry.checkpointKind,
      decision: 'stopped',
    });
    return true;
  }

  /**
   * Harness-first receipt of a `pause` command (Issue #23 P0-1).
   *
   * When the container reaches its tool boundary before the gateway reaches a browser tool
   * boundary, nothing else would publish the takeover checkpoint. The container reports here
   * with its token-derived location; the hub opens the attended `operator_takeover` entry
   * (unless a stall checkpoint is already open, in which case that stalled pause owns the
   * decision) and returns which mode the container should wait in.
   */
  async reportHarnessPaused(
    location: StepLocation,
    options?: { currentUrl?: string },
  ): Promise<{ mode: StepCheckpointKind; checkpointId?: string }> {
    const existing = this.stalled.get(keyOf(location));
    if (existing !== undefined) {
      return {
        mode: existing.checkpointKind,
        checkpointId: existing.checkpointId,
      };
    }
    const result = await this.beginOperatorTakeover(
      {
        location,
        ...(options?.currentUrl === undefined ? {} : { currentUrl: options.currentUrl }),
      },
      { idleTimerManagedByGateway: false },
    );
    return { mode: 'operator_takeover', checkpointId: result.checkpointId };
  }

  /**
   * Open (or dedupe) an attended `operator_takeover` checkpoint.
   *
   * Two callers reach this: the gateway gate when a parked browser tool boundary fires
   * (`idleTimerManagedByGateway: true`, the gateway owns its own 30-minute timer) and the
   * harness-first receipt above. A second call for the same step is a no-op so a checkpoint
   * is never published or timed twice.
   */
  async beginOperatorTakeover(
    params: {
      location: StepLocation;
      browserSessionId?: string;
      checkpointId?: string;
      reason?: string;
      currentUrl?: string;
      siteDomain?: string;
      profileKey?: string;
      deadlineAtMs?: number;
    },
    options: { idleTimerManagedByGateway: boolean },
  ): Promise<{ checkpointId: string; deduped: boolean }> {
    const key = keyOf(params.location);
    const existing = this.stalled.get(key);
    if (existing !== undefined && existing.checkpointKind === 'operator_takeover') {
      if (params.browserSessionId !== undefined && existing.browserSessionId === undefined) {
        existing.browserSessionId = params.browserSessionId;
      }
      await this.setBrowserStatus(existing.browserSessionId, 'awaiting_human_login');
      return { checkpointId: existing.checkpointId, deduped: true };
    }

    const resolvedSession = this.resolveBrowserSession(
      params.location,
      params.browserSessionId ?? existing?.browserSessionId,
    );
    let entry: CheckpointEntry;
    if (existing !== undefined) {
      // A `stalled` checkpoint transitioned to takeover: preserve the stall context but
      // replace the unattended countdown with the attended idle window.
      if (existing.unattendedTimer !== undefined) {
        this.deps.clearTimer(existing.unattendedTimer);
        existing.unattendedTimer = undefined;
      }
      existing.operatorTakeover = true;
      existing.checkpointKind = 'operator_takeover';
      if (params.checkpointId !== undefined) existing.checkpointId = params.checkpointId;
      if (resolvedSession !== undefined) existing.browserSessionId = resolvedSession;
      if (params.currentUrl !== undefined) existing.currentUrl = params.currentUrl;
      if (params.siteDomain !== undefined) existing.siteDomain = params.siteDomain;
      if (params.profileKey !== undefined) existing.profileKey = params.profileKey;
      if (params.reason !== undefined) existing.stallReason = params.reason;
      entry = existing;
    } else {
      entry = {
        checkpointId: params.checkpointId ?? randomUUID(),
        location: params.location,
        checkpointKind: 'operator_takeover',
        stallReason: params.reason ?? '用户请求暂停并接管浏览器，等待人工操作完成',
        recentActions: [],
        ...(params.currentUrl === undefined ? {} : { currentUrl: params.currentUrl }),
        ...(params.siteDomain === undefined ? {} : { siteDomain: params.siteDomain }),
        ...(params.profileKey === undefined ? {} : { profileKey: params.profileKey }),
        ...(resolvedSession === undefined ? {} : { browserSessionId: resolvedSession }),
        deadlineAtMs:
          params.deadlineAtMs ?? this.deps.now() + this.idleTimeoutMs,
        operatorTakeover: true,
      };
      this.deps.pauseClock(params.location);
      this.stalled.set(key, entry);
    }

    await this.setBrowserStatus(entry.browserSessionId, 'awaiting_human_login');
    if (options.idleTimerManagedByGateway) {
      // The gateway arms and refreshes its own idle timer and reports its timeout through
      // `onOperatorIdleStop`; the hub only records the deadline for the UI countdown.
      if (params.deadlineAtMs !== undefined) entry.deadlineAtMs = params.deadlineAtMs;
    } else {
      this.armIdleTimer(key, entry);
    }

    await this.deps.publishCheckpointWaiting({
      location: params.location,
      checkpointId: entry.checkpointId,
      checkpointKind: 'operator_takeover',
      stallReason: entry.stallReason,
      recentActions: entry.recentActions,
      ...(entry.currentUrl === undefined ? {} : { currentUrl: entry.currentUrl }),
      ...(entry.browserSessionId === undefined
        ? {}
        : { browserSessionId: entry.browserSessionId }),
      ...(entry.siteDomain === undefined ? {} : { siteDomain: entry.siteDomain }),
      ...(entry.profileKey === undefined ? {} : { profileKey: entry.profileKey }),
      deadlineAtMs: entry.deadlineAtMs,
    });
    return { checkpointId: entry.checkpointId, deduped: false };
  }

  /**
   * Refresh the attended-takeover idle clock on user input (`recordUserInput`).
   *
   * Only control-plane-owned timers are refreshed here; a gateway-owned wait resets its own
   * timer from the same input event. A no-op when no takeover matches the session.
   */
  recordOperatorInput(sessionId: string): void {
    for (const [key, entry] of this.stalled) {
      if (entry.checkpointKind !== 'operator_takeover') continue;
      const entrySession =
        entry.browserSessionId ?? this.resolveBrowserSession(entry.location, undefined);
      if (entrySession !== sessionId) continue;
      if (entry.idleTimer === undefined) continue;
      this.armIdleTimer(key, entry);
    }
  }

  /**
   * End a takeover (or any step checkpoint) from an HTTP decision: clear the record and its
   * timers and restore the browser session to `active`.
   *
   * Clearing the entry is what keeps a later stall report from hitting the idempotent branch
   * and staying permanently silent (Issue #23 P0-2).
   */
  async finishOperatorTakeover(location: StepLocation): Promise<void> {
    const key = keyOf(location);
    const entry = this.stalled.get(key);
    if (entry === undefined) return;
    this.clearTimers(entry);
    this.stalled.delete(key);
    await this.setBrowserStatus(entry.browserSessionId, 'active');
  }

  /** The unattended timer fired: auto-stop and release, recording the timeout reason. */
  private async onTimeout(key: string, checkpointId: string): Promise<void> {
    const entry = this.stalled.get(key);
    if (entry === undefined || entry.checkpointId !== checkpointId) return;
    // A taken-over checkpoint is attended; its timer was cancelled, but be defensive.
    if (entry.operatorTakeover) return;
    this.clearTimers(entry);
    this.stalled.delete(key);
    const reason = '疑似卡死且等待人工确认超时（10 分钟），已自动停止并已释放资源';
    // The stop command's reason is the operator-facing text the container prints as its
    // failure record; the machine label lives on the resolved event (`stalled_timeout`).
    this.queueCommand(entry.location, { id: randomUUID(), kind: 'stop', reason });
    this.deps.resumeClock(entry.location);
    await this.setBrowserStatus(entry.browserSessionId, 'active');
    await this.deps.stopStep(entry.location, reason).catch(() => undefined);
    await this.deps
      .publishCheckpointResolved({
        location: entry.location,
        checkpointId,
        checkpointKind: 'stalled',
        decision: 'stalled_timeout',
      })
      .catch(() => undefined);
  }

  /** The attended-takeover idle timer fired: stop and release after the zero-input window. */
  private async onOperatorIdleTimeout(
    key: string,
    checkpointId: string,
    generation: number,
  ): Promise<void> {
    const entry = this.stalled.get(key);
    if (entry === undefined || entry.checkpointId !== checkpointId) return;
    if (entry.checkpointKind !== 'operator_takeover') return;
    if (entry.idleGeneration !== generation) return;
    this.clearTimers(entry);
    this.stalled.delete(key);
    const minutes = Math.max(1, Math.round(this.idleTimeoutMs / 60_000));
    const message = `人工接管 ${String(minutes)} 分钟无操作，已自动停止并释放资源`;
    this.queueCommand(entry.location, { id: randomUUID(), kind: 'stop', reason: message });
    await this.setBrowserStatus(entry.browserSessionId, 'active');
    try {
      await this.deps.onOperatorIdleStop?.({
        location: entry.location,
        ...(entry.browserSessionId === undefined
          ? {}
          : { browserSessionId: entry.browserSessionId }),
        message,
      });
    } catch {
      // Recording the timeout must not reopen a released wait; fall back to stopStep.
      await this.deps.stopStep(entry.location, message).catch(() => undefined);
    }
  }

  private armIdleTimer(key: string, entry: CheckpointEntry): void {
    if (entry.idleTimer !== undefined) this.deps.clearTimer(entry.idleTimer);
    entry.idleGeneration = (entry.idleGeneration ?? 0) + 1;
    const generation = entry.idleGeneration;
    entry.deadlineAtMs = this.deps.now() + this.idleTimeoutMs;
    const checkpointId = entry.checkpointId;
    entry.idleTimer = this.deps.setTimer(() => {
      void this.onOperatorIdleTimeout(key, checkpointId, generation);
    }, this.idleTimeoutMs);
  }

  private clearTimers(entry: CheckpointEntry): void {
    if (entry.unattendedTimer !== undefined) {
      this.deps.clearTimer(entry.unattendedTimer);
      entry.unattendedTimer = undefined;
    }
    if (entry.idleTimer !== undefined) {
      this.deps.clearTimer(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    // Invalidate any callback that was already queued before the clear.
    entry.idleGeneration = (entry.idleGeneration ?? 0) + 1;
  }

  private resolveBrowserSession(
    location: StepLocation,
    explicit: string | undefined,
  ): string | undefined {
    if (explicit !== undefined && explicit !== '') return explicit;
    const sessions = this.deps.listBrowserSessions?.() ?? [];
    const match = sessions.find(
      (session) =>
        session.runId === location.runId &&
        session.nodeId === location.nodeId &&
        (location.attempt <= 0 || session.attempt === location.attempt),
    );
    return match?.sessionId;
  }

  private async setBrowserStatus(
    sessionId: string | undefined,
    status: 'awaiting_human_login' | 'active',
  ): Promise<void> {
    if (sessionId === undefined || this.deps.setBrowserSessionStatus === undefined) return;
    try {
      await this.deps.setBrowserSessionStatus(sessionId, status);
    } catch {
      // Status bookkeeping is best-effort; it must never fail the decision or timeout.
    }
  }

  /** Cancel every pending timer (shutdown). */
  dispose(): void {
    for (const entry of this.stalled.values()) {
      this.clearTimers(entry);
    }
    this.stalled.clear();
    this.queues.clear();
  }
}

/**
 * The 2A soft-pause trigger for the 1.5M cumulative token soft limit (Issue #23 P1-1).
 *
 * Opens the stalled checkpoint with a Chinese reason naming the limit and asks the operator
 * whether to continue / take over / stop, then queues a `pause` so the harness parks at its
 * next tool boundary. The hard stop at 2.25M remains the gateway's own `STEP_TOKEN_HARD_LIMIT_FACTOR`.
 */
export async function openBudgetSoftLimitStall(
  hub: StepControlHub,
  location: StepLocation,
  event: { tokens: number; softLimit: number; hardLimit: number },
): Promise<void> {
  const tokens = event.tokens.toLocaleString('en-US');
  const soft = event.softLimit.toLocaleString('en-US');
  const hard = event.hardLimit.toLocaleString('en-US');
  await hub.reportStall(
    {
      stallReason: `本步骤累计用量已达保护软上限（${tokens} / ${soft} tokens），请确认是否继续、人工接管或停止`,
      recentActions: [
        `累计使用 ${tokens} tokens（软上限 ${soft}，硬停止 ${hard}）`,
      ],
    },
    location,
  );
  hub.queueCommand(location, { id: randomUUID(), kind: 'pause' });
}
