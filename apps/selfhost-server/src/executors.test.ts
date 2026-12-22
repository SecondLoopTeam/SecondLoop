import { describe, expect, it, vi } from 'vitest';
import type {
  ArtifactEnvelope,
  BrowserProfileSummary,
  NodeExecutionContext,
  StepNode,
} from '@secondloop/core';
import { SKILL_EVOLVE_TOOL_NAME } from '@secondloop/core';
import { clearRunSecrets, knownRunSecrets } from '@secondloop/adapters-selfhost';
import { parseSkillManifest } from '@secondloop/skill-runner';
import type { Dependencies } from './deps.js';
import {
  DEFAULT_BROWSER_MCP_TOKEN_TTL_SEC,
  DEFAULT_BUDGET,
  executeFastStep,
  startSandboxStep,
} from './executors.js';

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
    skillRef: { skillId: 'cover-renderer', skillVersion: '1.0.0' },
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
    budget: { maxTokens: 8192 },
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
  const clearActiveJob = vi.fn(async () => {});
  const deps = {
    config: {
      actorId: 'operator',
      publicBaseUrl: 'http://127.0.0.1:3099',
      signingSecret: 'secret',
    },
    sandbox: { dispatchSkillJob },
    repository: { recordActiveJob, clearActiveJob },
    llmGateway: {
      issueSandboxProxyToken: async () => 'token',
    },
  } as unknown as Dependencies;
  return { deps, dispatchSkillJob, recordActiveJob, clearActiveJob };
}

/**
 * A browser step runs without any pre-bound account and browses the public web by default.
 *
 * Its token never carries a step-level domain allowlist any more (Issue #30 removed
 * `deriveAllowedDomainsFromConfig`; legacy `scope` is projected into `objective`), and it
 * never pins an implicit site session into claims.profileKey — the gateway/provider lazily
 * injects the right site session per navigated registrable domain.
 */
describe('startSandboxStep — browser session matching and allowedDomains', () => {
  const BROWSER_VARIANT: NonNullable<StepNode['skillRef']>['variant'] = {
    baseSkillId: 'browser-agent',
    baseSkillVersion: '0.1.0',
    variantId: 'variant-1',
    inputs: [],
    outputs: [],
    skillMarkdown: [
      '---',
      'name: browser-agent',
      'description: general autonomous browser agent',
      'allowedTools:',
      '  - browser_goto',
      '  - browser_snapshot',
      '---',
      '',
      '# Role',
      'Browse.',
    ].join('\n'),
  };

  function browserContext(
    effectiveConfig: Record<string, unknown>,
  ): NodeExecutionContext {
    const base = context();
    return {
      ...base,
      planned: {
        ...base.planned,
        node: {
          ...base.planned.node,
          skillRef: { skillId: 'browser-agent', skillVersion: '0.1.0', variant: BROWSER_VARIANT },
        },
        effectiveConfig,
      },
    };
  }

  function browserHarness(
    store: Partial<NonNullable<Dependencies['browserProfileStore']>> | undefined,
    proxy?: unknown,
  ) {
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
      ...(store === undefined ? {} : { browserProfileStore: store }),
      ...(proxy === undefined ? {} : { proxy }),
    } as unknown as Dependencies;
    return { deps, dispatchSkillJob, issueToken };
  }

  function issuedClaims(issueToken: ReturnType<typeof vi.fn>): {
    allowedDomains: string[];
    profileKey?: string;
  } {
    return issueToken.mock.calls[0]?.[0] as unknown as {
      allowedDomains: string[];
      profileKey?: string;
    };
  }

  function browserProfile(
    overrides: Partial<BrowserProfileSummary> &
      Pick<BrowserProfileSummary, 'profileKey' | 'startUrl' | 'status'>,
  ): BrowserProfileSummary {
    return {
      id: `id-${overrides.profileKey}`,
      workspaceId: 'ws-1',
      ownerActorId: 'operator',
      displayName: overrides.profileKey,
      allowedDomains: [],
      stateVersion: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  it('issues an unrestricted public-open token when no scope or profile is configured', async () => {
    const getProfile = vi.fn(async () => null);
    const { deps, issueToken } = browserHarness({ getProfile });

    await startSandboxStep(
      deps,
      browserContext({ targetUrl: 'https://www.douyin.com/' }),
    );

    expect(issueToken).toHaveBeenCalledTimes(1);
    const issued = issuedClaims(issueToken);
    expect(issued.allowedDomains).toEqual([]);
    expect(issued.profileKey).toBeUndefined();
    // No explicit binding means the executor does not look up or pin a site session.
    expect(getProfile).not.toHaveBeenCalled();
  });

  it('never writes an implicit auto.<domain> session into claims.profileKey', async () => {
    const autoProfile = browserProfile({
      profileKey: 'auto.douyin.com',
      startUrl: 'https://www.douyin.com/',
      status: 'active',
      lastVerifiedAt: '2026-02-01T00:00:00.000Z',
    });
    const getProfile = vi.fn(async (_ws: string, _actor: string, key: string) =>
      key === 'auto.douyin.com' ? autoProfile : null,
    );
    const { deps, issueToken } = browserHarness({
      getProfile,
      findActiveProfileForSite: async () => autoProfile,
      listProfiles: async () => [autoProfile],
    });

    await startSandboxStep(
      deps,
      browserContext({ targetUrl: 'https://www.douyin.com/video/1' }),
    );

    // The gateway/provider injects the site session lazily per navigated domain instead.
    expect(issuedClaims(issueToken).profileKey).toBeUndefined();
    expect(getProfile).not.toHaveBeenCalled();
  });

  it('always issues allowedDomains=[] even when a legacy scope is present', async () => {
    const { deps, issueToken } = browserHarness({ getProfile: async () => null });

    await startSandboxStep(
      deps,
      browserContext({
        objective: '抓取公开视频',
        scope: ['douyin.com', '*.douyin.com'],
        allowedDomains: ['douyin.com'],
      }),
    );

    expect(issuedClaims(issueToken).allowedDomains).toEqual([]);
  });

  it('writes an explicit active unexpired profileKey into the token claims', async () => {
    const explicit = browserProfile({
      profileKey: 'douyin-explicit',
      startUrl: 'https://www.douyin.com/',
      status: 'active',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const { deps, issueToken } = browserHarness({
      getProfile: async (_ws: string, _actor: string, key: string) =>
        key === 'douyin-explicit' ? explicit : null,
    });

    await startSandboxStep(
      deps,
      browserContext({
        targetUrl: 'https://www.douyin.com/',
        browserProfileKey: 'douyin-explicit',
      }),
    );

    expect(issuedClaims(issueToken).profileKey).toBe('douyin-explicit');
  });

  it.each(['pending_login', 'expired', 'revoked'] as const)(
    'ignores an explicit %s binding without blocking the run',
    async (status) => {
      const profile = browserProfile({
        profileKey: 'bound-account',
        startUrl: 'https://www.douyin.com/',
        status,
      });
      const { deps, issueToken, dispatchSkillJob } = browserHarness({
        getProfile: async (_ws: string, _actor: string, key: string) =>
          key === 'bound-account' ? profile : null,
      });

      await startSandboxStep(
        deps,
        browserContext({
          targetUrl: 'https://www.douyin.com/',
          browserProfileKey: 'bound-account',
        }),
      );

      expect(dispatchSkillJob).toHaveBeenCalledTimes(1);
      expect(issueToken).toHaveBeenCalledTimes(1);
      expect(issuedClaims(issueToken).profileKey).toBeUndefined();
    },
  );

  it('ignores an explicit active profile that has expired', async () => {
    const profile = browserProfile({
      profileKey: 'bound-expired',
      startUrl: 'https://www.douyin.com/',
      status: 'active',
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    const { deps, issueToken } = browserHarness({
      getProfile: async (_ws: string, _actor: string, key: string) =>
        key === 'bound-expired' ? profile : null,
    });

    await startSandboxStep(
      deps,
      browserContext({
        targetUrl: 'https://www.douyin.com/',
        browserProfileKey: 'bound-expired',
      }),
    );

    expect(issuedClaims(issueToken).profileKey).toBeUndefined();
  });

  it('ignores a nonexistent explicit profileKey without blocking the run', async () => {
    const getProfile = vi.fn(async () => null);
    const { deps, issueToken, dispatchSkillJob } = browserHarness({ getProfile });

    await startSandboxStep(
      deps,
      browserContext({
        targetUrl: 'https://www.douyin.com/',
        browserProfileKey: 'ghost-account',
      }),
    );

    expect(dispatchSkillJob).toHaveBeenCalledTimes(1);
    expect(issueToken).toHaveBeenCalledTimes(1);
    expect(issuedClaims(issueToken).profileKey).toBeUndefined();
    expect(getProfile).toHaveBeenCalledWith('ws-1', 'operator', 'ghost-account');
  });

  it('passes the workspace humanizeDefault as the global humanizePacing switch (R3 P1-7)', async () => {
    const getGlobalSettings = vi.fn(async () => ({
      workspaceId: 'ws-1',
      defaultEgress: { kind: 'direct' as const },
      humanizeDefault: true,
      updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const { deps, issueToken } = browserHarness({ getProfile: async () => null }, {
      getGlobalSettings,
      listRules: async () => [],
    });

    await startSandboxStep(deps, browserContext({ targetUrl: 'https://www.douyin.com/' }));

    const params = issueToken.mock.calls[0]?.[0] as unknown as {
      humanizePacing?: boolean;
    };
    expect(params.humanizePacing).toBe(true);
    expect(getGlobalSettings).toHaveBeenCalledWith('ws-1');
  });

  it('defaults humanizePacing to false and keeps site pacingDomains independent (R3 P1-7)', async () => {
    const { deps, issueToken } = browserHarness({ getProfile: async () => null }, {
      getGlobalSettings: async () => ({
        workspaceId: 'ws-1',
        defaultEgress: { kind: 'direct' as const },
        humanizeDefault: false,
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      listRules: async () => [
        {
          id: 'rule-1',
          workspaceId: 'ws-1',
          scope: 'domain' as const,
          pattern: 'douyin.com',
          targetKind: 'direct' as const,
          targetId: null,
          humanizePacing: true,
          trustCookieDomains: [],
          enabled: true,
          position: 0,
        },
      ],
    });

    await startSandboxStep(deps, browserContext({ targetUrl: 'https://www.douyin.com/' }));

    const params = issueToken.mock.calls[0]?.[0] as unknown as {
      humanizePacing?: boolean;
      pacingDomains?: string[];
    };
    expect(params.humanizePacing).toBe(false);
    expect(params.pacingDomains).toEqual(['douyin.com']);
  });

  it('passes the planned effectiveConfig to the sandbox dispatch payload', async () => {
    const { deps, dispatchSkillJob } = browserHarness({ getProfile: async () => null });
    const effectiveConfig = {
      objective: '抓取前 20 个视频点赞数',
    };

    await startSandboxStep(deps, browserContext(effectiveConfig));

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      effectiveConfig?: Record<string, unknown>;
    };
    expect(payload.effectiveConfig).toEqual(effectiveConfig);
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

  it('records the active job before dispatch and re-keys it to the real job id (P1-4)', async () => {
    const { deps, recordActiveJob, dispatchSkillJob } = harness();
    const order: string[] = [];
    recordActiveJob.mockImplementation(async (...args: unknown[]) => {
      order.push(`record:${String(args[3])}`);
    });
    dispatchSkillJob.mockImplementation(async () => {
      order.push('dispatch');
      return { jobId: 'job-1' };
    });

    const dispatched = await startSandboxStep(deps, context());

    expect(dispatched.jobId).toBe('job-1');
    // The active row exists before the container can issue its first gated request, and is
    // then re-keyed to the real job id used by abort.
    expect(order[0]).toBe('record:pending:run-1:s-cover:2');
    expect(order[1]).toBe('dispatch');
    expect(order[2]).toBe('record:job-1');
    expect(recordActiveJob).toHaveBeenLastCalledWith('run-1', 's-cover', 2, 'job-1');
  });

  it('rolls back the active job when dispatch or container start fails', async () => {
    const { deps, dispatchSkillJob, recordActiveJob, clearActiveJob } = harness();
    dispatchSkillJob.mockRejectedValue(new Error('container start failed'));

    await expect(startSandboxStep(deps, context())).rejects.toThrow('container start failed');

    expect(recordActiveJob).toHaveBeenCalledTimes(1);
    expect(recordActiveJob).toHaveBeenCalledWith('run-1', 's-cover', 2, 'pending:run-1:s-cover:2');
    expect(clearActiveJob).toHaveBeenCalledWith('run-1', 's-cover');
  });

  it('dispatches a draft variant under its base skill id so references resolve (P1-3)', async () => {
    const { deps, dispatchSkillJob } = harness();
    const base = context();
    await startSandboxStep(deps, {
      ...base,
      planned: {
        ...base.planned,
        node: {
          ...step(),
          skillRef: {
            skillId: 'renamed-variant',
            skillVersion: '1.0.0',
            variant: {
              baseSkillId: 'cover-renderer',
              baseSkillVersion: '1.0.0',
              variantId: 'v1',
              skillMarkdown: '---\nname: renamed-variant\n---\n',
              inputs: [],
              outputs: [],
            },
          },
        },
      },
    });

    expect(dispatchSkillJob.mock.calls[0]?.[0]).toMatchObject({
      skillUri: 'skill://cover-renderer',
    });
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
      skillRef: { skillId: 'note-writer', skillVersion: '1.0.0' },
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
      budget: { maxTokens: 8192 },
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

  it('writes a displayable previewMeta.text for a text-like fast artifact', async () => {
    const stored: string[] = [];
    const deps = {
      config: { skillsRoot: '/nonexistent' },
      llmGateway: {
        invokeFastNode: async () => ({
          outputText: '真实改后正文',
          usage: { promptTokens: 3, completionTokens: 4, modelCalls: 1 },
        }),
      },
      storage: {
        async putObject(key: string, body: ArrayBuffer) {
          stored.push(Buffer.from(new Uint8Array(body)).toString('utf8'));
          return `sl://local/${key}`;
        },
      },
    } as unknown as Dependencies;

    const outcome = await executeFastStep(deps, context());
    expect(outcome.status).toBe('succeeded');
    if (outcome.status === 'succeeded') {
      expect(outcome.artifact.summary).toBe('真实改后正文');
      expect(outcome.artifact.previewMeta).toEqual({ text: '真实改后正文' });
    }
    expect(stored).toEqual(['真实改后正文']);
  });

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
 * Issue #30 + agent-limit removal: there is no step ceiling, cumulative token budget,
 * active wall-clock or single-request output cap; the browser token TTL is an independent
 * constant decoupled from any step timeout.
 */
describe('startSandboxStep — step budget (Issue #30)', () => {
  const BROWSER_VARIANT: NonNullable<StepNode['skillRef']>['variant'] = {
    baseSkillId: 'browser-agent',
    baseSkillVersion: '0.1.0',
    variantId: 'variant-1',
    inputs: [],
    outputs: [],
    skillMarkdown: [
      '---',
      'name: browser-agent',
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
          skillRef: { skillId: 'browser-agent', skillVersion: '0.1.0', variant: BROWSER_VARIANT },
        },
      },
    };
  }

  function browserHarness() {
    const dispatchSkillJob = vi.fn(async (_params: unknown) => ({ jobId: 'job-b' }));
    const recordActiveJob = vi.fn(async () => {});
    const issueSandboxProxyToken = vi.fn(async (_params: unknown) => 'token');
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
      repository: { recordActiveJob },
      llmGateway: { issueSandboxProxyToken },
      browserGateway: { issueToken },
      browserProfileStore: {
        getProfile: async () => null,
      },
    } as unknown as Dependencies;
    return { deps, dispatchSkillJob, issueSandboxProxyToken, issueToken };
  }

  it('ignores legacy maxTokens/maxSteps/maxTotalTokens/timeoutSec on the dispatched budget', async () => {
    const { deps, dispatchSkillJob, issueSandboxProxyToken } = browserHarness();
    const base = browserContext();
    const legacyBudget = {
      maxSteps: 15,
      maxTokens: 4096,
      maxTotalTokens: 1_500_000,
      timeoutSec: 900,
    } as unknown as NonNullable<StepNode['budget']>;
    const withLegacy: NodeExecutionContext = {
      ...base,
      planned: { ...base.planned, node: { ...base.planned.node, budget: legacyBudget } },
    };

    await startSandboxStep(deps, withLegacy);

    const dispatched = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      budget: Record<string, unknown>;
    };
    expect(dispatched.budget).toEqual({});
    const proxyBudget = (issueSandboxProxyToken.mock.calls[0]?.[0] as unknown as {
      budget: Record<string, unknown>;
    }).budget;
    expect(proxyBudget).toEqual({});
  });

  it('mints a browser MCP token with an independent TTL (>= 3600s)', async () => {
    const { deps, issueToken } = browserHarness();

    await startSandboxStep(deps, browserContext());

    const params = issueToken.mock.calls[0]?.[0] as unknown as { ttlSec: number };
    expect(params.ttlSec).toBe(DEFAULT_BROWSER_MCP_TOKEN_TTL_SEC);
    expect(params.ttlSec).toBeGreaterThanOrEqual(3600);
  });

  it('DEFAULT_BUDGET carries no artificial limits', () => {
    expect(DEFAULT_BUDGET).toEqual({});
  });
});

/**
 * Cap1 (Issue #25): the agent credential's probed vision verdict must reach the dispatch so
 * `SECONDLOOP_SUPPORTS_VISION` is populated in the container. The container reads that env
 * to skip image blocks for a known text-only model.
 */
describe('startSandboxStep — vision backfill (Issue #25 Cap1)', () => {
  it('threads the resolved agent vision verdict onto the dispatch payload', async () => {
    const { deps, dispatchSkillJob } = harness();
    // The verdict comes from the model catalogue's resolved default llm (Issue #62 P1-4).
    (deps as unknown as { catalog?: unknown }).catalog = {
      resolve: async () => ({ capabilities: { vision: 'false' } }),
    };

    await startSandboxStep(deps, context());

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as { supportsVision?: string };
    expect(payload.supportsVision).toBe('false');
  });

  it('defaults to unknown when no catalogue is available', async () => {
    const { deps, dispatchSkillJob } = harness();

    await startSandboxStep(deps, context());

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as { supportsVision?: string };
    expect(payload.supportsVision).toBe('unknown');
  });
});

/**
 * Issue #33 WP5: a decrypted shared-parameter plaintext must be registered for the run so every
 * later write boundary (event bus, artifacts, sandbox results, trace) can scrub it. The fast
 * tier decrypts an explicitly referenced secret into its prompt; the agentic tier decrypts an
 * explicitly referenced secret into the controlled delivery channel. Both register it.
 */
describe('executor secret registry hook (Issue #33 WP5)', () => {
  const SECRET = '{{SECRET_mzrpqk2w}}';

  function secretBlackboard(): NodeExecutionContext['blackboard'] {
    return {
      version: 2,
      contentHash: 'hash',
      entries: {},
      assetUris: {},
      params: [{ key: 'apiKey', secret: true }],
      secretRefs: { apiKey: { vaultId: 'v-api', version: 1, filled: true } },
      assets: [],
    };
  }

  it('executeFastStep registers the plaintext it decrypts for an explicit secret reference', async () => {
    const runId = 'run-registry-fast';
    const light: StepNode = {
      id: 's-write',
      nodeType: 'step',
      label: 'Write',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: '请用密钥 {{param:apiKey}} 写文案。' },
      inputs: [],
      outputs: [
        { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
      ],
      config: {},
      budget: { maxTokens: 100 },
    };
    const ctx: NodeExecutionContext = {
      runId,
      graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
      blackboard: secretBlackboard(),
      attempt: 1,
      revisionInstructions: [],
      emit: async () => {},
      outputArtifact: {
        id: 'a-out',
        nodeType: 'artifact',
        label: 'Out',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
      planned: {
        node: light,
        disposition: 'run',
        inputHash: 'hash-step',
        upstreamBySlot: new Map(),
        upstreamArtifacts: [],
        loopIteration: 0,
        effectiveConfig: {},
      },
    };
    const deps = {
      config: { actorId: 'operator', workspaceId: 'ws-1', signingSecret: 'secret', skillsRoot: '/none' },
      llmGateway: {
        invokeFastNode: async () => ({ outputText: 'ok', usage: { promptTokens: 1, completionTokens: 1 } }),
      },
      storage: {
        readObject: async () => new Uint8Array(),
        putObject: async () => 'sl://local/artifact',
      },
      secretVault: { get: async () => SECRET },
    } as unknown as Dependencies;

    try {
      const outcome = await executeFastStep(deps, ctx);
      expect(outcome.status).toBe('succeeded');
      expect(knownRunSecrets(runId)).toContain(SECRET);
    } finally {
      clearRunSecrets(runId);
    }
  });

  it('startSandboxStep registers each explicitly referenced secret delivered to the sandbox', async () => {
    const runId = 'run-registry-agentic';
    const base = context();
    const deps = {
      config: {
        actorId: 'operator',
        workspaceId: 'ws-1',
        publicBaseUrl: 'http://127.0.0.1:3099',
        signingSecret: 'secret',
        skillsRoot: '/none',
      },
      sandbox: { dispatchSkillJob: async () => ({ jobId: 'job-1' }) },
      repository: { recordActiveJob: async () => {}, clearActiveJob: async () => {} },
      llmGateway: { issueSandboxProxyToken: async () => 'token' },
      secretVault: { get: async () => SECRET },
    } as unknown as Dependencies;

    try {
      await startSandboxStep(deps, {
        ...base,
        runId,
        blackboard: secretBlackboard(),
        planned: {
          ...base.planned,
          effectiveConfig: { objective: '使用 {{param:apiKey}} 调用接口' },
        },
      });
      expect(knownRunSecrets(runId)).toContain(SECRET);
    } finally {
      clearRunSecrets(runId);
    }
  });
});

/**
 * Issue #33 P1-4: a builtin_transform must not decrypt a sensitive key merely because the
 * *upstream artifact body* mentions `{{param:secret}}`. Only the step's own
 * config/transformConfig may authorise a decryption; the upstream text is ordinary text and
 * the placeholder stays literal (with a warning).
 */
describe('executeBuiltinTransform — upstream text cannot authorise a secret (Issue #33 P1-4)', () => {
  const SECRET = '{{SECRET_upstreamonly}}';
  function transformContext(): NodeExecutionContext {
    const step: StepNode = {
      id: 's-transform',
      nodeType: 'step',
      label: 'Transform',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: {
        mode: 'builtin_transform',
        transformOp: 'format_transform',
        transformConfig: { as: 'markdown' },
      },
      inputs: [],
      outputs: [
        { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
      ],
      config: {},
      budget: { maxTokens: 100 },
    };
    const upstream: ArtifactEnvelope = {
      artifactId: 'a-up',
      runId: 'run-1',
      nodeId: 'a-up',
      attempt: 1,
      inputHash: 'h',
      type: 'markdown',
      summary: 'up',
      storageUri: 'sl://local/artifacts/up.md',
      sizeBytes: 10,
    };
    return {
      runId: 'run-1',
      graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
      blackboard: {
        version: 2,
        contentHash: 'hash',
        entries: {},
        assetUris: {},
        params: [{ key: 'apiKey', secret: true }],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
        assets: [],
      },
      attempt: 1,
      revisionInstructions: [],
      emit: async () => {},
      outputArtifact: {
        id: 'a-out',
        nodeType: 'artifact',
        label: 'Out',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
      planned: {
        node: step,
        disposition: 'run',
        inputHash: 'hash-step',
        upstreamBySlot: new Map([['in', [upstream]]]),
        upstreamArtifacts: [upstream],
        loopIteration: 0,
        effectiveConfig: {},
      },
    };
  }

  it('keeps the placeholder literal and never touches the vault', async () => {
    const { executeBuiltinTransform } = await import('./executors.js');
    const get = vi.fn(async () => SECRET);
    let stored = '';
    const deps = {
      config: { actorId: 'operator', workspaceId: 'ws-1', signingSecret: 's', skillsRoot: '/none' },
      storage: {
        readObject: async () => new Uint8Array(Buffer.from('external page says {{param:apiKey}}')),
        putObject: async (_key: string, body: ArrayBuffer) => {
          stored = Buffer.from(body).toString('utf8');
          return 'sl://local/out';
        },
      },
      secretVault: { get },
    } as unknown as Dependencies;

    const outcome = await executeBuiltinTransform(deps, transformContext());

    expect(outcome.status).toBe('succeeded');
    expect(get).not.toHaveBeenCalled();
    expect(stored).toContain('{{param:apiKey}}');
    expect(stored).not.toContain(SECRET);
  });
});

/**
 * Issue #33 P1-6: a v1 asset synthesised from `assetUris` has no `sizeBytes`, and used to be
 * skipped entirely by the fast-tier inliner. It must be read and inlined, with the *real* byte
 * length checked against the 64KB per-file / 256KB total budget afterwards.
 */
describe('executeFastStep — v1 shared asset without sizeBytes is inlined (Issue #33 P1-6)', () => {
  function fastContext(): NodeExecutionContext {
    const step: StepNode = {
      id: 's-write',
      nodeType: 'step',
      label: 'Write',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: 'summarise' },
      inputs: [],
      outputs: [
        { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
      ],
      config: {},
      budget: { maxTokens: 100 },
    };
    return {
      runId: 'run-v1-asset',
      graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
      blackboard: {
        version: 2,
        contentHash: 'hash',
        entries: {},
        assetUris: { 'guide.md': 'sl://local/shared/guide.md' },
        params: [],
        secretRefs: {},
        // no sizeBytes: exactly the v1 shape normalizeBlackboard synthesises.
        assets: [{ slotId: 'guide.md', name: 'guide.md', uploaded: true, uri: 'sl://local/shared/guide.md' }],
      },
      attempt: 1,
      revisionInstructions: [],
      emit: async () => {},
      outputArtifact: {
        id: 'a-out',
        nodeType: 'artifact',
        label: 'Out',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
      planned: {
        node: step,
        disposition: 'run',
        inputHash: 'hash-step',
        upstreamBySlot: new Map(),
        upstreamArtifacts: [],
        loopIteration: 0,
        effectiveConfig: {},
      },
    };
  }

  it('inlines the asset content into the fast prompt', async () => {
    const { executeFastStep } = await import('./executors.js');
    let prompt = '';
    const deps = {
      config: { actorId: 'operator', workspaceId: 'ws-1', signingSecret: 's', skillsRoot: '/none' },
      storage: {
        readObject: async () => new Uint8Array(Buffer.from('品牌手册正文')),
        putObject: async () => 'sl://local/out',
      },
      llmGateway: {
        invokeFastNode: async (params: { messages: Array<{ content: string }> }) => {
          prompt = params.messages[params.messages.length - 1]?.content ?? '';
          return { outputText: 'ok', usage: { promptTokens: 1, completionTokens: 1 } };
        },
      },
    } as unknown as Dependencies;

    const outcome = await executeFastStep(deps, fastContext());

    expect(outcome.status).toBe('succeeded');
    expect(prompt).toContain('品牌手册正文');
  });
});

/**
 * Issue #42: a draft-private variant's companion scripts must ride the dispatch payload and
 * auto-grant `run_skill_script` in the dispatched SKILL.md, even when the frontmatter did not
 * list it. An empty scripts map stays byte-for-byte unchanged.
 */
describe('startSandboxStep — variant scripts (Issue #42)', () => {
  function variantContext(
    variant: NonNullable<StepNode['skillRef']>['variant'],
  ): NodeExecutionContext {
    const base = context();
    return {
      ...base,
      planned: {
        ...base.planned,
        node: {
          ...base.planned.node,
          skillRef: { skillId: 'demo-skill', skillVersion: '1.0.0', variant },
        },
      },
    };
  }

  function variantWith(
    skillMarkdown: string,
    scripts: Record<string, string>,
  ): NonNullable<StepNode['skillRef']>['variant'] {
    return {
      baseSkillId: 'demo-skill',
      baseSkillVersion: '1.0.0',
      variantId: 'variant-1',
      skillMarkdown,
      scripts,
      inputs: [],
      outputs: [],
    };
  }

  it('forwards non-empty scripts and auto-grants run_skill_script in SKILL.md allowedTools', async () => {
    const scripts = { 'collect.py': 'print("hi")\n', 'run.sh': '#!/bin/sh\necho hi\n' };
    const markdown = [
      '---',
      'name: demo-skill',
      'description: demo',
      'allowedTools:',
      '  - read_file',
      '---',
      '',
      '# Role',
      'Do the thing.',
    ].join('\n');
    const { deps, dispatchSkillJob } = harness();

    await startSandboxStep(deps, variantContext(variantWith(markdown, scripts)));

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      scripts?: Record<string, string>;
      skillMarkdown?: string;
    };
    expect(payload.scripts).toEqual(scripts);
    const manifest = parseSkillManifest(payload.skillMarkdown ?? '', 'SKILL.md');
    expect(manifest.frontmatter.allowedTools).toEqual(['read_file', SKILL_EVOLVE_TOOL_NAME]);
  });

  it('keeps an omitted/empty allowedTools unrestricted when scripts are present (P0-1)', async () => {
    const markdown = ['---', 'name: demo-skill', 'description: demo', '---', '', '# Role'].join('\n');
    const { deps, dispatchSkillJob } = harness();

    await startSandboxStep(
      deps,
      variantContext(variantWith(markdown, { 'collect.py': 'print(1)' })),
    );

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as { skillMarkdown?: string };
    expect(payload.skillMarkdown).toBe(markdown);
    const manifest = parseSkillManifest(payload.skillMarkdown ?? '', 'SKILL.md');
    expect(manifest.frontmatter.allowedTools).toEqual([]);

    const explicitEmpty = [
      '---',
      'name: demo-skill',
      'description: demo',
      'allowedTools: []',
      '---',
      '',
      '# Role',
    ].join('\n');
    await startSandboxStep(
      deps,
      variantContext(variantWith(explicitEmpty, { 'collect.js': 'process.stdout.write("ok");' })),
    );
    const secondPayload = dispatchSkillJob.mock.calls[1]?.[0] as unknown as {
      skillMarkdown?: string;
    };
    expect(secondPayload.skillMarkdown).toBe(explicitEmpty);
  });

  it('omits scripts and keeps allowedTools untouched when the scripts map is empty', async () => {
    const markdown = [
      '---',
      'name: demo-skill',
      'description: demo',
      'allowedTools:',
      '  - read_file',
      '---',
      '',
      '# Role',
    ].join('\n');
    const { deps, dispatchSkillJob } = harness();

    await startSandboxStep(deps, variantContext(variantWith(markdown, {})));

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      scripts?: Record<string, string>;
      skillMarkdown?: string;
    };
    expect(payload.scripts).toBeUndefined();
    expect(payload.skillMarkdown).toBe(markdown);
    const manifest = parseSkillManifest(payload.skillMarkdown ?? '', 'SKILL.md');
    expect(manifest.frontmatter.allowedTools).toEqual(['read_file']);
  });
});

/**
 * A fast (light/inline_prompt) step has no workspace to read files from, so a text-like
 * upstream artifact's body must be inlined into the prompt. Rendering only the summary is
 * not enough: an agentic producer records the file name as its summary ("report.json"), so
 * the downstream model used to receive zero data and answer that it had nothing to work on.
 */
describe('executeFastStep — upstream artifact body inlining', () => {
  function upstreamEnvelope(
    overrides: Partial<ArtifactEnvelope> & Pick<ArtifactEnvelope, 'nodeId' | 'type'>,
  ): ArtifactEnvelope {
    return {
      artifactId: `artifact-${overrides.nodeId}`,
      runId: 'run-upstream',
      attempt: 1,
      inputHash: `hash-${overrides.nodeId}`,
      summary: `${overrides.nodeId}.json`,
      storageUri: `sl://local/artifacts/run-upstream/${overrides.nodeId}.json`,
      sizeBytes: 20,
      ...overrides,
    };
  }

  function fastContext(upstreamArtifacts: ArtifactEnvelope[]): NodeExecutionContext {
    const step: StepNode = {
      id: 'format-table',
      nodeType: 'step',
      label: 'Format table',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: '把上游 JSON 整理成 Markdown 表格' },
      inputs: [],
      outputs: [
        { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
      ],
      config: {},
      budget: { maxTokens: 100 },
    };
    return {
      runId: 'run-upstream',
      graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
      blackboard: {
        version: 2,
        contentHash: 'hash',
        entries: {},
        assetUris: {},
        params: [],
        secretRefs: {},
        assets: [],
      },
      attempt: 1,
      revisionInstructions: [],
      emit: async () => {},
      outputArtifact: {
        id: 'a-out',
        nodeType: 'artifact',
        label: 'Out',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
      planned: {
        node: step,
        disposition: 'run',
        inputHash: 'hash-step',
        upstreamBySlot: new Map([['report', upstreamArtifacts]]),
        upstreamArtifacts,
        loopIteration: 0,
        effectiveConfig: {},
      },
    };
  }

  async function runFast(
    context: NodeExecutionContext,
    bodies: Record<string, string | Error>,
  ): Promise<{ prompt: string; readObject: ReturnType<typeof vi.fn> }> {
    const readObject = vi.fn(async (key: string) => {
      const body = bodies[key];
      if (body === undefined) return null;
      if (body instanceof Error) throw body;
      return new Uint8Array(Buffer.from(body));
    });
    let prompt = '';
    const deps = {
      config: { actorId: 'operator', workspaceId: 'ws-1', signingSecret: 's', skillsRoot: '/none' },
      storage: {
        readObject,
        putObject: async () => 'sl://local/out',
      },
      llmGateway: {
        invokeFastNode: async (params: { messages: Array<{ content: string }> }) => {
          prompt = params.messages[params.messages.length - 1]?.content ?? '';
          return { outputText: 'ok', usage: { promptTokens: 1, completionTokens: 1 } };
        },
      },
    } as unknown as Dependencies;

    const outcome = await executeFastStep(deps, context);
    expect(outcome.status).toBe('succeeded');
    return { prompt, readObject };
  }

  it('inlines the body of a text upstream artifact whose summary is only a filename', async () => {
    const body = JSON.stringify({ account: '贞贞老师讲语文', videos: [{ likes: 115000 }] });
    const upstream = upstreamEnvelope({
      nodeId: 'report',
      type: 'json',
      summary: 'report.json',
      sizeBytes: Buffer.byteLength(body),
    });
    const { prompt } = await runFast(fastContext([upstream]), {
      'artifacts/run-upstream/report.json': body,
    });

    expect(prompt).toContain('report.json');
    expect(prompt).toContain('贞贞老师讲语文');
    expect(prompt).toContain('"likes":115000');
  });

  it('does not inline a text artifact whose body exceeds the per-file budget', async () => {
    const big = `BIGSTART${'x'.repeat(64 * 1024)}BIGEND`;
    const upstream = upstreamEnvelope({
      nodeId: 'report',
      type: 'json',
      summary: 'big.json',
      sizeBytes: Buffer.byteLength(big),
    });
    const { prompt } = await runFast(fastContext([upstream]), {
      'artifacts/run-upstream/report.json': big,
    });

    expect(prompt).toContain('big.json');
    expect(prompt).not.toContain('BIGSTART');
  });

  it('stops inlining once the total budget across upstream artifacts is spent', async () => {
    const markers = ['one', 'two', 'three', 'four', 'five'];
    const chunk = (marker: string) => `${marker.toUpperCase()}_START${'x'.repeat(60 * 1024)}`;
    const artifacts = markers.map((marker) =>
      upstreamEnvelope({
        nodeId: marker,
        type: 'json',
        summary: `${marker}.json`,
        sizeBytes: Buffer.byteLength(chunk(marker)),
      }),
    );
    const bodies = Object.fromEntries(
      markers.map((marker) => [
        `artifacts/run-upstream/${marker}.json`,
        chunk(marker),
      ]),
    );
    const { prompt } = await runFast(fastContext(artifacts), bodies);

    expect(prompt).toContain('ONE_START');
    expect(prompt).toContain('FOUR_START');
    // 4 x 60KB = 240KB fits the 256KB budget; the 5th would overflow it and degrades.
    expect(prompt).not.toContain('FIVE_START');
  });

  it('never reads or inlines a binary upstream artifact', async () => {
    const upstream = upstreamEnvelope({
      nodeId: 'cover',
      type: 'image',
      summary: 'cover.png',
      storageUri: 'sl://local/artifacts/run-upstream/cover.png',
      sizeBytes: 128,
    });
    const { prompt, readObject } = await runFast(fastContext([upstream]), {
      'artifacts/run-upstream/cover.png': 'PNGDATA',
    });

    expect(prompt).toContain('cover.png');
    expect(prompt).not.toContain('PNGDATA');
    expect(readObject).not.toHaveBeenCalled();
  });

  it('degrades to the summary line when the body cannot be read', async () => {
    const upstream = upstreamEnvelope({
      nodeId: 'report',
      type: 'markdown',
      summary: '前四百字摘要…',
      sizeBytes: 20,
    });
    const { prompt } = await runFast(fastContext([upstream]), {
      'artifacts/run-upstream/report.json': new Error('object not found'),
    });

    expect(prompt).toContain('前四百字摘要…');
  });

  it('keeps the fast→fast truncated summary line while inlining the full body', async () => {
    // A fast producer records summary = body.slice(0, 400). The downstream step must still
    // see that summary line and now also the complete body, not just the first 400 chars.
    const body = `${'a'.repeat(400)}TAIL_MARKER`;
    const upstream = upstreamEnvelope({
      nodeId: 'note',
      type: 'markdown',
      summary: body.slice(0, 400),
      sizeBytes: Buffer.byteLength(body),
    });
    const { prompt } = await runFast(fastContext([upstream]), {
      'artifacts/run-upstream/note.json': body,
    });

    expect(prompt).toContain(body.slice(0, 400));
    expect(prompt).toContain('TAIL_MARKER');
  });
});
