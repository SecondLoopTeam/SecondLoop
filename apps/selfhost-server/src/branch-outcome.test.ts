import { describe, expect, it } from 'vitest';
import type { GraphIR } from '@secondloop/core';
import { branchOutcomeOf } from './routes.js';

/**
 * Which candidate the operator picked.
 *
 * A losing candidate is not deleted — it had to be produced for the comparison — so the
 * canvas can only fold it if the run view says it lost. The decision lives on the
 * checkpoint artifact's approval row, while the candidates hang off its producing step,
 * so the two have to be joined; reading either alone yields nothing.
 */
function graph(): GraphIR {
  const img = { media: 'image', cardinality: 'single' } as const;
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [],
    edges: [
      { id: 'e1', source: 'pick', target: 'sel', direction: 'step_to_artifact', slot: 'choice', kind: 'data' },
      { id: 'e2', source: 'pick', target: 'varA', direction: 'step_to_artifact', slot: 'choice', kind: 'branch' },
      { id: 'e3', source: 'pick', target: 'varB', direction: 'step_to_artifact', slot: 'choice', kind: 'branch' },
    ],
    // The image type is irrelevant here; the edges carry the whole relationship.
    ...({} as Record<string, never>),
  } as GraphIR & { nodes: never[] };
}

describe('branchOutcomeOf', () => {
  it('marks the chosen candidate selected and its sibling rejected', () => {
    const rows = [{ nodeId: 'sel', selectedBranchNodeId: 'varA' }];
    expect(branchOutcomeOf(graph(), rows, 'varA')).toBe('selected');
    expect(branchOutcomeOf(graph(), rows, 'varB')).toBe('rejected');
  });

  it('says nothing before anyone has chosen', () => {
    // An unanswered checkpoint is still open: neither candidate has won or lost.
    expect(branchOutcomeOf(graph(), [], 'varA')).toBeUndefined();
    expect(branchOutcomeOf(graph(), [{ nodeId: 'sel', selectedBranchNodeId: null }], 'varA')).toBeUndefined();
  });

  it('says nothing for a node that is not a branch candidate', () => {
    const rows = [{ nodeId: 'sel', selectedBranchNodeId: 'varA' }];
    expect(branchOutcomeOf(graph(), rows, 'sel')).toBeUndefined();
    expect(branchOutcomeOf(graph(), rows, 'unrelated')).toBeUndefined();
  });
});
