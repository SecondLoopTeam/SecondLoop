import { describe, expect, it } from 'vitest';
import { frozenListIdsOf, parseFrozenLists } from './frozenLists.js';

/**
 * The frozen-lists read must survive an envelope it did not invent.
 *
 * The route is shared with the control plane, so the parser accepts an array, a
 * `{ frozenLists: [...] }` envelope or a node-id keyed record. An unreadable body yields no
 * badges instead of breaking the page load.
 */
describe('parseFrozenLists', () => {
  it('reads a plain array of entries', () => {
    expect(
      parseFrozenLists([
        { nodeId: 'art-comments', frozenListId: 'frozen-1', itemCount: 20 },
      ]),
    ).toEqual([{ nodeId: 'art-comments', frozenListId: 'frozen-1', itemCount: 20 }]);
  });

  it('reads the frozenLists envelope with aliased field names', () => {
    expect(
      parseFrozenLists({
        frozenLists: [
          { sourceNodeId: 'art-points', id: 'frozen-loop-comments-1', count: 12 },
        ],
      }),
    ).toEqual([{ nodeId: 'art-points', frozenListId: 'frozen-loop-comments-1', itemCount: 12 }]);
  });

  it('reads a node-id keyed record', () => {
    expect(frozenListIdsOf({ frozenLists: { 'art-list': 'frozen-9' } })).toEqual({
      'art-list': 'frozen-9',
    });
    expect(
      frozenListIdsOf({ frozenLists: { 'art-list': { frozenListId: 'frozen-9' } } }),
    ).toEqual({ 'art-list': 'frozen-9' });
  });

  it('tolerates unreadable bodies', () => {
    expect(parseFrozenLists(null)).toEqual([]);
    expect(parseFrozenLists('not json')).toEqual([]);
    expect(parseFrozenLists({})).toEqual([]);
    expect(parseFrozenLists([{ nodeId: 'a' }])).toEqual([]);
  });

  it('keeps one entry per node', () => {
    expect(frozenListIdsOf([{ nodeId: 'a', frozenListId: 'first' }, { nodeId: 'a', frozenListId: 'second' }])).toEqual(
      { a: 'first' },
    );
  });
});