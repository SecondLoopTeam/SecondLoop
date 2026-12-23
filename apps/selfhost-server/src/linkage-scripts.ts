import type { GraphIR, GraphMutation, StepNode } from '@secondloop/core';

/**
 * Issue #83 2A: filename-scoped script patches.
 *
 * A linkage edit changes a step's companion `scripts/` by *file*. Sending a whole scripts map
 * risks deleting an auxiliary script the model forgot to echo back. The UI therefore sends a
 * `{ upsert, delete }` patch per node and the server merges it onto the current variant's map,
 * so a file nobody mentions is preserved by construction.
 */
export interface ScriptsPatch {
  nodeId: string;
  /** Files to create or overwrite, keyed by filename. */
  upsert?: Record<string, string>;
  /** Filenames to remove explicitly. */
  delete?: string[];
}

/**
 * Merge one filename patch onto a current scripts map.
 *
 * Explicit deletes run first, then upserts, so a name that appears in both ends up present
 * with the new source (an upsert is a stronger statement than a delete).
 */
export function mergeScriptsPatch(
  current: Record<string, string>,
  patch: Pick<ScriptsPatch, 'upsert' | 'delete'>,
): Record<string, string> {
  const merged: Record<string, string> = { ...current };
  if (patch.delete !== undefined) {
    for (const name of patch.delete) delete merged[name];
  }
  if (patch.upsert !== undefined) {
    for (const [name, source] of Object.entries(patch.upsert)) merged[name] = source;
  }
  return merged;
}

/** The variant-writing mutation for one node, or `undefined` when the batch carries none. */
function variantMutationFor(
  mutations: readonly GraphMutation[],
  nodeId: string,
): GraphMutation | undefined {
  return mutations.find(
    (mutation) =>
      (mutation.kind === 'forkSkillVariant' && mutation.nodeId === nodeId) ||
      (mutation.kind === 'updateStep' &&
        mutation.nodeId === nodeId &&
        mutation.patch?.variant !== undefined &&
        mutation.patch.variant !== null),
  );
}

/**
 * Fold `scriptsPatches` into the batch's `forkSkillVariant` / `updateStep.patch.variant`
 * mutations, after merging each patch onto the node's current variant scripts.
 *
 * A patch must have a matching variant-writing mutation in the same batch — the scripts only
 * exist inside a variant. A batch that already carries explicit `scripts` for that node
 * conflicts with a `scriptsPatch` for it (two sources of truth) and is refused.
 */
export function applyScriptsPatches(
  mutations: readonly GraphMutation[],
  patches: readonly ScriptsPatch[] | undefined,
  graph: GraphIR,
): GraphMutation[] {
  if (patches === undefined || patches.length === 0) return [...mutations];

  const byNode = new Map<string, ScriptsPatch>();
  for (const patch of patches) {
    if (byNode.has(patch.nodeId)) {
      throw new Error(`脚本补丁同一节点重复提交：${patch.nodeId}`);
    }
    byNode.set(patch.nodeId, patch);
  }

  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const resolvedByNode = new Map<string, Record<string, string>>();
  for (const [nodeId, patch] of byNode) {
    const node = nodes.get(nodeId);
    if (node === undefined || node.nodeType !== 'step') {
      throw new Error(`脚本补丁的目标节点不存在或不是步骤：${nodeId}`);
    }
    const mutation = variantMutationFor(mutations, nodeId);
    if (mutation === undefined) {
      throw new Error(
        `脚本补丁必须与同一批的 forkSkillVariant 或 updateStep.patch.variant 一起提交：${nodeId}`,
      );
    }
    const alreadyHasScripts =
      mutation.kind === 'forkSkillVariant'
        ? mutation.scripts !== undefined
        : mutation.kind === 'updateStep'
          ? (mutation.patch?.variant as { scripts?: unknown } | null | undefined)?.scripts !== undefined
          : false;
    if (alreadyHasScripts) {
      throw new Error(`脚本补丁与 mutations 冲突：节点「${nodeId}」同一批已显式携带 scripts。`);
    }
    const currentScripts = stepVariantScripts(node);
    resolvedByNode.set(nodeId, mergeScriptsPatch(currentScripts, patch));
  }

  return mutations.map((mutation) => {
    if (mutation.kind !== 'forkSkillVariant' && mutation.kind !== 'updateStep') return mutation;
    const merged = resolvedByNode.get(mutation.nodeId);
    if (merged === undefined) return mutation;
    if (mutation.kind === 'forkSkillVariant') {
      return { ...mutation, scripts: merged };
    }
    if (mutation.patch?.variant !== undefined && mutation.patch.variant !== null) {
      return { ...mutation, patch: { ...mutation.patch, variant: { ...mutation.patch.variant, scripts: merged } } };
    }
    return mutation;
  });
}

function stepVariantScripts(node: StepNode): Record<string, string> {
  return node.skillRef?.variant?.scripts ?? {};
}
