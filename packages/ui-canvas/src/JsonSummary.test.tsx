// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonSummary } from './JsonSummary.js';
import { describeNode } from './json-shape.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe('JsonSummary', () => {
  it('summarises an object array with its list badge and first entries', async () => {
    const value = [
      { id: 1, name: '第一条' },
      { id: 2, name: '第二条' },
    ];
    const container = await mount(
      <JsonSummary shape={describeNode(value)} value={value} density="card" />,
    );
    expect(container.textContent).toContain('列表 · 2 项');
    expect(container.querySelector('[data-json-summary-array-entry="0"]')).not.toBeNull();
    expect(container.querySelector('[data-json-summary]')?.getAttribute('data-json-summary')).toBe(
      'card',
    );
  });

  it('shows the first-item clue under an array row instead of an object-badge tail', async () => {
    const value = {
      account: 'MS4wLJABAAAA',
      videos: Array.from({ length: 20 }, (_, index) => ({
        title: index === 0 ? '冰箱里放一夜，早上直接喝椰子水更清爽' : `视频 ${String(index)}`,
        likes: index,
        is_pinned: false,
        url: `https://douyin.com/video/${String(index)}`,
      })),
      fetched_at: '2026-12-22',
      total_likes: 184290,
    };
    const container = await mount(
      <JsonSummary shape={describeNode(value)} value={value} density="card" />,
    );
    expect(container.textContent).toContain('列表 · 20 项');

    const clue = container.querySelector('[data-json-summary-array-clue="videos"]');
    expect(clue).not.toBeNull();
    expect(clue?.textContent).toContain('冰箱里放一夜');
    // The old `{ } 4 字段 title:` tail is gone from the clue line.
    expect(clue?.textContent).not.toContain('{ }');
    expect(clue?.textContent).not.toContain('字段');
    // The clue carries its full text as a native title for truncation.
    const clueText = clue?.querySelector('[title]');
    expect(clueText?.getAttribute('title')).toBe('冰箱里放一夜，早上直接喝椰子水更清爽');

    // Every scalar exposes a native title so its truncated form is recoverable.
    const scalarTitles = Array.from(container.querySelectorAll('[data-scalar-type][title]'));
    expect(scalarTitles.length).toBeGreaterThan(0);
    expect(scalarTitles.map((element) => element.getAttribute('title'))).toContain('"2026-12-22"');
  });

  it('summarises an object with its field badge and coloured scalar values', async () => {
    const value = { account: 'MS4w', count: 2, ok: true, missing: null };
    const container = await mount(
      <JsonSummary shape={describeNode(value)} value={value} density="card" />,
    );
    expect(container.textContent).toContain('{ } 4 字段');
    expect(container.querySelector('.text-json-string')).not.toBeNull();
    expect(container.querySelector('.text-json-number')).not.toBeNull();
    expect(container.querySelector('.text-json-boolean')).not.toBeNull();
    expect(container.querySelector('.text-json-null')).not.toBeNull();
  });

  it('caps the card at four top-level entries', async () => {
    const value = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 };
    const container = await mount(
      <JsonSummary shape={describeNode(value)} value={value} density="card" />,
    );
    const labels = Array.from(container.querySelectorAll('[data-json-summary-entry]')).map(
      (row) => row.querySelector('span')?.textContent,
    );
    expect(labels).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps the reference density compact and still names a list and a record', async () => {
    const list = Array.from({ length: 20 }, (_, index) => ({ n: index }));
    const container = await mount(
      <JsonSummary shape={describeNode(list)} value={list} density="reference" />,
    );
    expect(container.textContent).toContain('列表 · 20 项');
    expect(container.querySelector('[data-json-summary]')?.getAttribute('data-json-summary')).toBe(
      'reference',
    );
  });

  it('still draws the counts when the value is not available', async () => {
    const container = await mount(
      <JsonSummary shape={describeNode({ a: 1, b: 2, c: 3 })} density="card" />,
    );
    expect(container.textContent).toContain('{ } 3 字段');
  });
});