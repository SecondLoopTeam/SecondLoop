import type {
  AgentMutateResponse,
  AgentScope,
  ArtifactPreviewResponse,
  BlackboardSnapshot,
  BlackboardSnapshotV2,
  BrowserProfileSummary,
  GraphMutation,
  MutateWorkbenchResponse,
  SecretRef,
  SkillSummary,
  UndoWorkbenchResponse,
  WorkbenchState,
} from '@secondloop/core';
import type { MediaKind } from '@secondloop/core';
import {
  MEDIA_MIME_TYPES,
  MutationError,
  applyMutations,
  canRun,
  mergeSharedSettings,
  normalizeBlackboard,
  validateGraph,
  validateTypes,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { and, asc, eq } from 'drizzle-orm';
import { artifacts } from '@secondloop/db/schema';
import { listSkills } from './skills.js';
import { proposeMutations } from './agent.js';
import { validateSetBlackboardShape } from './graph-mutation-contract.js';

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
  // Every read path normalises the snapshot to V2 so v1 drafts / templates / fixtures with
  // only `entries` + `assetUris` come back complete (params/assets/secretRefs populated).
  const blackboard = await reconcileSecretFilled(deps, normalizeBlackboard(draft.blackboard));
  return {
    graph: draft.graph,
    blackboard,
    positions: draft.positions,
    revision: draft.revision,
    canUndo: await deps.workbench.canUndo(deps.config.workspaceId, graphId),
    canRedo: await deps.workbench.canRedo(deps.config.workspaceId, graphId),
  };
}

/**
 * Align a normalised snapshot's secret pointers with the live vault (Issue #33 §1.4).
 *
 * A draft can carry a pointer whose vault row was deleted — most often after Undo resurrects a
 * `secretRefs` entry the operator had already deleted. `reveal` already degrades such a ref to
 * `{value:null}`; without this reconciliation the snapshot would keep claiming `filled:true`,
 * so `evaluatePreflight` would stay silent about the now-missing value. Here every pointer is
 * re-described and downgraded to `filled:false` when the vault has no live row. Hand-built
 * deps with no vault skip this, leaving the snapshot unchanged.
 */
export async function reconcileSecretFilled(
  deps: Dependencies,
  blackboard: BlackboardSnapshotV2,
): Promise<BlackboardSnapshotV2> {
  const vault = deps.secretVault;
  if (vault === undefined) return blackboard;
  const keys = Object.keys(blackboard.secretRefs);
  if (keys.length === 0) return blackboard;
  const secretRefs: Record<string, SecretRef> = { ...blackboard.secretRefs };
  let changed = false;
  for (const key of keys) {
    const ref = secretRefs[key];
    if (ref === undefined) continue;
    const description = await vault.describe(deps.config.workspaceId, ref.vaultId);
    const filled = description !== null && description.filled === true;
    if (ref.filled !== filled) {
      secretRefs[key] = { ...ref, filled };
      changed = true;
    }
  }
  return changed ? { ...blackboard, secretRefs } : blackboard;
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
  const baseBlackboard = normalizeBlackboard(draft.blackboard);
  const blackboard = applied.diff.blackboardChanged
    ? mergeBlackboard(baseBlackboard, params.mutations)
    : baseBlackboard;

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
    // The merged blackboard, not the pre-apply `draft.blackboard`: returning the old value
    // made the UI snap back to the stale state after a successful save.
    blackboard,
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
  // Undo can resurrect a pointer to a vault row deleted since: reconcile before returning so
  // the pre-flight and UI see `filled:false` (待填写) instead of a stale `filled:true`.
  const blackboard = await reconcileSecretFilled(deps, normalizeBlackboard(undone.restored.blackboard));

  return {
    revision: undone.revision,
    graph: undone.restored.graph,
    blackboard,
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
 * Fold a batch's `setBlackboard` payloads into the stored snapshot (Issue #33 V2).
 *
 * Later mutations win, and an omitted field keeps its previous value: a caller that only
 * means to add one entry must not have to resend the whole blackboard, and a caller that
 * clears one must be able to do so without dropping the rest. The merge itself is the pure
 * `mergeSharedSettings` fold, so a dry run and a real save compute byte-identical results.
 *
 * The `contentHash` is recomputed inside the fold (it is what the interpreter keys cache
 * identity on), and `version` is bumped once per applied `setBlackboard` so it is monotonic.
 * A sensitive value may never be written into `entries`: doing so is rejected rather than
 * silently stored, because `entries` lands in every draft / run / undo JSON.
 */
export function mergeBlackboard(
  current: BlackboardSnapshot | undefined,
  mutations: readonly GraphMutation[],
): BlackboardSnapshotV2 {
  const base = normalizeBlackboard(current);
  let board: BlackboardSnapshotV2 = base;
  let applied = 0;
  for (const mutation of mutations) {
    if (mutation.kind !== 'setBlackboard') continue;
    rejectSecretEntries(mutation, board);
    board = mergeSharedSettings(board, {
      entries: mutation.entries,
      assetUris: mutation.assetUris,
      params: mutation.params,
      assets: mutation.assets,
      assetSlots: mutation.assetSlots,
      removeKeys: mutation.removeKeys,
    });
    applied += 1;
  }
  if (applied === 0) return base;
  return { ...board, version: base.version + applied };
}

/**
 * Throw if a `setBlackboard` patch writes a value into `entries` under a key that is (or is
 * being declared) secret. The V2 contract keeps secret plaintext out of the snapshot; a value
 * belongs in the vault, referenced only by `secretRefs`.
 */
function rejectSecretEntries(mutation: GraphMutation, base: BlackboardSnapshotV2): void {
  if (mutation.kind !== 'setBlackboard' || mutation.entries === undefined) return;
  // The decision is the *merged* secret mark, not the pre-existing pointer: a param this same
  // batch explicitly downgrades to `secret:false` must be allowed to write its value into
  // `entries`, even though `base.secretRefs` still names the old pointer.
  const secretKeys = new Set<string>();
  for (const param of base.params) if (param.secret) secretKeys.add(param.key);
  for (const key of Object.keys(base.secretRefs)) secretKeys.add(key);
  for (const param of mutation.params ?? []) {
    if (param.secret) secretKeys.add(param.key);
    else secretKeys.delete(param.key);
  }
  for (const key of mutation.removeKeys ?? []) secretKeys.delete(key);
  for (const key of Object.keys(mutation.entries)) {
    if (!secretKeys.has(key)) continue;
    const value = mutation.entries[key];
    if (value !== undefined && value !== null && value !== '') {
      throw new MutationError(
        mutation,
        `敏感参数 "${key}" 的值不能写入 entries，请改用共享设定栏填写。`,
      );
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Result of validating a blackboard about to be persisted through `PUT /workbench`. */
export type BlackboardStoreValidation =
  | { ok: true; blackboard: BlackboardSnapshotV2 }
  | { ok: false; error: string };

/**
 * Validate a raw blackboard payload before it is stored by `PUT /workbench`.
 *
 * The `PUT /workbench` route lives in `routes.ts` (owned by another work package); this
 * function is exported so that route can reject a malformed / plaintext-leaking snapshot and
 * normalise what it does store instead of trusting the client's JSON. A v1 `{entries,
 * assetUris}` body is still accepted — it is normalised to V2 on the way in.
 */
export function validateBlackboardForStore(raw: unknown): BlackboardStoreValidation {
  if (!isPlainRecord(raw)) return { ok: false, error: 'blackboard 必须是 JSON 对象。' };

  if (raw.version !== undefined && !(typeof raw.version === 'number' && Number.isFinite(raw.version))) {
    return { ok: false, error: 'blackboard.version 必须是数字。' };
  }

  if (raw.assetUris !== undefined) {
    if (!isPlainRecord(raw.assetUris)) {
      return { ok: false, error: 'blackboard.assetUris 必须是 {名称: 存储键} 对象。' };
    }
    for (const [key, value] of Object.entries(raw.assetUris)) {
      if (typeof value !== 'string') {
        return { ok: false, error: `blackboard.assetUris["${key}"] 必须是字符串。` };
      }
    }
  }

  if (raw.secretRefs !== undefined) {
    if (!isPlainRecord(raw.secretRefs)) {
      return { ok: false, error: 'blackboard.secretRefs 必须是对象。' };
    }
    for (const [key, ref] of Object.entries(raw.secretRefs)) {
      if (!isPlainRecord(ref)) {
        return { ok: false, error: `blackboard.secretRefs["${key}"] 必须是对象。` };
      }
      if (typeof ref.vaultId !== 'string' || ref.vaultId === '') {
        return { ok: false, error: `blackboard.secretRefs["${key}"].vaultId 必须是非空字符串。` };
      }
      if (typeof ref.version !== 'number' || !Number.isFinite(ref.version)) {
        return { ok: false, error: `blackboard.secretRefs["${key}"].version 必须是数字。` };
      }
      if (typeof ref.filled !== 'boolean') {
        return { ok: false, error: `blackboard.secretRefs["${key}"].filled 必须是布尔值。` };
      }
    }
  }

  // entries/params/assets share their field rules with the model-facing `setBlackboard`
  // validator; pass the secret keys so a plaintext under a secret key is refused here too.
  const secretKeys = new Set<string>();
  if (Array.isArray(raw.params)) {
    for (const param of raw.params) {
      if (isPlainRecord(param) && param.secret === true && typeof param.key === 'string') {
        secretKeys.add(param.key);
      }
    }
  }
  if (isPlainRecord(raw.secretRefs)) {
    for (const key of Object.keys(raw.secretRefs)) secretKeys.add(key);
  }
  const shapeError = validateSetBlackboardShape(
    { entries: raw.entries, params: raw.params, assets: raw.assets },
    { secretKeys },
  );
  if (shapeError !== null) return { ok: false, error: shapeError };

  return { ok: true, blackboard: normalizeBlackboard(raw) };
}
