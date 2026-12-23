import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { GraphIR, RunView, StepNode } from '@secondloop/core';
import { initStepEditView, projectStepEditEvent } from './step-edit-types.js';
import { StepEditDrawerView } from './StepEditDrawer.js';
import {
  alignmentInstruction,
  alignmentItemSentence,
  buildAlignmentItems,
  buildFieldSyncMutations,
} from './step-edit-alignment.js';
import { classifyRerunDownstreamFailure, useRerunDownstream } from '../hooks/useRerunDownstream.js';
import { definitionStaleArtifactIds } from './definition-stale.js';
import { LinkedApplyToast, FieldSyncToast, LINKED_APPLY_TOAST_AUTO_DISMISS_MS } from './LinkedApplyToast.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const STEP = (id: string, outputs: StepNode['outputs']): StepNode => ({
  id,
  nodeType: 'step',
  label: id,
  kind: 'skill',
  executionTier: 'agentic',
  skillRef: { skillId: 'base', skillVersion: '1.0.0' },
  inputs: [
    { slot: 'in', label: 'In', required: true, dataType: { media: 'json', cardinality: 'single' } },
  ],
  outputs,
  config: {},
});

const fieldGraph: GraphIR = {
  graphId: 'g',
  version: 1,
  blackboardSchemaVersion: 1,
  nodes: [
    STEP('scrape', [
      {
        slot: 'out',
        label: 'Out',
        required: true,
        dataType: {
          media: 'json',
          cardinality: 'single',
          requiredFields: { 'videos[].link': 'string', 'videos[].likes': 'number', title: 'string' },
        },
      },
    ]),
    {
      id: 'report',
      nodeType: 'artifact',
      label: '点赞数报告',
      dataType: { media: 'json', cardinality: 'single' },
    },
  ],
  edges: [
    { id: 'e', source: 'scrape', target: 'report', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
  ],
};

describe('step-edit-types — Issue #83 applied / gateSummary / reasonType projection', () => {
  it('folds an applied event into the applied state with the whole batch', () => {
    const base = { ...initStepEditView('g', 'scrape', '指令'), status: 'running' as const };
    const view = projectStepEditEvent(base, {
      seq: 9,
      ts: 900,
      taskId: 't',
      kind: 'applied',
      phase: 'ready',
      payload: {
        summary: '已联动更新本步与下游',
        mutations: [],
        affectedNodeIds: ['scrape', 'report', 'summarize'],
        singleUndo: true,
        undoLabel: 'AI 联动修改',
        scriptsPatches: [{ nodeId: 'scrape', upsert: { 'build_report.mjs': 'x' } }],
        fieldChanges: [],
      },
    } as never);
    expect(view.status).toBe('applied');
    expect(view.applied?.summary).toBe('已联动更新本步与下游');
    expect(view.applied?.singleUndo).toBe(true);
    expect(view.scriptsPatches).toHaveLength(1);
    expect(view.stages.every((stage) => stage.status === 'done')).toBe(true);
  });

  it('records script_gate pause reason + structured gate failures', () => {
    const base = { ...initStepEditView('g', 'scrape', '指令'), status: 'running' as const };
    const view = projectStepEditEvent(base, {
      seq: 9,
      ts: 900,
      taskId: 't',
      kind: 'paused',
      phase: 'paused_repair',
      payload: {
        round: 2,
        reasonType: 'script_gate',
        reason: '脚本安检未通过',
        gateSummary: { failures: [{ gate: 'syntax', script: 'build_report.mjs', message: '缺少 )' }] },
      },
    } as never);
    expect(view.status).toBe('paused');
    expect(view.pauseReasonType).toBe('script_gate');
    expect(view.gateSummary?.failures[0]?.message).toBe('缺少 )');
  });

  it('records revision_conflict + a failed gateSummary too', () => {
    const base = { ...initStepEditView('g', 'scrape', '指令'), status: 'running' as const };
    const conflict = projectStepEditEvent(base, {
      seq: 9,
      ts: 900,
      taskId: 't',
      kind: 'paused',
      phase: 'paused_repair',
      payload: { round: 1, reasonType: 'revision_conflict', reason: '版本冲突' },
    } as never);
    expect(conflict.pauseReasonType).toBe('revision_conflict');
    expect(conflict.gateSummary).toBeNull();

    const failed = projectStepEditEvent(base, {
      seq: 10,
      ts: 1000,
      taskId: 't',
      kind: 'failed',
      phase: 'failed',
      payload: { message: '安检失败', gateSummary: { failures: [{ gate: 'sensitive', message: '含密钥' }] } },
    } as never);
    expect(failed.status).toBe('failed');
    expect(failed.gateSummary?.failures[0]?.gate).toBe('sensitive');
  });

  it('records an alignment_gate pause reason (Issue #83 field-alignment gate)', () => {
    const base = { ...initStepEditView('g', 'scrape', '指令'), status: 'running' as const };
    const view = projectStepEditEvent(base, {
      seq: 9,
      ts: 900,
      taskId: 't',
      kind: 'paused',
      phase: 'paused_repair',
      payload: { round: 3, reasonType: 'alignment_gate', reason: '字段对齐未通过' },
    } as never);
    expect(view.status).toBe('paused');
    expect(view.pauseReasonType).toBe('alignment_gate');
    expect(view.gateSummary).toBeNull();
  });

  it('keeps scriptsPatches off a clean draft_ready', () => {
    const base = { ...initStepEditView('g', 'scrape', '指令'), status: 'running' as const };
    const view = projectStepEditEvent(base, {
      seq: 9,
      ts: 900,
      taskId: 't',
      kind: 'draft_ready',
      phase: 'ready',
      payload: { mutations: [], summary: '无需修改' },
    } as never);
    expect(view.status).toBe('ready');
    expect(view.scriptsPatches).toEqual([]);
    expect(view.applied).toBeNull();
  });
});

describe('step-edit-alignment — pure projection', () => {
  it('builds a grouped alignment item naming every missing field', () => {
    const items = buildAlignmentItems(fieldGraph);
    expect(items).toHaveLength(1);
    expect(items[0]?.focusNodeId).toBe('report');
    expect(items[0]?.focusKind).toBe('artifact');
    expect(items[0]?.upstreamStepId).toBe('scrape');
    expect(items[0]?.missingFields).toEqual(['videos[].link', 'videos[].likes', 'title']);
    expect(alignmentItemSentence(items[0]!)).toContain('尚未同步');
  });

  it('computes safe declaration-only mutations (updateArtifactType, full dataType, one per artifact)', () => {
    const items = buildAlignmentItems(fieldGraph);
    const { mutations, syncedArtifactIds } = buildFieldSyncMutations(fieldGraph, items);
    expect(syncedArtifactIds).toEqual(['report']);
    expect(mutations).toHaveLength(1);
    const mutation = mutations[0] as { kind: string; nodeId: string; dataType: { requiredFields?: Record<string, string> } };
    expect(mutation.kind).toBe('updateArtifactType');
    expect(mutation.nodeId).toBe('report');
    expect(mutation.dataType.requiredFields).toEqual({
      'videos[].link': 'string',
      'videos[].likes': 'number',
      title: 'string',
    });
  });

  it('skips an artifact→step item (cannot safely fake the producer output)', () => {
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'producer',
          nodeType: 'artifact',
          label: '产物',
          dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } },
        },
        {
          ...STEP('down', [
            { slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single' } },
          ]),
          inputs: [
            {
              slot: 'in',
              label: 'In',
              required: true,
              dataType: { media: 'json', cardinality: 'single', requiredFields: { 'videos[].link': 'string' } },
            },
          ],
        },
      ],
      edges: [
        { id: 'e2', source: 'producer', target: 'down', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      ],
    };
    const items = buildAlignmentItems(graph);
    expect(items.some((item) => item.focusKind === 'step')).toBe(true);
    const { mutations } = buildFieldSyncMutations(graph, items);
    expect(mutations).toEqual([]);
    // R2b P2-1: the artifact→step direction must say 「下游需要 X，上游产物未声明」, not the
    // reversed 「上游新增，下游未同步」.
    const stepItem = items.find((item) => item.focusKind === 'step')!;
    const sentence = alignmentItemSentence(stepItem);
    expect(sentence).toContain('下游步骤「down」需要');
    expect(sentence).toContain('上游「产物」的产物未声明');
    expect(sentence).not.toContain('尚未同步');
  });

  it('derives an AI instruction from the focused item', () => {
    const items = buildAlignmentItems(fieldGraph);
    const instruction = alignmentInstruction(items, 'report');
    expect(instruction).toContain('scrape');
    expect(instruction).toContain('videos[].link');
    expect(instruction).toContain('不要改动上游与无关分支');
    expect(alignmentInstruction([])).toBe('');
  });
});

describe('StepEditDrawerView — alignment & applied (Issue #83)', () => {
  const noop = (): void => undefined;
  const items = buildAlignmentItems(fieldGraph);

  const baseProps = {
    nodeLabel: '抓取主页视频点赞数',
    baseRevision: 3,
    onStart: noop,
    onStop: noop,
    onContinueWith: noop,
    onRetry: noop,
    onRegenerate: noop,
    onDiscard: noop,
    onApply: noop,
    onClose: noop,
    onOpenNodeDetail: noop,
  };

  it('renders the alignment entry list with both one-click actions', () => {
    const html = renderToStaticMarkup(
      <StepEditDrawerView
        {...baseProps}
        view={initStepEditView('g', 'scrape', '')}
        mode="alignment"
        alignmentItems={items}
        syncDownstream
        onStartAlignment={noop}
        onFieldSync={noop}
      />,
    );
    expect(html).toContain('data-alignment-view="true"');
    expect(html).toContain('data-alignment-action="ai"');
    expect(html).toContain('data-alignment-action="field-sync"');
    expect(html).toContain('✨ AI 自动对齐下游');
    expect(html).toContain('仅同步字段声明');
    expect(html).toContain('videos[].link');
    // R2b P2-3: the actions live in a fixed footer, outside the scroll area.
    expect(html).toContain('data-alignment-footer="true"');
    // R2b P2-4: the alignment view no longer exposes the (ineffective) sync toggle.
    expect(html).not.toContain('data-sync-downstream-toggle');
  });

  it('renders the applied view with three tabs and the four-item sticky footer', () => {
    const view = {
      ...initStepEditView('g', 'scrape', '指令'),
      status: 'applied' as const,
      phase: 'ready' as const,
      summary: '已联动更新本步与下游',
      applied: {
        summary: '已联动更新本步与下游',
        mutations: [],
        affectedNodeIds: ['scrape', 'report', 'summarize'],
        singleUndo: true,
        scriptsPatches: [{ nodeId: 'scrape', upsert: { 'build_report.mjs': 'x' } }],
        fieldChanges: [],
      },
    };
    const html = renderToStaticMarkup(
      <StepEditDrawerView
        {...baseProps}
        view={view}
        nodeKinds={{ scrape: 'step', report: 'artifact', summarize: 'step' }}
        nodeLabels={{ scrape: '抓取', report: '点赞数报告', summarize: '生成Markdown表格' }}
      />,
    );
    expect(html).toContain('data-step-applied="true"');
    expect(html).toContain('data-step-applied-tab="diff"');
    expect(html).toContain('data-step-applied-tab="alignment"');
    expect(html).toContain('data-step-applied-tab="fields"');
    expect(html).toContain('脚本安检已通过');
    expect(html).toContain('data-applied-action="rerun-downstream"');
    expect(html).toContain('data-applied-action="keep"');
    expect(html).toContain('data-applied-action="undo"');
    expect(html).toContain('data-applied-action="tweak"');
  });

  it('shows the plain-language script-gate reason and preserved input on a script_gate pause', () => {
    const view = {
      ...initStepEditView('g', 'scrape', '保留的原始指令'),
      status: 'paused' as const,
      pauseReasonType: 'script_gate' as const,
      gateSummary: { failures: [{ gate: 'syntax', script: 'build_report.mjs', message: '缺少 )' }] },
    };
    const html = renderToStaticMarkup(<StepEditDrawerView {...baseProps} view={view} />);
    expect(html).toContain('data-step-recovery-banner="paused"');
    expect(html).toContain('data-step-gate-failures="true"');
    expect(html).toContain('缺少 )');
    expect(html).toContain('保留的原始指令');
  });

  it('shows the alignment_gate plain-language copy, never a raw code', () => {
    const view = {
      ...initStepEditView('g', 'scrape', '保留的原始指令'),
      status: 'paused' as const,
      pauseReasonType: 'alignment_gate' as const,
    };
    const html = renderToStaticMarkup(<StepEditDrawerView {...baseProps} view={view} />);
    expect(html).toContain('data-step-recovery-banner="paused"');
    expect(html).toContain('data-pause-reason="alignment_gate"');
    expect(html).toContain('没有通过字段对齐校验');
    expect(html).toContain('不能靠删除已有字段声明来消除缺口');
    expect(html).toContain('保留的原始指令');
    expect(html).not.toContain('alignment_gate_failed');
  });

  it('shows the revision_conflict plain-language copy, never a raw code', () => {
    const view = {
      ...initStepEditView('g', 'scrape', '保留的原始指令'),
      status: 'paused' as const,
      pauseReasonType: 'revision_conflict' as const,
    };
    const html = renderToStaticMarkup(<StepEditDrawerView {...baseProps} view={view} />);
    expect(html).toContain('你在画布上的最新改动已保存');
    expect(html).toContain('请重新生成');
  });
});

describe('rerun downstream degradation', () => {
  it('maps step_ports_changed to a plain-language message with the full-run offer', () => {
    const degrade = classifyRerunDownstreamFailure({ status: 400, message: 'step_ports_changed' });
    expect(degrade.kind).toBe('step_ports_changed');
    expect(degrade.message).toContain('从头完整运行');
    expect(degrade.message).not.toContain('step_ports_changed');
    expect(degrade.offerFullRun).toBe(true);
  });

  it('maps a missing run to a plain message', () => {
    const degrade = classifyRerunDownstreamFailure({ status: 404, message: 'not found' });
    expect(degrade.kind).toBe('not_found');
    expect(degrade.offerFullRun).toBe(true);
  });

  it('never surfaces a raw error code for an unknown failure', () => {
    const degrade = classifyRerunDownstreamFailure(new Error('boom'));
    expect(degrade.kind).toBe('unknown');
    expect(degrade.message).not.toContain('boom');
  });

  it('exposes the hook as a function (structural)', () => {
    expect(typeof useRerunDownstream).toBe('function');
  });
});

describe('definition stale mapping', () => {
  it('collects only artifact-ish nodes flagged definitionStale', () => {
    const run = {
      nodes: [
        { nodeId: 'a1', state: 'succeeded', attempt: 1, definitionStale: true },
        { nodeId: 's1', state: 'succeeded', attempt: 1 },
        { nodeId: 'a2', state: 'succeeded', attempt: 1, definitionStale: false },
      ],
    } as unknown as RunView;
    expect([...definitionStaleArtifactIds(run)]).toEqual(['a1']);
    expect([...definitionStaleArtifactIds(null)]).toEqual([]);
  });
});

describe('LinkedApplyToast — actions and copy', () => {
  const render = (node: React.ReactElement): string => renderToStaticMarkup(node);

  it('renders the three real actions and the honest counts', () => {
    const html = render(
      <LinkedApplyToast
        artifactCount={1}
        stepCount={1}
        hasScriptUpdates
        onViewChanges={() => undefined}
        onRerunDownstream={() => undefined}
        onUndo={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('data-linked-apply-toast="true"');
    expect(html).toContain('已自动联动更新 1 个产物、1 个下游步骤');
    expect(html).toContain('含脚本更新');
    expect(html).toContain('data-linked-toast-action="view-changes"');
    expect(html).toContain('data-linked-toast-action="rerun-downstream"');
    expect(html).toContain('data-linked-toast-action="undo"');
    expect(LINKED_APPLY_TOAST_AUTO_DISMISS_MS).toBeGreaterThan(0);
  });

  it('renders the deterministic field-sync toast with an undo action', () => {
    const html = render(
      <FieldSyncToast artifactLabels={['点赞数报告']} onUndo={() => undefined} onClose={() => undefined} />,
    );
    expect(html).toContain('data-field-sync-toast="true"');
    expect(html).toContain('已同步字段声明至产物「点赞数报告」');
    expect(html).toContain('data-field-sync-toast-action="undo"');
  });

  it('uses theme tokens only (no literal hex / no-action dead toast)', () => {
    const source = readFileSync(new URL('./LinkedApplyToast.tsx', import.meta.url), 'utf8');
    expect(source.toLowerCase()).not.toContain('#3b82f6');
    expect(source).toContain('text-success');
  });
});
