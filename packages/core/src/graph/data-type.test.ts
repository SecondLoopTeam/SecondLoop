import { describe, expect, it } from 'vitest';
import type { DataTypeSpec } from '../index.js';
import { compareDataTypes, worstState } from './data-type.js';

/**
 * The two-layer type contract, pinned at its boundary.
 *
 * Layer 1 is a hard refusal and layer 2 is an override-able warning. The tests below are
 * the acceptance criteria for that split: an `image` cannot fill a `markdown` port at all,
 * while a `json` that merely forgot to declare a field is yellow and the operator may
 * force it.
 */

function spec(overrides: Partial<DataTypeSpec> & Pick<DataTypeSpec, 'media'>): DataTypeSpec {
  return { cardinality: 'single', ...overrides };
}

describe('compareDataTypes layer 1', () => {
  it('refuses an image artifact fed into a markdown-only port', () => {
    const compared = compareDataTypes(spec({ media: 'image' }), spec({ media: 'markdown' }));

    expect(compared.state).toBe('incompatible');
    expect(compared.diagnostics).toHaveLength(1);
    expect(compared.diagnostics[0]?.layer).toBe('media');
    expect(compared.diagnostics[0]?.state).toBe('incompatible');
  });

  it('refuses a single artifact fed into a list port', () => {
    const compared = compareDataTypes(
      spec({ media: 'json', cardinality: 'single' }),
      spec({ media: 'json', cardinality: 'list' }),
    );

    expect(compared.state).toBe('incompatible');
    expect(compared.diagnostics).toHaveLength(1);
    expect(compared.diagnostics[0]?.layer).toBe('cardinality');
  });

  it('refuses a list of artifacts fed into a single port', () => {
    const compared = compareDataTypes(
      spec({ media: 'markdown', cardinality: 'list' }),
      spec({ media: 'markdown', cardinality: 'single' }),
    );

    expect(compared.state).toBe('incompatible');
    expect(compared.diagnostics[0]?.layer).toBe('cardinality');
  });

  it('reports one diagnostic, not two, when media and cardinality are both wrong', () => {
    // Reporting both would suggest two independent repairs where only the carrier matters:
    // cardinality cannot be reasoned about until the media kinds agree.
    const compared = compareDataTypes(
      spec({ media: 'image', cardinality: 'single' }),
      spec({ media: 'markdown', cardinality: 'list' }),
    );

    expect(compared.diagnostics).toHaveLength(1);
    expect(compared.diagnostics[0]?.layer).toBe('media');
    expect(compared.state).toBe('incompatible');
  });
});

describe('compareDataTypes layer 2', () => {
  it('warns when the upstream does not declare a field the port requires', () => {
    const compared = compareDataTypes(
      spec({ media: 'json' }),
      spec({ media: 'json', requiredFields: { coverPrompt: 'string' } }),
    );

    expect(compared.state).toBe('warning');
    expect(compared.diagnostics).toHaveLength(1);
    expect(compared.diagnostics[0]?.layer).toBe('fields');
    expect(compared.diagnostics[0]?.missingFields).toEqual(['coverPrompt']);
  });

  it('names only the fields that are actually missing', () => {
    const compared = compareDataTypes(
      spec({ media: 'json', requiredFields: { title: 'string' } }),
      spec({ media: 'json', requiredFields: { title: 'string', coverPrompt: 'string' } }),
    );

    expect(compared.diagnostics[0]?.missingFields).toEqual(['coverPrompt']);
  });

  it('warns when the upstream contradicts a declared semantic tag', () => {
    const compared = compareDataTypes(
      spec({ media: 'markdown', semanticTag: 'xhs-note' }),
      spec({ media: 'markdown', semanticTag: 'wechat-article' }),
    );

    expect(compared.state).toBe('warning');
    expect(compared.diagnostics[0]?.layer).toBe('fields');
  });

  it('warns when the aspect ratio the port wants is not the one declared', () => {
    const compared = compareDataTypes(
      spec({ media: 'image', mediaConstraints: { aspectRatio: '1:1' } }),
      spec({ media: 'image', mediaConstraints: { aspectRatio: '3:4' } }),
    );

    expect(compared.state).toBe('warning');
    expect(compared.diagnostics[0]?.layer).toBe('media_constraints');
  });

  it('accepts a warning-level mismatch as a warning even when a second warning also fires', () => {
    const compared = compareDataTypes(
      spec({ media: 'image', mediaConstraints: { aspectRatio: '1:1' } }),
      spec({
        media: 'image',
        mediaConstraints: { aspectRatio: '3:4' },
        requiredFields: { caption: 'string' },
      }),
    );

    expect(compared.state).toBe('warning');
    expect(compared.diagnostics.length).toBeGreaterThan(1);
    expect(compared.diagnostics.every((diagnostic) => diagnostic.state === 'warning')).toBe(true);
  });
});

describe('compareDataTypes agreement', () => {
  it('reports valid and no diagnostics for a fully matching pair', () => {
    const type = spec({
      media: 'json',
      cardinality: 'list',
      semanticTag: 'storyboard',
      requiredFields: { coverPrompt: 'string' },
      mediaConstraints: { aspectRatio: '3:4', mimeTypes: ['image/png'] },
    });

    const compared = compareDataTypes(type, type);
    expect(compared.state).toBe('valid');
    expect(compared.diagnostics).toEqual([]);
  });

  it('does not require an upstream field declaration when the port requires none', () => {
    const compared = compareDataTypes(
      spec({ media: 'json', requiredFields: { anything: 'number' } }),
      spec({ media: 'json' }),
    );

    expect(compared.state).toBe('valid');
  });

  it('ranks an incompatible edge above a warning when a node has both', () => {
    expect(worstState(['valid', 'warning', 'incompatible'])).toBe('incompatible');
    expect(worstState(['valid', 'warning'])).toBe('warning');
    expect(worstState(['valid', 'valid'])).toBe('valid');
    expect(worstState([])).toBe('valid');
  });
});
