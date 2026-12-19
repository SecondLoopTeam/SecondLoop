/**
 * Geometry guards for React Flow fits.
 *
 * `fitView`/`fitBounds` divide the container size by the node bounding box. A zero-size
 * container (the canvas is briefly hidden while a drawer opens) divided by a zero-size box
 * (the target card has not been measured yet) yields `NaN`, which React Flow then writes
 * into its viewport as a zoom value. These helpers let the canvas prove both halves are
 * finite and positive before it asks React Flow to move the viewport.
 */

export interface ViewportBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A finite, strictly positive dimension. */
export function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** True when a container reports a drawable size. */
export function isUsableViewportSize(width: unknown, height: unknown): boolean {
  return isFinitePositive(width) && isFinitePositive(height);
}

export function isUsableViewportBox(box: ViewportBox | null | undefined): box is ViewportBox {
  if (box === null || box === undefined) return false;
  return (
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    isFinitePositive(box.width) &&
    isFinitePositive(box.height)
  );
}

export interface ViewportNodeLike {
  position?: { x?: number; y?: number };
  measured?: { width?: number; height?: number };
}

/**
 * A fit box for one rendered node, using the card's measured size when available and the
 * kind's fallback size otherwise. Returns `null` for a missing or non-finite position, so
 * the caller retries rather than fitting from `NaN`.
 */
export function viewportBoxForNode(
  node: ViewportNodeLike | null | undefined,
  fallback: { width: number; height: number },
): ViewportBox | null {
  if (node === null || node === undefined) return null;
  const x = node.position?.x;
  const y = node.position?.y;
  if (typeof x !== 'number' || !Number.isFinite(x)) return null;
  if (typeof y !== 'number' || !Number.isFinite(y)) return null;
  if (!isFinitePositive(fallback.width) || !isFinitePositive(fallback.height)) return null;
  const width = isFinitePositive(node.measured?.width) ? node.measured.width : fallback.width;
  const height = isFinitePositive(node.measured?.height) ? node.measured.height : fallback.height;
  const box = { x, y, width, height };
  return isUsableViewportBox(box) ? box : null;
}

/** The union of every usable box, or `null` when none can be fitted safely. */
export function unionViewportBoxes(
  boxes: readonly (ViewportBox | null | undefined)[],
): ViewportBox | null {
  const usable = boxes.filter(isUsableViewportBox);
  if (usable.length === 0) return null;
  const minX = Math.min(...usable.map((box) => box.x));
  const minY = Math.min(...usable.map((box) => box.y));
  const maxX = Math.max(...usable.map((box) => box.x + box.width));
  const maxY = Math.max(...usable.map((box) => box.y + box.height));
  const union = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  return isUsableViewportBox(union) ? union : null;
}
