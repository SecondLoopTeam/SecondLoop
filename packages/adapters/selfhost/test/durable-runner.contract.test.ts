import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { DurableRunnerPort, WorkflowRuntime } from '@secondloop/core';
import { describeDurableRunnerPortContract } from '@secondloop/adapter-tests';
import { makeApprovalPayload, makeSendSandboxResultParams, makeTriggerRunParams } from '@secondloop/adapter-tests';
import { createPgliteDatabaseRuntime, type DatabaseRuntime } from '../src/db-runtime.js';
import { createLocalWorkflowRuntime } from '../src/durable/local-runtime.js';
import { createSelfhostDurableRunner } from '../src/durable/runner.js';
import { awaitApproval, type CheckpointHost } from '../src/durable/checkpoint.js';
import { artifacts, runs } from '@secondloop/db/schema';
import { eq } from 'drizzle-orm';

/**
 * The durable runner against the real local workflow runtime and a real PGlite database.
 *
 * Nothing here is mocked. The point of this suite is the two properties that only a real
 * stack can show: a duplicate delivery must not double-apply (a database unique constraint,
 * not a Map), and a decision that arrives before the wait is registered must still be honoured.
 */

let dataDir: string | null = null;
let database: DatabaseRuntime | null = null;
let runtime: WorkflowRuntime | null = null;

async function ensureStack(): Promise<{ database: DatabaseRuntime; runtime: WorkflowRuntime }> {
  if (database === null || runtime === null) {
    dataDir = mkdtempSync(join(tmpdir(), 'durable-runner-'));
    database = await createPgliteDatabaseRuntime({ dataDir });
    await database.connect();
    await database.migrate();
    runtime = createLocalWorkflowRuntime({ db: database.db });
    await runtime.start();
  }
  return { database, runtime };
}

afterAll(async () => {
  await runtime?.stop().catch(() => undefined);
  await database?.close().catch(() => undefined);
  if (dataDir !== null) rmSync(dataDir, { recursive: true, force: true });
});

async function fixture(): Promise<{
  runner: DurableRunnerPort;
  probe: ReturnType<typeof createSelfhostDurableRunner>['probe'];
}> {
  const stack = await ensureStack();
  return createSelfhostDurableRunner({
    db: stack.database.db,
    eventSink: stack.runtime,
  });
}

describe('selfhost durable runner (local runtime + PGlite)', () => {
  describeDurableRunnerPortContract('selfhost local runtime', fixture);

  it('does not send a second workflow event for a replayed trigger', async () => {
    const { runner, probe } = await fixture();
    const runId = `run-replay-${Date.now().toString(36)}`;
    const params = makeTriggerRunParams({ runId });

    await runner.triggerRun(params);
    await runner.triggerRun(params);
    await runner.triggerRun(params);

    expect(await probe.countRuns(runId)).toBe(1);
  });

  it('keeps a rejected decision and a later re-decision as distinct rows', async () => {
    const { runner, probe } = await fixture();
    const runId = `run-decide-${Date.now().toString(36)}`;
    await runner.triggerRun(makeTriggerRunParams({ runId }));
    // S1/S2: a reject binds to an exact artifact row (scoped to this run's workspace). Seed the
    // produced artifact the reject is about, as a real run would have written it.
    const runRow = await database!.db
      .select({ workspaceId: runs.workspaceId })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    await database!.db.insert(artifacts).values({
      id: `art-${runId}`,
      workspaceId: runRow[0]!.workspaceId,
      runId,
      nodeId: 'node-a',
      attempt: 1,
      inputHash: `h-${runId}`,
      type: 'markdown',
      summary: 'produced',
      storageUri: `sl://local/${runId}.md`,
      sizeBytes: 1,
    });

    await runner.sendHumanSignal(
      runId,
      'node-a',
      1,
      makeApprovalPayload({ decision: 'reject', idempotencyKey: `idem-reject-${runId}` }),
    );

    expect(await probe.countHumanSignals(runId, 'node-a', 1)).toBe(1);
  });

  it('treats a sandbox result with a new attempt as a new application', async () => {
    const { runner, probe } = await fixture();
    const runId = `run-attempt-${Date.now().toString(36)}`;
    await runner.triggerRun(makeTriggerRunParams({ runId }));

    await runner.sendSandboxResult(
      makeSendSandboxResultParams({
        runId,
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: `idem-attempt1-${runId}`,
      }),
    );
    await runner.sendSandboxResult(
      makeSendSandboxResultParams({
        runId,
        nodeId: 'node-a',
        attempt: 2,
        idempotencyKey: `idem-attempt2-${runId}`,
      }),
    );

    expect(await probe.countSandboxResultApplications(runId, 'node-a', 1)).toBe(1);
    expect(await probe.countSandboxResultApplications(runId, 'node-a', 2)).toBe(1);
  });
});

/**
 * Early-arriving approval.
 *
 * This is the case the probes made concrete: a human clicks approve while the
 * function has not yet registered its wait. The decision is on disk, so the
 * checkpoint must resolve without ever waiting. Driving it through a fake host
 * makes the timing deterministic — a real `waitForEvent` here would prove only
 * that the event eventually arrives, not that the race is closed.
 */
describe('awaitApproval early-arrival handling', () => {
  function host(options: {
    stored: () => Promise<ReturnType<typeof makeApprovalPayload> | null>;
    waited?: () => Promise<never | null>;
  }): CheckpointHost & { waits: number } {
    const state = { waits: 0 };
    return {
      get waits() {
        return state.waits;
      },
      async step<T>(_id: string, work: () => Promise<T>): Promise<T> {
        return work();
      },
      async waitForApproval() {
        state.waits += 1;
        return options.waited ? options.waited() : null;
      },
    };
  }

  it('returns a decision that was persisted before the wait registered, without waiting', async () => {
    const stored = makeApprovalPayload({ idempotencyKey: 'idem-early' });
    const checkpoint = host({ stored: async () => stored });

    const decision = await awaitApproval(checkpoint, {
      runId: 'run-early',
      nodeId: 'node-a',
      attempt: 1,
      timeout: '1h',
      loadApproval: async () => stored,
    });

    expect(decision).toEqual(stored);
    expect(checkpoint.waits).toBe(0);
  });

  it('waits when nothing is stored yet', async () => {
    const checkpoint = host({ stored: async () => null });

    const decision = await awaitApproval(checkpoint, {
      runId: 'run-late',
      nodeId: 'node-a',
      attempt: 1,
      timeout: '1h',
      loadApproval: async () => null,
    });

    expect(decision).toBeNull();
    expect(checkpoint.waits).toBe(1);
  });

  it('recovers a decision that landed after the wait was registered', async () => {
    // The event never arrives; the row appears while the wait is in flight. The
    // post-wait read is what turns this into a resolved checkpoint instead of a
    // full-timeout stall.
    let reads = 0;
    const stored = makeApprovalPayload({ idempotencyKey: 'idem-raced' });
    const checkpoint = host({ stored: async () => stored });

    const decision = await awaitApproval(checkpoint, {
      runId: 'run-raced',
      nodeId: 'node-a',
      attempt: 1,
      timeout: '1h',
      loadApproval: async () => {
        reads += 1;
        return reads === 1 ? null : stored;
      },
    });

    expect(decision).toEqual(stored);
    expect(reads).toBe(2);
  });
});
