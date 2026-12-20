import { describe, expect, it } from 'vitest';
import { deriveWorkflowName } from './workflowName.js';

describe('deriveWorkflowName', () => {
  it('keeps an instruction up to 36 characters whole', () => {
    const sentence = '给定一个抖音用户 id，打开他的主页，抓取最新 20 个视频的点赞数';
    expect(Array.from(sentence).length).toBeLessThanOrEqual(36);
    expect(deriveWorkflowName(sentence)).toBe(sentence);
  });

  it('trims and collapses whitespace before judging length', () => {
    expect(deriveWorkflowName('  写一条   冷萃咖啡文案 \n')).toBe('写一条 冷萃咖啡文案');
  });

  it('falls back when the instruction has no usable content', () => {
    expect(deriveWorkflowName('')).toBe('未命名工作流');
    expect(deriveWorkflowName(' \n\t ')).toBe('未命名工作流');
    // Punctuation-only input must fall back at any length, not just when it exceeds 36.
    expect(deriveWorkflowName('，，，')).toBe('未命名工作流');
    expect(deriveWorkflowName('！！！')).toBe('未命名工作流');
  });

  it('keeps the longest complete clause prefix within 36 characters, not just the first clause', () => {
    const instruction =
      '登录站点之后先确认账号状态，再进入创作者主页，抓取最新二十条视频的完整标题和点赞数，最后把结果写入报告文件并核对';
    const name = deriveWorkflowName(instruction);
    expect(name).toBe('登录站点之后先确认账号状态，再进入创作者主页');
    expect(Array.from(name).length).toBeLessThanOrEqual(36);
  });

  it('strips a trailing non-sentence comma or semicolon from the chosen prefix', () => {
    const commaSentence = `${'甲'.repeat(15)}，${'乙'.repeat(15)}，尾巴尾巴尾巴尾巴`;
    const semicolonSentence = `${'甲'.repeat(15)}；${'乙'.repeat(15)}；尾巴尾巴尾巴尾巴`;
    expect(deriveWorkflowName(commaSentence)).toBe(`${'甲'.repeat(15)}，${'乙'.repeat(15)}`);
    expect(deriveWorkflowName(semicolonSentence)).toBe(`${'甲'.repeat(15)}；${'乙'.repeat(15)}`);
  });

  it('does not treat dots inside URLs or domains as clause breaks', () => {
    const instruction = '打开 https://github.com/org/repo/issues 汇总最新 20 条未关闭的 issue';
    const name = deriveWorkflowName(instruction);
    expect(name).toContain('https://github.com');
    expect(name).not.toBe('打开 https://github.');
    expect(name.endsWith('…')).toBe(true);
  });

  it('does not truncate a decimal or version number at the dot', () => {
    const instruction = '升级到 v2.0 之后抓取最新 20 条 issue 并汇总列表页可见标题和点赞数';
    const name = deriveWorkflowName(instruction);
    expect(name).toContain('v2.0');
    expect(name).not.toBe('升级到 v2.');
  });

  it('hard-cuts an unbroken word instead of falling back to the unnamed default', () => {
    expect(deriveWorkflowName('a'.repeat(50))).toBe(`${'a'.repeat(36)}…`);
  });

  it('truncates a clause longer than 36 characters with an ellipsis', () => {
    const instruction = '抓取最新二十条视频的完整标题和点赞数以及每一条视频的发布时间和评论数还有作者简介';
    const name = deriveWorkflowName(instruction);
    expect(name).toBe('抓取最新二十条视频的完整标题和点赞数以及每一条视频的发布时间和评论数还有…');
    expect(Array.from(name.slice(0, -1)).length).toBeLessThanOrEqual(36);
  });

  it('does not cut an English word in half when truncating', () => {
    const instruction = `抓取 ${'a'.repeat(30)} supercalifragilistic`;
    const name = deriveWorkflowName(instruction);
    expect(name).toBe(`抓取 ${'a'.repeat(30)}…`);
  });

  it('does not split a surrogate pair when truncating', () => {
    const instruction = `${'甲'.repeat(35)}😀${'乙'.repeat(5)}`;
    const name = deriveWorkflowName(instruction);
    expect(name).toBe(`${'甲'.repeat(35)}😀…`);
  });
});
