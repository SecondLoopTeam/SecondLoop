// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonContentPanel } from './JsonContentPanel.js';
import { computeScrollShadow, displayCellText, isLongCellText } from './json-content-utils.js';

/**
 * The shared JSON body's readability contracts (Issue #168 Technical Spec).
 *
 * These run against the real DOM because the behaviours are the render: a long cell must wrap
 * (not truncate), a string must read without its JSON quotes, an over-long value must expand
 * and copy, an invalid edit must not commit, and read-only must remove every edit affordance.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

type PanelProps = React.ComponentProps<typeof JsonContentPanel>;

function mount(over: Partial<PanelProps> = {}) {
  const onChange = vi.fn();
  const props: PanelProps = { value: { items: [{ title: 'hello' }] }, onChange, ...over };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<JsonContentPanel {...props} />);
  });
  mounted.push({ root, container });
  return { container, onChange };
}

async function click(element: Element | null | undefined): Promise<void> {
  if (element === null || element === undefined) throw new Error('element not found');
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function typeValue(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, 'value');
  await act(async () => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => (button.textContent ?? '').trim() === text,
  );
}

describe('表格单元格阅读态：不硬截断，字符串去引号', () => {
  it('长文本换行而不是 truncate，长 URL 用 break-all', () => {
    const words = 'word '.repeat(40);
    const url = `https://example.com/${'x'.repeat(120)}`;
    const { container } = mount({ value: { items: [{ body: words, link: url }] } });
    const cells = Array.from(container.querySelectorAll('[data-json-cell-value]')) as HTMLElement[];
    expect(cells.length).toBe(2);
    for (const cell of cells) expect(cell.className).not.toContain('truncate');
    const byText = (part: string): HTMLElement =>
      cells.find((cell) => (cell.textContent ?? '').includes(part)) as HTMLElement;
    expect(byText('word').className).toContain('break-words');
    expect(byText('https').className).toContain('break-all');
  });

  it('阅读态字符串去掉外层冗余双引号', () => {
    const { container } = mount({ value: { items: [{ title: '纯文本标题' }] } });
    const cell = container.querySelector('[data-json-cell-value]') as HTMLElement;
    expect(cell.textContent).toBe('纯文本标题');
    expect(cell.textContent).not.toContain('"');
    // 展示模型确实去引号，同时保留数字 / 布尔的字面量。
    expect(displayCellText('abc')).toBe('abc');
    expect(displayCellText(3)).toBe('3');
    expect(displayCellText(null)).toBe('null');
  });
});

describe('超长单元格的展开 / 收起与一键复制', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it('超过阈值才有展开按钮，展开后取消行数限制并可复制原文', async () => {
    const long = 'word '.repeat(40);
    const { container } = mount({ value: { items: [{ body: long }] } });
    let value = container.querySelector('[data-json-cell-value]') as HTMLElement;
    expect(value.getAttribute('data-json-cell-expanded')).toBe('false');
    expect(value.className).toContain('line-clamp-3');

    const toggle = container.querySelector('[data-json-cell-toggle]');
    expect(toggle).not.toBeNull();
    expect((toggle as HTMLElement).textContent).toBe('展开');
    await click(toggle);
    value = container.querySelector('[data-json-cell-value]') as HTMLElement;
    expect(value.getAttribute('data-json-cell-expanded')).toBe('true');
    expect(value.className).not.toContain('line-clamp-3');
    expect((container.querySelector('[data-json-cell-toggle]') as HTMLElement).textContent).toBe('收起');

    await click(container.querySelector('[data-json-cell-copy]'));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(long);
    expect((container.querySelector('[data-json-cell-copy]') as HTMLElement).textContent).toBe('已复制');
  });

  it('短值不需要展开按钮，但仍可复制', () => {
    const { container } = mount({ value: { items: [{ title: 'short' }] } });
    expect(container.querySelector('[data-json-cell-toggle]')).toBeNull();
    expect(container.querySelector('[data-json-cell-copy]')).not.toBeNull();
    expect(isLongCellText('short')).toBe(false);
    expect(isLongCellText('x'.repeat(200))).toBe(true);
  });
});

describe('编辑态保持严格 JSON', () => {
  it('非法 JSON 就地报错且不提交；改成合法后提交整份新值', async () => {
    const { container, onChange } = mount({ value: { items: [{ x: null }] } });
    await click(container.querySelector('[data-json-null]'));
    const editor = container.querySelector('[data-scalar-editor] textarea') as HTMLTextAreaElement | null;
    expect(editor).not.toBeNull();

    await typeValue(editor as HTMLTextAreaElement, '{bad json');
    await click(buttonByText(container, '确定'));
    expect(container.querySelector('[data-scalar-editor] .text-danger-ink')).not.toBeNull();
    expect(onChange).not.toHaveBeenCalled();

    await typeValue(container.querySelector('[data-scalar-editor] textarea') as HTMLTextAreaElement, '42');
    await click(buttonByText(container, '确定'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toEqual({ items: [{ x: 42 }] });
  });
});

describe('横向溢出保护', () => {
  it('首列 # 吸左固定（sticky left-0），表头与表体都有', () => {
    const { container } = mount({ value: { items: [{ a: 1 }, { a: 2 }] } });
    const numbers = Array.from(container.querySelectorAll('[data-json-row-number]')) as HTMLElement[];
    expect(numbers.length).toBeGreaterThanOrEqual(3); // 表头 + 两行
    for (const cell of numbers) {
      expect(cell.className).toContain('sticky');
      expect(cell.className).toContain('left-0');
    }
  });

  it('滚动阴影显隐由纯函数决定（左右各自判断）', () => {
    expect(computeScrollShadow({ scrollLeft: 0, scrollWidth: 100, clientWidth: 100 })).toEqual({
      left: false,
      right: false,
    });
    expect(computeScrollShadow({ scrollLeft: 0, scrollWidth: 300, clientWidth: 100 })).toEqual({
      left: false,
      right: true,
    });
    expect(computeScrollShadow({ scrollLeft: 100, scrollWidth: 300, clientWidth: 100 })).toEqual({
      left: true,
      right: true,
    });
    expect(computeScrollShadow({ scrollLeft: 200, scrollWidth: 300, clientWidth: 100 })).toEqual({
      left: true,
      right: false,
    });
  });

  it('表格容器启用局部细滚动条 class，而非全局样式', () => {
    const { container } = mount({ value: { items: [{ a: 1 }] } });
    const scroller = container.querySelector('[data-json-table-scroll]') as HTMLElement;
    expect(scroller.className).toContain('[scrollbar-width:thin]');
  });
});

describe('readOnly 去除所有编辑/新增能力', () => {
  it('readOnly 时没有可编辑单元格、没有新增入口，但保留复制与展开', () => {
    const long = 'word '.repeat(40);
    const { container } = mount({ value: { items: [{ body: long }] }, readOnly: true });
    expect(container.querySelector('[data-json-cell-edit]')).toBeNull();
    expect(container.querySelector('[data-json-cell-copy]')).not.toBeNull();
    expect(container.querySelector('[data-json-cell-toggle]')).not.toBeNull();
    expect(container.textContent).toContain('只读查看');
  });

  it('顶层标量字段 readOnly 时是只读文本而非输入框', () => {
    const { container } = mount({ value: { title: '标题' }, readOnly: true });
    expect(container.querySelector('input[data-json-field]')).toBeNull();
    expect(container.querySelector('[data-json-field-readonly="true"]')).not.toBeNull();
  });
});

describe('折叠态 line-clamp-3 不被 block 覆盖（P1.4）', () => {
  it('折叠态含 line-clamp-3 且不含 block，展开态相反', async () => {
    const long = 'word '.repeat(40);
    const { container } = mount({ value: { items: [{ body: long }] } });
    let value = container.querySelector('[data-json-cell-value]') as HTMLElement;
    expect(value.className).toContain('line-clamp-3');
    expect(value.className).not.toContain('block');
    await click(container.querySelector('[data-json-cell-toggle]'));
    value = container.querySelector('[data-json-cell-value]') as HTMLElement;
    expect(value.className).toContain('block');
    expect(value.className).not.toContain('line-clamp-3');
  });

  it('超长两行文本也判定为需要折叠', () => {
    expect(isLongCellText(`${'a'.repeat(60)}\n${'b'.repeat(60)}`)).toBe(true);
    expect(isLongCellText('short\nline')).toBe(false);
  });
});

describe('顶层长字段 / 含换行文本用自适应 textarea（P2.9）', () => {
  it('含换行的字符串字段渲染成 textarea 并保留换行', () => {
    const { container } = mount({ value: { note: 'line one\nline two' } });
    const area = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(area).not.toBeNull();
    expect(area.value).toBe('line one\nline two');
  });

  it('短单行字符串字段也用同一个 textarea（第 41 字不丢焦）', () => {
    const { container } = mount({ value: { title: 'short' } });
    const area = container.querySelector('textarea[data-json-field="title"]') as HTMLTextAreaElement;
    expect(area).not.toBeNull();
    expect(area.value).toBe('short');
    expect(container.querySelector('input[data-json-field="title"]')).toBeNull();
  });
});

describe('弹窗树标量叶子补齐展开 / 复制原文（P2.6）', () => {
  it('长字符串叶子渲染展开切换与复制原文（去引号）', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const long = 'x'.repeat(200);
    const { container } = mount({ value: { group: { blob: long } } });
    expect(container.querySelector('[data-json-edit-leaf="true"]')).not.toBeNull();
    const toggle = container.querySelector('[data-json-leaf-toggle="true"]');
    expect(toggle).not.toBeNull();
    await click(toggle);
    expect(toggle?.textContent).toBe('收起');
    await click(container.querySelector('[data-json-leaf-copy="true"]'));
    expect(writeText).toHaveBeenCalledWith(long);
  });
});

describe('树工具栏提供复制原文（P2.9）', () => {
  it('复制原文按钮把整份 JSON 写入剪贴板', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const { container } = mount({ value: { items: [{ a: 1 }] } });
    const copyAll = container.querySelector('[data-json-copy-all="true"]');
    expect(copyAll).not.toBeNull();
    await click(copyAll);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]?.[0]).toContain('"items"');
  });
});
