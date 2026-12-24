// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InteractionCardV1, InteractionCardView } from '@secondloop/core';
import { InteractionCard } from './InteractionCard.js';
import type { InteractionCardDisplayStatus } from './types.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const containers: HTMLElement[] = [];

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  await act(async () => {
    root.render(element);
  });
  return container;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  for (const container of containers.splice(0)) container.remove();
});

function view(payload: InteractionCardV1, overrides: Partial<InteractionCardView> = {}): InteractionCardView {
  return {
    id: 'card-1',
    graphId: 'g1',
    scope: 'chat',
    kind: payload.kind,
    version: 1,
    status: 'pending',
    card: payload,
    response: null,
    answerSummary: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

async function click(element: Element | null | undefined): Promise<void> {
  if (element === null || element === undefined) throw new Error('click target missing');
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function setInputValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    const proto =
      element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function setSelectValue(element: HTMLSelectElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function byRole(container: HTMLElement, role: string): Element[] {
  return Array.from(container.querySelectorAll(`[role="${role}"]`));
}

function byText<T extends Element>(container: HTMLElement, selector: string, text: string): T {
  const found = Array.from(container.querySelectorAll<T>(selector)).find((el) =>
    (el.textContent ?? '').includes(text),
  );
  if (found === undefined) throw new Error(`no ${selector} containing ${text}`);
  return found;
}

function buttonByExactText(container: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (el) => (el.textContent ?? '').trim() === text,
  );
  if (found === undefined) throw new Error(`no button exactly ${text}`);
  return found;
}

function singleCard(): Extract<InteractionCardV1, { kind: 'single_choice' }> {
  return {
    version: 1,
    kind: 'single_choice',
    title: '遇到私密或已删除视频如何处理？',
    description: '请确认异常项处理策略，我将继续生成步骤规范',
    options: [
      { id: 'skip', label: '跳过并记录到异常日志', description: '保持主流程稳定产出', recommended: true },
      { id: 'stop', label: '终止整次运行' },
      { id: 'placeholder', label: '仅保留视频链接占位' },
    ],
    allowOther: true,
    otherPlaceholder: '输入自定义异常兜底规则…',
  };
}

function multiCard(): Extract<InteractionCardV1, { kind: 'multi_choice' }> {
  return {
    version: 1,
    kind: 'multi_choice',
    title: '补充采集字段',
    options: [
      { id: 'title', label: '视频标题' },
      { id: 'likes', label: '点赞数' },
      { id: 'comments', label: '评论数' },
    ],
    minSelect: 1,
    maxSelect: 3,
  };
}

function confirmCard(): Extract<InteractionCardV1, { kind: 'confirm' }> {
  return {
    version: 1,
    kind: 'confirm',
    title: '确认删除该步骤？',
    confirmLabel: '删除',
    cancelLabel: '取消',
    tone: 'danger',
  };
}

function formCard(): Extract<InteractionCardV1, { kind: 'mini_form' }> {
  return {
    version: 1,
    kind: 'mini_form',
    title: '补充采集参数',
    fields: [
      { id: 'target', label: '目标抖音号', type: 'short_text', required: true, placeholder: '例如：https://…' },
      {
        id: 'limit',
        label: '采集上限',
        type: 'select',
        options: [
          { value: '20', label: '前 20 条' },
          { value: '50', label: '前 50 条' },
        ],
        defaultValue: '20',
      },
      { id: 'filter', label: '过滤广告视频', type: 'switch', defaultValue: true },
    ],
    submitLabel: '确认提交',
  };
}

function diffCard(): Extract<InteractionCardV1, { kind: 'skill_diff_confirm' }> {
  return {
    version: 1,
    kind: 'skill_diff_confirm',
    title: '技能改动确认',
    nodeId: 'n1',
    stepLabel: '抓取前 20 条视频点赞',
    reason: '修正翻页兜底策略，避免返回空结果',
    diff: {
      files: [
        { path: 'SKILL.md', change: 'modified', beforeExcerpt: '旧规则', afterExcerpt: '新规则', byteDelta: 42 },
        { path: 'scripts/fetch.mjs', change: 'added', afterExcerpt: 'x'.repeat(300) },
      ],
    },
    actions: ['apply_and_rerun', 'apply_only', 'discuss'],
  };
}

const noop = (): void => undefined;

describe('InteractionCard · 5 类 × 4 态渲染', () => {
  it('待答态渲染 5 类的可访问角色与 label 关联', async () => {
    const single = await mount(
      <InteractionCard card={view(singleCard())} status="pending" onRespond={noop} onSkip={noop} />,
    );
    expect(byRole(single, 'radiogroup')).toHaveLength(1);
    expect(byRole(single, 'radio')).toHaveLength(3);
    expect(byRole(single, 'radio')[0]?.getAttribute('aria-checked')).toBe('false');
    const otherInput = single.querySelector<HTMLInputElement>('input[type="text"]');
    expect(otherInput).not.toBeNull();
    expect(single.querySelector(`label[for="${otherInput!.id}"]`)).not.toBeNull();

    const multi = await mount(
      <InteractionCard card={view(multiCard())} status="pending" onRespond={noop} onSkip={noop} />,
    );
    expect(byRole(multi, 'checkbox')).toHaveLength(3);

    const form = await mount(
      <InteractionCard card={view(formCard())} status="pending" onRespond={noop} onSkip={noop} />,
    );
    expect(byRole(form, 'switch')).toHaveLength(1);
    const targetInput = form.querySelector<HTMLInputElement>('input[type="text"]');
    expect(form.querySelector(`label[for="${targetInput!.id}"]`)?.textContent).toContain('目标抖音号');

    const confirm = await mount(
      <InteractionCard card={view(confirmCard())} status="pending" onRespond={noop} onSkip={noop} />,
    );
    expect(byText(confirm, 'button', '删除')).not.toBeNull();

    const diff = await mount(
      <InteractionCard card={view(diffCard())} status="pending" onRespond={noop} onSkip={noop} />,
    );
    expect(byText(diff, 'button', '应用修改并单步重跑')).not.toBeNull();
    expect(byText(diff, 'button', '仅应用修改')).not.toBeNull();
    expect(byText(diff, 'button', '暂不修改（继续讨论）')).not.toBeNull();
  });

  it('单选：选项可点、aria-checked 切换、确认选择回传 optionId', async () => {
    const onRespond = vi.fn();
    const container = await mount(
      <InteractionCard card={view(singleCard())} status="pending" onRespond={onRespond} onSkip={noop} />,
    );
    const radios = byRole(container, 'radio');
    await click(radios[1]);
    expect(byRole(container, 'radio')[1]?.getAttribute('aria-checked')).toBe('true');
    await click(byText(container, 'button', '确认选择'));
    expect(onRespond).toHaveBeenCalledWith({ kind: 'single_choice', optionId: 'stop' });
  });

  it('单选：allowOther 自由补充随选回传', async () => {
    const onRespond = vi.fn();
    const container = await mount(
      <InteractionCard card={view(singleCard())} status="pending" onRespond={onRespond} onSkip={noop} />,
    );
    await click(byRole(container, 'radio')[0]);
    await setInputValue(container.querySelector<HTMLInputElement>('input[type="text"]')!, '仅统计近 30 天');
    await click(byText(container, 'button', '确认选择'));
    expect(onRespond).toHaveBeenCalledWith({
      kind: 'single_choice',
      optionId: 'skip',
      other: '仅统计近 30 天',
    });
  });

  it('单选：跳过调用 onSkip', async () => {
    const onSkip = vi.fn();
    const container = await mount(
      <InteractionCard card={view(singleCard())} status="pending" onRespond={noop} onSkip={onSkip} />,
    );
    await click(buttonByExactText(container, '跳过'));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it('多选：低于 minSelect 时温和报错且不提交，补选后提交', async () => {
    const onRespond = vi.fn();
    const container = await mount(
      <InteractionCard card={view(multiCard())} status="pending" onRespond={onRespond} onSkip={noop} />,
    );
    await click(byText(container, 'button', '确认提交'));
    expect(onRespond).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('选择数量需在 1..3 之间');

    const checkboxes = byRole(container, 'checkbox');
    await click(checkboxes[0]);
    expect(checkboxes[0]?.getAttribute('aria-checked')).toBe('true');
    await click(byText(container, 'button', '确认提交'));
    expect(onRespond).toHaveBeenCalledWith({ kind: 'multi_choice', optionIds: ['title'] });
  });

  it('确认：确认与取消分别回传对应动作', async () => {
    const onRespond = vi.fn();
    const container = await mount(
      <InteractionCard card={view(confirmCard())} status="pending" onRespond={onRespond} onSkip={noop} />,
    );
    await click(byText(container, 'button', '取消'));
    expect(onRespond).toHaveBeenLastCalledWith({ kind: 'confirm', action: 'cancel' });
    await click(byText(container, 'button', '删除'));
    expect(onRespond).toHaveBeenLastCalledWith({ kind: 'confirm', action: 'confirm' });
  });

  it('迷你表单：缺必填先报错，填后回传 values（含开关默认）', async () => {
    const onRespond = vi.fn();
    const container = await mount(
      <InteractionCard card={view(formCard())} status="pending" onRespond={onRespond} onSkip={noop} />,
    );
    await click(byText(container, 'button', '确认提交'));
    expect(onRespond).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('必填字段未填写');

    await setInputValue(container.querySelector<HTMLInputElement>('input[type="text"]')!, 'douyin_001');
    const select = container.querySelector<HTMLSelectElement>('select');
    await setSelectValue(select!, '50');
    await click(byText(container, 'button', '确认提交'));
    expect(onRespond).toHaveBeenCalledWith({
      kind: 'mini_form',
      values: { target: 'douyin_001', limit: '50', filter: true },
    });
  });

  it('技能 Diff：点动作回传 action；Diff 用 whitespace-pre overflow-x-auto 且无 break-all', async () => {
    const onRespond = vi.fn();
    const container = await mount(
      <InteractionCard card={view(diffCard())} status="pending" onRespond={onRespond} onSkip={noop} />,
    );
    const pres = Array.from(container.querySelectorAll('pre'));
    expect(pres.length).toBeGreaterThan(0);
    for (const pre of pres) {
      expect(pre.className).toContain('whitespace-pre');
      expect(pre.className).toContain('overflow-x-auto');
      expect(pre.className).not.toContain('break-all');
    }
    await click(byText(container, 'button', '应用修改并单步重跑'));
    expect(onRespond).toHaveBeenCalledWith({ kind: 'skill_diff_confirm', action: 'apply_and_rerun' });
  });

  it('提交中：禁用交互并显示「提交中」', async () => {
    const onRespond = vi.fn();
    const container = await mount(
      <InteractionCard card={view(singleCard())} status="submitting" onRespond={onRespond} onSkip={noop} />,
    );
    expect(container.textContent).toContain('提交中');
    const confirmButton = byText<HTMLButtonElement>(container, 'button', '确认选择');
    expect(confirmButton.disabled).toBe(true);
    await click(confirmButton);
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('已选归档：紧凑显示摘要，展开可只读回看', async () => {
    const container = await mount(
      <InteractionCard
        card={view(singleCard())}
        status="answered"
        response={{ kind: 'single_choice', optionId: 'skip' }}
        answerSummary="已选择：跳过并记录到异常日志"
        onRespond={noop}
        onSkip={noop}
      />,
    );
    expect(container.textContent).toContain('已选择：跳过并记录到异常日志');
    // 收起时没有单选交互控件
    expect(byRole(container, 'radio')).toHaveLength(0);
    await click(byText(container, 'button', '展开详情'));
    expect(container.textContent).toContain('原题：遇到私密或已删除视频如何处理？');
    expect(container.textContent).toContain('收起详情');
  });

  it('已跳过：使用 skip 语义 token，展开回看原题', async () => {
    const container = await mount(
      <InteractionCard
        card={view(multiCard())}
        status="skipped"
        onRespond={noop}
        onSkip={noop}
      />,
    );
    const shell = container.querySelector('[data-interaction-status="skipped"]');
    expect(shell?.className).toContain('bg-skip-soft');
    expect(container.textContent).toContain('已跳过');
    await click(byText(container, 'button', '展开详情'));
    expect(container.textContent).toContain('原题：补充采集字段');
  });

  it('superseded 显示为「已由新消息替代」', async () => {
    const container = await mount(
      <InteractionCard card={view(singleCard())} status="superseded" onRespond={noop} onSkip={noop} />,
    );
    expect(container.textContent).toContain('已由新消息替代');
  });
});

describe('InteractionCard · 安全与降级', () => {
  it('非法载荷（含 <script>）降级为温和纯文本提示，且不生成可执行 DOM', async () => {
    const xssCard = { ...singleCard(), title: '<script>window.__xss=1</script>发起攻击' };
    const container = await mount(
      <InteractionCard card={view(xssCard as InteractionCardV1)} status="pending" onRespond={noop} onSkip={noop} />,
    );
    expect((window as { __xss?: number }).__xss).toBeUndefined();
    expect(container.querySelector('script')).toBeNull();
    expect(container.innerHTML).not.toContain('<script');
    expect(container.textContent).toContain('暂不可用');
  });

  it('合法文本里的 HTML 标签只作为文字渲染，不生成元素', async () => {
    const richTitle = { ...singleCard(), title: '请用 <b>加粗</b> 展示', allowOther: false };
    const container = await mount(
      <InteractionCard card={view(richTitle as InteractionCardV1)} status="pending" onRespond={noop} onSkip={noop} />,
    );
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).toContain('<b>加粗</b>');
  });

  it('缺少 card 载荷时不白屏，给出温和提示', async () => {
    const bare = view(singleCard(), { card: undefined });
    const container = await mount(
      <InteractionCard card={bare} status="pending" onRespond={noop} onSkip={noop} />,
    );
    expect(container.textContent).toContain('暂不可用');
  });
});

describe('InteractionCard · 状态视觉常态', () => {
  const statuses: InteractionCardDisplayStatus[] = ['pending', 'submitting', 'answered', 'skipped'];
  it('四态都能渲染出稳定外壳（不抛异常）', async () => {
    for (const status of statuses) {
      const container = await mount(
        <InteractionCard card={view(singleCard())} status={status} onRespond={noop} onSkip={noop} />,
      );
      expect(container.querySelector('[data-interaction-status]')).not.toBeNull();
    }
  });
});
