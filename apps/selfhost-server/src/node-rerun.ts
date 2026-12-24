import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { GraphIR, RerunScope, WorkbenchState } from '@secondloop/core';
import { artifacts as artifactsTable, runs } from '@secondloop/db/schema';
import type { Dependencies } from './deps.js';
import { artifactsForSeed, deriveRunModelStepNeeds, resolveRerunGraph } from './run-graph-helpers.js';

/**
 * Issue #95 WP2: the single-node rerun trigger, extracted verbatim from the
 * `POST /runs/:runId/nodes/:nodeId/rerun` route so the atomic skill-fix apply path can reuse
 * exactly the same behaviour (no second copy to drift).
 *
 * Given the failed source run and a target node, it resolves the *current draft* definition of
 * the seed step (rejecting a port-shape change), clears the superseded manual artifact rows,
 * and dispatches a fresh run scoped to that one step with the step forced to re-execute. The
 * route wraps this and maps the typed errors to its historical HTTP responses.
 */

export class NodeRerunError extends Error {
  constructor(
    readonly httpStatus: 404 | 400,
    readonly code: 'not_found' | 'unknown_node' | 'step_ports_changed',
    message: string,
  ) {
    super(message);
    this.name = 'NodeRerunError';
  }
}

export interface TriggerNodeRerunParams {
  sourceRunId: string;
  nodeId: string;
  scope: RerunScope;
  /** Blank/whitespace is treated as "no steer" (never folded into the input hash). */
  revisionInstruction?: string;
}

export interface TriggerNodeRerunResult {
  runId: string;
  status: 'queued';
}

/** Resolve + dispatch one node rerun. Never writes a draft row. */
export async function triggerNodeRerun(
  deps: Dependencies,
  params: TriggerNodeRerunParams,
): Promise<TriggerNodeRerunResult> {
  const { sourceRunId: runId, nodeId, scope } = params;

  const found = await deps.db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
    .limit(1);
  const row = found[0];
  if (row === undefined) throw new NodeRerunError(404, 'not_found', '运行不存在');

  const graph = row.graphSnapshot as GraphIR;
  if (!graph.nodes.some((node) => node.id === nodeId)) {
    throw new NodeRerunError(404, 'unknown_node', '该运行里没有此节点');
  }

  const nextRunId = randomUUID();

  if (scope !== 'single' && scope !== 'downstream') {
    // Callers validate this already; kept as a defensive guard so the helper cannot be misused.
    throw new NodeRerunError(400, 'step_ports_changed', 'scope 必须是 single 或 downstream');
  }
  const revisionInstruction =
    typeof params.revisionInstruction === 'string' && params.revisionInstruction.trim() !== ''
      ? params.revisionInstruction.trim()
      : undefined;

  const resolved = await resolveRerunGraph(deps, { sourceRunId: runId, nodeId, scope });
  if (resolved.status === 'not_found') throw new NodeRerunError(404, 'not_found', '运行不存在');
  if (resolved.status === 'unknown_node') throw new NodeRerunError(404, 'unknown_node', '该运行里没有此节点');
  if (resolved.status === 'step_ports_changed') {
    throw new NodeRerunError(400, 'step_ports_changed', resolved.message);
  }
  const rerunGraph = resolved.graph;

  // Delete the superseded manual artifact row for the artifacts this seed rewrites — leaving it
  // would make the fresh AI row lose the selection rule to a stale edit (see the route comment).
  await deps.db
    .delete(artifactsTable)
    .where(
      and(
        eq(artifactsTable.runId, runId),
        inArray(artifactsTable.nodeId, artifactsForSeed(rerunGraph, resolved.seedId)),
        eq(artifactsTable.origin, 'manual'),
      ),
    );

  const stepNeeds = await deriveRunModelStepNeeds(deps.config.skillsRoot, graph);

  await deps.durableRunner.runner.triggerRun({
    runId: nextRunId,
    graphSnapshot: rerunGraph,
    blackboardSnapshot: row.blackboardSnapshot as WorkbenchState['blackboard'],
    startNodeIds: [resolved.seedId],
    scope,
    baseRunId: runId,
    forceExecuteNodeIds: resolved.forceExecuteNodeIds,
    ...(stepNeeds.imageStepIds.length === 0 ? {} : { imageStepIds: stepNeeds.imageStepIds }),
    ...(revisionInstruction === undefined ? {} : { revisionInstruction }),
  });

  return { runId: nextRunId, status: 'queued' };
}
