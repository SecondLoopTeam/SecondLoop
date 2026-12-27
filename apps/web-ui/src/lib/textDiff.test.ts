import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { diffJson, diffJsonText, diffText, diffTextLines } from './textDiff.js';
import { TextReviewModal } from '../shell/TextReviewModal.js';
import { JsonReviewModal } from '../shell/JsonReviewModal.js';

/**
 * 差异引擎的单测 + 弹窗第三页签的接线验证。
 *
 * 纯函数部分直接断言 segments/fields；弹窗部分用 `renderToStaticMarkup` 渲染「打开即定位」
 * 的那一帧——`initialTab === 'compare'` 时状态初值就是对比页签，无需交互即可看到正文，这正好
 * 把「直接定位到对比页签」这条接线锁住。
 */

function textOf(segments: ReadonlyArray<{ text: string }>): string {
  return segments.map((segment) => segment.text).join('');
}

describe('diffText 文本语义差异', () => {
  it('完全相同：count 为 0，全部 equal', () => {
    const result = diffText('今天很好', '今天很好');
    expect(result.count).toBe(0);
    expect(result.segments.every((segment) => segment.type === 'equal')).toBe(true);
    expect(textOf(result.segments)).toBe('今天很好');
  });

  it('纯新增：只有当前内容，产生 ins 段', () => {
    const result = diffText('', '新增内容');
    expect(result.count).toBe(1);
    expect(result.segments.some((segment) => segment.type === 'ins' && segment.text.includes('新增内容'))).toBe(true);
    expect(result.segments.some((segment) => segment.type === 'del')).toBe(false);
  });

  it('纯删除：只有原稿，产生 del 段', () => {
    const result = diffText('删除内容', '');
    expect(result.count).toBe(1);
    expect(result.segments.some((segment) => segment.type === 'del' && segment.text.includes('删除内容'))).toBe(true);
    expect(result.segments.some((segment) => segment.type === 'ins')).toBe(false);
  });

  it('整行替换：一行改掉算一处改动', () => {
    const result = diffText('第一行\n第二行\n第三行', '第一行\n第二行改了\n第三行');
    expect(result.count).toBe(1);
    expect(result.segments).toContainEqual({ type: 'del', text: '第二行' });
    expect(result.segments.some((segment) => segment.type === 'ins' && segment.text.includes('第二行改了'))).toBe(true);
  });

  it('行内 token 级：按标点切分，改动收敛到短语而非整行', () => {
    const result = diffText('标题：你好', '标题：你们好');
    expect(result.count).toBe(1);
    // 「标题：」保持 equal，「你好 / 你们好」各自成 del/ins。
    expect(result.segments).toContainEqual({ type: 'equal', text: '标题：' });
    expect(result.segments).toContainEqual({ type: 'del', text: '你好' });
    expect(result.segments).toContainEqual({ type: 'ins', text: '你们好' });
  });

  it('多行跨行：多段改动分别计数', () => {
    const result = diffText('a\nb\nc', 'a\nB\nc\nd');
    expect(result.count).toBe(2);
  });

  it('超限降级：行数超过上界时整行标红绿，不做行内 token', () => {
    const lines = Array.from({ length: 2001 }, (_, index) => `prefix ${String(index)} alpha beta`);
    const current = [...lines];
    current[5] = 'prefix 5 alpha GAMMA';
    const result = diffText(lines.join('\n'), current.join('\n'));
    expect(result.count).toBe(1);
    // 降级后删除侧应是整行，而不是把 beta 单独切出来。
    expect(result.segments.some((segment) => segment.type === 'del' && segment.text.startsWith('prefix 5 alpha beta'))).toBe(true);
    expect(result.segments.some((segment) => segment.type === 'del' && segment.text === 'beta')).toBe(false);
  });
});

describe('diffJson 顶层字段差异', () => {
  it('完全相同：count 为 0', () => {
    const result = diffJson({ a: 1, b: 'x' }, { a: 1, b: 'x' });
    expect(result.count).toBe(0);
    expect(result.fields.every((field) => field.kind === 'equal')).toBe(true);
  });

  it('原语字段改动：标 changed 并给出前后文本', () => {
    const result = diffJson({ a: 1, b: 'x' }, { a: 2, b: 'x' });
    expect(result.count).toBe(1);
    const fieldA = result.fields.find((field) => field.key === 'a');
    expect(fieldA).toMatchObject({ kind: 'changed', aiText: '1', curText: '2' });
    const fieldB = result.fields.find((field) => field.key === 'b');
    expect(fieldB?.kind).toBe('equal');
  });

  it('深层嵌套只判等：内部变了整体标已修改', () => {
    const changed = diffJson({ a: { x: 1 } }, { a: { x: 2 } });
    expect(changed.count).toBe(1);
    const field = changed.fields.find((entry) => entry.key === 'a');
    expect(field?.kind).toBe('changed');
    expect(field?.aiText).toBe('{"x":1}');
    expect(field?.curText).toBe('{"x":2}');

    const same = diffJson({ a: { x: 1 } }, { a: { x: 1 } });
    expect(same.count).toBe(0);
  });

  it('新增 / 删除字段都算一次改动', () => {
    const added = diffJson({ a: 1 }, { a: 1, b: 2 });
    expect(added.count).toBe(1);
    expect(added.fields.find((field) => field.key === 'b')).toMatchObject({
      kind: 'changed',
      aiText: '（无）',
      curText: '2',
    });

    const removed = diffJson({ a: 1, b: 2 }, { a: 1 });
    expect(removed.count).toBe(1);
    expect(removed.fields.find((field) => field.key === 'b')).toMatchObject({
      kind: 'changed',
      aiText: '2',
      curText: '（无）',
    });
  });

  it('长值整体标注并截断，不做内部字符 diff', () => {
    const long = 'x'.repeat(200);
    const result = diffJson({ text: 'y'.repeat(200) }, { text: long });
    expect(result.count).toBe(1);
    const field = result.fields.find((entry) => entry.key === 'text');
    expect(field?.kind).toBe('changed');
    expect(field?.curText?.endsWith('…')).toBe(true);
  });

  it('字段数超限时按上界截断', () => {
    const ai: Record<string, number> = {};
    const cur: Record<string, number> = {};
    for (let index = 0; index < 250; index++) {
      ai[`k${String(index)}`] = index;
      cur[`k${String(index)}`] = index + 1;
    }
    const result = diffJson(ai, cur);
    expect(result.fields.length).toBe(200);
    expect(result.count).toBe(200);
  });

  it('根不是对象时整体当成单字段比较', () => {
    const result = diffJson('a', 'b');
    expect(result.count).toBe(1);
    expect(result.fields[0]).toMatchObject({ key: '内容', kind: 'changed' });
  });
});

// ---------------------------------------------------------------------------
// 弹窗第三页签接线
// ---------------------------------------------------------------------------

const noop = (): void => undefined;

function textModalProps(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    label: '文案',
    text: '我的修改内容',
    manual: false,
    waitingApproval: false,
    upstream: [],
    sharedSettings: [],
    onChange: noop,
    onApprove: noop,
    onReject: noop,
    onSaveOnly: noop,
    onRestore: noop,
    onClose: noop,
    busy: false,
    ...over,
  };
}

function jsonModalProps(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    label: '结构化',
    text: '{"a":2}',
    manual: false,
    waitingApproval: false,
    upstream: [],
    sharedSettings: [],
    onChange: noop,
    onApprove: noop,
    onReject: noop,
    onSaveOnly: noop,
    onRestore: noop,
    onClose: noop,
    busy: false,
    ...over,
  };
}

describe('文本审校弹窗的三个页签', () => {
  it('有有效 AI 原稿基线时渲染可读排版 / 原文编辑 / 对比 AI 原稿三个页签', () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        TextReviewModal,
        textModalProps({ aiOriginal: { text: 'AI 原稿内容' } }) as never,
      ),
    );
    expect(markup).toContain('可读排版');
    expect(markup).toContain('原文编辑');
    expect(markup).toContain('对比 AI 原稿');
  });

  it('initialTab=compare 直接定位到对比页签并显示差异', () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        TextReviewModal,
        textModalProps({ initialTab: 'compare', aiOriginal: { text: 'AI 原稿内容' } }) as never,
      ),
    );
    expect(markup).toContain('共修改');
    // 对比正文直接可见，证明打开即落在对比页签。
    expect(markup).toContain('AI 原稿内容');
  });

  it('无 AI 原稿时不渲染对比页签，并回退展示正常正文', () => {
    const markup = renderToStaticMarkup(
      React.createElement(TextReviewModal, textModalProps({ initialTab: 'compare', aiOriginal: null }) as never),
    );
    // Spec #168：无基线绝不摆空壳对比页签，而是回退到可读正文。
    expect(markup).not.toContain('对比 AI 原稿');
    expect(markup).not.toContain('该产物无 AI 原稿，暂无对比内容');
    expect(markup).toContain('我的修改内容');
  });
});

describe('JSON 审校弹窗的三个页签', () => {
  it('有有效 AI 原稿基线时渲染字段表单 / 原始文本 / 对比 AI 原稿三个页签', () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        JsonReviewModal,
        jsonModalProps({ aiOriginal: { json: { a: 1 } } }) as never,
      ),
    );
    expect(markup).toContain('字段表单');
    expect(markup).toContain('原始文本');
    expect(markup).toContain('对比 AI 原稿');
  });

  it('initialTab=compare 直接定位并显示字段差异', () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        JsonReviewModal,
        jsonModalProps({ initialTab: 'compare', aiOriginal: { json: { a: 1 } } }) as never,
      ),
    );
    expect(markup).toContain('共修改 1 处');
  });

  it('无 AI 原稿时不渲染对比页签，并回退到字段表单', () => {
    const markup = renderToStaticMarkup(
      React.createElement(JsonReviewModal, jsonModalProps({ initialTab: 'compare', aiOriginal: null }) as never),
    );
    expect(markup).not.toContain('对比 AI 原稿');
    expect(markup).not.toContain('该产物无 AI 原稿，暂无对比内容');
    expect(markup).toContain('字段表单');
  });
});

describe('diffJsonText 格式化后对比（WP-C1）', () => {
  it('先 prettyJson 再 diff：紧凑单行的嵌套改动落在自己那一行上', () => {
    const result = diffJsonText({ a: { x: 1 } }, { a: { x: 2 } });
    const text = textOf(result.segments);
    expect(result.count).toBe(1);
    // 2 空格格式化后有换行，不是把整份 JSON 当一整行判「已修改」。
    expect(text).toContain('\n');
    expect(text).toContain('"a": {');
    expect(text).toContain('"x": ');
    // 改动收敛到数字本身，而不是整行整块标红。
    expect(result.segments.some((segment) => segment.type === 'del' && segment.text === '1')).toBe(true);
    expect(result.segments.some((segment) => segment.type === 'ins' && segment.text.startsWith('2'))).toBe(true);
  });

  it('相同内容只差排版时 count 为 0', () => {
    expect(diffJsonText({ a: 1, b: [1, 2] }, { a: 1, b: [1, 2] }).count).toBe(0);
  });

  it('对象数组的增行按行给出 del / ins，而不是整体标已修改', () => {
    const result = diffJsonText(
      { items: [{ title: '一' }] },
      { items: [{ title: '一' }, { title: '二' }] },
    );
    expect(result.count).toBe(1);
    const text = textOf(result.segments);
    expect(text).toContain('"title": "一"');
    expect(text).toContain('"title": "二"');
    expect(result.segments.some((segment) => segment.type === 'ins')).toBe(true);
  });
});

describe('diffText 大输入的线性退化（P0-4）', () => {
  it('1 万行全不同时走线性路径，不分配 O(n·m) 矩阵且返回整段 del/ins', () => {
    const ai = Array.from({ length: 10_000 }, (_, index) => `原稿第 ${String(index)} 行 alpha`);
    const current = Array.from({ length: 10_000 }, (_, index) => `新稿第 ${String(index)} 行 beta`);
    const started = Date.now();
    const result = diffText(ai.join('\n'), current.join('\n'));
    const elapsed = Date.now() - started;

    // 有改动、且删除侧 / 新增侧都是整段线性输出。
    expect(result.count).toBeGreaterThan(0);
    expect(result.segments.some((segment) => segment.type === 'del')).toBe(true);
    expect(result.segments.some((segment) => segment.type === 'ins')).toBe(true);
    // 线性退化必须在可接受时间内完成（O(n·m) 的 1e8 单元格会远超此阈值）。
    expect(elapsed).toBeLessThan(2_000);
  });

  it('超过 2 万字符的单侧同样退化而不崩溃', () => {
    const ai = 'A'.repeat(25_000);
    const current = 'B'.repeat(25_000);
    const result = diffText(ai, current);
    expect(result.segments.some((segment) => segment.type === 'del')).toBe(true);
    expect(result.segments.some((segment) => segment.type === 'ins')).toBe(true);
  });
});

describe('diffJson 短原语可读（P2-13）', () => {
  it('短字符串变更给出可读的前后整值，不做不可读截断', () => {
    const result = diffJson({ title: '夏天冷萃咖啡' }, { title: '夏日冷萃咖啡' });
    const field = result.fields.find((entry) => entry.key === 'title');
    expect(field?.kind).toBe('changed');
    expect(field?.aiText).toBe('夏天冷萃咖啡');
    expect(field?.curText).toBe('夏日冷萃咖啡');
  });

  it('短数字 / 布尔原语变更给出可读的前后值', () => {
    expect(diffJson({ n: 1 }, { n: 2 }).fields.find((field) => field.key === 'n')).toMatchObject({
      kind: 'changed',
      aiText: '1',
      curText: '2',
    });
    expect(
      diffJson({ on: true }, { on: false }).fields.find((field) => field.key === 'on'),
    ).toMatchObject({ kind: 'changed', aiText: 'true', curText: 'false' });
  });
});

describe('diffTextLines 行级 diff（抽屉文件 Tab / 行号槽）', () => {
  it('保留两侧行号：上下文行同时有旧/新号，删除行只有旧号，新增行只有新号', () => {
    const before = 'a\nb\nc';
    const after = 'a\nx\nc';
    const { lines, count, degraded } = diffTextLines(before, after);
    expect(count).toBe(1);
    expect(degraded).toBe(false);
    const equal = lines.filter((line) => line.type === 'equal');
    expect(equal.map((line) => [line.oldNumber, line.newNumber])).toEqual([
      [1, 1],
      [3, 3],
    ]);
    const del = lines.find((line) => line.type === 'del');
    expect(del?.oldNumber).toBe(2);
    expect(del?.newNumber).toBeUndefined();
    expect(del?.oldCursor).toBe(1);
    const ins = lines.find((line) => line.type === 'ins');
    expect(ins?.newNumber).toBe(2);
    expect(ins?.oldNumber).toBeUndefined();
    // The paired del row above already consumed old line 2, so the cursor is two lines in.
    expect(ins?.oldCursor).toBe(2);
  });

  it('成对的行内改动拆成旧行 + 新行，只保留各自一侧的 token', () => {
    const { lines } = diffTextLines('const a = 1;', 'const a = 2;');
    expect(lines.map((line) => line.type)).toEqual(['del', 'ins']);
    expect(lines[0]?.text).toBe('const a = 1;');
    expect(lines[1]?.text).toBe('const a = 2;');
    // 两侧都拿到同一份 token 片段，渲染时只挑自己一侧（另一侧 token 不出现）。
    expect(lines[0]?.segments?.some((segment) => segment.type === 'del')).toBe(true);
    expect(lines[1]?.segments?.some((segment) => segment.type === 'ins')).toBe(true);
  });

  it('降级模式下保持行块级比较但不进 DP', () => {
    const longBefore = 'a'.repeat(21_000);
    const longAfter = `${'a'.repeat(21_000)}\nb`;
    const { degraded, lines } = diffTextLines(longBefore, longAfter);
    expect(degraded).toBe(true);
    expect(lines.some((line) => line.type === 'ins' && line.text === 'b')).toBe(true);
  });
});
