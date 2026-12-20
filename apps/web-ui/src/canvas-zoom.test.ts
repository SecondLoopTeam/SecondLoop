import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level wiring locks for the canvas zoom cluster.
 *
 * The web-ui package has no DOM library and the canvas package's tsconfig has `types: []`,
 * so — like the other wiring guards — these pin the two directions at the source they must
 * hold in: the canvas reports its real viewport zoom up, and the cluster drives that same
 * viewport down through React Flow's own zoom helpers.
 */
function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const canvas = read('../../../packages/ui-canvas/src/Canvas.tsx');
const app = read('./App.tsx');
const floating = read('./shell/CanvasFloating.tsx');

describe('canvas zoom uplink', () => {
  it('exposes an onViewportChange prop and reports the live viewport zoom', () => {
    expect(canvas).toContain('onViewportChange?(zoom: number)');
    expect(canvas).toMatch(/if \(Number\.isFinite\(zoom\)\) onViewportChange\?\.\(zoom\);/u);
  });

  it('reads zoom from the viewport store, which updates on fit, wheel and pinch', () => {
    expect(canvas).toContain('useViewport');
  });

  it('forwards the reported zoom into the shell state that feeds the percentage', () => {
    expect(app).toContain('onViewportChange={setCanvasZoom}');
    expect(app).toContain('zoomReadout(canvasZoom)');
  });
});

describe('canvas zoom downlink', () => {
  it('drives the real viewport through an imperative zoomIn/zoomOut handle', () => {
    expect(canvas).toContain('useImperativeHandle');
    expect(canvas).toMatch(/zoomIn\(\{ duration: ZOOM_STEP_DURATION \}\)/u);
    expect(canvas).toMatch(/zoomOut\(\{ duration: ZOOM_STEP_DURATION \}\)/u);
    expect(canvas).toContain('export interface CanvasHandle');
  });

  it('wires the +/- buttons to that handle instead of local state', () => {
    expect(app).toContain('ref={canvasRef}');
    expect(app).toContain('onZoomIn={() => canvasRef.current?.zoomIn()}');
    expect(app).toContain('onZoomOut={() => canvasRef.current?.zoomOut()}');
  });

  it('passes the range-limited disabled state into the cluster buttons', () => {
    expect(app).toContain('zoomOutDisabled={!canZoomOut}');
    expect(app).toContain('zoomInDisabled={!canZoomIn}');
    expect(floating).toContain('disabled={props.zoomOutDisabled ?? false}');
    expect(floating).toContain('disabled={props.zoomInDisabled ?? false}');
  });
});
