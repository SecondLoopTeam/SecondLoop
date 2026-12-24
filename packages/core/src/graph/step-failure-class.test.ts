import { describe, expect, it } from 'vitest';
import { classifyStepFailure } from './step-failure-class.js';
import type { StepFailureEvidence } from './step-failure-class.js';

function evidence(partial: Partial<StepFailureEvidence>): StepFailureEvidence {
  return { outcome: 'failed', ...partial };
}

describe('classifyStepFailure', () => {
  it('classifies SKILL.md frontmatter parse failures as skill', () => {
    expect(
      classifyStepFailure(evidence({ errorText: "Unexpected indentation in frontmatter at line 3" })),
    ).toBe('skill');
    expect(
      classifyStepFailure(
        evidence({ errorText: 'parse skill-manifest failed: unexpected content after quoted string' }),
      ),
    ).toBe('skill');
  });

  it('classifies script syntax / runtime errors as skill', () => {
    expect(
      classifyStepFailure(evidence({ errorText: 'SyntaxError: Unexpected token \'}\' in script' })),
    ).toBe('skill');
    expect(
      classifyStepFailure(evidence({ signals: { hasScriptErrorOrTimeout: true } as StepFailureEvidence['signals'] })),
    ).toBe('skill');
    expect(
      classifyStepFailure(evidence({ signals: { fatalToolError: true } as StepFailureEvidence['signals'] })),
    ).toBe('skill');
  });

  it('classifies container crash / OOM / 401 / network timeouts as external', () => {
    expect(classifyStepFailure(evidence({ errorText: 'Target crashed' }))).toBe('external');
    expect(classifyStepFailure(evidence({ logsTail: 'container killed: OOMKilled (exit code 137)' }))).toBe('external');
    expect(classifyStepFailure(evidence({ errorText: 'request failed with status 401 Unauthorized' }))).toBe('external');
    expect(classifyStepFailure(evidence({ errorText: 'network timeout: ETIMEDOUT' }))).toBe('external');
    expect(classifyStepFailure(evidence({ errorText: 'image not found: pull access denied' }))).toBe('external');
  });

  it('respects track-1 externalNoise signals when there is no internal error', () => {
    expect(
      classifyStepFailure(
        evidence({
          errorText: 'unknown',
          signals: { externalNoise: true, hasScriptErrorOrTimeout: false } as StepFailureEvidence['signals'],
        }),
      ),
    ).toBe('external');
  });

  it('classifies sandbox timeouts without skill markers as external', () => {
    expect(classifyStepFailure(evidence({ sandboxStatus: 'timed_out' }))).toBe('external');
  });

  it('falls back to unknown when nothing matches', () => {
    expect(classifyStepFailure(evidence({ errorText: 'something weird happened' }))).toBe('unknown');
  });

  it('prefers skill markers over generic external words (script timeout is skill)', () => {
    expect(classifyStepFailure(evidence({ errorText: 'script timeout while normalizing data' }))).toBe('skill');
  });
});

describe('classifyStepFailure · review P1-2 regex tightening', () => {
  it('does NOT treat a bare count number as an external HTTP status', () => {
    const result = classifyStepFailure(evidence({ errorText: '提取到 500 条记录，输出不符合契约' }));
    expect(result).not.toBe('external');
    expect(['skill', 'unknown']).toContain(result);
  });

  it('does NOT treat a bare node count as an external auth status', () => {
    expect(classifyStepFailure(evidence({ errorText: '已处理 401 个节点' }))).not.toBe('external');
    expect(classifyStepFailure(evidence({ errorText: '共 403 个条目待校验' }))).not.toBe('external');
  });

  it('does NOT treat a bare tool timeout as external (conservative)', () => {
    expect(classifyStepFailure(evidence({ errorText: '工具调用超时' }))).not.toBe('external');
  });

  it('still classifies real HTTP status errors as external', () => {
    expect(classifyStepFailure(evidence({ errorText: 'upstream returned status 503' }))).toBe('external');
    expect(classifyStepFailure(evidence({ errorText: 'HTTP 429 Too Many Requests' }))).toBe('external');
    expect(classifyStepFailure(evidence({ errorText: '返回码 401' }))).toBe('external');
  });
});
