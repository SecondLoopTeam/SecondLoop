import { describe, expect, it } from 'vitest';
import { applyEdgeSelection } from './Canvas.js';
import type { FlowEdge } from './graph-to-flow.js';

/**
 * Edge selection is drawn from the id, not patched onto the list.
 *
 * The bug these guard is a rebuild eating the selection: selecting an edge clears the node
 * selection in the shell, that prop change re-derives every edge as unselected, and a flag
 * patched onto the old list disappears with it — taking the 断开连线 button with it.
 */

function edge(id: string, over: Partial<FlowEdge> = {}): FlowEdge {
  return {
    id,
    source: `${id}-source`,
    target: `${id}-target`,
    data: { kind: 'data', direction: 'artifact_to_step', slot: 'out', typeState: 'valid', diagnostics: [], ghost: false },
    ...over,
  } as FlowEdge;
}

const graphEdges = (): FlowEdge[] => [edge('e1'), edge('e2'), edge('e3')];

describe('applyEdgeSelection', () => {
  it('selects only the matching edge', () => {
    const edges = applyEdgeSelection(graphEdges(), 'e2');
    expect(edges.map((entry) => entry.selected === true)).toEqual([false, true, false]);
  });

  it('returns the input list untouched when nothing was selected', () => {
    const original = graphEdges();
    // A no-op must not churn identity, or every unselected render would re-set the edges.
    expect(applyEdgeSelection(original, null)).toBe(original);
  });

  it('keeps the selected edge selected across a re-derived edge list (F2: node→edge)', () => {
    // The derived list a node-selection change produces: brand new objects, no selection.
    const selected = applyEdgeSelection(graphEdges(), 'e1');
    const rederived = graphEdges();
    const afterNodeChange = applyEdgeSelection(rederived, 'e1');
    expect(selected[0]?.selected).toBe(true);
    expect(afterNodeChange[0]?.selected).toBe(true);
    expect(afterNodeChange[1]?.selected).toBeFalsy();
  });

  it('moves the selection when the operator picks another edge', () => {
    const first = applyEdgeSelection(graphEdges(), 'e1');
    const second = applyEdgeSelection(first, 'e2');
    expect(second.map((entry) => entry.selected === true)).toEqual([false, true, false]);
    // The first pass's array is not mutated in place.
    expect(first.map((entry) => entry.selected === true)).toEqual([true, false, false]);
  });

  it('clears every selection when the id is null', () => {
    const selected = applyEdgeSelection(graphEdges(), 'e3');
    const cleared = applyEdgeSelection(selected, null);
    expect(cleared.some((entry) => entry.selected === true)).toBe(false);
  });

  it('never selects an edge React Flow cannot select (a diff ghost)', () => {
    const ghost = edge('e1', { selectable: false });
    const [result] = applyEdgeSelection([ghost], 'e1');
    expect(result?.selected).not.toBe(true);
  });
});