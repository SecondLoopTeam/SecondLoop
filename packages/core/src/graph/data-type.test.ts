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

describe('compareDataTypes field paths', () => {
  const videosLink = { 'videos[].link': 'string' } as const;

  function fields(diagnostics: ReturnType<typeof compareDataTypes>['diagnostics']): string[] {
    return diagnostics.flatMap((diagnostic) => diagnostic.missingFields ?? []);
  }

  it('warns when upstream only declares the parent array, not the element field', () => {
    // `videos: array` promises the array exists, not that each element carries `link`.
    const compared = compareDataTypes(
      spec({ media: 'json', requiredFields: { videos: 'array' } }),
      spec({ media: 'json', requiredFields: videosLink }),
    );

    expect(compared.state).toBe('warning');
    expect(compared.diagnostics).toHaveLength(1);
    expect(compared.diagnostics[0]?.layer).toBe('fields');
    expect(compared.diagnostics[0]?.missingFields).toEqual(['videos[].link']);
  });

  it('accepts an exact declaration of the required path', () => {
    const compared = compareDataTypes(
      spec({ media: 'json', requiredFields: videosLink }),
      spec({ media: 'json', requiredFields: videosLink }),
    );

    expect(compared.state).toBe('valid');
    expect(compared.diagnostics).toEqual([]);
  });

  it('accepts a more specific descendant declaration of the required path', () => {
    const compared = compareDataTypes(
      spec({ media: 'json', requiredFields: { 'videos[].link.host': 'string' } }),
      spec({ media: 'json', requiredFields: videosLink }),
    );

    expect(compared.state).toBe('valid');
    expect(compared.diagnostics).toEqual([]);
  });

  it('accepts a descendant declaration when the requirement is the parent field', () => {
    const compared = compareDataTypes(
      spec({ media: 'json', requiredFields: videosLink }),
      spec({ media: 'json', requiredFields: { videos: 'array' } }),
    );

    expect(compared.state).toBe('valid');
  });

  it('accepts an exact declaration of a plain field', () => {
    const compared = compareDataTypes(
      spec({ media: 'json', requiredFields: { videos: 'array' } }),
      spec({ media: 'json', requiredFields: { videos: 'array' } }),
    );

    expect(compared.state).toBe('valid');
  });

  it('rejects a mismatch in the array marker on a shared prefix segment', () => {
    const compared = compareDataTypes(
      spec({ media: 'json', requiredFields: { 'videos.link': 'string' } }),
      spec({ media: 'json', requiredFields: videosLink }),
    );

    expect(compared.state).toBe('warning');
    expect(fields(compared.diagnostics)).toEqual(['videos[].link']);
  });

  it('warns exactly once when upstream declares nothing at all', () => {
    const compared = compareDataTypes(
      spec({ media: 'json' }),
      spec({ media: 'json', requiredFields: videosLink }),
    );

    expect(compared.state).toBe('warning');
    expect(compared.diagnostics).toHaveLength(1);
    expect(compared.diagnostics[0]?.missingFields).toEqual(['videos[].link']);
  });

  it('compares paths case-insensitively after trimming but keeps the original spelling in missingFields', () => {
    const satisfied = compareDataTypes(
      spec({ media: 'json', requiredFields: { ' Videos[].Link ': 'string' } }),
      spec({ media: 'json', requiredFields: { 'videos[].link': 'string' } }),
    );
    expect(satisfied.state).toBe('valid');

    const missing = compareDataTypes(
      spec({ media: 'json', requiredFields: { other: 'string' } }),
      spec({ media: 'json', requiredFields: { ' Videos[].Link ': 'string' } }),
    );
    expect(missing.state).toBe('warning');
    expect(missing.diagnostics[0]?.missingFields).toEqual([' Videos[].Link ']);
  });

  it('treats an overlong malicious key as an ordinary string without crashing', () => {
    const longKey = `videos[].${'x'.repeat(200)}`;
    const missing = compareDataTypes(
      spec({ media: 'json', requiredFields: { videos: 'array' } }),
      spec({ media: 'json', requiredFields: { [longKey]: 'string' } }),
    );
    expect(missing.state).toBe('warning');
    expect(missing.diagnostics).toHaveLength(1);
    expect(missing.diagnostics[0]?.missingFields).toEqual([longKey]);

    const satisfied = compareDataTypes(
      spec({ media: 'json', requiredFields: { [longKey]: 'string' } }),
      spec({ media: 'json', requiredFields: { [longKey]: 'string' } }),
    );
    expect(satisfied.state).toBe('valid');
  });

  it('reproduces the real fetch-likes → to-markdown-table case and clears it once upstream declares the path', () => {
    const fetchLikesOutput = spec({
      media: 'json',
      requiredFields: { videos: 'array', account: 'string' },
    });
    const toMarkdownTableInput = spec({ media: 'json', requiredFields: videosLink });

    const before = compareDataTypes(fetchLikesOutput, toMarkdownTableInput);
    expect(before.state).toBe('warning');
    expect(before.diagnostics).toHaveLength(1);
    expect(before.diagnostics[0]?.layer).toBe('fields');
    expect(before.diagnostics[0]?.missingFields).toEqual(['videos[].link']);

    const patchedUpstream = spec({
      media: 'json',
      requiredFields: { videos: 'array', account: 'string', 'videos[].link': 'string' },
    });
    const after = compareDataTypes(patchedUpstream, toMarkdownTableInput);
    expect(after.state).toBe('valid');
    expect(after.diagnostics).toEqual([]);
  });

  it('does not require an upstream declaration when the downstream port declares no fields', () => {
    const compared = compareDataTypes(
      spec({ media: 'json', requiredFields: videosLink }),
      spec({ media: 'json' }),
    );

    expect(compared.state).toBe('valid');
    expect(compared.diagnostics).toEqual([]);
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
