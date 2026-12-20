import { describe, expect, it } from 'vitest';
import type {
  BlackboardSnapshot,
  BlackboardSnapshotV2,
  GraphIR,
  GraphMutation,
} from '@secondloop/core';
import { evaluatePreflight, normalizeBlackboard } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { redoDraft } from './redo-routes.js';
import { loadDraft, mergeBlackboard, undoDraft } from './workbench-routes.js';
import { sanitizeMutations } from './agent.js';
import { validateSetBlackboardShape } from './graph-mutation-contract.js';

/**
 * Issue #33 FIX-B: the sensitive-parameter lifecycle that the independent review flagged.
 *
 * These pin the server-side half of P0-3 (delete / downgrade / rename must actually drop the
 * vault pointer instead of resurrecting the parameter), the Undo reconciliation of P1-2, and
 * the two P2-1 contract gaps (agent secret-key awareness, `assetUris` shape).
 */

const EMPTY_GRAPH: GraphIR = {
  graphId: 'g1',
  version: 1,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 1,
};

function boardWithSecret(): BlackboardSnapshotV2 {
  return normalizeBlackboard({
    version: 2,
    entries: {},
    assetUris: {},
    params: [{ key: 'apiKey', secret: true }],
    secretRefs: { apiKey: { vaultId: 'vault-1', version: 3, filled: true } },
    assets: [],
  });
}

describe('mergeBlackboard sensitive-parameter lifecycle (P0-3)', () => {
  it('removeKeys drops the secretRef so the parameter does not resurrect', () => {
    const merged = mergeBlackboard(boardWithSecret(), [
      { kind: 'setBlackboard', removeKeys: ['apiKey'] },
    ]);
    expect(merged.params.some((param) => param.key === 'apiKey')).toBe(false);
    expect(merged.secretRefs.apiKey).toBeUndefined();
  });

  it('allows downgrading a secret to a plain entry (explicit secret:false) without a 400', () => {
    const merged = mergeBlackboard(boardWithSecret(), [
      {
        kind: 'setBlackboard',
        entries: { apiKey: 'now-plain' },
        params: [{ key: 'apiKey', secret: false }],
      },
    ]);
    expect(merged.entries.apiKey).toBe('now-plain');
    expect(merged.secretRefs.apiKey).toBeUndefined();
    expect(merged.params.find((param) => param.key === 'apiKey')?.secret).toBe(false);
  });

  it('renames a sensitive parameter: the old pointer is dropped, the new param is kept', () => {
    const merged = mergeBlackboard(boardWithSecret(), [
      {
        kind: 'setBlackboard',
        removeKeys: ['apiKey'],
        params: [{ key: 'dbKey', secret: true }],
      },
    ]);
    expect(merged.secretRefs.apiKey).toBeUndefined();
    expect(merged.params.some((param) => param.key === 'apiKey')).toBe(false);
    expect(merged.params.find((param) => param.key === 'dbKey')?.secret).toBe(true);
  });

  it('still rejects writing a plaintext under a key that stays secret', () => {
    expect(() =>
      mergeBlackboard(boardWithSecret(), [
        { kind: 'setBlackboard', entries: { apiKey: 'leak' } },
      ]),
    ).toThrow(/敏感参数/u);
  });
});

describe('sanitizeMutations secret-key awareness (P2-1)', () => {
  it('drops a setBlackboard that writes a plaintext under an existing secret key', () => {
    const mutations = [
      { kind: 'setBlackboard', entries: { apiKey: 'leak' } },
    ] as unknown as GraphMutation[];
    const kept = sanitizeMutations(mutations, EMPTY_GRAPH, undefined, ['apiKey']);
    expect(kept).toHaveLength(0);
  });

  it('keeps the same write when no secret key matches', () => {
    const mutations = [
      { kind: 'setBlackboard', entries: { topic: 'x' } },
    ] as unknown as GraphMutation[];
    const kept = sanitizeMutations(mutations, EMPTY_GRAPH);
    expect(kept).toHaveLength(1);
  });
});

describe('validateSetBlackboardShape assetUris (P2-1)', () => {
  it('rejects a non-object assetUris', () => {
    expect(validateSetBlackboardShape({ assetUris: ['x'] })).toMatch(/assetUris/u);
  });

  it('rejects a non-string uri', () => {
    expect(validateSetBlackboardShape({ assetUris: { logo: 123 } })).toMatch(/assetUris/u);
  });

  it('accepts a well-formed assetUris', () => {
    expect(validateSetBlackboardShape({ assetUris: { logo: 'sl://x' } })).toBeNull();
  });
});

interface ReconcileOptions {
  blackboard: BlackboardSnapshot;
  restored?: BlackboardSnapshot;
  redoRestored?: BlackboardSnapshot;
  /** vaultIds that still have a live row; anything else describes as missing. */
  presentVaultIds?: string[];
}

function reconcileDeps(options: ReconcileOptions): Dependencies {
  const present = new Set(options.presentVaultIds ?? []);
  return {
    config: { workspaceId: 'ws-1' },
    workflows: { latest: async () => ({ graphId: 'g1' }) },
    workbench: {
      async load() {
        return {
          graph: EMPTY_GRAPH,
          blackboard: options.blackboard,
          positions: {},
          revision: 1,
        };
      },
      async canUndo() {
        return false;
      },
      async canRedo() {
        return false;
      },
      async undo() {
        return {
          ok: true,
          revision: 2,
          canUndo: false,
          canRedo: false,
          restored: {
            graph: EMPTY_GRAPH,
            blackboard: options.restored ?? options.blackboard,
            positions: {},
            revision: 2,
          },
        };
      },
      async redo() {
        return {
          ok: true,
          revision: 3,
          canUndo: true,
          canRedo: false,
          restored: {
            graph: EMPTY_GRAPH,
            blackboard: options.redoRestored ?? options.blackboard,
            positions: {},
            revision: 3,
          },
        };
      },
    },
    secretVault: {
      async describe(_workspaceId: string, vaultId: string) {
        return present.has(vaultId)
          ? { vaultId, version: 1, filled: true }
          : null;
      },
    },
  } as unknown as Dependencies;
}

function boardRef(vaultId: string, filled: boolean): BlackboardSnapshot {
  return normalizeBlackboard({
    version: 2,
    entries: {},
    assetUris: {},
    params: [{ key: 'apiKey', secret: true }],
    secretRefs: { apiKey: { vaultId, version: 3, filled } },
    assets: [],
  });
}

describe('loadDraft / undoDraft vault reconciliation (P1-2)', () => {
  it('downgrades a pointer whose vault row was deleted to filled:false on load', async () => {
    const deps = reconcileDeps({ blackboard: boardRef('gone', true) });
    const state = await loadDraft(deps, 'g1');
    expect(state.blackboard.secretRefs!.apiKey?.filled).toBe(false);
  });

  it('keeps filled:true on load when the vault still holds the row', async () => {
    const deps = reconcileDeps({ blackboard: boardRef('live', true), presentVaultIds: ['live'] });
    const state = await loadDraft(deps, 'g1');
    expect(state.blackboard.secretRefs!.apiKey?.filled).toBe(true);
  });

  it('reconciles an Undo-resurrected pointer to a deleted vault, and preflight reports it', async () => {
    const current = normalizeBlackboard({
      version: 1,
      entries: {},
      assetUris: {},
      params: [],
      secretRefs: {},
      assets: [],
    });
    const deps = reconcileDeps({ blackboard: current, restored: boardRef('gone', true) });

    const result = await undoDraft(deps, 1, 'g1');
    // Normalised (secret param present) and reconciled down to 待填写.
    expect(result.blackboard.secretRefs!.apiKey?.filled).toBe(false);
    expect(result.blackboard.params!.some((param) => param.key === 'apiKey')).toBe(true);

    const report = evaluatePreflight({
      graph: EMPTY_GRAPH,
      settings: null,
      skills: [],
      skillsUnavailable: false,
      browserProfiles: [],
      blackboard: result.blackboard,
    });
    expect(report.suggestions.some((item) => item.id === 'suggest:shared:param:apiKey')).toBe(true);
    // It is a gentle suggestion, not a block: the missing value never appears in `blocks`.
    expect(report.blocks.some((item) => item.message.includes('apiKey'))).toBe(false);
  });

  it('reconciles a Redo-resurrected pointer to a deleted vault (P2-1)', async () => {
    const current = normalizeBlackboard({
      version: 2,
      entries: {},
      assetUris: {},
      params: [],
      secretRefs: {},
      assets: [],
    });
    const deps = reconcileDeps({
      blackboard: current,
      redoRestored: boardRef('gone', true),
    });

    const result = await redoDraft(deps, 1, 'g1');
    expect(result.blackboard.secretRefs!.apiKey?.filled).toBe(false);
    expect(result.blackboard.params!.some((param) => param.key === 'apiKey')).toBe(true);
  });
});
