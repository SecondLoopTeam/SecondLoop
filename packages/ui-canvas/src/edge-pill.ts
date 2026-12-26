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

/**
 * The maximum rendered width of an edge pill label, in flow pixels. Mirrors the
 * `max-w-[180px]` class on edge labels so the placement clamp and DOM width agree.
 */
export const EDGE_PILL_MAX_WIDTH = 180;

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
  /** Other card boxes on the canvas (e.g. a third neighbouring node) to keep clear. */
  obstacles?: readonly (EdgePillBox | null)[];
  /** Pill boxes already occupied by sibling labels; candidates avoid overlapping them. */
  occupied?: readonly (EdgePillBox | null)[];
}

export type EdgePillPlacementKind =
  | 'between'
  | 'above'
  | 'below'
  | 'midpoint'
  | 'fallback'
  | 'hidden';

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

function overlapArea(a: EdgePillBox, b: EdgePillBox): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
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
 * Places the pill clear of every card it connects and any other card / sibling label box.
 *
 * Preference order is deterministic: the unclamped curve midpoint first (so wide edges never
 * jump), then the clamped corridor between the two endpoint cards, then a local lift above
 * the endpoints. If that local lift collides with a real neighbour (or an occupied sibling
 * pill), the candidate advances to the top of the collided box and retries; a far-away
 * unrelated card never moves the label because it is not collided with. Local below and
 * horizontal escape lanes are tried next, and only if every local candidate still collides
 * is the least intrusive fallback (preferring no sibling-label overlap) chosen.
 */
export function placeEdgePill(input: EdgePillInput): EdgePillPlacement {
  const { source, target, midpoint, pill } = input;
  const gap = input.gap ?? EDGE_PILL_GAP;

  if (!(pill.width > 0) || !(pill.height > 0) || !(gap >= 0)) {
    return hidden(midpoint);
  }

  const cardBoxes: EdgePillBox[] = [];
  if (source !== null) cardBoxes.push(source);
  if (target !== null) cardBoxes.push(target);
  for (const obstacle of input.obstacles ?? []) {
    if (obstacle !== null) cardBoxes.push(obstacle);
  }
  const occupiedBoxes: EdgePillBox[] = [];
  for (const box of input.occupied ?? []) {
    if (box !== null) occupiedBoxes.push(box);
  }
  const allObstacles: EdgePillBox[] = [...cardBoxes, ...occupiedBoxes];

  if (isClear(midpoint.x, midpoint.y, pill, allObstacles, gap)) {
    return { x: midpoint.x, y: midpoint.y, visible: true, placement: 'midpoint' };
  }

  interface Candidate {
    x: number;
    y: number;
    placement: EdgePillPlacementKind;
  }
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const add = (x: number, y: number, placement: EdgePillPlacementKind): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const key = `${Math.round(x * 1000)}:${Math.round(y * 1000)}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ x, y, placement });
  };

  add(midpoint.x, midpoint.y, 'midpoint');

  const consider = (
    x: number,
    y: number,
    placement: EdgePillPlacementKind,
  ): EdgePillPlacement | null => {
    add(x, y, placement);
    if (isClear(x, y, pill, allObstacles, gap)) {
      return { x, y, visible: true, placement };
    }
    return null;
  };

  if (source !== null && target !== null) {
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
      const corridor = consider(clamp(midpoint.x, minX, maxX), midpoint.y, 'between');
      if (corridor !== null) return corridor;
    }
  } else if (source === null && target !== null) {
    // Only the target is known: stay to its left, with the same breathing room.
    const corridor = consider(
      Math.min(midpoint.x, target.x - gap - pill.width / 2),
      midpoint.y,
      'between',
    );
    if (corridor !== null) return corridor;
  } else if (source !== null && target === null) {
    const corridor = consider(
      Math.max(midpoint.x, source.x + source.width + gap + pill.width / 2),
      midpoint.y,
      'between',
    );
    if (corridor !== null) return corridor;
  }

  const endpointTops: number[] = [];
  if (source !== null) endpointTops.push(source.y);
  if (target !== null) endpointTops.push(target.y);
  const localTop = endpointTops.length > 0 ? Math.min(...endpointTops) : midpoint.y;

  // Local lift above the endpoints, advancing only over boxes that actually collide with the
  // current candidate. This keeps a distant card from dragging a local label out of view.
  let top = localTop;
  const seenTops = new Set<number>();
  for (let step = 0; step < 64; step += 1) {
    const key = Math.round(top * 1000);
    if (seenTops.has(key)) break;
    seenTops.add(key);
    const y = top - gap - pill.height / 2;
    const lifted = consider(midpoint.x, y, 'above');
    if (lifted !== null) return lifted;
    const rect = pillBox(midpoint.x, y, pill);
    const colliders = allObstacles.filter((box) => rectDistance(rect, box) < gap);
    const higherTops = colliders
      .map((box) => box.y)
      .filter((boxTop) => boxTop < top - 1e-6);
    if (higherTops.length === 0) break;
    top = Math.min(...higherTops);
  }

  const endpointBottoms: number[] = [];
  if (source !== null) endpointBottoms.push(source.y + source.height);
  if (target !== null) endpointBottoms.push(target.y + target.height);
  let bottom = endpointBottoms.length > 0 ? Math.max(...endpointBottoms) : midpoint.y;
  const seenBottoms = new Set<number>();
  for (let step = 0; step < 64; step += 1) {
    const key = Math.round(bottom * 1000);
    if (seenBottoms.has(key)) break;
    seenBottoms.add(key);
    const y = bottom + gap + pill.height / 2;
    const lowered = consider(midpoint.x, y, 'below');
    if (lowered !== null) return lowered;
    const rect = pillBox(midpoint.x, y, pill);
    const colliders = allObstacles.filter((box) => rectDistance(rect, box) < gap);
    const lowerBottoms = colliders
      .map((box) => box.y + box.height)
      .filter((boxBottom) => boxBottom > bottom + 1e-6);
    if (lowerBottoms.length === 0) break;
    bottom = Math.max(...lowerBottoms);
  }

  // Horizontal escape lanes near the local rows, used when the vertical stack is blocked.
  const xAnchors: number[] = [midpoint.x];
  for (const box of cardBoxes) {
    xAnchors.push(box.x - gap - pill.width / 2);
    xAnchors.push(box.x + box.width + gap + pill.width / 2);
  }
  const uniqueX = Array.from(new Set(xAnchors.map((x) => Math.round(x * 1000) / 1000))).sort(
    (a, b) => Math.abs(a - midpoint.x) - Math.abs(b - midpoint.x) || a - b,
  );
  const escapeRows: { y: number; placement: EdgePillPlacementKind }[] = [
    { y: localTop - gap - pill.height / 2, placement: 'above' },
    { y: bottom + gap + pill.height / 2, placement: 'below' },
  ];
  for (const row of escapeRows) {
    for (const x of uniqueX) {
      const escaped = consider(x, row.y, row.placement);
      if (escaped !== null) return escaped;
    }
  }

  let best: { candidate: Candidate; siblingOverlap: number; cardIntrusion: number } | null = null;
  for (const candidate of candidates) {
    if (isClear(candidate.x, candidate.y, pill, allObstacles, gap)) {
      return { x: candidate.x, y: candidate.y, visible: true, placement: candidate.placement };
    }
    const rect = pillBox(candidate.x, candidate.y, pill);
    let siblingOverlap = 0;
    for (const box of occupiedBoxes) siblingOverlap += overlapArea(rect, box);
    let cardIntrusion = 0;
    for (const box of cardBoxes) cardIntrusion += overlapArea(rect, box);
    if (
      best === null ||
      siblingOverlap < best.siblingOverlap ||
      (siblingOverlap === best.siblingOverlap && cardIntrusion < best.cardIntrusion)
    ) {
      best = { candidate, siblingOverlap, cardIntrusion };
    }
  }

  if (best !== null) {
    return { x: best.candidate.x, y: best.candidate.y, visible: true, placement: 'fallback' };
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
  return { width: Math.min(EDGE_PILL_MAX_WIDTH, Math.ceil(width) + 20), height: 22 };
}
