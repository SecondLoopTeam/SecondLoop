import {
  compareDataTypes,
  isArtifactNode,
  isStepNode,
  type DataTypeSpec,
  type FieldKind,
  type GraphIR,
  type GraphMutation,
  type StepNode,
} from '@secondloop/core';

/**
 * Issue #83 §2: deterministic, zero-LLM field sync.
 *
 * When an edit only *adds* output fields to a step and the adjacent artifact simply has not
 * mirrored them yet, adding the same fields to the artifact is safe and instant. Anything that
 * looks like a removal, rename, media/cardinality change, or a downstream-dependency break is
 * left for the AI linkage path — never faked green here.
 *
 * The plan is computed against the graph *after* the user's batch was applied, from the
 * mutations that touched a step's outputs, and returned as additional `GraphMutation`s to fold
 * into the same batch (one undo).
 */

export interface DeterministicFieldSync {
  mutations: GraphMutation[];
  autoSynced: Array<{ artifactId: string; fields: string[] }>;
}

/** The fields `downstream` requires that `upstream` does not declare. */
function gapFields(upstream: DataTypeSpec, downstream: DataTypeSpec): string[] {
  const diagnostic = compareDataTypes(upstream, downstream).diagnostics.find(
    (entry) => entry.layer === 'fields',
  );
  return diagnostic?.missingFields ?? [];
}

/** The parent path of a canonical field key (`videos[].link` → `videos`; `title` → null). */
function parentFieldPath(raw: string): string | null {
  const trimmed = raw.trim();
  const lastDot = trimmed.lastIndexOf('.');
  const lastArray = trimmed.lastIndexOf('[]');
  const cutFromArray = lastArray === -1 ? -1 : lastArray + 2;
  const cut = Math.max(lastDot, cutFromArray);
  if (cut <= 0) return null;
  const parent = trimmed
    .slice(0, cut)
    .replace(/\[\]$/u, '')
    .replace(/\.$/u, '');
  return parent === '' ? null : parent;
}

/**
 * Whether a new field's parent path is already declared among the step's output fields.
 * A nested addition is only safe when it extends an existing structure (`videos[].link`
 * requires `videos` to already exist), never when it would fabricate a parent out of nothing.
 */
function parentAlreadyDeclared(declaredKeys: readonly string[], field: string): boolean {
  const parent = parentFieldPath(field);
  if (parent === null) return true;
  const p = parent.trim().toLowerCase();
  const self = field.trim().toLowerCase();
  return declaredKeys.some((key) => {
    const nk = key.trim().toLowerCase();
    if (nk === self) return false;
    return (
      nk === p ||
      nk.startsWith(`${p}.`) ||
      nk.startsWith(`${p}[]`) ||
      p.startsWith(`${nk}.`) ||
      p.startsWith(`${nk}[]`)
    );
  });
}

/** The step ids whose outputs a batch actually changed. */
function touchedStepIds(mutations: readonly GraphMutation[]): Set<string> {
  const ids = new Set<string>();
  for (const mutation of mutations) {
    if (mutation.kind === 'updateStep') {
      if (mutation.patch?.outputs !== undefined || mutation.patch?.variant !== undefined) {
        ids.add(mutation.nodeId);
      }
    } else if (mutation.kind === 'forkSkillVariant' && mutation.outputs !== undefined) {
      ids.add(mutation.nodeId);
    }
  }
  return ids;
}

interface StepPlan {
  stepMutation: GraphMutation | null;
  artifactMutations: GraphMutation[];
  synced: Array<{ artifactId: string; fields: string[] }>;
}

function planOneStep(step: StepNode, graph: GraphIR): StepPlan | null {
  const artifactMutations: GraphMutation[] = [];
  const synced: Array<{ artifactId: string; fields: string[] }> = [];
  let needsVariantRepair = false;
  let affected = false;

  for (const edge of graph.edges) {
    if (edge.source !== step.id || edge.direction !== 'step_to_artifact' || edge.kind !== 'data') {
      continue;
    }
    const artifact = graph.nodes.find((node) => node.id === edge.target);
    if (artifact === undefined || !isArtifactNode(artifact)) continue;
    const port = step.outputs.find((candidate) => candidate.slot === edge.slot);
    if (port === undefined) continue;

    // A media/cardinality change is a structural edit, not a field sync: hand it to linkage.
    if (port.dataType.media !== artifact.dataType.media) return null;
    if (port.dataType.cardinality !== artifact.dataType.cardinality) return null;

    // If the artifact declares a field the step output no longer does, the edit removed or
    // renamed something. Sync only ever adds, so this must not be auto-patched.
    if (gapFields(port.dataType, artifact.dataType).length > 0) return null;

    const missing = gapFields(artifact.dataType, port.dataType);
    if (missing.length === 0) continue;

    const outputFieldKeys = Object.keys(port.dataType.requiredFields ?? {});
    // Any nested field whose parent is not already declared would fabricate structure.
    if (missing.some((field) => !parentAlreadyDeclared(outputFieldKeys, field))) return null;

    const currentFields = artifact.dataType.requiredFields ?? {};
    const mergedFields: Record<string, FieldKind> = { ...currentFields };
    for (const field of missing) {
      mergedFields[field] = port.dataType.requiredFields?.[field] ?? 'string';
    }
    artifactMutations.push({
      kind: 'updateArtifactType',
      nodeId: artifact.id,
      dataType: { ...artifact.dataType, requiredFields: mergedFields },
    });
    synced.push({ artifactId: artifact.id, fields: [...missing] });
    affected = true;

    if (step.skillRef?.variant !== undefined) {
      const variantPort = step.skillRef.variant.outputs.find(
        (candidate) => candidate.slot === edge.slot,
      );
      const variantMissing =
        variantPort === undefined ? missing : gapFields(variantPort.dataType, port.dataType);
      if (variantMissing.length > 0) needsVariantRepair = true;
    }
  }

  if (!affected) return { stepMutation: null, artifactMutations: [], synced: [] };

  let stepMutation: GraphMutation | null = null;
  if (needsVariantRepair && step.skillRef?.variant !== undefined) {
    // Repair the variant's ports without touching its scripts: `scripts` is omitted so the
    // apply inherits the current map instead of clearing it (see mutations.ts).
    stepMutation = {
      kind: 'forkSkillVariant',
      nodeId: step.id,
      skillMarkdown: step.skillRef.variant.skillMarkdown,
      inputs: step.inputs,
      outputs: step.outputs,
    };
  }

  return { stepMutation, artifactMutations, synced };
}

export function planDeterministicFieldSyncDetailed(
  graphAfterApply: GraphIR,
  appliedMutations: readonly GraphMutation[],
): DeterministicFieldSync {
  const mutations: GraphMutation[] = [];
  const autoSynced: Array<{ artifactId: string; fields: string[] }> = [];
  for (const stepId of touchedStepIds(appliedMutations)) {
    const step = graphAfterApply.nodes.find((node) => node.id === stepId);
    if (step === undefined || !isStepNode(step)) continue;
    const plan = planOneStep(step, graphAfterApply);
    if (plan === null) continue;
    if (plan.stepMutation !== null) mutations.push(plan.stepMutation);
    mutations.push(...plan.artifactMutations);
    autoSynced.push(...plan.synced);
  }
  return { mutations, autoSynced };
}

/** Fold-in mutations for every safe, purely-additive field sync in this batch. */
export function planDeterministicFieldSync(
  graphAfterApply: GraphIR,
  appliedMutations: readonly GraphMutation[],
): GraphMutation[] {
  return planDeterministicFieldSyncDetailed(graphAfterApply, appliedMutations).mutations;
}
