import type { DurableRunnerPort } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import {
  makeApprovalPayload,
  makeBlackboardSnapshot,
  makeGraphIR,
  makeSendSandboxResultParams,
  makeTriggerRunParams,
} from './fixtures.js';
import { uniqueId } from './support.js';

/**
 * Idempotency is only observable through the state the runner writes. The port
 * exposes no read side, so the adapter's harness supplies these probes.
 */
export interface DurableRunnerProbe {
  /** How many run rows/executions exist for this runId. Must stay at 1. */
  countRuns(runId: string): Promise<number>;
  /** How many times a sandbox result for (runId, nodeId, attempt) was applied. */
  countSandboxResultApplications(runId: string, nodeId: string, attempt: number): Promise<number>;
  /** How many times a human signal for (runId, nodeId, attempt) was applied. */
  countHumanSignals(runId: string, nodeId: string, attempt: number): Promise<number>;
}

export interface DurableRunnerPortFixture {
  runner: DurableRunnerPort;
  probe: DurableRunnerProbe;
}

export function describeDurableRunnerPortContract(
  name: string,
  factory: () => DurableRunnerPortFixture | Promise<DurableRunnerPortFixture>,
): void {
  describe(`DurableRunnerPort contract (${name})`, () => {
    it('triggerRun creates exactly one run for a runId', async () => {
      const { runner, probe } = await factory();
      const runId = uniqueId('run');

      await runner.triggerRun(makeTriggerRunParams({ runId }));

      expect(await probe.countRuns(runId)).toBe(1);
    });

    it('triggerRun is idempotent for a repeated runId', async () => {
      const { runner, probe } = await factory();
      const runId = uniqueId('run');
      const params = makeTriggerRunParams({ runId });

      await runner.triggerRun(params);
      await runner.triggerRun(params);
      await runner.triggerRun(params);

      expect(await probe.countRuns(runId)).toBe(1);
    });

    it('triggerRun is idempotent even under concurrent duplicate delivery', async () => {
      const { runner, probe } = await factory();
      const runId = uniqueId('run');
      const params = makeTriggerRunParams({ runId });

      await Promise.all([
        runner.triggerRun(params),
        runner.triggerRun(params),
        runner.triggerRun(params),
      ]);

      expect(await probe.countRuns(runId)).toBe(1);
    });

    it('triggerRun keeps distinct runIds distinct', async () => {
      const { runner, probe } = await factory();
      const runA = uniqueId('run');
      const runB = uniqueId('run');

      await runner.triggerRun(makeTriggerRunParams({ runId: runA }));
      await runner.triggerRun(makeTriggerRunParams({ runId: runB }));

      expect(await probe.countRuns(runA)).toBe(1);
      expect(await probe.countRuns(runB)).toBe(1);
    });

    it('triggerRun accepts a graph and blackboard snapshot', async () => {
      const { runner, probe } = await factory();
      const runId = uniqueId('run');

      await expect(
        runner.triggerRun(
          makeTriggerRunParams({
            runId,
            graphSnapshot: makeGraphIR({ graphId: uniqueId('graph') }),
            blackboardSnapshot: makeBlackboardSnapshot({ entries: { topic: 'contract' } }),
            startNodeIds: ['node-b'],
          }),
        ),
      ).resolves.toBeUndefined();
      expect(await probe.countRuns(runId)).toBe(1);
    });

    it('triggerRun accepts forceExecuteNodeIds as an event-only field', async () => {
      const { runner, probe } = await factory();
      const runId = uniqueId('run');

      await expect(
        runner.triggerRun(makeTriggerRunParams({ runId, forceExecuteNodeIds: ['node-a'] })),
      ).resolves.toBeUndefined();
      expect(await probe.countRuns(runId)).toBe(1);
    });

    it('sendSandboxResult applies once for a repeated idempotencyKey', async () => {
      const { runner, probe } = await factory();
      const runId = uniqueId('run');
      const nodeId = 'node-a';
      await runner.triggerRun(makeTriggerRunParams({ runId }));
      const params = makeSendSandboxResultParams({
        runId,
        nodeId,
        attempt: 1,
        idempotencyKey: uniqueId('idem'),
      });

      await runner.sendSandboxResult(params);
      await runner.sendSandboxResult(params);
      await runner.sendSandboxResult(params);

      expect(await probe.countSandboxResultApplications(runId, nodeId, 1)).toBe(1);
    });

    it('sendSandboxResult applies once for concurrent duplicate deliveries', async () => {
      const { runner, probe } = await factory();
      const runId = uniqueId('run');
      const nodeId = 'node-a';
      await runner.triggerRun(makeTriggerRunParams({ runId }));
      const params = makeSendSandboxResultParams({
        runId,
        nodeId,
        attempt: 1,
        idempotencyKey: uniqueId('idem'),
      });

      await Promise.all([
        runner.sendSandboxResult(params),
        runner.sendSandboxResult(params),
        runner.sendSandboxResult(params),
      ]);

      expect(await probe.countSandboxResultApplications(runId, nodeId, 1)).toBe(1);
    });

    it('sendSandboxResult treats a different idempotencyKey as a new delivery', async () => {
      const { runner, probe } = await factory();
      const runId = uniqueId('run');
      const nodeId = 'node-a';
      await runner.triggerRun(makeTriggerRunParams({ runId }));

      await runner.sendSandboxResult(
        makeSendSandboxResultParams({ runId, nodeId, attempt: 1, idempotencyKey: uniqueId('idem') }),
      );
      await runner.sendSandboxResult(
        makeSendSandboxResultParams({ runId, nodeId, attempt: 2, idempotencyKey: uniqueId('idem') }),
      );

      expect(await probe.countSandboxResultApplications(runId, nodeId, 1)).toBe(1);
      expect(await probe.countSandboxResultApplications(runId, nodeId, 2)).toBe(1);
    });

    it('sendHumanSignal applies once for a repeated idempotencyKey', async () => {
      const { runner, probe } = await factory();
      const runId = uniqueId('run');
      const nodeId = 'node-a';
      await runner.triggerRun(makeTriggerRunParams({ runId }));
      const decision = makeApprovalPayload({ idempotencyKey: uniqueId('idem') });

      await runner.sendHumanSignal(runId, nodeId, 1, decision);
      await runner.sendHumanSignal(runId, nodeId, 1, decision);

      expect(await probe.countHumanSignals(runId, nodeId, 1)).toBe(1);
    });
  });
}
