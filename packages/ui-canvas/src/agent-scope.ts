import type { AgentScope } from '@secondloop/core';

/**
 * Which scope a natural-language request is issued in.
 *
 * The plan is explicit that the two intents must be *selected*, never inferred from the
 * wording: "make the cover warmer" means "edit this node's definition" in one mode and
 * "tell the running container to redo it warmer" in the other, and a model guessing wrong
 * either edits a template the operator wanted left alone or throws away work in flight.
 * So the panel carries a mode switch, and this function is the only place the switch turns
 * into an `AgentScope`.
 */

export type AgentMode = 'design' | 'runtime';
export type AgentTargetKind = 'node' | 'subtree' | 'graph';

export interface AgentTarget {
  kind: AgentTargetKind;
  /** Required for `kind: 'node'`. */
  nodeId?: string | null;
  /** Required for `kind: 'subtree'`: the root whose downstream subtree is editable. */
  rootNodeId?: string | null;
  /** Required for `mode: 'runtime'`: steering belongs to one run. */
  runId?: string | null;
}

export type ScopeResolution =
  | { ok: true; scope: AgentScope }
  | { ok: false; reason: string };

export function resolveAgentScope(mode: AgentMode, target: AgentTarget): ScopeResolution {
  if (target.kind === 'graph') {
    // The graph scope edits the whole draft. It has no runtime form: steering is per node,
    // so a "whole graph runtime edit" would have no single container to reach.
    if (mode === 'runtime') {
      return { ok: false, reason: 'runtime corrections target one node, not the whole graph' };
    }
    return { ok: true, scope: { kind: 'graph' } };
  }

  if (target.kind === 'subtree') {
    // A subtree linkage edit (Issue #83) is a draft change: it rewrites the root step and its
    // downstream subtree, which has no runtime analogue. The editable set is computed
    // server-side from the root, so the client sends an empty list it is allowed to leave
    // blank here; the server never trusts it.
    if (mode === 'runtime') {
      return { ok: false, reason: 'subtree linkage edits the draft, not a running node' };
    }
    const rootNodeId = target.rootNodeId ?? target.nodeId ?? null;
    if (rootNodeId === null || rootNodeId === '') {
      return { ok: false, reason: 'select a node first' };
    }
    return { ok: true, scope: { kind: 'subtree', rootNodeId, editableNodeIds: [] } };
  }

  const nodeId = target.nodeId ?? null;
  if (nodeId === null || nodeId === '') {
    return { ok: false, reason: 'select a node first' };
  }

  if (mode === 'design') {
    return { ok: true, scope: { kind: 'node', nodeId, mode: 'design' } };
  }

  const runId = target.runId ?? null;
  if (runId === null || runId === '') {
    return { ok: false, reason: 'runtime corrections need a run; start or select one first' };
  }
  return { ok: true, scope: { kind: 'node', nodeId, mode: 'runtime', runId } };
}

/** The one-line description shown next to each mode button, so the choice is legible. */
export const AGENT_MODE_COPY: Record<AgentMode, { label: string; hint: string }> = {
  design: {
    label: 'Design',
    hint: 'Edits this node in the draft. A preview is shown first; nothing runs.',
  },
  runtime: {
    label: 'Runtime',
    hint: 'Steers the running node or re-runs it. The draft template is untouched.',
  },
};

export const GRAPH_MODE_COPY = {
  label: 'Whole graph',
  hint: 'Edits the whole draft through the meta-agent. A preview is shown first.',
} as const;

/**
 * Whether a runtime-scoped reply can be applied to the draft.
 *
 * A runtime reply carries `steering` and no mutations; showing an "apply" button for it
 * would offer to write an empty batch and advance the revision for nothing.
 */
export function isApplicableReply(params: {
  mutations: readonly unknown[];
  steering?: unknown;
}): boolean {
  return params.steering === undefined && params.mutations.length > 0;
}
