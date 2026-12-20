import { randomUUID } from 'node:crypto';
import type {
  BuildJobPort,
  BuildJobRecord,
  BuildJobStatus,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import {
  appendBuildJobRoundLog,
  failInFlightBuildJobs,
  getBuildJob,
  insertBuildJob,
  listActiveBuildJobs,
  pruneBuildJobs,
  resetBuildJobForRetry,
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
  /** Drop the controller + abort intent once the run finishes (terminal). */
  releaseAbortController(creationId: string): void;
  /** Whether `requestAbort` was called for this id (checked when a controller registers late). */
  wasAbortRequested(creationId: string): boolean;
  /** Fail every in-flight job a process restart orphaned, keeping draft + timeline. */
  recoverStale(reason: string, nowMs: number): Promise<number>;
  /** Reset a job for a clean retry, optionally replacing its instruction. */
  resetForRetry(creationId: string, instruction: string | undefined, nowMs: number): Promise<void>;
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
      return await pruneBuildJobs(db, nowMs);
    },

    registerAbortController(creationId: string, controller: AbortController): void {
      controllers.set(creationId, controller);
      // A stop that arrived before the runner wired its controller still has to win.
      if (abortRequested.has(creationId)) controller.abort();
    },

    releaseAbortController(creationId: string): void {
      controllers.delete(creationId);
      abortRequested.delete(creationId);
    },

    wasAbortRequested(creationId: string): boolean {
      return abortRequested.has(creationId);
    },

    async recoverStale(reason: string, nowMs: number): Promise<number> {
      return await failInFlightBuildJobs(db, reason, nowMs);
    },

    async resetForRetry(
      creationId: string,
      instruction: string | undefined,
      nowMs: number,
    ): Promise<void> {
      // A retry is a fresh start: drop any stale abort intent/controller so a leftover stop
      // flag cannot immediately abort the new cycle when the runner registers its controller.
      abortRequested.delete(creationId);
      controllers.delete(creationId);
      await resetBuildJobForRetry(db, creationId, instruction, nowMs);
    },
  };
}
