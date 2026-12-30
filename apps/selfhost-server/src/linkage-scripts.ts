import type {
  GraphIR,
  GraphMutation,
  ScriptsPatch,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';

/**
 * Issue #83 2A: filename-scoped script patches.
 *
 * A linkage edit changes a step's companion `scripts/` by *file*. Sending a whole scripts map
 * risks deleting an auxiliary script the model forgot to echo back. The UI therefore sends a
 * `{ upsert, delete }` patch per node and the server merges it onto the current variant's map,
 * so a file nobody mentions is preserved by construction.
 */
export type { ScriptsPatch } from '@secondloop/core';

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

/** Every variant-writing mutation for one node in the batch. */
function variantMutationsFor(
  mutations: readonly GraphMutation[],
  nodeId: string,
): GraphMutation[] {
  return mutations.filter(
    (mutation) =>
      (mutation.kind === 'forkSkillVariant' && mutation.nodeId === nodeId) ||
      (mutation.kind === 'updateStep' &&
        mutation.nodeId === nodeId &&
        mutation.patch?.variant !== undefined &&
        mutation.patch.variant !== null),
  );
}

function stepVariantScripts(node: StepNode): Record<string, string> {
  return node.skillRef?.variant?.scripts ?? {};
}

/**
 * Issue #83 P0-2: the latest explicit `updateStep` port patch for a node in the same batch.
 *
 * A script-only patch synthesizes a `forkSkillVariant` after the batch; if the batch also changed
 * this step's `inputs`/`outputs` via `updateStep`, the synthesized fork must carry the NEW ports or
 * `applyMutations` (which applies the fork afterwards) silently rolls the port edit back.
 */
function latestUpdateStepPorts(
  mutations: readonly GraphMutation[],
  nodeId: string,
): { inputs?: StepNode['inputs']; outputs?: StepNode['outputs'] } {
  let inputs: StepNode['inputs'] | undefined;
  let outputs: StepNode['outputs'] | undefined;
  for (const mutation of mutations) {
    if (mutation.kind !== 'updateStep' || mutation.nodeId !== nodeId) continue;
    if (mutation.patch?.inputs !== undefined) inputs = mutation.patch.inputs;
    if (mutation.patch?.outputs !== undefined) outputs = mutation.patch.outputs;
  }
  return { ...(inputs === undefined ? {} : { inputs }), ...(outputs === undefined ? {} : { outputs }) };
}

/**
 * Fold `scriptsPatches` into the batch's variant writes.
 *
 * - If the node already has a variant but the batch carries no variant write for it, a
 *   `forkSkillVariant` is synthesized from the current variant (preserving its skillMarkdown
 *   and ports), so a script-only edit does not force the caller to re-send the body.
 * - A node with more than one variant write in the same batch is ambiguous and refused.
 * - A batch that already carries explicit `scripts` for a node conflicts with a patch for it
 *   (two sources of truth) and is refused.
 */
export function applyScriptsPatches(
  mutations: readonly GraphMutation[],
  patches: readonly ScriptsPatch[] | undefined,
  graph: GraphIR,
): GraphMutation[] {
  // R3-P2-2: this early return is the explicit boundary. A direct `POST /workbench/mutations`
  // without `scriptsPatches` keeps the original contract — `updateStep.patch.variant` may replace
  // the variant wholesale (including scripts). The P0-1 safety net below only applies once a
  // script patch exists in the batch, and subtree linkage is covered upstream by
  // `foldExplicitScriptsIntoPatches`, so this is intentional, not an uncovered hole.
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
  const synthesized: GraphMutation[] = [];
  for (const [nodeId, patch] of byNode) {
    const node = nodes.get(nodeId);
    if (node === undefined || node.nodeType !== 'step') {
      throw new Error(`脚本补丁的目标节点不存在或不是步骤：${nodeId}`);
    }
    const variantMutations = variantMutationsFor(mutations, nodeId);
    if (variantMutations.length > 1) {
      throw new Error(`同一节点的 variant 在同一批被写入多次，无法安全合并脚本：${nodeId}`);
    }
    const mutation = variantMutations[0];
    if (mutation === undefined) {
      // No variant write in the batch: synthesize one from the current variant so a
      // script-only patch works without the caller re-sending skillMarkdown/ports.
      const variant = node.skillRef?.variant;
      if (variant === undefined) {
        throw new Error(
          `脚本补丁必须与同一批的 forkSkillVariant 或 updateStep.patch.variant 一起提交（或节点已有 variant）：${nodeId}`,
        );
      }
      const latestPorts = latestUpdateStepPorts(mutations, nodeId);
      synthesized.push({
        kind: 'forkSkillVariant',
        nodeId,
        skillMarkdown: variant.skillMarkdown,
        inputs: latestPorts.inputs ?? variant.inputs,
        outputs: latestPorts.outputs ?? variant.outputs,
        scripts: mergeScriptsPatch(stepVariantScripts(node), patch),
      });
      continue;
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
    resolvedByNode.set(nodeId, mergeScriptsPatch(stepVariantScripts(node), patch));
  }

  const attached = mutations.map((mutation) => {
    if (mutation.kind !== 'forkSkillVariant' && mutation.kind !== 'updateStep') return mutation;
    const merged = resolvedByNode.get(mutation.nodeId);
    if (merged === undefined) {
      // P0-1 safety net: an `updateStep.patch.variant` that omits scripts replaces the whole
      // variant and would clear the node's existing files. When this batch has any script
      // patches, preserve the current scripts unless this node has its own patch.
      if (
        mutation.kind === 'updateStep' &&
        mutation.patch?.variant !== undefined &&
        mutation.patch.variant !== null &&
        (mutation.patch.variant as { scripts?: unknown }).scripts === undefined
      ) {
        const node = nodes.get(mutation.nodeId);
        const existing = node === undefined || node.nodeType !== 'step' ? {} : stepVariantScripts(node);
        if (Object.keys(existing).length > 0) {
          return {
            ...mutation,
            patch: { ...mutation.patch, variant: { ...mutation.patch.variant, scripts: { ...existing } } },
          };
        }
      }
      return mutation;
    }
    if (mutation.kind === 'forkSkillVariant') {
      return { ...mutation, scripts: merged };
    }
    if (mutation.patch?.variant !== undefined && mutation.patch.variant !== null) {
      return { ...mutation, patch: { ...mutation.patch, variant: { ...mutation.patch.variant, scripts: merged } } };
    }
    return mutation;
  });
  return [...attached, ...synthesized];
}

/** One variant-touching mutation reduced to the package the static gate must evaluate. */
export interface VariantGateCandidate {
  nodeId: string;
  proposed: SkillVariantPackage;
  /** The node's current package, so Gate 2 can exempt values the script already had. */
  previousVariant?: SkillVariantPackage;
}

/**
 * Issue #83 2A: reduce every variant-touching mutation in a batch to the effective package the
 * static gate should evaluate. Mirrors exactly what `applyMutations` would write:
 * - `forkSkillVariant` inherits the current scripts when it omits them;
 * - `updateStep.patch.variant` replaces the package wholesale, so an omitted scripts map is `{}`.
 *
 * `scriptsPatches` must already be folded into `mutations` (via {@link applyScriptsPatches}).
 */
export function variantGateCandidates(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
): VariantGateCandidate[] {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const candidates: VariantGateCandidate[] = [];
  for (const mutation of mutations) {
    let nodeId: string;
    let proposed: SkillVariantPackage;
    if (mutation.kind === 'addStep') {
      const variant = mutation.node.skillRef?.variant;
      if (variant === undefined) continue;
      nodeId = mutation.node.id;
      proposed = { skillMarkdown: variant.skillMarkdown, scripts: variant.scripts ?? {} };
    } else if (mutation.kind === 'forkSkillVariant') {
      nodeId = mutation.nodeId;
      const node = nodes.get(nodeId);
      const previous =
        node !== undefined && node.nodeType === 'step' ? node.skillRef?.variant : undefined;
      proposed = {
        skillMarkdown: mutation.skillMarkdown,
        scripts: mutation.scripts ?? previous?.scripts ?? {},
      };
    } else if (
      mutation.kind === 'updateStep' &&
      mutation.patch?.variant !== undefined &&
      mutation.patch.variant !== null
    ) {
      nodeId = mutation.nodeId;
      proposed = {
        skillMarkdown: mutation.patch.variant.skillMarkdown,
        // A supplied variant replaces scripts wholesale; an omitted map clears them.
        scripts: mutation.patch.variant.scripts ?? {},
      };
    } else if (
      mutation.kind === 'promoteVariantToSkill' ||
      mutation.kind === 'exportLightToSkill'
    ) {
      // Issue #203: promotion/export writes the node's private variant (when present) to the
      // public `skills/` directory, so it must pass the same static gate as any other variant
      // write. A light step with no variant publishes its prompt only and has no scripts to gate.
      nodeId = mutation.nodeId;
      const node = nodes.get(nodeId);
      const variant =
        node !== undefined && node.nodeType === 'step' ? node.skillRef?.variant : undefined;
      if (variant === undefined) continue;
      proposed = {
        skillMarkdown: variant.skillMarkdown,
        scripts: variant.scripts ?? {},
      };
    } else {
      continue;
    }
    const node = nodes.get(nodeId);
    const previousVariant =
      node !== undefined && node.nodeType === 'step' ? node.skillRef?.variant : undefined;
    const previousPackage: SkillVariantPackage | undefined =
      previousVariant === undefined
        ? undefined
        : { skillMarkdown: previousVariant.skillMarkdown, scripts: previousVariant.scripts ?? {} };
    candidates.push({
      nodeId,
      proposed,
      ...(previousPackage === undefined ? {} : { previousVariant: previousPackage }),
    });
  }
  return candidates;
}
