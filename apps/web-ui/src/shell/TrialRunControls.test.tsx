// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TRIAL_STATE } from '../lib/trialScope.js';
import type { TrialState } from '../lib/trialScope.js';
import { TrialRunControls } from './TrialRunControls.js';

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLDivElement }> = [];
afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

function mount(state: TrialState = DEFAULT_TRIAL_STATE, overrides: Partial<React.ComponentProps<typeof TrialRunControls>> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const handlers = {
    onChange: vi.fn(),
    onSwitchToFull: vi.fn(),
    onFreezeNodeChange: vi.fn(),
    onFreeze: vi.fn(),
  };
  act(() => {
    root.render(
      <TrialRunControls
        state={state}
        onChange={handlers.onChange}
        onSwitchToFull={handlers.onSwitchToFull}
        freezeCandidates={[
          { id: 'a1', label: '20个视频' },
          { id: 'a2', label: '15条定制策略' },
        ]}
        freezeNodeId="a1"
        onFreezeNodeChange={handlers.onFreezeNodeChange}
        onFreeze={handlers.onFreeze}
        itemCandidates={[{ key: 'k1', label: '办公室咖啡推荐' }]}
        {...overrides}
      />,
    );
  });
  mounted.push({ root, container });
  return { container, handlers };
}

function click(container: HTMLElement, selector: string): void {
  const target = container.querySelector(selector);
  if (!(target instanceof HTMLElement)) throw new Error(`missing ${selector}`);
  act(() => {
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('TrialRunControls', () => {
  it('renders the three tiers and the freeze-list action', () => {
    const html = renderToStaticMarkup(
      <TrialRunControls state={DEFAULT_TRIAL_STATE} onChange={() => undefined} />,
    );
    expect(html).toContain('试跑抽样');
    expect(html).toContain('试跑 1 条');
    expect(html).toContain('前 N 条');
    expect(html).toContain('全量');
    expect(html).toContain('冻结当前列表为测试数据');
  });

  it('picks a trial tier and shows the N input for 前 N 条', () => {
    const { container, handlers } = mount();
    click(container, '[data-trial-mode="single"]');
    expect(handlers.onChange).toHaveBeenCalledWith({ ...DEFAULT_TRIAL_STATE, mode: 'single' });
    click(container, '[data-trial-mode="first_n"]');
    expect(handlers.onChange).toHaveBeenCalledWith({ ...DEFAULT_TRIAL_STATE, mode: 'first_n' });
  });

  it('shows the N input in first_n mode and updates n', () => {
    const { container, handlers } = mount({ mode: 'first_n', n: 5, itemKeys: [] });
    const input = container.querySelector('input[aria-label="试跑前 N 条的数量"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, '8');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(handlers.onChange).toHaveBeenCalledWith({ mode: 'first_n', n: 8, itemKeys: [] });
  });

  it('notifies the shell when switching back to full so the cache hint can show', () => {
    const { container, handlers } = mount({ mode: 'single', n: 5, itemKeys: [] });
    click(container, '[data-trial-mode="all"]');
    expect(handlers.onSwitchToFull).toHaveBeenCalled();
    expect(handlers.onChange).toHaveBeenCalledWith({ mode: 'all', n: 5, itemKeys: [] });
  });

  it('freezes the selected upstream list', () => {
    const { container, handlers } = mount();
    click(container, '[data-freeze-list="true"]');
    expect(handlers.onFreeze).toHaveBeenCalled();
  });

  it('opens the hand-pick list and toggles an item key', () => {
    const { container, handlers } = mount();
    click(container, '[data-trial-mode="selected"]');
    expect(container.querySelector('[data-trial-item-picker="true"]')).not.toBeNull();
    const checkbox = container.querySelector(
      '[data-trial-item-picker="true"] input[type="checkbox"]',
    ) as HTMLInputElement;
    act(() => {
      checkbox.click();
    });
    expect(handlers.onChange).toHaveBeenCalledWith({
      mode: 'selected',
      n: 5,
      itemKeys: ['k1'],
    });
  });
});
