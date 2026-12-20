import { describe, expect, it } from 'vitest';
import type { GraphIR } from '@secondloop/core';
import { humanizeValidationReason, nodeLabelsFromGraph } from './build-humanize.js';

/**
 * Every user-facing reason (recovery card, round log, dock) must read as plain Chinese —
 * never a raw English validator sentence and never an internal node/edge id. These pin the
 * known shapes the core validator emits plus the gentle fallback.
 */

const labels = new Map<string, string>([
  ['scrape-douyin', '抓取抖音账号'],
  ['scrape-report', '生成抖音报告'],
  ['build-table', '汇总导出表格'],
  ['scrape-1', '抓取视频列表'],
]);

describe('humanizeValidationReason', () => {
  it('translates a cycle error and maps node ids to display labels', () => {
    const out = humanizeValidationReason(
      'nodes scrape-douyin -> scrape-report form a cycle with no loop edge, so it could never terminate',
      labels,
    );
    expect(out).toContain('未设置循环条件的回环');
    expect(out).toContain('抓取抖音账号');
    expect(out).toContain('生成抖音报告');
    expect(out).not.toContain('scrape-douyin');
    expect(out).not.toMatch(/form a cycle/i);
  });

  it('translates a slot-binding error without leaking the edge id or slot name', () => {
    const out = humanizeValidationReason(
      'edge "e-build-table-9f2-no-such-out" binds slot "no-such-out", which step "build-table" does not declare as an output',
      labels,
    );
    expect(out).toContain('汇总导出表格');
    expect(out).toContain('未声明的输出端口');
    expect(out).not.toContain('e-build-table');
    expect(out).not.toContain('no-such-out');
    expect(out).not.toMatch(/binds slot/i);
  });

  it('humanizes every segment of a multi-issue reason', () => {
    const out = humanizeValidationReason(
      'nodes scrape-douyin -> scrape-report form a cycle with no loop edge, so it could never terminate；edge "e-x" binds slot "no-such-out", which step "build-table" does not declare as an output',
      labels,
    );
    expect(out).toContain('未设置循环条件的回环');
    expect(out).toContain('未声明的输出端口');
    expect(out).not.toMatch(/form a cycle|binds slot/i);
  });

  it('maps ids inside an already-Chinese message', () => {
    const out = humanizeValidationReason('步骤「scrape-1」既没有输入端口，也没有入边', labels);
    expect(out).toContain('抓取视频列表');
    expect(out).not.toContain('scrape-1');
  });

  it('replaces an unknown referenced id with a neutral word, never the raw id', () => {
    const out = humanizeValidationReason('node "ghost-step" does not exist', labels);
    expect(out).toContain('不存在');
    expect(out).not.toContain('ghost-step');
  });

  it('keeps a 3A account-ambiguity reason actionable and operator-facing', () => {
    const out = humanizeValidationReason(
      '步骤「抓取抖音账号」未指定网站账号，站点 douyin.com 下有多个账号（抖音主号、抖音测试号），请让用户明确选择其中一个：抖音主号(acct-main)、抖音测试号(acct-test)',
      labels,
    );
    expect(out).toContain('抖音主号');
    expect(out).toContain('抖音测试号');
    expect(out).toContain('请从下列账号中明确选择一个');
    expect(out).not.toContain('请让用户');
  });

  it('falls back to gentle Chinese for an unrecognised English error', () => {
    const out = humanizeValidationReason('some totally unknown english validator failure', labels);
    expect(out).toMatch(/[\u4e00-\u9fff]/u);
    expect(out).not.toMatch(/english validator/i);
  });

  it('returns an empty string for an empty reason', () => {
    expect(humanizeValidationReason('   ', labels)).toBe('');
  });
});

describe('nodeLabelsFromGraph', () => {
  it('uses the node label and falls back to 步骤 N for an unlabeled node', () => {
    const graph: GraphIR = {
      graphId: 'g',
      version: 0,
      blackboardSchemaVersion: 0,
      edges: [],
      nodes: [
        {
          id: 'a',
          nodeType: 'artifact',
          label: '入口 · 指定账号',
          dataType: { media: 'text', cardinality: 'single' },
        },
        {
          id: 'b',
          nodeType: 'step',
          label: '',
          kind: 'light',
          executionTier: 'fast',
          inputs: [],
          outputs: [],
          config: {},
        },
      ],
    };
    const map = nodeLabelsFromGraph(graph);
    expect(map.get('a')).toBe('入口 · 指定账号');
    expect(map.get('b')).toBe('步骤 2');
    expect(nodeLabelsFromGraph(null).size).toBe(0);
  });
});
