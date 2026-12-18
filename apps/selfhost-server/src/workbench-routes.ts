import type {
  AgentMutateResponse,
  AgentScope,
  ArtifactPreviewResponse,
  BrowserProfileSummary,
  GraphMutation,
  MutateWorkbenchResponse,
  SkillSummary,
  UndoWorkbenchResponse,
  WorkbenchState,
} from '@secondloop/core';
import type { MediaKind } from '@secondloop/core';
import {
  MEDIA_MIME_TYPES,
  applyMutations,
  canRun,
  computeBlackboardContentHash,
  validateGraph,
  validateTypes,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { and, asc, eq } from 'drizzle-orm';
import { artifacts } from '@secondloop/db/schema';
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
  /**
   * Which kind of "did not move" this was.
   *
   * `nothing_to_undo` / `nothing_to_redo` are not conflicts at all: the caller held the
   * right revision and simply asked to move past the end of the stack in that direction.
   * All three still answer 409, but the body has to tell them apart or the client can only
   * ever say "reload", which fixes nothing when the cursor is already at the end.
   */
  readonly reason: 'revision_conflict' | 'nothing_to_undo' | 'nothing_to_redo';

  constructor(
    revision: number,
    reason: 'revision_conflict' | 'nothing_to_undo' | 'nothing_to_redo' = 'revision_conflict',
  ) {
    super(reason);
    this.name = 'RevisionConflict';
    this.revision = revision;
    this.reason = reason;
  }
}

export class DraftMissing extends Error {
  constructor() {
    super('no draft');
    this.name = 'DraftMissing';
  }
}

/**
 * Which workflow a request is about.
 *
 * An explicit `graphId` wins. Without one the answer is the workspace's most recently
 * updated workflow, which is what keeps an old bookmark to a bare `/workbench` pointing at
 * something real instead of 404ing after multi-workflow landed.
 */
export async function resolveGraphId(
  deps: Dependencies,
  requested: string | undefined,
): Promise<string | null> {
  if (requested !== undefined && requested !== '') return requested;
  const latest = await deps.workflows.latest(deps.config.workspaceId);
  return latest === null ? null : latest.graphId;
}

/**
 * Read the operator's real website-account connections for the model's context.
 *
 * Shared by every agent entry point (one-sentence build, streaming chat, the drawer's
 * one-shot mutate) so they all tell the model the same thing: which real profileKey a
 * browser step may bind. A missing store (hand-built deps in tests) or a listing failure
 * yields none rather than failing the caller — account context is a convenience.
 */
export async function readBrowserProfiles(deps: Dependencies): Promise<BrowserProfileSummary[]> {
  const store = deps.browserProfileStore;
  if (store === undefined) return [];
  try {
    return await store.listProfiles(deps.config.workspaceId, deps.config.actorId);
  } catch {
    return [];
  }
}

export async function loadDraft(
  deps: Dependencies,
  requestedGraphId?: string,
): Promise<WorkbenchState> {
  const graphId = await resolveGraphId(deps, requestedGraphId);
  if (graphId === null) throw new DraftMissing();
  const draft = await deps.workbench.load(deps.config.workspaceId, graphId);
  if (draft === null) throw new DraftMissing();
  return {
    graph: draft.graph,
    blackboard: draft.blackboard,
    positions: draft.positions,
    revision: draft.revision,
    canUndo: await deps.workbench.canUndo(deps.config.workspaceId, graphId),
    canRedo: await deps.workbench.canRedo(deps.config.workspaceId, graphId),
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
    graphId?: string;
  },
): Promise<MutateWorkbenchResponse> {
  const graphId = await resolveGraphId(deps, params.graphId);
  if (graphId === null) throw new DraftMissing();
  const draft = await deps.workbench.load(deps.config.workspaceId, graphId);
  if (draft === null) throw new DraftMissing();
  if (draft.revision !== params.baseRevision) throw new RevisionConflict(draft.revision);

  const applied = applyMutations(draft.graph, params.mutations);

  // `setBlackboard` is the one mutation whose payload lives outside the graph, so
  // `applyMutations` can only flag it (`diff.blackboardChanged`) and the values have to be
  // merged here. Leaving that to the caller's `draft.blackboard` made the mutation a no-op:
  // the operator's entries were accepted with a new revision and silently dropped, and the
  // next run read the old blackboard — a skill that reads `topic` from it answered
  // `{"error":"no topic"}` against a blackboard the UI said had one.
  const blackboard = applied.diff.blackboardChanged
    ? mergeBlackboard(draft.blackboard, params.mutations)
    : draft.blackboard;

  // Promotion and export write a skill package. They are part of the same batch so a
  // preview can show "this will create skill X" before anything touches disk.
  const promotions = params.mutations.filter(
    (mutation) => mutation.kind === 'promoteVariantToSkill' || mutation.kind === 'exportLightToSkill',
  );

  const diagnostics = validateTypes(applied.graph);
  const run = canRun(applied.graph);
  const graphIssues = validateGraph(applied.graph);
  const issues = graphIssues.map((issue) => issue.message);

  if (params.dryRun === true) {
    return {
      graph: applied.graph,
      blackboard,
      diff: applied.diff,
      diagnostics,
      issues,
      graphIssues,
      canUndo: await deps.workbench.canUndo(deps.config.workspaceId, graphId),
      // A preview is not an edit, so the redo cursor cannot have moved: reporting the
      // stored value keeps the button's state honest without a second round trip.
      canRedo: await deps.workbench.canRedo(deps.config.workspaceId, graphId),
    };
  }

  const saved = await deps.workbench.save({
    workspaceId: deps.config.workspaceId,
    graphId,
    graph: applied.graph,
    blackboard,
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
    graphIssues,
    canUndo: saved.canUndo,
    // A new edit deletes everything past the cursor, so this is false unless the batch
    // itself was a no-op save.
    canRedo: saved.canRedo,
  };
}

export async function undoDraft(
  deps: Dependencies,
  baseRevision: number,
  requestedGraphId?: string,
): Promise<UndoWorkbenchResponse> {
  const graphId = await resolveGraphId(deps, requestedGraphId);
  if (graphId === null) throw new DraftMissing();
  const before = await deps.workbench.load(deps.config.workspaceId, graphId);
  if (before === null) throw new DraftMissing();

  const undone = await deps.workbench.undo({
    workspaceId: deps.config.workspaceId,
    graphId,
    baseRevision,
  });
  if (!undone.ok || undone.restored === undefined) {
    throw new RevisionConflict(undone.revision, undone.reason);
  }

  // The restored state is a whole snapshot, so the diff is computed against what was on
  // screen rather than stored: the canvas needs to highlight what came *back*.
  const applied = applyMutations(undone.restored.graph, []);

  return {
    revision: undone.revision,
    graph: undone.restored.graph,
    blackboard: undone.restored.blackboard,
    diff: applied.diff,
    canUndo: undone.canUndo,
    canRedo: undone.canRedo,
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
  params: {
    scope: AgentScope;
    instruction: string;
    baseRevision: number;
    graphId?: string;
  },
): Promise<AgentMutateResponse> {
  const graphId = await resolveGraphId(deps, params.graphId);
  if (graphId === null) throw new DraftMissing();
  const draft = await deps.workbench.load(deps.config.workspaceId, graphId);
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
    // Without this the drawer's "bind the douyin test account" instruction ran against an
    // empty account context and the model could never pick a real profileKey.
    browserProfiles: await readBrowserProfiles(deps),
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

  /*
   * A list/bundle artifact is several stored objects that the run view aggregates by
   * `(runId, nodeId, origin, attempt)`. This single-row preview has to answer the same album
   * question, or opening the review modal on a multi-image product shows only the first
   * picture. Read every current-version sibling row in write order and map each to a signed
   * URL — the requested row's URL stays first so `url` still names the body the caller asked
   * for.
   */
  const siblings = await deps.db
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.runId, row.runId),
        eq(artifacts.nodeId, row.nodeId),
        eq(artifacts.origin, row.origin ?? 'run'),
        eq(artifacts.attempt, row.attempt),
      ),
    )
    .orderBy(asc(artifacts.createdAt))
    .catch(() => []);

  const mediaItems: { url: string; name?: string; mimeType?: string; sizeBytes?: number }[] = [];
  for (const sibling of siblings) {
    if (sibling.id === row.artifactId) continue;
    const siblingUrl = await deps.storage
      .getDownloadUrl(sibling.storageUri.slice('sl://local/'.length))
      .then((signed) => new URL(signed).pathname + new URL(signed).search)
      .catch(() => '');
    if (siblingUrl === '') continue;
    const siblingType = sibling.type as MediaKind;
    mediaItems.push({
      url: siblingUrl,
      name: sibling.storageUri.slice(sibling.storageUri.lastIndexOf('/') + 1),
      mimeType: MEDIA_MIME_TYPES[siblingType] ?? 'application/octet-stream',
      sizeBytes: sibling.sizeBytes,
    });
  }
  // The requested artifact is always the first album entry, whether or not siblings exist.
  const mediaUrls: string[] =
    url === ''
      ? mediaItems.map((item) => item.url)
      : [url, ...mediaItems.map((item) => item.url).filter((candidate) => candidate !== url)];
  const items =
    url === ''
      ? mediaItems
      : [
          {
            url,
            name: row.storageUri.slice(row.storageUri.lastIndexOf('/') + 1),
            mimeType: MEDIA_MIME_TYPES[row.type] ?? 'application/octet-stream',
            sizeBytes: row.sizeBytes,
          },
          ...mediaItems.filter((item) => item.url !== url),
        ];

  const base: ArtifactPreviewResponse = {
    artifactId: row.artifactId,
    media: row.type,
    url,
    sizeBytes: row.sizeBytes,
    // A single stored object is still a one-element media list: the album/`mediaUrls` field a
    // multi-file product uses is always present so the client has one shape to read. A richer
    // list (a bundle unpacked into images) can fill `items` without changing `url`.
    mediaUrls,
    ...(mediaUrls.length === 0 ? {} : { items }),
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

/**
 * Fold a batch's `setBlackboard` payloads into the stored snapshot.
 *
 * Later mutations win, and an omitted field keeps its previous value: a caller that only
 * means to add one entry must not have to resend the whole blackboard, and a caller that
 * clears one must be able to do so without dropping the rest. The content hash is
 * recomputed here because it is what the interpreter keys cache identity on — a stale hash
 * would let a step report a cache hit against a blackboard it never saw.
 */
function mergeBlackboard(
  current: WorkbenchState['blackboard'],
  mutations: readonly GraphMutation[],
): WorkbenchState['blackboard'] {
  let entries = { ...current.entries };
  let assetUris = { ...current.assetUris };
  for (const mutation of mutations) {
    if (mutation.kind !== 'setBlackboard') continue;
    if (mutation.entries !== undefined) entries = { ...entries, ...mutation.entries };
    if (mutation.assetUris !== undefined) assetUris = { ...assetUris, ...mutation.assetUris };
  }
  return {
    version: current.version,
    entries,
    assetUris,
    contentHash: computeBlackboardContentHash(entries, assetUris),
  };
}
