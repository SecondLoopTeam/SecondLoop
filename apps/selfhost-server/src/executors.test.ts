import { describe, expect, it, vi } from 'vitest';
import type { ArtifactEnvelope, NodeExecutionContext, StepNode } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { deriveAllowedDomainsFromConfig, executeFastStep, startSandboxStep } from './executors.js';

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

describe('deriveAllowedDomainsFromConfig', () => {
  it('derives the apex and wildcard subdomain from a www target URL', () => {
    const domains = deriveAllowedDomainsFromConfig({ targetUrl: 'https://www.douyin.com/' });

    expect(domains).toContain('douyin.com');
    expect(domains).toContain('*.douyin.com');
    // The exact host the operator typed must be allowed too, or the entry URL is still refused.
    expect(domains).toContain('www.douyin.com');
  });

  it('allows only the exact host for a public IP literal', () => {
    expect(deriveAllowedDomainsFromConfig({ targetUrl: 'http://93.184.216.34/page' })).toEqual([
      '93.184.216.34',
    ]);
  });

  it.each([
    'http://127.0.0.1:8080/',
    'http://localhost:3000',
    'http://10.0.0.5/',
    'http://[::1]/',
    'http://169.254.169.254/',
    'http://redis:6379/',
  ])('refuses an internal or single-label host: %s', (targetUrl) => {
    expect(deriveAllowedDomainsFromConfig({ targetUrl })).toEqual([]);
  });

  it('ignores a non-http protocol', () => {
    expect(deriveAllowedDomainsFromConfig({ targetUrl: 'ftp://example.com/file' })).toEqual([]);
  });

  it('returns nothing when the target URL is missing, blank or unparseable', () => {
    expect(deriveAllowedDomainsFromConfig({})).toEqual([]);
    expect(deriveAllowedDomainsFromConfig({ targetUrl: '   ' })).toEqual([]);
    expect(deriveAllowedDomainsFromConfig({ targetUrl: 'not a url' })).toEqual([]);
    expect(deriveAllowedDomainsFromConfig({ targetUrl: 42 })).toEqual([]);
  });
});

/**
 * An anonymous (profile-less) web-researcher must be able to open its own entry URL.
 *
 * Its configSchema declares `targetUrl` but no `allowedDomains`, so the allowlist used to be
 * empty and `matchesAllowedDomain(host, [])` refused even `https://www.douyin.com`. The token
 * must now carry domains derived from `targetUrl`.
 */
describe('startSandboxStep — anonymous browser allowlist', () => {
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

  function anonymousContext(): NodeExecutionContext {
    const base = context();
    return {
      ...base,
      planned: {
        ...base.planned,
        node: {
          ...base.planned.node,
          skillRef: { skillId: 'web-researcher', skillVersion: '0.1.0', variant: BROWSER_VARIANT },
        },
        // No `browserProfileKey`, no `allowedDomains`; only the entry URL the skill reads.
        effectiveConfig: { targetUrl: 'https://www.douyin.com/' },
      },
    };
  }

  it('derives the allowlist from targetUrl when no profile or domains are configured', async () => {
    const dispatchSkillJob = vi.fn(async (_params: unknown) => ({ jobId: 'job-b' }));
    const issueToken = vi.fn((_params: unknown) => ({
      token: 'browser-token',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }));
    const deps = {
      config: {
        actorId: 'operator',
        workspaceId: 'ws-1',
        publicBaseUrl: 'http://127.0.0.1:3099',
        signingSecret: 'secret',
      },
      sandbox: { dispatchSkillJob },
      repository: { recordActiveJob: vi.fn(async () => {}) },
      llmGateway: { issueSandboxProxyToken: async () => 'token' },
      browserGateway: { issueToken },
      browserProfileStore: { getProfile: async () => null },
    } as unknown as Dependencies;

    await startSandboxStep(deps, anonymousContext());

    expect(issueToken).toHaveBeenCalledTimes(1);
    const issued = issueToken.mock.calls[0]?.[0] as unknown as { allowedDomains: string[] };
    expect(issued.allowedDomains).toContain('douyin.com');
    expect(issued.allowedDomains).toContain('*.douyin.com');
    expect(issued.allowedDomains).toContain('www.douyin.com');
  });
});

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

  it('carries the operator revision notes onto the dispatch payload', async () => {
    // P1-12: a "retry with a revision note" on an agentic step used to drop the note.
    const { deps, dispatchSkillJob } = harness();
    const withRevision: NodeExecutionContext = {
      ...context(),
      revisionInstructions: ['把标题写得更口语化', '删掉重复的第二段'],
    };

    await startSandboxStep(deps, withRevision);

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      revisionInstructions?: readonly string[];
    };
    expect(payload.revisionInstructions).toEqual(['把标题写得更口语化', '删掉重复的第二段']);
  });

  it('omits the revision notes from the payload when there are none', async () => {
    const { deps, dispatchSkillJob } = harness();

    await startSandboxStep(deps, context());

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(payload).not.toHaveProperty('revisionInstructions');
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
