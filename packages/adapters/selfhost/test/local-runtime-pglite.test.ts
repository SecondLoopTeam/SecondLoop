import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, desc, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  approvals as approvalsTable,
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
  trackWorkflowWork,
  type LocalWorkflowCancelContext,
  type LocalWorkflowRuntimeOptions,
  type LocalWorkflowTerminalContext,
} from '../src/durable/local-runtime.js';
import { clearRunSecrets, registerRunSecret } from '../src/secret-registry.js';
import { createPgliteDatabaseRuntime, type DatabaseRuntime } from '../src/db-runtime.js';
import { createSelfhostDurableRunner } from '../src/durable/runner.js';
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

  it('treats suspended branches as pending and drains in-flight steps before releasing the run', async () => {
    const harness = await createHarness();
    try {
      let releaseB!: () => void;
      const bGate = new Promise<void>((resolve) => {
        releaseB = resolve;
      });
      let bCalls = 0;
      let afterCancelCalls = 0;
      harness.runtime.defineFunction(
        { id: 'branch-fn', triggers: [{ event: 'test/branch-start' }] },
        async ({ step }) => {
          const branchA = (async () => {
            const a = await step.run('a-step', () => 'a-value');
            const approved = await step.waitForEvent('approval', {
              event: 'test/branch-approve',
              timeout: '7d',
              if: 'async.data.runId == "branch-run"',
            });
            return { a, approved: approved?.data ?? null };
          })();
          const branchB = (async () => {
            const b = await step.run('b-step', async () => {
              bCalls += 1;
              await bGate;
              return 'b-value';
            });
            return { b };
          })();
          const [a, b] = await Promise.all([branchA, branchB]);
          return { a, b };
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/branch-start', data: { runId: 'branch-run' } });
      const run = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'branch-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'branch run waiting');
      // Wake the parked branch while the sibling step is still blocked. The active
      // invocation must keep its lease so that sibling can memoize once it is released.
      expect(bCalls).toBe(1);
      await harness.runtime.send({
        name: 'test/branch-approve',
        data: { runId: 'branch-run' },
      });
      await delay(40);
      expect(bCalls).toBe(1);
      releaseB();
      const finished = await waitFor(async () => {
        const rows = await harness.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, run.id));
        return rows[0]?.status === 'succeeded' ? rows[0] : null;
      }, 'branch run succeeded');
      expect(finished.output).toEqual({
        a: { a: 'a-value', approved: { runId: 'branch-run' } },
        b: { b: 'b-value' },
      });
      expect(bCalls).toBe(1);
      const cachedB = await harness.database.db
        .select()
        .from(workflowSteps)
        .where(eq(workflowSteps.runId, run.id));
      expect(cachedB.filter((step) => step.stepId === 'b-step')).toHaveLength(1);
      const failed = await runRows(harness.database, eq(workflowRuns.status, 'failed'));
      expect(failed).toHaveLength(0);
      expect(afterCancelCalls).toBe(0);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('dispatches 101 delayed events without external ids across scan pages', async () => {
    let nowMs = Date.parse('2025-02-01T00:00:00.000Z');
    const harness = await createHarness({ pollIntervalMs: 5, now: () => nowMs });
    try {
      let handled = 0;
      harness.runtime.defineFunction(
        { id: 'many-fn', triggers: [{ event: 'test/many' }] },
        async ({ event }) => {
          await delay(1);
          handled += 1;
          return { index: (event.data as { index: number }).index };
        },
      );
      await harness.runtime.start();
      for (let index = 0; index < 101; index += 1) {
        const result = await harness.runtime.send({
          name: 'test/many',
          data: { index },
          ts: nowMs + 60_000,
        });
        expect(result?.ids).toHaveLength(1);
      }
      await delay(30);
      expect(
        await runRows(harness.database, eq(workflowRuns.functionId, 'many-fn')),
      ).toHaveLength(0);
      // One clock jump makes all 101 due; the scanner must page past its 100-row limit.
      nowMs += 60_000;
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'many-fn'));
        return rows.length === 101 && rows.every((row) => row.status === 'succeeded') ? true : null;
      }, 'all 101 delayed runs succeeded', 15_000);
      expect(handled).toBe(101);
      const events = await harness.database.db
        .select()
        .from(workflowEvents)
        .where(eq(workflowEvents.name, 'test/many'));
      expect(events).toHaveLength(101);
      expect(events.every((event) => event.dispatchedAt !== null)).toBe(true);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('does not deliver a pre-restart historical event to a wait registered before restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'local-workflow-historical-'));
    cleanupDirs.push(dir);
    const defineHistorical = (runtime: WorkflowRuntime): void => {
      runtime.defineFunction(
        { id: 'historical-fn', triggers: [{ event: 'test/historical-start' }] },
        async ({ step }) => {
          const matched = await step.waitForEvent('wait', {
            event: 'test/historical-approval',
            timeout: '7d',
            if: 'async.data.runId == "new-run"',
          });
          return { matched: matched === null ? null : matched.data };
        },
      );
    };
    const first = await createHarness({}, dir);
    try {
      defineHistorical(first.runtime);
      await first.runtime.start();
      await first.runtime.send({
        id: 'old-approval-event',
        name: 'test/historical-approval',
        data: { runId: 'new-run' },
      });
      const stored = await first.database.db
        .select()
        .from(workflowEvents)
        .where(eq(workflowEvents.id, 'old-approval-event'));
      expect(stored[0]?.dispatchedAt).not.toBeNull();
      // Register the new wait in this same process, after the old signal was dispatched.
      await first.runtime.send({ name: 'test/historical-start', data: {} });
      const waiting = await waitFor(async () => {
        const rows = await runRows(first.database, eq(workflowRuns.functionId, 'historical-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'historical wait registered before restart');
      const waitingRows = await first.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, waiting.id));
      expect(waitingRows[0]?.status).toBe('waiting');
    } finally {
      await first.close();
    }

    const second = await createHarness({}, dir);
    try {
      defineHistorical(second.runtime);
      await second.runtime.start();
      const waiting = await waitFor(async () => {
        const rows = await runRows(second.database, eq(workflowRuns.functionId, 'historical-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'historical wait survived restart');
      await delay(80);
      const waitRows = await second.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, waiting.id));
      expect(waitRows[0]?.status).toBe('waiting');
      // A fresh matching event still wakes the wait normally.
      await second.runtime.send({
        id: 'fresh-approval-event',
        name: 'test/historical-approval',
        data: { runId: 'new-run', fresh: true },
      });
      await waitFor(async () => {
        const rows = await second.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, waiting.id));
        return rows[0]?.status === 'succeeded' ? rows[0] : null;
      }, 'fresh event wakes wait');
    } finally {
      await second.close();
    }
  }, 30_000);

  it('never matches an expired wait and repairs waiting runs on startup without waking historical matched waits', async () => {
    const nowMs = Date.parse('2025-01-01T00:00:00.000Z');
    const harness = await createHarness({ now: () => nowMs });
    try {
      const base = {
        functionId: 'recover-wait-fn',
        triggerEventName: 'test/recover-start',
        attempts: 0,
        maxRetries: 2,
        nextRunAt: new Date(nowMs),
        createdAt: new Date(nowMs),
        updatedAt: new Date(nowMs),
      };
      await harness.database.db.insert(workflowRuns).values([
        {
          ...base,
          id: 'wf-expired',
          triggerEventId: 'recover-expired-event',
          eventData: { kind: 'expired' },
          status: 'waiting',
        },
        {
          ...base,
          id: 'wf-preserve',
          triggerEventId: 'recover-preserve-event',
          eventData: { kind: 'preserve' },
          status: 'waiting',
        },
        {
          ...base,
          id: 'wf-matched-only',
          triggerEventId: 'recover-matched-event',
          eventData: { kind: 'matched-only' },
          status: 'waiting',
        },
      ]);
      await harness.database.db.insert(workflowWaits).values([
        {
          runId: 'wf-expired',
          stepId: 'expired',
          eventName: 'test/expired-approval',
          expiresAt: new Date(nowMs - 1_000),
          status: 'waiting',
          createdAt: new Date(nowMs - 10_000),
        },
        {
          runId: 'wf-preserve',
          stepId: 'historical',
          eventName: 'test/preserve-approval',
          expiresAt: new Date(nowMs + 60_000),
          status: 'matched',
          matchedEventId: 'old-event',
          matchedEvent: { name: 'test/preserve-approval', data: { stale: true } },
          createdAt: new Date(nowMs - 10_000),
        },
        {
          runId: 'wf-preserve',
          stepId: 'future',
          eventName: 'test/future-approval',
          expiresAt: new Date(nowMs + 600_000),
          status: 'waiting',
          createdAt: new Date(nowMs),
        },
        {
          runId: 'wf-matched-only',
          stepId: 'matched',
          eventName: 'test/matched-approval',
          expiresAt: new Date(nowMs + 600_000),
          status: 'matched',
          matchedEventId: 'matched-event',
          matchedEvent: { name: 'test/matched-approval', data: { decision: 'approve' } },
          createdAt: new Date(nowMs - 10_000),
        },
      ]);
      harness.runtime.defineFunction(
        {
          id: 'recover-wait-fn',
          triggers: [{ event: 'test/recover-start' }],
        },
        async ({ event, step }) => {
          const kind = (event.data as { kind: string }).kind;
          if (kind === 'expired') {
            const matched = await step.waitForEvent('expired', {
              event: 'test/expired-approval',
              timeout: '7d',
            });
            return { kind, matched };
          }
          if (kind === 'matched-only') {
            const matched = await step.waitForEvent('matched', {
              event: 'test/matched-approval',
              timeout: '7d',
            });
            return { kind, matched: matched?.data ?? null };
          }
          const matched = await step.waitForEvent('future', {
            event: 'test/future-approval',
            timeout: '7d',
          });
          return { kind, matched: matched?.data ?? null };
        },
      );
      await harness.runtime.start();
      await waitFor(async () => {
        const expiredRun = (
          await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-expired'))
        )[0];
        const matchedRun = (
          await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-matched-only'))
        )[0];
        return expiredRun?.status === 'succeeded' && matchedRun?.status === 'succeeded' ? true : null;
      }, 'expired and matched-only runs complete');
      const expiredOutput = (
        await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-expired'))
      )[0];
      expect(expiredOutput?.output).toEqual({ kind: 'expired', matched: null });
      const expiredWait = (
        await harness.database.db
          .select()
          .from(workflowWaits)
          .where(and(eq(workflowWaits.runId, 'wf-expired'), eq(workflowWaits.stepId, 'expired')))
      )[0];
      expect(expiredWait?.status).toBe('timed_out');

      const matchedOutput = (
        await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-matched-only'))
      )[0];
      expect(matchedOutput?.output).toEqual({
        kind: 'matched-only',
        matched: { decision: 'approve' },
      });

      await delay(80);
      const preserved = (
        await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-preserve'))
      )[0];
      expect(preserved?.status).toBe('waiting');
      const preservedWaits = await harness.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, 'wf-preserve'));
      const byStep = new Map(preservedWaits.map((wait) => [wait.stepId, wait.status]));
      expect(byStep.get('historical')).toBe('matched');
      expect(byStep.get('future')).toBe('waiting');
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('times out an expired wait without letting a late event match it', async () => {
    let nowMs = Date.parse('2025-02-01T00:00:00.000Z');
    const harness = await createHarness({ now: () => nowMs });
    try {
      harness.runtime.defineFunction(
        { id: 'late-fn', triggers: [{ event: 'test/late-start' }] },
        async ({ step }) => {
          const matched = await step.waitForEvent('late', {
            event: 'test/late-approval',
            timeout: '1s',
          });
          return { matched };
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/late-start', data: {} });
      const waiting = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'late-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'late wait registered');
      nowMs += 2_000;
      await harness.runtime.send({ name: 'test/late-approval', data: {} });
      await waitFor(async () => {
        const rows = await harness.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, waiting.id));
        return rows[0]?.status === 'succeeded' ? rows[0] : null;
      }, 'late wait times out');
      const finished = (
        await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, waiting.id))
      )[0];
      expect(finished?.output).toEqual({ matched: null });
      const waits = await harness.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, waiting.id));
      expect(waits[0]?.status).toBe('timed_out');
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('drops memo writes and post-cancel steps when cancellation lands mid-step', async () => {
    const harness = await createHarness();
    try {
      let stepStarted = false;
      let releaseStep!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseStep = resolve;
      });
      let afterCalls = 0;
      harness.runtime.defineFunction(
        {
          id: 'mid-cancel-fn',
          triggers: [{ event: 'test/mid-cancel-start' }],
          cancelOn: [{ event: 'test/mid-cancel', if: 'async.data.runId == event.data.runId' }],
        },
        async ({ step }) => {
          await step.run('slow', async () => {
            stepStarted = true;
            await gate;
            return 'late';
          });
          await step.run('after', async () => {
            afterCalls += 1;
            return 'after';
          });
          return 'done';
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/mid-cancel-start', data: { runId: 'mid-run' } });
      const running = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'mid-cancel-fn'));
        return rows[0]?.status === 'running' && stepStarted ? rows[0] : null;
      }, 'slow step in flight');
      await harness.runtime.send({ name: 'test/mid-cancel', data: { runId: 'mid-run' } });
      await waitFor(async () => {
        const rows = await harness.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, running.id));
        return rows[0]?.status === 'cancelled' ? rows[0] : null;
      }, 'run cancelled');
      releaseStep();
      await delay(100);
      const steps = await harness.database.db
        .select()
        .from(workflowSteps)
        .where(eq(workflowSteps.runId, running.id));
      expect(steps).toHaveLength(0);
      expect(afterCalls).toBe(0);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('keeps stop pending on blocked cancel callbacks and never turns running into cancelled', async () => {
    const cleanups: LocalWorkflowTerminalContext[] = [];
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    let cancelStarted = false;
    const harness = await createHarness({
      onCancel: async () => {
        cancelStarted = true;
        await cancelGate;
      },
      onTerminalCleanup: (context) => {
        cleanups.push(context);
      },
    });
    try {
      let runningEntered = false;
      let releaseRunning!: () => void;
      const runningGate = new Promise<void>((resolve) => {
        releaseRunning = resolve;
      });
      harness.runtime.defineFunction(
        {
          id: 'stop-cancel-fn',
          triggers: [{ event: 'test/stop-cancel-start' }],
          cancelOn: [{ event: 'test/stop-cancel-event', if: 'async.data.runId == event.data.runId' }],
        },
        async ({ event, step }) => {
          const data = event.data as { runId: string; mode: string };
          if (data.mode === 'wait') {
            await step.waitForEvent('wait', { event: 'test/never', timeout: '7d' });
            return 'never';
          }
          runningEntered = true;
          await step.run('hold', async () => {
            await runningGate;
            return 'held';
          });
          return 'done';
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({
        name: 'test/stop-cancel-start',
        data: { runId: 'cancel-wait-run', mode: 'wait' },
      });
      await harness.runtime.send({
        name: 'test/stop-cancel-start',
        data: { runId: 'still-running-run', mode: 'run' },
      });
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'stop-cancel-fn'));
        return rows.some((row) => row.status === 'waiting') &&
          rows.some((row) => row.status === 'running') &&
          runningEntered
          ? true
          : null;
      }, 'waiting and running runs in place');
      const cancelSend = harness.runtime.send({
        name: 'test/stop-cancel-event',
        data: { runId: 'cancel-wait-run' },
      });
      await waitFor(async () => (cancelStarted ? true : null), 'onCancel started');
      let stopSettled = false;
      const stopPromise = harness.runtime.stop().then(() => {
        stopSettled = true;
      });
      await delay(50);
      expect(stopSettled).toBe(false);
      releaseCancel();
      await delay(50);
      // The running sibling still has a blocked in-flight step, so stop must wait for it too.
      expect(stopSettled).toBe(false);
      releaseRunning();
      await stopPromise;
      await cancelSend;
      expect(stopSettled).toBe(true);
      await waitFor(
        async () => (cleanups.some((entry) => entry.reason.startsWith('cancelOn:')) ? true : null),
        'terminal cleanup after cancel',
      );
      await expect(harness.runtime.send({ name: 'test/rejected', data: {} })).rejects.toThrow(
        /stopping/u,
      );
      const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'stop-cancel-fn'));
      const byRunId = new Map(
        rows.map((row) => [
          (row.eventData as { runId?: string }).runId ?? '',
          row.status,
        ]),
      );
      expect(byRunId.get('cancel-wait-run')).toBe('cancelled');
      // stop() aborts in-memory work but never turns an executing run into `cancelled`.
      expect(byRunId.get('still-running-run')).toBe('running');
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('scrubs plaintext container secrets by default and runs terminal cleanup only on exhaustion or cancel', async () => {
    const logs: string[] = [];
    const cleanups: LocalWorkflowTerminalContext[] = [];
    const harness = await createHarness({
      logger: { error: (message: string) => logs.push(message) },
      onTerminalCleanup: (context) => {
        cleanups.push(context);
        if (context.reason === 'failed') {
          throw new Error('cleanup callback saw plain-container-secret');
        }
      },
    });
    const businessRunId = 'business-secret-run';
    registerRunSecret(businessRunId, 'plain-container-secret');
    try {
      let attempts = 0;
      harness.runtime.defineFunction(
        {
          id: 'terminal-fn',
          retries: 1,
          triggers: [{ event: 'test/terminal' }],
          cancelOn: [{ event: 'test/terminal-cancel', if: 'async.data.runId == event.data.runId' }],
        },
        async ({ event, step }) => {
          const data = event.data as { runId: string; mode: string };
          if (data.mode === 'cancel') {
            await step.waitForEvent('wait', { event: 'test/terminal-never', timeout: '7d' });
            return 'never';
          }
          attempts += 1;
          throw new Error(`boom plain-container-secret attempt=${String(attempts)}`);
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({
        name: 'test/terminal',
        data: { runId: businessRunId, mode: 'fail' },
      });
      const failed = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'terminal-fn'));
        return rows.find((row) => row.status === 'failed') ?? null;
      }, 'terminal failure exhausted retries');
      expect(failed.attempts).toBe(2);
      expect(failed.lastError).toContain('***');
      expect(failed.lastError).not.toContain('plain-container-secret');
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.every((line) => !line.includes('plain-container-secret'))).toBe(true);
      await waitFor(async () => (cleanups.length === 1 ? true : null), 'failed cleanup called once');
      expect(cleanups[0]?.reason).toBe('failed');
      expect(cleanups[0]?.runId).toBe(failed.id);
      expect(cleanups[0]?.triggerEvent.data).toMatchObject({ runId: businessRunId });

      // A suspended run must not trigger terminal cleanup.
      await harness.runtime.send({
        name: 'test/terminal',
        data: { runId: 'cancel-me', mode: 'cancel' },
      });
      const waiting = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'terminal-fn'));
        return (
          rows.find(
            (row) =>
              row.status === 'waiting' &&
              (row.eventData as { mode?: string }).mode === 'cancel',
          ) ?? null
        );
      }, 'terminal wait run waiting');
      expect(cleanups).toHaveLength(1);
      await harness.runtime.send({
        name: 'test/terminal-cancel',
        data: { runId: 'cancel-me' },
      });
      await waitFor(async () => (cleanups.length === 2 ? true : null), 'cancel cleanup called');
      expect(cleanups[1]?.runId).toBe(waiting.id);
      expect(cleanups[1]?.triggerEvent.data).toMatchObject({ runId: 'cancel-me' });
      expect(cleanups[1]?.reason).toContain('cancelOn:test/terminal-cancel');
      const cancelled = (
        await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, waiting.id))
      )[0];
      expect(cancelled?.status).toBe('cancelled');
    } finally {
      clearRunSecrets(businessRunId);
      await harness.close();
    }
  }, 30_000);

  it('paginates past 50 concurrency-blocked keys and claims a later runnable key', async () => {
    const harness = await createHarness({ maxConcurrentRuns: 4 });
    try {
      let releaseBlocker!: () => void;
      const blockerGate = new Promise<void>((resolve) => {
        releaseBlocker = resolve;
      });
      let blockerStarted = false;
      harness.runtime.defineFunction(
        {
          id: 'cursor-fn',
          concurrency: { limit: 1, key: 'event.data.key' },
          triggers: [{ event: 'test/cursor' }],
        },
        async ({ event, step }) => {
          const data = event.data as { key: string; index: number };
          if (data.index === -1) {
            blockerStarted = true;
            await step.run('blocker', async () => {
              await blockerGate;
              return 'blocked';
            });
            return 'blocker';
          }
          return { key: data.key, index: data.index };
        },
      );
      const now = new Date();
      const base = {
        functionId: 'cursor-fn',
        triggerEventName: 'test/cursor',
        attempts: 0,
        maxRetries: 2,
        status: 'pending' as const,
        updatedAt: now,
      };
      const rows: Array<typeof workflowRuns.$inferInsert> = [
        {
          ...base,
          id: 'wf-cursor-blocker',
          triggerEventId: 'cursor-blocker',
          eventData: { key: 'blocked-key', index: -1 },
          nextRunAt: new Date(now.getTime() - 1000),
          createdAt: new Date(now.getTime() - 1000),
        },
      ];
      for (let index = 0; index < 55; index += 1) {
        rows.push({
          ...base,
          id: `wf-cursor-blocked-${String(index).padStart(2, '0')}`,
          triggerEventId: `cursor-blocked-${index}`,
          eventData: { key: 'blocked-key', index },
          nextRunAt: new Date(now.getTime() - 500 + index),
          createdAt: new Date(now.getTime() - 500 + index),
        });
      }
      rows.push({
        ...base,
        id: 'wf-cursor-free',
        triggerEventId: 'cursor-free',
        eventData: { key: 'free-key', index: 999 },
        nextRunAt: new Date(now.getTime() + 100),
        createdAt: new Date(now.getTime() + 100),
      });
      await harness.database.db.insert(workflowRuns).values(rows);
      await harness.runtime.start();
      await waitFor(async () => {
        const row = (
          await harness.database.db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-cursor-free'))
        )[0];
        return row?.status === 'succeeded' ? row : null;
      }, 'runnable key ran past blocked pagination', 10_000);
      expect(blockerStarted).toBe(true);
      const blocked = await harness.database.db
        .select()
        .from(workflowRuns)
        .where(sql`${workflowRuns.id} LIKE 'wf-cursor-blocked-%'`);
      expect(blocked).toHaveLength(55);
      expect(blocked.every((row) => row.status === 'pending')).toBe(true);
      releaseBlocker();
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'cursor-fn'));
        return rows.filter((row) => row.status === 'succeeded').length === 57 ? true : null;
      }, 'all cursor runs completed', 15_000);
    } finally {
      await harness.close();
    }
  }, 30_000);


  it('commits approval and its outbox event together and dispatches after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'local-workflow-outbox-'));
    cleanupDirs.push(dir);
    const defineOutbox = (runtime: WorkflowRuntime): void => {
      runtime.defineFunction(
        { id: 'outbox-fn', triggers: [{ event: 'test/outbox-start' }] },
        async ({ event, step }) => {
          const runId = (event.data as { runId: string }).runId;
          const matched = await step.waitForEvent('approval', {
            event: 'secondloop/approval.submitted',
            timeout: '7d',
            if: `async.data.runId == ${JSON.stringify(runId)}`,
          });
          return { approved: matched !== null };
        },
      );
    };
    const first = await createHarness({}, dir);
    try {
      defineOutbox(first.runtime);
      await first.runtime.start();
      await first.runtime.send({ name: 'test/outbox-start', data: { runId: 'outbox-run' } });
      await waitFor(async () => {
        const rows = await runRows(first.database, eq(workflowRuns.functionId, 'outbox-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'outbox run waiting');
      const outboxRuntime = first.runtime as unknown as {
        enqueueEventInTx(tx: unknown, event: unknown): Promise<void>;
      };
      let sends = 0;
      const runner = createSelfhostDurableRunner({
        db: first.database.db,
        eventSink: {
          async send() {
            sends += 1;
            throw new Error('simulated crash before send');
          },
          enqueueEventInTx: (tx, event) => outboxRuntime.enqueueEventInTx(tx, event),
        },
      });
      await first.runtime.stop();
      await expect(
        runner.runner.sendHumanSignal('outbox-run', 'node-1', 1, {
          decision: 'approve',
          actorId: 'operator',
          idempotencyKey: 'ik-outbox',
        }),
      ).rejects.toThrow(/simulated crash before send/u);
      expect(sends).toBe(1);
      const storedApproval = await first.database.db
        .select()
        .from(approvalsTable)
        .where(eq(approvalsTable.idempotencyKey, 'ik-outbox'));
      expect(storedApproval).toHaveLength(1);
      const storedEvent = await first.database.db
        .select()
        .from(workflowEvents)
        .where(eq(workflowEvents.dedupeKey, 'approval:ik-outbox'));
      expect(storedEvent).toHaveLength(1);
      expect(storedEvent[0]?.dispatchedAt).toBeNull();

      // A duplicate trigger for a terminal business run must not restart it with new params.
      await first.database.db.insert(runsTable).values({
        id: 'terminal-run',
        workspaceId: 'workspace-selfhost',
        graphId: 'graph-terminal',
        graphVersion: 1,
        graphSnapshot: {},
        blackboardSnapshot: {},
        status: 'succeeded',
      });
      await runner.runner.triggerRun({
        runId: 'terminal-run',
        graphSnapshot: { graphId: 'other-graph', version: 99, blackboardSchemaVersion: 1, nodes: [], edges: [] },
        blackboardSnapshot: { version: 1, contentHash: 'new', entries: {}, assetUris: {} },
        scope: 'single',
        revisionInstruction: 'must not replace the finished run',
      });
      const terminal = await first.database.db
        .select()
        .from(runsTable)
        .where(eq(runsTable.id, 'terminal-run'));
      expect(terminal[0]?.status).toBe('succeeded');
      expect(terminal[0]?.graphId).toBe('graph-terminal');
      expect(
        await first.database.db
          .select()
          .from(workflowEvents)
          .where(eq(workflowEvents.dedupeKey, 'run:terminal-run')),
      ).toHaveLength(0);
    } finally {
      await first.close();
    }

    const second = await createHarness({}, dir);
    try {
      defineOutbox(second.runtime);
      await second.runtime.start();
      const finished = await waitFor(async () => {
        const rows = await runRows(second.database, eq(workflowRuns.functionId, 'outbox-fn'));
        return rows[0]?.status === 'succeeded' ? rows[0] : null;
      }, 'outbox approval consumed after restart');
      expect(finished.output).toEqual({ approved: true });
    } finally {
      await second.close();
    }
  }, 30_000);

  it('waits for tracked non-step work before stop resolves', async () => {
    const harness = await createHarness();
    try {
      let releaseWork!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseWork = resolve;
      });
      let entered = false;
      let workCompleted = 0;
      harness.runtime.defineFunction(
        { id: 'tracked-work-fn', triggers: [{ event: 'test/tracked-work' }] },
        async ({ step }) => {
          await trackWorkflowWork(step, async () => {
            entered = true;
            await gate;
            workCompleted += 1;
          });
          return 'done';
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/tracked-work', data: {} });
      await waitFor(async () => (entered ? true : null), 'tracked work entered');
      let stopSettled = false;
      const stopPromise = harness.runtime.stop().then(() => {
        stopSettled = true;
      });
      await delay(80);
      expect(stopSettled).toBe(false);
      releaseWork();
      await stopPromise;
      expect(stopSettled).toBe(true);
      expect(workCompleted).toBe(1);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('fast-fails nested waitForEvent and same-id recursive step.run', async () => {
    const harness = await createHarness();
    try {
      harness.runtime.defineFunction(
        { id: 'nested-wait-fn', retries: 0, triggers: [{ event: 'test/nested-wait' }] },
        async ({ step }) => {
          await step.run('outer', async () => {
            await step.waitForEvent('inner', { event: 'test/never', timeout: '7d' });
          });
          return 'never';
        },
      );
      harness.runtime.defineFunction(
        { id: 'recursive-step-fn', retries: 0, triggers: [{ event: 'test/recursive-step' }] },
        async ({ step }) => {
          await step.run('same', async () => step.run('same', async () => 'inner'));
          return 'never';
        },
      );
      harness.runtime.defineFunction(
        { id: 'indirect-recursion-fn', retries: 0, triggers: [{ event: 'test/indirect-recursion' }] },
        async ({ step }) => {
          await step.run('a', async () => step.run('b', async () => step.run('a', async () => 'loop')));
          return 'never';
        },
      );
      harness.runtime.defineFunction(
        { id: 'tracked-wait-fn', retries: 0, triggers: [{ event: 'test/tracked-wait' }] },
        async ({ step }) => {
          await trackWorkflowWork(step, async () => {
            await step.waitForEvent('inside', { event: 'test/never', timeout: '7d' });
          });
          return 'never';
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/nested-wait', data: {} });
      await harness.runtime.send({ name: 'test/recursive-step', data: {} });
      await harness.runtime.send({ name: 'test/indirect-recursion', data: {} });
      await harness.runtime.send({ name: 'test/tracked-wait', data: {} });
      await waitFor(async () => {
        const rows = await runRows(harness.database);
        return rows.length === 4 && rows.every((row) => row.status === 'failed') ? true : null;
      }, 'all invalid step shapes failed');
      const waits = await harness.database.db.select().from(workflowWaits);
      expect(waits).toHaveLength(0);
      let stopSettled = false;
      const stopPromise = harness.runtime.stop().then(() => {
        stopSettled = true;
      });
      await delay(100);
      await stopPromise;
      expect(stopSettled).toBe(true);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('drains committed cancellation notices when a later batch event fails', async () => {
    const cancels: LocalWorkflowCancelContext[] = [];
    const harness = await createHarness({
      onCancel: (context) => {
        cancels.push(context);
      },
    });
    try {
      harness.runtime.defineFunction(
        {
          id: 'f11-cancel-fn',
          triggers: [{ event: 'test/f11-start' }],
          cancelOn: [{ event: 'test/f11-cancel', if: 'async.data.runId == event.data.runId' }],
        },
        async ({ step }) => {
          await step.waitForEvent('wait', { event: 'test/f11-never', timeout: '7d' });
          return 'never';
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/f11-start', data: { runId: 'f11-run' } });
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'f11-cancel-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'f11 run waiting');
      await expect(
        harness.runtime.send([
          { name: 'test/f11-cancel', data: { runId: 'f11-run' } },
          { name: '', data: {} },
        ]),
      ).rejects.toThrow(/non-empty string/u);
      await waitFor(async () => (cancels.length === 1 ? true : null), 'cancellation notice drained');
      const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'f11-cancel-fn'));
      expect(rows[0]?.status).toBe('cancelled');
    } finally {
      await harness.close();
    }
  }, 30_000);


  it('finishes already-claimed work when a later claim query throws', async () => {
    const harness = await createHarness({ pollIntervalMs: 100000 });
    const originalSelect = harness.database.db.select.bind(harness.database.db);
    try {
      harness.runtime.defineFunction(
        { id: 'claim-error-fn', triggers: [{ event: 'test/claim-error' }] },
        async ({ step }) => {
          await step.run('work', () => 'ok');
          return 'ok';
        },
      );
      const now = new Date();
      await harness.database.db.insert(workflowRuns).values([
        {
          id: 'claim-error-a',
          functionId: 'claim-error-fn',
          triggerEventName: 'test/claim-error',
          eventData: {},
          status: 'pending',
          attempts: 0,
          maxRetries: 2,
          nextRunAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'claim-error-b',
          functionId: 'claim-error-fn',
          triggerEventName: 'test/claim-error',
          eventData: {},
          status: 'pending',
          attempts: 0,
          maxRetries: 2,
          nextRunAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      let armed = false;
      let fromWorkflowRuns = 0;
      harness.database.db.select = ((...args: Parameters<typeof originalSelect>) => {
        const query = originalSelect(...args);
        if (!armed) return query;
        return new Proxy(query, {
          get(target, property, receiver) {
            if (property === 'from') {
              return (table: unknown) => {
                if (armed && table === workflowRuns) {
                  fromWorkflowRuns += 1;
                  if (fromWorkflowRuns === 5) {
                    armed = false;
                    throw new Error('injected claim query failure');
                  }
                }
                return (target.from as (value: unknown) => unknown)(table);
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      }) as typeof harness.database.db.select;
      await harness.runtime.start();
      armed = true;
      await waitFor(async () => {
        const rows = await runRows(harness.database);
        return rows.some((row) => row.status === 'succeeded') ? true : null;
      }, 'first claimed invocation completed', 5_000);
      const rows = await runRows(harness.database);
      expect(rows.find((row) => row.id === 'claim-error-a')?.status).toBe('succeeded');
      await waitFor(async () => {
        const all = await runRows(harness.database);
        return all.every((row) => row.status === 'succeeded') ? true : null;
      }, 'second invocation recovered on the next tick', 5_000);
      let stopSettled = false;
      const stopPromise = harness.runtime.stop().then(() => {
        stopSettled = true;
      });
      await Promise.race([
        stopPromise,
        delay(2_000).then(() => {
          throw new Error('stop did not settle after a claim failure');
        }),
      ]);
      expect(stopSettled).toBe(true);
    } finally {
      harness.database.db.select = originalSelect;
      await harness.close();
    }
  }, 30_000);


  it('consumes a stale run.requested outbox event without starting an aborted business run', async () => {
    const harness = await createHarness();
    try {
      let handlerCalls = 0;
      harness.runtime.defineFunction(
        { id: 'n02-fn', triggers: [{ event: RUN_REQUESTED_EVENT }] },
        async () => {
          handlerCalls += 1;
          return 'should not run';
        },
      );
      await harness.database.db.insert(runsTable).values({
        id: 'n02-aborted-business',
        workspaceId: 'workspace-selfhost',
        graphId: 'graph-n02',
        graphVersion: 1,
        graphSnapshot: {},
        blackboardSnapshot: {},
        status: 'aborted',
      });
      await harness.database.db.insert(workflowEvents).values({
        id: 'n02-stale-trigger',
        name: RUN_REQUESTED_EVENT,
        data: { runId: 'n02-aborted-business', workspaceId: 'workspace-selfhost' },
        ts: Date.now(),
        dedupeKey: 'run:n02-aborted-business',
      });
      await harness.runtime.start();
      await waitFor(async () => {
        const events = await harness.database.db
          .select()
          .from(workflowEvents)
          .where(eq(workflowEvents.id, 'n02-stale-trigger'));
        return events[0]?.dispatchedAt !== null ? true : null;
      }, 'stale trigger consumed');
      await delay(80);
      expect(handlerCalls).toBe(0);
      const runs = await runRows(harness.database);
      expect(runs).toHaveLength(0);
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('does not leak step.run context into a workflow triggered from inside it', async () => {
    const harness = await createHarness();
    try {
      let releaseA!: () => void;
      const aGate = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let bCompleted = false;
      harness.runtime.defineFunction(
        { id: 'n03-a', triggers: [{ event: 'test/n03-a' }] },
        async ({ step }) => {
          await step.run('sender', async () => {
            await harness.runtime.send({ name: 'test/n03-b', data: {} });
            await aGate;
            return 'a-run';
          });
          return 'a-done';
        },
      );
      harness.runtime.defineFunction(
        { id: 'n03-b', triggers: [{ event: 'test/n03-b' }] },
        async ({ step }) => {
          const matched = await step.waitForEvent('wait', {
            event: 'test/n03-b-wake',
            timeout: '7d',
          });
          await step.run('sender', async () => 'b-run');
          bCompleted = matched !== null;
          return 'b-done';
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/n03-a', data: {} });
      await waitFor(async () => {
        const waits = await harness.database.db
          .select()
          .from(workflowWaits)
          .where(eq(workflowWaits.eventName, 'test/n03-b-wake'));
        return waits.some((wait) => wait.status === 'waiting') ? true : null;
      }, 'n03 B reached top-level wait');
      await harness.runtime.send({ name: 'test/n03-b-wake', data: {} });
      await waitFor(async () => (bCompleted ? true : null), 'n03 B completed');
      releaseA();
      await waitFor(async () => {
        const rows = await runRows(harness.database);
        return rows.length === 2 && rows.every((row) => row.status === 'succeeded') ? true : null;
      }, 'n03 both runs succeeded');
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('recovers a waiting run whose wake requeue update fails, without an unhandled rejection', async () => {
    const errors: string[] = [];
    const harness = await createHarness({
      logger: {
        error: (...args: unknown[]) => {
          errors.push(args.map((arg) => String(arg)).join(' '));
        },
      },
    });
    let releaseSlow!: () => void;
    let constrained = false;
    try {
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      harness.runtime.defineFunction(
        { id: 'n06-fn', triggers: [{ event: 'test/n06-start' }] },
        async ({ step }) => {
          const slow = step.run('slow', async () => {
            await slowGate;
            return 'slow-done';
          });
          const matched = await step.waitForEvent('wait', { event: 'test/n06-wake', timeout: '7d' });
          await slow;
          return { matched: matched !== null };
        },
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/n06-start', data: {} });
      const waitingRun = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'n06-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'n06 run waiting');

      // A transient SQL failure on the wake requeue: the row cannot transition to pending.
      await harness.database.db.execute(
        sql.raw(
          `ALTER TABLE workflow_runs ADD CONSTRAINT n06_requeue_fail CHECK (NOT (id = '${waitingRun.id}' AND status = 'pending'))`,
        ),
      );
      constrained = true;
      await harness.runtime.send({ name: 'test/n06-wake', data: {} });
      // Let the slow step finish first: the requeue UPDATE runs only after the drain, and the
      // CHECK constraint must still be present when it fails.
      releaseSlow();
      await waitFor(async () => {
        return errors.some((line) => line.includes('failed to requeue run')) ? true : null;
      }, 'requeue failure logged');
      const stillWaiting = await runRows(harness.database, eq(workflowRuns.functionId, 'n06-fn'));
      expect(stillWaiting[0]?.status).toBe('waiting');

      await harness.database.db.execute(
        sql.raw('ALTER TABLE workflow_runs DROP CONSTRAINT n06_requeue_fail'),
      );
      constrained = false;
      const finished = await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'n06-fn'));
        return rows[0]?.status === 'succeeded' ? rows[0] : null;
      }, 'n06 recovered on a later tick');
      expect(finished.output).toEqual({ matched: true });
    } finally {
      releaseSlow();
      if (constrained) {
        await harness.database.db
          .execute(sql.raw('ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS n06_requeue_fail'))
          .catch(() => undefined);
      }
      await harness.close();
    }
  }, 30_000);


  it('drains a delayed-scan cancellation when a later due event fails (tick)', async () => {
    const cancels: LocalWorkflowCancelContext[] = [];
    const harness = await createHarness({
      onCancel: (context) => {
        cancels.push(context);
      },
    });
    try {
      harness.runtime.defineFunction(
        {
          id: 'n08-cancel-fn',
          triggers: [{ event: 'test/n08-start' }],
          cancelOn: [{ event: 'test/n08-cancel', if: 'async.data.runId == event.data.runId' }],
        },
        async ({ step }) => {
          await step.waitForEvent('wait', { event: 'test/n08-never', timeout: '7d' });
          return 'never';
        },
      );
      harness.runtime.defineFunction(
        { id: 'n08-boom-fn', triggers: [{ event: RUN_REQUESTED_EVENT }] },
        async () => 'unreachable',
      );
      await harness.runtime.start();
      await harness.runtime.send({ name: 'test/n08-start', data: { runId: 'n08-run' } });
      await waitFor(async () => {
        const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'n08-cancel-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'n08 run waiting');
      const now = Date.now();
      // The second row's jsonb `null` makes its workflow-run insert fail after the first
      // event's cancellation has already committed in its own transaction.
      await harness.database.db.execute(
        sql.raw(
          `INSERT INTO workflow_events (id, name, data, ts, dedupe_key) VALUES ` +
            `('n08-cancel-event', 'test/n08-cancel', '{"runId":"n08-run"}'::jsonb, ${String(now)}, 'n08-cancel-event'), ` +
            `('n08-boom-event', '${RUN_REQUESTED_EVENT}', 'null'::jsonb, ${String(now + 1)}, 'n08-boom-event')`,
        ),
      );
      await waitFor(async () => (cancels.length === 1 ? true : null), 'n08 cancellation drained');
      const rows = await runRows(harness.database, eq(workflowRuns.functionId, 'n08-cancel-fn'));
      expect(rows[0]?.status).toBe('cancelled');
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('drains a delayed-scan cancellation when a later due event fails (start)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'local-workflow-n08-'));
    cleanupDirs.push(dir);
    const first = await createHarness({}, dir);
    try {
      first.runtime.defineFunction(
        {
          id: 'n08-cancel-fn',
          triggers: [{ event: 'test/n08-start' }],
          cancelOn: [{ event: 'test/n08-cancel', if: 'async.data.runId == event.data.runId' }],
        },
        async ({ step }) => {
          await step.waitForEvent('wait', { event: 'test/n08-never', timeout: '7d' });
          return 'never';
        },
      );
      await first.runtime.start();
      await first.runtime.send({ name: 'test/n08-start', data: { runId: 'n08-run' } });
      await waitFor(async () => {
        const rows = await runRows(first.database, eq(workflowRuns.functionId, 'n08-cancel-fn'));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'n08 start run waiting');
    } finally {
      await first.close();
    }

    const cancels: LocalWorkflowCancelContext[] = [];
    const second = await createHarness(
      {
        onCancel: (context) => {
          cancels.push(context);
        },
      },
      dir,
    );
    try {
      second.runtime.defineFunction(
        {
          id: 'n08-cancel-fn',
          triggers: [{ event: 'test/n08-start' }],
          cancelOn: [{ event: 'test/n08-cancel', if: 'async.data.runId == event.data.runId' }],
        },
        async ({ step }) => {
          await step.waitForEvent('wait', { event: 'test/n08-never', timeout: '7d' });
          return 'never';
        },
      );
      second.runtime.defineFunction(
        { id: 'n08-boom-fn', triggers: [{ event: RUN_REQUESTED_EVENT }] },
        async () => 'unreachable',
      );
      const now = Date.now();
      await second.database.db.execute(
        sql.raw(
          `INSERT INTO workflow_events (id, name, data, ts, dedupe_key) VALUES ` +
            `('n08-start-cancel-event', 'test/n08-cancel', '{"runId":"n08-run"}'::jsonb, ${String(now)}, 'n08-start-cancel-event'), ` +
            `('n08-start-boom-event', '${RUN_REQUESTED_EVENT}', 'null'::jsonb, ${String(now + 1)}, 'n08-start-boom-event')`,
        ),
      );
      await expect(second.runtime.start()).rejects.toThrow(/null value|not-null|Failed query/u);
      await waitFor(async () => (cancels.length === 1 ? true : null), 'n08 start cancellation drained');
      const rows = await runRows(second.database, eq(workflowRuns.functionId, 'n08-cancel-fn'));
      expect(rows[0]?.status).toBe('cancelled');
    } finally {
      await second.close();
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
let stuckStepRunning = false;
runtime.defineFunction(
  { id: 'stuck-fn', triggers: [{ event: 'test/stuck' }] },
  async ({ step }) => {
    const value = await step.run('stuck-step', async () => {
      appendFileSync(counterFile, mode === 'prime' ? 'stuck-started\\n' : 'stuck-resumed\\n');
      if (mode === 'prime') {
        stuckStepRunning = true;
        await new Promise(() => {});
      }
      return 'recovered';
    });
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
  const residualNow = Date.now();
  // Seed residual state only after start() ran, so the first process cannot have repaired it.
  await db.insert(workflowRuns).values({
    id: 'wf-aborted',
    functionId: 'approval-fn',
    triggerEventId: 'seed-aborted-event',
    triggerEventName: 'secondloop/run.requested',
    eventData: { runId: 'aborted-run' },
    status: 'waiting',
    attempts: 0,
    maxRetries: 2,
    nextRunAt: new Date(residualNow),
    createdAt: new Date(residualNow),
    updatedAt: new Date(residualNow),
  });
  await db.insert(workflowWaits).values({
    runId: 'wf-aborted',
    stepId: 'approval',
    eventName: 'secondloop/approval.submitted',
    expiresAt: new Date(residualNow + 600_000),
    status: 'waiting',
    createdAt: new Date(residualNow),
  });
  await db.insert(skillEvolutionAbsorbPool).values({
    runId: 'approval-run',
    nodeId: 'node-1',
    itemKey: '',
    attempt: 1,
    status: 'absorbing',
    fingerprint: 'fp-1',
    createdAt: new Date(residualNow),
    updatedAt: new Date(residualNow),
  });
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
    const stuck = (await db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-stuck')))[0];
    return stuck?.status === 'running' && stuck.leaseOwner !== null && stuckStepRunning;
  }, 'prime state');
  const waitingRun = (await db.select().from(workflowRuns).where(eq(workflowRuns.functionId, 'approval-fn'))).find(
    (row) => row.status === 'waiting',
  );
  const stuck = (await db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-stuck')))[0];
  const waitingWaits = await db
    .select()
    .from(workflowWaits)
    .where(and(eq(workflowWaits.runId, waitingRun.id), eq(workflowWaits.status, 'waiting')));
  const residualAbortedWorkflow = (await db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wf-aborted')))[0];
  const residualAbortedWait = (await db.select().from(workflowWaits).where(eq(workflowWaits.runId, 'wf-aborted')))[0];
  const residualAbsorb = (await db.select().from(skillEvolutionAbsorbPool))[0];
  console.log('READY:' + JSON.stringify({
    stuckStatus: stuck?.status,
    stuckAttempts: stuck?.attempts,
    stuckLeaseOwner: stuck?.leaseOwner ?? null,
    approvalStatus: waitingRun?.status,
    approvalWaitCount: waitingWaits.length,
    abortedWorkflowStatus: residualAbortedWorkflow?.status,
    abortedWaitStatus: residualAbortedWait?.status,
    absorbStatus: residualAbsorb?.status,
  }));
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
    stuckAttempts: stuckRun?.attempts,
    stuckLeaseOwner: stuckRun?.leaseOwner ?? null,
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
        status: 'pending',
        attempts: 0,
        maxRetries: 2,
        nextRunAt: new Date(now),
        leaseOwner: null,
        leaseExpiresAt: null,
        createdAt: new Date(now),
        updatedAt: new Date(now),
      },
    ]);
    await database.close();

    function spawnChild(mode: 'prime' | 'resume'): {
      child: ReturnType<typeof spawn>;
      output: () => string;
      errors: () => string;
      closed: Promise<void>;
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
      let closedResolve!: () => void;
      let closedReject!: (error: Error) => void;
      const closed = new Promise<void>((resolve, reject) => {
        closedResolve = resolve;
        closedReject = reject;
        child.once('close', () => resolve());
        child.once('error', (error) => reject(error));
      });
      // Keep an unobserved close rejection from surfacing while the child is still being awaited.
      closed.catch(() => undefined);
      void closedResolve;
      void closedReject;
      return { child, output: () => stdout, errors: () => stderr, closed };
    }

    async function waitChild(
      handle: ReturnType<typeof spawnChild>,
      pattern: RegExp,
      label: string,
    ): Promise<string> {
      const started = Date.now();
      let hasClosed = false;
      void handle.closed.then(() => {
        hasClosed = true;
      }, () => {
        hasClosed = true;
      });
      for (;;) {
        const match = pattern.exec(handle.output());
        if (match !== null) return match[0];
        if (hasClosed) {
          throw new Error(
            `child closed before ${label} (code ${String(handle.child.exitCode)}, signal ${String(handle.child.signalCode)}): ${handle.errors()}`,
          );
        }
        if (Date.now() - started > 20_000) {
          throw new Error(`child timed out waiting for ${label}: ${handle.errors()}`);
        }
        await delay(20);
      }
    }

    async function waitClosed(
      handle: ReturnType<typeof spawnChild>,
      label: string,
      timeoutMs = 10_000,
    ): Promise<void> {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          handle.closed,
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(
              () => reject(new Error(`${label} did not close within ${String(timeoutMs)}ms`)),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    }

    const first = spawnChild('prime');
    try {
      const readyLine = await waitChild(first, /READY:(\{.*\})/u, 'prime READY');
      const jsonStart = readyLine.indexOf('{');
      const readyState = JSON.parse(readyLine.slice(jsonStart)) as Record<string, unknown>;
      expect(readyState.stuckStatus).toBe('running');
      expect(readyState.stuckAttempts).toBe(0);
      expect(typeof readyState.stuckLeaseOwner).toBe('string');
      expect(readyState.approvalStatus).toBe('waiting');
      expect(readyState.approvalWaitCount).toBe(1);
      expect(readyState.abortedWorkflowStatus).toBe('waiting');
      expect(readyState.abortedWaitStatus).toBe('waiting');
      expect(readyState.absorbStatus).toBe('absorbing');
    } catch (error) {
      first.child.kill('SIGKILL');
      await waitClosed(first, 'prime child after READY failure').catch(() => undefined);
      throw error;
    }
    expect(first.child.kill('SIGKILL')).toBe(true);
    await waitClosed(first, 'prime child');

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
      expect(result.stuckAttempts).toBe(1);
      expect(result.stuckLeaseOwner).toBeNull();
      expect(result.abortedWorkflowStatus).toBe('cancelled');
      expect(result.abortedCancelReason).toBe('run_already_terminal');
      expect(result.abortedWaitStatus).toBe('cancelled');
      expect(result.abortedBusinessStatus).toBe('aborted');
      expect(result.absorbStatus).toBe('pending');
      expect(result.approvalStepIds).toEqual(['step1', 'step2']);
      await waitChild(second, /EXIT/u, 'resume EXIT');
      await waitClosed(second, 'resume child');
      expect(existsSync(counterFile)).toBe(true);
      const lines = readFileSync(counterFile, 'utf8').trim().split('\n');
      expect(lines.filter((line) => line === 'step1')).toHaveLength(1);
      expect(lines.filter((line) => line === 'step2')).toHaveLength(1);
      expect(lines.filter((line) => line === 'stuck-started')).toHaveLength(1);
      expect(lines.filter((line) => line === 'stuck-resumed')).toHaveLength(1);
    } finally {
      if (second.child.exitCode === null) {
        second.child.kill('SIGKILL');
        await waitClosed(second, 'resume child cleanup').catch(() => undefined);
      }
    }
  }, 60_000);
});
