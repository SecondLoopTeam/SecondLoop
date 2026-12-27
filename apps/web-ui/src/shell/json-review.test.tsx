// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonReviewModal, JSON_TABLE_PAGE_SIZE } from './JsonReviewModal.js';

/**
 * WP-C1：JSON 全屏审校的结构化编辑。
 *
 * 这些断言都走真实 DOM（happy-dom），因为要验证的正是「结构编辑了什么、保存写出的是什么」：
 * 20 行必须全在 DOM 里、缺列与字面 null 必须不同、单元格改完保存的 payload 必须无损、非法
 * 原始文本必须挡住保存。源码级测试锁不住这些行为。
 */

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

type ModalProps = React.ComponentProps<typeof JsonReviewModal>;

function mount(over: Partial<ModalProps> = {}) {
  const handlers = {
    onChange: vi.fn(),
    onApprove: vi.fn(),
    onReject: vi.fn(),
    onSaveOnly: vi.fn(),
    onRestore: vi.fn(),
    onClose: vi.fn(),
  };
  const props: ModalProps = {
    label: '结构化数据',
    text: '{"a":1}',
    manual: false,
    waitingApproval: true,
    upstream: [],
    sharedSettings: [],
    busy: false,
    onChange: handlers.onChange,
    onApprove: handlers.onApprove,
    onReject: handlers.onReject,
    onSaveOnly: handlers.onSaveOnly,
    onRestore: handlers.onRestore,
    onClose: handlers.onClose,
    ...over,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<JsonReviewModal {...props} />);
  });
  mounted.push({ root, container });
  return { container, handlers };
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

function buttonContaining(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((button) =>
    (button.textContent ?? '').trim().includes(text),
  );
}

function objectRows(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    title: `第 ${index + 1} 条`,
    score: index,
  }));
}

describe('对象数组的结构化表格', () => {
  it('20 条对象数组渲染出全部 20 行，列头取有序并集', () => {
    const { container } = mount({ text: JSON.stringify({ items: objectRows(20) }) });
    const rows = container.querySelectorAll('[data-json-table-row]');
    expect(rows.length).toBe(20);
    // 第 20 行确实在 DOM 里，而不是被截断成前 10 行。
    expect((rows[19] as HTMLElement).textContent).toContain('第 20 条');
    const columns = Array.from(container.querySelectorAll('[data-json-column]')).map(
      (cell) => cell.textContent,
    );
    expect(columns).toEqual(['title', 'score']);
    expect(container.textContent).toContain('列表 · 20 项');
  });

  it('只有 1 条的对象数组同样成表', () => {
    const { container } = mount({ text: JSON.stringify({ items: [{ title: '试跑 1 条' }] }) });
    expect(container.querySelector('[data-json-table]')).not.toBeNull();
    expect(container.querySelectorAll('[data-json-table-row]').length).toBe(1);
    expect(container.textContent).toContain('列表 · 1 项');
    expect(container.textContent).toContain('试跑 1 条');
  });

  it('字面 null 画成斜体 null，缺列画成弱化 —，两者可区分', () => {
    const { container } = mount({
      text: JSON.stringify({ items: [{ a: null }, { b: 1 }] }),
    });
    const nulls = container.querySelectorAll('[data-json-null]');
    const missing = container.querySelectorAll('[data-json-missing]');
    expect(nulls.length).toBe(1);
    expect((nulls[0] as HTMLElement).textContent).toBe('null');
    expect((nulls[0] as HTMLElement).className).toContain('italic');
    // 第 1 行缺 b、第 2 行缺 a。
    expect(missing.length).toBe(2);
    expect((missing[0] as HTMLElement).textContent).toBe('—');
  });

  it('超过分页常量时只画一页并给出加载更多', () => {
    const { container } = mount({
      text: JSON.stringify({ items: objectRows(JSON_TABLE_PAGE_SIZE + 5) }),
    });
    expect(container.querySelectorAll('[data-json-table-row]').length).toBe(JSON_TABLE_PAGE_SIZE);
    expect(container.querySelector('[data-json-load-more]')).not.toBeNull();
    expect(container.textContent).toContain('还有 5 行');
  });
});

describe('单元格编辑与保存 payload', () => {
  it('改一个单元格后保存写回的是无损的整份 JSON', async () => {
    const long = '一段绝不能被截断的标题'.repeat(12);
    const { container, handlers } = mount({
      text: JSON.stringify({ items: [{ title: '旧标题', score: 1 }] }),
      waitingApproval: false,
    });

    await click(container.querySelector('[data-json-cell-edit]'));
    const input = container.querySelector('[data-scalar-editor] input') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    await typeValue(input as HTMLInputElement, long);
    await click(buttonByText(container, '确定'));

    await click(buttonByText(container, '保存修改'));

    expect(handlers.onSaveOnly).toHaveBeenCalledTimes(1);
    expect(handlers.onChange).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(handlers.onChange.mock.calls[0]?.[0] as string) as {
      items: Array<{ title: string; score: number }>;
    };
    expect(payload.items[0]?.title).toBe(long);
    expect(payload.items[0]?.title.length).toBe(long.length);
    expect(payload.items[0]?.score).toBe(1);
  });

  it('表格单元格编辑走 setAtPath：改第 2 行不碰第 1 行', async () => {
    const { container, handlers } = mount({
      text: JSON.stringify({ items: [{ title: '一' }, { title: '二' }] }),
      waitingApproval: false,
    });
    const secondRowCell = container.querySelector(
      '[data-json-table-row="1"] [data-json-cell-edit]',
    );
    await click(secondRowCell);
    const input = container.querySelector('[data-scalar-editor] input') as HTMLInputElement | null;
    await typeValue(input as HTMLInputElement, '二改');
    await click(buttonByText(container, '确定'));
    await click(buttonByText(container, '保存修改'));

    const payload = JSON.parse(handlers.onChange.mock.calls[0]?.[0] as string) as {
      items: Array<{ title: string }>;
    };
    expect(payload.items).toEqual([{ title: '一' }, { title: '二改' }]);
  });

  it('点击缺列 — 可补上字段并经 setAtPath 写回（P2-5）', async () => {
    const { container, handlers } = mount({
      text: JSON.stringify({ items: [{ a: 1 }, { b: 2 }] }),
      waitingApproval: false,
    });
    // 第 1 行缺 b：缺列单元格现在可点击补上，而不是一个不可改的弱化 —。
    const firstMissing = container.querySelector('[data-json-missing]');
    expect(firstMissing?.getAttribute('data-json-cell-edit')).toBe('true');
    await click(firstMissing);
    const editor = container.querySelector('[data-scalar-editor] textarea') as HTMLTextAreaElement | null;
    expect(editor).not.toBeNull();
    await typeValue(editor as HTMLTextAreaElement, '42');
    await click(buttonByText(container, '确定'));
    await click(buttonByText(container, '保存修改'));

    const payload = JSON.parse(handlers.onChange.mock.calls[0]?.[0] as string) as {
      items: Array<Record<string, unknown>>;
    };
    expect(payload.items[0]).toEqual({ a: 1, b: 42 });
  });
});

describe('嵌套对象 / 非均质数组的树', () => {
  it('默认展开顶层容器，叶子标量可编辑；全部折叠 / 全部展开可用', async () => {
    const { container } = mount({
      text: JSON.stringify({ meta: { title: '嵌套标题' }, tags: [1, 'a'] }),
    });
    // 顶层容器默认展开，深层字段可见。
    const leaves = container.querySelectorAll('[data-json-edit-leaf]');
    expect(leaves.length).toBe(3);
    expect(container.textContent).toContain('嵌套标题');

    await click(container.querySelector('[data-json-collapse-all]'));
    expect(container.querySelectorAll('[data-json-edit-leaf]').length).toBe(0);

    await click(container.querySelector('[data-json-expand-all]'));
    expect(container.querySelectorAll('[data-json-edit-leaf]').length).toBe(3);
  });

  it('树里的叶子编辑经 setAtPath 合并回整份对象', async () => {
    const { container, handlers } = mount({
      text: JSON.stringify({ meta: { title: '旧' }, keep: true }),
      waitingApproval: false,
    });
    await click(container.querySelector('[data-json-edit-leaf]'));
    const input = container.querySelector('[data-scalar-editor] input') as HTMLInputElement | null;
    await typeValue(input as HTMLInputElement, '新标题');
    await click(buttonByText(container, '确定'));
    await click(buttonByText(container, '保存修改'));

    const payload = JSON.parse(handlers.onChange.mock.calls[0]?.[0] as string) as {
      meta: { title: string };
      keep: boolean;
    };
    expect(payload).toEqual({ meta: { title: '新标题' }, keep: true });
  });
});

describe('原始文本页签', () => {
  it('默认以 2 空格格式化呈现，并提供格式化按钮', () => {
    const { container } = mount({
      text: '{"a":1,"b":[2,3]}',
      initialTab: 'raw',
    });
    const editor = container.querySelector('[data-json-raw-editor]') as HTMLTextAreaElement | null;
    expect(editor).not.toBeNull();
    expect(editor?.value).toBe(JSON.stringify({ a: 1, b: [2, 3] }, null, 2));
    expect(editor?.value).toContain('\n  "a": 1');
    expect(container.querySelector('[data-json-format]')).not.toBeNull();
  });

  it('非法 JSON 就地显示带位置的错误并禁止保存', () => {
    const { container, handlers } = mount({
      text: '{"a": }',
      initialTab: 'raw',
      waitingApproval: true,
    });
    const error = container.querySelector('[data-json-raw-error]');
    expect(error).not.toBeNull();
    expect(error?.textContent).toContain('第 1 行');
    expect(container.textContent).toContain('JSON 格式异常，已切换原文显示');

    const approve = buttonByText(container, '采纳放行');
    expect(approve?.disabled).toBe(true);
    const saveAndApprove = buttonByText(container, '保存修改并放行');
    expect(saveAndApprove?.disabled).toBe(true);
    expect(handlers.onChange).not.toHaveBeenCalled();
    expect(handlers.onApprove).not.toHaveBeenCalled();
  });

  it('格式化按钮把单行 JSON 排成 2 空格缩进', async () => {
    const { container } = mount({ text: '{"a":1}', initialTab: 'raw' });
    const editor = container.querySelector('[data-json-raw-editor]') as HTMLTextAreaElement;
    await typeValue(editor, '{"a":1,"b":2}');
    await click(container.querySelector('[data-json-format]'));
    expect((container.querySelector('[data-json-raw-editor]') as HTMLTextAreaElement).value).toBe(
      JSON.stringify({ a: 1, b: 2 }, null, 2),
    );
  });
});

describe('畸形 JSON 全屏降级（P1-1 / P2-9）', () => {
  it('默认页签遇到畸形正文时展示固定文案 + 等宽全文，并把高亮切到原始文本', () => {
    const malformed = '{"account": "MS4w", "videos": [';
    const { container } = mount({ text: malformed });
    // 固定文案走 warning 语义的柔和提示条。
    expect(container.textContent).toContain('JSON 格式异常，已切换原文显示');
    expect(container.querySelector('[data-json-degraded="true"]')).not.toBeNull();
    // 等宽全文：原始文本编辑器（monospace）持有完整原文，不白屏、不抛错。
    const editor = container.querySelector('[data-json-raw-editor]') as HTMLTextAreaElement | null;
    expect(editor).not.toBeNull();
    expect(editor?.value).toBe(malformed);
    // 页签高亮与实际内容一致：激活的是「原始文本」。
    expect(container.querySelector('[data-json-active-tab]')?.getAttribute('data-json-active-tab')).toBe('raw');
    const activeTab = container.querySelector('[data-tab][data-active="true"]');
    expect(activeTab?.textContent).toContain('原始文本');
  });

  it('畸形正文可在原始文本里修正后保存', async () => {
    const { container, handlers } = mount({ text: '{"a": }', waitingApproval: false });
    const editor = container.querySelector('[data-json-raw-editor]') as HTMLTextAreaElement;
    await typeValue(editor, '{"a": 1}');
    // 修正后降级提示消失，保存可用。
    expect(container.querySelector('[data-json-degraded="true"]')).toBeNull();
    await click(buttonByText(container, '保存修改'));
    expect(handlers.onSaveOnly).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(handlers.onChange.mock.calls[0]?.[0] as string) as { a: number };
    expect(payload).toEqual({ a: 1 });
  });

  it('从非法改到合法的过程中 textarea 不被卸载、页签不跳变，合法后保存可点（P2-2）', async () => {
    const { container, handlers } = mount({ text: '{"a": }', waitingApproval: false });
    const editor = container.querySelector('[data-json-raw-editor]') as HTMLTextAreaElement;
    expect(editor).not.toBeNull();

    await typeValue(editor, '{"a": 1}');

    // 降级时 mode 已同步为 raw：改正后仍停在原文编辑，同一个 textarea 节点还在。
    expect(container.querySelector('[data-json-raw-editor]')).toBe(editor);
    expect(
      container.querySelector('[data-json-active-tab]')?.getAttribute('data-json-active-tab'),
    ).toBe('raw');
    expect(container.querySelector('[data-tab][data-active="true"]')?.textContent).toContain(
      '原始文本',
    );
    const save = buttonByText(container, '保存修改');
    expect(save?.disabled).toBe(false);
    await click(save);
    expect(handlers.onSaveOnly).toHaveBeenCalledTimes(1);
  });

  it('initialTab="compare" 且畸形正文时高亮与实际内容一致（P2-2）', async () => {
    const { container } = mount({
      text: '{"a": }',
      initialTab: 'compare',
      aiOriginal: { json: { a: 1 } },
    });
    // 畸形正文只有原始文本可信：高亮落在「原始文本」，内容也是原文编辑器，
    // 而不是高亮着「对比 AI 原稿」却只给一句无法对比的提示。
    expect(container.querySelector('[data-tab][data-active="true"]')?.textContent).toContain(
      '原始文本',
    );
    expect(
      container.querySelector('[data-json-active-tab]')?.getAttribute('data-json-active-tab'),
    ).toBe('raw');
    expect(container.querySelector('[data-json-raw-editor]')).not.toBeNull();
    expect(container.querySelector('[data-diff-invalid="true"]')).toBeNull();

    // 畸形期间点其它页签不改变状态机，仍停在原文编辑。
    await click(container.querySelector('[data-tab="compare"]'));
    expect(
      container.querySelector('[data-json-active-tab]')?.getAttribute('data-json-active-tab'),
    ).toBe('raw');
    await click(container.querySelector('[data-tab="form"]'));
    expect(
      container.querySelector('[data-json-active-tab]')?.getAttribute('data-json-active-tab'),
    ).toBe('raw');
  });
});

describe('对比 AI 原稿页签', () => {
  it('双方先格式化再 diff：嵌套改动可见为可读的一行', () => {
    const { container } = mount({
      text: '{"a":{"x":2}}',
      initialTab: 'compare',
      aiOriginal: { json: { a: { x: 1 } } },
    });
    expect(container.textContent).toContain('共修改 1 处');
    expect(container.querySelector('[data-artifact-diff="text"]')).not.toBeNull();
    // 格式化把嵌套字段摊到了自己的行上（紧凑原文里没有 `"a": {` 后跟换行的形态），
    // 改动收敛到数字 1 → 2，而不是把整份 JSON 当一行整体标红。
    expect(container.textContent).toContain('"a": {');
    expect(container.textContent).toContain('"x": ');
    expect(container.querySelector('[data-diff-text] .line-through')?.textContent).toBe('1');
  });

  it('内容相同只差排版时没有改动', () => {
    const { container } = mount({
      text: '{"a":{"x":1}}',
      initialTab: 'compare',
      aiOriginal: { json: { a: { x: 1 } } },
    });
    expect(container.textContent).toContain('暂无改动');
  });
});
describe('只读审校（readOnly，Issue #168）', () => {
  it('readOnly={true} 展示统一只读横幅，并禁用编辑与全部写/审控件', () => {
    const { container, handlers } = mount({
      text: JSON.stringify({ items: [{ title: 'a' }] }),
      readOnly: true,
      waitingApproval: true,
    });
    // 统一只读横幅 + 头部只读徽标。
    expect(container.querySelector('[data-read-only-notice="true"]')).not.toBeNull();
    expect(container.querySelector('[data-json-readonly-badge="true"]')).not.toBeNull();
    // 结构视图不再有可编辑单元格。
    expect(container.querySelector('[data-json-cell-edit]')).toBeNull();
    // 底栏只剩「关闭」：没有采纳放行 / 保存修改并放行 / 打回重做。
    expect(buttonByText(container, '采纳放行')).toBeUndefined();
    expect(buttonByText(container, '保存修改并放行')).toBeUndefined();
    expect(buttonByText(container, '打回重做')).toBeUndefined();
    expect(buttonByText(container, '关闭')).toBeDefined();
    expect(handlers.onApprove).not.toHaveBeenCalled();
    expect(handlers.onSaveOnly).not.toHaveBeenCalled();
  });

  it('readOnly={true} 时原始文本编辑器不可改、且没有格式化按钮', () => {
    const { container } = mount({
      text: JSON.stringify({ a: 1 }),
      initialTab: 'raw',
      readOnly: true,
    });
    const editor = container.querySelector('[data-json-raw-editor]') as HTMLTextAreaElement;
    expect(editor.readOnly).toBe(true);
    expect(container.querySelector('[data-json-format]')).toBeNull();
  });

  it('readOnly={undefined} 与既有可编辑行为 100% 等价', () => {
    const { container } = mount({
      text: JSON.stringify({ items: [{ title: 'a' }] }),
      waitingApproval: true,
    });
    expect(container.querySelector('[data-read-only-notice="true"]')).toBeNull();
    expect(container.querySelector('[data-json-readonly-badge="true"]')).toBeNull();
    expect(container.querySelector('[data-json-cell-edit]')).not.toBeNull();
    expect(buttonByText(container, '采纳放行')).toBeDefined();
    expect(buttonByText(container, '打回重做')).toBeDefined();
  });
});
