/**
 * What a JSON value is shaped like, decided without a DOM.
 *
 * Four surfaces draw the same artifact at different sizes — the canvas card, the inspector
 * drawer, the full-screen review modal and the upstream reference card — so the rules for
 * "is this a table?", "what are its columns?", "what does this scalar look like?" live here,
 * as data, rather than as four JSX branches. Everything in this module is pure: no React, no
 * DOM, so each rule is testable on its own and reusable by all four surfaces.
 */

export type JsonNodeKind = 'object' | 'array' | 'scalar';

export type ScalarType = 'string' | 'number' | 'boolean' | 'null';

/** A leaf value. `undefined` is not JSON, so it is reported as `null` here. */
export interface ScalarTag {
  kind: 'scalar';
  type: ScalarType;
}

export interface ObjectShape {
  kind: 'object';
  /** Own field count, the number the card's `{ } N 字段` badge prints. */
  fieldCount: number;
  /** Own keys in their original order. */
  keys: string[];
}

export interface ArrayShape {
  kind: 'array';
  entryCount: number;
  /** Every entry is a non-null plain object, which is the table view's precondition. */
  uniformObjects: boolean;
  /** Ordered union of every object entry's keys — the table's column headers. */
  columns: string[];
}

export type JsonShape = ScalarTag | ObjectShape | ArrayShape;

/**
 * The widest object array still drawn as a table.
 *
 * Beyond this a "table" is just one wide row of mostly empty cells, so the same data reads
 * better as the collapsible tree. The product spec fixes the bound at 12 inclusive.
 */
export const OBJECT_ARRAY_MAX_COLUMNS = 12;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A scalar's JSON type, treating `undefined` as `null` because JSON has no `undefined`. */
function scalarType(value: unknown): ScalarType {
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return 'null';
  }
}

/** The structure and counts of one JSON node. */
export function describeNode(value: unknown): JsonShape {
  if (Array.isArray(value)) {
    const rows = value as unknown[];
    const uniformObjects = rows.length > 0 && rows.every(isPlainObject);
    return {
      kind: 'array',
      entryCount: rows.length,
      uniformObjects,
      columns: objectArrayColumns(rows),
    };
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    return { kind: 'object', fieldCount: keys.length, keys };
  }
  return { kind: 'scalar', type: scalarType(value) };
}

/**
 * Whether a value should be drawn as a data table.
 *
 * The product narrowed plain "array of objects" to a tolerant form: one or more entries, all
 * of them non-null plain objects (arrays excluded), and a key union of 1..12 columns. Entries
 * may omit optional fields — a row missing a column is exactly what the table must show as a
 * weakened `—`, not something that disqualifies the array.
 */
export function isObjectArray(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  if (!value.every(isPlainObject)) return false;
  const columns = objectArrayColumns(value);
  return columns.length >= 1 && columns.length <= OBJECT_ARRAY_MAX_COLUMNS;
}

/**
 * The table's column headers: every own key of every row, in first-appearance order.
 *
 * Ordering by first appearance (rather than sorting) keeps the author's field order, which is
 * the order the source JSON itself used.
 */
export function objectArrayColumns(rows: readonly unknown[]): string[] {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    for (const key of Object.keys(row)) {
      if (seen.has(key)) continue;
      seen.add(key);
      columns.push(key);
    }
  }
  return columns;
}

/**
 * One table cell, with the distinction the product requires: a field the row does not have
 * yields `undefined` (drawn as a weakened `—`), while a field that is literally `null` yields
 * `null` (drawn as an italic `null`). `hasOwnProperty` is what keeps the two apart.
 */
export function objectArrayCell(row: unknown, column: string): unknown {
  if (!isPlainObject(row) || !Object.hasOwn(row, column)) return undefined;
  return row[column];
}

function isArrayIndex(segment: string | number | undefined): segment is number {
  return typeof segment === 'number' && Number.isInteger(segment) && segment >= 0;
}

/**
 * Immutable update at a JSON path.
 *
 * Every container on the path is copied, so the caller's value is untouched and React sees a
 * new root. Paths are the ones the review modal already knows: a field name for an object, a
 * numeric index for an array (`['videos', 0, 'title']`).
 */
export function setAtPath<T>(
  root: T,
  path: readonly (string | number)[],
  value: unknown,
): T {
  if (path.length === 0) return value as T;
  const [head, ...rest] = path;

  if (Array.isArray(root)) {
    const index = typeof head === 'number' ? head : Number(head);
    const next = root.slice() as unknown[];
    const existing = Number.isInteger(index) ? (next[index] as unknown) : undefined;
    next[index] = setAtPath(existing, rest, value);
    return next as unknown as T;
  }

  // A numeric segment into a missing branch creates the array the path describes, so a new
  // table row can be written before any row exists.
  if ((root === null || root === undefined) && isArrayIndex(head)) {
    const next: unknown[] = [];
    next[head] = setAtPath(undefined, rest, value);
    return next as unknown as T;
  }

  const source: Record<string, unknown> = isPlainObject(root) ? root : {};
  const key = String(head);
  return { ...source, [key]: setAtPath(source[key], rest, value) } as T;
}

/** The 2-space format the review modal's raw-text tab and its diff both start from. */
export function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? 'null';
}

export type JsonValidation =
  | { ok: true }
  | { ok: false; error: string; position?: number };

const POSITION_RE = /at position (\d+)/;

function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const line = before.split('\n').length;
  const column = offset - text.lastIndexOf('\n', offset - 1);
  return { line, column };
}

/** The offset a V8 message omits: find the reported unexpected token outside strings. */
function tokenOffset(text: string, message: string): number | undefined {
  const token = /Unexpected token '([^']*)'/.exec(message)?.[1];
  if (token === undefined || token === '') return undefined;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (text.startsWith(token, index)) return index;
  }
  return undefined;
}

function describeParseFailure(message: string, token: string | undefined): string {
  if (message.includes('Unexpected end of JSON input')) {
    return 'JSON 在这里提前结束，缺少闭合的引号、括号或字段值';
  }
  if (message.includes('Expected double-quoted property name')) {
    return '字段名必须用双引号包起来，通常是因为这之后多了一个逗号';
  }
  if (message.includes("Expected ':' after property name")) {
    return '字段名后面缺少冒号';
  }
  if (message.includes('Unexpected non-whitespace character after JSON')) {
    return 'JSON 值结束后还有多余内容';
  }
  if (token !== undefined) {
    return `出现了无法解析的字符 ${token}`;
  }
  return 'JSON 语法错误';
}

/**
 * Validate raw text before it is allowed to save.
 *
 * The review modal's raw-text tab lets a human type JSON by hand, so a failed parse must say
 * where it failed in words a non-engineer can act on — a line/column and, where V8 reports
 * one, the character offset — instead of surfacing the engine's English message.
 */
export function validateJson(text: string): JsonValidation {
  try {
    JSON.parse(text);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const token = /Unexpected token '([^']*)'/.exec(message)?.[1];
    const truncated = message.includes('Unexpected end of JSON input');
    const reported = POSITION_RE.exec(message)?.[1];
    const position = truncated
      ? text.length
      : reported !== undefined
        ? Number(reported)
        : tokenOffset(text, message);
    const detail = describeParseFailure(message, token);
    if (position === undefined) {
      return { ok: false, error: `${detail}（未能定位具体字符位置）` };
    }
    const { line, column } = offsetToLineColumn(text, position);
    return {
      ok: false,
      error: `${detail}（第 ${line} 行第 ${column} 列，字符偏移 ${position}）`,
      position,
    };
  }
}

/** A scalar as the card prints it: strings keep their JSON quotes, `null` is the word null. */
export interface ScalarSummary {
  kind: 'scalar';
  type: ScalarType;
  text: string;
}

export function summarizeScalar(value: unknown): ScalarSummary {
  const json = JSON.stringify(value);
  return {
    kind: 'scalar',
    type: scalarType(value),
    text: json === undefined ? 'null' : json,
  };
}

/** The array card's badge copy: `列表 · 20 项`, or `空列表` for `[]`. */
export function listBadge(entryCount: number): string {
  return entryCount === 0 ? '空列表' : `列表 · ${entryCount} 项`;
}

/** The object card's badge copy: `{ } 4 字段`, or `空对象` for `{}`. */
export function objectBadge(fieldCount: number): string {
  return fieldCount === 0 ? '空对象' : `{ } ${fieldCount} 字段`;
}