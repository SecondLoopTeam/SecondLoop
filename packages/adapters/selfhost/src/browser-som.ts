/**
 * Set-of-Marks (SoM) visual annotation primitives (Issue #26 · capability 2).
 *
 * The browser layer composes the numbered overlay on the server with `@napi-rs/canvas`
 * instead of mutating the page DOM: no scroll/layout side effects, no flicker in Live Watch
 * and no cleanup race. Everything except the small canvas rasteriser is a pure function
 * (geometry, viewport clipping, overlap-free label layout and normalized coordinates), so
 * the behaviour unit-tests without a browser.
 */

import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import type { SnapshotRect } from './browser-snapshot.js';

/**
 * Font availability guard for the server-side SoM rasteriser (Issue #26 P1-6b).
 *
 * `node:22-bookworm-slim` ships no fonts, so on a bare container `measureText` can return
 * 0 and every chip renders blank. The production image installs `fonts-dejavu-core` +
 * `fontconfig` (see apps/selfhost-server/Dockerfile); here we additionally try to register
 * a bundled/system DejaVu face so the rasteriser never depends on fontconfig alone. The
 * candidate list is best-effort: on a dev machine (macOS) none exist and the default
 * `sans-serif` family is used, which @napi-rs/canvas resolves from the OS.
 */
const SOM_FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
];
const SOM_FONT_FAMILY = 'SomSans';
let somFontFamily = 'sans-serif';
let somFontResolved = false;

/** Resolve (once) the font family the SoM chips use, registering a DejaVu face when present. */
export function ensureSomFont(): string {
  if (somFontResolved) return somFontFamily;
  somFontResolved = true;
  for (const path of SOM_FONT_CANDIDATES) {
    try {
      if (existsSync(path) && GlobalFonts.registerFromPath(path, SOM_FONT_FAMILY) !== null) {
        somFontFamily = SOM_FONT_FAMILY;
        break;
      }
    } catch {
      // Try the next candidate; a bad face must never break annotation.
    }
  }
  return somFontFamily;
}

/** True when `measureText` reports a positive advance for a chip label (font actually loaded). */
export function somLabelMeasurable(fontFamily: string = ensureSomFont()): boolean {
  try {
    const probe = createCanvas(8, 8).getContext('2d');
    probe.font = `bold 12px ${fontFamily}`;
    return probe.measureText('[e1]').width > 0;
  } catch {
    return false;
  }
}

export interface ScreenshotViewport {
  width: number;
  height: number;
}

export interface ScreenshotTransform {
  /** Screenshot pixels per CSS pixel (the capture scale, ≤ 1). */
  scale: number;
  /** Page scroll offset in CSS pixels at capture time. */
  scroll: { x: number; y: number };
  /** Whether the capture is the whole document rather than the visible viewport. */
  fullPage: boolean;
  /** Explicit CDP capture clip in document CSS pixels, when the capture used one. */
  clip?: { x: number; y: number; width: number; height: number };
  /** CSS viewport size at capture time. */
  viewport: ScreenshotViewport;
}

export interface NormalizedPoint {
  /** 0..1 from the left edge. */
  nx: number;
  /** 0..1 from the top edge. */
  ny: number;
}

function positiveOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Map a CSS viewport rect (as collected by `browser_snapshot`: `getBoundingClientRect`) to
 * screenshot pixels using the same scale / scroll / clip the capture itself used.
 *
 * - Plain viewport capture: origin is the current scroll position → `(rect.x) * scale`.
 * - Full-page capture: origin is the document top-left → `(rect.x + scroll.x) * scale`.
 * - Clipped capture: origin is the clip's document position.
 */
export function viewportRectToScreenshotPx(
  rect: SnapshotRect,
  transform: ScreenshotTransform,
): SnapshotRect {
  const scale = positiveOr(transform.scale, 1);
  const docX = rect.x + transform.scroll.x;
  const docY = rect.y + transform.scroll.y;
  let originX: number;
  let originY: number;
  if (transform.clip !== undefined) {
    originX = transform.clip.x;
    originY = transform.clip.y;
  } else if (transform.fullPage) {
    originX = 0;
    originY = 0;
  } else {
    originX = transform.scroll.x;
    originY = transform.scroll.y;
  }
  return {
    x: (docX - originX) * scale,
    y: (docY - originY) * scale,
    width: rect.width * scale,
    height: rect.height * scale,
  };
}

export function rectsOverlap(a: SnapshotRect, b: SnapshotRect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

export function overlapArea(a: SnapshotRect, b: SnapshotRect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

export function isRectVisibleInViewport(rect: SnapshotRect, viewport: ScreenshotViewport): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  return rectsOverlap(rect, { x: 0, y: 0, width: viewport.width, height: viewport.height });
}

export function clipRectToBounds(
  rect: SnapshotRect,
  width: number,
  height: number,
): SnapshotRect {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(width, rect.x + rect.width);
  const bottom = Math.min(height, rect.y + rect.height);
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

// ---------------------------------------------------------------------------
// Normalized viewport coordinates (0..1)
// ---------------------------------------------------------------------------

export function normalizeViewportPoint(
  point: { x: number; y: number },
  viewport: ScreenshotViewport,
): NormalizedPoint {
  return {
    nx: point.x / positiveOr(viewport.width, 1),
    ny: point.y / positiveOr(viewport.height, 1),
  };
}

export function denormalizeViewportPoint(
  normalized: NormalizedPoint,
  viewport: ScreenshotViewport,
): { x: number; y: number } {
  return {
    x: normalized.nx * positiveOr(viewport.width, 1),
    y: normalized.ny * positiveOr(viewport.height, 1),
  };
}

/**
 * Resolve a `[eN]`-style SoM label to the real snapshot ref it was drawn for (Issue #26 P2-2).
 *
 * The model sees `[e1]` in an annotated screenshot but the snapshot ref is e.g.
 * `gabc:1f3x`. When it passes `e1` back as a ref, the provider looks it up in the label map
 * persisted for the current snapshot generation. Returns undefined for a real ref or an
 * unknown/expired label so callers fall through to the normal generation check.
 */
export function resolveSomLabel(
  labels: ReadonlyMap<string, string> | undefined,
  ref: string,
): string | undefined {
  if (labels === undefined) return undefined;
  if (!/^e\d+$/u.test(ref)) return undefined;
  return labels.get(ref);
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function isNormalizedCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function isValidNormalizedPoint(x: unknown, y: unknown): boolean {
  return isNormalizedCoordinate(x) && isNormalizedCoordinate(y);
}

// ---------------------------------------------------------------------------
// SoM label layout (pure)
// ---------------------------------------------------------------------------

export interface SomElementInput {
  ref: string;
  /** Live CSS viewport rect of the element (top-page coordinates). */
  rect: SnapshotRect;
  inViewport?: boolean;
  visible?: boolean;
  clickable?: boolean;
}

export interface SomLabelPlacement {
  ref: string;
  /** Compact label drawn in the image, e.g. `e1`. */
  label: string;
  /** Chip text, e.g. `[e1]`. */
  text: string;
  /** Element outline box in screenshot pixels. */
  elementBox: SnapshotRect;
  /** Label chip box in screenshot pixels. */
  labelBox: SnapshotRect;
}

export interface SomLayoutOptions {
  transform: ScreenshotTransform;
  imageWidth: number;
  imageHeight: number;
  labelHeight?: number;
  maxLabels?: number;
  gap?: number;
  padding?: number;
  measureLabel?: (text: string) => number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampLabelBox(
  box: SnapshotRect,
  width: number,
  height: number,
): { box: SnapshotRect; overflow: number } {
  const maxX = Math.max(0, width - box.width);
  const maxY = Math.max(0, height - box.height);
  const x = clamp(box.x, 0, maxX);
  const y = clamp(box.y, 0, maxY);
  const overflow = Math.abs(x - box.x) + Math.abs(y - box.y);
  return { box: { ...box, x, y }, overflow };
}

/**
 * Place a non-overlapping `[eN]` chip for each visible, in-viewport element.
 *
 * Only elements whose live rect intersects the current viewport are considered; off-screen,
 * invisible and non-clickable entries are skipped. Labels are assigned in input order (the
 * provider orders by snapshot ref order) and strictly avoid overlapping each other — if a
 * dense cluster leaves no free slot, that element is skipped rather than drawing a label
 * that could be misread as pointing at its neighbour.
 */
export function layoutSomLabels(
  elements: readonly SomElementInput[],
  options: SomLayoutOptions,
): SomLabelPlacement[] {
  const width = Math.max(1, Math.floor(options.imageWidth));
  const height = Math.max(1, Math.floor(options.imageHeight));
  const labelHeight = Math.max(10, Math.floor(options.labelHeight ?? 18));
  const gap = options.gap ?? 2;
  const padding = options.padding ?? 4;
  const maxLabels = Math.max(0, Math.floor(options.maxLabels ?? 120));
  const measure = options.measureLabel ?? ((text: string) => Math.ceil(text.length * 7 + 8));

  const seen = new Set<string>();
  const candidates: Array<{ ref: string; box: SnapshotRect }> = [];
  for (const element of elements) {
    if (element.ref === '' || seen.has(element.ref)) continue;
    if (element.visible === false || element.clickable === false || element.inViewport === false) {
      continue;
    }
    if (!isRectVisibleInViewport(element.rect, options.transform.viewport)) continue;
    const box = viewportRectToScreenshotPx(element.rect, options.transform);
    const clipped = clipRectToBounds(box, width, height);
    if (clipped.width <= 0 || clipped.height <= 0) continue;
    seen.add(element.ref);
    candidates.push({ ref: element.ref, box });
  }

  const placements: SomLabelPlacement[] = [];
  const placedLabels: SnapshotRect[] = [];
  for (const candidate of candidates) {
    if (placements.length >= maxLabels) break;
    const label = `e${placements.length + 1}`;
    const text = `[${label}]`;
    const labelWidth = Math.max(labelHeight, Math.ceil(measure(text)) + 8);
    const bx = candidate.box.x;
    const by = candidate.box.y;
    const bw = candidate.box.width;
    const bh = candidate.box.height;
    const rawCandidates: SnapshotRect[] = [
      { x: bx, y: by - labelHeight - gap, width: labelWidth, height: labelHeight },
      { x: bx + bw - labelWidth, y: by - labelHeight - gap, width: labelWidth, height: labelHeight },
      { x: bx + padding, y: by + padding, width: labelWidth, height: labelHeight },
      { x: bx, y: by + bh + gap, width: labelWidth, height: labelHeight },
      { x: bx + bw - labelWidth, y: by + bh + gap, width: labelWidth, height: labelHeight },
      { x: bx + bw + gap, y: by, width: labelWidth, height: labelHeight },
      { x: bx - labelWidth - gap, y: by, width: labelWidth, height: labelHeight },
    ];

    let best: { box: SnapshotRect; cost: number } | undefined;
    rawCandidates.forEach((raw, index) => {
      const clamped = clampLabelBox(raw, width, height);
      let cost = clamped.overflow * 2 + index * 0.001;
      for (const placed of placedLabels) {
        const overlap = overlapArea(clamped.box, placed);
        if (overlap > 0) cost += 1_000_000 + overlap;
      }
      for (const other of candidates) {
        if (other.ref === candidate.ref) continue;
        cost += overlapArea(clamped.box, other.box) * 0.05;
      }
      if (best === undefined || cost < best.cost) {
        best = { box: clamped.box, cost };
      }
    });
    if (best === undefined || best.cost >= 1_000_000) continue;
    placedLabels.push(best.box);
    placements.push({
      ref: candidate.ref,
      label,
      text,
      elementBox: candidate.box,
      labelBox: best.box,
    });
  }
  return placements;
}

// ---------------------------------------------------------------------------
// Live DOM ref collection (serialized into page.evaluate; self-contained)
// ---------------------------------------------------------------------------

export interface LiveSomElement {
  ref: string;
  rect: SnapshotRect;
  visible: boolean;
  inViewport: boolean;
  clickable: boolean;
}

/**
 * Read the `data-sl-ref` attributes currently left in the page for one snapshot generation.
 *
 * Self-contained because Playwright ships only this function's source into the page. Only
 * refs carrying the generation prefix are returned — never minting a new generation — so an
 * annotated screenshot can only label the exact refs of the most recent `browser_snapshot`.
 */
export function collectLiveSomElementsInPage(opts: { generation: string }): LiveSomElement[] {
  const g = globalThis as unknown as {
    document: any;
    innerWidth?: number;
    innerHeight?: number;
    getComputedStyle?: (element: any) => any;
  };
  const doc = g.document;
  if (doc === null || doc === undefined) return [];
  const win: any = doc.defaultView ?? g;
  const prefix = `${String(opts.generation)}:`;
  const roots: any[] = [];
  const walkRoots = (root: any): void => {
    roots.push(root);
    let children: any[] = [];
    try {
      children = Array.from(root.querySelectorAll('*') as ArrayLike<any>);
    } catch {
      children = [];
    }
    for (const child of children) {
      if (child.shadowRoot !== null && child.shadowRoot !== undefined) walkRoots(child.shadowRoot);
    }
  };
  try {
    walkRoots(doc);
  } catch {
    roots.length = 0;
    roots.push(doc);
  }
  const viewportWidth = Number(win.innerWidth ?? 0);
  const viewportHeight = Number(win.innerHeight ?? 0);
  const out: LiveSomElement[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    let found: any[] = [];
    try {
      found = Array.from(root.querySelectorAll('[data-sl-ref]') as ArrayLike<any>);
    } catch {
      found = [];
    }
    for (const element of found) {
      let ref = '';
      try {
        ref = String(element.getAttribute?.('data-sl-ref') ?? '');
      } catch {
        ref = '';
      }
      if (ref === '' || !ref.startsWith(prefix) || seen.has(ref)) continue;
      let box: any;
      try {
        box = element.getBoundingClientRect();
      } catch {
        continue;
      }
      if (box === null || box === undefined) continue;
      let visible = true;
      try {
        const style =
          typeof win.getComputedStyle === 'function'
            ? win.getComputedStyle(element)
            : typeof g.getComputedStyle === 'function'
              ? g.getComputedStyle(element)
              : null;
        if (style !== null && style !== undefined) {
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
            visible = false;
          }
        }
      } catch {
        // A detached/hostile node keeps its geometric evidence.
      }
      const rect: SnapshotRect = {
        x: Number(box.left ?? box.x ?? 0),
        y: Number(box.top ?? box.y ?? 0),
        width: Number(box.width ?? 0),
        height: Number(box.height ?? 0),
      };
      if (rect.width <= 0 || rect.height <= 0) visible = false;
      const inViewport =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.x < viewportWidth &&
        rect.y < viewportHeight &&
        rect.x + rect.width > 0 &&
        rect.y + rect.height > 0;
      seen.add(ref);
      out.push({ ref, rect, visible, inViewport, clickable: true });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Canvas rasteriser
// ---------------------------------------------------------------------------

export interface AnnotateSomOptions {
  transform: ScreenshotTransform;
  maxLabels?: number;
  gap?: number;
  padding?: number;
  /** JPEG quality 1–100; defaults to 58 to match normal screenshot captures. */
  quality?: number;
}

export interface AnnotateSomResult {
  base64: string;
  labels: SomLabelPlacement[];
}

/**
 * Draw the SoM outlines/chips onto a JPEG screenshot, returning a fresh JPEG + the exact
 * label → ref placement map (the provider exposes only the labels/refs to the model).
 */
export async function annotateScreenshotWithSom(
  base64: string,
  elements: readonly SomElementInput[],
  options: AnnotateSomOptions,
): Promise<AnnotateSomResult> {
  const image = await loadImage(Buffer.from(base64, 'base64'));
  const width = Math.max(1, Math.floor(image.width));
  const height = Math.max(1, Math.floor(image.height));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  const fontSize = 12;
  // Resolve a usable font first (registers a bundled DejaVu face when present) so chips are
  // never blank on a font-less container (Issue #26 P1-6b).
  const fontFamily = ensureSomFont();
  ctx.font = `bold ${fontSize}px ${fontFamily}`;
  const labels = layoutSomLabels(elements, {
    transform: options.transform,
    imageWidth: width,
    imageHeight: height,
    ...(options.maxLabels === undefined ? {} : { maxLabels: options.maxLabels }),
    ...(options.gap === undefined ? {} : { gap: options.gap }),
    ...(options.padding === undefined ? {} : { padding: options.padding }),
    // Fall back to a deterministic width estimate if the runtime reports 0 (no font loaded),
    // so a missing face degrades to a readable chip instead of a zero-width blank.
    measureLabel: (text) => {
      const measured = Math.ceil(ctx.measureText(text).width);
      return measured > 0 ? measured : text.length * 7 + 8;
    },
  });

  for (const placement of labels) {
    const box = placement.elementBox;
    ctx.save();
    ctx.lineJoin = 'round';
    // White halo + vivid red outline so the box stands out on both light and dark pages.
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.lineWidth = 4;
    ctx.strokeRect(box.x, box.y, box.width, box.height);
    ctx.strokeStyle = '#e60039';
    ctx.lineWidth = 2;
    ctx.strokeRect(box.x, box.y, box.width, box.height);

    const chip = placement.labelBox;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.fillRect(chip.x - 1, chip.y - 1, chip.width + 2, chip.height + 2);
    ctx.fillStyle = '#e60039';
    ctx.fillRect(chip.x, chip.y, chip.width, chip.height);
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold ${fontSize}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(placement.text, chip.x + chip.width / 2, chip.y + chip.height / 2);
    ctx.restore();
  }

  const output = canvas.toBuffer('image/jpeg', options.quality ?? 58);
  return {
    base64: Buffer.from(output).toString('base64'),
    labels,
  };
}
