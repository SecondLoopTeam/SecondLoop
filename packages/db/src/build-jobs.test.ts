import { describe, expect, it } from 'vitest';
import type { BuildDraftSnapshot } from '@secondloop/core';
import {
  appendBuildJobRoundLog,
  failInFlightBuildJobs,
  getBuildJob,
  insertBuildEventRow,
  insertBuildJob,
  listActiveBuildJobs,
  pruneBuildJobs,
  readBuildEventsAfterSeq,
  readMaxBuildEventSeq,
  resetBuildJobForRetry,
  saveBuildJobDraft,
  updateBuildJob,
} from './build-jobs.js';
import { withDb, testGraph } from './test-support.js';

function draft(version: number): BuildDraftSnapshot {
  return { graph: testGraph(version), positions: {} };
}

describe('build job data access', () => {
  it('creates a queued job and reads it back; listActive then follows the status', async () => {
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

      const active = await listActiveBuildJobs(db, 'ws-1');
      expect(active.map((row) => row.creationId)).toEqual(['cj-1']);

      await updateBuildJob(db, 'cj-1', 'completed', { round: 2, expiresAt: 9_999 }, 2000);
      const after = await listActiveBuildJobs(db, 'ws-1');
      expect(after).toHaveLength(0);
      const reread = await getBuildJob(db, 'cj-1');
      expect(reread?.status).toBe('completed');
      expect(reread?.round).toBe(2);
      expect(reread?.expiresAt).toBe(9_999);
    });
  });

  it('assigns unique event seqs and replays strictly after a cursor', async () => {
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
      expect(first).toBe(true);
      expect(dup).toBe(false);
      expect(await readMaxBuildEventSeq(db, 'cj-ev')).toBe(2);

      const replay = await readBuildEventsAfterSeq(db, 'cj-ev', 1);
      expect(replay.map((row) => row.seq)).toEqual([2]);
      expect(replay[0]?.payload.kind).toBe('ability_loaded');
    });
  });

  it('persists the last valid draft and appends round log entries', async () => {
    await withDb(async (db) => {
      await insertBuildJob(db, 'cj-d', { workspaceId: 'ws', graphId: 'g', instruction: 'x', attachments: [] }, 1);
      await saveBuildJobDraft(db, 'cj-d', draft(3), 2, 2);
      await appendBuildJobRoundLog(
        db,
        'cj-d',
        { round: 0, atMs: 1, scrubbedExcerpt: 'first', usage: { promptTokens: 1, completionTokens: 2, sandboxSeconds: 0, modelCalls: 1 } },
        2,
      );
      await appendBuildJobRoundLog(
        db,
        'cj-d',
        { round: 1, atMs: 2, scrubbedExcerpt: 'second', usage: { promptTokens: 1, completionTokens: 2, sandboxSeconds: 0, modelCalls: 1 } },
        3,
      );
      const row = await getBuildJob(db, 'cj-d');
      expect(row?.round).toBe(2);
      expect(row?.lastValidDraft?.graph.version).toBe(3);
      expect(row?.roundLog.map((entry) => entry.scrubbedExcerpt)).toEqual(['first', 'second']);
    });
  });

  it('fails an in-flight job on restart while preserving its draft and refusing to touch terminal rows', async () => {
    await withDb(async (db) => {
      await insertBuildJob(db, 'cj-run', { workspaceId: 'ws', graphId: 'g', instruction: 'x', attachments: [] }, 1);
      await updateBuildJob(db, 'cj-run', 'drafting', undefined, 2);
      await saveBuildJobDraft(db, 'cj-run', draft(4), 0, 2);
      await insertBuildJob(db, 'cj-done', { workspaceId: 'ws', graphId: 'g2', instruction: 'y', attachments: [] }, 1);
      await updateBuildJob(db, 'cj-done', 'completed', undefined, 2);

      const changed = await failInFlightBuildJobs(db, '服务已重启，建流已中断，可一键重试', 5_000);
      expect(changed).toBe(1);

      const failed = await getBuildJob(db, 'cj-run');
      expect(failed?.status).toBe('failed');
      expect(failed?.failureReason).toBe('服务已重启，建流已中断，可一键重试');
      expect(failed?.expiresAt).toBe(5_000 + 24 * 60 * 60 * 1000);
      // The draft survives so the operator can still retry from where it stopped.
      expect(failed?.lastValidDraft?.graph.version).toBe(4);

      const untouched = await getBuildJob(db, 'cj-done');
      expect(untouched?.status).toBe('completed');
    });
  });

  it('resets a job for a clean retry and prunes only expired terminal rows', async () => {
    await withDb(async (db) => {
      await insertBuildJob(db, 'cj-r', { workspaceId: 'ws', graphId: 'g', instruction: '旧需求', attachments: [] }, 1);
      await updateBuildJob(db, 'cj-r', 'failed', { expiresAt: 1_000, failureReason: 'boom' }, 2);
      await saveBuildJobDraft(db, 'cj-r', draft(2), 1, 2);

      await resetBuildJobForRetry(db, 'cj-r', '新需求', 3);
      const reset = await getBuildJob(db, 'cj-r');
      expect(reset?.status).toBe('queued');
      expect(reset?.instruction).toBe('新需求');
      expect(reset?.round).toBe(0);
      expect(reset?.roundLog).toEqual([]);
      expect(reset?.lastValidDraft).toBeNull();
      expect(reset?.failureReason).toBeNull();

      await updateBuildJob(db, 'cj-r', 'completed', { expiresAt: 500 }, 4);
      await insertBuildJob(db, 'cj-live', { workspaceId: 'ws', graphId: 'g2', instruction: 'z', attachments: [] }, 5);
      // now=600 > 500 for the terminal row; the active row has no TTL and must survive.
      const removed = await pruneBuildJobs(db, 600);
      expect(removed).toBe(1);
      expect(await getBuildJob(db, 'cj-r')).toBeNull();
      expect(await getBuildJob(db, 'cj-live')).not.toBeNull();
    });
  });
});
