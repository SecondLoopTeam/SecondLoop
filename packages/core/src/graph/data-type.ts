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
      message: `an ${upstream.media} artifact cannot be read by a port that accepts ${downstream.media}`,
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
          ? 'a single artifact cannot fill a port that expects a list'
          : 'a list of artifacts cannot fill a port that expects one',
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
      message: `the upstream ${upstream.media} does not declare ${missingFields.join(', ')}, which this port needs`,
      missingFields,
    });
  }

  const requiredAspect = downstream.mediaConstraints?.aspectRatio;
  if (requiredAspect !== undefined && upstream.mediaConstraints?.aspectRatio !== requiredAspect) {
    diagnostics.push({
      edgeId: null,
      state: 'warning',
      layer: 'media_constraints',
      message: `this port wants a ${requiredAspect} aspect ratio; upstream declares ${upstream.mediaConstraints?.aspectRatio ?? 'none'}`,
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
        message: `upstream does not declare ${unsupported.join(', ')}`,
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
