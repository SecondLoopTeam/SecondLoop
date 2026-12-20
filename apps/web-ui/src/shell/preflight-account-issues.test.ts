import { describe, expect, it } from 'vitest';
import type {
  BrowserAccountEnvironment,
  EnvironmentVariableMeta,
  GraphIR,
  PreflightReport,
} from '@secondloop/core';
import { buildAccountPreflight } from './preflight-account-issues.js';

/**
 * P1-3: the 3A account-selection dialog must scope its candidates to the block's target
 * domain, so a same-named account on another site never appears (or gets chosen) here.
 */

function account(
  overrides: Partial<BrowserAccountEnvironment> & Pick<BrowserAccountEnvironment, 'profileKey' | 'alias'>,
): BrowserAccountEnvironment {
  return {
    workspaceId: 'ws',
    ownerActorId: 'op',
    domainBindings: [],
    status: 'active',
    loginMethod: 'interactive_local',
    legacyAuto: false,
    stateVersion: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const graph: GraphIR = {
  graphId: 'g',
  version: 1,
  blackboardSchemaVersion: 1,
  nodes: [
    {
      id: 's1',
      nodeType: 'step',
      label: '采集抖音',
      kind: 'skill',
      executionTier: 'fast',
      inputs: [],
      outputs: [],
      config: { targetUrl: 'https://www.douyin.com' },
      budget: { maxTokens: 1024 },
    },
  ],
  edges: [],
};

const report: PreflightReport = {
  blocks: [
    {
      id: 'block:browser:s1:account-ambiguous:douyin.com',
      severity: 'block',
      category: 'browser',
      title: '网站账号需明确选择',
      message: '',
      candidates: ['主号', '自动会话'],
    },
  ],
  suggestions: [],
  blockedEdgeIds: [],
};

const variables: EnvironmentVariableMeta[] = [];

describe('buildAccountPreflight — cross-site alias isolation (P1-3)', () => {
  it('only offers accounts bound to the block target domain', () => {
    const accounts = [
      account({ profileKey: 'douyin-main', alias: '主号', domainBindings: ['douyin.com'] }),
      account({ profileKey: 'xhs-main', alias: '主号', domainBindings: ['xiaohongshu.com'] }),
      account({ profileKey: 'auto.douyin.com', alias: '自动会话', legacyAuto: true }),
    ];
    const model = buildAccountPreflight({ report, graph, accounts, variables });
    expect(model.groups).toHaveLength(1);
    const keys = model.groups[0]?.candidates.map((candidate) => candidate.profileKey) ?? [];
    expect(keys).toContain('douyin-main');
    expect(keys).toContain('auto.douyin.com');
    // The same-named 小红书 account must never leak into the 抖音 dialog.
    expect(keys).not.toContain('xhs-main');
  });
});
