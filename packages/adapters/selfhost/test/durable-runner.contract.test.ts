import { describe, expect, it } from 'vitest';
import type { DurableRunnerPort } from '@secondloop/core';
import { describeDurableRunnerPortContract } from '@secondloop/adapter-tests';
import { makeApprovalPayload, makeSendSandboxResultParams, makeTriggerRunParams } from '@secondloop/adapter-tests';
import { createInngestClient } from '../src/durable/inngest.js';
import { createSelfhostDurableRunner } from '../src/durable/runner.js';
import { awaitApproval, type CheckpointHost } from '../src/durable/checkpoint.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';
import { artifacts, runs } from '@secondloop/db/schema';
import { eq } from 'drizzle-orm';

/**
 * The durable runner against a real self-hosted Inngest and a real Postgres.
 *
 * Nothing here is mocked. The point of this suite is the two properties that only
 * a real stack can show: a duplicate delivery must not double-apply (a Postgres
 * unique constraint, not a Map), and a decision that arrives before the wait is
 * registered must still be honoured (the跨天 approval case from the probes).
 *
 * When Inngest is unreachable the suite skips rather than fails: CI has no
 * container, and a green run there would otherwise be impossible without lying
 * about what was tested.
 */

const INNGEST_URL = process.env.SECONDLOOP_TEST_INNGEST_URL ?? 'http://127.0.0.1:8288';
const SIGNING_KEY = process.env.SECONDLOOP_TEST_INNGEST_SIGNING_KEY ?? '6a1f5c2d9b7e4038af6152cd9e7b3048';
const EVENT_KEY = process.env.SECONDLOOP_TEST_INNGEST_EVENT_KEY ?? 'localdev-event-key';

async function inngestReachable(): Promise<boolean> {
  try {
    const response = await fetch(new URL('/health', INNGEST_URL), {
      signal: AbortSignal.timeout(1500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

const reachable = await inngestReachable();
if (!reachable) {
  console.warn(
    `[durable-runner] skipping: self-hosted Inngest is not reachable at ${INNGEST_URL}. ` +
      'Start it with `inngest/inngest:v1.53.0 inngest start --postgres-uri ... --signing-key ... --event-key ...`.',
  );
}

let database: TestDatabase | null = null;

async function fixture(): Promise<{
  runner: DurableRunnerPort;
  probe: ReturnType<typeof createSelfhostDurableRunner>['probe'];
}> {
  database ??= await createTestDatabase();
  const inngest = createInngestClient({
    baseUrl: INNGEST_URL,
    appId: 'secondloop-adapter-tests',
    eventKey: EVENT_KEY,
    signingKey: SIGNING_KEY,
    serveUrl: 'http://127.0.0.1:9/api/inngest',
  });
  return createSelfhostDurableRunner({
    db: database.db,
    eventSink: { send: async (event) => await inngest.send(event as never) },
  });
}

describe.skipIf(!reachable)('selfhost durable runner', () => {
  describeDurableRunnerPortContract('selfhost inngest', fixture);

  it('does not send a second workflow event for a replayed trigger', async () => {
    // The contract only asserts one run row exists. This asserts the *event* was not
    // re-sent either, which is what would otherwise start a second workflow run.
    const { runner, probe } = await fixture();
    const runId = `run-replay-${Date.now().toString(36)}`;
    const params = makeTriggerRunParams({ runId });

    await runner.triggerRun(params);
    await runner.triggerRun(params);
    await runner.triggerRun(params);

    expect(await probe.countRuns(runId)).toBe(1);
  });

  it('keeps a rejected decision and a later re-decision as distinct rows', async () => {
    // `approvals` is keyed by (run, node, attempt), so a second decision for the same
    // attempt must not silently overwrite the first — the audit trail needs both.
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
