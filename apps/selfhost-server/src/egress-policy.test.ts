import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { NodeExecutionContext, ProxyRuleView, StepNode } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { filterLocalEgressRelayRules } from './deps.js';
import { resolveProxyPolicy } from './executors.js';
import { registerProxyRoutes } from './proxy-routes.js';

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


describe('localEgressOnly proxy write guardrails (Issue #184)', () => {
  function proxyHarness(
    localEgressOnly: boolean | undefined,
    existingRules: unknown[] = [],
  ) {
    const calls = {
      settings: [] as unknown[],
      rules: [] as unknown[],
    };
    const store = {
      async getGlobalSettings() {
        return { workspaceId: 'ws-1', defaultEgress: { kind: 'direct' } };
      },
      async listNodes() {
        return [];
      },
      async listPools() {
        return [];
      },
      async listRules() {
        return existingRules;
      },
      async listTrust() {
        return [];
      },
      async putGlobalSettings(_workspaceId: string, input: unknown) {
        calls.settings.push(input);
        return { workspaceId: 'ws-1', ...(input as Record<string, unknown>) };
      },
      async replaceRules(_workspaceId: string, rules: unknown) {
        calls.rules.push(rules);
        return rules;
      },
    };
    const deps = {
      config: {
        workspaceId: 'ws-1',
        actorId: 'operator',
        modules: { browser: { adapter: localEgressOnly === false ? 'container' : 'local' } },
      },
      auth: {
        verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }),
      },
      proxy: store,
      ...(localEgressOnly === undefined ? {} : { localEgressOnly }),
    } as unknown as Dependencies;
    const api = new Hono();
    registerProxyRoutes(api, deps, localEgressOnly === undefined ? {} : { localEgressOnly });
    return { api, calls };
  }

  async function putJson(api: Hono, path: string, body: unknown): Promise<Response> {
    return await api.request(
      new Request(`http://127.0.0.1${path}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  }

  it('rejects non-direct default egress writes with 409 egress_unsupported_in_local_mode', async () => {
    const { api, calls } = proxyHarness(true);
    const response = await putJson(api, '/proxy/settings', {
      defaultEgressKind: 'node',
      defaultEgressTargetId: 'n-1',
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: '桌面端暂未支持容器隧道转发，请保持本机直连',
      code: 'egress_unsupported_in_local_mode',
    });
    expect(calls.settings).toEqual([]);
  });

  it('still allows pure direct settings writes', async () => {
    const { api, calls } = proxyHarness(true);
    const response = await putJson(api, '/proxy/settings', {
      defaultEgressKind: 'direct',
      headfulModeAck: true,
    });
    expect(response.status).toBe(200);
    expect(calls.settings).toHaveLength(1);
  });

  it('rejects enabled non-direct rules and allows direct/disabled rules for cleanup', async () => {
    const { api, calls } = proxyHarness(true);
    const rejected = await putJson(api, '/proxy/rules', {
      rules: [
        { scope: 'domain', pattern: 'a.test', targetKind: 'node', targetId: 'n-1', enabled: true },
      ],
    });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({
      error: '桌面端暂未支持按站点隧道转发，请保持本机直连',
      code: 'egress_unsupported_in_local_mode',
    });
    expect(calls.rules).toEqual([]);

    const allowed = await putJson(api, '/proxy/rules', {
      rules: [
        { scope: 'domain', pattern: 'a.test', targetKind: 'direct', targetId: null, enabled: true },
        { scope: 'domain', pattern: 'b.test', targetKind: 'node', targetId: 'n-1', enabled: false },
      ],
    });
    expect(allowed.status).toBe(200);
    expect(calls.rules).toHaveLength(1);
  });

  it('allows deleting a legacy offending rule and preserving an unchanged one', async () => {
    const legacy = {
      id: 'legacy-node',
      scope: 'domain',
      pattern: 'old.test',
      targetKind: 'node',
      targetId: 'n-1',
      enabled: true,
    };
    const { api, calls } = proxyHarness(true, [legacy]);
    const deleteResponse = await putJson(api, '/proxy/rules', {
      rules: [
        { scope: 'domain', pattern: 'direct.test', targetKind: 'direct', targetId: null, enabled: true },
      ],
    });
    expect(deleteResponse.status).toBe(200);
    expect(calls.rules).toHaveLength(1);

    const preserveResponse = await putJson(api, '/proxy/rules', { rules: [legacy] });
    expect(preserveResponse.status).toBe(200);
    expect(calls.rules).toHaveLength(2);
  });

  it('allows disabling a legacy offending rule but rejects re-enabling or retargeting it', async () => {
    const legacy = {
      id: 'legacy-node',
      scope: 'domain',
      pattern: 'old.test',
      targetKind: 'node',
      targetId: 'n-1',
      enabled: true,
    };
    const disabled = { ...legacy, enabled: false };
    const { api, calls } = proxyHarness(true, [legacy]);
    const disableResponse = await putJson(api, '/proxy/rules', { rules: [disabled] });
    expect(disableResponse.status).toBe(200);
    expect(calls.rules).toHaveLength(1);

    const retarget = await putJson(api, '/proxy/rules', {
      rules: [{ ...legacy, targetId: 'n-2' }],
    });
    expect(retarget.status).toBe(409);
    expect(await retarget.json()).toMatchObject({
      code: 'egress_unsupported_in_local_mode',
    });

    const disabledHarness = proxyHarness(true, [disabled]);
    const reenable = await putJson(disabledHarness.api, '/proxy/rules', {
      rules: [legacy],
    });
    expect(reenable.status).toBe(409);
    expect(disabledHarness.calls.rules).toEqual([]);
  });

  it('keeps non-direct writes allowed when localEgressOnly is false', async () => {
    const { api, calls } = proxyHarness(false);
    const response = await putJson(api, '/proxy/settings', {
      defaultEgressKind: 'pool',
      defaultEgressTargetId: 'p-1',
    });
    expect(response.status).toBe(200);
    expect(calls.settings).toHaveLength(1);
  });

  it('overview carries localEgressOnly boolean', async () => {
    const local = proxyHarness(true);
    const localResponse = await local.api.request(new Request('http://127.0.0.1/proxy/overview'));
    expect(localResponse.status).toBe(200);
    expect(((await localResponse.json()) as { localEgressOnly: boolean }).localEgressOnly).toBe(true);

    const remote = proxyHarness(false);
    const remoteResponse = await remote.api.request(new Request('http://127.0.0.1/proxy/overview'));
    expect(((await remoteResponse.json()) as { localEgressOnly: boolean }).localEgressOnly).toBe(false);
  });

  it('filters disabled and direct rules out of the local egress relay guardrail', () => {
    const rules = [
      rule({ id: 'disabled-node', enabled: false, targetKind: 'node', targetId: 'n-1' }),
      rule({ id: 'direct-default', enabled: true, targetKind: 'direct', targetId: null }),
      rule({ id: 'enabled-node', enabled: true, targetKind: 'node', targetId: 'n-1' }),
      rule({ id: 'enabled-pool', enabled: true, targetKind: 'pool', targetId: 'p-1' }),
    ];
    expect(filterLocalEgressRelayRules(rules).map((entry) => entry.id)).toEqual([
      'enabled-node',
      'enabled-pool',
    ]);
  });
});
