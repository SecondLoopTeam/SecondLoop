// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InteractionAnswerV1, InteractionCardView } from '@secondloop/core';
import { initStepEditView } from './step-edit-types.js';
import type { StepEditView } from './step-edit-types.js';
import { StepEditDrawer, StepEditDrawerView } from './StepEditDrawer.js';
import type { StepEditDrawerViewProps } from './StepEditDrawer.js';

/**
 * Issue #95 WP5 · S7b — the single-step drawer's failure-diagnosis chain.
 *
 * Pins the two new card states on `StepEditDrawerView` (a direction `single_choice` while
 * `awaiting_input`, a `skill_diff_confirm` while `ready`) and their submit/apply/restore
 * wiring, plus the hook integration (a real `StepEditDrawer` driven by a fake EventSource and a
 * mocked fetch — the same harness the #82 script-patch test uses), and the gentle recovery when
 * a card submit is rejected (gate/409). The legacy #82 states are covered by the existing
 * `StepEditDrawer*.test.tsx` suites (zero regression).
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOOP = (): void => undefined;

const directionCard: InteractionCardView = {
  id: 'card-direction',
  graphId: 'g',
  scope: 'step_edit',
  kind: 'single_choice',
  version: 1,
  status: 'pending',
  card: {
    version: 1,
    kind: 'single_choice',
    title: '选择修复方向',
    description: '本次失败可由不同方向修复，请选择其一',
    options: [
      { id: 'fix-fields', label: '修改提取字段规则', description: '按报错调整字段解析', recommended: true },
      { id: 'paging', label: '改用翻页兜底策略', description: '翻页失败时走兜底' },
    ],
    allowOther: true,
    otherPlaceholder: '补充说明…',
  },
  createdAt: 1,
  updatedAt: 2,
};

const diffCard: InteractionCardView = {
  id: 'card-diff',
  graphId: 'g',
  scope: 'step_edit',
  kind: 'skill_diff_confirm',
  version: 1,
  status: 'pending',
  card: {
    version: 1,
    kind: 'skill_diff_confirm',
    title: '技能改动对比确认',
    nodeId: 'node-1',
    stepLabel: '抓取商品详情',
    reason: '修正字段提取规则以匹配页面结构',
    diff: {
      files: [
        {
          path: 'SKILL.md',
          change: 'modified',
          beforeExcerpt: 'like: 点赞数',
          afterExcerpt: 'likes: 点赞数',
        },
      ],
    },
    actions: ['apply_and_rerun', 'apply_only', 'discuss', 'skip'],
    defaultAction: 'apply_and_rerun',
  },
  createdAt: 1,
  updatedAt: 2,
};

function makeView(overrides: Partial<StepEditView> = {}): StepEditView {
  return { ...initStepEditView('g', 'node-1', '修复本次失败'), ...overrides };
}

interface Mounted {
  container: HTMLDivElement;
  root: ReturnType<typeof createRoot>;
}

const roots: Array<ReturnType<typeof createRoot>> = [];

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  roots.push(root);
  return container;
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

/** Mount the pure view with all required (mostly inert) actions. */
function mountView(overrides: Partial<StepEditDrawerViewProps> = {}): Promise<HTMLDivElement> {
  const view = overrides.view ?? makeView();
  const props: StepEditDrawerViewProps = {
    view,
    nodeLabel: '抓取商品详情',
    baseRevision: 5,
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
  return mount(<StepEditDrawerView {...props} />);
}

function clickByText(container: HTMLElement, text: string): void {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (button === undefined) throw new Error(`button not found: ${text}`);
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

function clickSelector(container: HTMLElement, selector: string): void {
  const element = container.querySelector(selector);
  if (element === null) throw new Error(`element not found: ${selector}`);
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('StepEditDrawerView — Issue #95 diagnosis card states', () => {
  it('renders the direction single_choice card while awaiting_input', async () => {
    const container = await mountView({
      view: makeView({
        status: 'awaiting_input',
        interactionCard: directionCard,
        interactionCardStatus: 'pending',
      }),
    });
    expect(container.querySelector('[data-step-edit-state="awaiting_input"]')).not.toBeNull();
    expect(container.querySelector('[data-interaction-card-kind="single_choice"]')).not.toBeNull();
    expect(container.textContent).toContain('选择修复方向');
    expect(container.textContent).toContain('修改提取字段规则');
    expect(container.textContent).toContain('改用翻页兜底策略');
    // allowOther renders the free-text补充 input.
    expect(
      container.querySelector('input[type="text"]'),
    ).not.toBeNull();
  });

  it('submits the chosen direction through onRespondInteraction', async () => {
    const onRespondInteraction = vi.fn();
    const container = await mountView({
      view: makeView({
        status: 'awaiting_input',
        interactionCard: directionCard,
        interactionCardStatus: 'pending',
      }),
      onRespondInteraction,
    });
    await act(async () => {
      clickSelector(container, '[data-option-id="fix-fields"]');
    });
    await act(async () => {
      clickByText(container, '确认选择');
    });
    expect(onRespondInteraction).toHaveBeenCalledTimes(1);
    const [cardId, answer] = onRespondInteraction.mock.calls[0] as [string, InteractionAnswerV1];
    expect(cardId).toBe('card-direction');
    expect(answer).toEqual({ kind: 'single_choice', optionId: 'fix-fields' });
  });

  it('renders the skill_diff_confirm card with three actions + skip while ready', async () => {
    const container = await mountView({
      view: makeView({
        status: 'ready',
        interactionCard: diffCard,
        interactionCardStatus: 'pending',
      }),
    });
    expect(container.querySelector('[data-step-edit-state="preview"]')).not.toBeNull();
    expect(container.querySelector('[data-interaction-card-kind="skill_diff_confirm"]')).not.toBeNull();
    expect(container.textContent).toContain('技能改动对比确认');
    expect(container.textContent).toContain('应用修改并单步重跑');
    expect(container.textContent).toContain('仅应用修改');
    expect(container.textContent).toContain('暂不修改（继续讨论）');
    expect(container.textContent).toContain('跳过');
    // The diff renders as preformatted text (whitespace-pre / overflow-x-auto, never break-all).
    const pre = container.querySelector('.whitespace-pre');
    expect(pre).not.toBeNull();
  });

  it('calls onRespondInteraction with the diff action when applying and re-running', async () => {
    const onRespondInteraction = vi.fn();
    const container = await mountView({
      view: makeView({
        status: 'ready',
        interactionCard: diffCard,
        interactionCardStatus: 'pending',
      }),
      onRespondInteraction,
    });
    await act(async () => {
      clickByText(container, '应用修改并单步重跑');
    });
    expect(onRespondInteraction).toHaveBeenCalledTimes(1);
    const [cardId, answer] = onRespondInteraction.mock.calls[0] as [string, InteractionAnswerV1];
    expect(cardId).toBe('card-diff');
    expect(answer).toEqual({ kind: 'skill_diff_confirm', action: 'apply_and_rerun' });
  });

  it('shows the applied archive + new run + restore, and restores via the button', async () => {
    const onRestorePrevious = vi.fn(async () => true);
    const container = await mountView({
      view: makeView({
        status: 'applied',
        interactionCard: { ...diffCard, status: 'applied' },
        interactionCardStatus: 'applied',
        appliedResult: { revision: 6, proposalId: 'p1', runId: 'run-new-1' },
      }),
      onRestorePrevious,
    });
    expect(container.querySelector('[data-step-fix-applied="true"]')).not.toBeNull();
    expect(container.textContent).toContain('已应用并重跑');
    expect(container.textContent).toContain('run-new-1');
    expect(container.textContent).toContain('恢复上一版');
    await act(async () => {
      clickByText(container, '恢复上一版');
    });
    await settle();
    expect(onRestorePrevious).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('已恢复');
  });

  it('keeps the card interactive with a calm error when a submit was rejected (gate/409)', async () => {
    const onRespondInteraction = vi.fn();
    const container = await mountView({
      view: makeView({
        status: 'awaiting_input',
        interactionCard: directionCard,
        interactionCardStatus: 'pending',
        interactionError: '草稿版本已发生变化，请重试',
      }),
      onRespondInteraction,
    });
    const alert = container.querySelector('[data-interaction-error="true"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('草稿版本已发生变化');
    // The card is still interactive (pending) so a retry is possible — no white screen.
    expect(container.querySelector('[data-interaction-card-kind="single_choice"]')).not.toBeNull();
    expect(container.textContent).toContain('确认选择');
  });
});

// ---------------------------------------------------------------------------
// Hook integration: a real StepEditDrawer driven by a fake EventSource.
// ---------------------------------------------------------------------------

interface FakeStreamInstance {
  url: string;
  onopen: (() => void) | null;
  onmessage: ((message: { data: string }) => void) | null;
  onerror: (() => void) | null;
  emit(event: unknown): void;
  close(): void;
}

class FakeEventSource implements FakeStreamInstance {
  static instances: FakeEventSource[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  emit(event: unknown): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  close(): void {
    this.closed = true;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const taskSummary = {
  id: 't1',
  graphId: 'g',
  nodeId: 'node-1',
  status: 'running',
  round: 1,
  baseRevision: 5,
  instruction: '诊断并修复本次失败',
  errorCode: null,
  createdAt: 1000,
  updatedAt: 2000,
  triggerKind: 'failure_diagnosis',
};

describe('StepEditDrawer — Issue #95 diagnosis flow (hook integration)', () => {
  let calls: Array<{ method: string; url: string; body: unknown }>;
  let respondBody: unknown;
  let restoreCalled: boolean;

  beforeEach(() => {
    FakeEventSource.instances = [];
    (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
    calls = [];
    respondBody = undefined;
    restoreCalled = false;
    const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
      const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url, body: init?.body });
      if (method === 'GET' && url.includes('/step-edit-tasks?graphId=')) {
        return jsonResponse([taskSummary]);
      }
      if (method === 'GET' && url.includes('/workbench/interaction-cards')) {
        return jsonResponse({ cards: [directionCard, diffCard] });
      }
      if (method === 'POST' && /\/workbench\/interaction-cards\/[^/]+\/respond$/.test(url)) {
        return jsonResponse(respondBody);
      }
      if (method === 'POST' && url.includes('/workbench/evolution/restore')) {
        restoreCalled = true;
        return jsonResponse({
          revision: 7,
          graph: {},
          blackboard: {},
          diff: {},
          canUndo: true,
          canRedo: false,
          node: {},
        });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    (globalThis as { fetch?: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    delete (globalThis as { EventSource?: unknown }).EventSource;
  });

  it('renders the restored direction card and POSTs the answer', async () => {
    respondBody = {
      ok: true,
      card: { ...directionCard, status: 'answered', answerSummary: '已选择：修改提取字段规则' },
      continuation: { kind: 'step_edit_resume', taskId: 't1' },
    };
    const container = await mount(
      <StepEditDrawer
        graphId="g"
        nodeId="node-1"
        nodeLabel="抓取商品详情"
        open
        baseRevision={5}
        onClose={NOOP}
        onOpenNodeDetail={NOOP}
      />,
    );
    await settle();

    const source = FakeEventSource.instances.at(-1);
    expect(source).toBeDefined();
    await act(async () => {
      source?.onopen?.();
      source?.emit({
        seq: 1,
        ts: 1000,
        taskId: 't1',
        kind: 'interaction_requested',
        phase: 'awaiting_input',
        payload: { cardId: 'card-direction', kind: 'single_choice' },
      });
    });
    await settle();

    expect(container.querySelector('[data-interaction-card-kind="single_choice"]')).not.toBeNull();

    await act(async () => {
      clickSelector(container, '[data-option-id="fix-fields"]');
    });
    await act(async () => {
      clickByText(container, '确认选择');
    });
    await settle();

    const respondCall = calls.find(
      (call) => call.method === 'POST' && call.url.includes('/interaction-cards/card-direction/respond'),
    );
    expect(respondCall).toBeDefined();
    expect(JSON.parse(String(respondCall?.body))).toEqual({
      answer: { kind: 'single_choice', optionId: 'fix-fields' },
    });
  });

  it('applies the diff card, shows the new run, and restores the previous version', async () => {
    respondBody = {
      ok: true,
      card: { ...diffCard, status: 'applied' },
      result: { revision: 6, proposalId: 'p1', runId: 'run-new-1' },
    };
    const onFixApplied = vi.fn();
    const onRestored = vi.fn();
    const container = await mount(
      <StepEditDrawer
        graphId="g"
        nodeId="node-1"
        nodeLabel="抓取商品详情"
        open
        baseRevision={5}
        onClose={NOOP}
        onOpenNodeDetail={NOOP}
        onFixApplied={onFixApplied}
        onRestored={onRestored}
      />,
    );
    await settle();

    const source = FakeEventSource.instances.at(-1);
    expect(source).toBeDefined();
    await act(async () => {
      source?.onopen?.();
      source?.emit({
        seq: 1,
        ts: 1000,
        taskId: 't1',
        kind: 'draft_ready',
        phase: 'ready',
        payload: { mutations: [], summary: '修正字段提取规则', scriptsPatches: [] },
      });
      source?.emit({
        seq: 2,
        ts: 1001,
        taskId: 't1',
        kind: 'interaction_requested',
        phase: 'ready',
        payload: { cardId: 'card-diff', kind: 'skill_diff_confirm' },
      });
    });
    await settle();

    expect(container.querySelector('[data-interaction-card-kind="skill_diff_confirm"]')).not.toBeNull();

    await act(async () => {
      clickByText(container, '应用修改并单步重跑');
    });
    await settle();

    expect(onFixApplied).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-new-1', revision: 6 }),
    );
    expect(container.querySelector('[data-step-fix-applied="true"]')).not.toBeNull();
    expect(container.textContent).toContain('已应用并重跑');
    expect(container.textContent).toContain('run-new-1');

    await act(async () => {
      clickByText(container, '恢复上一版');
    });
    await settle();

    expect(restoreCalled).toBe(true);
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('已恢复');
  });
});
