/**
 * Where an edge's data pill may sit without crowding either card it connects.
 *
 * The canvas has two independent ways of knowing where a card is: React Flow's measured
 * box (authoritative once painted) and the curve's midpoint (cheap, and already in flow
 * coordinates). The midpoint is *not* safe to draw a pill on: a short connection puts it
 * right on top of a card's corner. So the placement is a pure clamp over the two measured
 * boxes, with the one rule that matters written into the types: the pill keeps at least
 * `gap` pixels of clear space from every card edge.
 *
 * Kept DOM-free so the rule can be tested with plain numbers.
 */

/** The breathing room between a pill and the adjacent cards, in flow pixels. */
export const EDGE_PILL_GAP = 8;

export interface EdgePillBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EdgePillPoint {
  x: number;
  y: number;
}

export interface EdgePillSize {
  width: number;
  height: number;
}

export interface EdgePillInput {
  /** Measured box of the source card, or `null` before it has been measured. */
  source: EdgePillBox | null;
  /** Measured box of the target card, or `null` before it has been measured. */
  target: EdgePillBox | null;
  /** The curve midpoint, in flow coordinates. */
  midpoint: EdgePillPoint;
  pill: EdgePillSize;
  /** Defaults to {@link EDGE_PILL_GAP}. */
  gap?: number;
}

export type EdgePillPlacementKind = 'between' | 'above' | 'midpoint' | 'hidden';

export interface EdgePillPlacement {
  /** Centre of the pill, in flow coordinates. */
  x: number;
  y: number;
  visible: boolean;
  placement: EdgePillPlacementKind;
}

function rectDistance(a: EdgePillBox, b: EdgePillBox): number {
  const dx = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width), 0);
  const dy = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height), 0);
  return Math.hypot(dx, dy);
}

function pillBox(x: number, y: number, size: EdgePillSize): EdgePillBox {
  return {
    x: x - size.width / 2,
    y: y - size.height / 2,
    width: size.width,
    height: size.height,
  };
}

function isClear(
  x: number,
  y: number,
  size: EdgePillSize,
  boxes: readonly (EdgePillBox | null)[],
  gap: number,
): boolean {
  const rect = pillBox(x, y, size);
  for (const box of boxes) {
    if (box === null) continue;
    if (rectDistance(rect, box) < gap) return false;
  }
  return true;
}

function clamp(value: number, min: number, max: number): number {
  if (min > max) return (min + max) / 2;
  return Math.min(Math.max(value, min), max);
}

function hidden(midpoint: EdgePillPoint): EdgePillPlacement {
  return { x: midpoint.x, y: midpoint.y, visible: false, placement: 'hidden' };
}

/**
 * Places the pill between the two boxes when there is room, and lifts it above the line
 * when the cards are too close horizontally. Above the line, the pill's bottom edge sits
 * `gap` pixels above the higher card top, so it clears both cards vertically regardless of
 * its x position. If even that cannot clear the cards (or the pill has no size), the pill is
 * hidden rather than drawn over a card.
 */
export function placeEdgePill(input: EdgePillInput): EdgePillPlacement {
  const { source, target, midpoint, pill } = input;
  const gap = input.gap ?? EDGE_PILL_GAP;

  if (!(pill.width > 0) || !(pill.height > 0) || !(gap >= 0)) {
    return hidden(midpoint);
  }

  if (source === null && target === null) {
    return { x: midpoint.x, y: midpoint.y, visible: true, placement: 'midpoint' };
  }

  if (source === null) {
    // Only the target is known: stay to its left, with the same breathing room.
    const x = Math.min(midpoint.x, target!.x - gap - pill.width / 2);
    const y = midpoint.y;
    if (!isClear(x, y, pill, [target], gap)) return hidden(midpoint);
    return { x, y, visible: true, placement: 'between' };
  }

  if (target === null) {
    const x = Math.max(midpoint.x, source.x + source.width + gap + pill.width / 2);
    const y = midpoint.y;
    if (!isClear(x, y, pill, [source], gap)) return hidden(midpoint);
    return { x, y, visible: true, placement: 'between' };
  }

  // The corridor is between the facing edges of the two cards, left-to-right.
  const sourceCenter = source.x + source.width / 2;
  const targetCenter = target.x + target.width / 2;
  const left = sourceCenter <= targetCenter ? source : target;
  const right = left === source ? target : source;
  const leftEdge = left.x + left.width;
  const rightEdge = right.x;
  const available = rightEdge - leftEdge - 2 * gap;

  if (available >= pill.width) {
    const minX = leftEdge + gap + pill.width / 2;
    const maxX = rightEdge - gap - pill.width / 2;
    const x = clamp(midpoint.x, minX, maxX);
    const y = midpoint.y;
    if (isClear(x, y, pill, [source, target], gap)) {
      return { x, y, visible: true, placement: 'between' };
    }
  }

  // Too tight to sit between the cards: lift the pill above the higher card top.
  const top = Math.min(source.y, target.y);
  const x = midpoint.x;
  const y = top - gap - pill.height / 2;
  if (isClear(x, y, pill, [source, target], gap)) {
    return { x, y, visible: true, placement: 'above' };
  }

  return hidden(midpoint);
}

/**
 * A close estimate of a pill's rendered box, for the placement clamp before the browser
 * has measured the text. CJK glyphs are roughly one em wide in the mono scale; Latin and
 * digits are about 0.6em. Generous rather than exact: an over-estimate leaves a couple of
 * extra pixels, an under-estimate is what would let the pill touch a card.
 */
export function estimatePillSize(text: string): EdgePillSize {
  let width = 0;
  for (const char of text) {
    width += (char.codePointAt(0) ?? 0) > 0x7f ? 11 : 6.6;
  }
  return { width: Math.ceil(width) + 20, height: 22 };
}
