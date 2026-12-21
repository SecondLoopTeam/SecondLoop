import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  DataTypeSpec,
  GraphIR,
  GraphNode,
  PortSpec,
  PreflightBrowserAccount,
  PreflightInput,
  ProviderSettingsView,
  SettingsResponse,
  SkillSummary,
  StepNode,
} from '../index.js';
import { evaluatePreflight } from './preflight.js';

/**
 * The 3A same-site multi-account findings (Issue #47 §3).
 *
 * These live in their own file so the contract is explicit: an unbound browser step whose
 * target site has two or more non-deleted named accounts (legacy `auto.<domain>` rows included)
 * is a *blocking* `account_ambiguous`; a single account keeps the zero-friction auto-reuse; and
 * a bound account that is missing / expired / pending is a gentle, non-blocking hint.
 */

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: MD };
}

function artifact(id: string, label: string): ArtifactNode {
  return { id, nodeType: 'artifact', label, dataType: MD };
}

function step(overrides: Partial<StepNode> & Pick<StepNode, 'id' | 'label'>): StepNode {
  return {
    nodeType: 'step',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
    inputs: [port('in')],
    outputs: [port('out')],
    config: {},
    budget: { maxTokens: 8192 },
    ...overrides,
  };
}

function browserStep(config: Record<string, unknown>): StepNode {
  return step({
    id: 'step-browser',
    label: '采集抖音后台',
    executionTier: 'fast',
    skillRef: { skillId: 'browser-skill', skillVersion: '1.0.0' },
    config,
  });
}

function graph(nodes: GraphNode[], edges: GraphIR['edges']): GraphIR {
  return { graphId: 'graph-preflight', version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

function stepGraph(node: StepNode): GraphIR {
  const entryId = `${node.id}-entry`;
  const outId = `${node.id}-out`;
  const inputSlot = node.inputs[0]?.slot ?? 'in';
  const outputSlot = node.outputs[0]?.slot ?? 'out';
  return graph(
    [artifact(entryId, '入口素材'), node, artifact(outId, '产物')],
    [
      { id: `${node.id}-e-in`, source: entryId, target: node.id, direction: 'artifact_to_step', slot: inputSlot, kind: 'data' },
      { id: `${node.id}-e-out`, source: node.id, target: outId, direction: 'step_to_artifact', slot: outputSlot, kind: 'data' },
    ],
  );
}

function skill(name: string, overrides: Partial<SkillSummary> = {}): SkillSummary {
  return {
    uri: `skill://${name}`,
    name,
    description: '',
    role: 'business',
    allowedTools: [],
    executionTier: 'agentic',
    inputs: [],
    outputs: [],
    configSchema: [],
    ...overrides,
  };
}

function providerView(): ProviderSettingsView {
  return {
    protocol: 'openai',
    baseUrl: 'https://example.com/v1',
    defaultModel: 'model',
    hasApiKey: true,
    source: 'ui',
    inheritAgent: false,
    advancedParams: {},
  };
}

function settings(): SettingsResponse {
  return {
    agent: providerView(),
    fastText: providerView(),
    image: providerView(),
    ready: { agent: true, fastText: true, image: true },
  };
}

function input(overrides: Partial<PreflightInput> & Pick<PreflightInput, 'graph'>): PreflightInput {
  return {
    settings: settings(),
    skills: [
      skill('writer'),
      skill('browser-skill', { allowedTools: ['browser_goto'], executionTier: 'fast' }),
    ],
    skillsUnavailable: false,
    browserProfiles: [],
    ...overrides,
  };
}

function account(
  overrides: Partial<PreflightBrowserAccount> &
    Pick<PreflightBrowserAccount, 'profileKey' | 'alias'>,
): PreflightBrowserAccount {
  return { domainBindings: [], status: 'active', legacyAuto: false, ...overrides };
}

function accountBlocks(report: ReturnType<typeof evaluatePreflight>) {
  return report.blocks.filter((item) => item.id.includes('account-ambiguous'));
}

describe('evaluatePreflight 3A multi-account ambiguity', () => {
  it('blocks an unbound step targeting a site with two accounts (legacy auto counts)', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep({ targetUrl: 'https://www.douyin.com' })),
        accounts: [
          account({ profileKey: 'douyin-main', alias: '抖音主号', domainBindings: ['douyin.com'] }),
          // A legacy row has no operator-set bindings; its site comes from `auto.<domain>`.
          account({ profileKey: 'auto.douyin.com', alias: '抖音自动会话', legacyAuto: true }),
        ],
      }),
    );
    const block = accountBlocks(report);
    expect(block).toHaveLength(1);
    expect(block[0]).toMatchObject({ severity: 'block', category: 'browser', title: '网站账号需明确选择' });
    expect(block[0]?.candidates).toEqual(['抖音主号', '抖音自动会话']);
  });

  it('keeps zero-friction auto reuse when the target site has exactly one account', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep({ targetUrl: 'https://www.douyin.com' })),
        accounts: [account({ profileKey: 'douyin-main', alias: '抖音主号', domainBindings: ['douyin.com'] })],
      }),
    );
    expect(accountBlocks(report)).toHaveLength(0);
    expect(report.blocks.filter((item) => item.category === 'browser')).toHaveLength(0);
  });

  it('blocks a URL-less step when the workspace has only one site and it has two accounts', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep({})),
        accounts: [
          account({ profileKey: 'douyin-main', alias: '抖音主号', domainBindings: ['douyin.com'] }),
          account({ profileKey: 'profile-douyin-b', alias: '抖音测试号', domainBindings: ['www.douyin.com'] }),
        ],
      }),
    );
    expect(accountBlocks(report)).toHaveLength(1);
    expect(accountBlocks(report)[0]?.candidates).toEqual(['抖音主号', '抖音测试号']);
  });

  it('does not guess across several sites when the step declares no target', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep({})),
        accounts: [
          account({ profileKey: 'douyin-main', alias: '抖音主号', domainBindings: ['douyin.com'] }),
          account({ profileKey: 'profile-douyin-b', alias: '抖音测试号', domainBindings: ['douyin.com'] }),
          account({ profileKey: 'xhs-main', alias: '小红书主号', domainBindings: ['xiaohongshu.com'] }),
        ],
      }),
    );
    expect(accountBlocks(report)).toHaveLength(0);
  });
});

describe('evaluatePreflight bound-account hints', () => {
  it('suggests re-login when the bound account is pending_login (never blocks it)', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep({ browserProfileKey: 'acc-1' })),
        accounts: [account({ profileKey: 'acc-1', alias: '抖音主号', status: 'pending_login' })],
      }),
    );
    expect(accountBlocks(report)).toHaveLength(0);
    const item = report.suggestions.find((entry) => entry.id.includes('account-pending-login'));
    expect(item).toMatchObject({ severity: 'suggest', category: 'browser', title: '网站账号待登录' });
  });

  it('suggests re-login when the bound account is expired', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep({ browserProfileKey: 'acc-1' })),
        accounts: [account({ profileKey: 'acc-1', alias: '抖音主号', status: 'expired' })],
      }),
    );
    const item = report.suggestions.find((entry) => entry.id.includes('account-expired'));
    expect(item).toMatchObject({ severity: 'suggest', category: 'browser', title: '网站账号已过期' });
  });

  it('suggests re-selection when the bound account does not exist', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep({ browserProfileKey: 'acc-missing' })),
        accounts: [account({ profileKey: 'acc-1', alias: '抖音主号' })],
      }),
    );
    const item = report.suggestions.find((entry) => entry.id.includes('account-missing'));
    expect(item).toMatchObject({ severity: 'suggest', category: 'browser', title: '绑定的网站账号不存在' });
  });

  it('says nothing when the bound account is active', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep({ browserProfileKey: 'acc-1' })),
        accounts: [account({ profileKey: 'acc-1', alias: '抖音主号', status: 'active' })],
      }),
    );
    expect(accountBlocks(report)).toHaveLength(0);
    expect(report.suggestions.filter((item) => item.category === 'browser')).toHaveLength(0);
  });
});

describe('evaluatePreflight backward compatibility without accounts', () => {
  it('keeps the legacy browserProfiles suggestion when accounts is absent', () => {
    const report = evaluatePreflight(
      input({ graph: stepGraph(browserStep({ browserProfileKey: 'acc-missing' })) }),
    );
    expect(
      report.suggestions.some((item) => item.id === 'suggest:browser:step-browser:missing-account'),
    ).toBe(true);
  });
});
