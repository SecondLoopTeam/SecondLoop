import type {
  AgentMutateResponse,
  AgentScope,
  ArtifactPreviewResponse,
  GraphMutation,
  MutateWorkbenchResponse,
  SkillSummary,
  UndoWorkbenchResponse,
  WorkbenchState,
} from '@secondloop/core';
import {
  applyMutations,
  canRun,
  validateGraph,
  validateTypes,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { listSkills } from './skills.js';
import { proposeMutations } from './agent.js';

/**
 * The draft-editing half of the control plane.
 *
 * Every edit lands through `applyMutations`, so a hand-drawn connection and an agent's
 * proposed batch go through one implementation of "what a legal change is". The HTTP layer
 * adds three things the pure function cannot know: the compare-and-set revision, the undo
 * push, and the promotion write that touches `skills/`.
 */

export interface MutationContext {
  deps: Dependencies;
}

export class RevisionConflict extends Error {
  readonly revision: number;

  constructor(revision: number) {
    super('revision_conflict');
    this.name = 'RevisionConflict';
    this.revision = revision;
  }
}

export class DraftMissing extends Error {
  constructor() {
    super('no draft');
    this.name = 'DraftMissing';
  }
}

export async function loadDraft(deps: Dependencies): Promise<WorkbenchState> {
  const draft = await deps.workbench.load(deps.config.workspaceId);
  if (draft === null) throw new DraftMissing();
  return {
    graph: draft.graph,
    blackboard: draft.blackboard,
    positions: draft.positions,
    revision: draft.revision,
    canUndo: await deps.workbench.canUndo(deps.config.workspaceId),
  };
}

/**
 * Apply a batch, optionally as a dry run.
 *
 * A dry run computes the same diff and the same diagnostics and then throws the result
 * away. It is deliberately the *same* code path: a preview that ran a cheaper
 * approximation would show the operator something the real apply does not do.
 */
export async function mutateDraft(
  deps: Dependencies,
  params: {
    mutations: GraphMutation[];
    baseRevision: number;
    dryRun?: boolean;
    label?: string;
  },
): Promise<MutateWorkbenchResponse> {
  const draft = await deps.workbench.load(deps.config.workspaceId);
  if (draft === null) throw new DraftMissing();
  if (draft.revision !== params.baseRevision) throw new RevisionConflict(draft.revision);

  const applied = applyMutations(draft.graph, params.mutations);

  // Promotion and export write a skill package. They are part of the same batch so a
  // preview can show "this will create skill X" before anything touches disk.
  const promotions = params.mutations.filter(
    (mutation) => mutation.kind === 'promoteVariantToSkill' || mutation.kind === 'exportLightToSkill',
  );

  const diagnostics = validateTypes(applied.graph);
  const run = canRun(applied.graph);
  const issues = validateGraph(applied.graph).map((issue) => issue.message);

  if (params.dryRun === true) {
    return {
      graph: applied.graph,
      blackboard: draft.blackboard,
      diff: applied.diff,
      diagnostics,
      issues,
      canUndo: await deps.workbench.canUndo(deps.config.workspaceId),
    };
  }

  const saved = await deps.workbench.save({
    workspaceId: deps.config.workspaceId,
    graph: applied.graph,
    blackboard: draft.blackboard,
    positions: draft.positions,
    baseRevision: params.baseRevision,
    pushUndo: true,
    undoLabel: params.label ?? 'edit',
  });
  if (!saved.ok) throw new RevisionConflict(saved.revision);

  // Only after the draft is durably saved: writing the skill package first would leave a
  // promoted skill on disk for a batch that then lost the CAS race and was never applied.
  for (const mutation of promotions) {
    if (mutation.kind !== 'promoteVariantToSkill' && mutation.kind !== 'exportLightToSkill') {
      continue;
    }
    await deps.writeSkillPackage(mutation.nodeId, mutation.targetSkillId, applied.graph);
  }

  return {
    revision: saved.revision,
    graph: applied.graph,
    blackboard: draft.blackboard,
    diff: applied.diff,
    diagnostics,
    issues,
    canUndo: saved.canUndo,
  };
}

export async function undoDraft(
  deps: Dependencies,
  baseRevision: number,
): Promise<UndoWorkbenchResponse> {
  const before = await deps.workbench.load(deps.config.workspaceId);
  if (before === null) throw new DraftMissing();

  const undone = await deps.workbench.undo({
    workspaceId: deps.config.workspaceId,
    baseRevision,
  });
  if (!undone.ok || undone.restored === undefined) throw new RevisionConflict(undone.revision);

  // The restored state is a whole snapshot, so the diff is computed against what was on
  // screen rather than stored: the canvas needs to highlight what came *back*.
  const applied = applyMutations(undone.restored.graph, []);

  return {
    revision: undone.revision,
    graph: undone.restored.graph,
    blackboard: undone.restored.blackboard,
    diff: applied.diff,
    canUndo: undone.canUndo,
  };
}

/**
 * Ask the workbench's own agent to propose a change.
 *
 * The response never contains a saved graph: it contains mutations the client previews and
 * then posts back to `/mutations`. Keeping the two apart is what makes "cancel" free and
 * what stops a model's proposal from being applied without the operator seeing it.
 */
export async function agentMutate(
  deps: Dependencies,
  params: { scope: AgentScope; instruction: string; baseRevision: number },
): Promise<AgentMutateResponse> {
  const draft = await deps.workbench.load(deps.config.workspaceId);
  if (draft === null) throw new DraftMissing();
  if (draft.revision !== params.baseRevision) throw new RevisionConflict(draft.revision);

  const skills = await listSkills(deps.config.skillsRoot);
  return await proposeMutations({
    llmGateway: deps.llmGateway,
    config: deps.config,
    graph: draft.graph,
    blackboard: draft.blackboard,
    skills,
    scope: params.scope,
    instruction: params.instruction,
  });
}

/**
 * The real content of one artifact, for the card's preview.
 *
 * Text-like bodies are decoded here rather than in the browser: the browser cannot read a
 * `sl://` URI, and handing it a signed URL for a 40KB markdown file only to have it fetch
 * and decode it is a round trip for nothing.
 */
export async function artifactPreview(
  deps: Dependencies,
  artifactId: string,
): Promise<ArtifactPreviewResponse | null> {
  const row = await deps.artifactById(artifactId);
  if (row === null) return null;

  const key = row.storageUri.slice('sl://local/'.length);
  const url = await deps.storage
    .getDownloadUrl(key)
    .then((signed) => new URL(signed).pathname + new URL(signed).search)
    .catch(() => '');

  const base: ArtifactPreviewResponse = {
    artifactId: row.artifactId,
    media: row.type,
    url,
    sizeBytes: row.sizeBytes,
  };

  if (row.type === 'image' || row.type === 'video' || row.type === 'audio' || row.type === 'bundle') {
    return base;
  }

  const bytes = await deps.storage.readObject(key);
  const text = Buffer.from(bytes).toString('utf8');
  if (row.type === 'json') {
    try {
      return { ...base, text, json: JSON.parse(text) as unknown };
    } catch {
      // A `json`-typed artifact whose body does not parse is still worth showing as text:
      // that is exactly the case an operator needs to see to fix the producing step.
      return { ...base, text };
    }
  }
  return { ...base, text };
}

/** The skill palette, with the declared contracts the step drawer renders. */
export async function skillPalette(deps: Dependencies): Promise<SkillSummary[]> {
  return await listSkills(deps.config.skillsRoot);
}
