// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SkillVersionTrialDialog } from './SkillVersionTrialDialog.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<{
  container: HTMLDivElement;
  unmount(): Promise<void>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe('SkillVersionTrialDialog', () => {
  it('renders the normal form with mode cards, sample defaults and hard budget panel', () => {
    const html = renderToStaticMarkup(
      <SkillVersionTrialDialog
        stepName="清洗商品数据"
        candidateLabel="v1.5"
        baselineLabel="v1.4"
        onStart={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('data-skill-version-trial-dialog="true"');
    expect(html).toContain('data-trial-dialog-state="normal"');
    expect(html).toContain('发起受控试跑');
    expect(html).toContain('v1.5 候选');
    expect(html).toContain('步骤：清洗商品数据 · 对比基线：v1.4（当前生效）');
    expect(html).toContain('data-trial-mode-card="shadow"');
    expect(html).toContain('data-trial-mode-card="nextN"');
    expect(html).toContain('影子试跑 (shadow)');
    expect(html).toContain('后续 N 次抽样 (nextN)');
    expect(html).toContain('默认 3 次，上限 10 次');
    expect(html).toContain('data-trial-budget-panel="true"');
    expect(html).toContain('样本上限：10 次');
    expect(html).toContain('墙钟上限：10 分钟');
    expect(html).toContain('单次 Token 上限：120,000');
    expect(html).toContain('模型调用 ≤ 30 次 · 沙箱 ≤ 300s');
    expect(html).toContain('绝不自动晋升上线');
    expect(html).toContain('开始受控试跑');
    expect(html).toContain('bg-accent-solid');
    expect(html).toContain('text-white');
    expect(html).not.toContain('改为人工晋升');
  });

  it('renders the fail-closed blocked state with blocked tools/primitives and manual promote', () => {
    const html = renderToStaticMarkup(
      <SkillVersionTrialDialog
        stepName="抓取视频点赞"
        candidateLabel="v2.1"
        baselineLabel="v1.4"
        blockedReasons={[
          { message: '检测到外部写副作用工具', code: ['browser_click', 'mcp__slack'] },
          { message: '脚本命中外网调用原语', code: ['fetch('] },
        ]}
        onManualPromote={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('data-trial-dialog-state="blocked"');
    expect(html).toContain('当前步骤不可自动试跑（安全阻断）');
    expect(html).toContain('data-trial-blocked-reason="true"');
    expect(html).toContain('data-trial-blocked-code="true"');
    expect(html).toContain('browser_click');
    expect(html).toContain('mcp__slack');
    expect(html).toContain('fetch(');
    expect(html).toContain('已按 fail-closed 拦截，0 次触发实际运行');
    expect(html).toContain('data-trial-manual-promote="true"');
    expect(html).toContain('改为人工晋升');
    expect(html).not.toContain('data-trial-mode-card');
  });

  it('submits the selected mode and clamped sample count', async () => {
    const onStart = vi.fn();
    const onClose = vi.fn();
    const { container, unmount } = await mount(
      <SkillVersionTrialDialog
        stepName="清洗商品数据"
        candidateLabel="v1.5"
        baselineLabel="v1.4"
        onStart={onStart}
        onClose={onClose}
      />,
    );
    const nextN = container.querySelector<HTMLInputElement>(
      '[data-trial-mode-card="nextN"] input[type="radio"]',
    );
    const count = container.querySelector<HTMLInputElement>('[data-trial-sample-count="true"]');
    expect(nextN).not.toBeNull();
    expect(count).not.toBeNull();
    await act(async () => {
      nextN?.click();
      if (count !== null) {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value',
        )?.set;
        setter?.call(count, '5');
        count.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    const submit = container.querySelector<HTMLButtonElement>('[data-trial-start-submit="true"]');
    await act(async () => {
      submit?.click();
    });
    expect(onStart).toHaveBeenCalledWith({
      mode: 'nextN',
      sampleCount: 5,
    });
    await unmount();
  });
});

describe('SkillVersionTrialDialog modal behavior (Issue 110 P2-3)', () => {
  it('starts the default shadow trial without item keys so the server derives samples', async () => {
    const onStart = vi.fn();
    const { container, unmount } = await mount(
      <SkillVersionTrialDialog
        stepName="清洗商品数据"
        candidateLabel="v1.5"
        baselineLabel="v1.4"
        onStart={onStart}
        onClose={() => undefined}
      />,
    );
    const submit = container.querySelector<HTMLButtonElement>('[data-trial-start-submit="true"]');
    await act(async () => {
      submit?.click();
    });
    expect(onStart).toHaveBeenCalledWith({ mode: 'shadow', sampleCount: 3 });
    await unmount();
  });

  it('passes operator-entered item keys through to the start request', async () => {
    const onStart = vi.fn();
    const { container, unmount } = await mount(
      <SkillVersionTrialDialog
        stepName="清洗商品数据"
        candidateLabel="v1.5"
        onStart={onStart}
        onClose={() => undefined}
      />,
    );
    const itemInput = container.querySelector<HTMLInputElement>('[data-trial-item-keys="true"]');
    await act(async () => {
      if (itemInput !== null) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        setter?.call(itemInput, 'sku-1, sku-2');
        itemInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    const submit = container.querySelector<HTMLButtonElement>('[data-trial-start-submit="true"]');
    await act(async () => {
      submit?.click();
    });
    expect(onStart).toHaveBeenCalledWith({
      mode: 'shadow',
      sampleCount: 3,
      itemKeys: ['sku-1', 'sku-2'],
    });
    await unmount();
  });

  it('closes on Escape only when not busy', async () => {
    const onClose = vi.fn();
    const first = await mount(
      <SkillVersionTrialDialog
        stepName="清洗商品数据"
        candidateLabel="v1.5"
        onClose={onClose}
      />,
    );
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await first.unmount();

    const busyClose = vi.fn();
    const busy = await mount(
      <SkillVersionTrialDialog
        stepName="清洗商品数据"
        candidateLabel="v1.5"
        submitting
        onClose={busyClose}
      />,
    );
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(busyClose).not.toHaveBeenCalled();
    await busy.unmount();
  });
});


describe('SkillVersionTrialDialog blocked reason rendering (Issue 110 P2-6)', () => {
  it('renders concrete tool/primitive tokens parsed from server reason strings', () => {
    const html = renderToStaticMarkup(
      <SkillVersionTrialDialog
        stepName="抓取视频点赞"
        candidateLabel="v2.1"
        blockedReasons={[
          { message: '工具 browser_click 属于浏览器能力，禁止受控试跑' },
          { message: '脚本 collect.py 命中禁止原语 fetch(，超出本地沙箱边界' },
        ]}
        onManualPromote={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('data-trial-blocked-reason="true"');
    expect(html).toContain('工具 browser_click 属于浏览器能力，禁止受控试跑');
    expect(html).toContain('脚本 collect.py 命中禁止原语 fetch(，超出本地沙箱边界');
    expect(html).toContain('data-trial-blocked-code="true"');
    expect(html).toContain('browser_click');
    expect(html).toContain('fetch(');
  });
});
