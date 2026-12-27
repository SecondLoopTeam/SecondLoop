// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ARRAY_PAGE_SIZE, JsonTreeView } from './JsonTreeView.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ unmount(): void }> = [];

afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
  delete (navigator as { clipboard?: unknown }).clipboard;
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

async function click(container: HTMLElement, selector: string): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>(selector);
  expect(button).not.toBeNull();
  await act(async () => {
    button?.click();
  });
}

/** Install a clipboard whose `writeText` records every string a copy hands to it. */
function stubClipboard(): { written(): string[] } {
  const writes: string[] = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: vi.fn(async (text: string) => {
        writes.push(text);
      }),
    },
  });
  return { written: () => writes };
}

describe('JsonTreeView', () => {
  it('opens the top level and expands/collapses a nested branch', async () => {
    const container = await mount(
      <JsonTreeView value={{ a: { b: 1 } }} density="drawer" />,
    );
    expect(container.textContent).toContain('a');
    expect(container.textContent).not.toContain('b');

    await click(container, 'button[aria-label="展开 a"]');
    expect(container.querySelector('[data-json-path="$.a.b"]')).not.toBeNull();

    await click(container, 'button[aria-label="折叠 a"]');
    expect(container.querySelector('[data-json-path="$.a.b"]')).toBeNull();
  });

  it('draws a literal null field within an expanded object row as italic null', async () => {
    const container = await mount(
      <JsonTreeView value={[{ a: null }, { b: 2 }]} density="drawer" />,
    );
    const nullLeaf = container.querySelector('[data-json-path="$[0].a"] [data-scalar-type="null"]');
    expect(nullLeaf).not.toBeNull();
    expect(nullLeaf?.textContent?.trim()).toBe('null');
    expect(nullLeaf?.className).toContain('italic');
    // Each row now shows only its own fields — there is no cross-column `—` any more.
    expect(container.querySelector('[data-json-path="$[1].b"]')).not.toBeNull();
    expect(container.textContent).toContain('列表 · 2 项');
  });

  it('renders a uniform object array as one collapsible node per entry, not ten columns', async () => {
    const rowFields = (index: number): Record<string, unknown> => ({
      title: `视频 ${String(index)}`,
      likes: index,
      is_pinned: index % 2 === 0,
      url: `https://douyin.com/video/${String(index)}`,
      author: `作者 ${String(index)}`,
      publishedAt: `2026-12-${String((index % 28) + 1).padStart(2, '0')}`,
      generatedAt: '2026-12-22T10:30:00+08:00',
      duration: 30 + index,
      comments: 100 + index,
      shares: 5 + index,
    });
    const value = Array.from({ length: 20 }, (_, index) => rowFields(index));
    const container = await mount(<JsonTreeView value={value} density="drawer" />);

    // Every entry is its own collapsible object node `[i] 对象 · 10 字段`.
    const objectNodes = Array.from(container.querySelectorAll('[data-json-node="object"]'));
    expect(objectNodes.length).toBe(20);
    objectNodes.forEach((node, index) => {
      expect(node.textContent).toContain(`[${String(index)}]`);
      expect(node.textContent).toContain('对象 · 10 字段');
    });

    // The first two entries open by default, the third stays folded.
    expect(container.querySelector('[data-json-path="$[0].title"]')).not.toBeNull();
    expect(container.querySelector('[data-json-path="$[1].title"]')).not.toBeNull();
    expect(container.querySelector('[data-json-path="$[2].title"]')).toBeNull();

    // Fields are drawn one per line inside the row, not ten columns on one line.
    expect(container.querySelector('[data-json-array-rows]')).toBeNull();
    const firstRow = container.querySelector('[data-json-path="$[0]"]');
    expect(firstRow).not.toBeNull();
    expect(firstRow?.querySelectorAll('[data-json-node="scalar"]').length).toBe(10);

    // A value wraps naturally (no single-line `truncate`) with a native title, and the copy
    // button stays pinned right, so it never splits the value — the old `generatedAt 复制` bug.
    const generatedAt = container.querySelector('[data-json-path="$[0].generatedAt"]');
    expect(generatedAt).not.toBeNull();
    const valueSpan = generatedAt?.querySelector('[data-json-value="true"]');
    expect(valueSpan).not.toBeNull();
    expect(valueSpan?.className).toContain('min-w-0');
    expect(valueSpan?.className).not.toContain('truncate');
    expect(valueSpan?.getAttribute('title')).toBe('"2026-12-22T10:30:00+08:00"');
    const copyButton = generatedAt?.querySelector('button[aria-label="复制 $[0].generatedAt"]');
    expect(copyButton).not.toBeNull();
    expect(copyButton?.className).toContain('ml-auto');
    expect(copyButton?.className).toContain('shrink-0');
    expect(valueSpan?.contains(copyButton ?? null)).toBe(false);
  });

  it('pages a large array with 展开更多 instead of drawing every row', async () => {
    const value = Array.from({ length: 500 }, (_, index) => index);
    const container = await mount(<JsonTreeView value={value} density="drawer" />);
    expect(container.textContent).toContain('共 500 项');
    expect(container.textContent).toContain('展开更多');
    // Only the first page exists before the press.
    expect(container.querySelector(`[data-json-path="$[${String(ARRAY_PAGE_SIZE - 1)}]"]`)).not.toBeNull();
    expect(container.querySelector('[data-json-path="$[499]"]')).toBeNull();

    await click(container, '[data-json-load-more="true"]');
    expect(container.textContent).toContain(`还有 ${String(500 - ARRAY_PAGE_SIZE * 2)} 项`);
    expect(container.querySelector(`[data-json-path="$[${String(ARRAY_PAGE_SIZE)}]"]`)).not.toBeNull();
  });

  it('offers a per-node copy and a whole-document copy', async () => {
    const container = await mount(<JsonTreeView value={{ a: 1 }} density="reference" />);
    expect(container.querySelector('button[aria-label="复制 全部 JSON"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="复制 $.a"]')).not.toBeNull();
    expect(container.querySelector('[data-json-tree]')?.getAttribute('data-json-tree')).toBe(
      'reference',
    );
  });

  it('wraps scalar leaves naturally instead of truncating, using break-all for URLs', async () => {
    const longUrl = `https://example.com/${'a'.repeat(200)}`;
    const longText = `这是一段很长的普通文本${'继续写'.repeat(80)}`;
    const container = await mount(
      <JsonTreeView value={{ url: longUrl, text: longText }} density="drawer" />,
    );
    const urlValue = container.querySelector(
      '[data-json-path="$.url"] [data-json-value="true"]',
    );
    const textValue = container.querySelector(
      '[data-json-path="$.text"] [data-json-value="true"]',
    );
    expect(urlValue).not.toBeNull();
    expect(textValue).not.toBeNull();
    // No scalar leaf is clipped to a single line any more.
    expect(urlValue?.className).not.toContain('truncate');
    expect(textValue?.className).not.toContain('truncate');
    // A URL has no word breaks, so it gets break-all; ordinary prose gets break-words.
    expect(urlValue?.className).toContain('break-all');
    expect(textValue?.className).toContain('break-words');
    expect(textValue?.className).not.toContain('break-all');
  });

  it('folds a long scalar behind a 展开 / 收起 toggle', async () => {
    const longText = 'A'.repeat(300);
    const container = await mount(
      <JsonTreeView value={{ note: longText }} density="drawer" />,
    );
    const valueSpan = (): Element | null =>
      container.querySelector('[data-json-path="$.note"] [data-json-value="true"]');
    const toggle = (): HTMLButtonElement | null =>
      container.querySelector<HTMLButtonElement>(
        '[data-json-path="$.note"] [data-json-scalar-toggle="true"]',
      );

    // Collapsed by default: clamped to three lines and offering 展开.
    expect(valueSpan()?.className).toContain('line-clamp-3');
    expect(valueSpan()?.getAttribute('data-json-overflow')).toBe('collapsed');
    expect(toggle()?.textContent).toBe('展开');

    await click(container, '[data-json-path="$.note"] button[data-json-scalar-toggle="true"]');
    expect(valueSpan()?.className).not.toContain('line-clamp-3');
    expect(valueSpan()?.getAttribute('data-json-overflow')).toBe('expanded');
    expect(toggle()?.textContent).toBe('收起');
    // The full text is present, never truncated.
    expect(valueSpan()?.textContent).toContain(longText);

    await click(container, '[data-json-path="$.note"] button[data-json-scalar-toggle="true"]');
    expect(valueSpan()?.className).toContain('line-clamp-3');
    expect(valueSpan()?.getAttribute('data-json-overflow')).toBe('collapsed');
    expect(toggle()?.textContent).toBe('展开');
  });

  it('copies the full original scalar value even when it is visually folded', async () => {
    const longUrl = `https://example.com/${'x'.repeat(250)}`;
    const clipboard = stubClipboard();
    const container = await mount(
      <JsonTreeView value={{ link: longUrl }} density="drawer" />,
    );
    // Folded by default, yet the copy button still carries the whole value.
    expect(
      container.querySelector('[data-json-path="$.link"] [data-json-value="true"]')?.className,
    ).toContain('line-clamp-3');
    await click(container, 'button[aria-label="复制 $.link"]');
    expect(clipboard.written()).toEqual([longUrl]);
    expect(clipboard.written()[0]).toContain('x'.repeat(250));
  });
});