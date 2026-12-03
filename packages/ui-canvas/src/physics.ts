import type { CanvasPositions } from '@secondloop/core';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH } from './layout.js';

/**
 * Spring relaxation over the positions the layout produced.
 *
 * The layered layout optimises graph structure, not rendered geometry: it is handed a node
 * size and a spacing constant that are its own contract, while the canvas draws cards at
 * whatever size `ArtifactCard` happens to be. Keeping this pass separate from the layout
 * means the canvas can promise that no two cards touch without re-running ELK and without
 * changing what ELK is asked to optimise.
 *
 * It is a fix-up, not a second layout algorithm: pairs that are already clear are left
 * exactly where they were, so it can never disagree with the layout about anything the
 * layout got right.
 */

/** Mirrors the node spacing handed to ELK; asking for more would rearrange cards ELK already spaced acceptably. */
export const MIN_NODE_GAP = 48;

/**
 * One card width. A lone overlapping pair never needs more than half a card plus the gap
 * (154), so this only binds on a cluster, and it stays below one layer pitch — a card plus
 * the 140 the layout reserves between layers — so no card can drift into the next column
 * and be read as belonging to the wrong step.
 */
export const MAX_NODE_DISPLACEMENT = DEFAULT_NODE_WIDTH;

/** Relaxation is a fix-up pass, not a solver: it gives up instead of grinding. */
const MAX_RELAXATION_PASSES = 40;

/** Half a pixel of residual overlap is invisible on screen, so another pass could only burn time. */
const RELAXATION_EPSILON = 0.5;

interface RelaxationNode {
  id: string;
  x: number;
  y: number;
  /** Where the layout put the card, kept so every move clamps against the original. */
  originX: number;
  originY: number;
}

/**
 * The pass fixes its own reading order from the geometry it was given: sorting by those
 * positions makes the result independent of the key order the position map arrived in, so
 * the same graph always tidies to the same picture.
 */
function compareReadingOrder(a: RelaxationNode, b: RelaxationNode): number {
  if (a.originX !== b.originX) return a.originX - b.originX;
  if (a.originY !== b.originY) return a.originY - b.originY;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * How far the cards still have to travel to clear each other, per axis. A non-positive
 * value on either axis means they already have daylight between them: cards can be close in
 * x and far apart in y without touching, and pushing those would be drift with no defect
 * behind it.
 */
function penetration(
  first: RelaxationNode,
  second: RelaxationNode,
): { horizontal: number; vertical: number } {
  return {
    horizontal: DEFAULT_NODE_WIDTH + MIN_NODE_GAP - Math.abs(second.x - first.x),
    vertical: DEFAULT_NODE_HEIGHT + MIN_NODE_GAP - Math.abs(second.y - first.y),
  };
}

/**
 * Applied after every single move rather than once at the end of a pass: a card that has
 * already reached its limit must stop pulling its neighbours on the next pair, otherwise
 * the whole cluster keeps sliding in the direction the clamp is supposed to bound.
 */
function clampToOrigin(node: RelaxationNode): void {
  const offsetX = node.x - node.originX;
  const offsetY = node.y - node.originY;
  const travelled = Math.hypot(offsetX, offsetY);
  if (travelled <= MAX_NODE_DISPLACEMENT) return;

  const scale = MAX_NODE_DISPLACEMENT / travelled;
  node.x = node.originX + offsetX * scale;
  node.y = node.originY + offsetY * scale;
}

/** Moves a card on one axis within the clamp and reports how far it actually travelled. */
function shiftWithinClamp(node: RelaxationNode, axis: 'x' | 'y', delta: number): number {
  const before = axis === 'x' ? node.x : node.y;
  if (axis === 'x') node.x += delta;
  else node.y += delta;
  clampToOrigin(node);
  return Math.abs((axis === 'x' ? node.x : node.y) - before);
}

/**
 * Which way a pair separates: along the axis on which the layout already had them closest
 * to clear. A row the layout packed too tightly is nearly clear in x, so it widens in x and
 * stays a row; a column of alternatives is nearly clear in y and widens in y.
 *
 * Measured against the origin rather than the current position on purpose. Current positions
 * change as the pass runs, so the same pair could pick x on one pass and y on the next, and
 * a pair that alternates axes never settles — it just circles. The origin is fixed input, so
 * each pair separates the same way on every pass and the relaxation converges.
 */
function separationAxis(first: RelaxationNode, second: RelaxationNode): 'x' | 'y' {
  const horizontal =
    DEFAULT_NODE_WIDTH + MIN_NODE_GAP - Math.abs(second.originX - first.originX);
  const vertical = DEFAULT_NODE_HEIGHT + MIN_NODE_GAP - Math.abs(second.originY - first.originY);
  return horizontal <= vertical ? 'x' : 'y';
}

/**
 * Pushes one overlapping pair apart.
 *
 * The side each card takes is fixed by the original order, so a pair can only be widened,
 * never flipped: that is what preserves the left-to-right reading order without a separate
 * sort-and-restore step. Both cards take half, because pushing only the later one makes a
 * crowded row walk rightwards a card at a time and leaves the row's centre somewhere the
 * layout never put it. A card held at its clamp cannot take its share, so the remainder goes
 * to its partner; without that handoff a pinned card and its neighbour would trade the same
 * two offsets every pass and the overlap would never shrink.
 */
function separatePair(first: RelaxationNode, second: RelaxationNode): void {
  const { horizontal, vertical } = penetration(first, second);
  if (horizontal <= 0 || vertical <= 0) return;

  const axis = separationAxis(first, second);
  const overlap = axis === 'x' ? horizontal : vertical;

  const firstLeads =
    axis === 'x' ? first.originX <= second.originX : first.originY <= second.originY;
  const leading = firstLeads ? first : second;
  const trailing = firstLeads ? second : first;

  const share = overlap / 2;
  const leadingMoved = shiftWithinClamp(leading, axis, -share);
  const trailingMoved = shiftWithinClamp(trailing, axis, share);

  const shortfall = overlap - leadingMoved - trailingMoved;
  if (shortfall <= 0) return;

  const retried = shiftWithinClamp(leading, axis, -shortfall);
  shiftWithinClamp(trailing, axis, shortfall - retried);
}

/**
 * Nudges overlapping cards apart while keeping the left-to-right order the layout
 * established.
 *
 * Deterministic by construction: pairs are visited in a fixed reading order, every move is
 * derived from the geometry alone, and there is no randomness to seed — a tidy command that
 * produced a slightly different graph on each run would make the canvas feel possessed.
 * Terminates on the pass cap, or as soon as a whole pass leaves nothing overlapping. The
 * residual is re-measured after the pass rather than taken from what the pairs reported,
 * because a card that hit its clamp may not have finished separating its partner.
 *
 * The ids are already the map keys, so the position map is the whole input: a separate id
 * list would only create a second place for the two to disagree about which cards exist.
 */
export function relaxOverlaps(positions: CanvasPositions): CanvasPositions {
  const nodes = Object.entries(positions).map(([id, point]) => ({
    id,
    x: point.x,
    y: point.y,
    originX: point.x,
    originY: point.y,
  }));
  nodes.sort(compareReadingOrder);

  for (let pass = 0; pass < MAX_RELAXATION_PASSES; pass += 1) {
    for (let first = 0; first < nodes.length; first += 1) {
      for (let second = first + 1; second < nodes.length; second += 1) {
        separatePair(nodes[first]!, nodes[second]!);
      }
    }

    let worstOverlap = 0;
    for (let first = 0; first < nodes.length; first += 1) {
      for (let second = first + 1; second < nodes.length; second += 1) {
        const { horizontal, vertical } = penetration(nodes[first]!, nodes[second]!);
        worstOverlap = Math.max(worstOverlap, Math.min(horizontal, vertical));
      }
    }
    if (worstOverlap < RELAXATION_EPSILON) break;
  }

  const relaxed: CanvasPositions = {};
  for (const node of nodes) {
    relaxed[node.id] = { x: node.x, y: node.y };
  }
  return relaxed;
}
