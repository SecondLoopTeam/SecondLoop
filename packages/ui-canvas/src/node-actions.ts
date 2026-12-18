import type { ArtifactNode, GraphMutation, GraphNode, StepNode } from '@secondloop/core';

/**
 * The node context menu's actions, as pure functions.
 *
 * Each action turns one menu click into the existing `GraphMutation` primitives — no new
 * mutation kind is invented here, because the server already knows how to apply (and
 * validate) every shape below. Keeping the builders pure means the menu component never
 * hand-assembles a mutation; it asks for a list and posts it.
 *
 * A copy deliberately carries no edges and no artifact flags: duplicating a card is a first
 * step, not a second graph. The operator wires the copy up themselves, and a copied
 * `requiresApproval`/`deliverable`/`sourceInput` would silently demand a decision or an
 * entry value the copy was never meant to have.
 */

/** Rename a node in place. A step patches its label; an artifact re-emits its type + label. */
export function buildRenameMutations(node: GraphNode, newLabel: string): GraphMutation[] {
  if (node.nodeType === 'step') {
    return [{ kind: 'updateStep', nodeId: node.id, patch: { label: newLabel } }];
  }
  return [
    { kind: 'updateArtifactType', nodeId: node.id, dataType: node.dataType, label: newLabel },
  ];
}

/** Duplicate a node under a new id, cloning its execution definition but nothing else. */
export function buildCopyMutations(node: GraphNode, newId: string): GraphMutation[] {
  const label = `${node.label} 副本`;
  if (node.nodeType === 'step') {
    const copy: StepNode = {
      id: newId,
      nodeType: 'step',
      label,
      kind: node.kind,
      executionTier: node.executionTier,
      ...(node.skillRef === undefined ? {} : { skillRef: node.skillRef }),
      ...(node.lightSpec === undefined ? {} : { lightSpec: node.lightSpec }),
      inputs: [...node.inputs],
      outputs: [...node.outputs],
      config: { ...node.config },
      budget: { ...node.budget },
    };
    return [{ kind: 'addStep', node: copy }];
  }
  const copy: ArtifactNode = {
    id: newId,
    nodeType: 'artifact',
    label,
    dataType: node.dataType,
  };
  return [{ kind: 'addArtifact', node: copy }];
}

/** Delete a node (and, server-side, its incident edges). */
export function buildDeleteMutations(nodeId: string): GraphMutation[] {
  return [{ kind: 'removeNode', nodeId }];
}

/** Disconnect one edge. */
export function buildDisconnectMutations(edgeId: string): GraphMutation[] {
  return [{ kind: 'disconnect', edgeId }];
}

/**
 * Toggle one artifact flag, carrying the other flag's current value through.
 *
 * `setApproval` always writes both fields, so toggling `deliverable` must restate the
 * existing `requiresApproval` (and vice versa) or it would reset the other switch to false.
 */
export function buildApprovalToggleMutations(
  node: ArtifactNode,
  field: 'requiresApproval' | 'deliverable',
  next: boolean,
): GraphMutation[] {
  return [
    {
      kind: 'setApproval',
      nodeId: node.id,
      requiresApproval:
        field === 'requiresApproval' ? next : (node.requiresApproval ?? false),
      deliverable: field === 'deliverable' ? next : (node.deliverable ?? false),
    },
  ];
}
