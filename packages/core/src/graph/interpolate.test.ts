import { describe, expect, it } from 'vitest';
import {
  collectInterpolationReferences,
  interpolate,
  type InterpolateResolver,
} from './interpolate.js';

describe('interpolate', () => {
  it('resolves both param and asset tokens', () => {
    const resolver: InterpolateResolver = {
      resolveParam: (key) => (key === 'brand' ? 'Acme' : undefined),
      resolveAsset: (name) => (name === 'logo' ? '/workspace/input/shared/logo.png' : undefined),
    };
    const result = interpolate('品牌：{{param:brand}}，Logo：{{asset:logo}}', resolver);
    expect(result.text).toBe('品牌：Acme，Logo：/workspace/input/shared/logo.png');
    expect(result.warnings).toEqual([]);
  });

  it('keeps a missing token untouched and emits a missing warning', () => {
    const result = interpolate('hi {{param:absent}}', {});
    expect(result.text).toBe('hi {{param:absent}}');
    expect(result.warnings).toEqual([
      { kind: 'param', key: 'absent', reason: 'missing', token: '{{param:absent}}' },
    ]);
  });

  it('treats an empty value as unresolved and emits an empty warning', () => {
    const result = interpolate('{{param:blank}}', { resolveParam: () => '' });
    expect(result.text).toBe('{{param:blank}}');
    expect(result.warnings).toEqual([
      { kind: 'param', key: 'blank', reason: 'empty', token: '{{param:blank}}' },
    ]);
  });

  it('honours the \\{{ escape so a literal token survives', () => {
    const result = interpolate('literal \\{{param:x}} stays', { resolveParam: () => 'VALUE' });
    expect(result.text).toBe('literal {{param:x}} stays');
    expect(result.warnings).toEqual([]);
  });

  it('leaves non-namespaced braces untouched (no warning)', () => {
    const result = interpolate('a {{foo}} b {{param:}} c', { resolveParam: () => 'x' });
    expect(result.text).toBe('a {{foo}} b {{param:}} c');
    expect(result.warnings).toEqual([]);
  });

  it('resolves every occurrence of a repeated token', () => {
    const result = interpolate('{{param:a}}-{{param:a}}', { resolveParam: () => 'z' });
    expect(result.text).toBe('z-z');
  });

  it('handles an unprefixed / malformed token without throwing', () => {
    expect(interpolate('{ {x}} {{}}', {}).text).toBe('{ {x}} {{}}');
  });
});

describe('collectInterpolationReferences', () => {
  it('collects explicit param and asset references', () => {
    const refs = collectInterpolationReferences('use {{param:brand}} and {{asset:logo}}');
    expect([...refs.params]).toEqual(['brand']);
    expect([...refs.assets]).toEqual(['logo']);
  });

  it('ignores escaped tokens', () => {
    const refs = collectInterpolationReferences('\\{{param:ignored}} {{param:kept}}');
    expect([...refs.params]).toEqual(['kept']);
    expect([...refs.assets]).toEqual([]);
  });

  it('dedupes repeated references', () => {
    const refs = collectInterpolationReferences('{{param:a}}{{param:a}}{{asset:b}}{{asset:b}}');
    expect([...refs.params]).toEqual(['a']);
    expect([...refs.assets]).toEqual(['b']);
  });

  it('returns empty sets for null / empty input', () => {
    expect(collectInterpolationReferences(undefined).params.size).toBe(0);
    expect(collectInterpolationReferences('').assets.size).toBe(0);
  });
});
