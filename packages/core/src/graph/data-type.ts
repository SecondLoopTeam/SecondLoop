import type { DataTypeSpec, MediaKind } from '../contracts/graph.js';
import type { TypeDiagnostic, TypeMatchState } from '../contracts/mutation.js';

/**
 * The two-layer type contract, as a pure comparison.
 *
 * Layer 1 decides whether two types may be wired at all; layer 2 decides whether the wire
 * will actually carry what the consumer needs. The split is not cosmetic — it is what
 * lets a `json` artifact that simply forgot to declare `coverPrompt` be a *warning* the
 * operator can override, while an `image` artifact fed into a `markdown` port is a hard
 * refusal. Collapsing the two would either block work that would have succeeded or
 * silently run a step against an input it cannot read.
 */

/** Media kinds are compared as identity: there is no lossy conversion between them. */
export function mediaMatches(upstream: MediaKind, downstream: MediaKind): boolean {
  return upstream === downstream;
}

/**
 * The type of one element of a list-typed spec (Issue #52 stage B).
 *
 * For an `element`-fanout edge the wire is not "a list" but "one element at a time", so the
 * two-layer comparison must run on the element, not on the whole list. When the spec declares
 * `elementType` that is authoritative; otherwise the element is the spec's own carrier and
 * field contract with `cardinality` narrowed to `single` — which is what makes a `list`
 * producer and a `single` consumer line up instead of failing on cardinality.
 */
export function elementTypeOf(spec: DataTypeSpec): DataTypeSpec {
  if (spec.elementType !== undefined) {
    return { ...spec.elementType, cardinality: 'single' };
  }
  return {
    media: spec.media,
    cardinality: 'single',
    ...(spec.semanticTag === undefined ? {} : { semanticTag: spec.semanticTag }),
    ...(spec.requiredFields === undefined ? {} : { requiredFields: spec.requiredFields }),
    ...(spec.mediaConstraints === undefined ? {} : { mediaConstraints: spec.mediaConstraints }),
  };
}

/**
 * `list` satisfies `single` only when the consumer explicitly accepts a list, which it
 * does not declare separately — so cardinality is identity too.
 *
 * The one exception is a `list` producer feeding a `list` consumer, which is the ordinary
 * case; a `single` producer can never satisfy a `list` consumer, because fan-in may have
 * zero members and the consumer would have to invent an element.
 */
export function cardinalityMatches(
  upstream: DataTypeSpec['cardinality'],
  downstream: DataTypeSpec['cardinality'],
): boolean {
  return upstream === downstream;
}

/**
 * Compare one producer type against one consumer type.
 *
 * Returns `valid`, `warning` or `incompatible` plus the diagnostics that explain it. A
 * connection is only ever as good as its worst layer: one incompatible field outranks any
 * number of satisfied ones.
 */
export function compareDataTypes(
  upstream: DataTypeSpec,
  downstream: DataTypeSpec,
): { state: TypeMatchState; diagnostics: TypeDiagnostic[] } {
  const diagnostics: TypeDiagnostic[] = [];

  if (!mediaMatches(upstream.media, downstream.media)) {
    diagnostics.push({
      edgeId: null,
      state: 'incompatible',
      layer: 'media',
      message: `${upstream.media} 产物无法被接受 ${downstream.media} 的端口读取`,
    });
    // Cardinality is meaningless once the carrier is wrong, and reporting both would
    // suggest two independent repairs where only one exists.
    return { state: 'incompatible', diagnostics };
  }

  if (!cardinalityMatches(upstream.cardinality, downstream.cardinality)) {
    diagnostics.push({
      edgeId: null,
      state: 'incompatible',
      layer: 'cardinality',
      message:
        upstream.cardinality === 'single'
          ? '单个产物无法填入需要列表的端口'
          : '产物列表无法填入只接受单个产物的端口',
    });
    return { state: 'incompatible', diagnostics };
  }

  // Layer 2. Every finding here is a warning: the producer may well emit the field even
  // though its declared type does not name it, and the operator is allowed to know that.
  const missingFields: string[] = [];
  for (const field of Object.keys(downstream.requiredFields ?? {})) {
    if ((upstream.requiredFields ?? {})[field] === undefined) missingFields.push(field);
  }
  if (missingFields.length > 0) {
    diagnostics.push({
      edgeId: null,
      state: 'warning',
      layer: 'fields',
      message: `上游 ${upstream.media} 未声明 ${missingFields.join('、')}，本端口需要这些字段`,
      missingFields,
    });
  }

  const requiredAspect = downstream.mediaConstraints?.aspectRatio;
  if (requiredAspect !== undefined && upstream.mediaConstraints?.aspectRatio !== requiredAspect) {
    diagnostics.push({
      edgeId: null,
      state: 'warning',
      layer: 'media_constraints',
      message: `本端口要求 ${requiredAspect} 画幅，上游声明的是 ${upstream.mediaConstraints?.aspectRatio ?? '未声明'}`,
    });
  }

  const requiredMimeTypes = downstream.mediaConstraints?.mimeTypes;
  if (requiredMimeTypes !== undefined && requiredMimeTypes.length > 0) {
    const declared = upstream.mediaConstraints?.mimeTypes ?? [];
    const unsupported = requiredMimeTypes.filter((mime) => !declared.includes(mime));
    if (unsupported.length > 0) {
      diagnostics.push({
        edgeId: null,
        state: 'warning',
        layer: 'media_constraints',
        message: `上游未声明 ${unsupported.join('、')}`,
      });
    }
  }

  // A declared semantic tag that the producer contradicts is a warning for the same
  // reason a missing field is: the tag is a claim about structure, not structure itself.
  if (
    upstream.semanticTag !== undefined &&
    downstream.semanticTag !== undefined &&
    upstream.semanticTag !== downstream.semanticTag
  ) {
    diagnostics.push({
      edgeId: null,
      state: 'warning',
      layer: 'fields',
      message: `upstream is tagged "${upstream.semanticTag}" but this port expects "${downstream.semanticTag}"`,
    });
  }

  return { state: diagnostics.length > 0 ? 'warning' : 'valid', diagnostics };
}

/** The worst state in a set, so a node or an edge can report one headline. */
export function worstState(states: readonly TypeMatchState[]): TypeMatchState {
  if (states.includes('incompatible')) return 'incompatible';
  if (states.includes('warning')) return 'warning';
  return 'valid';
}
