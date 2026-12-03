import { describe, expect, it } from 'vitest';
import { DETAIL_MIN_ZOOM, OVERVIEW_MAX_ZOOM, lodForZoom } from './lod.js';

describe('lodForZoom', () => {
  it('treats anything below the overview ceiling as overview', () => {
    expect(lodForZoom(0)).toBe('overview');
    expect(lodForZoom(0.39)).toBe('overview');
  });

  it('switches to standard exactly at the overview ceiling', () => {
    expect(lodForZoom(OVERVIEW_MAX_ZOOM)).toBe('standard');
    expect(lodForZoom(1)).toBe('standard');
    expect(lodForZoom(1.49)).toBe('standard');
  });

  it('switches to detail exactly at the detail floor', () => {
    expect(lodForZoom(DETAIL_MIN_ZOOM)).toBe('detail');
    expect(lodForZoom(3.2)).toBe('detail');
  });

  it('rejects a non-finite zoom instead of guessing a tier', () => {
    expect(() => lodForZoom(Number.NaN)).toThrow(RangeError);
    expect(() => lodForZoom(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
