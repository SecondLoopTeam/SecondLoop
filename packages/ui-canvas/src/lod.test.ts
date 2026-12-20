import { describe, expect, it } from 'vitest';
import { DETAIL_MIN_ZOOM, MAX_CANVAS_ZOOM, MIN_CANVAS_ZOOM, OVERVIEW_MAX_ZOOM, lodForZoom, safeZoom, zoomReadout } from './lod.js';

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

  it('falls back to the normal tier for a non-finite or missing zoom', () => {
    expect(lodForZoom(Number.NaN)).toBe('standard');
    expect(lodForZoom(Number.POSITIVE_INFINITY)).toBe('standard');
    expect(lodForZoom(Number.NEGATIVE_INFINITY)).toBe('standard');
    expect(lodForZoom(undefined)).toBe('standard');
    expect(lodForZoom(null)).toBe('standard');
  });

  it('clamps a finite zoom outside the canvas range instead of throwing', () => {
    expect(lodForZoom(-10)).toBe('overview');
    expect(lodForZoom(99)).toBe('detail');
  });
});

describe('safeZoom', () => {
  it('keeps a finite in-range zoom as-is', () => {
    expect(safeZoom(0.8)).toBe(0.8);
  });

  it('uses the default for non-finite values', () => {
    expect(safeZoom(Number.NaN)).toBe(1);
    expect(safeZoom(Number.POSITIVE_INFINITY)).toBe(1);
    expect(safeZoom(undefined)).toBe(1);
    expect(safeZoom(null)).toBe(1);
  });

  it('clamps finite values to the canvas range', () => {
    expect(safeZoom(-3)).toBe(MIN_CANVAS_ZOOM);
    expect(safeZoom(100)).toBe(MAX_CANVAS_ZOOM);
  });
});

describe('zoomReadout', () => {
  it('rounds the real zoom to the displayed percentage', () => {
    expect(zoomReadout(0.834).zoomPercent).toBe(83);
    expect(zoomReadout(1).zoomPercent).toBe(100);
  });

  it('enables both buttons in the middle of the range', () => {
    expect(zoomReadout(1)).toEqual({ zoomPercent: 100, canZoomIn: true, canZoomOut: true });
  });

  it('disables zoom-out exactly at the minimum and zoom-in at the maximum', () => {
    expect(zoomReadout(MIN_CANVAS_ZOOM).canZoomOut).toBe(false);
    expect(zoomReadout(MIN_CANVAS_ZOOM).canZoomIn).toBe(true);
    expect(zoomReadout(MAX_CANVAS_ZOOM).canZoomIn).toBe(false);
    expect(zoomReadout(MAX_CANVAS_ZOOM).canZoomOut).toBe(true);
  });

  it('absorbs the float residue left after React Flow clamps a step', () => {
    // 0.12 / 1.2 is 0.09999999999999999, which must still read as "at the floor".
    expect(zoomReadout(0.09999999999999999).canZoomOut).toBe(false);
  });
});
