import { describe, expect, it } from 'vitest';
import {
  buildNamingPrompt,
  cleanNamingOutput,
  detectPrimaryLanguage,
  latchKey,
  namingTokenParams,
  resolveNamingReasoning,
  truncateToCellWidth,
} from './workflow-naming/index.js';

/**
 * Issue #41: async auto-naming for workflows created from natural language.
 *
 * Naming calls an OpenAI-compatible `/chat/completions` endpoint directly. These tests pin the
 * pure decision layer: which reasoning effort to ask for (or omit), which token cap is safe to
 * send, how to clean the model's raw text, how to truncate by visual cell width without
 * splitting graphemes, and what prompt to build.
 */

describe('resolveNamingReasoning', () => {
  it('turns thinking off for GPT-5.x variants', () => {
    for (const modelId of ['gpt-5.1', 'gpt-5.2', 'gpt-5.3', 'gpt-5.4']) {
      expect(resolveNamingReasoning('openai', modelId)).toEqual({
        mode: 'none',
        reasoningEffort: 'none',
      });
    }
    expect(resolveNamingReasoning('openai', 'openai/GPT-5.1-chat-latest')).toEqual({
      mode: 'none',
      reasoningEffort: 'none',
    });
  });

  it('turns thinking off for Gemini 2.5 Flash including flash-lite', () => {
    expect(resolveNamingReasoning('openai', 'gemini-2.5-flash')).toEqual({
      mode: 'none',
      reasoningEffort: 'none',
    });
    expect(resolveNamingReasoning('openai', 'google/gemini-2.5-flash-lite')).toEqual({
      mode: 'none',
      reasoningEffort: 'none',
    });
  });

  it('uses minimal for the original bare gpt-5', () => {
    expect(resolveNamingReasoning('openai', 'gpt-5')).toEqual({
      mode: 'minimal',
      reasoningEffort: 'minimal',
    });
    expect(resolveNamingReasoning('openai', 'openai/gpt-5-mini')).toEqual({
      mode: 'minimal',
      reasoningEffort: 'minimal',
    });
  });

  it('checks gpt-5.x before bare gpt-5 so 5.x is never eaten by the gpt-5 rule', () => {
    expect(resolveNamingReasoning('openai', 'gpt-5.4').mode).toBe('none');
    expect(resolveNamingReasoning('openai', 'gpt-5').mode).toBe('minimal');
  });

  it('uses low for o-series and Gemini 2.5 Pro', () => {
    for (const modelId of ['o1', 'o1-mini', 'o3', 'o3-mini', 'o4-mini', 'gemini-2.5-pro']) {
      expect(resolveNamingReasoning('openai', modelId)).toEqual({
        mode: 'low',
        reasoningEffort: 'low',
      });
    }
  });

  it('omits reasoning parameters for reasoners that reject reasoning_effort', () => {
    for (const modelId of ['deepseek-r1', 'deepseek-r1-distill-qwen-32b', 'my-reasoner-v1']) {
      expect(resolveNamingReasoning('openai', modelId)).toEqual({ mode: 'omit' });
    }
  });

  it('omits reasoning parameters for non-thinking, unknown and custom relay models', () => {
    for (const modelId of ['gpt-4o', 'claude-3-7-sonnet', 'qwen2.5-72b', '', 'my-relay-model']) {
      expect(resolveNamingReasoning('openai', modelId)).toEqual({ mode: 'omit' });
    }
  });

  it('does not misclassify unrelated models that merely contain an o-series or gpt-5 substring', () => {
    for (const modelId of ['video1', 'studio3', 'proto1', 'myo4-mini-widget', 'mygpt-5']) {
      expect(resolveNamingReasoning('openai', modelId)).toEqual({ mode: 'omit' });
    }
  });
});

describe('latchKey', () => {
  it('contains both baseUrl and modelId', () => {
    const key = latchKey('https://relay.example/v1', 'gpt-5.1');
    expect(key).toContain('https://relay.example/v1');
    expect(key).toContain('gpt-5.1');
  });

  it('is stable and differs when either endpoint or model differs', () => {
    expect(latchKey('https://a.example/v1', 'm')).toBe(latchKey('https://a.example/v1', 'm'));
    expect(latchKey('https://a.example/v1', 'm')).not.toBe(latchKey('https://b.example/v1', 'm'));
    expect(latchKey('https://a.example/v1', 'm')).not.toBe(latchKey('https://a.example/v1', 'n'));
  });
});

describe('namingTokenParams', () => {
  it('gives forced reasoning models a real completion budget and no tiny max_tokens', () => {
    for (const [plan, modelId] of [
      [resolveNamingReasoning('openai', 'gpt-5'), 'gpt-5'],
      [resolveNamingReasoning('openai', 'o3'), 'o3'],
      [resolveNamingReasoning('openai', 'gemini-2.5-pro'), 'gemini-2.5-pro'],
    ] as const) {
      const params = namingTokenParams(plan, modelId);
      expect(params.max_tokens).toBeUndefined();
      expect(params.max_completion_tokens).toBeGreaterThanOrEqual(256);
    }
  });

  it('never sends tiny max_tokens for a thinking-omitted reasoner', () => {
    const plan = resolveNamingReasoning('openai', 'deepseek-r1');
    const params = namingTokenParams(plan, 'deepseek-r1');
    expect(params.max_tokens).toBeUndefined();
  });

  it('uses a loose small max_tokens cap for plain non-thinking models', () => {
    const plan = resolveNamingReasoning('openai', 'gpt-4o');
    expect(namingTokenParams(plan, 'gpt-4o')).toEqual({ max_tokens: 64 });
  });

  it('does not treat unrelated models containing o-series or gpt-5 substrings as reasoning family', () => {
    for (const modelId of ['video1', 'studio3', 'proto1', 'gpt-50', 'agpt-5-mini']) {
      expect(namingTokenParams({ mode: 'omit' }, modelId)).toEqual({ max_tokens: 64 });
      expect(namingTokenParams({ mode: 'none' }, modelId)).toEqual({ max_tokens: 64 });
    }
    // Prefixed real o-series models still match as standalone tokens.
    expect(namingTokenParams({ mode: 'omit' }, 'openai/o1-mini')).toEqual({});
  });

  it('uses max_completion_tokens for GPT-5.x with thinking disabled', () => {
    const plan = resolveNamingReasoning('openai', 'gpt-5.1');
    const params = namingTokenParams(plan, 'gpt-5.1');
    expect(params.max_tokens).toBeUndefined();
    expect(params.max_completion_tokens).toBeGreaterThanOrEqual(24);
    expect(params.max_completion_tokens).toBeLessThanOrEqual(128);
  });

  it('uses a loose small max_tokens cap for Gemini Flash with thinking disabled', () => {
    const plan = resolveNamingReasoning('openai', 'gemini-2.5-flash');
    expect(namingTokenParams(plan, 'gemini-2.5-flash')).toEqual({ max_tokens: 64 });
  });
});

describe('truncateToCellWidth', () => {
  it('keeps ASCII within the default 28 cells and cuts the rest', () => {
    expect(truncateToCellWidth('a'.repeat(30))).toBe('a'.repeat(28));
  });

  it('counts Chinese characters as two cells', () => {
    expect(truncateToCellWidth('中'.repeat(15))).toBe('中'.repeat(14));
    expect(truncateToCellWidth('中'.repeat(14))).toBe('中'.repeat(14));
  });

  it('counts mixed Chinese and Latin widths together at the 28-cell boundary', () => {
    const exact = '中'.repeat(12) + 'abcd'; // 24 + 4 = 28
    expect(truncateToCellWidth(exact + 'e')).toBe(exact);
    expect(truncateToCellWidth(exact)).toBe(exact);
  });

  it('keeps emoji surrogate pairs whole', () => {
    expect(truncateToCellWidth('😀'.repeat(15))).toBe('😀'.repeat(14));
  });

  it('treats a ZWJ emoji sequence as one 2-cell grapheme and never splits it', () => {
    const family = '👨‍👩‍👧‍👦';
    const fits = 'a'.repeat(26) + family; // 26 + 2 = 28
    expect(truncateToCellWidth(fits + 'x')).toBe(fits);
    expect(truncateToCellWidth('a'.repeat(27) + family)).toBe('a'.repeat(27));
  });

  it('keeps combining sequences intact and counts the cluster as one cell', () => {
    const accented = 'e\u0301';
    expect(truncateToCellWidth(accented.repeat(28))).toBe(accented.repeat(28));
    expect(truncateToCellWidth(accented.repeat(29))).toBe(accented.repeat(28));
    const boundary = 'a'.repeat(27) + accented;
    expect(truncateToCellWidth(boundary + 'z')).toBe(boundary);
  });

  it('counts fullwidth punctuation as two cells', () => {
    expect(truncateToCellWidth('！'.repeat(15))).toBe('！'.repeat(14));
  });

  it('counts a regional-indicator flag as one 2-cell grapheme', () => {
    expect(truncateToCellWidth('🇨🇳'.repeat(15))).toBe('🇨🇳'.repeat(14));
  });

  it('supports a custom cell limit and non-positive limits', () => {
    expect(truncateToCellWidth('中a中a', 4)).toBe('中a');
    expect(truncateToCellWidth('abc', 0)).toBe('');
    expect(truncateToCellWidth('abc', -3)).toBe('');
  });
});

describe('cleanNamingOutput', () => {
  it('strips closed think blocks first, then applies all cleaning steps', () => {
    expect(
      cleanNamingOutput('<think>1. "假标题"</think>“工作流：季度复盘报告。”'),
    ).toBe('季度复盘报告');
  });

  it('strips think blocks before trailing punctuation so a think suffix cannot mask it', () => {
    expect(cleanNamingOutput('标题。<think>隐藏</think>')).toBe('标题');
  });

  it('discards everything from an unclosed think tag to the end', () => {
    expect(cleanNamingOutput('<think>还在思考\n1. 内部标题')).toBe('');
    expect(cleanNamingOutput('可见标题<think>internal')).toBe('可见标题');
  });

  it('strips multiple think blocks case-insensitively', () => {
    expect(cleanNamingOutput('<THINK>a</THINK>名称：真实标题<thinking>b</thinking>')).toBe(
      '真实标题',
    );
  });

  it('removes self-closing think tags without swallowing the title after them', () => {
    expect(cleanNamingOutput('<think/>季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('<think />季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('<thinking/>「季度报告」')).toBe('季度报告');
    expect(cleanNamingOutput('<think data-x="1"/>季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('季度报告<think/>')).toBe('季度报告');
    expect(cleanNamingOutput('<think/>季度报告</think>')).toBe('季度报告');
  });

  it('removes stray or repeated closing tags without truncating the title', () => {
    expect(cleanNamingOutput('</thinking>季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('季度报告</thinking></think>')).toBe('季度报告');
    expect(cleanNamingOutput('季度</think>报告')).toBe('季度报告');
  });

  it('strips wrapping quotes and book-title marks before prefixes', () => {
    expect(cleanNamingOutput('"季度报告"')).toBe('季度报告');
    expect(cleanNamingOutput("'Quarterly Report'")).toBe('Quarterly Report');
    expect(cleanNamingOutput('“季度报告”')).toBe('季度报告');
    expect(cleanNamingOutput('‘季度报告’')).toBe('季度报告');
    expect(cleanNamingOutput('「季度报告」')).toBe('季度报告');
    expect(cleanNamingOutput('『季度报告』')).toBe('季度报告');
    expect(cleanNamingOutput('《季度报告》')).toBe('季度报告');
  });

  it('cleans a quote wrapper followed by trailing punctuation', () => {
    expect(cleanNamingOutput('“季度报告”。')).toBe('季度报告');
  });

  it('strips numbering prefixes', () => {
    expect(cleanNamingOutput('1. 季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('2、季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('3) 季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('（4）季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('一、季度报告')).toBe('季度报告');
  });

  it('strips label prefixes in either order with numbering', () => {
    expect(cleanNamingOutput('工作流：季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('工作流名称：季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('名称: 季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('标题：季度报告')).toBe('季度报告');
    expect(cleanNamingOutput('Title: Quarterly Report')).toBe('Quarterly Report');
    expect(cleanNamingOutput('1. 工作流：季度报告！')).toBe('季度报告');
    expect(cleanNamingOutput('标题：1. 季度报告。')).toBe('季度报告');
  });

  it('strips trailing punctuation', () => {
    expect(cleanNamingOutput('季度报告。')).toBe('季度报告');
    expect(cleanNamingOutput('季度报告！')).toBe('季度报告');
    expect(cleanNamingOutput('季度报告？')).toBe('季度报告');
    expect(cleanNamingOutput('季度报告；')).toBe('季度报告');
    expect(cleanNamingOutput('季度报告！。')).toBe('季度报告');
    expect(cleanNamingOutput('Quarterly report.')).toBe('Quarterly report');
  });

  it('truncates to 28 visual cells after cleaning', () => {
    expect(cleanNamingOutput('标题：' + '中'.repeat(20) + '。')).toBe('中'.repeat(14));
  });

  it('returns an empty string when nothing remains', () => {
    expect(cleanNamingOutput('')).toBe('');
    expect(cleanNamingOutput('   \n\t ')).toBe('');
    expect(cleanNamingOutput('<think>仅思考</think>')).toBe('');
    expect(cleanNamingOutput('<think>未闭合')).toBe('');
    expect(cleanNamingOutput('。。。')).toBe('');
    expect(cleanNamingOutput('""')).toBe('');
  });

});

describe('detectPrimaryLanguage', () => {
  it('detects Chinese when Han characters dominate', () => {
    expect(detectPrimaryLanguage('帮我做一个季度销售分析工作流')).toBe('zh');
    expect(detectPrimaryLanguage('请根据 brief 生成一个季度销售复盘工作流')).toBe('zh');
  });

  it('detects English when Latin letters dominate or there is no Han text', () => {
    expect(detectPrimaryLanguage('Generate a quarterly sales analysis workflow')).toBe('en');
    expect(detectPrimaryLanguage('Generate a report for 中文')).toBe('en');
    expect(detectPrimaryLanguage('12345 !!! 😀')).toBe('en');
    expect(detectPrimaryLanguage('')).toBe('en');
  });
});

describe('buildNamingPrompt', () => {
  it('asks for a short title in the same primary language with all constraints', () => {
    const zh = buildNamingPrompt('帮我做一个季度销售分析工作流', []);
    expect(zh.system).toContain('简体中文');
    expect(zh.system).toContain('与用户需求文本相同的主语言');
    expect(zh.system).toContain('14');
    expect(zh.system).toContain('28');
    expect(zh.system).toContain('引号');
    expect(zh.system).toContain('标点');
    expect(zh.system).toContain('序号');
    expect(zh.system).toContain('前缀');
    expect(zh.system).toContain('解释');
    expect(zh.user).toContain('帮我做一个季度销售分析工作流');

    const en = buildNamingPrompt('Generate a quarterly sales analysis workflow', []);
    expect(en.system).toContain('English');
    expect(en.system).toContain('14');
    expect(en.system).toContain('28');
    expect(en.user).toContain('Generate a quarterly sales analysis workflow');
  });

  it('includes attachment names and short summaries but never full attachment content', () => {
    const attachments = [
      {
        name: 'spec.docx',
        summary: '季度需求摘要',
        content: 'SECRET FULL ATTACHMENT BODY',
        text: 'ANOTHER SECRET BODY',
      },
      { name: 'data.csv', summary: '2025 Q1 销售数据' },
    ] as unknown as Parameters<typeof buildNamingPrompt>[1];
    const prompt = buildNamingPrompt('请生成季度复盘工作流', attachments);
    expect(prompt.user).toContain('spec.docx');
    expect(prompt.user).toContain('季度需求摘要');
    expect(prompt.user).toContain('data.csv');
    expect(prompt.user).toContain('2025 Q1 销售数据');
    expect(prompt.user).not.toContain('SECRET FULL ATTACHMENT BODY');
    expect(prompt.user).not.toContain('ANOTHER SECRET BODY');
  });

  it('keeps attachment information short by trimming long summaries', () => {
    const prompt = buildNamingPrompt('Create a workflow', [
      { name: 'long.txt', summary: 'x'.repeat(500) },
    ]);
    expect(prompt.user).toContain('long.txt');
    expect(prompt.user).not.toContain('x'.repeat(200));
  });

  it('works without attachments', () => {
    const prompt = buildNamingPrompt('Create a monthly report workflow');
    expect(prompt.user).toContain('Create a monthly report workflow');
    expect(prompt.user).not.toContain('附件');
  });
});
