import type { DispatchSkillJobResult, SandboxPort } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { makeDispatchSkillJobParams } from './fixtures.js';
import { uniqueId } from './support.js';

/**
 * The port contract deliberately leaves "what happens when you abort an unknown
 * job" to the adapter's documentation, because container runtimes disagree:
 * Docker's `kill` on a gone container is a no-op, while E2B throws `not found`.
 *
 * The suite still has to pin down exactly one behaviour per adapter, so the
 * caller declares it. There is deliberately no default: an adapter author has to
 * choose, and a single adapter can never satisfy both branches.
 */
export type UnknownJobBehavior = 'noop' | 'throw';

export interface SandboxPortContractOptions {
  unknownJobBehavior: UnknownJobBehavior;
  /** Kills anything a test left running. Called after every test. */
  cleanup?: () => Promise<void>;
}

export function describeSandboxPortContract(
  name: string,
  factory: () => SandboxPort | Promise<SandboxPort>,
  options: SandboxPortContractOptions,
): void {
  const { unknownJobBehavior, cleanup } = options;

  describe(`SandboxPort contract (${name})`, () => {
    it('dispatchSkillJob returns a non-empty jobId', async () => {
      const sandbox = await factory();
      try {
        const runId = uniqueId('run');
        const result: DispatchSkillJobResult = await sandbox.dispatchSkillJob(
          makeDispatchSkillJobParams({ runId, nodeId: 'node-a' }),
        );

        expect(typeof result.jobId).toBe('string');
        expect(result.jobId.length).toBeGreaterThan(0);
      } finally {
        await cleanup?.();
      }
    });

    it('dispatchSkillJob returns a distinct jobId for each dispatch', async () => {
      const sandbox = await factory();
      try {
        const runId = uniqueId('run');
        const first = await sandbox.dispatchSkillJob(
          makeDispatchSkillJobParams({ runId, nodeId: 'node-a' }),
        );
        const second = await sandbox.dispatchSkillJob(
          makeDispatchSkillJobParams({ runId, nodeId: 'node-b' }),
        );

        expect(first.jobId).not.toBe(second.jobId);
      } finally {
        await cleanup?.();
      }
    });

    it('steerRunningJob resolves for a live job', async () => {
      const sandbox = await factory();
      try {
        const { jobId } = await sandbox.dispatchSkillJob(
          makeDispatchSkillJobParams({ runId: uniqueId('run') }),
        );
        await expect(sandbox.steerRunningJob(jobId, 'tighten the ending')).resolves.toBeUndefined();
      } finally {
        await cleanup?.();
      }
    });

    it('abortJob resolves for a live job', async () => {
      const sandbox = await factory();
      try {
        const { jobId } = await sandbox.dispatchSkillJob(
          makeDispatchSkillJobParams({ runId: uniqueId('run') }),
        );
        await expect(sandbox.abortJob(jobId)).resolves.toBeUndefined();
      } finally {
        await cleanup?.();
      }
    });

    it('killJob resolves for a live job', async () => {
      const sandbox = await factory();
      try {
        const { jobId } = await sandbox.dispatchSkillJob(
          makeDispatchSkillJobParams({ runId: uniqueId('run') }),
        );
        await expect(sandbox.killJob(jobId)).resolves.toBeUndefined();
      } finally {
        await cleanup?.();
      }
    });

    it(`abortJob on an unknown jobId behaves as declared (${unknownJobBehavior})`, async () => {
      const sandbox = await factory();
      const call = sandbox.abortJob(uniqueId('job-missing'));

      if (unknownJobBehavior === 'noop') {
        // Idempotent cleanup: retrying an abort after the job is already gone is safe.
        await expect(call).resolves.toBeUndefined();
      } else {
        await expect(call).rejects.toThrow();
      }
    });

    it(`killJob on an unknown jobId behaves as declared (${unknownJobBehavior})`, async () => {
      const sandbox = await factory();
      const call = sandbox.killJob(uniqueId('job-missing'));

      if (unknownJobBehavior === 'noop') {
        await expect(call).resolves.toBeUndefined();
      } else {
        await expect(call).rejects.toThrow();
      }
    });

    it(`a second killJob on the same job behaves as declared (${unknownJobBehavior})`, async () => {
      const sandbox = await factory();
      try {
        const { jobId } = await sandbox.dispatchSkillJob(
          makeDispatchSkillJobParams({ runId: uniqueId('run') }),
        );
        await sandbox.killJob(jobId);
        // After the first kill the job is gone, so this is the unknown-job path again.
        const secondKill = sandbox.killJob(jobId);
        if (unknownJobBehavior === 'noop') {
          await expect(secondKill).resolves.toBeUndefined();
        } else {
          await expect(secondKill).rejects.toThrow();
        }
      } finally {
        await cleanup?.();
      }
    });
  });
}
