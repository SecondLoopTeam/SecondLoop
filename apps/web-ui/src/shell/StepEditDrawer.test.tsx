import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { FieldChange, GraphMutation } from '@secondloop/core';
import { StepEditDrawerView } from './StepEditDrawer.js';
import type { StepEditDrawerViewProps } from './StepEditDrawer.js';
import { formatClock, initStepEditView, projectStepEditEvent } from './step-edit-types.js';
import type { StepEditView } from './step-edit-types.js';

/**
 * The four states, the thinking-vs-heartbeat branch, the field-level preview, the empty-change
 * card, the 409 recovery and the theme-token red lines — pinned against the frozen screens so a
 * later change cannot quietly reintroduce `#737686`, a parent `opacity-55`, or a fake progress
 * bar. The wrapper `StepEditDrawer` is exercised separately by the app; here the pure
 * `StepEditDrawerView` is rendered with a crafted view, which is what keeps these assertions
 * free of an EventSource.
 */

const NOOP = (): void => undefined;

function makeView(overrides: Partial<StepEditView> = {}): StepEditView {
  return { ...initStepEditView('graph-1', 'node-1', '把价格字段统一转为人民币'), ...overrides };
}

function render(overrides: Partial<StepEditDrawerViewProps> = {}): string {
  const view = overrides.view ?? makeView();
  const props: StepEditDrawerViewProps = {
    view,
    nodeLabel: '抓取商品详情',
    baseRevision: 14,
    onStart: NOOP,
    onStop: NOOP,
    onContinueWith: NOOP,
    onRetry: NOOP,
    onRegenerate: NOOP,
    onDiscard: NOOP,
    onApply: NOOP,
    onClose: NOOP,
    onOpenNodeDetail: NOOP,
    ...overrides,
  };
  return renderToStaticMarkup(<StepEditDrawerView {...props} />);
}

const nameChange: FieldChange = {
  scope: 'name',
  kind: 'modify',
  before: '抓取商品详情',
  after: '抓取商品详情与规格参数',
  label: '步骤名称',
};
const bodyChange: FieldChange = {
  scope: 'instruction',
  kind: 'modify',
  before: 'old body',
  after: 'new body',
  label: '指令正文（SKILL.md）',
};
const scriptChange: FieldChange = {
  scope: 'instruction',
  kind: 'add',
  before: null,
  after: 'const x = 1;',
  label: '动态脚本 scraper.ts',
};
const portChange: FieldChange = {
  scope: 'ports',
  kind: 'add',
  before: null,
  after: { slot: 'specs', label: 'specs', required: false, dataType: { media: 'json', cardinality: 'list' } },
  label: '输出端口 specs',
};
const configChange: FieldChange = {
  scope: 'config',
  kind: 'modify',
  before: 15000,
  after: 30000,
  label: '参数 timeoutMs',
};
const modelChange: FieldChange = {
  scope: 'models',
  kind: 'modify',
  before: { modelId: 'claude', source: 'user_selected', protected: true },
  after: { modelId: 'claude', source: 'user_selected', protected: true },
  label: '模型槽位 llm（保留你的手动指定模型）',
};
const variantChange: FieldChange = {
  scope: 'variantSource',
  kind: 'add',
  before: { source: 'public' },
  after: { source: 'variant' },
  label: '公共步骤已转为本流程私有定制',
};
const edgeChange: FieldChange = {
  scope: 'edges',
  kind: 'add',
  before: null,
  after: { id: 'e1' },
  label: '新增连线（price）',
};

const previewChanges: FieldChange[] = [
  nameChange,
  bodyChange,
  scriptChange,
  portChange,
  configChange,
  modelChange,
  variantChange,
  edgeChange,
];

describe('StepEditDrawerView — four states', () => {
  it('renders the input state with examples and the primary start button', () => {
    const html = render({ view: makeView({ status: 'idle' }) });
    expect(html).toContain('data-step-edit-state="input"');
    expect(html).toContain('开始 AI 修改');
    expect(html).toContain('仅修改当前步骤');
    expect(html).toContain('快捷指令示例');
    expect(html).toContain('增加反爬重试与 30s 超时');
    expect(html).toContain('⌘ + Enter 提交');
  });

  it('renders the running state with a real monospace timer, the leave-not-interrupt pill and stop', () => {
    const view = makeView({
      status: 'running',
      startedAt: null,
      elapsedMs: 18_000,
      instruction: '把抓取商品详情改成同时提取规格参数与库存',
    });
    const html = render({ view });
    expect(html).toContain('data-step-edit-state="running"');
    expect(html).toContain('00:18');
    expect(html).toContain('离开/刷新不中断');
    expect(html).toContain('停止修改');
    expect(html).toContain('data-step-timeline="full"');
    expect(html).toContain('data-stage-key="ability"');
    expect(html).toContain('data-stage-key="drafting"');
    expect(html).toContain('data-stage-key="validating"');
    expect(html).toContain('data-stage-key="ready"');
  });

  it('warns that the event stream is reconnecting while a task is still running', () => {
    const view = makeView({ status: 'running', startedAt: null, elapsedMs: 5000 });
    const html = render({ view, connected: false });
    expect(html).toContain('data-step-stream-warning="true"');
    expect(html).toContain('事件流已断开，正在重连');
  });

  it('renders the preview state with the summary and three-state footer', () => {
    const view = makeView({
      status: 'ready',
      summary: '已补充规格参数与库存提取逻辑，并保留原有价格输出。',
      mutations: [{ kind: 'addStep' } as unknown as GraphMutation],
      fieldChanges: previewChanges,
    });
    const html = render({ view });
    expect(html).toContain('data-step-edit-state="preview"');
    expect(html).toContain('data-step-preview="true"');
    expect(html).toContain('已补充规格参数与库存提取逻辑');
    expect(html).toContain('应用到画布');
    expect(html).toContain('继续微调');
    expect(html).toContain('放弃');
  });

  it('renders the stopped recovery state with the stop banner and preserved editable input', () => {
    const view = makeView({
      status: 'stopped',
      instruction: '把超时调到 30 秒',
      startedAt: null,
    });
    const html = render({ view });
    expect(html).toContain('data-step-edit-state="stopped"');
    expect(html).toContain('已停止本次修改');
    expect(html).toContain('已保留你的原始指令');
    expect(html).toContain('原样重试');
    expect(html).toContain('按修改后需求重试');
  });
});

describe('StepEditDrawerView — timeline layout & halted recovery (UX-R1-FIX)', () => {
  it('puts stage-1 duration on the title row and the ability pill on its own second row', () => {
    const base = makeView({ status: 'running' });
    const view: StepEditView = {
      ...base,
      stages: base.stages.map((stage) =>
        stage.key === 'ability'
          ? {
              ...stage,
              status: 'done',
              durationMs: 300,
              meta: '当前步骤 + 2 个相邻节点 · 6 个技能',
            }
          : stage,
      ),
    };
    const html = render({ view });
    const headerStart = html.indexOf('data-stage-header="ability"');
    const metaStart = html.indexOf('data-stage-meta-row="ability"');
    expect(headerStart).toBeGreaterThan(-1);
    expect(metaStart).toBeGreaterThan(headerStart);
    const header = html.slice(headerStart, metaStart);
    expect(header).toContain('读取步骤上下文与可用能力');
    expect(header).toContain('0.3s');
    expect(header).not.toContain('当前步骤 + 2 个相邻节点');
    expect(html.slice(metaStart)).toContain('当前步骤 + 2 个相邻节点 · 6 个技能');
    // The title is kept on a single line.
    expect(header).toContain('whitespace-nowrap');
  });

  it('renders a static neutral dot instead of a pulsing blue dot in stopped/failed recovery', () => {
    for (const status of ['stopped', 'failed'] as const) {
      const base = makeView({ status });
      const view: StepEditView = {
        ...base,
        stages: base.stages.map((stage) =>
          stage.key === 'drafting' ? { ...stage, status: 'active' } : stage,
        ),
      };
      const html = render({ view });
      expect(html).toContain('data-stage-dot-halted="true"');
      expect(html).not.toContain('animate-pulse-dot');
      expect(html).not.toContain('bg-accent-soft');
    }
  });

  it('renders a static amber dot in paused repair and 409 conflict recovery', () => {
    const pausedBase = makeView({ status: 'paused' });
    const paused: StepEditView = {
      ...pausedBase,
      stages: pausedBase.stages.map((stage) =>
        stage.key === 'drafting' ? { ...stage, status: 'active' } : stage,
      ),
    };
    const pausedHtml = render({ view: paused });
    expect(pausedHtml).toContain('data-stage-dot-halted="true"');
    expect(pausedHtml).toContain('bg-warning');
    expect(pausedHtml).not.toContain('animate-pulse-dot');

    const conflictBase = makeView({ status: 'ready' });
    const conflictView: StepEditView = {
      ...conflictBase,
      stages: conflictBase.stages.map((stage) =>
        stage.key === 'drafting' ? { ...stage, status: 'active' } : stage,
      ),
    };
    const conflictHtml = render({ view: conflictView, conflict: true });
    expect(conflictHtml).toContain('data-stage-dot-halted="true"');
    expect(conflictHtml).not.toContain('animate-pulse-dot');
    expect(conflictHtml).not.toContain('bg-accent-soft');
  });

  it('does not render 展开/收起 for a short instruction that fits without overflow', () => {
    const html = render({
      view: makeView({ status: 'running', instruction: '把超时调到 30 秒' }),
    });
    expect(html).toContain('data-step-instruction-summary="true"');
    expect(html).not.toContain('>展开<');
    expect(html).not.toContain('>收起<');
  });
});

describe('StepEditDrawerView — thinking vs heartbeat branch', () => {
  it('shows the real received-character heartbeat when the model emits no reasoning', () => {
    const view = makeView({ status: 'running', reasoning: '', contentChars: 840 });
    const html = render({ view });
    expect(html).toContain('data-step-heartbeat="true"');
    expect(html).toContain('正在接收修改方案');
    expect(html).toContain('840');
    // Never a fabricated summary for a non-thinking model.
    expect(html).not.toContain('data-step-thinking="true"');
  });

  it('shows the collapsible reasoning block when the model streams reasoning', () => {
    const view = makeView({ status: 'running', reasoning: '1. 检查下游字段契约…', contentChars: 120 });
    const html = render({ view });
    expect(html).toContain('data-step-thinking="true"');
    expect(html).toContain('AI 思考摘要');
    expect(html).toContain('收起');
    // The heartbeat fallback must not double up on top of a real reasoning stream.
    expect(html).not.toContain('data-step-heartbeat="true"');
  });
});

describe('StepEditDrawerView — field-level preview blocks', () => {
  it('renders each changed scope as its own block and reuses SkillPackageDiffView', () => {
    const view = makeView({
      status: 'ready',
      summary: '总结',
      mutations: [{ kind: 'addStep' } as unknown as GraphMutation],
      fieldChanges: previewChanges,
    });
    const html = render({ view });
    expect(html).toContain('data-step-diff-section="name"');
    expect(html).toContain('data-step-diff-section="instruction"');
    expect(html).toContain('技能正文 / 脚本');
    // SkillPackageDiffView renders the line-level hunk (its stable marker).
    expect(html).toContain('data-skill-package-diff="true"');
    expect(html).toContain('data-step-diff-section="ports"');
    expect(html).toContain('data-step-diff-section="config-models"');
    expect(html).toContain('data-step-diff-section="variantSource"');
    expect(html).toContain('data-step-diff-section="edges"');
  });

  it('surfaces the impact chips and the protected-model marker', () => {
    const view = makeView({
      status: 'ready',
      summary: '总结',
      mutations: [{ kind: 'addStep' } as unknown as GraphMutation],
      fieldChanges: previewChanges,
    });
    const html = render({ view });
    expect(html).toContain('已自动转为本流程定制');
    expect(html).toContain('已保护你的手动指定模型');
    expect(html).toContain('1 处下游连线提示');
    expect(html).toContain('data-step-model-change="protected"');
    expect(html).toContain('保留你的手动指定模型');
  });

  it('renders a port dataType object as its media kind, never [object Object]', () => {
    const view = makeView({
      status: 'ready',
      summary: '总结',
      mutations: [{ kind: 'addStep' } as unknown as GraphMutation],
      fieldChanges: [portChange],
    });
    const html = render({ view });
    expect(html).toContain('data-step-diff-section="ports"');
    expect(html).toContain('(json)');
    expect(html).not.toContain('[object Object]');
  });

  it('shows the protected-model notices surfaced from the dry-run response', () => {
    const notice =
      '步骤「抓取商品详情」的模型槽位 llm 已由用户手动指定，主 Agent 不能更改这个模型槽位';
    const view = makeView({
      status: 'ready',
      summary: '总结',
      mutations: [{ kind: 'addStep' } as unknown as GraphMutation],
      fieldChanges: [configChange],
      modelNotices: [notice],
    });
    const html = render({ view });
    expect(html).toContain('data-step-model-notices="true"');
    expect(html).toContain('已保护你的手动指定模型');
    expect(html).toContain('已由用户手动指定');
  });
});

describe('StepEditDrawerView — empty change card', () => {
  it('shows a gentle info card and keeps the input editable (no empty preview, no error)', () => {
    const view = makeView({
      status: 'ready',
      summary: '当前步骤已满足要求，无需修改。',
      mutations: [],
      instruction: '把价格字段统一转为人民币',
    });
    const html = render({ view });
    expect(html).toContain('data-step-edit-state="empty"');
    expect(html).toContain('data-step-empty="true"');
    expect(html).toContain('当前步骤已满足要求，无需修改');
    expect(html).toContain('可换个说法再试');
    expect(html).toContain('换个说法重试');
    // It must not fall through to the diff preview or an error state.
    expect(html).not.toContain('data-step-preview="true"');
  });
});

describe('StepEditDrawerView — 409 conflict recovery', () => {
  it('explains the conflict in plain language and keeps the instruction', () => {
    const view = makeView({ status: 'ready', mutations: [], instruction: '把超时调到 30 秒' });
    const html = render({ view, conflict: true });
    expect(html).toContain('data-step-edit-state="conflict"');
    expect(html).toContain('data-step-recovery-banner="conflict"');
    expect(html).toContain('你在画布上的最新改动已保存');
    expect(html).toContain('已失效，请重新生成');
    expect(html).toContain('重新生成');
  });

  it('does not render the design-annotation line as live copy', () => {
    const view = makeView({ status: 'ready', mutations: [] });
    const html = render({ view, conflict: true });
    expect(html).not.toContain('手动停止态同理展示');
  });
});

describe('step-edit projection', () => {
  it('folds a running sequence into four done stages + ready, and detects empty change', () => {
    const events = [
      { seq: 1, ts: 1000, taskId: 't', kind: 'stage', phase: 'loading_capabilities', payload: { status: 'started' } },
      {
        seq: 2,
        ts: 1001,
        taskId: 't',
        kind: 'ability_loaded',
        phase: 'loading_capabilities',
        payload: { stepCount: 1, neighborCount: 2, skillCount: 6, accountCount: 0, durationMs: 300 },
      },
      { seq: 3, ts: 1002, taskId: 't', kind: 'stage', phase: 'loading_capabilities', payload: { status: 'done', durationMs: 300 } },
      { seq: 4, ts: 1300, taskId: 't', kind: 'validation', phase: 'validating', payload: { ok: true, issues: [], round: 1 } },
      { seq: 5, ts: 1400, taskId: 't', kind: 'draft_ready', phase: 'ready', payload: { mutations: [], summary: '无需修改' } },
    ].reduce(
      (state, event) => projectStepEditEvent(state, event as never),
      initStepEditView('g', 'n', '指令'),
    );
    expect(events.status).toBe('ready');
    expect(events.summary).toBe('无需修改');
    expect(events.mutations).toHaveLength(0);
    expect(events.stages.every((stage) => stage.status === 'done')).toBe(true);
    expect(events.ability?.neighborCount).toBe(2);
  });

  it('marks the validating stage as a warning and logs the repair round on failure', () => {
    const state = projectStepEditEvent(
      { ...initStepEditView('g', 'n', '指令'), status: 'running', round: 1 },
      {
        seq: 9,
        ts: 900,
        taskId: 't',
        kind: 'repair_round',
        phase: 'repairing',
        payload: { round: 2, reason: '检测到输出字段与下游不匹配' },
      } as never,
    );
    const validating = state.stages.find((stage) => stage.key === 'validating');
    expect(validating?.status).toBe('warning');
    expect(state.round).toBe(2);
    expect(state.roundLog.at(-1)?.reason).toContain('下游');
  });

  it('formats the elapsed clock as mm:ss without inventing a percentage', () => {
    expect(formatClock(0)).toBe('00:00');
    expect(formatClock(18_000)).toBe('00:18');
    expect(formatClock(125_000)).toBe('02:05');
  });

  it('collects model_notice events into the preview notices', () => {
    const state = projectStepEditEvent(
      { ...initStepEditView('g', 'n', '指令'), status: 'running' },
      {
        seq: 9,
        ts: 900,
        taskId: 't',
        kind: 'model_notice',
        phase: 'drafting',
        payload: { message: '思考能力已回退，已改走默认模型' },
      } as never,
    );
    expect(state.modelNotices).toContain('思考能力已回退，已改走默认模型');
    // Idempotent: a replayed frame does not duplicate the notice.
    const again = projectStepEditEvent(state, {
      seq: 9,
      ts: 900,
      taskId: 't',
      kind: 'model_notice',
      phase: 'drafting',
      payload: { message: '思考能力已回退，已改走默认模型' },
    } as never);
    expect(again.modelNotices).toHaveLength(1);
  });
});

describe('StepEditDrawerView — repair & pause affordances', () => {
  it('shows the human repair reason and a collapsible round log while repairing', () => {
    const base = makeView({
      status: 'running',
      round: 2,
      repairReason: '检测到输出字段变更与下游步骤不匹配，正在自动补齐字段映射',
      roundLog: [{ round: 1, reason: '第 1 轮端口不匹配' }],
    });
    const view: StepEditView = {
      ...base,
      stages: base.stages.map((stage) =>
        stage.key === 'validating' ? { ...stage, status: 'warning' } : stage,
      ),
    };
    const html = render({ view });
    expect(html).toContain('data-step-repair-note="true"');
    expect(html).toContain('正在自动补齐字段映射');
    expect(html).toContain('轮次详情');
    // The validating row carries the N-round suffix in plain language.
    expect(html).toContain('第 2 轮自动修复');
  });

  it('offers "继续尝试修复" only in the paused state', () => {
    const paused = render({
      view: makeView({ status: 'paused', repairReason: '连续多轮未通过校验' }),
    });
    expect(paused).toContain('data-step-edit-state="paused"');
    expect(paused).toContain('继续尝试修复');

    const stopped = render({ view: makeView({ status: 'stopped' }) });
    expect(stopped).not.toContain('继续尝试修复');
  });
});

describe('theme-token red lines', () => {
  const source = readFileSync(new URL('./StepEditDrawer.tsx', import.meta.url), 'utf8');
  const streamSource = readFileSync(new URL('./useStepEditTaskStream.ts', import.meta.url), 'utf8');

  it('never hard-codes the forbidden ink or solid-accent literals', () => {
    for (const text of [source, streamSource]) {
      expect(text.toLowerCase()).not.toContain('#737686');
      expect(text.toLowerCase()).not.toContain('#3b82f6');
    }
  });

  it('never dims secondary copy with a parent opacity-55', () => {
    expect(source).not.toContain('opacity-55');
  });

  it('uses the semantic muted ink and the accessible solid accent', () => {
    expect(source).toContain('text-text-muted');
    expect(source).toContain('bg-accent-solid');
    expect(source).toContain('bg-warning-soft');
    expect(source).toContain('bg-success-soft');
  });

  it('draws no percentage progress bar and no ETA', () => {
    expect(source).not.toMatch(/progressbar/i);
    expect(source).not.toMatch(/width:\s*[^,}]*%/);
    expect(source).not.toContain('预计剩余');
  });
});

describe('StepEditDrawerView — initial instruction prefill (Issue #89)', () => {
  it('prefills the instruction box from initialInstruction while idle', () => {
    const html = render({
      view: initStepEditView('graph-1', 'node-1', ''),
      initialInstruction: '外部 MCP 工具结构已变化，请重新适配参数映射',
    });
    expect(html).toContain('外部 MCP 工具结构已变化，请重新适配参数映射');
    expect(html).toMatch(/<textarea[^>]*>外部 MCP 工具结构已变化，请重新适配参数映射<\/textarea>/u);
  });
});
