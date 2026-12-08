/**
 * Which graph the shell should open after it has listed the workflows.
 *
 * A URL that names a deleted graph is an explicit request for that graph, not a request for
 * "whatever is newest". Falling back silently made a dead link look like an empty workspace,
 * so the requested id is kept and the missing flag lets the shell explain what happened and
 * offer a way back.
 */

export interface InitialGraphResolution {
  graphId: string | null;
  requestedMissing: boolean;
}

export function resolveInitialGraph(
  requested: string | null,
  available: readonly { readonly graphId: string }[],
  fallback: string | null,
): InitialGraphResolution {
  if (requested === null) return { graphId: fallback, requestedMissing: false };
  if (available.some((workflow) => workflow.graphId === requested)) {
    return { graphId: requested, requestedMissing: false };
  }
  return { graphId: requested, requestedMissing: true };
}

/**
 * The preview reset that must accompany a recovered/reloaded draft.
 *
 * The preview machine is seeded once on first load. A 404 recovery or a new workflow reloads
 * the draft outside that seeding path, so without this reset the next edit would still carry
 * revision 0 and lose to the server with a 409.
 */
export function resetPreviewFromWorkbench(state: {
  readonly revision: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}): {
  type: 'reset';
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
} {
  return {
    type: 'reset',
    revision: state.revision,
    canUndo: state.canUndo,
    canRedo: state.canRedo,
  };
}
