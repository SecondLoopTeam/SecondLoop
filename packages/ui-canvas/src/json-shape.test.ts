import { describe, expect, it } from 'vitest';
import {
  describeNode,
  isObjectArray,
  listBadge,
  objectArrayCell,
  objectArrayColumns,
  objectBadge,
  prettyJson,
  setAtPath,
  summarizeScalar,
  validateJson,
} from './json-shape.js';

const video = (title: string, likes: number | null) => ({ title, likes });

describe('object array detection', () => {
  it('treats a single object entry as a table', () => {
    // The trial-run case: one row is still the table view, not a tree.
    const value = [video('试跑视频', 12)];
    expect(isObjectArray(value)).toBe(true);
    expect(describeNode(value)).toEqual({
      kind: 'array',
      entryCount: 1,
      uniformObjects: true,
      columns: ['title', 'likes'],
    });
  });

  it('treats twenty object entries as a table', () => {
    const rows = Array.from({ length: 20 }, (_, index) => video(`视频 ${index}`, index));
    expect(isObjectArray(rows)).toBe(true);
    const shape = describeNode(rows);
    expect(shape.kind).toBe('array');
    expect(shape).toMatchObject({ entryCount: 20, uniformObjects: true });
  });

  it('keeps the ordered union of keys when rows omit optional fields', () => {
    const rows = [{ id: 1, title: 'A' }, { title: 'B', likes: null }, { id: 3 }];
    expect(isObjectArray(rows)).toBe(true);
    expect(objectArrayColumns(rows)).toEqual(['id', 'title', 'likes']);

    // A field the row does not have and a field that is literally null are different cells.
    expect(objectArrayCell(rows[0], 'likes')).toBeUndefined();
    expect(objectArrayCell(rows[1], 'likes')).toBeNull();
    expect(objectArrayCell(rows[1], 'id')).toBeUndefined();
  });

  it('rejects arrays whose entries are not all plain objects', () => {
    expect(isObjectArray([{ a: 1 }, null])).toBe(false);
    expect(isObjectArray([{ a: 1 }, [2]])).toBe(false);
    expect(isObjectArray([{ a: 1 }, 'text'])).toBe(false);
    expect(isObjectArray([])).toBe(false);
    expect(isObjectArray({ a: 1 })).toBe(false);
    expect(isObjectArray([{}, {}])).toBe(false); // zero columns is not a table
    expect(
      isObjectArray([Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, i]))]),
    ).toBe(false); // 13 columns is past the 12-column bound
  });

  it('accepts exactly twelve columns', () => {
    const wide = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, i]));
    expect(isObjectArray([wide])).toBe(true);
  });
});

describe('node shape', () => {
  it('shapes a top-level array without pretending it is an object', () => {
    const shape = describeNode([1, 2, 3]);
    expect(shape).toEqual({
      kind: 'array',
      entryCount: 3,
      uniformObjects: false,
      columns: [],
    });
  });

  it('shapes a nested object with its ordered keys', () => {
    const shape = describeNode({ meta: { title: 'x', count: 2 }, list: [1] });
    expect(shape).toEqual({
      kind: 'object',
      fieldCount: 2,
      keys: ['meta', 'list'],
    });
    const nested = describeNode({ title: 'x', count: 2 });
    expect(nested).toEqual({ kind: 'object', fieldCount: 2, keys: ['title', 'count'] });
  });

  it('tags scalar types, including null', () => {
    expect(describeNode('x')).toEqual({ kind: 'scalar', type: 'string' });
    expect(describeNode(1)).toEqual({ kind: 'scalar', type: 'number' });
    expect(describeNode(false)).toEqual({ kind: 'scalar', type: 'boolean' });
    expect(describeNode(null)).toEqual({ kind: 'scalar', type: 'null' });
  });
});

describe('setAtPath', () => {
  const root = {
    account: 'MS4w',
    videos: [
      { title: 'A', likes: 1 },
      { title: 'B', likes: 2 },
    ],
  };

  it('updates a nested value without touching the caller value', () => {
    const next = setAtPath(root, ['videos', 1, 'likes'], 99);
    expect(next.videos[1]?.likes).toBe(99);
    expect(root.videos[1]?.likes).toBe(2);
    expect(next).not.toBe(root);
    expect(next.videos).not.toBe(root.videos);
    expect(next.videos[1]).not.toBe(root.videos[1]);
    // Untouched siblings are shared, which is what keeps the copy cheap.
    expect(next.videos[0]).toBe(root.videos[0]);
  });

  it('writes a field that did not exist yet', () => {
    const next = setAtPath(root, ['videos', 0, 'author'], { id: 7 });
    expect(next.videos[0]).toEqual({ title: 'A', likes: 1, author: { id: 7 } });
    expect(root.videos[0]).toEqual({ title: 'A', likes: 1 });
  });

  it('replaces the whole value when the path is empty', () => {
    expect(setAtPath(root, [], { fresh: true })).toEqual({ fresh: true });
  });
});

describe('prettyJson', () => {
  it('indents with two spaces', () => {
    expect(prettyJson({ a: 1, b: [2] })).toBe('{\n  "a": 1,\n  "b": [\n    2\n  ]\n}');
    expect(prettyJson(null)).toBe('null');
  });
});

describe('validateJson', () => {
  it('accepts valid JSON', () => {
    expect(validateJson('{"a":[1,2]}')).toEqual({ ok: true });
  });

  it('reports a human-readable position for invalid JSON', () => {
    const result = validateJson('{\n  "a": 1,\n}');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.position).toBe(12);
    expect(result.error).toContain('第 3 行第 1 列');
    expect(result.error).toContain('字符偏移 12');
    expect(result.error).toContain('字段名');
  });

  it('keeps the Chinese error text to full-width brackets, never `)(`', () => {
    const result = validateJson('{\n  "a": 1,\n}');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // No adjacent closing/opening bracket of any width (`)(`, `）（`, `)（`, `）(`).
    expect(result.error).not.toMatch(/[)）][(（]/);
  });

  it('reports truncated JSON as ending early', () => {
    const result = validateJson('{"a": [1,');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.position).toBe(9);
    expect(result.error).toContain('提前结束');
    expect(result.error).toContain('字符偏移 9');
  });

  it('locates an unexpected token the engine reported without an offset', () => {
    const result = validateJson('{"a": }');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.position).toBe(6);
    expect(result.error).toContain('第 1 行第 7 列');
  });
});

describe('card summaries', () => {
  it('describes scalars with their JSON type and printed text', () => {
    expect(summarizeScalar('2026-12-22')).toEqual({
      kind: 'scalar',
      type: 'string',
      text: '"2026-12-22"',
    });
    expect(summarizeScalar(184290)).toEqual({
      kind: 'scalar',
      type: 'number',
      text: '184290',
    });
    expect(summarizeScalar(null)).toEqual({ kind: 'scalar', type: 'null', text: 'null' });
  });

  it('prints count badges, including the empty states', () => {
    expect(listBadge(20)).toBe('列表 · 20 项');
    expect(listBadge(0)).toBe('空列表');
    expect(objectBadge(4)).toBe('{ } 4 字段');
    expect(objectBadge(0)).toBe('空对象');
  });
});