import { describe, expect, it } from 'vitest';
import type { InterpolateResolver } from './interpolate.js';
import { runBuiltinTransform } from './transforms.js';

/**
 * Issue #33 WP3: `merge_inputs` and `format_transform`'s text branch must apply the shared
 * settings `{{param:key}}` / `{{asset:name}}` interpolation the executor injects, while
 * `extract_fields` stays a pure projection and a `json` target keeps its structured shape.
 */

function resolver(
  params: Record<string, string> = {},
  assets: Record<string, string> = {},
): InterpolateResolver {
  return {
    resolveParam: (key) => params[key],
    resolveAsset: (name) => assets[name],
  };
}

describe('runBuiltinTransform shared-settings interpolation', () => {
  it('interpolates {{param:key}} and {{asset:name}} in merge_inputs', () => {
    const result = runBuiltinTransform(
      'merge_inputs',
      [
        { slot: 'a', value: '你好 {{param:name}}' },
        { slot: 'b', value: '参考 {{asset:logo}}' },
      ],
      {
        config: { header: '品牌：{{param:brand}}', separator: '\n' },
        blackboard: {},
        resolver: resolver({ name: '张三', brand: 'ACME' }, { logo: 'Logo.png（品牌 Logo）' }),
      },
    );

    expect(result.value).toContain('品牌：ACME');
    expect(result.value).toContain('你好 张三');
    expect(result.value).toContain('参考 Logo.png（品牌 Logo）');
    expect(result.warnings ?? []).toEqual([]);
  });

  it('interpolates the format_transform text branch but not a json target', () => {
    const text = runBuiltinTransform(
      'format_transform',
      [{ slot: 'a', value: '你好 {{param:name}}' }],
      { config: { as: 'text' }, blackboard: {}, resolver: resolver({ name: '张三' }) },
    );
    expect(text.value).toBe('你好 张三');

    const json = runBuiltinTransform(
      'format_transform',
      [{ slot: 'a', value: '你好 {{param:name}}' }],
      {
        config: { as: 'json', field: 'note' },
        blackboard: {},
        resolver: resolver({ name: '张三' }),
      },
    );
    expect(json.value).toEqual({ note: '你好 {{param:name}}' });
  });

  it('leaves a missing token literal and reports a warning instead of throwing', () => {
    const result = runBuiltinTransform(
      'merge_inputs',
      [{ slot: 'a', value: 'hi {{param:ghost}}' }],
      { config: {}, blackboard: {}, resolver: resolver() },
    );
    expect(result.value).toContain('{{param:ghost}}');
    expect(result.warnings?.[0]).toMatchObject({ kind: 'param', key: 'ghost', reason: 'missing' });
  });

  it('does not interpolate without a resolver (legacy context)', () => {
    const result = runBuiltinTransform(
      'merge_inputs',
      [{ slot: 'a', value: 'hi {{param:name}}' }],
      { config: {}, blackboard: {} },
    );
    expect(result.value).toBe('hi {{param:name}}');
    expect(result.warnings).toBeUndefined();
  });

  it('never touches extract_fields output with interpolation', () => {
    const result = runBuiltinTransform(
      'extract_fields',
      [{ slot: 'a', value: { title: '{{param:name}}' } }],
      { config: { fields: ['title'] }, blackboard: {}, resolver: resolver({ name: '张三' }) },
    );
    expect(result.value).toEqual({ title: '{{param:name}}' });
  });
});
