import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ArtifactDiffView } from './ArtifactDiffView.js';

/**
 * ArtifactDiffView 是纯展示组件，断言它吐出的标记即可：红删绿增的类名、跨行圆角的
 * `box-decoration-break`、图例、计数与中文空态，都在渲染结果里能直接看到。
 */

describe('ArtifactDiffView 文本差异渲染', () => {
  const markup = renderToStaticMarkup(
    <ArtifactDiffView
      mode="text"
      count={1}
      segments={[
        { type: 'equal', text: '开头' },
        { type: 'del', text: '原稿片段' },
        { type: 'ins', text: '我的片段' },
      ]}
    />,
  );

  it('删除侧用红色删除线、新增侧用绿色高亮', () => {
    expect(markup).toContain('line-through');
    expect(markup).toContain('bg-danger-soft');
    expect(markup).toContain('text-danger-ink');
    expect(markup).toContain('bg-success-soft');
    expect(markup).toContain('text-success-ink');
  });

  it('行内 span 使用 box-decoration-break: clone', () => {
    expect(markup).toContain('box-decoration-break:clone');
  });

  it('显示改动计数与红绿图例', () => {
    expect(markup).toContain('共修改 1 处');
    expect(markup).toContain('红删除线 = AI 原稿');
    expect(markup).toContain('绿高亮 = 我的修改');
  });
});

describe('ArtifactDiffView 空态', () => {
  it('无差异时显示中文空态', () => {
    const markup = renderToStaticMarkup(
      <ArtifactDiffView mode="text" count={0} segments={[{ type: 'equal', text: '一样' }]} />,
    );
    expect(markup).toContain('当前内容与 AI 原稿一致，暂无改动差异');
    expect(markup).toContain('data-diff-empty="true"');
  });
});

describe('ArtifactDiffView JSON 字段渲染', () => {
  const markup = renderToStaticMarkup(
    <ArtifactDiffView
      mode="json"
      count={1}
      fields={[
        { key: '标题', kind: 'changed', aiText: '旧标题', curText: '新标题' },
        { key: '字数', kind: 'equal', curText: '100' },
      ]}
    />,
  );

  it('变更字段同时显示原稿与修改并上色', () => {
    expect(markup).toContain('标题');
    expect(markup).toContain('旧标题');
    expect(markup).toContain('新标题');
    expect(markup).toContain('line-through');
    expect(markup).toContain('bg-success-soft');
    expect(markup).toContain('共修改 1 处');
  });

  it('未变更字段照常显示', () => {
    expect(markup).toContain('字数');
    expect(markup).toContain('100');
  });

  it('字段无差异时显示空态', () => {
    const empty = renderToStaticMarkup(
      <ArtifactDiffView mode="json" count={0} fields={[{ key: 'a', kind: 'equal', curText: '1' }]} />,
    );
    expect(empty).toContain('当前内容与 AI 原稿一致，暂无改动差异');
  });
});
