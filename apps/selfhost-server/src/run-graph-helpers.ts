import { and, eq } from 'drizzle-orm';
import { parseSkillManifest } from '@secondloop/skill-runner';
import { affectedSubtree, type GraphIR, type RerunScope } from '@secondloop/core';
import { runs } from '@secondloop/db/schema';
import type { Dependencies } from './deps.js';
import { listSkills } from './skills.js';

/**
 * Issue #95 WP2 (review P2-8): rerun-graph helpers extracted from `routes.ts` so `routes.ts` and
 * `node-rerun.ts` can both use them without a circular import. These are pure graph/DB reads — they
 * never dispatch a run and never write a draft.
 */

/** Steps whose effective skill grants make the run resolve an image slot, and ones that read images. */
export interface SkillDerivedStepNeeds {
  imageStepIds: string[];
  visionStepIds: string[];
}

/** Tools that only make sense with a model that can actually see the page (drawer semantics). */
const VISION_ONLY_TOOLS: ReadonlySet<string> = new Set(['browser_screenshot', 'browser_click_at']);

/** Whether a variant's SKILL.md frontmatter declares `allowedTools` at a top level. */
function declaresAllowedTools(markdown: string): boolean {
  const lines = markdown.split(/\r?\n/u);
  if ((lines[0] ?? '').trim() !== '---') return false;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.trim() === '---') return false;
    if (!/^\s/u.test(line) && /^allowedTools\s*:/u.test(line)) return true;
  }
  return false;
}

/**
 * The `allowedTools` a draft-private variant's SKILL.md declares, or `undefined` when it declares
 * none / cannot be parsed — the caller then falls back to the base skill's grants, exactly as the
 * drawer's `variantAllowedTools` and the executor's manifest read do.
 */
function variantAllowedTools(markdown: string): readonly string[] | undefined {
  if (!declaresAllowedTools(markdown)) return undefined;
  try {
    return parseSkillManifest(markdown, 'SKILL.md').frontmatter.allowedTools;
  } catch {
    return undefined;
  }
}

/**
 * Derive the image/vision step sets the run gate and snapshot need, from the skills that actually
 * govern each step.
 *
 * `imageStepIds` = a skill step whose effective `allowedTools` (variant frontmatter first, else the
 * base SKILL.md) include `generate_image`. `visionStepIds` = a browser step or one whose tools need
 * a model that can see the page. Passing these keeps the server's hard gate, `validateModelOverrides`
 * and the frozen snapshot consistent with the frontend's `buildRunModelPreflightInput`.
 */
export async function deriveRunModelStepNeeds(
  skillsRoot: string | undefined,
  graph: GraphIR,
): Promise<SkillDerivedStepNeeds> {
  const skillSteps = graph.nodes.filter((node) => node.nodeType === 'step');
  if (skillSteps.length === 0) return { imageStepIds: [], visionStepIds: [] };
  const skills =
    typeof skillsRoot === 'string' && skillsRoot !== ''
      ? await listSkills(skillsRoot).catch(() => [])
      : [];
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const imageStepIds: string[] = [];
  const visionStepIds: string[] = [];
  for (const step of skillSteps) {
    if (step.kind !== 'skill') continue;
    const skillId = step.skillRef?.skillId;
    const base = skillId === undefined ? undefined : byName.get(skillId);
    const variantMarkdown = step.skillRef?.variant?.skillMarkdown;
    const tools =
      (variantMarkdown === undefined ? undefined : variantAllowedTools(variantMarkdown)) ??
      base?.allowedTools;
    if (tools !== undefined && tools.includes('generate_image')) imageStepIds.push(step.id);
    const needsVision =
      skillId === 'browser-agent' ||
      (tools !== undefined &&
        tools.some((tool) => VISION_ONLY_TOOLS.has(tool) || tool.startsWith('mcp__browser')));
    if (needsVision) visionStepIds.push(step.id);
  }
  return { imageStepIds, visionStepIds };
}

/**
 * The graph a single-node / downstream re-run starts from (Issue #68 D1).
 *
 * The source run's snapshot stays the base — upstream definitions and all artifact nodes and
 * edges are copied byte for byte — and only the target step (`scope: 'single'`) or the target
 * plus its downstream subtree (`scope: 'downstream'`) is replaced with the same-id step from
 * the current draft. `graph.version` is aligned with the draft revision so `runs.graph_version`
 * matches the frozen snapshot. When the draft's port shape for a replaced step no longer matches
 * the snapshot's edges, the rerun is refused before any run row is written.
 */
export async function resolveRerunGraph(
  deps: Dependencies,
  input: { sourceRunId: string; nodeId: string; scope: RerunScope },
):
  Promise<
    | {
        status: 'ok';
        graph: GraphIR;
        seedId: string;
        forceExecuteNodeIds: string[];
      }
    | { status: 'not_found' }
    | { status: 'unknown_node' }
    | { status: 'step_ports_changed'; message: string }
  > {
  const found = await deps.db
    .select()
    .from(runs)
    .where(and(eq(runs.id, input.sourceRunId), eq(runs.workspaceId, deps.config.workspaceId)))
    .limit(1);
  const row = found[0];
  if (row === undefined) return { status: 'not_found' };

  const snapshot = row.graphSnapshot as GraphIR;
  if (!snapshot.nodes.some((node) => node.id === input.nodeId)) {
    return { status: 'unknown_node' };
  }
  // Re-running a card is re-running its producer; clicking a step targets the step itself.
  const producer = snapshot.edges.find(
    (edge) => edge.target === input.nodeId && edge.direction === 'step_to_artifact',
  )?.source;
  const seedId = producer ?? input.nodeId;
  // An entry artifact (artifact id, not a step) has no step to force: keep the set empty so
  // the artifact id is never mistaken for a step id (P2-4).
  const seedNode = snapshot.nodes.find((node) => node.id === seedId);
  const forceExecuteNodeIds = seedNode?.nodeType === 'step' ? [seedId] : [];

  const draft =
    deps.workbench === undefined
      ? null
      : await deps.workbench.load(row.workspaceId, snapshot.graphId);
  if (draft === null) {
    return { status: 'ok', graph: snapshot, seedId, forceExecuteNodeIds };
  }

  const replaceIds = new Set<string>();
  if (input.scope === 'single') {
    const target = snapshot.nodes.find((node) => node.id === seedId);
    if (target?.nodeType === 'step') replaceIds.add(seedId);
  } else {
    for (const id of affectedSubtree(snapshot, [seedId])) {
      const node = snapshot.nodes.find((candidate) => candidate.id === id);
      if (node?.nodeType === 'step') replaceIds.add(id);
    }
  }

  const draftNodes = new Map(draft.graph.nodes.map((node) => [node.id, node]));
  // Issue #83 3A: same-id artifacts inside the seed closure take their `dataType` from the
  // current draft (fields/contract drift), while nodes and edges stay byte-identical. For a
  // single-step rerun only the seed's *direct* products may be touched; a downstream product
  // belongs to a step we are not re-running and must keep its snapshot bytes.
  const artifactReplaceIds = new Set<string>();
  if (input.scope === 'single') {
    for (const edge of snapshot.edges) {
      if (edge.source !== seedId || edge.direction !== 'step_to_artifact' || edge.kind !== 'data') {
        continue;
      }
      const node = snapshot.nodes.find((candidate) => candidate.id === edge.target);
      if (node?.nodeType === 'artifact') artifactReplaceIds.add(node.id);
    }
  } else {
    // Issue #83 P2-4: use the SAME reachability closure as `replaceIds` (the plan's
    // `affectedSubtree`), so in a loop graph a side-branch artifact reached via the loop back-edge
    // is refreshed alongside its step instead of silently keeping stale `dataType`.
    for (const id of affectedSubtree(snapshot, [seedId])) {
      const node = snapshot.nodes.find((candidate) => candidate.id === id);
      if (node?.nodeType === 'artifact') artifactReplaceIds.add(node.id);
    }
  }
  const samePorts = (
    left: readonly { slot: string; dataType: { media: string; cardinality: string } }[],
    right: readonly { slot: string; dataType: { media: string; cardinality: string } }[],
  ): boolean => {
    if (left.length !== right.length) return false;
    const rightBySlot = new Map(right.map((port) => [port.slot, port]));
    return left.every((port) => {
      const other = rightBySlot.get(port.slot);
      return (
        other !== undefined &&
        other.dataType.media === port.dataType.media &&
        other.dataType.cardinality === port.dataType.cardinality
      );
    });
  };
  let stepPortsChanged = false;
  // Issue #83 P2-4: an artifact inside the closure whose own media/cardinality drifted from the
  // snapshot cannot be patched field-by-field — the whole graph has to be re-run.
  let artifactTypeChanged = false;
  for (const id of artifactReplaceIds) {
    const node = snapshot.nodes.find((candidate) => candidate.id === id);
    const draftNode = draftNodes.get(id);
    if (node?.nodeType !== 'artifact' || draftNode === undefined || draftNode.nodeType !== 'artifact') {
      continue;
    }
    if (
      node.dataType.media !== draftNode.dataType.media ||
      node.dataType.cardinality !== draftNode.dataType.cardinality
    ) {
      artifactTypeChanged = true;
      break;
    }
  }
  const nodes = snapshot.nodes.map((node) => {
    if (node.nodeType === 'artifact') {
      if (!artifactReplaceIds.has(node.id)) return node;
      const draftNode = draftNodes.get(node.id);
      if (draftNode === undefined || draftNode.nodeType !== 'artifact') return node;
      return { ...node, dataType: draftNode.dataType };
    }
    if (node.nodeType !== 'step' || !replaceIds.has(node.id)) return node;
    const draftNode = draftNodes.get(node.id);
    if (draftNode === undefined || draftNode.nodeType !== 'step') return node;
    // The snapshot edges are frozen, so the replacement step's ports have to bind the same
    // slots the edges already name.
    if (!samePorts(node.inputs, draftNode.inputs) || !samePorts(node.outputs, draftNode.outputs)) {
      stepPortsChanged = true;
      return node;
    }
    return { ...draftNode, id: node.id, nodeType: 'step' as const };
  });
  if (stepPortsChanged || artifactTypeChanged) {
    return {
      status: 'step_ports_changed',
      message: artifactTypeChanged
        ? '产物类型已变化，请先保存并重跑整图'
        : '步骤端口已变化，请先保存并重跑整图',
    };
  }

  return {
    status: 'ok',
    graph: { ...snapshot, nodes, version: draft.revision },
    seedId,
    forceExecuteNodeIds,
  };
}

/**
 * The artifact nodes a rerun of `seedId` will overwrite.
 *
 * Re-running a step rewrites the artifacts it produces, and re-running an artifact
 * re-runs its producer — which rewrites that artifact. Both spellings have to clear the
 * manual row, or one of the two entry points would keep a stale edit alive.
 */
export function artifactsForSeed(graph: GraphIR, seedId: string): string[] {
  const produced = graph.edges
    .filter((edge) => edge.source === seedId && edge.direction === 'step_to_artifact')
    .map((edge) => edge.target);
  return produced.length > 0 ? produced : [seedId];
}
