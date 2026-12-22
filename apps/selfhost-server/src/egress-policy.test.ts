import { describe, expect, it } from 'vitest';
import type { NodeExecutionContext, ProxyRuleView, StepNode } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { resolveProxyPolicy } from './executors.js';

/**
 * Issue #57 R4 P0-5 / P1-8: the frozen proxy policy carried by the Browser MCP token.
 *
 * - an explicit account binding becomes `egress.subjectKey` so a pool keeps one exit node per
 *   account instead of degenerating to `workspace:<id>`;
 * - `remoteDns` reflects every routed target (default + enabled site rules + pool members),
 *   not only the global default;
 * - a failed settings/rules read fails closed (Chinese error) instead of silently browsing
 *   directly with the host's real egress IP.
 */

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

function rule(overrides: Partial<ProxyRuleView>): ProxyRuleView {
  return {
    id: 'rule-1',
    workspaceId: 'ws-1',
    scope: 'domain',
    pattern: 'example.test',
    targetKind: 'direct',
    targetId: null,
    humanizePacing: false,
    trustCookieDomains: [],
    enabled: true,
    position: 0,
    ...overrides,
  };
}

interface StoreState {
  defaultEgress?: { kind: 'direct' | 'node' | 'pool'; targetId?: string };
  rules?: ProxyRuleView[];
  nodes?: Record<string, { enabled: boolean; remoteDns: boolean } | null>;
  pools?: Record<string, unknown>;
  failSettings?: boolean;
  failRules?: boolean;
}

function harness(state: StoreState = {}) {
  const profile = {
    id: 'profile-acct',
    workspaceId: 'ws-1',
    ownerActorId: 'operator',
    profileKey: 'acct-1',
    displayName: 'Account 1',
    startUrl: 'https://www.douyin.com/',
    allowedDomains: ['douyin.com'],
    status: 'active' as const,
    stateVersion: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const proxy = {
    async getGlobalSettings() {
      if (state.failSettings === true) throw new Error('settings db down');
      return {
        workspaceId: 'ws-1',
        defaultEgress: state.defaultEgress ?? { kind: 'direct' },
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
    },
    async listRules() {
      if (state.failRules === true) throw new Error('rules db down');
      return state.rules ?? [];
    },
    async getNode(_workspaceId: string, nodeId: string) {
      const node = state.nodes?.[nodeId];
      return node === undefined || node === null ? null : { id: nodeId, ...node };
    },
    async getPool(_workspaceId: string, poolId: string) {
      return (state.pools?.[poolId] as never) ?? null;
    },
  };
  const deps = {
    config: {
      actorId: 'operator',
      workspaceId: 'ws-1',
      signingSecret: 'unit-test-secret',
      egressRelayPort: 3111,
      skillsRoot: '/nonexistent',
    },
    browserGateway: { issueToken: () => ({ token: 't', expiresAt: '' }) },
    browserProfileStore: {
      async getProfile(_workspaceId: string, _actorId: string, profileKey: string) {
        return profileKey === profile.profileKey ? profile : null;
      },
    },
    proxy,
  } as unknown as Dependencies;

  const context = {
    runId: 'run-1',
    attempt: 1,
    planned: {
      node: {
        id: 'step-1',
        skillRef: { skillId: 'browser-agent', skillVersion: '0.1.0', variant: BROWSER_VARIANT },
      },
      effectiveConfig: { browserProfileKey: 'acct-1' },
    },
  } as unknown as NodeExecutionContext;
  return { deps, context };
}

describe('resolveProxyPolicy (R4 P0-5 / P1-8)', () => {
  it('writes an explicit profileKey into egress.subjectKey', async () => {
    const { deps, context } = harness({
      defaultEgress: { kind: 'node', targetId: 'n-remote' },
      nodes: { 'n-remote': { enabled: true, remoteDns: true } },
    });
    const policy = await resolveProxyPolicy(deps, context);
    expect(policy).toMatchObject({
      mode: 'relay',
      kind: 'node',
      targetId: 'n-remote',
      subjectKey: 'acct-1',
      remoteDns: true,
    });
  });

  it('does not set subjectKey when no explicit account is bound', async () => {
    const { deps, context } = harness({
      defaultEgress: { kind: 'node', targetId: 'n-remote' },
      nodes: { 'n-remote': { enabled: true, remoteDns: true } },
    });
    const noProfile = {
      ...context,
      planned: { ...context.planned, effectiveConfig: {} },
    } as unknown as NodeExecutionContext;
    const policy = await resolveProxyPolicy(deps, noProfile);
    expect(policy).not.toBeUndefined();
    expect(policy?.subjectKey).toBeUndefined();
  });

  it('derives remoteDns from every routed target, including site rules (not only defaultEgress)', async () => {
    const { deps, context } = harness({
      defaultEgress: { kind: 'direct' },
      rules: [rule({ targetKind: 'node', targetId: 'n-remote' })],
      nodes: { 'n-remote': { enabled: true, remoteDns: true } },
    });
    expect((await resolveProxyPolicy(deps, context))?.remoteDns).toBe(true);

    const mixed = harness({
      defaultEgress: { kind: 'node', targetId: 'n-remote' },
      rules: [
        rule({ id: 'rule-local', pattern: 'local.test', targetKind: 'node', targetId: 'n-local' }),
      ],
      nodes: {
        'n-remote': { enabled: true, remoteDns: true },
        'n-local': { enabled: true, remoteDns: false },
      },
    });
    const mixedPolicy = await resolveProxyPolicy(mixed.deps, mixed.context);
    expect(mixedPolicy?.remoteDns).toBeUndefined();
  });

  it('keeps class L for a pool unless every enabled member is remote-DNS', async () => {
    const pool = (nodes: Array<{ nodeId: string }>) => ({
      id: 'pool-1',
      workspaceId: 'ws-1',
      name: 'pool',
      mode: 'static_nodes',
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
      enabled: true,
      nodes: nodes.map((node, position) => ({ ...node, weight: 1, position })),
    });
    const state = {
      defaultEgress: { kind: 'pool' as const, targetId: 'pool-1' },
      nodes: {
        'n-remote': { enabled: true, remoteDns: true },
        'n-local': { enabled: true, remoteDns: false },
      },
      pools: {
        'pool-1': pool([{ nodeId: 'n-remote' }]),
      },
    };
    const remote = harness(state);
    expect((await resolveProxyPolicy(remote.deps, remote.context))?.remoteDns).toBe(true);

    const mixed = harness({
      ...state,
      pools: { 'pool-1': pool([{ nodeId: 'n-remote' }, { nodeId: 'n-local' }]) },
    });
    expect((await resolveProxyPolicy(mixed.deps, mixed.context))?.remoteDns).toBeUndefined();
  });

  it('fails closed with a Chinese error when settings or rules cannot be read', async () => {
    const badSettings = harness({ failSettings: true });
    await expect(resolveProxyPolicy(badSettings.deps, badSettings.context)).rejects.toThrow(
      /读取代理与反爬配置失败.*fail-closed/u,
    );
    const badRules = harness({ failRules: true });
    await expect(resolveProxyPolicy(badRules.deps, badRules.context)).rejects.toThrow(
      /读取代理与反爬配置失败.*fail-closed/u,
    );
  });
});
