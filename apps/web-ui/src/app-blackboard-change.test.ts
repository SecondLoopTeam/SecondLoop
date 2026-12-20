// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { BlackboardSnapshot } from '@secondloop/core';
import { blackboardMutation, withSavedSecretMeta } from './App.js';

/**
 * The debounced blackboard proposal's diff baseline (Issue #33 P1-8).
 *
 * `handleBlackboardChange` must diff against the last blackboard the *server* acknowledged,
 * not the optimistic local copy. Otherwise a deletion made inside a debounce window is erased
 * by the next keystroke's baseline, `removeKeys` goes empty, and the deleted entry resurrects.
 * This locks the pure `blackboardMutation` half of that contract: with the correct baseline the
 * earlier deletion is still named, with the stale snapshot it is silently lost.
 */

function board(overrides: Partial<BlackboardSnapshot> = {}): BlackboardSnapshot {
  return {
    version: 2,
    contentHash: '',
    entries: {},
    assetUris: {},
    params: [],
    secretRefs: {},
    assets: [],
    ...overrides,
  };
}

function removeKeysOf(mutation: ReturnType<typeof blackboardMutation>): string[] {
  return mutation.kind === 'setBlackboard' ? (mutation.removeKeys ?? []) : [];
}

describe('blackboardMutation debounce baseline (P1-8)', () => {
  it('keeps a deletion made before a later edit when diffed against the last synced baseline', () => {
    const baseline = board({
      entries: { a: '1', b: '2' },
      params: [
        { key: 'a', secret: false },
        { key: 'b', secret: false },
      ],
    });
    // Edit 1 deletes `a`; edit 2 changes `b` inside the same debounce window.
    const afterDeleteA = board({ entries: { b: '2' }, params: [{ key: 'b', secret: false }] });
    const afterEditB = board({ entries: { b: '3' }, params: [{ key: 'b', secret: false }] });

    // The stale (optimistic) baseline loses `a`'s removal — the original bug.
    expect(removeKeysOf(blackboardMutation(afterEditB, afterDeleteA))).not.toContain('a');

    // The last server-acknowledged baseline keeps it, and never sends the removed entry.
    const correct = blackboardMutation(afterEditB, baseline);
    expect(removeKeysOf(correct)).toContain('a');
    if (correct.kind === 'setBlackboard') {
      expect(correct.entries).toEqual({ b: '3' });
    }
  });
});

describe('withSavedSecretMeta (P1-8)', () => {
  it('keeps label / type / description when a value is saved as secret', () => {
    const params = [
      { key: 'apiKey', secret: false, label: '后台密码', type: 'string' as const, description: '登录用' },
    ];
    const next = withSavedSecretMeta(params, 'apiKey');
    expect(next).toEqual([
      { key: 'apiKey', secret: true, label: '后台密码', type: 'string', description: '登录用' },
    ]);
  });

  it('adds a bare secret param when none exists yet', () => {
    expect(withSavedSecretMeta([], 'newKey')).toEqual([{ key: 'newKey', secret: true }]);
  });

  it('carries the old metadata when a secret is renamed with a new value (P2-3)', () => {
    const params = [
      { key: 'apiKey', secret: true, label: '后台密码', type: 'string' as const, description: '登录用' },
    ];
    const next = withSavedSecretMeta(params, 'dbKey', 'apiKey');
    expect(next).toEqual([
      { key: 'dbKey', secret: true, label: '后台密码', type: 'string', description: '登录用' },
    ]);
  });
});
