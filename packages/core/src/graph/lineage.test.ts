import { describe, expect, it } from 'vitest';
import { validateLineageOutput } from './lineage.js';

/**
 * Same-source derived-id validation (Issue #52 stage B).
 *
 * The contract only matters when an `element` edge sets `lineageInherit`: every produced
 * element must trace back to a real source item. Reordering and filtered subsets are legal;
 * a hallucinated id, a duplicate, a missing item in 1:1 mode, or a count lie fail closed.
 */

const sourceIds = ['a', 'b', 'c'];

describe('validateLineageOutput — one_to_one', () => {
  it('accepts an exact permutation', () => {
    const result = validateLineageOutput({
      sourceIds,
      outputItems: [{ elementId: 'c' }, { elementId: 'a' }, { elementId: 'b' }],
      mode: 'one_to_one',
    });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('fails closed on a hallucinated id', () => {
    const result = validateLineageOutput({
      sourceIds,
      outputItems: [{ elementId: 'a' }, { elementId: 'b' }, { elementId: 'ghost' }],
      mode: 'one_to_one',
    });
    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.code)).toEqual(
      expect.arrayContaining(['unknown_element_id', 'missing_element']),
    );
  });

  it('fails closed when a source item is missing', () => {
    const result = validateLineageOutput({
      sourceIds,
      outputItems: [{ elementId: 'a' }, { elementId: 'b' }],
      mode: 'one_to_one',
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      expect.objectContaining({ code: 'missing_element', elementId: 'c' }),
    ]);
  });

  it('fails closed on a duplicate element id', () => {
    const result = validateLineageOutput({
      sourceIds,
      outputItems: [{ elementId: 'a' }, { elementId: 'a' }, { elementId: 'b' }, { elementId: 'c' }],
      mode: 'one_to_one',
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === 'duplicate_element_id')).toBe(true);
  });

  it('fails closed on an empty element id', () => {
    const result = validateLineageOutput({
      sourceIds,
      outputItems: [{ elementId: '' }],
      mode: 'one_to_one',
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === 'empty_element_id')).toBe(true);
  });
});

describe('validateLineageOutput — subset', () => {
  it('accepts a reordered filtered subset and passes filteredCount/totalCount through', () => {
    const result = validateLineageOutput({
      sourceIds,
      outputItems: [{ elementId: 'c' }, { elementId: 'a' }],
      mode: 'subset',
      filteredCount: 2,
      totalCount: 3,
    });
    expect(result.ok).toBe(true);
    expect(result.stats).toMatchObject({
      sourceCount: 3,
      outputCount: 2,
      filteredCount: 2,
      totalCount: 3,
    });
  });

  it('still rejects a hallucinated id in subset mode', () => {
    const result = validateLineageOutput({
      sourceIds,
      outputItems: [{ elementId: 'a' }, { elementId: 'nope' }],
      mode: 'subset',
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === 'unknown_element_id')).toBe(true);
  });

  it('rejects a filteredCount that does not match the output length', () => {
    const result = validateLineageOutput({
      sourceIds,
      outputItems: [{ elementId: 'a' }],
      mode: 'subset',
      filteredCount: 2,
      totalCount: 3,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === 'count_mismatch')).toBe(true);
  });
});
