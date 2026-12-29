import { describe, expect, it, vi } from 'vitest';
import type { BlackboardSnapshot, GraphIR, TriggerRunParams } from '@secondloop/core';
import { makeGraphIR, makeStepNode } from '@secondloop/adapter-tests';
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
  const db = {
    insert: () => insertChain,
    // No existing rows in the event-payload suites; the idempotency pre-check finds nothing and
    // the insert proceeds exactly as before.
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [] as unknown[] }) }),
    }),
  } as unknown as RepositoryDb;
  return {
    runner: createSelfhostDurableRunner({
      db,
      eventSink: { send: async (event) => await send(event as never) },
    }).runner,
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

/**
 * Issue #64 (Ticket 3): the model snapshot is frozen in the same INSERT as the graph snapshot,
 * carries no credentials, and is reused unchanged by a resume or a rerun after settings move.
 */
describe('SelfhostDurableRunner.triggerRun model snapshot (Issue #64)', () => {
  interface CatalogModel {
    id: string;
    providerId: string;
    providerName: string;
    providerProtocol: 'openai' | 'anthropic' | 'gemini';
    modelKey: string;
    displayName: string;
    kind: 'llm' | 'image';
    enabled: boolean;
    capabilities: {
      vision: 'unknown';
      toolCall: boolean;
      reasoning: { supported: boolean; tiers: [] };
      inputModalities: ['text'];
      outputModalities: ['text'];
    };
    defaults: Record<string, never>;
    visionState: 'unknown';
  }

  const MOCK_API_KEY = 'sk-secret-should-not-leak';

  function makeModel(
    id: string,
    overrides: Partial<CatalogModel> = {},
  ): CatalogModel {
    return {
      id,
      providerId: 'provider-1',
      providerName: '主渠道',
      providerProtocol: 'openai',
      modelKey: `wire-${id}`,
      displayName: `模型 ${id}`,
      kind: 'llm',
      enabled: true,
      capabilities: {
        vision: 'unknown',
        toolCall: true,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
      defaults: {},
      visionState: 'unknown',
      ...overrides,
    };
  }

  function snapshotHarness(options: {
    graph: GraphIR;
    defaultLlm: string;
    failBuild?: boolean;
  }) {
    const rows = new Map<string, Record<string, unknown>>();
    const insertedValues: Array<Record<string, unknown>> = [];
    const rowsForStub = rows;
    const send = vi.fn(async (event: { id?: string; name: string; data: Record<string, unknown> }) => {
      if (typeof event.id === 'string') {
        rowsForStub.set(event.id, { id: event.id, dedupeKey: event.id });
      }
      return { ids: ['evt'] };
    });
    const models: CatalogModel[] = [
      makeModel('model-a', { providerName: '渠道 A' }),
      makeModel('model-b', { providerName: '渠道 B' }),
      makeModel('model-image', {
        kind: 'image',
        modelKey: 'wire-image',
        displayName: '生图模型',
        providerName: '渠道 A',
      }),
    ];
    let defaultLlm = options.defaultLlm;
    let failBuild = options.failBuild === true;
    const catalog = {
      async listModels() {
        if (failBuild) throw new Error('catalog unavailable');
        return models.map((model) => ({
          id: model.id,
          providerId: model.providerId,
          providerName: model.providerName,
          modelKey: model.modelKey,
          displayName: model.displayName,
          kind: model.kind,
          protocol: model.providerProtocol,
          protocolInherited: true,
          capabilities: model.capabilities,
          defaults: model.defaults,
          visionState: model.visionState,
          enabled: model.enabled,
          sortOrder: 0,
          source: 'db' as const,
          // Deliberate extra fields to prove the snapshot whitelist never copies them.
          apiKey: MOCK_API_KEY,
          baseUrl: 'https://secret.example/v1',
        }));
      },
      async listProviders() {
        return [
          {
            id: 'provider-1',
            name: '主渠道',
            protocol: 'openai' as const,
            baseUrl: 'https://secret.example/v1',
            hasApiKey: true,
            enabled: true,
            sortOrder: 0,
            source: 'db' as const,
            modelCounts: { llm: 2, image: 1, tts: 0, asr: 0, video: 0 },
            createdAt: '',
            updatedAt: '',
          },
        ];
      },
      async readDefaults() {
        return { llmModelId: defaultLlm, imageModelId: 'model-image' };
      },
      async ready(refs: string[]) {
        return refs.map((ref) => ({ ref, ok: true }));
      },
    } as unknown as NonNullable<Parameters<typeof createSelfhostDurableRunner>[0]['catalog']>;

    const insertChain = {
      values: (values: Record<string, unknown>) => {
        insertedValues.push(values);
        return {
          onConflictDoNothing: () => ({
            returning: async () => {
              const id = values['id'] as string;
              if (rows.has(id)) return [];
              rows.set(id, values);
              return [{ id }];
            },
          }),
        };
      },
    };
    function boundIdValues(node: unknown, out: string[] = []): string[] {
      if (Array.isArray(node)) {
        for (const entry of node) boundIdValues(entry, out);
        return out;
      }
      if (typeof node === 'object' && node !== null) {
        const chunks = (node as { queryChunks?: unknown }).queryChunks;
        if (chunks !== undefined) boundIdValues(chunks, out);
        const value = (node as { value?: unknown }).value;
        if (typeof value === 'string') out.push(value);
      }
      return out;
    }
    const db = {
      insert: () => insertChain,
      select: () => ({
        from: () => ({
          where: (condition: unknown) => ({
            limit: async () => {
              // Both the idempotency pre-check and the `baseRunId` inherit query filter on the
              // rows by their bound id values; matching them keeps the duplicate-trigger no-op
              // and the rerun inherit path honest without a real database.
              const ids = boundIdValues(condition);
              return [...rows.values()].filter((row) => ids.includes(row['id'] as string));
            },
          }),
        }),
      }),
    } as unknown as RepositoryDb;
    const runner = createSelfhostDurableRunner({
      db,
      eventSink: { send: async (event) => await send(event as never) },
      catalog,
    }).runner;

    return {
      runner,
      rows,
      insertedValues,
      send,
      setDefaultLlm: (id: string) => {
        defaultLlm = id;
      },
      setFailBuild: (value: boolean) => {
        failBuild = value;
      },
    };
  }

  const boundGraph: GraphIR = {
    ...makeGraphIR(),
    nodes: makeGraphIR().nodes.map((node) =>
      node.id === 'step-1'
        ? makeStepNode('step-1', {
            models: { llm: { modelId: 'model-a', source: 'user_selected' } },
          })
        : node,
    ),
  };

  it('writes graph_snapshot and model_snapshot in the same insert with no credentials', async () => {
    const h = snapshotHarness({ graph: boundGraph, defaultLlm: 'model-a' });
    await h.runner.triggerRun(
      baseParams({ runId: 'run-snapshot', graphSnapshot: boundGraph }),
    );

    expect(h.insertedValues).toHaveLength(1);
    const row = h.insertedValues[0]!;
    expect(row['graphSnapshot']).toBe(boundGraph);
    const snapshot = row['modelSnapshot'] as {
      version: number;
      resolvedAt: string;
      defaults: Record<string, string>;
      steps: Record<string, { llm?: Record<string, unknown> }>;
    };
    expect(snapshot.version).toBe(1);
    expect(snapshot.resolvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(snapshot.defaults).toEqual({ llm: 'model-a', image: 'model-image' });
    expect(snapshot.steps['step-1']?.llm).toMatchObject({
      modelId: 'model-a',
      displayName: '模型 model-a',
      providerName: '渠道 A',
    });
    // The persisted JSON contains no credential or endpoint, not even from extra mock fields.
    const json = JSON.stringify(snapshot);
    expect(json).not.toContain(MOCK_API_KEY);
    expect(json).not.toContain('secret.example');
    expect(json).not.toMatch(/apiKey|baseUrl|base_url|api_key/u);
  });

  it('freezes the graph snapshot\'s applied model override, never the saved binding', async () => {
    const h = snapshotHarness({ graph: boundGraph, defaultLlm: 'model-a' });
    // The route applies this run's overrides to the snapshot before triggering; the runner must
    // freeze exactly that graph and never re-resolve against the saved draft.
    const overrideGraph: GraphIR = {
      ...boundGraph,
      nodes: boundGraph.nodes.map((node) =>
        node.nodeType === 'step' && node.id === 'step-1'
          ? { ...node, models: { llm: { modelId: 'model-b', source: 'user_selected' } } }
          : node,
      ),
    };
    await h.runner.triggerRun(
      baseParams({ runId: 'run-override', graphSnapshot: overrideGraph }),
    );

    const snapshot = h.insertedValues[0]!['modelSnapshot'] as {
      steps: Record<string, { llm?: { modelId: string; providerName: string } }>;
    };
    expect(snapshot.steps['step-1']?.llm).toMatchObject({
      modelId: 'model-b',
      providerName: '渠道 B',
    });
    // The saved draft graph still carries its original binding.
    expect(boundGraph.nodes.find((node) => node.id === 'step-1')).toMatchObject({
      models: { llm: { modelId: 'model-a' } },
    });
  });

  it('freezes an image slot for a skill-derived generate_image step without a models.image binding', async () => {
    const h = snapshotHarness({ graph: boundGraph, defaultLlm: 'model-a' });
    await h.runner.triggerRun(
      baseParams({ runId: 'run-image', graphSnapshot: boundGraph, imageStepIds: ['step-1'] }),
    );
    const snapshot = h.insertedValues[0]!['modelSnapshot'] as {
      steps: Record<string, { image?: { modelId: string } }>;
    };
    expect(snapshot.steps['step-1']?.image).toMatchObject({ modelId: 'model-image' });
  });

  it('rolls back the run row entirely when snapshot building fails', async () => {
    const h = snapshotHarness({
      graph: boundGraph,
      defaultLlm: 'model-a',
      failBuild: true,
    });
    await expect(
      h.runner.triggerRun(baseParams({ runId: 'run-fail', graphSnapshot: boundGraph })),
    ).rejects.toThrow('catalog unavailable');
    expect(h.insertedValues).toEqual([]);
    expect(h.rows.has('run-fail')).toBe(false);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('reuses the frozen snapshot on resume after defaults change, and on a rerun', async () => {
    const h = snapshotHarness({ graph: boundGraph, defaultLlm: 'model-a' });
    const params = baseParams({ runId: 'run-resume', graphSnapshot: boundGraph });
    await h.runner.triggerRun(params);
    const original = h.rows.get('run-resume')!['modelSnapshot'];

    // Settings change after the run started / before it resumed.
    h.setDefaultLlm('model-b');
    await h.runner.triggerRun(params); // duplicate trigger = resume/replay of the same run
    expect(h.rows.get('run-resume')!['modelSnapshot']).toBe(original);
    expect(h.send).toHaveBeenCalledTimes(1);

    // A rerun (new run that continues baseRunId) inherits the same snapshot, not model-b.
    await h.runner.triggerRun(
      baseParams({
        runId: 'run-rerun',
        graphSnapshot: boundGraph,
        baseRunId: 'run-resume',
      }),
    );
    const rerunSnapshot = h.rows.get('run-rerun')!['modelSnapshot'] as {
      steps: Record<string, { llm?: { modelId: string } }>;
    };
    expect(rerunSnapshot.steps['step-1']?.llm?.modelId).toBe('model-a');
  });

  it('treats a duplicate trigger as a no-op before touching the catalogue (P2-4)', async () => {
    const h = snapshotHarness({ graph: boundGraph, defaultLlm: 'model-a' });
    await h.runner.triggerRun(baseParams({ runId: 'run-dup', graphSnapshot: boundGraph }));
    expect(h.insertedValues).toHaveLength(1);

    // A catalogue read that would throw is never reached: the row already exists, so the
    // replay is a silent no-op instead of surfacing a settings failure on a delivery that
    // `ON CONFLICT DO NOTHING` should have swallowed.
    h.setFailBuild(true);
    await expect(
      h.runner.triggerRun(baseParams({ runId: 'run-dup', graphSnapshot: boundGraph })),
    ).resolves.toBeUndefined();
    expect(h.insertedValues).toHaveLength(1);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('freezes an image slot when rebuilding a legacy base run with a null snapshot (P2-5a)', async () => {
    const h = snapshotHarness({ graph: boundGraph, defaultLlm: 'model-a' });
    // A pre-0022 run: its row exists but carries no frozen model snapshot to inherit.
    h.rows.set('run-legacy', { id: 'run-legacy', graphSnapshot: boundGraph });

    await h.runner.triggerRun(
      baseParams({
        runId: 'run-rebuild',
        graphSnapshot: boundGraph,
        baseRunId: 'run-legacy',
        imageStepIds: ['step-1'],
      }),
    );

    const snapshot = h.insertedValues[0]!['modelSnapshot'] as {
      steps: Record<string, { image?: { modelId: string } }>;
    };
    expect(snapshot.steps['step-1']?.image).toMatchObject({ modelId: 'model-image' });
  });
});
