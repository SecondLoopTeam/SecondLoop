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
 * - the live step checkpoint: a `stalled` soft pause or an `operator_takeover` attended
 *   pause. Both wait indefinitely for an operator decision (Issue #30 removed the 10-minute
 *   unattended and 30-minute idle auto-stop timers); only `resume` / `hint` / `stop` ends
 *   them.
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
  /**
   * Per-item identity of a running step (Issue #52 stage B review P0-4).
   *
   * An element step runs one container per item, all at the same attempt number, so a stop or a
   * takeover release keyed on `(run, node, attempt)` alone killed a sibling item's container.
   * Optional because an operator decision may not name an item; `decide` then resolves it from
   * the live checkpoint instead of guessing (see `resolveDecisionLocation`).
   */
  itemKey?: string;
  attempt: number;
}

export interface BrowserSessionRef {
  sessionId: string;
  runId: string;
  nodeId: string;
  /** Per-item identity of the session (Issue #52 stage B review P0-4). */
  itemKey?: string;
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
  /** Optional display deadline carried from a gateway checkpoint; no server timer enforces it. */
  deadlineAtMs?: number;
  /** Set once the operator takes over. */
  operatorTakeover: boolean;
}

type CheckpointEntry = StalledCheckpoint;

export interface StepControlHubDeps {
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
    deadlineAtMs?: number;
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
}

function keyOf(location: StepLocation): string {
  // The item is part of the key: two items of one node park their own checkpoints and drain
  // their own command queues, so a hint or a stop for one never reaches the other.
  return `${location.runId}\u0000${location.nodeId}\u0000${location.itemKey ?? ''}\u0000${String(
    location.attempt,
  )}`;
}

export class StepControlHub {
  private readonly deps: StepControlHubDeps;
  private readonly queues = new Map<string, StepControlCommand[]>();
  private readonly stalled = new Map<string, CheckpointEntry>();

  constructor(deps: StepControlHubDeps) {
    this.deps = deps;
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
    return this.stalled.get(keyOf(location));
  }

  /**
   * The location a decision applies to, when the caller could not name the item.
   *
   * The operator's stall-decision route carries `(run, node, attempt)` but not the item, while
   * the checkpoint that reported the stall does. Returning the unique live checkpoint's own
   * location keeps the stop precise. Two items of one node can both be parked at the same
   * attempt; then the decision is genuinely ambiguous and nothing is released — silently
   * choosing one would take a sibling's container down with it (review P0-4).
   */
  private resolveDecisionLocation(location: StepLocation): StepLocation | undefined {
    const exact = this.stalled.get(keyOf(location));
    if (exact !== undefined) return exact.location;
    if (location.itemKey !== undefined && location.itemKey !== '') return undefined;
    const candidates = [...this.stalled.values()].filter(
      (entry) =>
        entry.location.runId === location.runId &&
        entry.location.nodeId === location.nodeId &&
        entry.location.attempt === location.attempt,
    );
    return candidates.length === 1 ? candidates[0]?.location : undefined;
  }

  /**
   * Open the stalled checkpoint: pause the step clock and publish `checkpoint_waiting`.
   * Idempotent per step — a second report while one is live returns the existing checkpoint.
   * There is no unattended timer: the step waits until the operator answers (Issue #30).
   */
  async reportStall(report: StallReport, location: StepLocation): Promise<{ checkpointId: string }> {
    const key = keyOf(location);
    const existing = this.stalled.get(key);
    if (existing !== undefined) return { checkpointId: existing.checkpointId };

    const checkpointId = randomUUID();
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
      operatorTakeover: false,
    };
    this.stalled.set(key, entry);

    // A stalled step's browser session must not be idle-reaped while the operator is
    // deciding; mark it as waiting for a human and restore it on continue/stop.
    await this.setBrowserStatus(browserSessionId, 'awaiting_human_login');

    await this.deps.publishCheckpointWaiting({
      location,
      checkpointId,
      checkpointKind: 'stalled',
      stallReason: report.stallReason,
      recentActions: report.recentActions,
      ...(report.currentUrl === undefined ? {} : { currentUrl: report.currentUrl }),
      ...(browserSessionId === undefined ? {} : { browserSessionId }),
    });
    return { checkpointId };
  }

  /**
   * Apply an operator decision to a live checkpoint.
   *
   * - `continue`: queue a `hint` (or a plain `resume` when no hint was given), resume the
   *   clock, restore the browser session and resolve the checkpoint as `resumed`.
   * - `takeover`: keep the step paused for interactive control, publish as
   *   `operator_takeover`. A later `continue`/`stop` finishes it.
   * - `stop`: queue `stop`, abort/release the step and resolve as `stopped`.
   *
   * Returns false when there is no live checkpoint for the location.
   */
  async decide(
    locationIn: StepLocation,
    decision: StallDecision,
    hint?: string,
  ): Promise<boolean> {
    // The checkpoint's own location wins when the caller did not name the item, so every side
    // effect below (stop, clock, command queue) is scoped to the item that actually parked.
    const location = this.resolveDecisionLocation(locationIn);
    if (location === undefined) return false;
    const key = keyOf(location);
    const entry = this.stalled.get(key);
    if (entry === undefined) return false;

    if (decision === 'takeover') {
      entry.operatorTakeover = true;
      entry.checkpointKind = 'operator_takeover';
      const browserSessionId =
        entry.browserSessionId ?? this.resolveBrowserSession(location, undefined);
      if (browserSessionId !== undefined) entry.browserSessionId = browserSessionId;
      await this.setBrowserStatus(entry.browserSessionId, 'awaiting_human_login');
      this.queueCommand(location, { id: randomUUID(), kind: 'pause' });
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
        ...(entry.deadlineAtMs === undefined ? {} : { deadlineAtMs: entry.deadlineAtMs }),
      });
      return true;
    }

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
   * Two callers reach this: the gateway gate when a parked browser tool boundary fires and
   * the harness-first receipt above. A second call for the same step is a no-op so a
   * checkpoint is never published twice. There is no idle auto-stop timer (Issue #30).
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
    _options?: { idleTimerManagedByGateway?: boolean },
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
      // A `stalled` checkpoint transitioned to takeover: preserve the stall context.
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
        ...(params.deadlineAtMs === undefined ? {} : { deadlineAtMs: params.deadlineAtMs }),
        operatorTakeover: true,
      };
      this.deps.pauseClock(params.location);
      this.stalled.set(key, entry);
    }

    await this.setBrowserStatus(entry.browserSessionId, 'awaiting_human_login');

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
      ...(entry.deadlineAtMs === undefined ? {} : { deadlineAtMs: entry.deadlineAtMs }),
    });
    return { checkpointId: entry.checkpointId, deduped: false };
  }

  /**
   * Retained as a no-op for the operator-input route: the attended-takeover idle timer was
   * removed (Issue #30), so input no longer needs to refresh a deadline.
   */
  recordOperatorInput(_sessionId: string): void {}

  /**
   * End a takeover (or any step checkpoint) from an HTTP decision: clear the record and
   * restore the browser session to `active`.
   *
   * Clearing the entry is what keeps a later stall report from hitting the idempotent branch
   * and staying permanently silent (Issue #23 P0-2).
   */
  async finishOperatorTakeover(location: StepLocation): Promise<void> {
    const key = keyOf(location);
    const entry = this.stalled.get(key);
    if (entry === undefined) return;
    this.stalled.delete(key);
    await this.setBrowserStatus(entry.browserSessionId, 'active');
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
        // Item-scoped when the location names an item (review P0-4): two items of one node
        // otherwise resolve each other's browser session.
        (location.itemKey === undefined ||
          (session.itemKey ?? '') === location.itemKey) &&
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

  /** Clear every live checkpoint (shutdown). */
  dispose(): void {
    this.stalled.clear();
    this.queues.clear();
  }
}
