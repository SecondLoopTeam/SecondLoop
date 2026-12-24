import { randomUUID } from 'node:crypto';
import type {
  CreateStepEditTaskParams,
  StepEditTask,
  StepEditTaskPatch,
  StepEditTaskStatus,
  StepEditTaskStore,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import {
  claimStepEditTaskForContinue,
  claimStepEditTaskForRetry,
  failInFlightStepEditTasks,
  findActiveStepEditTaskByNode,
  getStepEditTask,
  insertStepEditTask,
  listActiveStepEditTasks,
  pruneStepEditTasks,
  updateStepEditTask,
  updateStepEditTaskIfActive,
  updateStepEditTaskStatusIf,
} from '@secondloop/db';

/**
 * Postgres `StepEditTaskStore` for the self-hosted control plane (Issue #82 WP1).
 *
 * The row lives in `step_edit_tasks`; this adapter adds the one piece of state a database cannot
 * hold — the in-process `AbortController` registry keyed by task id. The runner registers its
 * controller here so `POST …/stop` can reach across the HTTP boundary and abort the exact upstream
 * call, and `requestStop` records the intent so a controller registered a moment later aborts at once.
 */
export interface SelfhostStepEditTaskStore extends StepEditTaskStore {
  /** The runner hands its controller here so a stop can abort the live upstream call. */
  registerAbortController(taskId: string, controller: AbortController): void;
  /** Whether a runner currently holds a controller for this task (double-run guard). */
  hasActiveController(taskId: string): boolean;
  /** Whether `requestStop` was called for this id (checked when a controller registers late). */
  wasStopRequested(taskId: string): boolean;
  /**
   * Drop the controller + stop intent once *this* runner finishes (terminal). Only the runner that
   * owns the current controller may clear it, so a stale runner's `finally` cannot evict a
   * controller a fast retry already registered.
   */
  releaseAbortController(taskId: string, controller: AbortController): void;
  /** Fail every in-flight task a process restart orphaned; returns the affected ids. */
  recoverStale(reason: string, nowMs: number): Promise<string[]>;
  /**
   * Guarded progress transition: only fires while the task is not already terminal. Returns whether
   * the row was actually written. Used by the runner so a late callback cannot resurrect a task a
   * concurrent `finalize(discard)`/`stop` already settled (Issue #82 P0-3).
   */
  updateStatusIfActive(
    taskId: string,
    status: StepEditTaskStatus,
    patch?: StepEditTaskPatch,
  ): Promise<boolean>;
  /**
   * Guarded status transition: only fires while the task's current status is one of `fromStatuses`.
   * Returns whether the row was actually written. Used by `POST /stop` so it never overwrites a
   * terminal row (Issue #82 P0-2).
   */
  updateStatusIf(
    taskId: string,
    status: StepEditTaskStatus,
    fromStatuses: readonly StepEditTaskStatus[],
    patch?: StepEditTaskPatch,
  ): Promise<boolean>;
}

export interface SelfhostStepEditTaskStoreOptions {
  db: RepositoryDb;
}

export function createSelfhostStepEditTaskStore(
  options: SelfhostStepEditTaskStoreOptions,
): SelfhostStepEditTaskStore {
  const { db } = options;
  const controllers = new Map<string, AbortController>();
  const stopRequested = new Set<string>();

  return {
    async create(params: CreateStepEditTaskParams): Promise<StepEditTask> {
      return await insertStepEditTask(db, randomUUID(), params, Date.now());
    },

    async load(taskId: string): Promise<StepEditTask | null> {
      return await getStepEditTask(db, taskId);
    },

    async loadActiveByNode(
      workspaceId: string,
      graphId: string,
      nodeId: string,
    ): Promise<StepEditTask | null> {
      return await findActiveStepEditTaskByNode(db, workspaceId, graphId, nodeId);
    },

    async listActiveByGraph(
      workspaceId: string,
      graphId: string,
      options?: { includeApplied?: boolean },
    ): Promise<StepEditTask[]> {
      return await listActiveStepEditTasks(db, workspaceId, graphId, options);
    },

    async claimForContinue(taskId: string, instruction?: string): Promise<StepEditTask | null> {
      const claimed = await claimStepEditTaskForContinue(db, taskId, instruction, Date.now());
      if (claimed !== null) {
        // A fresh cycle: drop any stale stop intent/controller so the new runner is not
        // immediately aborted by a leftover stop flag.
        stopRequested.delete(taskId);
        controllers.delete(taskId);
      }
      return claimed;
    },

    async claimForRetry(taskId: string, instruction?: string): Promise<StepEditTask | null> {
      const claimed = await claimStepEditTaskForRetry(db, taskId, instruction, Date.now());
      if (claimed !== null) {
        stopRequested.delete(taskId);
        controllers.delete(taskId);
      }
      return claimed;
    },

    async updateStatus(
      taskId: string,
      status: StepEditTaskStatus,
      patch?: StepEditTaskPatch,
    ): Promise<void> {
      await updateStepEditTask(db, taskId, status, patch, Date.now());
    },

    async updateStatusIfActive(
      taskId: string,
      status: StepEditTaskStatus,
      patch?: StepEditTaskPatch,
    ): Promise<boolean> {
      return await updateStepEditTaskIfActive(db, taskId, status, patch, Date.now());
    },

    async updateStatusIf(
      taskId: string,
      status: StepEditTaskStatus,
      fromStatuses: readonly StepEditTaskStatus[],
      patch?: StepEditTaskPatch,
    ): Promise<boolean> {
      return await updateStepEditTaskStatusIf(db, taskId, status, fromStatuses, patch, Date.now());
    },

    async requestStop(taskId: string): Promise<void> {
      stopRequested.add(taskId);
      controllers.get(taskId)?.abort();
    },

    async prune(nowMs: number): Promise<number> {
      return await pruneStepEditTasks(db, nowMs);
    },

    registerAbortController(taskId: string, controller: AbortController): void {
      controllers.set(taskId, controller);
      // A stop that arrived before the runner wired its controller still has to win.
      if (stopRequested.has(taskId)) controller.abort();
    },

    hasActiveController(taskId: string): boolean {
      return controllers.has(taskId);
    },

    wasStopRequested(taskId: string): boolean {
      return stopRequested.has(taskId);
    },

    releaseAbortController(taskId: string, controller: AbortController): void {
      // A stop followed by an immediate retry registers a new controller; the first runner's
      // `finally` must not delete it.
      if (controllers.get(taskId) !== controller) return;
      controllers.delete(taskId);
      stopRequested.delete(taskId);
    },

    async recoverStale(reason: string, nowMs: number): Promise<string[]> {
      return await failInFlightStepEditTasks(db, reason, nowMs);
    },
  };
}
