import { randomUUID } from 'node:crypto';
import type {
  BuildJobPort,
  BuildJobRecord,
  BuildJobStatus,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import {
  appendBuildJobRoundLog,
  claimBuildJobForContinue,
  claimBuildJobForRetry,
  failInFlightBuildJobs,
  getBuildJob,
  insertBuildJob,
  listActiveBuildJobs,
  pruneBuildJobs,
  saveBuildJobDraft,
  updateBuildJob,
} from '@secondloop/db';

/**
 * Postgres `BuildJobPort` for the self-hosted control plane (Issue #35 WP-A).
 *
 * The row itself lives in `build_jobs` (see the drizzle helpers); this adapter adds the one
 * piece of state a database cannot hold — the in-process `AbortController` registry keyed by
 * `creationId`. The runner registers its controller here so `POST …/stop` can reach across the
 * HTTP boundary and abort the exact upstream call, and `requestAbort` records the intent so a
 * controller registered a moment later aborts immediately.
 */

export interface SelfhostBuildJobStore extends BuildJobPort {
  /** The runner hands its controller here so a stop can abort the live upstream call. */
  registerAbortController(creationId: string, controller: AbortController): void;
  /** Whether a runner currently holds a controller for this job (double-run guard, P1-2). */
  hasActiveController(creationId: string): boolean;
  /** Remember the operator-supplied display name (scrubbed) for the settled workflow (P1-6). */
  setDisplayName(creationId: string, name: string): void;
  getDisplayName(creationId: string): string | undefined;
  /**
   * Drop the controller + abort intent once *this* runner finishes (terminal). Only the runner
   * that owns the current controller may clear it, so a stale runner's `finally` cannot evict a
   * controller a fast retry already registered (R1 P2).
   */
  releaseAbortController(creationId: string, controller: AbortController): void;
  /** Drop the remembered display name once the job settles for good (completed/abandoned/prune). */
  clearDisplayName(creationId: string): void;
  /** Whether `requestAbort` was called for this id (checked when a controller registers late). */
  wasAbortRequested(creationId: string): boolean;
  /** Fail every in-flight job a process restart orphaned; returns the affected ids. */
  recoverStale(reason: string, nowMs: number): Promise<string[]>;
  /** Atomically claim a paused job to continue; null when another click already took it. */
  claimForContinue(creationId: string, nowMs: number): Promise<BuildJobRecord | null>;
  /** Atomically claim a recoverable job to retry cleanly; null when not retryable. */
  claimForRetry(
    creationId: string,
    instruction: string | undefined,
    nowMs: number,
  ): Promise<BuildJobRecord | null>;
}

export interface SelfhostBuildJobStoreOptions {
  db: RepositoryDb;
}

export function createSelfhostBuildJobStore(
  options: SelfhostBuildJobStoreOptions,
): SelfhostBuildJobStore {
  const { db } = options;
  const controllers = new Map<string, AbortController>();
  const abortRequested = new Set<string>();
  // Operator-supplied workflow display name, kept in-process only (contract has no column).
  const displayNames = new Map<string, string>();

  return {
    async create(params): Promise<BuildJobRecord> {
      const creationId = randomUUID();
      return await insertBuildJob(db, creationId, params, Date.now());
    },

    async get(creationId: string): Promise<BuildJobRecord | null> {
      return await getBuildJob(db, creationId);
    },

    async listActive(workspaceId: string): Promise<BuildJobRecord[]> {
      return await listActiveBuildJobs(db, workspaceId);
    },

    async updateStatus(
      creationId: string,
      status: BuildJobStatus,
      patch,
    ): Promise<void> {
      await updateBuildJob(db, creationId, status, patch, Date.now());
    },

    async saveLastValidDraft(creationId, draft, round): Promise<void> {
      await saveBuildJobDraft(db, creationId, draft, round, Date.now());
    },

    async appendRoundLog(creationId, entry): Promise<void> {
      await appendBuildJobRoundLog(db, creationId, entry, Date.now());
    },

    async requestAbort(creationId: string): Promise<void> {
      abortRequested.add(creationId);
      controllers.get(creationId)?.abort();
    },

    async prune(nowMs: number): Promise<number> {
      const removed = await pruneBuildJobs(db, nowMs);
      if (removed > 0) {
        // Display names live in process; a name must never outlive its row. Completed/abandoned
        // names are cleared eagerly, so this only sweeps expired paused/failed/stopped entries
        // (R1 P2).
        for (const creationId of [...displayNames.keys()]) {
          const row = await getBuildJob(db, creationId).catch(() => null);
          if (row === null) displayNames.delete(creationId);
        }
      }
      return removed;
    },

    registerAbortController(creationId: string, controller: AbortController): void {
      controllers.set(creationId, controller);
      // A stop that arrived before the runner wired its controller still has to win.
      if (abortRequested.has(creationId)) controller.abort();
    },

    hasActiveController(creationId: string): boolean {
      return controllers.has(creationId);
    },

    setDisplayName(creationId: string, name: string): void {
      displayNames.set(creationId, name);
    },

    getDisplayName(creationId: string): string | undefined {
      return displayNames.get(creationId);
    },

    releaseAbortController(creationId: string, controller: AbortController): void {
      // A stop followed by an immediate retry registers a new controller; the first runner's
      // `finally` must not delete it (R1 P2).
      if (controllers.get(creationId) !== controller) return;
      controllers.delete(creationId);
      abortRequested.delete(creationId);
    },

    clearDisplayName(creationId: string): void {
      displayNames.delete(creationId);
    },

    wasAbortRequested(creationId: string): boolean {
      return abortRequested.has(creationId);
    },

    async recoverStale(reason: string, nowMs: number): Promise<string[]> {
      return await failInFlightBuildJobs(db, reason, nowMs);
    },

    async claimForContinue(creationId: string, nowMs: number): Promise<BuildJobRecord | null> {
      const claimed = await claimBuildJobForContinue(db, creationId, nowMs);
      if (claimed !== null) {
        // A fresh cycle: drop any stale abort intent/controller so the new runner is not
        // immediately aborted by a leftover stop flag.
        abortRequested.delete(creationId);
        controllers.delete(creationId);
      }
      return claimed;
    },

    async claimForRetry(
      creationId: string,
      instruction: string | undefined,
      nowMs: number,
    ): Promise<BuildJobRecord | null> {
      const claimed = await claimBuildJobForRetry(db, creationId, instruction, nowMs);
      if (claimed !== null) {
        abortRequested.delete(creationId);
        controllers.delete(creationId);
      }
      return claimed;
    },
  };
}
