import type { GraphIR } from '../contracts/graph.js';
import type { TypeDiagnostic } from '../contracts/mutation.js';
import { isArtifactNode, isStepNode } from './topology.js';

/**
 * Which side of a field-mismatch a diagnostic should focus, for the canvas.
 *
 * The type contract compares each edge locally: a `warning` on the `fields` layer is not a
 * property of "the edge" but of the *target that still needs syncing*. Deriving that focus
 * here — as a pure display-only projection — keeps `validateTypes`/`nodeTypeState` semantics
 * untouched while letting the canvas highlight one side instead of painting both cards the
 * same yellow ("一错双黄").
 *
 * Two directions, two owners:
 * - `step → artifact`: the step declares output fields the adjacent artifact has not mirrored,
 *   so the artifact is what the operator must sync → focus the **artifact**.
 * - `artifact → step`: the downstream step's input requires fields the upstream artifact does
 *   not declare → focus the **downstream step's input**.
 */
export interface FieldFocus {
  /** The node whose badge/notice should carry this diagnostic. */
  focusNodeId: string;
  focusKind: 'artifact' | 'step';
  /** The upstream step that is the source of truth for these fields. */
  upstreamStepId: string;
  upstreamLabel: string;
  downstreamNodeId: string;
  downstreamLabel: string;
  /** Every field still missing — never truncated, so the copy can name them all. */
  missingFields: string[];
}

/**
 * Derive the single focus for one `fields`-layer warning.
 *
 * Returns `null` for anything that is not a multi-field sync problem (other layers, hard
 * `incompatible` states, or a field warning that carries no `missingFields`, such as a
 * semantic-tag mismatch), so a caller can `map(...).filter(nonNull)` over `validateTypes`.
 */
export function fieldFocusForDiagnostic(
  graph: GraphIR,
  diagnostic: TypeDiagnostic,
): FieldFocus | null {
  if (diagnostic.layer !== 'fields' || diagnostic.state !== 'warning') return null;
  if (diagnostic.edgeId === null) return null;
  const missingFields = diagnostic.missingFields;
  if (missingFields === undefined || missingFields.length === 0) return null;

  const edge = graph.edges.find((candidate) => candidate.id === diagnostic.edgeId);
  if (edge === undefined) return null;
  const source = graph.nodes.find((node) => node.id === edge.source);
  const target = graph.nodes.find((node) => node.id === edge.target);
  if (source === undefined || target === undefined) return null;

  // step → artifact: upstream step declared the fields; the adjacent artifact has not synced.
  if (isStepNode(source) && isArtifactNode(target)) {
    return {
      focusNodeId: target.id,
      focusKind: 'artifact',
      upstreamStepId: source.id,
      upstreamLabel: source.label,
      downstreamNodeId: target.id,
      downstreamLabel: target.label,
      missingFields: [...missingFields],
    };
  }

  // artifact → step: the downstream step's input needs fields the artifact does not declare.
  if (isArtifactNode(source) && isStepNode(target)) {
    const producerEdge = graph.edges.find(
      (candidate) =>
        candidate.target === source.id &&
        candidate.direction === 'step_to_artifact' &&
        candidate.kind === 'data',
    );
    const producerNode =
      producerEdge === undefined
        ? undefined
        : graph.nodes.find((node) => node.id === producerEdge.source);
    const producerStep =
      producerNode !== undefined && isStepNode(producerNode) ? producerNode : undefined;
    return {
      focusNodeId: target.id,
      focusKind: 'step',
      // An entry artifact has no producing step; the artifact stands in as the upstream node.
      upstreamStepId: producerStep?.id ?? source.id,
      upstreamLabel: producerStep?.label ?? source.label,
      downstreamNodeId: target.id,
      downstreamLabel: target.label,
      missingFields: [...missingFields],
    };
  }

  return null;
}
