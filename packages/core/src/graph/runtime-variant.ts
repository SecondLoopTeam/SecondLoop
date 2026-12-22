import type { RuntimeVariantOverride, StepNode } from '../contracts/graph.js';
import {
  actualVariantHash,
  computeInputHash,
  stepSourceIdentity,
} from './input-hash.js';
import type { PlannedStep } from './plan.js';

/**
 * Runtime hot inheritance of the newest applied variant (Issue #52 stage B, strategy B).
 *
 * A queued item inherits the latest applied variant at the moment it starts, and the run's
 * frozen `graphSnapshot` is never rewritten. Two rules make that safe:
 *
 * - Only start-time state is consulted. An item already running locked its own variant when
 *   it left the queue, so nothing here can replace a live session.
 * - The variant body is folded into the item's `inputHash` through the same identity helpers
 *   the planner uses, so an inherited variant is a cache miss (independent cache key) rather
 *   than a silent reuse of the previous version's bytes.
 *
 * These are pure functions: the read of the override itself belongs to the host, which is why
 * the interpreter takes a resolver rather than a table.
 */

/** Replace a step's bound variant with the runtime-effective one, keeping everything else. */
export function nodeWithRuntimeVariant(
  node: StepNode,
  override: RuntimeVariantOverride,
): StepNode {
  const ref = node.skillRef;
  if (ref === undefined) return node;
  return { ...node, skillRef: { ...ref, variant: override.variant } };
}

/**
 * Re-hash one planned step against a node whose variant changed at start time.
 *
 * Every component except the execution identity and `actualVariantHash` comes from the plan,
 * which is what keeps an inherited variant hashing identically to a planner-produced plan of
 * the same node — the two paths must not disagree about a cache key.
 */
export function rehashPlannedStepForVariant(
  planned: PlannedStep,
  node: StepNode,
  params: {
    blackboardContentHash: string;
    revisionInstructions: readonly string[];
    /** The attempt this task runs as; folded only from attempt 2 (review P0-1). */
    attempt?: number;
  },
): PlannedStep {
  const inputHash = computeInputHash({
    upstreamArtifactHashes: planned.upstreamArtifacts.map((artifact) => artifact.inputHash),
    sourceIdentity: stepSourceIdentity(node),
    nodeConfig: planned.effectiveConfig,
    blackboardContentHash: params.blackboardContentHash,
    humanRevisionInstructions: params.revisionInstructions,
    loopIteration: planned.loopIteration,
    ...(planned.lineageId === undefined ? {} : { lineageId: planned.lineageId }),
    ...(planned.itemKey === undefined ? {} : { itemKey: planned.itemKey }),
    ...(params.attempt === undefined ? {} : { attempt: params.attempt }),
    actualVariantHash: actualVariantHash(node),
    modelBinding: node.models,
  });
  return { ...planned, node, inputHash };
}