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
  /**
   * Discover active descendant runs for the given root runs before `stop()` aborts them.
   * Injected from the router using the run table so children created by `resume` are aborted
   * even when the client never polled `GET /runs/:runId`.
   */
  resolveDescendants?: (
    rootRunIds: readonly string[],
  ) => Promise<readonly string[]> | readonly string[];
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

export class MigrationChannelClosedError extends Error {
  readonly code = 'channel_closed' as const;
  readonly statusCode = 401 as const;
  readonly status = 401 as const;

  constructor(message = '迁移通道已关闭或已重启，请重新启动通道并获取新令牌') {
    super(message);
    this.name = 'MigrationChannelClosedError';
  }
}

interface ActiveTrialEntry {
  graphId: string;
  rootRunId: string;
  generation: number;
  status?: string;
  lastReportedStatus?: string;
  waitingNoted?: boolean;
  depth: number;
  canceled?: boolean;
}

export interface MigrationChainSnapshotNode {
  id: string;
  graphId: string;
  status: string;
  depth: number;
}

export interface MigrationChainSnapshotEdge {
  parentRunId: string;
  childRunId: string;
}

export interface MigrationChainSnapshot {
  generation: number;
  rootRunId: string;
  graphId: string;
  nodes: readonly MigrationChainSnapshotNode[];
  edges: readonly MigrationChainSnapshotEdge[];
  targetRunId?: string;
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
  return (
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'aborted' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    status === 'timed_out'
  );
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
  #descendantResolver?: (
    rootRunIds: readonly string[],
  ) => Promise<readonly string[]> | readonly string[];
  readonly #now: () => Date;
  readonly #newId: () => string;

  #enabled = false;
  #connected = false;
  #token: string | null = null;
  #generation = 0;
  #stopPromise?: Promise<MigrationChannelStatus>;
  #replacementCleanup?: Promise<void>;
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
  #rootGraphs = new Map<string, string>();
  #rootGenerations = new Map<string, number>();
  #runStatuses = new Map<string, string>();
  #runDepths = new Map<string, number>();
  #chainChildren = new Map<string, Set<string>>();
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
    this.#descendantResolver = options.resolveDescendants;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? (() => randomUUID());
  }

  get token(): string | null {
    return this.#token;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  /** Monotonic channel session generation; every start/stop advances it. */
  get generation(): number {
    return this.#generation;
  }

  get limits(): Readonly<MigrationTrialLimits> {
    return this.#limits;
  }

  /** Route-level hook that wires descendant discovery into `stop()`. */
  setDescendantRunResolver(
    resolver:
      | ((rootRunIds: readonly string[]) => Promise<readonly string[]> | readonly string[])
      | undefined,
  ): void {
    this.#descendantResolver = resolver;
  }

  /** Start a fresh channel session. Any previous token is revoked immediately. */
  start(scope: MigrationChannelScope = { mode: 'create_only' }): MigrationChannelStart {
    const normalized = normalizeScope(scope);
    // Capture the old session's run ids BEFORE advancing the generation / clearing state so
    // replacement cleanup can never mix old descendants with the new session.
    const replacedActiveRunIds = Array.from(this.#active.keys());
    const replacedRootRunIds = new Set<string>();
    for (const entry of this.#active.values()) {
      entry.canceled = true;
      replacedRootRunIds.add(entry.rootRunId);
    }
    for (const rootRunId of this.#knownRoots.values()) replacedRootRunIds.add(rootRunId);
    const shouldCleanupReplaced = this.#enabled;
    const previousCleanup = this.#replacementCleanup;
    this.#generation += 1;
    this.#stopPromise = undefined;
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
    this.#rootGraphs = new Map<string, string>();
    this.#rootGenerations = new Map<string, number>();
    this.#runStatuses = new Map<string, string>();
    this.#runDepths = new Map<string, number>();
    this.#chainChildren = new Map<string, Set<string>>();
    this.#recordedRootOutcomes = new Set<string>();
    if (shouldCleanupReplaced) {
      // Invoke the shared cleanup immediately: known active runs abort synchronously, a
      // synchronous resolver aborts descendants before start() returns, and an async resolver
      // settles through allSettled in the background without blocking start().
      const cleanup = this.#cleanupSessionRuns(
        replacedActiveRunIds,
        Array.from(replacedRootRunIds),
      );
      this.#replacementCleanup =
        previousCleanup === undefined
          ? cleanup
          : Promise.allSettled([previousCleanup, cleanup]).then(() => undefined);
      void cleanup.catch(() => undefined);
    }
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
  stop(): Promise<MigrationChannelStatus> {
    if (this.#stopPromise !== undefined) return this.#stopPromise;
    if (!this.#enabled && this.#token === null) {
      return Promise.resolve(this.getStatus());
    }
    this.#stopPromise = this.#doStop();
    return this.#stopPromise;
  }

  async #doStop(): Promise<MigrationChannelStatus> {
    // Advance the generation and revoke the token synchronously, before any async discovery,
    // so in-flight preflight/seed/trigger requests observe the closed generation immediately.
    this.#generation += 1;
    this.#enabled = false;
    this.#connected = false;
    this.#token = null;
    this.#createdAt = null;
    const activeRunIds = Array.from(this.#active.keys());
    const rootRunIds = new Set<string>();
    for (const entry of this.#active.values()) {
      entry.canceled = true;
      rootRunIds.add(entry.rootRunId);
    }
    for (const rootRunId of this.#knownRoots.values()) rootRunIds.add(rootRunId);
    this.#active.clear();
    const previousReplacementCleanup = this.#replacementCleanup;
    const status = this.getStatus();
    this.#emit({ kind: 'channel_changed', status });
    // Abort known active runs immediately; wait for descendant discovery + all abort callbacks
    // (including any replacement cleanup started by a prior start()) to settle so a direct
    // `await channel.stop()` observes persistence complete.
    const cleanup = this.#cleanupSessionRuns(activeRunIds, Array.from(rootRunIds));
    await Promise.allSettled([
      ...(previousReplacementCleanup === undefined ? [] : [previousReplacementCleanup]),
      cleanup,
    ]);
    return this.getStatus();
  }

  /** Abort known active runs and every resolver-discovered descendant, then await settlement. */
  #cleanupSessionRuns(
    activeRunIds: readonly string[],
    rootRunIds: readonly string[],
  ): Promise<void> {
    const aborted = new Set<string>();
    const aborts: Promise<unknown>[] = [];
    const abortOne = (runId: string): void => {
      if (typeof runId !== 'string' || runId === '' || aborted.has(runId)) return;
      aborted.add(runId);
      aborts.push(this.#invokeAbort(runId));
    };
    for (const runId of activeRunIds) abortOne(runId);
    const finish = (): Promise<void> => Promise.allSettled(aborts).then(() => undefined);
    const resolver = this.#descendantResolver;
    if (resolver === undefined || rootRunIds.length === 0) return finish();
    let resolved: readonly string[] | Promise<readonly string[]>;
    try {
      resolved = resolver(rootRunIds);
    } catch {
      return finish();
    }
    if (Array.isArray(resolved)) {
      for (const runId of resolved) abortOne(runId);
      return finish();
    }
    return Promise.resolve(resolved)
      .then((ids) => {
        for (const runId of ids) abortOne(runId);
        return finish();
      })
      .catch(() => finish());
  }

  /** True when `generation` is the still-active channel session. */
  isGenerationActive(generation: number): boolean {
    return this.#enabled && this.#generation === generation;
  }

  /** True when a trial reservation still belongs to the active session and was not canceled. */
  isTrialReservationActive(runId: string, generation?: number): boolean {
    if (!this.#enabled) return false;
    const entry = this.#active.get(runId);
    if (entry === undefined || entry.canceled === true) return false;
    if (generation !== undefined) {
      return this.#generation === generation && entry.generation === generation;
    }
    return entry.generation === this.#generation;
  }

  /** Invoke the injected abort callback for one run (used to clean up trigger/stop races). */
  async abortTrialRun(runId: string): Promise<void> {
    await this.#invokeAbort(runId);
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
      activeTrialCount: this.#activeRootCount(),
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
  recordWorkflowCreated(
    input: MigrationWorkflowInput,
    generation: number = this.#generation,
  ): MigrationWorkflowSummary | null {
    if (!this.isGenerationActive(generation)) return null;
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
  rememberWorkflow(
    input: MigrationWorkflowInput,
    generation: number = this.#generation,
  ): MigrationWorkflowSummary | null {
    if (!this.isGenerationActive(generation)) return null;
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
  recordDraftUpdated(
    input: MigrationWorkflowInput,
    generation: number = this.#generation,
  ): MigrationWorkflowSummary | null {
    if (!this.isGenerationActive(generation)) return null;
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

  recordSecretImported(
    targetKey: string,
    graphId?: string,
    generation: number = this.#generation,
  ): boolean {
    if (!this.isGenerationActive(generation)) return false;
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
    return true;
  }

  recordActivity(
    kind: MigrationActivityItem['kind'],
    message: string,
    options: { graphId?: string; runId?: string; generation?: number } | number = {},
    generationOverride?: number,
  ): MigrationActivityItem | null {
    const opts = typeof options === 'number' ? { generation: options } : options;
    const generation =
      generationOverride ?? opts.generation ?? this.#generation;
    if (!this.isGenerationActive(generation)) return null;
    return this.#pushActivity(kind, message, {
      ...(opts.graphId === undefined ? {} : { graphId: opts.graphId }),
      ...(opts.runId === undefined ? {} : { runId: opts.runId }),
    });
  }

  /**
   * Reserve a trial slot synchronously. Must be called before `triggerRun`.
   * `generation` defaults to the current session; a stale/closed generation is rejected.
   * Throws `MigrationTrialCircuitOpenError` (429) with Chinese recovery text when limited.
   */
  beginTrial(
    graphId: string,
    runId: string,
    generation: number = this.#generation,
  ): void {
    if (!this.#enabled || generation !== this.#generation) {
      throw new MigrationChannelClosedError();
    }
    const blockedReason = this.#blockedReason();
    if (blockedReason !== undefined) {
      this.#blockTrial(graphId, runId, blockedReason);
    }
    if (this.#activeRootCount() >= this.#limits.maxConcurrent) {
      this.#blockTrial(graphId, runId, CIRCUIT_CONCURRENT_REASON);
    }
    this.#trialAttempts += 1;
    this.#active.set(runId, {
      graphId,
      rootRunId: runId,
      generation: this.#generation,
      status: 'queued',
      lastReportedStatus: 'queued',
      depth: 0,
      canceled: false,
    });
    this.#knownRoots.set(runId, runId);
    this.#rootGraphs.set(runId, graphId);
    this.#rootGenerations.set(runId, this.#generation);
    this.#runStatuses.set(runId, 'queued');
    this.#runDepths.set(runId, 0);
    this.#chainChildren.delete(runId);
    this.#pushActivity('trial_started', `开始试跑工作流 ${graphId}`, { graphId, runId });
    this.#setWorkflowTrialStatus(graphId, 'running');
    this.#emit({ kind: 'trial_started', graphId, runId });
    this.#emit({ kind: 'channel_changed', status: this.getStatus() });
  }

  /** Release a reservation when `triggerRun` itself failed before a run existed. */
  failTrialStart(graphId: string, runId: string): void {
    const entry = this.#active.get(runId);
    if (entry === undefined) return;
    const rootRunId = entry.rootRunId;
    this.#active.delete(runId);
    this.#runStatuses.set(runId, 'failed');
    this.#settleRootIfIdle(rootRunId, 'failed', runId, graphId);
  }

  /** Terminal statuses are sticky per runId: once settled, no snapshot may change them. */
  #resolveMonotonicStatus(runId: string, incoming: string): string {
    const previous = this.#runStatuses.get(runId);
    if (previous !== undefined && isTerminalStatus(previous)) {
      return previous;
    }
    return incoming;
  }

  /**
   * Observe a run status polled through `GET /runs/:id`.
   * Terminal parent/intermediate runs never clear still-active child runs: only the observed
   * run leaves the active set, and the root outcome is finalized when its active leaf set is
   * empty (leaf statuses in topology order decide the outcome).
   */
  observeRunStatus(
    runId: string,
    status: string,
    generation: number = this.#generation,
  ): boolean {
    if (!this.isGenerationActive(generation)) return false;
    const entry = this.#active.get(runId);
    const rootRunId = entry?.rootRunId ?? this.#knownRoots.get(runId);
    if (rootRunId === undefined) return true;
    const graphId = entry?.graphId ?? this.#rootGraphs.get(rootRunId);
    if (graphId === undefined) return true;
    const rootGeneration = this.#rootGenerations.get(rootRunId);
    if (rootGeneration !== undefined && rootGeneration !== this.#generation) return false;
    const resolvedStatus = this.#resolveMonotonicStatus(runId, status);
    this.#runStatuses.set(runId, resolvedStatus);
    if (entry !== undefined && isTerminalStatus(resolvedStatus) && !isTerminalStatus(status)) {
      // A stale non-terminal observation must not keep/reinsert an already-terminal run active.
      this.#active.delete(runId);
      const remaining = this.#activeEntriesForRoot(rootRunId);
      if (remaining.length > 0) {
        this.#syncActiveChainStatus(rootRunId, graphId);
      } else {
        this.#settleRootIfIdle(rootRunId, resolvedStatus, runId, graphId);
      }
      return true;
    }
    status = resolvedStatus;
    if (entry === undefined) {
      if (isTerminalStatus(status)) {
        this.#settleRootIfIdle(rootRunId, status, runId, graphId);
      }
      return true;
    }
    const previous = entry.status;
    entry.status = status;
    if (isTerminalStatus(status)) {
      this.#active.delete(runId);
      const remaining = this.#activeEntriesForRoot(rootRunId);
      if (remaining.length > 0) {
        // The parent/intermediate node ended, but active descendants are still running.
        this.#syncActiveChainStatus(rootRunId, graphId);
        this.#emit({ kind: 'trial_updated', graphId, runId, status });
        this.#emit({ kind: 'channel_changed', status: this.getStatus() });
        return true;
      }
      this.#settleRootIfIdle(rootRunId, status, runId, graphId);
      return true;
    }
    const activeStatus = this.#effectiveActiveStatus(rootRunId) ?? status;
    this.#setWorkflowTrialStatus(graphId, activeStatus);
    if (previous !== status) {
      this.#emit({ kind: 'trial_updated', graphId, runId, status });
      if (statusNeedsHuman(status) && entry.waitingNoted !== true) {
        entry.waitingNoted = true;
        this.#pushActivity('trial_waiting_human', '试跑正在等待人工处理（登录/断点）', {
          graphId,
          runId,
        });
      } else if (status === 'running' && entry.lastReportedStatus !== 'running') {
        this.#pushActivity('trial_step', '试跑步骤推进中', { graphId, runId });
      }
      entry.lastReportedStatus = status;
      this.#emit({ kind: 'channel_changed', status: this.getStatus() });
    }
    return true;
  }

  /**
   * Register a child run discovered through the `baseRunId` chain (browser_login resume etc.).
   * Only runs descending from a channel-started trial and sharing its graphId are tracked;
   * active children join the abort set so closing the channel cannot leave them running.
   */
  trackChainRun(
    parentRunId: string,
    childRunId: string,
    status: string,
    graphId?: string,
    generation: number = this.#generation,
  ): boolean {
    if (!this.isGenerationActive(generation)) return false;
    if (parentRunId === childRunId) return true;
    const parentEntry = this.#active.get(parentRunId);
    const rootRunId = this.#knownRoots.get(parentRunId) ?? parentEntry?.rootRunId;
    if (rootRunId === undefined) return true;
    const rootGraphId = this.#rootGraphs.get(rootRunId) ?? parentEntry?.graphId;
    const resolvedGraphId = graphId ?? parentEntry?.graphId ?? rootGraphId;
    if (resolvedGraphId === undefined) return true;
    if (rootGraphId !== undefined && resolvedGraphId !== rootGraphId) return true;
    if (rootGraphId === undefined) this.#rootGraphs.set(rootRunId, resolvedGraphId);
    this.#knownRoots.set(childRunId, rootRunId);
    const children = this.#chainChildren.get(parentRunId) ?? new Set<string>();
    children.add(childRunId);
    this.#chainChildren.set(parentRunId, children);
    const parentDepth =
      this.#runDepths.get(parentRunId) ?? parentEntry?.depth ?? 0;
    const depth = parentDepth + 1;
    this.#runDepths.set(childRunId, depth);
    const monotonicStatus = this.#resolveMonotonicStatus(childRunId, status);
    this.#runStatuses.set(childRunId, monotonicStatus);
    status = monotonicStatus;
    const existing = this.#active.get(childRunId);
    const entryGeneration = this.#rootGenerations.get(rootRunId) ?? this.#generation;
    if (isTerminalStatus(status)) {
      if (existing !== undefined) this.#active.delete(childRunId);
      if (this.#activeEntriesForRoot(rootRunId).length === 0) {
        this.#settleRootIfIdle(rootRunId, status, childRunId, resolvedGraphId);
      } else {
        this.#syncActiveChainStatus(rootRunId, resolvedGraphId);
        this.#emit({
          kind: 'trial_updated',
          graphId: resolvedGraphId,
          runId: childRunId,
          status,
        });
        this.#emit({ kind: 'channel_changed', status: this.getStatus() });
      }
      return true;
    }
    if (existing === undefined) {
      this.#active.set(childRunId, {
        graphId: resolvedGraphId,
        rootRunId,
        generation: entryGeneration,
        status,
        lastReportedStatus: status,
        depth,
      });
      this.#syncActiveChainStatus(rootRunId, resolvedGraphId);
      this.#emit({ kind: 'channel_changed', status: this.getStatus() });
    } else {
      existing.depth = depth;
      this.observeRunStatus(childRunId, status, generation);
    }
    return true;
  }

  /**
   * Atomically reconcile the full baseRunId tree snapshot for one tracked root run.
   * All node statuses and parent->child edges are applied first; only afterwards is the
   * root's active leaf set evaluated, so per-edge iteration can never settle prematurely.
   * A stale generation silently drops the passive tracking write.
   */
  syncChainSnapshot(snapshot: MigrationChainSnapshot): boolean {
    if (!this.isGenerationActive(snapshot.generation)) return false;
    const { rootRunId, graphId } = snapshot;
    const tracked =
      this.#rootGenerations.has(rootRunId) ||
      this.#knownRoots.get(rootRunId) === rootRunId ||
      this.#active.has(rootRunId);
    if (!tracked) return true;
    const knownGraphId = this.#rootGraphs.get(rootRunId);
    if (knownGraphId !== undefined && knownGraphId !== graphId) return true;
    const rootGeneration = this.#rootGenerations.get(rootRunId) ?? snapshot.generation;
    if (rootGeneration !== this.#generation) return false;

    const nodeById = new Map<string, MigrationChainSnapshotNode>();
    for (const node of snapshot.nodes) {
      if (node.graphId !== graphId) continue;
      if (typeof node.id !== 'string' || node.id === '') continue;
      nodeById.set(node.id, node);
    }
    const rootNode = nodeById.get(rootRunId);
    if (rootNode === undefined) return true;
    if (knownGraphId === undefined) this.#rootGraphs.set(rootRunId, graphId);

    const previousEntries = new Map<string, ActiveTrialEntry>();
    for (const [runId, entry] of this.#active) {
      if (entry.rootRunId === rootRunId) previousEntries.set(runId, { ...entry });
    }
    let changed = false;

    // 1) Apply every node status, depth and root membership first. Terminal statuses are
    // monotonic per runId so a stale same-generation GET cannot roll a finished node back.
    const effectiveStatusById = new Map<string, string>();
    for (const node of nodeById.values()) {
      const effectiveStatus = this.#resolveMonotonicStatus(node.id, node.status);
      effectiveStatusById.set(node.id, effectiveStatus);
      this.#knownRoots.set(node.id, rootRunId);
      this.#runStatuses.set(node.id, effectiveStatus);
      this.#runDepths.set(node.id, node.depth);
      this.#chainChildren.delete(node.id);
    }
    // 2) Replace edge relations for this snapshot tree.
    for (const edge of snapshot.edges) {
      if (!nodeById.has(edge.parentRunId) || !nodeById.has(edge.childRunId)) continue;
      if (edge.parentRunId === edge.childRunId) continue;
      const children = this.#chainChildren.get(edge.parentRunId) ?? new Set<string>();
      children.add(edge.childRunId);
      this.#chainChildren.set(edge.parentRunId, children);
    }
    // 3) Reconcile the active set using monotonic effective statuses: terminal nodes leave
    // (and can never be re-added by a stale snapshot); non-terminal nodes join/stay.
    for (const node of nodeById.values()) {
      const effectiveStatus = effectiveStatusById.get(node.id) ?? node.status;
      const existing = this.#active.get(node.id);
      if (isTerminalStatus(effectiveStatus)) {
        if (existing !== undefined) {
          this.#active.delete(node.id);
          changed = true;
          const previousStatus = existing.status;
          if (previousStatus !== effectiveStatus) {
            this.#emit({
              kind: 'trial_updated',
              graphId,
              runId: node.id,
              status: effectiveStatus,
            });
          }
        }
        continue;
      }
      if (existing === undefined) {
        this.#active.set(node.id, {
          graphId,
          rootRunId,
          generation: rootGeneration,
          status: effectiveStatus,
          lastReportedStatus: effectiveStatus,
          depth: node.depth,
          canceled: false,
        });
        changed = true;
      } else {
        const previousStatus = existing.status;
        existing.graphId = graphId;
        existing.rootRunId = rootRunId;
        existing.generation = rootGeneration;
        existing.status = effectiveStatus;
        existing.depth = node.depth;
        existing.canceled = false;
        if (previousStatus !== effectiveStatus) {
          changed = true;
          this.#emit({
            kind: 'trial_updated',
            graphId,
            runId: node.id,
            status: effectiveStatus,
          });
          if (statusNeedsHuman(effectiveStatus) && existing.waitingNoted !== true) {
            existing.waitingNoted = true;
            this.#pushActivity(
              'trial_waiting_human',
              '试跑正在等待人工处理（登录/断点）',
              { graphId, runId: node.id },
            );
          } else if (effectiveStatus === 'running' && existing.lastReportedStatus !== 'running') {
            this.#pushActivity('trial_step', '试跑步骤推进中', { graphId, runId: node.id });
          }
          existing.lastReportedStatus = effectiveStatus;
        }
        if (existing.waitingNoted !== true && statusNeedsHuman(effectiveStatus)) {
          existing.waitingNoted = true;
          this.#pushActivity('trial_waiting_human', '试跑正在等待人工处理（登录/断点）', {
            graphId,
            runId: node.id,
          });
        }
      }
    }

    // 4) Only after the whole tree is reconciled, decide whether any active entry remains.
    const remaining = this.#activeEntriesForRoot(rootRunId);
    if (remaining.length > 0) {
      this.#syncActiveChainStatus(rootRunId, graphId);
      if (changed || previousEntries.size !== remaining.length) {
        this.#emit({ kind: 'channel_changed', status: this.getStatus() });
      }
      return true;
    }
    const fallbackStatus =
      this.#runStatuses.get(snapshot.targetRunId ?? '') ??
      effectiveStatusById.get(rootRunId) ??
      rootNode.status;
    this.#settleRootIfIdle(
      rootRunId,
      isTerminalStatus(fallbackStatus) ? fallbackStatus : 'failed',
      snapshot.targetRunId ?? rootRunId,
      graphId,
    );
    if (changed) this.#emit({ kind: 'channel_changed', status: this.getStatus() });
    return true;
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

  #activeEntriesForRoot(rootRunId: string): ActiveTrialEntry[] {
    const entries: ActiveTrialEntry[] = [];
    for (const entry of this.#active.values()) {
      if (entry.rootRunId === rootRunId) entries.push(entry);
    }
    return entries;
  }

  #activeRootCount(): number {
    const roots = new Set<string>();
    for (const entry of this.#active.values()) roots.add(entry.rootRunId);
    return roots.size;
  }

  #effectiveActiveStatus(rootRunId: string): string | undefined {
    const entries = this.#activeEntriesForRoot(rootRunId);
    if (entries.length === 0) return undefined;
    let maxDepth = -1;
    for (const entry of entries) maxDepth = Math.max(maxDepth, entry.depth);
    const leaves = entries.filter((entry) => entry.depth === maxDepth);
    if (leaves.some((entry) => entry.status === 'running')) return 'running';
    if (leaves.some((entry) => entry.status === 'waiting_approval')) return 'waiting_approval';
    return leaves[leaves.length - 1]?.status ?? 'queued';
  }

  #syncActiveChainStatus(rootRunId: string, graphId: string): void {
    const effective = this.#effectiveActiveStatus(rootRunId);
    if (effective !== undefined) this.#setWorkflowTrialStatus(graphId, effective);
  }

  #leafOutcomeStatus(rootRunId: string): string | undefined {
    const runIds: string[] = [];
    for (const [runId, root] of this.#knownRoots) {
      if (root === rootRunId) runIds.push(runId);
    }
    const leaves = runIds.filter((runId) => {
      const children = this.#chainChildren.get(runId);
      if (children === undefined || children.size === 0) return true;
      for (const child of children) {
        if (this.#knownRoots.get(child) === rootRunId) return false;
      }
      return true;
    });
    const statuses = leaves
      .map((runId) => this.#runStatuses.get(runId))
      .filter((status): status is string => typeof status === 'string');
    if (statuses.length === 0) return undefined;
    if (statuses.every((status) => status === 'succeeded')) return 'succeeded';
    return statuses.find((status) => status === 'failed' || status === 'aborted') ?? statuses[statuses.length - 1]!;
  }

  #settleRootIfIdle(
    rootRunId: string,
    fallbackStatus: string,
    runId: string,
    graphId: string,
  ): void {
    if (this.#activeEntriesForRoot(rootRunId).length > 0) return;
    if (this.#recordedRootOutcomes.has(rootRunId)) return;
    const resolvedGraphId = this.#rootGraphs.get(rootRunId) ?? graphId;
    const outcomeStatus = this.#leafOutcomeStatus(rootRunId) ?? fallbackStatus;
    this.#recordOutcome({ graphId: resolvedGraphId, rootRunId }, outcomeStatus, runId);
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

  #recordOutcome(
    entry: { graphId: string; rootRunId: string },
    status: string,
    runId: string,
  ): void {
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
