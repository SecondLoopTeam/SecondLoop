// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BranchCompareModal } from './BranchCompareModal.js';
import type { BranchCompareCandidate } from './BranchCompareModal.js';

/**
 * The surface is pure display, so most of what it draws — an equal-width card per option, a
 * current marker on exactly one, lazy images and a horizontal rail — is assertable against
 * static markup. The dismiss affordances (Escape, backdrop) are interactive, so those mount
 * into a real DOM.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const noop = (): void => undefined;

function render(candidates: readonly BranchCompareCandidate[], title?: string): string {
  return renderToStaticMarkup(
    React.createElement(BranchCompareModal, {
      candidates,
      onClose: noop,
      ...(title === undefined ? {} : { title }),
    }),
  );
}

const three: BranchCompareCandidate[] = [
  { nodeId: 'a1', label: '备选视觉方案 A', url: '/api/artifacts/a1', isCurrent: true },
  { nodeId: 'a2', label: '备选视觉方案 B', url: '/api/artifacts/a2' },
  { nodeId: 'a3', label: '备选视觉方案 C' },
];

describe('BranchCompareModal', () => {
  it('draws one card per candidate and names the option count', () => {
    const html = render(three);

    expect(html).toContain('备选视觉方案 A');
    expect(html).toContain('备选视觉方案 B');
    expect(html).toContain('备选视觉方案 C');
    expect(html).toContain('共 3 个方案');
    expect(html).toContain('暂无预览'); // a3 has no url
  });

  it('marks exactly the current option, and only it', () => {
    const html = render(three);

    expect(html).toContain('当前方案');
    expect(html.split('当前方案').length - 1).toBe(1);
    expect(html).toContain('data-current="true"');
  });

  it('lazy-loads images and lays them out on a horizontal rail', () => {
    const html = render(three);

    expect(html).toContain('loading="lazy"');
    expect(html).toContain('data-branch-grid="true"');
    expect(html).toContain('w-max');
    expect(html).toContain('w-[320px]');
  });

  it('uses the default title when none is given', () => {
    expect(render(three)).toContain('并排比稿（3 个方案）');
  });

  it('shows an empty note when there is nothing to compare', () => {
    const html = render([]);
    expect(html).toContain('暂无可以对比的方案');
    expect(html).not.toContain('data-current="true"');
  });

  it('does not leak the internal node id; captions read as an ordinal', () => {
    const html = render(three);

    for (const candidate of three) {
      // A raw engineering id (p15c-a etc.) as visible text is the regression the caption
      // fixes. It may still appear inside an image URL, so check for a text node specifically.
      expect(html).not.toContain(`>${candidate.nodeId}<`);
    }
    expect(html).toContain('选项 1');
    expect(html).toContain('选项 2');
    expect(html).toContain('选项 3');
  });

  it('is read-only by default: no adopt/replace actions without callbacks', () => {
    const html = render(three);
    expect(html).not.toContain('采纳放行');
    expect(html).not.toContain('替换本地图');
  });
});

const mounted: Array<{ unmount(): void }> = [];

afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

describe('BranchCompareModal dismissal', () => {
  it('closes on Escape', async () => {
    const onClose = vi.fn();
    await mount(
      React.createElement(BranchCompareModal, { candidates: three, onClose }),
    );

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on a backdrop press but not on a press inside the dialog', async () => {
    const onClose = vi.fn();
    const container = await mount(
      React.createElement(BranchCompareModal, { candidates: three, onClose }),
    );

    const backdrop = container.firstElementChild as HTMLElement;
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;

    await act(async () => {
      dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('BranchCompareModal actions', () => {
  it('surfaces adopt/replace only when callbacks are wired, and reports the candidate', async () => {
    const onSelect = vi.fn();
    const onReplace = vi.fn();
    const container = await mount(
      React.createElement(BranchCompareModal, {
        candidates: three,
        onClose: noop,
        onSelect,
        onReplace,
      }),
    );

    const button = (text: string): HTMLButtonElement => {
      const found = Array.from(container.querySelectorAll('button')).find(
        (item) => (item.textContent ?? '').trim() === text,
      );
      if (found === undefined) throw new Error(`button ${text} missing`);
      return found as HTMLButtonElement;
    };

    await act(async () => {
      button('采纳放行').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledWith(three[0]);

    await act(async () => {
      button('替换本地图').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onReplace).toHaveBeenCalledWith(three[0]);
  });
});

describe('BranchCompareCard image reload', () => {
  it('clears the failure state when the candidate URL changes', async () => {
    const first: BranchCompareCandidate = { nodeId: 'a1', label: '方案甲', url: '/one.png' };
    const second: BranchCompareCandidate = { nodeId: 'a1', label: '方案甲', url: '/two.png' };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({
      unmount: () => {
        act(() => root.unmount());
        container.remove();
      },
    });

    await act(async () => {
      root.render(
        React.createElement(BranchCompareModal, { candidates: [first], onClose: noop }),
      );
    });

    const img = container.querySelector('img');
    if (img === null) throw new Error('image missing');
    await act(async () => {
      img.dispatchEvent(new Event('error'));
    });
    expect(container.textContent).toContain('图片加载失败');

    // A new URL is a fresh load: the failure placeholder must clear, not stick.
    await act(async () => {
      root.render(
        React.createElement(BranchCompareModal, { candidates: [second], onClose: noop }),
      );
    });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/two.png');
  });
});
