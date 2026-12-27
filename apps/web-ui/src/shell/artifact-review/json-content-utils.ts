/**
 * Pure helpers for the shared JSON review body.
 *
 * Kept out of the component so the reading rules (what a cell shows, whether it is long,
 * which way the horizontal shadows point) are testable without a DOM. They are the same
 * distinctions `ui-canvas/json-shape.ts` draws, re-expressed for the *editable* review view:
 * here a string's outer JSON quotes are dropped for reading, and a long value is measured so
 * it can be clamped and expanded rather than hard-truncated.
 */

export type ScalarType = 'string' | 'number' | 'boolean' | 'null';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function scalarTypeOf(value: unknown): ScalarType {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'null';
}

/** A stable key for a JSON path, used to remember which containers are expanded. */
export function pathKey(path: readonly (string | number)[]): string {
  return JSON.stringify(path);
}

/** Every container path under `value`, for 「全部展开」. */
export function collectContainerKeys(
  value: unknown,
  path: readonly (string | number)[] = [],
): string[] {
  if (Array.isArray(value)) {
    const keys = [pathKey(path)];
    value.forEach((entry, index) => keys.push(...collectContainerKeys(entry, [...path, index])));
    return keys;
  }
  if (isPlainObject(value)) {
    const keys = [pathKey(path)];
    for (const [key, entry] of Object.entries(value)) {
      keys.push(...collectContainerKeys(entry, [...path, key]));
    }
    return keys;
  }
  return [];
}

/** Only the top-level containers start expanded; deeper nodes are the operator's to open. */
export function defaultExpandedKeys(value: unknown): string[] {
  if (isPlainObject(value)) {
    const keys: string[] = [];
    for (const [key, entry] of Object.entries(value)) {
      if (isPlainObject(entry) || Array.isArray(entry)) keys.push(pathKey([key]));
    }
    return keys;
  }
  if (Array.isArray(value)) return [pathKey([])];
  return [];
}

/**
 * What a table cell prints in its **reading** state.
 *
 * A string is shown without the outer JSON quotes it carried in the source — an operator
 * reading `"https://…"` does not want the air quotes around a URL. `null`, numbers and
 * booleans print their literal word. Objects / arrays fall back to pretty JSON (the caller
 * decides the clamp).
 */
export function displayCellText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value, null, 2) ?? 'null';
}

/**
 * What the cell's copy button writes to the clipboard: the value's plain text for scalars
 * (a string copies its raw content, not a quoted fragment), pretty JSON for containers.
 */
export function cellCopyText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value, null, 2) ?? 'null';
}

/**
 * Whether a cell's reading text is long enough to warrant a 「展开 / 收起」 toggle.
 *
 * A visual measurement would need a real layout engine the tests do not have, so the rule is
 * deterministic from the text itself: more than three lines, or a single line wider than the
 * rough reading width of a cell. It is a heuristic, and deliberately a generous one — the
 * cost of an extra toggle is a small `展开`, the cost of a missing one is content an operator
 * cannot read.
 */
export function isLongCellText(text: string): boolean {
  // A single very long run (e.g. a URL with no spaces) clamps even without newlines, and a
  // short-but-multi-line value clamps too once it exceeds the line budget. Length is checked
  // first so an over-long two-line string is not missed just because it has only one `\n`.
  if (text.length > 80) return true;
  if (text.includes('\n')) return text.split('\n').length > 3;
  return false;
}

/** How the two edge shadow hints should show for a horizontally scrolled container. */
export function computeScrollShadow(input: {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}): { left: boolean; right: boolean } {
  const maxScroll = Math.max(0, input.scrollWidth - input.clientWidth);
  return {
    left: input.scrollLeft > 2,
    right: maxScroll - input.scrollLeft > 2,
  };
}
