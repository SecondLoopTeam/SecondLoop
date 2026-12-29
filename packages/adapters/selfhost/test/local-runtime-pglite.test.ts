import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, desc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runs as runsTable,
  skillEvolutionAbsorbPool,
  workflowCronTicks,
  workflowEvents,
  workflowRuns,
  workflowSteps,
  workflowWaits,
} from '@secondloop/db/schema';
import type { WorkflowRuntime } from '@secondloop/core';
import {
  createLocalWorkflowRuntime,
  type LocalWorkflowCancelContext,
  type LocalWorkflowRuntimeOptions,
} from '../src/durable/local-runtime.js';
import { createPgliteDatabaseRuntime, type DatabaseRuntime } from '../src/db-runtime.js';
import { RUN_REQUESTED_EVENT } from '../src/durable/inngest.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  label: string,
  timeoutMs = 5_000,
): Promise<NonNullable<T>> {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value as NonNullable<T>;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await delay(10);
  }
}

interface TestHarness {
  dataDir: string;
  database: DatabaseRuntime;
  runtime: WorkflowRuntime;
  close: () => Promise<void>;
}

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir === undefined) continue;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function createHarness(
  options: Omit<LocalWorkflowRuntimeOptions, 'db'> = {},
  existingDir?: string,
): Promise<TestHarness> {
  const dataDir = existingDir ?? mkdtempSync(join(tmpdir(), 'local-workflow-'));
  if (existingDir === undefined) cleanupDirs.push(dataDir);
  const database = await createPgliteDatabaseRuntime({ dataDir });
  await database.connect();
  await database.migrate();
  const runtime = createLocalWorkflowRuntime({
    db: database.db,
    pollIntervalMs: 10,
    cronTickIntervalMs: 10,
    retryBaseBackoffMs: 10,
    retryMaxBackoffMs: 40,
    leaseMs: 2_000,
    ...options,
  });
  let closed = false;
  return {
    dataDir,
    database,
    runtime,
    close: async () => {
      if (closed) return;
      closed = true;
      await runtime.stop();
      await database.close();
    },
  };
}

async function runRows(
  database: DatabaseRuntime,
  where?: ReturnType<typeof eq>,
): Promise<Array<typeof workflowRuns.$inferSelect>> {
  const query = database.db.select().from(workflowRuns);
  return where === undefined ? await query : await query.where(where);
}

async function latestRunForFunction(
  database: DatabaseRuntime,
  functionId: string,
): Promise<typeof workflowRuns.$inferSelect | undefined> {
  const rows = await database.db
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.functionId, functionId))
    .orderBy(desc(workflowRuns.createdAt));
  return rows[0];
}

describe('local workflow runtime on PGlite', () => {
  it('memoizes step.run across suspend/replay, including undefined and null, and matches waits', async () => {
    const harness = await createHarness();
    try {
      const calls = { memo: 0, undef: 0, nul: 0 };
      harness.runtime.defineFunction(
        { id: 'memo-fn', triggers: [{ event: 'test/memo' }] },
        async ({ event, step }) => {
          const memo = await step.run('memo', () => {
            calls.memo += 1;
            return 'memo-value';
          });
          const undef = await step.run('undef', () => {
            calls.undef += 1;
            return undefined;
          });
          const nul = await step.run('null', () => {
            calls.nul += 1;
            return null;
          });
          const matched = await step.waitForEvent('wait', {
            event: 'test/continue',
            timeout: '15s',
            if: 'async.data.runId == "memo-run"',
          });
          return {
            memo,
            undefOk: undef === undefined,
            nullOk: nul === null,
            flag: (matched?.data as { flag?: unknown } | undefined)?.flag === true,
            runId: (event.data as { runId: string }).runId,
          };
        },
      );
      await harness.runtime.start();
      const sent = await harness.runtime.send({
        name: 'test/memo',
        data: { runId: 'memo-run' },
      });
      expect(sent?.ids).toHaveLength(1);
      const allRuns = await runRows(harness.database);
      expect(allRuns).toHaveLength(1);
      const run = allRuns[0]!;
      await waitFor(async () => {
        const rows = await harness.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, run.id));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'run waiting');
      const steps = await harness.database.db
        .select()
        .from(workflowSteps)
        .where(eq(workflowSteps.runId, run.id));
      expect(steps).toHaveLength(3);
      expect(steps.map((step) => step.stepId).sort()).toEqual(['memo', 'null', 'undef']);
      expect(calls).toEqual({ memo: 1, undef: 1, nul: 1 });
      const waitRows = await harness.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, run.id));
      expect(waitRows).toHaveLength(1);
      expect(waitRows[0]?.conditionIf).toBe('async.data.runId == "memo-run"');
      const expiresIn = (waitRows[0]?.expiresAt.getTime() ?? 0) - Date.now();
      expect(expiresIn).toBeGreaterThan(14_000);
      expect(expiresIn).toBeLessThanOrEqual(15_100);

      const matched = await harness.runtime.send({
        name: 'test/continue',
        data: { runId: 'memo-run', flag: true },
      });
      expect(matched?.ids).toHaveLength(1);
      await waitFor(async () => {
        const rows = await harness.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, run.id));
        return rows[0]?.status === 'succeeded' ? rows[0] : null;
      }, 'run succeeded after wait');
      const finished = await latestRunForFunction(harness.database, 'memo-fn');
      expect(finished?.output).toEqual({
        memo: 'memo-value',
        undefOk: true,
        nullOk: true,
        flag: true,
        runId: 'memo-run',
      });
      expect(calls).toEqual({ memo: 1, undef: 1, nul: 1 });
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('supports wait conditions, match paths, early-event non-matching and timeout settlement', async () => {
    let nowMs = Date.parse('2024-01-01T00:00:00.000Z');
    const harness = await createHarness({ now: () => nowMs });
    try {
      harness.runtime.defineFunction(
        { id: 'condition-fn', triggers: [{ event: 'test/wait-start' }] },
        async ({ step }) => {
          const matched = await step.waitForEvent('approval', {
            event: 'test/approval',
            timeout: '7d',
            if: 'async.data.runId == "wait-run" && async.data.nodeId == "node-1"',
          });
          return { matched: matched === null ? null : matched.data };
        },
      );
      harness.runtime.defineFunction(
        { id: 'match-fn', triggers: [{ event: 'test/early-start' }] },
        async ({ step }) => {
          const matched = await step.waitForEvent('early', {
            event: 'test/early-approval',
            timeout: '15s',
            match: 'data.runId',
          });
          return { matched: matched === null ? null : matched.data };
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/wait-start', data: { runId: 'wait-run' } });
      const conditionRun = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'condition-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'condition run waiting');
      const waits = await harness.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, conditionRun.id));
      expect((waits[0]?.expiresAt.getTime() ?? 0) - nowMs).toBe(7 * 86_400_000);
      expect(waits[0]?.conditionIf).toBe(
        'async.data.runId == "wait-run" && async.data.nodeId == "node-1"',
      );
      await harness.runtime.send({
        name: 'test/approval',
        data: { runId: 'other-run', nodeId: 'node-1' },
      });
      await delay(40);
      const stillWaiting = await harness.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.id, conditionRun.id));
      expect(stillWaiting[0]?.status).toBe('waiting');
      await harness.runtime.send({
        name: 'test/approval',
        data: { runId: 'wait-run', nodeId: 'node-1', ok: 42 },
      });
      await waitFor(async () => {
        const rows = await harness.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, conditionRun.id));
        return rows[0]?.status === 'succeeded' ? rows[0] : null;
      }, 'condition run succeeded');
      expect((await latestRunForFunction(harness.database, 'condition-fn'))?.output).toEqual({
        matched: { runId: 'wait-run', nodeId: 'node-1', ok: 42 },
      });

      // Early event exists before the wait is created: it must never match retroactively.
      await harness.runtime.send({
        name: 'test/early-approval',
        data: { runId: 'early-run', flag: 'early' },
      });
      await harness.runtime.send({ name: 'test/early-start', data: {} });
      const earlyRun = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'match-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'early run waiting');
      const earlyWait = await harness.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, earlyRun.id));
      expect(earlyWait[0]?.conditionIf).toBe('async.data.runId == event.data.runId');
      await delay(50);
      expect(
        (await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, earlyRun.id)))[0]
          ?.status,
      ).toBe('waiting');
      nowMs += 15_000;
      await waitFor(async () => {
        const rows = await harness.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, earlyRun.id));
        return rows[0]?.status === 'succeeded' ? rows[0] : null;
      }, 'early run timed out');
      expect((await latestRunForFunction(harness.database, 'match-fn'))?.output).toEqual({
        matched: null,
      });
      const timedOutWait = await harness.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, earlyRun.id));
      expect(timedOutWait[0]?.status).toBe('timed_out');
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('enforces concurrency limits without counting waiting runs', async () => {
    const harness = await createHarness();
    try {
      let active = 0;
      let maxActive = 0;
      harness.runtime.defineFunction(
        {
          id: 'conc-key-fn',
          concurrency: { limit: 1, key: 'event.data.runId' },
          triggers: [{ event: 'test/conc-key' }],
        },
        async ({ event, step }) => {
          const data = event.data as { runId: string; role: string };
          if (data.role === 'waiter') {
            await step.waitForEvent('hold', {
              event: 'test/release',
              timeout: '7d',
              if: `async.data.runId == ${JSON.stringify(data.runId)}`,
            });
            return 'resumed';
          }
          return 'fast';
        },
      );
      harness.runtime.defineFunction(
        {
          id: 'conc-slow-fn',
          concurrency: { limit: 1 },
          triggers: [{ event: 'test/conc-slow' }],
        },
        async ({ step }) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            return await step.run('slow', async () => {
              await delay(50);
              return active;
            });
          } finally {
            active -= 1;
          }
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({
        name: 'test/conc-key',
        data: { runId: 'group-a', role: 'waiter' },
      });
      const waiter = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'conc-key-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'waiter waiting');
      await harness.runtime.send({
        name: 'test/conc-key',
        data: { runId: 'group-a', role: 'fast' },
      });
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'conc-key-fn'));
        return rows.filter((row) => row.status === 'succeeded').length === 1 ? true : null;
      }, 'fast run succeeded while waiter parked');
      expect(
        (await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, waiter.id)))[0]
          ?.status,
      ).toBe('waiting');
      await harness.runtime.send({ name: 'test/release', data: { runId: 'group-a' } });
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'conc-key-fn'));
        return rows.every((row) => row.status === 'succeeded') ? true : null;
      }, 'waiter resumed');

      for (let index = 0; index < 3; index += 1) {
        await harness.runtime.send({ name: 'test/conc-slow', data: { index } });
      }
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'conc-slow-fn'));
        return rows.length === 3 && rows.every((row) => row.status === 'succeeded') ? true : null;
      }, 'slow runs serialized');
      expect(maxActive).toBe(1);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('retries non-suspend errors with cached steps and scrubs terminal errors', async () => {
    const harness = await createHarness({
      scrubError: (message) => message.replaceAll('secret-token', '[redacted]'),
    });
    try {
      let beforeCount = 0;
      let failures = 0;
      const attemptsSeen: Array<number | undefined> = [];
      harness.runtime.defineFunction(
        { id: 'retry-fn', retries: 2, triggers: [{ event: 'test/retry' }] },
        async ({ attempt, step }) => {
          const before = await step.run('before', () => {
            beforeCount += 1;
            return 'cached';
          });
          attemptsSeen.push(attempt);
          if (failures < 2) {
            failures += 1;
            throw new Error('transient failure secret-token');
          }
          return { before, attempt };
        },
      );
      harness.runtime.defineFunction(
        { id: 'fail-fn', retries: 2, triggers: [{ event: 'test/fail' }] },
        async () => {
          throw new Error('permanent failure secret-token');
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/retry', data: {} });
      await waitFor(async () => {
        const row = await latestRunForFunction(harness.database, 'retry-fn');
        return row?.status === 'succeeded' ? row : null;
      }, 'retry run succeeded');
      const retried = await latestRunForFunction(harness.database, 'retry-fn');
      expect(retried?.attempts).toBe(2);
      expect(retried?.output).toEqual({ before: 'cached', attempt: 3 });
      expect(beforeCount).toBe(1);
      expect(attemptsSeen).toEqual([1, 2, 3]);

      await harness.runtime.send({ name: 'test/fail', data: {} });
      const failed = await waitFor(async () => {
        const row = await latestRunForFunction(harness.database, 'fail-fn');
        return row?.status === 'failed' ? row : null;
      }, 'fail run exhausted retries');
      expect(failed.attempts).toBe(3);
      expect(failed.lastError).toContain('[redacted]');
      expect(failed.lastError).not.toContain('secret-token');
      expect(failed.finishedAt).not.toBeNull();
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('cancels running and waiting runs on cancelOn, updating waits and firing onCancel', async () => {
    const cancellations: LocalWorkflowCancelContext[] = [];
    const harness = await createHarness({
      onCancel: async (context) => {
        cancellations.push(context);
      },
    });
    try {
      harness.runtime.defineFunction(
        {
          id: 'cancel-fn',
          retries: 2,
          triggers: [{ event: 'test/cancel-start' }],
          cancelOn: [{ event: 'test/cancel', if: 'async.data.runId == event.data.runId' }],
        },
        async ({ event, step }) => {
          const data = event.data as { runId: string; mode: string };
          if (data.mode === 'wait') {
            await step.waitForEvent('never', { event: 'test/never', timeout: '7d' });
            return 'never';
          }
          return await step.run('work', async () => {
            await delay(120);
            return 'done';
          });
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({
        name: 'test/cancel-start',
        data: { runId: 'wait-cancel', mode: 'wait' },
      });
      await harness.runtime.send({
        name: 'test/cancel-start',
        data: { runId: 'run-cancel', mode: 'run' },
      });
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'cancel-fn'));
        const hasWaiting = rows.some((row) => row.status === 'waiting');
        const hasRunning = rows.some((row) => row.status === 'running');
        return hasWaiting && hasRunning ? true : null;
      }, 'one waiting and one running run');
      await harness.runtime.send({ name: 'test/cancel', data: { runId: 'wait-cancel' } });
      await harness.runtime.send({ name: 'test/cancel', data: { runId: 'run-cancel' } });
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'cancel-fn'));
        return rows.length === 2 && rows.every((row) => row.status === 'cancelled') ? rows : null;
      }, 'both runs cancelled');
      await waitFor(async () => (cancellations.length === 2 ? true : null), 'onCancel called twice');
      expect(new Set(cancellations.map((entry) => entry.functionId))).toEqual(new Set(['cancel-fn']));
      expect(
        new Set(
          cancellations.map((entry) =>
            (entry.triggerEvent.data as { runId?: string }).runId,
          ),
        ),
      ).toEqual(new Set(['wait-cancel', 'run-cancel']));
      const cancelledRows = await runRows(harness.database, eq(workflowRuns.functionId, 'cancel-fn'));
      for (const row of cancelledRows) {
        expect(row.cancelReason).toBe('cancelOn:test/cancel');
        expect(row.finishedAt).not.toBeNull();
      }
      const waits = await harness.database.db.select().from(workflowWaits);
      const waiting = waits.filter((wait) => wait.eventName === 'test/never');
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.status).toBe('cancelled');
      await delay(180);
      const afterWork = await runRows(harness.database, eq(workflowRuns.functionId, 'cancel-fn'));
      expect(afterWork.every((row) => row.status === 'cancelled')).toBe(true);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('fires cron ticks, catches up at most one missed slot, and dedupes by slot id', async () => {
    let nowMs = Date.parse('2024-05-01T12:00:30.000Z');
    const slot1205 = Date.parse('2024-05-01T12:05:00.000Z');
    const slot1210 = Date.parse('2024-05-01T12:10:00.000Z');
    const harness = await createHarness({ now: () => nowMs });
    let firstRuns = 0;
    try {
      harness.runtime.defineFunction(
        { id: 'cron-fn', triggers: [{ cron: '*/5 * * * *' }] },
        async () => {
          firstRuns += 1;
          return 'cron-ok';
        },
      );
      await harness.runtime.start();
      await delay(60);
      expect(firstRuns).toBe(0);
      const initialTicks = await harness.database.db
        .select()
        .from(workflowCronTicks)
        .where(eq(workflowCronTicks.functionId, 'cron-fn'));
      expect(initialTicks[0]?.nextSlotTs).toBe(slot1205);
      nowMs = slot1205;
      await waitFor(async () => (firstRuns === 1 ? true : null), 'first cron run');
      const firstRun = await waitFor(async () => {
        const row = await latestRunForFunction(harness.database, 'cron-fn');
        return row?.status === 'succeeded' ? row : null;
      }, 'first cron succeeded');
      expect(firstRun.triggerEventId).toBe(`cron:cron-fn:${slot1205}`);
      expect(firstRun.triggerEventName).toBe('cron:*/5 * * * *');
      await delay(80);
      expect(firstRuns).toBe(1);
      await harness.runtime.stop();
      await harness.database.close();

      // Restart after three hours: only one catch-up run fires, never one per missed slot.
      nowMs = Date.parse('2024-05-01T15:07:00.000Z');
      const restarted = await createHarness({ now: () => nowMs }, harness.dataDir);
      let secondRuns = 0;
      try {
        restarted.runtime.defineFunction(
          { id: 'cron-fn', triggers: [{ cron: '*/5 * * * *' }] },
          async () => {
            secondRuns += 1;
            return 'cron-ok-2';
          },
        );
        await restarted.runtime.start();
        await waitFor(async () => (secondRuns === 1 ? true : null), 'catch-up cron run');
        await waitFor(async () => {
          const rows = await runRows(restarted.database, eq(workflowRuns.functionId, 'cron-fn'));
          return rows.length === 2 ? rows : null;
        }, 'exactly two cron runs after catch-up');
        const runs = await runRows(restarted.database, eq(workflowRuns.functionId, 'cron-fn'));
        expect(runs.map((row) => row.triggerEventId).sort()).toEqual(
          [`cron:cron-fn:${slot1205}`, `cron:cron-fn:${slot1210}`].sort(),
        );
        await delay(80);
        expect(secondRuns).toBe(1);

        // Force the same slot to be considered due again: unique function/trigger id blocks a
        // duplicate run instead of re-executing the cron function.
        await restarted.database.db
          .update(workflowCronTicks)
          .set({ nextSlotTs: slot1210 })
          .where(eq(workflowCronTicks.functionId, 'cron-fn'));
        await restarted.runtime.stop();
        await restarted.runtime.start();
        await delay(80);
        expect(secondRuns).toBe(1);
        const afterDuplicate = await runRows(
          restarted.database,
          eq(workflowRuns.functionId, 'cron-fn'),
        );
        expect(afterDuplicate).toHaveLength(2);
      } finally {
        await restarted.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('dedupes event ids, delays future events, and dispatches delayed events once across restart', async () => {
    let nowMs = Date.parse('2024-06-01T10:00:00.000Z');
    const harness = await createHarness({ now: () => nowMs });
    let dedupeRuns = 0;
    let delayedRuns = 0;
    try {
      harness.runtime.defineFunction(
        { id: 'dedupe-fn', triggers: [{ event: 'test/dedupe' }] },
        async () => {
          dedupeRuns += 1;
          return 'deduped';
        },
      );
      harness.runtime.defineFunction(
        { id: 'delayed-fn', triggers: [{ event: 'test/delayed' }] },
        async () => {
          delayedRuns += 1;
          return 'delayed';
        },
      );
      await harness.runtime.start();
      const first = await harness.runtime.send({
        id: 'evt-dup',
        name: 'test/dedupe',
        data: { n: 1 },
      });
      expect(first?.ids).toEqual(['evt-dup']);
      const duplicate = await harness.runtime.send({
        id: 'evt-dup',
        name: 'test/dedupe',
        data: { n: 1 },
      });
      expect(duplicate?.ids).toEqual([]);
      await waitFor(async () => {
        const row = await latestRunForFunction(harness.database, 'dedupe-fn');
        return row?.status === 'succeeded' ? row : null;
      }, 'dedupe run succeeded');
      expect(dedupeRuns).toBe(1);
      const dedupeEvents = await harness.database.db
        .select()
        .from(workflowEvents)
        .where(eq(workflowEvents.name, 'test/dedupe'));
      expect(dedupeEvents).toHaveLength(1);

      const future = nowMs + 200;
      const delayed = await harness.runtime.send({
        id: 'evt-delayed',
        name: 'test/delayed',
        data: { n: 2 },
        ts: future,
      });
      expect(delayed?.ids).toEqual(['evt-delayed']);
      await delay(80);
      expect(delayedRuns).toBe(0);
      expect(
        await runRows(harness.database, eq(workflowRuns.functionId, 'delayed-fn')),
      ).toHaveLength(0);
      nowMs = future;
      await waitFor(async () => (delayedRuns === 1 ? true : null), 'delayed run fired');
      const delayedRun = await waitFor(async () => {
        const row = await latestRunForFunction(harness.database, 'delayed-fn');
        return row?.status === 'succeeded' ? row : null;
      }, 'delayed run succeeded');
      expect(delayedRun.triggerEventId).toBe('evt-delayed');

      await harness.runtime.stop();
      await harness.database.close();
      const restarted = await createHarness({ now: () => nowMs }, harness.dataDir);
      let restartedDelayedRuns = 0;
      try {
        restarted.runtime.defineFunction(
          { id: 'delayed-fn', triggers: [{ event: 'test/delayed' }] },
          async () => {
            restartedDelayedRuns += 1;
            return 'delayed-again';
          },
        );
        await restarted.runtime.start();
        await delay(100);
        expect(restartedDelayedRuns).toBe(0);
        const restartedRuns = await runRows(
          restarted.database,
          eq(workflowRuns.functionId, 'delayed-fn'),
        );
        expect(restartedRuns).toHaveLength(1);
      } finally {
        await restarted.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('recovers a SIGKILLed child process with waiting, stuck and terminal runs intact', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'local-workflow-restart-'));
    cleanupDirs.push(dataDir);
    const counterFile = join(dataDir, 'steps.txt');
    const packageRoot = fileURLToPath(new URL('..', import.meta.url));
    const childScript = `
const { registerHooks } = await import('node:module');
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.endsWith('.js')) {
        return nextResolve(specifier.slice(0, -3) + '.ts', context);
      }
      throw error;
    }
  },
});
const { appendFileSync } = await import('node:fs');
const { and, eq } = await import('drizzle-orm');
const {
  runs,
  skillEvolutionAbsorbPool,
  workflowEvents,
  workflowRuns,
  workflowSteps,
  workflowWaits,
} = await import('@secondloop/db/schema');
const { createPgliteDatabaseRuntime } = await import('./src/db-runtime.ts');
const { createLocalWorkflowRuntime } = await import('./src/durable/local-runtime.ts');
const dataDir = process.env.LOCAL_RT_DATA_DIR;
const counterFile = process.env.LOCAL_RT_COUNTER;
const mode = process.env.LOCAL_RT_MODE;
if (!dataDir || !counterFile || !mode) throw new Error('missing child env');
const database = await createPgliteDatabaseRuntime({ dataDir });
await database.connect();
await database.migrate();
const db = database.db;
const runtime = createLocalWorkflowRuntime({
  db,
  pollIntervalMs: 20,
  cronTickIntervalMs: 60000,
  retryBaseBackoffMs: 10,
  leaseMs: 2000,
  onRecoverStuckState: async () => {
    await db
      .update(skillEvolutionAbsorbPool)
      .set({ status: 'pending', updatedAt: new Date() })
      .where(eq(skillEvolutionAbsorbPool.status, 'absorbing'));
  },
});
runtime.defineFunction(
  { id: 'approval-fn', triggers: [{ event: 'secondloop/run.requested' }] },
  async ({ event, step }) => {
    const runId = event.data.runId;
    const step1 = await step.run('step1', () => {
      appendFileSync(counterFile, 'step1\\n');
      return 'one';
    });
    const approved = await step.waitForEvent('approval', {
      event: 'secondloop/approval.submitted',
      timeout: '7d',
      if: 'async.data.runId == ' + JSON.stringify(runId),
    });
    const step2 = await step.run('step2', () => {
      appendFileSync(counterFile, 'step2\\n');
      return 'two';
    });
    return { step1, step2, approved: approved !== null, runId };
  },
);
runtime.defineFunction(
  { id: 'stuck-fn', triggers: [{ event: 'test/stuck' }] },
  async ({ step }) => {
    const value = await step.run('stuck-step', () => 'recovered');
    return { value };
  },
);
await runtime.start();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitUntil = async (probe, label) => {
  const started = Date.now();
  for (;;) {
    if (await probe()) return;
    if (Date.now() - started > 15000) throw new Error('child timed out waiting for ' + label);
    await sleep(20);
  }
};
if (mode === 'prime') {
  await runtime.send({
    id: 'approval-start',
    name: 'secondloop/run.requested',
    data: { runId: 'approval-run' },
  });
  await waitUntil(async () => {
    const runs = await db.select().from(workflowRuns).where(eq(workflowRuns.functionId, 'approval-fn'));
    const waitingRun = runs.find((row) => row.status === 'waiting');
    if (!waitingRun) return false;
    const waits = await db
      .select()
      .from(workflowWaits)
      .where(and(eq(workflowWaits.runId, waitingRun.id), eq(workflowWaits.status, 'waiting')));
    if (waits.length !== 1) return false;
    const stuck = await db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-stuck'));
    return stuck[0]?.status === 'succeeded';
  }, 'prime state');
  console.log('READY');
  setInterval(() => {}, 1000);
} else {
  const preservedRuns = await db.select().from(workflowRuns).where(eq(workflowRuns.functionId, 'approval-fn'));
  const preservedRun = preservedRuns.find((row) => row.triggerEventId === 'approval-start');
  if (!preservedRun || preservedRun.status !== 'waiting') {
    throw new Error('approval run was not preserved in waiting state');
  }
  const preservedWaits = await db
    .select()
    .from(workflowWaits)
    .where(and(eq(workflowWaits.runId, preservedRun.id), eq(workflowWaits.status, 'waiting')));
  if (preservedWaits.length !== 1) {
    throw new Error('approval wait was not preserved');
  }
  await runtime.send({
    id: 'approval-decision',
    name: 'secondloop/approval.submitted',
    data: {
      runId: 'approval-run',
      nodeId: 'node-1',
      attempt: 1,
      decision: 'approve',
      actorId: 'operator',
      idempotencyKey: 'approval-ik',
    },
  });
  await waitUntil(async () => {
    const runs = await db.select().from(workflowRuns).where(eq(workflowRuns.functionId, 'approval-fn'));
    return runs.some((row) => row.triggerEventId === 'approval-start' && row.status === 'succeeded');
  }, 'approval resumed');
  const approvalRun = (await db.select().from(workflowRuns).where(eq(workflowRuns.functionId, 'approval-fn'))).find(
    (row) => row.triggerEventId === 'approval-start',
  );
  const stuckRun = (await db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-stuck')))[0];
  const abortedWorkflow = (await db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-aborted')))[0];
  const abortedWait = (await db.select().from(workflowWaits).where(eq(workflowWaits.runId, 'wf-aborted')))[0];
  const abortedBusiness = (await db.select().from(runs).where(eq(runs.id, 'aborted-run')))[0];
  const absorb = (await db.select().from(skillEvolutionAbsorbPool))[0];
  const steps = await db.select().from(workflowSteps).where(eq(workflowSteps.runId, approvalRun.id));
  const events = await db.select().from(workflowEvents);
  console.log('RESULT:' + JSON.stringify({
    approvalStatus: approvalRun.status,
    approvalOutput: approvalRun.output,
    stuckStatus: stuckRun?.status,
    stuckOutput: stuckRun?.output,
    abortedWorkflowStatus: abortedWorkflow?.status,
    abortedCancelReason: abortedWorkflow?.cancelReason,
    abortedWaitStatus: abortedWait?.status,
    abortedBusinessStatus: abortedBusiness?.status,
    absorbStatus: absorb?.status,
    approvalStepIds: steps.map((step) => step.stepId).sort(),
    eventCount: events.length,
  }));
  await runtime.stop();
  await database.close();
  console.log('EXIT');
  process.exit(0);
}
`;

    // Parent initializes the persistent database and seeds residual state.
    const database = await createPgliteDatabaseRuntime({ dataDir });
    await database.connect();
    await database.migrate();
    const db = database.db;
    const now = Date.now();
    const baseBusiness = {
      workspaceId: 'workspace-1',
      graphId: 'graph-1',
      graphVersion: 1,
      graphSnapshot: {},
      blackboardSnapshot: {},
      createdAt: new Date(now),
      updatedAt: new Date(now),
    };
    await db.insert(runsTable).values([
      { ...baseBusiness, id: 'approval-run', status: 'queued' },
      { ...baseBusiness, id: 'aborted-run', status: 'aborted' },
    ]);
    await db.insert(workflowRuns).values([
      {
        id: 'wf-stuck',
        functionId: 'stuck-fn',
        triggerEventName: 'test/stuck',
        eventData: {},
        status: 'running',
        attempts: 0,
        maxRetries: 2,
        nextRunAt: new Date(now),
        leaseOwner: 'dead-process',
        leaseExpiresAt: new Date(now - 1000),
        createdAt: new Date(now),
        updatedAt: new Date(now),
      },
      {
        id: 'wf-aborted',
        functionId: 'approval-fn',
        triggerEventId: 'seed-aborted-event',
        triggerEventName: RUN_REQUESTED_EVENT,
        eventData: { runId: 'aborted-run' },
        status: 'pending',
        attempts: 0,
        maxRetries: 2,
        nextRunAt: new Date(now),
        createdAt: new Date(now),
        updatedAt: new Date(now),
      },
    ]);
    await db.insert(workflowWaits).values({
      runId: 'wf-aborted',
      stepId: 'approval',
      eventName: 'secondloop/approval.submitted',
      expiresAt: new Date(now + 600_000),
      status: 'waiting',
      createdAt: new Date(now),
    });
    await db.insert(skillEvolutionAbsorbPool).values({
      runId: 'approval-run',
      nodeId: 'node-1',
      itemKey: '',
      attempt: 1,
      status: 'absorbing',
      fingerprint: 'fp-1',
      createdAt: new Date(now),
      updatedAt: new Date(now),
    });
    await database.close();

    function spawnChild(mode: 'prime' | 'resume'): {
      child: ReturnType<typeof spawn>;
      output: () => string;
      errors: () => string;
    } {
      const child = spawn(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '-e', childScript],
        {
          cwd: packageRoot,
          env: {
            ...process.env,
            LOCAL_RT_DATA_DIR: dataDir,
            LOCAL_RT_COUNTER: counterFile,
            LOCAL_RT_MODE: mode,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      return { child, output: () => stdout, errors: () => stderr };
    }

    async function waitChild(
      handle: ReturnType<typeof spawnChild>,
      pattern: RegExp,
      label: string,
    ): Promise<string> {
      const started = Date.now();
      for (;;) {
        const match = pattern.exec(handle.output());
        if (match !== null) return match[0];
        if (handle.child.exitCode !== null) {
          throw new Error(
            `child exited before ${label} (code ${String(handle.child.exitCode)}): ${handle.errors()}`,
          );
        }
        if (Date.now() - started > 20_000) {
          throw new Error(`child timed out waiting for ${label}: ${handle.errors()}`);
        }
        await delay(20);
      }
    }

    const first = spawnChild('prime');
    try {
      await waitChild(first, /READY/u, 'prime READY');
    } catch (error) {
      first.child.kill('SIGKILL');
      throw error;
    }
    const firstExited = new Promise<void>((resolve) => {
      first.child.once('exit', () => resolve());
    });
    first.child.kill('SIGKILL');
    await Promise.race([firstExited, delay(5_000)]);
    await delay(100);

    const second = spawnChild('resume');
    try {
      const resultLine = await waitChild(second, /RESULT:(\{.*\})/u, 'resume RESULT');
      const jsonStart = resultLine.indexOf('{');
      const result = JSON.parse(resultLine.slice(jsonStart)) as Record<string, unknown>;
      expect(result.approvalStatus).toBe('succeeded');
      expect(result.approvalOutput).toEqual({
        step1: 'one',
        step2: 'two',
        approved: true,
        runId: 'approval-run',
      });
      expect(result.stuckStatus).toBe('succeeded');
      expect(result.stuckOutput).toEqual({ value: 'recovered' });
      expect(result.abortedWorkflowStatus).toBe('cancelled');
      expect(result.abortedCancelReason).toBe('run_already_terminal');
      expect(result.abortedWaitStatus).toBe('cancelled');
      expect(result.abortedBusinessStatus).toBe('aborted');
      expect(result.absorbStatus).toBe('pending');
      expect(result.approvalStepIds).toEqual(['step1', 'step2']);
      await waitChild(second, /EXIT/u, 'resume EXIT');
      expect(existsSync(counterFile)).toBe(true);
      const lines = readFileSync(counterFile, 'utf8').trim().split('\n');
      expect(lines.filter((line) => line === 'step1')).toHaveLength(1);
      expect(lines.filter((line) => line === 'step2')).toHaveLength(1);
    } finally {
      if (second.child.exitCode === null) second.child.kill('SIGKILL');
    }
  }, 60_000);
});
