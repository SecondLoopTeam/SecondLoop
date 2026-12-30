import { randomBytes, randomUUID } from 'node:crypto';
import type {
  MigrationActivityItem,
  MigrationChannelScope,
  MigrationChannelStatus,
  MigrationEvent,
  MigrationStartResult,
  MigrationWorkflowSummary,
} from '@secondloop/core';
import { equalText } from '@secondloop/adapters-selfhost';
import { buildMigrationGuide } from './migration-guide.js';

/**
 * Pure in-memory migration channel session state (Issue #204).
 *
 * The bearer token is generated from CSPRNG bytes, lives only in this object and is never
 * derived from `signingSecret` / `secret.key`. It is handed out exactly once by `start()` and
 * deliberately omitted from every status snapshot and event payload.
 */

export const MIGRATION_TRIAL_MAX_TOTAL_ATTEMPTS = 20;
export const MIGRATION_TRIAL_MAX_CONSECUTIVE_FAILURES = 5;
export const MIGRATION_TRIAL_MAX_CONCURRENT = 2;
export const MIGRATION_RECENT_ACTIVITY_LIMIT = 30;
export const MIGRATION_MIGRATED_WORKFLOW_LIMIT = 50;

export interface MigrationTrialLimits {
  maxTotalAttempts: number;
  maxConsecutiveFailures: number;
  maxConcurrent: number;
}

export const DEFAULT_MIGRATION_TRIAL_LIMITS: Readonly<MigrationTrialLimits> = {
  maxTotalAttempts: MIGRATION_TRIAL_MAX_TOTAL_ATTEMPTS,
  maxConsecutiveFailures: MIGRATION_TRIAL_MAX_CONSECUTIVE_FAILURES,
  maxConcurrent: MIGRATION_TRIAL_MAX_CONCURRENT,
};

export interface MigrationChannelOptions {
  /** Actual listening port, or a getter once the server has bound an ephemeral port. */
  port: number | null | (() => number | null);
  baseUrl?: string | ((port: number | null) => string | null);
  limits?: Partial<MigrationTrialLimits>;
  onEvent?: (event: MigrationEvent) => void;
  /** Abort one in-flight trial run; injected from main.ts using `abortRunById`. */
  abortRun?: (runId: string) => Promise<unknown> | unknown;
  now?: () => Date;
  newId?: () => string;
}

export interface MigrationChannelStart {
  status: MigrationChannelStatus;
  token: string;
  guideText: string;
}

export interface MigrationWorkflowInput {
  graphId: string;
  title: string;
  stepCount: number;
}

export interface MigrationTrialCircuitOpenErrorInfo {
  code: 'trial_circuit_open';
  reason: string;
  hint: string;
  statusCode: 429;
}

export class MigrationTrialCircuitOpenError extends Error {
  readonly code = 'trial_circuit_open' as const;
  readonly statusCode = 429 as const;
  readonly reason: string;
  readonly hint: string;

  constructor(reason: string) {
    super(reason);
    this.name = 'MigrationTrialCircuitOpenError';
    this.reason = reason;
    this.hint = reason;
  }
}

interface ActiveTrialEntry {
  graphId: string;
  rootRunId: string;
  status?: string;
  lastReportedStatus?: string;
  waitingNoted?: boolean;
}

interface InternalWorkflowSummary extends MigrationWorkflowSummary {}

function cloneScope(scope: MigrationChannelScope): MigrationChannelScope {
  return scope.mode === 'locked_workflow'
    ? { mode: 'locked_workflow', graphId: scope.graphId }
    : { mode: 'create_only' };
}

function normalizeScope(
  scope: MigrationChannelScope | undefined,
): MigrationChannelScope {
  if (scope === undefined) return { mode: 'create_only' };
  if (scope.mode === 'locked_workflow') {
    if (typeof scope.graphId !== 'string' || scope.graphId.trim() === '') {
      throw new Error('locked_workflow scope requires a non-empty graphId');
    }
    return { mode: 'locked_workflow', graphId: scope.graphId.trim() };
  }
  return { mode: 'create_only' };
}

function isTerminalStatus(status: string): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'aborted';
}

function statusNeedsHuman(status: string): boolean {
  return status === 'waiting_approval';
}

const CIRCUIT_CONSECUTIVE_REASON =
  '试跑已连续失败达上限，已自动熔断。请先检查缺失的环境变量、模型连接和失败步骤，修复后重置试跑熔断再继续。';
const CIRCUIT_TOTAL_REASON =
  '本次迁移的试跑次数已达上限，已自动熔断。请先整理已完成的迁移稿，重置试跑熔断后再继续试跑。';
const CIRCUIT_CONCURRENT_REASON =
  '当前并发试跑已达上限（最多 2 个），请等待运行结束或中止其中一个后再继续试跑。';

export class MigrationChannel {
  readonly #limits: MigrationTrialLimits;
  readonly #getPort: () => number | null;
  readonly #baseUrlFor: (port: number | null) => string | null;
  readonly #onEvent?: (event: MigrationEvent) => void;
  readonly #abortRun?: (runId: string) => Promise<unknown> | unknown;
  readonly #now: () => Date;
  readonly #newId: () => string;

  #enabled = false;
  #connected = false;
  #token: string | null = null;
  #scope: MigrationChannelScope = { mode: 'create_only' };
  #lockedGraphId: string | null = null;
  #createdGraphIds = new Set<string>();
  #createdAt: string | null = null;
  #trialAttempts = 0;
  #consecutiveFailures = 0;
  #circuitLatchedReason: string | null = null;
  #activities: MigrationActivityItem[] = [];
  #workflows = new Map<string, InternalWorkflowSummary>();
  #active = new Map<string, ActiveTrialEntry>();
  #knownRoots = new Map<string, string>();
  #recordedRootOutcomes = new Set<string>();

  constructor(options: MigrationChannelOptions) {
    this.#limits = {
      maxTotalAttempts:
        options.limits?.maxTotalAttempts ?? DEFAULT_MIGRATION_TRIAL_LIMITS.maxTotalAttempts,
      maxConsecutiveFailures:
        options.limits?.maxConsecutiveFailures ??
        DEFAULT_MIGRATION_TRIAL_LIMITS.maxConsecutiveFailures,
      maxConcurrent: options.limits?.maxConcurrent ?? DEFAULT_MIGRATION_TRIAL_LIMITS.maxConcurrent,
    };
    this.#getPort =
      typeof options.port === 'function'
        ? options.port
        : () => (typeof options.port === 'number' ? options.port : null);
    this.#baseUrlFor =
      typeof options.baseUrl === 'function'
        ? options.baseUrl
        : typeof options.baseUrl === 'string'
          ? () => options.baseUrl as string
          : (port) => (port === null ? null : `http://127.0.0.1:${String(port)}`);
    this.#onEvent = options.onEvent;
    this.#abortRun = options.abortRun;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? (() => randomUUID());
  }

  get token(): string | null {
    return this.#token;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get limits(): Readonly<MigrationTrialLimits> {
    return this.#limits;
  }

  /** Start a fresh channel session. Any previous token is revoked immediately. */
  start(scope: MigrationChannelScope = { mode: 'create_only' }): MigrationChannelStart {
    const normalized = normalizeScope(scope);
    if (this.#enabled && this.#active.size > 0) {
      this.#triggerAbortForAllActive();
    }
    const token = randomBytes(32).toString('base64url');
    this.#enabled = true;
    this.#connected = true;
    this.#token = token;
    this.#scope = normalized;
    this.#lockedGraphId = normalized.mode === 'locked_workflow' ? normalized.graphId : null;
    this.#createdGraphIds = new Set<string>();
    this.#createdAt = this.#now().toISOString();
    this.#trialAttempts = 0;
    this.#consecutiveFailures = 0;
    this.#circuitLatchedReason = null;
    this.#activities = [];
    this.#workflows = new Map<string, InternalWorkflowSummary>();
    this.#active = new Map<string, ActiveTrialEntry>();
    this.#knownRoots = new Map<string, string>();
    this.#recordedRootOutcomes = new Set<string>();
    this.#pushActivity('connected', '迁移通道已启动，等待外部助手连接');
    const status = this.getStatus();
    this.#emit({ kind: 'channel_changed', status });
    const port = status.port ?? 0;
    const guideText = buildMigrationGuide({
      port,
      baseUrl: status.baseUrl ?? `http://127.0.0.1:${String(port)}`,
      scope: status.scope,
    });
    return { status, token, guideText };
  }

  /** Revoke the token, abort every active trial run (including discovered children), and stop. */
  async stop(): Promise<MigrationChannelStatus> {
    if (!this.#enabled && this.#token === null) {
      return this.getStatus();
    }
    this.#enabled = false;
    this.#connected = false;
    this.#token = null;
    this.#createdAt = null;
    const activeRunIds = Array.from(this.#active.keys());
    this.#active.clear();
    const aborts: Promise<unknown>[] = [];
    for (const runId of activeRunIds) {
      aborts.push(this.#invokeAbort(runId));
    }
    const status = this.getStatus();
    this.#emit({ kind: 'channel_changed', status });
    // Abort callbacks are invoked synchronously above; wait for their settlement so a direct
    // `await channel.stop()` observes persistence complete, but never fail shutdown on one.
    await Promise.allSettled(aborts);
    return this.getStatus();
  }

  /** Snapshot safe to send to the UI/bridge: never includes the bearer token. */
  getStatus(): MigrationChannelStatus {
    const port = this.#enabled ? this.#getPort() : null;
    const baseUrl = this.#enabled ? this.#baseUrlFor(port) : null;
    const circuitReason = this.#trialCircuitReason();
    return {
      enabled: this.#enabled,
      port,
      baseUrl,
      scope: cloneScope(this.#scope),
      allowedGraphIds: this.#allowedGraphIds(),
      connected: this.#connected,
      activeTrialCount: this.#active.size,
      trialAttempts: this.#trialAttempts,
      consecutiveFailures: this.#consecutiveFailures,
      trialCircuitOpen: this.isTrialCircuitOpen(),
      ...(circuitReason === undefined ? {} : { trialCircuitReason: circuitReason }),
      recentActivities: this.#activities.slice(-MIGRATION_RECENT_ACTIVITY_LIMIT).map((item) => ({ ...item })),
      migratedWorkflows: Array.from(this.#workflows.values())
        .slice(-MIGRATION_MIGRATED_WORKFLOW_LIMIT)
        .map((workflow) => ({ ...workflow })),
      createdAt: this.#createdAt,
    };
  }

  /** Constant-time bearer token validation. Stopped channels reject every candidate. */
  verifyToken(candidate: string | null | undefined): boolean {
    if (!this.#enabled || this.#token === null) return false;
    if (typeof candidate !== 'string' || candidate === '') return false;
    return equalText(candidate, this.#token);
  }

  isTrialCircuitOpen(): boolean {
    return this.#trialCircuitReason() !== undefined;
  }

  /** True when the graphId is inside the current scope (locked + channel-created, or created). */
  allowsGraph(graphId: string | null | undefined): boolean {
    if (typeof graphId !== 'string' || graphId === '') return false;
    if (this.#scope.mode === 'locked_workflow' && graphId === this.#lockedGraphId) return true;
    return this.#createdGraphIds.has(graphId);
  }

  isCreatedByChannel(graphId: string): boolean {
    return this.#createdGraphIds.has(graphId);
  }

  /** Record a workflow created through `POST /workflows` / `POST /workflows/import`. */
  recordWorkflowCreated(input: MigrationWorkflowInput): MigrationWorkflowSummary {
    const graphId = input.graphId;
    this.#createdGraphIds.add(graphId);
    const now = this.#now().toISOString();
    const existing = this.#workflows.get(graphId);
    const summary: InternalWorkflowSummary = {
      graphId,
      title: input.title,
      stepCount: input.stepCount,
      updatedAt: now,
      ...(existing?.lastTrialStatus === undefined
        ? {}
        : { lastTrialStatus: existing.lastTrialStatus }),
    };
    this.#workflows.set(graphId, summary);
    this.#trimWorkflows();
    this.#pushActivity(
      'workflow_created',
      `已新建迁移工作流「${input.title}」（${String(input.stepCount)} 个步骤）`,
      { graphId },
    );
    const copy = { ...summary };
    this.#emit({ kind: 'workflow_created', graphId, workflow: copy });
    this.#emit({ kind: 'channel_changed', status: this.getStatus() });
    return { ...summary };
  }

  /** Refresh a workflow summary without adding an activity (e.g. loading a locked draft). */
  rememberWorkflow(input: MigrationWorkflowInput): MigrationWorkflowSummary | null {
    if (!this.allowsGraph(input.graphId)) return null;
    const existing = this.#workflows.get(input.graphId);
    if (existing === undefined && !this.#createdGraphIds.has(input.graphId)) {
      // A locked workflow can be listed even before it is edited.
      if (!(this.#scope.mode === 'locked_workflow' && this.#lockedGraphId === input.graphId)) {
        return null;
      }
    }
    const summary: InternalWorkflowSummary = {
      graphId: input.graphId,
      title: input.title,
      stepCount: input.stepCount,
      updatedAt: existing?.updatedAt ?? this.#now().toISOString(),
      ...(existing?.lastTrialStatus === undefined
        ? {}
        : { lastTrialStatus: existing.lastTrialStatus }),
    };
    this.#workflows.set(input.graphId, summary);
    this.#trimWorkflows();
    return { ...summary };
  }

  /** Record a draft mutation made through the migration channel. */
  recordDraftUpdated(input: MigrationWorkflowInput): MigrationWorkflowSummary {
    const existing = this.#workflows.get(input.graphId);
    const now = this.#now().toISOString();
    const summary: InternalWorkflowSummary = {
      graphId: input.graphId,
      title: input.title,
      stepCount: input.stepCount,
      updatedAt: now,
      ...(existing?.lastTrialStatus === undefined
        ? {}
        : { lastTrialStatus: existing.lastTrialStatus }),
    };
    this.#workflows.set(input.graphId, summary);
    this.#trimWorkflows();
    this.#pushActivity(
      'draft_updated',
      `已更新迁移草稿「${input.title}」（${String(input.stepCount)} 个步骤）`,
      { graphId: input.graphId },
    );
    const copy = { ...summary };
    this.#emit({ kind: 'draft_updated', graphId: input.graphId, workflow: copy });
    this.#emit({ kind: 'channel_changed', status: this.getStatus() });
    return { ...summary };
  }

  recordSecretImported(targetKey: string, graphId?: string): void {
    this.#pushActivity(
      'secret_imported',
      `已盲导入敏感变量 ${targetKey}`,
      graphId === undefined ? {} : { graphId },
    );
    this.#emit({
      kind: 'secret_imported',
      targetKey,
      ...(graphId === undefined ? {} : { graphId }),
    });
    this.#emit({ kind: 'channel_changed', status: this.getStatus() });
  }

  recordActivity(
    kind: MigrationActivityItem['kind'],
    message: string,
    options: { graphId?: string; runId?: string } = {},
  ): MigrationActivityItem {
    return this.#pushActivity(kind, message, options);
  }

  /**
   * Reserve a trial slot synchronously. Must be called before `triggerRun`.
   * Throws `MigrationTrialCircuitOpenError` (429) with Chinese recovery text when limited.
   */
  beginTrial(graphId: string, runId: string): void {
    const blockedReason = this.#blockedReason();
    if (blockedReason !== undefined) {
      this.#blockTrial(graphId, runId, blockedReason);
    }
    if (this.#active.size >= this.#limits.maxConcurrent) {
      this.#blockTrial(graphId, runId, CIRCUIT_CONCURRENT_REASON);
    }
    this.#trialAttempts += 1;
    this.#active.set(runId, {
      graphId,
      rootRunId: runId,
      status: 'queued',
      lastReportedStatus: 'queued',
    });
    this.#knownRoots.set(runId, runId);
    this.#pushActivity('trial_started', `开始试跑工作流 ${graphId}`, { graphId, runId });
    this.#setWorkflowTrialStatus(graphId, 'running');
    this.#emit({ kind: 'trial_started', graphId, runId });
    this.#emit({ kind: 'channel_changed', status: this.getStatus() });
  }

  /** Release a reservation when `triggerRun` itself failed before a run existed. */
  failTrialStart(graphId: string, runId: string): void {
    const entry = this.#active.get(runId);
    if (entry === undefined) return;
    this.#active.delete(runId);
    this.#recordOutcome(entry, 'failed', runId);
  }

  /**
   * Observe a run status polled through `GET /runs/:id`.
   * Tracks terminal outcomes once per root trial (including resumed child runs) and emits
   * trial activity/event updates for the desktop UI.
   */
  observeRunStatus(runId: string, status: string): void {
    const entry = this.#active.get(runId);
    if (entry === undefined) return;
    if (isTerminalStatus(status)) {
      this.#clearActiveForRoot(entry.rootRunId);
      const rootRecorded = this.#recordedRootOutcomes.has(entry.rootRunId);
      if (!rootRecorded) {
        this.#recordOutcome(entry, status, runId);
      } else {
        this.#setWorkflowTrialStatus(entry.graphId, status);
        this.#emit({ kind: 'trial_updated', graphId: entry.graphId, runId, status });
        this.#emit({ kind: 'channel_changed', status: this.getStatus() });
      }
      return;
    }
    const previous = entry.status;
    entry.status = status;
    if (previous !== status) {
      this.#setWorkflowTrialStatus(entry.graphId, status);
      this.#emit({ kind: 'trial_updated', graphId: entry.graphId, runId, status });
      if (statusNeedsHuman(status) && entry.waitingNoted !== true) {
        entry.waitingNoted = true;
        this.#pushActivity('trial_waiting_human', '试跑正在等待人工处理（登录/断点）', {
          graphId: entry.graphId,
          runId,
        });
      } else if (status === 'running' && entry.lastReportedStatus !== 'running') {
        this.#pushActivity('trial_step', '试跑步骤推进中', { graphId: entry.graphId, runId });
      }
      entry.lastReportedStatus = status;
      this.#emit({ kind: 'channel_changed', status: this.getStatus() });
    }
  }

  /**
   * Register a child run discovered through the `baseRunId` chain (browser_login resume etc.).
   * Only runs descending from a channel-started trial are tracked; active children join the
   * abort set so closing the channel cannot leave them running in the background.
   */
  trackChainRun(
    parentRunId: string,
    childRunId: string,
    status: string,
    graphId?: string,
  ): void {
    if (parentRunId === childRunId) return;
    const rootRunId = this.#knownRoots.get(parentRunId);
    if (rootRunId === undefined) return;
    this.#knownRoots.set(childRunId, rootRunId);
    const parentEntry = this.#active.get(parentRunId);
    const resolvedGraphId = graphId ?? parentEntry?.graphId;
    if (resolvedGraphId === undefined) return;
    const existing = this.#active.get(childRunId);
    if (isTerminalStatus(status)) {
      this.#clearActiveForRoot(rootRunId);
      if (!this.#recordedRootOutcomes.has(rootRunId)) {
        this.#recordOutcome(
          { graphId: resolvedGraphId, rootRunId },
          status,
          childRunId,
        );
      }
      return;
    }
    if (existing === undefined) {
      this.#active.set(childRunId, {
        graphId: resolvedGraphId,
        rootRunId,
        status,
        lastReportedStatus: status,
      });
      this.#emit({ kind: 'channel_changed', status: this.getStatus() });
    } else {
      this.observeRunStatus(childRunId, status);
    }
  }

  /** Reset the circuit breaker (attempts + consecutive failures) so trials can resume. */
  resetTrialCircuitBreaker(): MigrationChannelStatus {
    this.#trialAttempts = 0;
    this.#consecutiveFailures = 0;
    this.#circuitLatchedReason = null;
    this.#emit({ kind: 'channel_changed', status: this.getStatus() });
    return this.getStatus();
  }

  activeRunIds(): string[] {
    return Array.from(this.#active.keys());
  }

  #clearActiveForRoot(rootRunId: string): void {
    for (const [runId, entry] of this.#active) {
      if (entry.rootRunId === rootRunId) this.#active.delete(runId);
    }
  }

  #allowedGraphIds(): string[] {
    const ids: string[] = [];
    if (this.#scope.mode === 'locked_workflow' && this.#lockedGraphId !== null) {
      ids.push(this.#lockedGraphId);
    }
    for (const graphId of this.#createdGraphIds) {
      if (!ids.includes(graphId)) ids.push(graphId);
    }
    return ids;
  }

  #trialCircuitReason(): string | undefined {
    if (this.#circuitLatchedReason !== null) return this.#circuitLatchedReason;
    if (this.#consecutiveFailures >= this.#limits.maxConsecutiveFailures) {
      return CIRCUIT_CONSECUTIVE_REASON;
    }
    if (this.#trialAttempts >= this.#limits.maxTotalAttempts) {
      return CIRCUIT_TOTAL_REASON;
    }
    return undefined;
  }

  #blockedReason(): string | undefined {
    const reason = this.#trialCircuitReason();
    if (reason !== undefined) return reason;
    return undefined;
  }

  #blockTrial(graphId: string, runId: string | undefined, reason: string): never {
    this.#pushActivity('trial_circuit_open', reason, {
      graphId,
      ...(runId === undefined ? {} : { runId }),
    });
    this.#emit({
      kind: 'trial_blocked',
      graphId,
      ...(runId === undefined ? {} : { runId }),
      reason,
      code: 'trial_circuit_open',
    });
    this.#emit({ kind: 'channel_changed', status: this.getStatus() });
    throw new MigrationTrialCircuitOpenError(reason);
  }

  #recordOutcome(entry: ActiveTrialEntry, status: string, runId: string): void {
    this.#recordedRootOutcomes.add(entry.rootRunId);
    if (status === 'succeeded') {
      this.#consecutiveFailures = 0;
      this.#circuitLatchedReason = null;
      this.#setWorkflowTrialStatus(entry.graphId, 'succeeded');
      this.#pushActivity('trial_succeeded', '试跑成功', {
        graphId: entry.graphId,
        runId,
      });
      this.#emit({ kind: 'trial_updated', graphId: entry.graphId, runId, status: 'succeeded' });
      this.#emit({ kind: 'channel_changed', status: this.getStatus() });
      return;
    }
    this.#consecutiveFailures += 1;
    this.#setWorkflowTrialStatus(entry.graphId, status);
    this.#pushActivity('trial_failed', `试跑结束但未成功（${status}）`, {
      graphId: entry.graphId,
      runId,
    });
    this.#emit({ kind: 'trial_updated', graphId: entry.graphId, runId, status });
    const reason = this.#trialCircuitReason();
    if (reason !== undefined) {
      this.#circuitLatchedReason = reason;
      this.#pushActivity('trial_circuit_open', reason, {
        graphId: entry.graphId,
        runId,
      });
      this.#emit({
        kind: 'trial_blocked',
        graphId: entry.graphId,
        runId,
        reason,
        code: 'trial_circuit_open',
      });
    }
    this.#emit({ kind: 'channel_changed', status: this.getStatus() });
  }

  #setWorkflowTrialStatus(graphId: string, lastTrialStatus: string): void {
    const summary = this.#workflows.get(graphId);
    if (summary === undefined) return;
    summary.lastTrialStatus = lastTrialStatus;
    summary.updatedAt = this.#now().toISOString();
  }

  #pushActivity(
    kind: MigrationActivityItem['kind'],
    message: string,
    options: { graphId?: string; runId?: string } = {},
  ): MigrationActivityItem {
    const item: MigrationActivityItem = {
      id: this.#newId(),
      kind,
      message,
      timestamp: this.#now().toISOString(),
      ...(options.graphId === undefined ? {} : { graphId: options.graphId }),
      ...(options.runId === undefined ? {} : { runId: options.runId }),
    };
    this.#activities.push(item);
    if (this.#activities.length > MIGRATION_RECENT_ACTIVITY_LIMIT) {
      this.#activities = this.#activities.slice(-MIGRATION_RECENT_ACTIVITY_LIMIT);
    }
    return { ...item };
  }

  #trimWorkflows(): void {
    if (this.#workflows.size <= MIGRATION_MIGRATED_WORKFLOW_LIMIT) return;
    const overflow = this.#workflows.size - MIGRATION_MIGRATED_WORKFLOW_LIMIT;
    const keys = this.#workflows.keys();
    for (let index = 0; index < overflow; index += 1) {
      const next = keys.next();
      if (next.done === true) break;
      this.#workflows.delete(next.value);
    }
  }

  #emit(event: MigrationEvent): void {
    const handler = this.#onEvent;
    if (handler === undefined) return;
    try {
      handler(event);
    } catch {
      // Event listeners must never break channel state transitions or HTTP responses.
    }
  }

  #triggerAbortForAllActive(): void {
    const runIds = Array.from(this.#active.keys());
    this.#active.clear();
    for (const runId of runIds) {
      void this.#invokeAbort(runId);
    }
  }

  #invokeAbort(runId: string): Promise<unknown> {
    const abort = this.#abortRun;
    if (abort === undefined) return Promise.resolve();
    try {
      return Promise.resolve(abort(runId)).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  }
}

export function createMigrationChannel(options: MigrationChannelOptions): MigrationChannel {
  return new MigrationChannel(options);
}

/** Build the start result for a channel once its guide text is available. */
export function buildMigrationStartResult(
  channel: MigrationChannel,
  started: MigrationChannelStart,
  guideText: string,
): MigrationStartResult {
  return {
    status: started.status,
    token: started.token,
    guideText,
  };
}
