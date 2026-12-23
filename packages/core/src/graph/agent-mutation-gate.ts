import type { GraphIR } from '../contracts/graph.js';
import type { GraphMutation } from '../contracts/mutation.js';
import { isArtifactNode } from './topology.js';

/**
 * Shared pure gates applied to an *agent-originated* mutation batch.
 *
 * Issue #82 §2 requires the proposer and the apply path (`mutateDraft`) to make the SAME
 * decision about a batch, so "a clean preview" is exactly "a landable batch". These helpers
 * are the pieces both paths must share; extracting them here (rather than re-implementing in
 * `agent.ts` and `workbench-routes.ts`) is what removes the drift the review found (P1-5).
 */

/**
 * Reject a batch that removes a node and re-adds the very same id under the agent origin (P0-1).
 *
 * `stripAgentModelSlots` protects a `user_selected` slot by matching an `addStep`/`updateStep`
 * against the node it targets. A `removeNode(id)` followed by `addStep({id})` looks like a
 * brand-new node to that check, so `applyMutations` (which deletes the old node first) would
 * let the re-created node silently overwrite the operator's locked model — the exact #63
 * bypass. A single-step edit can never legitimately delete and re-create its own target, so
 * refusing the combination closes the hole at the source instead of trying to inherit a
 * binding a deleted node no longer owns.
 */
export function assertNoRemoveReaddSameNode(mutations: readonly GraphMutation[]): void {
  const removed = new Set<string>();
  for (const mutation of mutations) {
    if (mutation.kind === 'removeNode') removed.add(mutation.nodeId);
  }
  if (removed.size === 0) return;
  for (const mutation of mutations) {
    if (mutation.kind !== 'addStep') continue;
    if (removed.has(mutation.node.id)) {
      throw new Error(
        `不能同批删除并重建同一节点「${mutation.node.id}」（这会绕过手选模型保护）；请改用修改该节点的指令`,
      );
    }
  }
}

/**
 * Drop artifact-only verbs (`setApproval` / `setSourceInput`) that target a **step** node.
 *
 * `applyMutationsLenient` silently skips these (they can only persist on an artifact), which is
 * what the proposer's `checkProposal` runs — but `mutateDraft` applies with the strict
 * `applyMutations`, where they throw. A proposal carrying one therefore "previews clean" yet
 * fails to land. Filtering them out before both paths see the batch makes the two agree.
 *
 * A target that does not exist *yet* (e.g. an artifact added earlier in the same batch) is kept:
 * only a target that is unambiguously a non-artifact step is dropped, mirroring
 * `applyMutationsLenient`'s `isTargetKindMismatch`.
 */
export function dropArtifactOnlyMutationsOnSteps(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
): GraphMutation[] {
  const kinds = new Set(['setApproval', 'setSourceInput']);
  return mutations.filter((mutation) => {
    if (!kinds.has(mutation.kind)) return true;
    const target = graph.nodes.find((node) => node.id === (mutation as { nodeId: string }).nodeId);
    if (target === undefined) return true;
    return isArtifactNode(target);
  });
}
