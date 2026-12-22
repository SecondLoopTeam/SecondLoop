import { describe, expect, it, vi } from 'vitest';
import type { BlackboardSnapshot, GraphIR, TriggerRunParams } from '@secondloop/core';
import type { Inngest } from 'inngest';
import type { RepositoryDb } from '@secondloop/db';
import { createSelfhostDurableRunner } from './runner.js';
import { RUN_REQUESTED_EVENT } from './inngest.js';
import { clearRunSecrets, registerRunSecret } from '../secret-registry.js';

/**
 * What `triggerRun` carries into the event payload.
 *
 * `scope`, `revisionInstruction` and `humanRelay` describe this one delivery and never change
 * after it, so they travel on the event rather than in a run column: Inngest replays the same
 * payload into every step, which is exactly as stable as a frozen column but needs no
 * migration. The run *row*, by contrast, must not learn about them.
 */

const graph: GraphIR = {
  graphId: 'g-1',
  version: 1,
  blackboardSchemaVersion: 1,
  nodes: [],
  edges: [],
};

const blackboard: BlackboardSnapshot = {
  version: 1,
  contentHash: 'h',
  entries: {},
  assetUris: {},
};

function harness() {
  const insertedValues: Array<Record<string, unknown>> = [];
  const send = vi.fn(async (_event: { name: string; data: Record<string, unknown> }) => ({
    ids: ['evt'],
  }));

  const insertChain = {
    values: (values: Record<string, unknown>) => {
      insertedValues.push(values);
      return {
        onConflictDoNothing: () => ({
          returning: async () => [{ id: values['id'] as string }],
        }),
      };
    },
  };
  const db = { insert: () => insertChain } as unknown as RepositoryDb;
  const inngest = { send } as unknown as Inngest;

  return {
    runner: createSelfhostDurableRunner({ db, inngest }).runner,
    insertedValues,
    send,
  };
}

function baseParams(overrides: Partial<TriggerRunParams> = {}): TriggerRunParams {
  return {
    runId: 'run-new',
    graphSnapshot: graph,
    blackboardSnapshot: blackboard,
    ...overrides,
  };
}

describe('SelfhostDurableRunner.triggerRun', () => {
  it('sends revisionInstruction and humanRelay on the event, not the run row', async () => {
    const { runner, insertedValues, send } = harness();

    const humanRelay = {
      nodeId: 'a-draft',
      artifact: {
        artifactId: 'relay-1',
        runId: 'run-new',
        nodeId: 'a-draft',
        attempt: 1,
        inputHash: 'relay:run-new:a-draft:1',
        type: 'markdown' as const,
        summary: 'operator supplied',
        storageUri: 'sl://local/sub.md',
        sizeBytes: 42,
        origin: 'human_relay' as const,
      },
    };

    await runner.triggerRun(
      baseParams({
        startNodeIds: ['s-draft'],
        scope: 'downstream',
        baseRunId: 'run-old',
        revisionInstruction: 'make it warmer',
        humanRelay,
      }),
    );

    expect(send).toHaveBeenCalledTimes(1);
    const event = send.mock.calls[0]![0];
    expect(event.name).toBe(RUN_REQUESTED_EVENT);
    expect(event.data['revisionInstruction']).toBe('make it warmer');
    expect(event.data['humanRelay']).toEqual(humanRelay);
    expect(event.data['scope']).toBe('downstream');
    expect(event.data['baseRunId']).toBe('run-old');

    // The row holds none of the three: they are per-delivery, event-only facts.
    expect(insertedValues).toHaveLength(1);
    const row = insertedValues[0]!;
    expect(row).not.toHaveProperty('revisionInstruction');
    expect(row).not.toHaveProperty('humanRelay');
    expect(row).not.toHaveProperty('scope');
  });

  it('sends forceExecuteNodeIds on the event, not the run row', async () => {
    const { runner, insertedValues, send } = harness();

    await runner.triggerRun(baseParams({ forceExecuteNodeIds: ['s-target'] }));

    const event = send.mock.calls[0]![0];
    expect(event.data['forceExecuteNodeIds']).toEqual(['s-target']);
    expect(insertedValues).toHaveLength(1);
    expect(insertedValues[0]).not.toHaveProperty('forceExecuteNodeIds');
  });

  it('omits the optional fields from the payload when they are absent', async () => {
    const { runner, send } = harness();

    await runner.triggerRun(baseParams());

    const event = send.mock.calls[0]![0];
    expect(event.data).not.toHaveProperty('revisionInstruction');
    expect(event.data).not.toHaveProperty('humanRelay');
    expect(event.data).not.toHaveProperty('scope');
    expect(event.data).not.toHaveProperty('forceExecuteNodeIds');
  });
});

/**
 * `sandbox_results` is a read surface for the run view, and the durable `secondloop/sandbox.result`
 * event is read by the run function. Both carry the container's error text and each artifact's
 * summary, so a decrypted shared-parameter secret echoed there must be redacted at ingress
 * (Issue #33 WP5) — while an ordinary error passes through untouched.
 */
describe('SelfhostDurableRunner.sendSandboxResult secret scrubbing (Issue #33 WP5)', () => {
  const SECRET = '{{SECRET_ffqkmwpd}}';

  it('scrubs a registered secret from the stored error, artifact summary and event', async () => {
    const { runner, insertedValues, send } = harness();
    const runId = 'run-scrub-sandbox';
    registerRunSecret(runId, SECRET);
    try {
      await runner.sendSandboxResult({
        runId,
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: 'idem-scrub',
        status: 'failed',
        error: `container failed with ${SECRET}`,
        artifacts: [
          {
            artifactId: 'a-1',
            runId,
            nodeId: 'node-a',
            attempt: 1,
            inputHash: 'h',
            type: 'markdown',
            summary: `output echoed ${SECRET}`,
            storageUri: 'sl://local/x.md',
            sizeBytes: 1,
          },
        ],
      });

      const row = insertedValues[0]!;
      expect(JSON.stringify(row['error'])).toContain('***');
      expect(JSON.stringify(row['error'])).not.toContain(SECRET);
      expect(JSON.stringify(row['artifacts'])).not.toContain(SECRET);

      const event = send.mock.calls[0]![0];
      expect(JSON.stringify(event.data)).toContain('***');
      expect(JSON.stringify(event.data)).not.toContain(SECRET);
    } finally {
      clearRunSecrets(runId);
    }
  });

  it('leaves an ordinary error untouched', async () => {
    const { runner, insertedValues } = harness();
    await runner.sendSandboxResult({
      runId: 'run-plain-sandbox',
      nodeId: 'node-a',
      attempt: 1,
      idempotencyKey: 'idem-plain',
      status: 'failed',
      error: 'timed out while rendering the cover',
    });
    expect(insertedValues[0]!['error']).toBe('timed out while rendering the cover');
  });
});

/**
 * Issue #42: the container's compact process summary must land verbatim on
 * `sandbox_results.process_summary`; callbacks without one store NULL rather than undefined.
 */
describe('SelfhostDurableRunner.sendSandboxResult processSummary (Issue #42)', () => {
  it('persists processSummary on the sandbox_results row', async () => {
    const { runner, insertedValues } = harness();
    const processSummary = {
      version: 1 as const,
      steps: [
        { kind: 'script' as const, name: 'collect.py', ok: true, inputShape: '{url:string}' },
        { kind: 'tool' as const, name: 'read_file', ok: false, error: 'ENOENT' },
      ],
      retries: 1,
      outputStructure: { items: 'string[]' },
      repeatedMechanicalOpsHint: true,
    };

    await runner.sendSandboxResult({
      runId: 'run-summary',
      nodeId: 'node-a',
      attempt: 1,
      idempotencyKey: 'idem-summary',
      status: 'succeeded',
      processSummary,
    });

    expect(insertedValues[0]!['processSummary']).toEqual(processSummary);
  });

  it('scrubs registered secrets from processSummary before storing (P0-2)', async () => {
    const { runner, insertedValues } = harness();
    const runId = 'run-summary-secret';
    const SECRET = 'vault-secret-value-42';
    registerRunSecret(runId, SECRET);
    try {
      await runner.sendSandboxResult({
        runId,
        nodeId: 'node-a',
        attempt: 1,
        idempotencyKey: 'idem-summary-secret',
        status: 'failed',
        processSummary: {
          version: 1,
          steps: [
            {
              kind: 'tool',
              name: 'read_file',
              ok: false,
              error: `failed with ${SECRET}`,
              inputShape: '{token:string}',
              resultShape: `value:${SECRET}`,
            },
          ],
          outputStructure: {
            nested: `echoed ${SECRET}`,
            items: ['kept', SECRET],
          },
          repeatedMechanicalOpsHint: true,
        },
      });

      const stored = insertedValues[0]!['processSummary'] as {
        steps: { error?: string; inputShape?: string; resultShape?: string }[];
        outputStructure: unknown;
      };
      expect(JSON.stringify(stored)).not.toContain(SECRET);
      expect(stored.steps[0]?.error).toContain('***');
      expect(stored.steps[0]?.resultShape).not.toContain(SECRET);
      // Shape strings are structural and must not be corrupted by credential patterns.
      expect(stored.steps[0]?.inputShape).toBe('{token:string}');
      expect(JSON.stringify(stored.outputStructure)).toContain('***');
    } finally {
      clearRunSecrets(runId);
    }
  });

  it('stores null when the callback carried no processSummary', async () => {
    const { runner, insertedValues } = harness();
    await runner.sendSandboxResult({
      runId: 'run-no-summary',
      nodeId: 'node-a',
      attempt: 1,
      idempotencyKey: 'idem-no-summary',
      status: 'succeeded',
    });
    expect(insertedValues[0]!['processSummary']).toBeNull();
  });
});
