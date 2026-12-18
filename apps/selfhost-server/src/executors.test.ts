import { describe, expect, it, vi } from 'vitest';
import type { ArtifactEnvelope, NodeExecutionContext, StepNode } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { executeFastStep, startSandboxStep } from './executors.js';

/**
 * The sandbox dispatch must be keyed by *input slot*, not by artifact id.
 *
 * The workspace contract a skill is written against is
 * `/workspace/input/upstream/<slot>/`. An earlier version keyed the prefetch by artifact id,
 * so every prefetch landed in a directory the skill was told to read from but nothing wrote
 * to — every downstream node failed with a missing input. The slot is the only key that
 * matches what the skill reads.
 *
 * This is asserted on the dispatch payload rather than on files on disk: the payload is
 * what the adapter turns into directories, so a slot-keyed payload is exactly the contract.
 */

function step(): StepNode {
  return {
    id: 's-cover',
    nodeType: 'step',
    label: 'Render the cover',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'xhs-cover-maker', skillVersion: '1.0.0' },
    inputs: [
      {
        slot: 'note',
        label: 'Note',
        required: true,
        dataType: { media: 'json', cardinality: 'single' },
      },
      {
        slot: 'style',
        label: 'Style',
        required: false,
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    outputs: [
      {
        slot: 'cover',
        label: 'Cover',
        required: true,
        dataType: { media: 'image', cardinality: 'single' },
      },
    ],
    config: {},
    budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
  };
}

function envelope(nodeId: string, media: ArtifactEnvelope['type']): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}`,
    runId: 'run-1',
    nodeId,
    attempt: 1,
    inputHash: `hash-${nodeId}`,
    type: media,
    summary: nodeId,
    storageUri: `artifacts/${nodeId}`,
    sizeBytes: 10,
  };
}

function context(): NodeExecutionContext {
  const note = envelope('a-note', 'json');
  const style = envelope('a-style', 'markdown');
  return {
    runId: 'run-1',
    graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 },
    blackboard: { version: 1, contentHash: 'bb', entries: {}, assetUris: {} },
    attempt: 2,
    revisionInstructions: [],
    emit: async () => {},
    outputArtifact: {
      id: 'a-cover',
      nodeType: 'artifact',
      label: 'Cover',
      dataType: { media: 'image', cardinality: 'single' },
    },
    planned: {
      node: step(),
      disposition: 'run',
      inputHash: 'hash-step',
      upstreamBySlot: new Map([
        ['note', [note]],
        ['style', [style]],
      ]),
      upstreamArtifacts: [note, style],
      loopIteration: 0,
      effectiveConfig: {},
    },
  };
}

function harness() {
  const dispatchSkillJob = vi.fn(async (_params: unknown) => ({ jobId: 'job-1' }));
  const recordActiveJob = vi.fn(async () => {});
  const deps = {
    config: {
      actorId: 'operator',
      publicBaseUrl: 'http://127.0.0.1:3099',
      signingSecret: 'secret',
    },
    sandbox: { dispatchSkillJob },
    repository: { recordActiveJob },
    llmGateway: {
      issueSandboxProxyToken: async () => 'token',
    },
  } as unknown as Dependencies;
  return { deps, dispatchSkillJob, recordActiveJob };
}

describe('startSandboxStep', () => {
  it('keys every dispatched input by its slot, never by artifact id', async () => {
    const { deps, dispatchSkillJob } = harness();

    await startSandboxStep(deps, context());

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      upstream: Array<{ slot: string; artifact: ArtifactEnvelope }>;
    };
    expect(payload.upstream.map((entry) => entry.slot).sort()).toEqual(['note', 'style']);
    // The artifacts ride along so the adapter can resolve each one, but the slot is what
    // names the directory.
    expect(payload.upstream.map((entry) => entry.artifact.nodeId).sort()).toEqual([
      'a-note',
      'a-style',
    ]);
  });

  it('keeps the slot-to-artifact pairing intact', async () => {
    const { deps, dispatchSkillJob } = harness();

    await startSandboxStep(deps, context());

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      upstream: Array<{ slot: string; artifact: ArtifactEnvelope }>;
    };
    const bySlot = new Map(payload.upstream.map((entry) => [entry.slot, entry.artifact.nodeId]));
    expect(bySlot.get('note')).toBe('a-note');
    expect(bySlot.get('style')).toBe('a-style');
  });

  it('records the active job so an abort can find it', async () => {
    const { deps, recordActiveJob } = harness();

    const dispatched = await startSandboxStep(deps, context());

    expect(dispatched.jobId).toBe('job-1');
    expect(recordActiveJob).toHaveBeenCalledWith('run-1', 's-cover', 2, 'job-1');
  });
});

/**
 * An empty model response must not be recorded as success.
 *
 * The upstream can answer HTTP 200 and stream zero content deltas. `invokeFastNode` returns
 * `outputText: ''` for that, and before this guard the step persisted a zero-byte artifact
 * and reported `succeeded` — so every downstream step planned against an empty note and
 * failed somewhere unrelated. The step has to fail, and name the reason.
 */
describe('executeFastStep — empty output', () => {
  function fastStep(): StepNode {
    return {
      id: 'write-note',
      nodeType: 'step',
      label: 'Write the note',
      kind: 'skill',
      executionTier: 'fast',
      skillRef: { skillId: 'xhs-note-writer', skillVersion: '1.0.0' },
      inputs: [
        {
          slot: 'upstream',
          label: 'Upstream',
          required: false,
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      ],
      outputs: [
        {
          slot: 'note',
          label: 'Note',
          required: true,
          dataType: { media: 'json', cardinality: 'single' },
        },
      ],
      config: {},
      budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
    };
  }

  function context(): NodeExecutionContext {
    return {
      runId: 'run-1',
      workspaceId: 'ws-1',
      attempt: 1,
      graph: { graphId: 'g', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] },
      blackboard: { entries: {}, assetUris: {} },
      revisionInstructions: [],
      planned: {
        node: fastStep(),
        inputHash: 'h',
        effectiveConfig: {},
        upstreamBySlot: new Map(),
        upstreamArtifacts: [],
      },
      outputArtifact: {
        id: 'note',
        nodeType: 'artifact',
        label: 'Note',
        dataType: { media: 'json', cardinality: 'single' },
      },
    } as unknown as NodeExecutionContext;
  }

  it('fails instead of persisting a zero-byte artifact', async () => {
    const deps = {
      config: { skillsRoot: '/nonexistent' },
      llmGateway: {
        invokeFastNode: async () => ({
          outputText: '',
          usage: { promptTokens: 0, completionTokens: 0, modelCalls: 1 },
        }),
      },
    } as unknown as Dependencies;

    const outcome = await executeFastStep(deps, context());
    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' ? outcome.error : '').toContain('empty response');
  });
});

/**
 * A browser step spends many more steps than a normal skill: navigating, snapshotting and
 * extracting across a site. The default ceiling is raised for browser steps only, and the
 * raised value must reach both the dispatcher (the container's `SECONDLOOP_MAX_STEPS`) and the
 * proxy token's budget.
 */
describe('startSandboxStep — browser step budget', () => {
  const BROWSER_VARIANT: NonNullable<StepNode['skillRef']>['variant'] = {
    baseSkillId: 'web-researcher',
    baseSkillVersion: '0.1.0',
    variantId: 'variant-1',
    inputs: [],
    outputs: [],
    skillMarkdown: [
      '---',
      'name: web-researcher',
      'description: research through the controlled browser',
      'allowedTools:',
      '  - browser_goto',
      '  - browser_snapshot',
      '---',
      '',
      '# Role',
      'Research.',
    ].join('\n'),
  };

  function browserContext(): NodeExecutionContext {
    const base = context();
    return {
      ...base,
      planned: {
        ...base.planned,
        node: {
          ...base.planned.node,
          skillRef: { skillId: 'web-researcher', skillVersion: '0.1.0', variant: BROWSER_VARIANT },
        },
      },
    };
  }

  function browserHarness() {
    const dispatchSkillJob = vi.fn(async (_params: unknown) => ({ jobId: 'job-b' }));
    const recordActiveJob = vi.fn(async () => {});
    const issueSandboxProxyToken = vi.fn(async (_params: unknown) => 'token');
    const deps = {
      config: {
        actorId: 'operator',
        workspaceId: 'ws-1',
        publicBaseUrl: 'http://127.0.0.1:3099',
        signingSecret: 'secret',
      },
      sandbox: { dispatchSkillJob },
      repository: { recordActiveJob },
      llmGateway: { issueSandboxProxyToken },
      browserGateway: {
        issueToken: () => ({
          token: 'browser-token',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
      },
      browserProfileStore: {
        getProfile: async () => null,
      },
    } as unknown as Dependencies;
    return { deps, dispatchSkillJob, issueSandboxProxyToken };
  }

  it('raises a browser step to 45 when it carries the default 15', async () => {
    const { deps, dispatchSkillJob, issueSandboxProxyToken } = browserHarness();

    await startSandboxStep(deps, browserContext());

    const dispatched = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      budget: { maxSteps: number };
    };
    expect(dispatched.budget.maxSteps).toBe(45);
    // The proxy token must be minted against the same budget, or the container's own step
    // counter and the gateway's would disagree.
    const proxyBudget = (issueSandboxProxyToken.mock.calls[0]?.[0] as unknown as {
      budget: { maxSteps: number };
    }).budget;
    expect(proxyBudget.maxSteps).toBe(45);
  });

  it('keeps a non-browser step at the default 15', async () => {
    const { deps, dispatchSkillJob } = harness();

    await startSandboxStep(deps, context());

    const dispatched = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      budget: { maxSteps: number };
    };
    expect(dispatched.budget.maxSteps).toBe(15);
  });
});
