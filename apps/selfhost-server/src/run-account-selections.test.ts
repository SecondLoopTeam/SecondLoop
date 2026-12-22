import { describe, expect, it, vi } from 'vitest';
import type { GraphIR } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { applyAccountSelections, createApiRoutes, validateAccountSelections } from './routes.js';

/**
 * Per-run browser-account overrides (Issue #47 3A).
 *
 * The pre-run dialog's 「不勾选：仅本次运行生效」 path must reach the run without rewriting the
 * draft, and a bad key must fail before the run starts with a readable reason. These tests pin
 * both: the pure fold leaves the draft untouched, and the route validates against the live
 * workspace account list.
 */

function graph(): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'a-brief', nodeType: 'artifact', label: 'Brief', dataType: { media: 'markdown', cardinality: 'single' } },
      {
        id: 's-browse',
        nodeType: 'step',
        label: '采集抖音后台',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
        inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        config: {},
        budget: { maxTokens: 8192 },
      },
      { id: 'a-out', nodeType: 'artifact', label: 'Out', dataType: { media: 'json', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e1', source: 'a-brief', target: 's-browse', direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e2', source: 's-browse', target: 'a-out', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

const active = { profileKey: 'acct-main', alias: '抖音主号', status: 'active' as const };
const expired = { profileKey: 'acct-old', alias: '抖音老号', status: 'expired' as const };
const pending = { profileKey: 'acct-pending', alias: '抖音新号', status: 'pending_login' as const };

function harness(accounts: ReadonlyArray<Record<string, unknown>>) {
  const triggerRun = vi.fn(async (_params: Record<string, unknown>) => undefined);
  const current = {
    graph: graph(),
    blackboard: { version: 1, contentHash: 'bb', entries: {}, assetUris: {} },
    positions: {},
    revision: 1,
    canUndo: false,
    canRedo: false,
  };
  const deps = {
    config: {
      workspaceId: 'ws',
      actorId: 'op',
      signingSecret: 'secret',
      llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
      imageModel: 'gpt-image-2',
    },
    auth: { verifyRequest: async () => ({ actorId: 'op', workspaceId: 'ws', role: 'owner' }) },
    workbench: {
      load: async () => current,
      canUndo: async () => false,
      canRedo: async () => false,
    },
    workflows: { latest: async () => null },
    browserAccount: { list: async () => accounts },
    // The Issue #64 run gate requires a model catalogue; this step follows the default llm.
    catalog: {
      listProviders: async () => [
        { id: 'p-default', name: '默认渠道', protocol: 'openai', baseUrl: '', hasApiKey: true, enabled: true, sortOrder: 0, source: 'db', modelCounts: { llm: 1, image: 0, tts: 0, asr: 0, video: 0 }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      ],
      listModels: async () => [
        {
          id: 'm-default',
          providerId: 'p-default',
          providerName: '默认渠道',
          modelKey: 'gpt-4o-mini',
          displayName: 'GPT-4o mini',
          kind: 'llm',
          protocol: 'openai',
          protocolInherited: true,
          capabilities: { vision: 'unknown', toolCall: true, reasoning: { supported: false, tiers: [] }, inputModalities: ['text'], outputModalities: ['text'] },
          defaults: {},
          visionState: 'unknown',
          enabled: true,
          sortOrder: 0,
          source: 'db',
        },
      ],
      readDefaults: async () => ({ llmModelId: 'm-default' }),
      ready: async (refs: string[]) => refs.map((ref) => ({ ref, ok: true })),
    },
    durableRunner: { runner: { triggerRun } },
  } as unknown as Dependencies;
  return { app: createApiRoutes(deps), triggerRun, current };
}

function runRequest(body: Record<string, unknown>): Request {
  return new Request('http://127.0.0.1/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('applyAccountSelections', () => {
  it('folds the override into the snapshot step config without mutating the draft', () => {
    const draft = graph();
    const snapshot = applyAccountSelections(draft, { 's-browse': 'acct-main' });

    const snapshotStep = snapshot.nodes.find((node) => node.id === 's-browse');
    expect(snapshotStep?.nodeType === 'step' ? snapshotStep.config['browserProfileKey'] : undefined).toBe('acct-main');

    const draftStep = draft.nodes.find((node) => node.id === 's-browse');
    expect(draftStep?.nodeType === 'step' ? draftStep.config['browserProfileKey'] : undefined).toBeUndefined();
  });

  it('ignores blank keys and leaves non-step nodes alone', () => {
    const draft = graph();
    expect(applyAccountSelections(draft, { 's-browse': '  ' })).toBe(draft);
    const snapshot = applyAccountSelections(draft, { 'a-brief': 'acct-main' });
    expect(snapshot.nodes.find((node) => node.id === 'a-brief')).toEqual(
      draft.nodes.find((node) => node.id === 'a-brief'),
    );
  });
});

describe('validateAccountSelections', () => {
  it('accepts an active account and rejects an unknown key with a readable message', () => {
    expect(validateAccountSelections(graph(), [active], { 's-browse': 'acct-main' }, Date.now())).toBeNull();
    const error = validateAccountSelections(graph(), [active], { 's-browse': 'ghost' }, Date.now());
    expect(error).toContain('不存在');
  });

  it('rejects an expired / pending account and a non-step node', () => {
    expect(validateAccountSelections(graph(), [expired], { 's-browse': 'acct-old' }, Date.now())).toContain('已过期');
    expect(validateAccountSelections(graph(), [pending], { 's-browse': 'acct-pending' }, Date.now())).toContain('尚未登录');
    expect(validateAccountSelections(graph(), [active], { 'a-brief': 'acct-main' }, Date.now())).toContain('不存在');
  });
});

describe('POST /runs accountSelections', () => {
  it('starts the run with the override folded into the frozen snapshot', async () => {
    const { app, triggerRun, current } = harness([active]);
    const response = await app.request(runRequest({ graphId: 'g', accountSelections: { 's-browse': 'acct-main' } }));

    expect(response.status).toBe(201);
    expect(triggerRun).toHaveBeenCalledTimes(1);
    const call = triggerRun.mock.calls[0]![0];
    const snapshot = call['graphSnapshot'] as GraphIR;
    const step = snapshot.nodes.find((node) => node.id === 's-browse');
    expect(step?.nodeType === 'step' ? step.config['browserProfileKey'] : undefined).toBe('acct-main');

    // The saved draft on the server is untouched — the choice is this-run-only.
    const draftStep = current.graph.nodes.find((node) => node.id === 's-browse');
    expect(draftStep?.nodeType === 'step' ? draftStep.config['browserProfileKey'] : undefined).toBeUndefined();
  });

  it('refuses an unknown / expired / pending account before triggering the run', async () => {
    for (const [accounts, key, fragment] of [
      [[active], 'ghost', '不存在'],
      [[expired], 'acct-old', '已过期'],
      [[pending], 'acct-pending', '尚未登录'],
    ] as const) {
      const { app, triggerRun } = harness([...accounts]);
      const response = await app.request(runRequest({ graphId: 'g', accountSelections: { 's-browse': key } }));
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain(fragment);
      expect(triggerRun).not.toHaveBeenCalled();
    }
  });
});

describe('validateAccountSelections — domain coverage (P1-3)', () => {
  function graphWithTarget(targetUrl: string): GraphIR {
    const base = graph();
    return {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === 's-browse' && node.nodeType === 'step'
          ? { ...node, config: { targetUrl } }
          : node,
      ),
    };
  }

  const douyin = {
    profileKey: 'acct-douyin',
    alias: '主号',
    status: 'active' as const,
    domainBindings: ['douyin.com'],
    legacyAuto: false,
  };
  const xhs = {
    profileKey: 'acct-xhs',
    alias: '主号',
    status: 'active' as const,
    domainBindings: ['xiaohongshu.com'],
    legacyAuto: false,
  };

  it('accepts an account bound to the node target and rejects a cross-site same-named account', () => {
    const g = graphWithTarget('https://www.douyin.com');
    expect(
      validateAccountSelections(g, [douyin], { 's-browse': 'acct-douyin' }, Date.now()),
    ).toBeNull();
    const error = validateAccountSelections(g, [xhs], { 's-browse': 'acct-xhs' }, Date.now());
    expect(error).toContain('不属于');
  });

  it('treats a legacy auto.<domain> row as covering its site', () => {
    const legacy = {
      profileKey: 'auto.douyin.com',
      alias: '自动会话',
      status: 'active' as const,
      domainBindings: [] as string[],
      legacyAuto: true,
    };
    const g = graphWithTarget('https://douyin.com');
    expect(
      validateAccountSelections(g, [legacy], { 's-browse': 'auto.douyin.com' }, Date.now()),
    ).toBeNull();
  });
});
