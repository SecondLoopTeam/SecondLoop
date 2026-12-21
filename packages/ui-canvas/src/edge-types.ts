import type { DataTypeSpec, TypeDiagnostic, TypeMatchState } from '@secondloop/core';
import { compareDataTypes, elementTypeOf } from '@secondloop/core';

/**
 * Edge type checking, aligned with core `validateTypes`.
 *
 * The server is the authority on whether an edge is legal, and it checks an
 * `element`-fanout edge against the *element* type of both sides, so a `list` producer
 * feeding a `single` consumer lines up item by item. The canvas must use that same rule:
 * before this it compared cardinalities strictly and painted every per-item edge 「格式不匹配」
 * even though the server accepted it. Keeping one helper here means the canvas and the core
 * cannot drift into two different answers for the same wire.
 */

export type EffectiveFanout = 'element' | 'whole';

/**
 * Whether a connection between this artifact and this port is a per-item (element) wire.
 *
 * Mirrors core `resolveConnectFanout`: it is an element wire only when the upstream side is
 * a `list` and the downstream side is a `single`. `artifactIsSource` says which side the
 * artifact sits on, so the same rule covers both `artifact -> step` and `step -> artifact`.
 */
export function elementFanoutFor(
  artifactType: DataTypeSpec,
  portType: DataTypeSpec,
  artifactIsSource: boolean,
): EffectiveFanout {
  const upstream = artifactIsSource ? artifactType : portType;
  const downstream = artifactIsSource ? portType : artifactType;
  return upstream.cardinality === 'list' && downstream.cardinality === 'single'
    ? 'element'
    : 'whole';
}

/**
 * Compare an artifact type with a step port type, honouring the edge's fan-out.
 *
 * `element` runs the two-layer check on `elementTypeOf` of both sides (the server's rule),
 * so `list -> single` is valid when the element types agree. `whole` (and an omitted
 * fan-out) keeps the strict cardinality comparison. The argument order matches core:
 * the artifact is always the first argument.
 */
export function compareEdgeTypes(
  artifactType: DataTypeSpec,
  portType: DataTypeSpec,
  fanout: EffectiveFanout | undefined,
): { state: TypeMatchState; diagnostics: TypeDiagnostic[] } {
  return fanout === 'element'
    ? compareDataTypes(elementTypeOf(artifactType), elementTypeOf(portType))
    : compareDataTypes(artifactType, portType);
}
