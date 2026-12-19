import { describe, expect, it, vi } from 'vitest';
import type {
  ArtifactEnvelope,
  BrowserProfileSummary,
  NodeExecutionContext,
  StepNode,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  DEFAULT_BUDGET,
  deriveAllowedDomainsFromConfig,
  executeFastStep,
  resolveDefaultActiveWallclockSec,
  resolveDefaultMaxTotalTokens,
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
  it('returns no constraint when no explicit scope or allowedDomains is configured', () => {
    // Public browsing is open by default; targetUrl alone no longer narrows navigation.
    expect(deriveAllowedDomainsFromConfig({})).toEqual([]);
    expect(deriveAllowedDomainsFromConfig({ targetUrl: 'https://www.douyin.com/' })).toEqual([]);
    expect(deriveAllowedDomainsFromConfig({ targetUrl: '   ' })).toEqual([]);
  });

  it('derives explicit scope entries, including a URL turned into host + apex + wildcard', () => {
    expect(deriveAllowedDomainsFromConfig({ scope: ['douyin.com', '*.douyin.com'] })).toEqual([
      'douyin.com',
      '*.douyin.com',
    ]);
    expect(deriveAllowedDomainsFromConfig({ scope: 'example.com, *.example.com' })).toEqual([
      'example.com',
      '*.example.com',
    ]);
    expect(deriveAllowedDomainsFromConfig({ allowedDomains: ['example.com'] })).toEqual([
      'example.com',
    ]);
    expect(deriveAllowedDomainsFromConfig({ scope: { allowedDomains: ['example.com'] } })).toEqual([
      'example.com',
    ]);
    const fromUrl = deriveAllowedDomainsFromConfig({ scope: 'https://www.douyin.com/pricing' });
    expect(fromUrl).toContain('douyin.com');
    expect(fromUrl).toContain('*.douyin.com');
    expect(fromUrl).toContain('www.douyin.com');
  });

  it('allows only the exact host for a public IP literal in scope', () => {
    expect(deriveAllowedDomainsFromConfig({ scope: ['93.184.216.34'] })).toEqual([
      '93.184.216.34',
    ]);
    expect(deriveAllowedDomainsFromConfig({ scope: ['http://93.184.216.34/page'] })).toEqual([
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
    '*.localhost',
    'localhost',
  ])('refuses an internal or single-label host in scope: %s', (entry) => {
    expect(deriveAllowedDomainsFromConfig({ scope: [entry] })).toEqual([]);
  });

  it('ignores a non-http protocol in scope', () => {
    expect(deriveAllowedDomainsFromConfig({ scope: ['ftp://example.com/file'] })).toEqual([]);
  });

  it('returns nothing for blank or unparseable scope entries', () => {
    expect(deriveAllowedDomainsFromConfig({ scope: ['   '] })).toEqual([]);
    expect(deriveAllowedDomainsFromConfig({ scope: ['not a url'] })).toEqual([]);
    expect(deriveAllowedDomainsFromConfig({ scope: [42] })).toEqual([]);
    expect(deriveAllowedDomainsFromConfig({ allowedDomains: 42 })).toEqual([]);
  });
});

/**
 * A browser step runs without any pre-bound account and browses the public web by default.
 *
 * Its token carries no domain restriction unless the step explicitly configured a scope, and
 * it never pins an implicit site session into claims.profileKey — the gateway/provider lazily
 * injects the right site session per navigated registrable domain.
 */
describe('startSandboxStep — browser session matching and scope', () => {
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

  it('carries explicit scope constraints into the token', async () => {
    const { deps, issueToken } = browserHarness({ getProfile: async () => null });

    await startSandboxStep(
      deps,
      browserContext({
        targetUrl: 'https://www.douyin.com/',
        scope: ['douyin.com', '*.douyin.com'],
      }),
    );

    expect(issuedClaims(issueToken).allowedDomains).toEqual(['douyin.com', '*.douyin.com']);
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

  it('passes the complete effectiveConfig to the sandbox dispatch payload', async () => {
    const { deps, dispatchSkillJob } = browserHarness({ getProfile: async () => null });
    const effectiveConfig = {
      targetUrl: 'https://www.douyin.com/',
      objective: '抓取前 20 个视频点赞数',
      maxPages: 8,
      scope: ['douyin.com', '*.douyin.com'],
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
 * Issue #23 WP1: there is no fixed step ceiling to raise for a browser step, and the budget
 * now carries the cumulative token soft limit and the 900s active wall-clock default.
 */
describe('startSandboxStep — step budget (Issue #23 WP1)', () => {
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
        browserHumanLoginWaitSec: 300,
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

  it('does not raise maxSteps for a browser step any more', async () => {
    const { deps, dispatchSkillJob, issueSandboxProxyToken } = browserHarness();

    await startSandboxStep(deps, browserContext());

    const dispatched = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      budget: { maxSteps: number; maxTotalTokens?: number };
    };
    // The legacy field is carried through unchanged, but nothing inflates it to 45.
    expect(dispatched.budget.maxSteps).toBe(15);
    expect(dispatched.budget.maxTotalTokens).toBe(1_500_000);
    const proxyBudget = (issueSandboxProxyToken.mock.calls[0]?.[0] as unknown as {
      budget: { maxSteps: number; maxTotalTokens?: number };
    }).budget;
    expect(proxyBudget.maxSteps).toBe(15);
    expect(proxyBudget.maxTotalTokens).toBe(1_500_000);
  });

  it('mints a browser MCP token that outlives the active clock plus a human wait', async () => {
    const { deps, issueToken } = browserHarness();

    await startSandboxStep(deps, browserContext());

    const params = issueToken.mock.calls[0]?.[0] as unknown as { ttlSec: number };
    // Step budget timeout 600 + human wait 300 + 60s buffer.
    expect(params.ttlSec).toBeGreaterThanOrEqual(600 + 300);
  });

  it('DEFAULT_BUDGET carries the 900s wall-clock and 1.5M token defaults', () => {
    expect(DEFAULT_BUDGET.maxTotalTokens).toBe(1_500_000);
    expect(DEFAULT_BUDGET.timeoutSec).toBe(900);
  });

  it('resolves the WP1 defaults from env overrides', () => {
    expect(resolveDefaultMaxTotalTokens({})).toBe(1_500_000);
    expect(
      resolveDefaultMaxTotalTokens({ SECONDLOOP_STEP_MAX_TOTAL_TOKENS: '250000' }),
    ).toBe(250_000);
    expect(resolveDefaultActiveWallclockSec({})).toBe(900);
    expect(
      resolveDefaultActiveWallclockSec({ SECONDLOOP_STEP_MAX_ACTIVE_WALLCLOCK_SEC: '1200' }),
    ).toBe(1200);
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
    (deps as unknown as { credentialResolver?: unknown }).credentialResolver = {
      resolve: async () => ({ supportsVision: 'false' }),
    };

    await startSandboxStep(deps, context());

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as { supportsVision?: string };
    expect(payload.supportsVision).toBe('false');
  });

  it('defaults to unknown when no credential resolver is available', async () => {
    const { deps, dispatchSkillJob } = harness();

    await startSandboxStep(deps, context());

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as { supportsVision?: string };
    expect(payload.supportsVision).toBe('unknown');
  });
});
