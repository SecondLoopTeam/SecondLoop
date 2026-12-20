import { describe, expect, it } from 'vitest';
import type { BuildDraftSnapshot } from '@secondloop/core';
import {
  appendBuildJobRoundLog,
  claimBuildJobForContinue,
  claimBuildJobForRetry,
  failInFlightBuildJobs,
  getBuildJob,
  insertBuildEventRow,
  insertBuildJob,
  listActiveBuildJobs,
  pruneBuildJobs,
  readBuildEventsAfterSeq,
  readMaxBuildEventSeq,
  saveBuildJobDraft,
  setBuildJobSeq,
  updateBuildJob,
} from './build-jobs.js';
import { withDb, testGraph } from './test-support.js';

function draft(version: number): BuildDraftSnapshot {
  return { graph: testGraph(version), positions: {} };
}

const usage = { promptTokens: 1, completionTokens: 2, sandboxSeconds: 0, modelCalls: 1 };

describe('build job data access', () => {
  it('creates a queued job and reads it back; listActive excludes terminal rows', async () => {
    await withDb(async (db) => {
      const job = await insertBuildJob(
        db,
        'cj-1',
        { workspaceId: 'ws-1', graphId: 'g-1', instruction: '写一条笔记', attachments: [] },
        1000,
      );
      expect(job.status).toBe('queued');
      expect(job.round).toBe(0);
      expect(job.seq).toBe(0);

      let active = await listActiveBuildJobs(db, 'ws-1');
      expect(active.map((row) => row.creationId)).toEqual(['cj-1']);

      await updateBuildJob(db, 'cj-1', 'completed', { round: 2, expiresAt: 9_999 }, 2000);
      active = await listActiveBuildJobs(db, 'ws-1');
      expect(active).toHaveLength(0);
      const reread = await getBuildJob(db, 'cj-1');
      expect(reread?.status).toBe('completed');
      expect(reread?.round).toBe(2);
      expect(reread?.expiresAt).toBe(9_999);
    });
  });

  it('lists recoverable failed/stopped rows (Protocol #4) but drops expired ones', async () => {
    await withDb(async (db) => {
      const now = Date.now();
      await insertBuildJob(db, 'cj-run', { workspaceId: 'ws', graphId: 'g', instruction: 'x', attachments: [] }, 1);
      await insertBuildJob(db, 'cj-fail', { workspaceId: 'ws', graphId: 'g', instruction: 'y', attachments: [] }, 1);
      await insertBuildJob(db, 'cj-stop', { workspaceId: 'ws', graphId: 'g', instruction: 'z', attachments: [] }, 1);
      await insertBuildJob(db, 'cj-ab', { workspaceId: 'ws', graphId: 'g', instruction: 'w', attachments: [] }, 1);
      await insertBuildJob(db, 'cj-exp', { workspaceId: 'ws', graphId: 'g', instruction: 'v', attachments: [] }, 1);

      await updateBuildJob(db, 'cj-run', 'running', undefined, 2);
      // A restart-failed row (visible for 24h) and a manually-stopped row are both recoverable.
      await updateBuildJob(db, 'cj-fail', 'failed', { expiresAt: now + 60_000 }, 2);
      await updateBuildJob(db, 'cj-stop', 'stopped', { expiresAt: now + 60_000 }, 2);
      await updateBuildJob(db, 'cj-ab', 'abandoned', { expiresAt: now + 60_000 }, 2);
      // A terminal row already past TTL must be hidden.
      await updateBuildJob(db, 'cj-exp', 'failed', { expiresAt: now - 1 }, 2);

      const active = await listActiveBuildJobs(db, 'ws');
      const ids = active.map((row) => row.creationId).sort();
      expect(ids).toEqual(['cj-fail', 'cj-run', 'cj-stop']);
    });
  });

  it('assigns unique event seqs, replays after a cursor, and tracks build_jobs.seq', async () => {
    await withDb(async (db) => {
      await insertBuildJob(db, 'cj-ev', { workspaceId: 'ws', graphId: 'g', instruction: 'x', attachments: [] }, 1);
      const first = await insertBuildEventRow(db, 'cj-ev', 1, 10, 'drafting', 'stage', {
        kind: 'stage',
        phase: 'drafting',
        status: 'started',
      });
      const dup = await insertBuildEventRow(db, 'cj-ev', 1, 11, 'drafting', 'stage', {
        kind: 'stage',
        phase: 'drafting',
        status: 'started',
      });
      await insertBuildEventRow(db, 'cj-ev', 2, 12, 'drafting', 'ability_loaded', {
        kind: 'ability_loaded',
        skillCount: 1,
        accountCount: 2,
        durationMs: 5,
      });
      await setBuildJobSeq(db, 'cj-ev', 2);
      expect(first).toBe(true);
      expect(dup).toBe(false);
      expect(await readMaxBuildEventSeq(db, 'cj-ev')).toBe(2);
      expect((await getBuildJob(db, 'cj-ev'))?.seq).toBe(2);

      const replay = await readBuildEventsAfterSeq(db, 'cj-ev', 1);
      expect(replay.map((row) => row.seq)).toEqual([2]);
      expect(replay[0]?.payload.kind).toBe('ability_loaded');
    });
  });

  it('persists the last valid draft and appends round log entries', async () => {
    await withDb(async (db) => {
      await insertBuildJob(db, 'cj-d', { workspaceId: 'ws', graphId: 'g', instruction: 'x', attachments: [] }, 1);
      await saveBuildJobDraft(db, 'cj-d', draft(3), 2, 2);
      await appendBuildJobRoundLog(db, 'cj-d', { round: 1, atMs: 1, scrubbedExcerpt: 'first', usage }, 2);
      await appendBuildJobRoundLog(db, 'cj-d', { round: 2, atMs: 2, scrubbedExcerpt: 'second', usage }, 3);
      const row = await getBuildJob(db, 'cj-d');
      expect(row?.round).toBe(2);
      expect(row?.lastValidDraft?.graph.version).toBe(3);
      expect(row?.roundLog.map((entry) => entry.scrubbedExcerpt)).toEqual(['first', 'second']);
    });
  });

  it('fails in-flight jobs on restart (returning their ids) while preserving draft and terminal rows', async () => {
    await withDb(async (db) => {
      await insertBuildJob(db, 'cj-run', { workspaceId: 'ws', graphId: 'g', instruction: 'x', attachments: [] }, 1);
      await updateBuildJob(db, 'cj-run', 'drafting', undefined, 2);
      await saveBuildJobDraft(db, 'cj-run', draft(4), 0, 2);
      await insertBuildJob(db, 'cj-done', { workspaceId: 'ws', graphId: 'g2', instruction: 'y', attachments: [] }, 1);
      await updateBuildJob(db, 'cj-done', 'completed', undefined, 2);

      const recovered = await failInFlightBuildJobs(db, '服务已重启，建流已中断，可一键重试', 5_000);
      expect(recovered).toEqual(['cj-run']);

      const failed = await getBuildJob(db, 'cj-run');
      expect(failed?.status).toBe('failed');
      expect(failed?.failureReason).toBe('服务已重启，建流已中断，可一键重试');
      expect(failed?.expiresAt).toBe(5_000 + 24 * 60 * 60 * 1000);
      expect(failed?.lastValidDraft?.graph.version).toBe(4);

      const untouched = await getBuildJob(db, 'cj-done');
      expect(untouched?.status).toBe('completed');
    });
  });

  it('atomically claims continue/retry and only when the status allows it', async () => {
    await withDb(async (db) => {
      await insertBuildJob(db, 'cj-c', { workspaceId: 'ws', graphId: 'g', instruction: 'old', attachments: [] }, 1);
      await updateBuildJob(db, 'cj-c', 'paused_max_rounds', undefined, 2);
      const claimed = await claimBuildJobForContinue(db, 'cj-c', 3);
      expect(claimed?.status).toBe('running');
      // A second concurrent claim loses the race.
      expect(await claimBuildJobForContinue(db, 'cj-c', 4)).toBeNull();

      await updateBuildJob(db, 'cj-c', 'failed', { expiresAt: 1_000, failureReason: 'boom' }, 5);
      const retried = await claimBuildJobForRetry(db, 'cj-c', 'new', 6);
      expect(retried?.status).toBe('queued');
      expect(retried?.instruction).toBe('new');
      expect(retried?.round).toBe(0);
      expect(retried?.roundLog).toEqual([]);
      expect(retried?.lastValidDraft).toBeNull();

      // An in-flight job cannot be retried.
      await updateBuildJob(db, 'cj-c', 'running', undefined, 7);
      expect(await claimBuildJobForRetry(db, 'cj-c', undefined, 8)).toBeNull();
    });
  });

  it('prunes expired terminal rows AND their events (P0-6)', async () => {
    await withDb(async (db) => {
      await insertBuildJob(db, 'cj-p', { workspaceId: 'ws', graphId: 'g', instruction: 'x', attachments: [] }, 1);
      await insertBuildEventRow(db, 'cj-p', 1, 10, 'drafting', 'stage', {
        kind: 'stage',
        phase: 'drafting',
        status: 'started',
      });
      await updateBuildJob(db, 'cj-p', 'completed', { expiresAt: 500 }, 2);

      await insertBuildJob(db, 'cj-live', { workspaceId: 'ws', graphId: 'g2', instruction: 'y', attachments: [] }, 3);
      await insertBuildEventRow(db, 'cj-live', 1, 11, 'drafting', 'stage', {
        kind: 'stage',
        phase: 'drafting',
        status: 'started',
      });

      // now=600 > 500 → cj-p removed; cj-live has no TTL and must survive.
      const removed = await pruneBuildJobs(db, 600);
      expect(removed).toBe(1);
      expect(await getBuildJob(db, 'cj-p')).toBeNull();
      expect(await getBuildJob(db, 'cj-live')).not.toBeNull();
      expect(await readMaxBuildEventSeq(db, 'cj-p')).toBe(0);
      expect(await readMaxBuildEventSeq(db, 'cj-live')).toBe(1);
    });
  });
});
