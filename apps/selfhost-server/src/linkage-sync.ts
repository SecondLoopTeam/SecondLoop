import {
  isArtifactNode,
  isStepNode,
  type DataTypeSpec,
  type FieldKind,
  type GraphIR,
  type GraphMutation,
  type PortSpec,
  type StepNode,
} from '@secondloop/core';

/**
 * Issue #83 §2: deterministic, zero-LLM field sync — computed against the *before* and *after*
 * graphs so it can prove a change is a pure field addition before mirroring it onto an artifact.
 *
 * It only fires when every one of these holds:
 * - the step's effective output port is unchanged in media/cardinality and its `requiredFields`
 *   is a pure superset of the before set (no removal/rename, same `FieldKind` for shared keys);
 * - the artifact actually carries the same media/cardinality (never copy fields onto a mismatch);
 * - the step has no companion scripts, OR this batch actually changed their *content* (a caller
 *   that echoes the old scripts back unchanged would otherwise fake green — Spec §2);
 * - every added nested field's *exact* parent is already declared before or is itself added in
 *   this batch (no sibling-leaf self-endorsement, no cross-level matching);
 * - the artifact exists before and after.
 *
 * Field names are compared case-insensitively but written back with their ORIGINAL spelling, so
 * a `videos[].likeCount` never becomes `videos[].likecount`.
 *
 * Anything else falls through to the AI linkage path instead of being patched here.
 */

export interface DeterministicFieldSync {
  mutations: GraphMutation[];
  autoSynced: Array<{ artifactId: string; fields: string[] }>;
}

interface DeclaredField {
  rawKey: string;
  kind: FieldKind;
}

/** The ports a step actually runs with: its variant's when it has one, else its own. */
function effectiveOutputs(step: StepNode): PortSpec[] {
  return step.skillRef?.variant?.outputs ?? step.outputs;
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

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

/** Declared fields keyed by normalized name, each retaining its original spelling. */
function fieldKindMap(spec: DataTypeSpec): Map<string, DeclaredField> {
  const map = new Map<string, DeclaredField>();
  for (const [rawKey, kind] of Object.entries(spec.requiredFields ?? {})) {
    map.set(normalizeKey(rawKey), { rawKey, kind });
  }
  return map;
}

function scriptsEqual(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
}

function portsCanonical(ports: readonly PortSpec[]): string {
  return JSON.stringify(
    [...ports]
      .map((port) => ({
        slot: port.slot,
        media: port.dataType.media,
        cardinality: port.dataType.cardinality,
        requiredFields: port.dataType.requiredFields ?? {},
      }))
      .sort((left, right) => left.slot.localeCompare(right.slot)),
  );
}

/**
 * Whether a new field's parent is safe to add: the exact parent key must already be declared
 * in the *before* step output, or be one of this batch's own added keys. Only an exact parent
 * (`nk === p`) qualifies — a sibling leaf must not endorse the parent, and a top-level ancestor
 * must not stand in for a missing intermediate level.
 */
function parentAlreadyDeclared(
  beforeKeys: ReadonlySet<string>,
  addedKeys: ReadonlySet<string>,
  field: string,
): boolean {
  const parent = parentFieldPath(field);
  if (parent === null) return true;
  const p = normalizeKey(parent);
  return beforeKeys.has(p) || addedKeys.has(p);
}

/** The step ids whose output ports a batch actually changed. */
function touchedStepIds(mutations: readonly GraphMutation[]): Set<string> {
  const ids = new Set<string>();
  for (const mutation of mutations) {
    if (mutation.kind === 'updateStep') {
      if (mutation.patch?.outputs !== undefined || mutation.patch?.variant !== undefined) {
        ids.add(mutation.nodeId);
      }
    } else if (mutation.kind === 'forkSkillVariant') {
      // A fork with outputs changes ports; one with only scripts changes no field.
      if (mutation.outputs !== undefined) ids.add(mutation.nodeId);
    }
  }
  return ids;
}

interface StepPlan {
  artifactMutations: GraphMutation[];
  synced: Array<{ artifactId: string; fields: string[] }>;
}

function planOneStep(
  beforeStep: StepNode,
  afterStep: StepNode,
  beforeGraph: GraphIR,
  afterGraph: GraphIR,
): StepPlan | null {
  // Fake-green guard: a step that ships companion scripts must have their CONTENT changed in
  // this same batch. Comparing before/after (not merely "scripts key present") means a caller
  // that echoes the old map back unchanged does not count as rewriting them.
  const beforeScripts = beforeStep.skillRef?.variant?.scripts ?? {};
  const afterScripts = afterStep.skillRef?.variant?.scripts ?? {};
  const scriptCount = Object.keys(afterScripts).length;
  if (scriptCount > 0 && scriptsEqual(beforeScripts, afterScripts)) return null;

  const beforePorts = effectiveOutputs(beforeStep);
  const afterPorts = effectiveOutputs(afterStep);
  const artifactMutations: GraphMutation[] = [];
  const synced: Array<{ artifactId: string; fields: string[] }> = [];

  for (const edge of afterGraph.edges) {
    if (edge.source !== afterStep.id || edge.direction !== 'step_to_artifact' || edge.kind !== 'data') {
      continue;
    }
    const beforePort = beforePorts.find((port) => port.slot === edge.slot);
    const afterPort = afterPorts.find((port) => port.slot === edge.slot);
    // A port added or removed is a structural edit, not a field sync.
    if (beforePort === undefined || afterPort === undefined) return null;
    const bp = beforePort.dataType;
    const ap = afterPort.dataType;
    if (bp.media !== ap.media || bp.cardinality !== ap.cardinality) return null;

    const beforeKinds = fieldKindMap(bp);
    const afterKinds = fieldKindMap(ap);
    // Pure superset: nothing removed, and every shared key keeps its kind.
    for (const [key, before] of beforeKinds) {
      const after = afterKinds.get(key);
      if (after === undefined || after.kind !== before.kind) return null;
    }
    const added = [...afterKinds.entries()]
      .filter(([key]) => !beforeKinds.has(key))
      .map(([, field]) => field);
    if (added.length === 0) continue;

    const afterArtifact = afterGraph.nodes.find((node) => node.id === edge.target);
    const beforeArtifact = beforeGraph.nodes.find((node) => node.id === edge.target);
    if (afterArtifact === undefined || !isArtifactNode(afterArtifact)) return null;
    if (beforeArtifact === undefined || !isArtifactNode(beforeArtifact)) return null;
    // Do not copy fields onto a product whose own media/cardinality already disagrees with the
    // step output port — that mismatch is a structural problem, not a missing declaration.
    if (ap.media !== afterArtifact.dataType.media || ap.cardinality !== afterArtifact.dataType.cardinality) {
      return null;
    }

    const beforeKeys = new Set(Object.keys(beforePort.dataType.requiredFields ?? {}).map(normalizeKey));
    const addedKeys = new Set(added.map((field) => normalizeKey(field.rawKey)));
    const alreadyDeclared = new Set(
      Object.keys(afterArtifact.dataType.requiredFields ?? {}).map(normalizeKey),
    );

    const toAdd = added.filter((field) => !alreadyDeclared.has(normalizeKey(field.rawKey)));
    if (toAdd.length === 0) continue;
    // Every nested addition needs its exact parent declared before or added in this batch.
    if (toAdd.some((field) => !parentAlreadyDeclared(beforeKeys, addedKeys, field.rawKey))) return null;

    const mergedFields: Record<string, FieldKind> = {
      ...(afterArtifact.dataType.requiredFields ?? {}),
    };
    // Write back the ORIGINAL key spelling, not the normalized comparison key.
    for (const field of toAdd) mergedFields[field.rawKey] = field.kind;

    artifactMutations.push({
      kind: 'updateArtifactType',
      nodeId: afterArtifact.id,
      dataType: { ...afterArtifact.dataType, requiredFields: mergedFields },
    });
    synced.push({ artifactId: afterArtifact.id, fields: toAdd.map((field) => field.rawKey) });
  }

  if (artifactMutations.length === 0) return null;
  return { artifactMutations, synced };
}

export function planDeterministicFieldSyncDetailed(
  beforeGraph: GraphIR,
  afterGraph: GraphIR,
  appliedMutations: readonly GraphMutation[],
): DeterministicFieldSync {
  const mutations: GraphMutation[] = [];
  const autoSynced: Array<{ artifactId: string; fields: string[] }> = [];
  const beforeById = new Map(beforeGraph.nodes.map((node) => [node.id, node]));
  for (const stepId of touchedStepIds(appliedMutations)) {
    const beforeStep = beforeById.get(stepId);
    const afterStep = afterGraph.nodes.find((node) => node.id === stepId);
    if (beforeStep === undefined || afterStep === undefined) continue;
    if (!isStepNode(beforeStep) || !isStepNode(afterStep)) continue;
    const plan = planOneStep(beforeStep, afterStep, beforeGraph, afterGraph);
    if (plan === null) continue;
    mutations.push(...plan.artifactMutations);
    autoSynced.push(...plan.synced);
  }
  return { mutations, autoSynced };
}

/** Fold-in mutations for every safe, purely-additive field sync in this batch. */
export function planDeterministicFieldSync(
  beforeGraph: GraphIR,
  afterGraph: GraphIR,
  appliedMutations: readonly GraphMutation[],
): GraphMutation[] {
  return planDeterministicFieldSyncDetailed(beforeGraph, afterGraph, appliedMutations).mutations;
}

/**
 * Issue #83 P2-3: an `updateStep.patch.variant` that does not also pass `patch.outputs` leaves
 * `step.outputs` on the old value while the variant carries the new ports — a drift the canvas
 * and runtime would disagree on. Emit a same-batch `updateStep.patch.outputs` equal to the
 * step's effective (variant) ports so the two stay identical.
 */
export function planStepOutputSync(
  afterGraph: GraphIR,
  appliedMutations: readonly GraphMutation[],
): GraphMutation[] {
  const corrections: GraphMutation[] = [];
  for (const mutation of appliedMutations) {
    if (
      mutation.kind !== 'updateStep' ||
      mutation.patch?.variant === undefined ||
      mutation.patch.variant === null ||
      mutation.patch.outputs !== undefined
    ) {
      continue;
    }
    const afterStep = afterGraph.nodes.find((node) => node.id === mutation.nodeId);
    if (afterStep === undefined || !isStepNode(afterStep)) continue;
    const effective = effectiveOutputs(afterStep);
    if (portsCanonical(afterStep.outputs) !== portsCanonical(effective)) {
      corrections.push({ kind: 'updateStep', nodeId: mutation.nodeId, patch: { outputs: effective } });
    }
  }
  return corrections;
}
