import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  BrowserAccountEnvironment,
  EnvironmentVariableMeta,
  GraphIR,
  PreflightReport,
  StepNode,
} from '@secondloop/core';
import {
  buildAccountPreflight,
  computeEnvIssues,
  isAccountAmbiguousBlock,
  planAccountSelections,
} from './preflight-account-issues.js';
import { PreflightAccountDialog } from './PreflightAccountDialog.js';

/**
 * The 3A environment confirmation: the pure model that decides what the operator still has to
 * resolve, and the dialog that renders it. The package has no DOM testing library, so the
 * dialog is asserted through its static markup — enough to pin the copy, the disabled state
 * and the "single account stays quiet" contract.
 */

const envMeta = (overrides: Partial<EnvironmentVariableMeta>): EnvironmentVariableMeta => ({
  key: 'XHS_API_TOKEN',
  scope: 'workspace',
  kind: 'secret',
  status: 'pending',
  filled: false,
  deliveryMode: 'sandbox_env',
  version: 1,
  updatedAt: '2026-01-01T00:00:00.000Z',
  updatedBy: { type: 'user', actorId: 'u' },
  ...overrides,
});

const account = (
  overrides: Partial<BrowserAccountEnvironment> & Pick<BrowserAccountEnvironment, 'profileKey' | 'alias'>,
): BrowserAccountEnvironment => ({
  workspaceId: 'w',
  ownerActorId: 'u',
  domainBindings: ['douyin.com'],
  status: 'active',
  loginMethod: 'interactive_local',
  legacyAuto: false,
  stateVersion: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

function step(config: Record<string, unknown>): StepNode {
  return {
    id: 'step-browser',
    nodeType: 'step',
    label: '采集抖音后台',
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: 'browser-skill', skillVersion: '1.0.0' },
    inputs: [],
    outputs: [],
    config,
    budget: { maxTokens: 8192 },
  };
}

function graph(config: Record<string, unknown>): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [step(config)],
    edges: [],
  };
}

const ambiguousReport: PreflightReport = {
  blocks: [
    {
      id: 'block:browser:step-browser:account-ambiguous:douyin.com',
      severity: 'block',
      category: 'browser',
      title: '网站账号需明确选择',
      message: '需要选择账号',
      action: { kind: 'open-accounts' },
      candidates: ['抖音主号', '抖音测试号'],
    },
  ],
  suggestions: [],
  blockedEdgeIds: [],
};

describe('preflight account issues', () => {
  it('groups the same-site candidates by the block id and keeps their status', () => {
    const model = buildAccountPreflight({
      report: ambiguousReport,
      graph: graph({ targetUrl: 'https://www.douyin.com' }),
      accounts: [
        account({ profileKey: 'douyin-main', alias: '抖音主号', status: 'active' }),
        account({ profileKey: 'douyin-test', alias: '抖音测试号', status: 'expired' }),
      ],
      variables: [],
    });
    expect(model.groups).toHaveLength(1);
    expect(model.groups[0]?.nodeId).toBe('step-browser');
    expect(model.groups[0]?.domain).toBe('douyin.com');
    expect(model.groups[0]?.candidates.map((candidate) => candidate.alias)).toEqual([
      '抖音主号',
      '抖音测试号',
    ]);
    expect(model.groups[0]?.candidates[1]?.status).toBe('expired');
  });

  it('flags a referenced secret that is still a pending placeholder, ignoring unused rows', () => {
    const issues = computeEnvIssues(
      graph({
        envBindings: { XHS_API_TOKEN: { kind: 'secret', ref: 'XHS_API_TOKEN' } },
        objective: '采集后写到 {{env:FEISHU_TABLE}}',
      }),
      [
        envMeta({ key: 'XHS_API_TOKEN', status: 'pending', filled: false }),
        envMeta({ key: 'FEISHU_TABLE', status: 'ready', filled: true }),
        envMeta({ key: 'UNUSED_TOKEN', status: 'pending', filled: false }),
      ],
    );
    expect(issues.map((issue) => issue.key)).toEqual(['XHS_API_TOKEN']);
    expect(issues[0]?.status).toBe('pending');
    expect(issues[0]?.kind).toBe('secret');
  });

  it('reports a referenced variable that has no stored row at all as missing', () => {
    const issues = computeEnvIssues(
      graph({ objective: 'use {{env:MISSING_KEY}}' }),
      [],
    );
    expect(issues).toEqual([{ key: 'MISSING_KEY', kind: 'secret', status: 'missing' }]);
  });

  it('recognises the ambiguous block id', () => {
    expect(isAccountAmbiguousBlock(ambiguousReport.blocks[0]!)).toBe(true);
    expect(
      isAccountAmbiguousBlock({
        id: 'block:structure:empty',
        severity: 'block',
        category: 'structure',
        title: 'x',
        message: 'y',
      }),
    ).toBe(false);
  });
});

describe('planAccountSelections', () => {
  it('writes back only the save-as-default picks', () => {
    const plan = planAccountSelections(graph({}), [
      { nodeId: 'step-browser', profileKey: 'douyin-main', saveAsDefault: true },
    ]);
    expect(plan.mutations).toEqual([
      {
        kind: 'updateStep',
        nodeId: 'step-browser',
        patch: { config: { browserProfileKey: 'douyin-main' } },
      },
    ]);
    expect(plan.overrides).toEqual({});
  });

  it('keeps a this-run-only pick as an override and leaves the draft untouched', () => {
    const draft = graph({});
    const plan = planAccountSelections(draft, [
      { nodeId: 'step-browser', profileKey: 'douyin-test', saveAsDefault: false },
    ]);
    expect(plan.mutations).toHaveLength(0);
    expect(plan.overrides).toEqual({ 'step-browser': 'douyin-test' });
    const step = draft.nodes[0];
    expect(step?.nodeType === 'step' ? step.config['browserProfileKey'] : undefined).toBeUndefined();
  });

  it('ignores unknown nodes and blank keys', () => {
    const plan = planAccountSelections(graph({}), [
      { nodeId: 'missing', profileKey: 'x', saveAsDefault: false },
      { nodeId: 'step-browser', profileKey: '  ', saveAsDefault: false },
    ]);
    expect(plan.mutations).toHaveLength(0);
    expect(plan.overrides).toEqual({});
  });
});

describe('PreflightAccountDialog', () => {
  it('stays quiet on a single / unambiguous environment (renders nothing)', () => {
    const html = renderToStaticMarkup(
      React.createElement(PreflightAccountDialog, {
        model: { groups: [], envIssues: [], loginIssues: [] },
        onCancel: () => undefined,
        onConfirm: () => undefined,
        onOpenSettings: () => undefined,
      }),
    );
    expect(html).toBe('');
  });

  it('lists candidates, disables expired ones and keeps confirm disabled until resolved', () => {
    const model = buildAccountPreflight({
      report: ambiguousReport,
      graph: graph({ targetUrl: 'https://www.douyin.com' }),
      accounts: [
        account({ profileKey: 'douyin-main', alias: '抖音主号', status: 'active' }),
        account({ profileKey: 'douyin-test', alias: '抖音测试号', status: 'expired' }),
      ],
      variables: [],
    });
    const html = renderToStaticMarkup(
      React.createElement(PreflightAccountDialog, {
        model,
        onCancel: () => undefined,
        onConfirm: () => undefined,
        onOpenSettings: () => undefined,
      }),
    );
    expect(html).toContain('运行前请确认运行环境');
    expect(html).toContain('抖音主号');
    expect(html).toContain('抖音测试号');
    expect(html).toContain('已过期');
    expect(html).toContain('去重新登录');
    expect(html).toContain('同时保存为本工作流的默认账号');
    // No account chosen yet: the footer explains why it cannot start and disables confirm.
    expect(html).toContain('请先选择要使用的网站账号');
    expect(html).toContain('disabled');
  });

  it('spells out the env-var reason and disables confirm while something is missing', () => {
    const model = buildAccountPreflight({
      report: { blocks: [], suggestions: [], blockedEdgeIds: [] },
      graph: graph({ envBindings: { XHS_API_TOKEN: { kind: 'secret', ref: 'XHS_API_TOKEN' } } }),
      accounts: [],
      variables: [envMeta({ status: 'pending', filled: false })],
    });
    const html = renderToStaticMarkup(
      React.createElement(PreflightAccountDialog, {
        model,
        onCancel: () => undefined,
        onConfirm: () => undefined,
        onOpenSettings: () => undefined,
      }),
    );
    expect(html).toContain('XHS_API_TOKEN');
    expect(html).toContain('待补填环境变量');
    expect(html).toContain('去设置中心填写');
    expect(html).toContain('需先补填环境变量后才可运行');
    expect(html).toContain('disabled');
  });

  it('keeps the expired account row operable: no row-wide opacity, high-contrast relogin, disabled radio', () => {
    const model = buildAccountPreflight({
      report: ambiguousReport,
      graph: graph({ targetUrl: 'https://www.douyin.com' }),
      accounts: [
        account({ profileKey: 'douyin-main', alias: '抖音主号', status: 'active' }),
        account({
          profileKey: 'douyin-test',
          alias: '抖音测试号',
          status: 'expired',
          lastVerifiedAt: '2026-01-15T00:00:00.000Z',
          description: '已过期，请重新登录',
        }),
      ],
      variables: [],
    });
    const html = renderToStaticMarkup(
      React.createElement(PreflightAccountDialog, {
        model,
        onCancel: () => undefined,
        onConfirm: () => undefined,
        onOpenSettings: () => undefined,
      }),
    );
    // P1-3: the whole row used `opacity-70`, which dimmed the still-clickable 去重新登录
    // (2.94:1 light / 3.02:1 dark) and the caption (3.95:1 light). Only the radio circle and
    // ground may be weakened now, so the row must carry no row-wide opacity.
    const start = html.indexOf('data-disabled="true"');
    expect(start).toBeGreaterThan(-1);
    const row = html.slice(start, html.indexOf('</label>', start));
    expect(row).not.toContain('opacity-70');
    expect(row).toContain('去重新登录');
    // The relogin link keeps the tested high-contrast ink token (light 6.44:1 / dark 8.84:1),
    // never the dimmed accent that inherited the old opacity.
    expect(row).toContain('text-accent-ink');
    expect(row).not.toMatch(/text-accent(?!-ink)/);
    // Caption keeps the secondary semantic colour (light 8.99:1 / dark 8.26:1)
    expect(row).toContain('text-text-secondary');
    // The expired choice is still disabled at the radio level.
    expect(row).toContain('type="radio"');
    expect(row).toContain('disabled');
  });
});
