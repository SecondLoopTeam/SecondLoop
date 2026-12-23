import { describe, expect, it } from 'vitest';
import { isApplicableReply, resolveAgentScope } from './agent-scope.js';

describe('resolveAgentScope', () => {
  it('turns a node-scoped design request into a design scope', () => {
    expect(resolveAgentScope('design', { kind: 'node', nodeId: 'card' })).toEqual({
      ok: true,
      scope: { kind: 'node', nodeId: 'card', mode: 'design' },
    });
  });

  it('turns a node-scoped runtime request into a runtime scope carrying the run', () => {
    expect(
      resolveAgentScope('runtime', { kind: 'node', nodeId: 'card', runId: 'run-7' }),
    ).toEqual({
      ok: true,
      scope: { kind: 'node', nodeId: 'card', mode: 'runtime', runId: 'run-7' },
    });
  });

  it('refuses runtime without a run rather than silently downgrading to design', () => {
    const resolved = resolveAgentScope('runtime', { kind: 'node', nodeId: 'card' });
    expect(resolved.ok).toBe(false);
    // The failure must not be a design scope with a warning attached: the caller would
    // apply it and edit a template the operator asked to leave alone.
    expect(resolved).not.toHaveProperty('scope');
  });

  it('refuses a node scope with no node selected', () => {
    expect(resolveAgentScope('design', { kind: 'node', nodeId: null }).ok).toBe(false);
    expect(resolveAgentScope('design', { kind: 'node' }).ok).toBe(false);
  });

  it('maps the graph scope to the whole-graph scope in design mode only', () => {
    expect(resolveAgentScope('design', { kind: 'graph' })).toEqual({
      ok: true,
      scope: { kind: 'graph' },
    });
    expect(resolveAgentScope('runtime', { kind: 'graph' }).ok).toBe(false);
  });

  it('ignores a run id in design mode so the two scopes stay disjoint', () => {
    const resolved = resolveAgentScope('design', { kind: 'node', nodeId: 'card', runId: 'run-7' });
    expect(resolved).toEqual({ ok: true, scope: { kind: 'node', nodeId: 'card', mode: 'design' } });
  });

  it('turns a subtree design request into a subtree scope rooted at the node', () => {
    // The client sends an empty editable list: the server recomputes it from the root.
    expect(resolveAgentScope('design', { kind: 'subtree', rootNodeId: 'card' })).toEqual({
      ok: true,
      scope: { kind: 'subtree', rootNodeId: 'card', editableNodeIds: [] },
    });
    // A subtree target may also carry its root on the canonical `nodeId` field.
    expect(resolveAgentScope('design', { kind: 'subtree', nodeId: 'card' })).toEqual({
      ok: true,
      scope: { kind: 'subtree', rootNodeId: 'card', editableNodeIds: [] },
    });
  });

  it('refuses a subtree with no selected root rather than widening to the graph', () => {
    expect(resolveAgentScope('design', { kind: 'subtree', rootNodeId: null }).ok).toBe(false);
    expect(resolveAgentScope('design', { kind: 'subtree' }).ok).toBe(false);
  });

  it('refuses a runtime subtree: linkage edits the draft, not a running node', () => {
    expect(
      resolveAgentScope('runtime', { kind: 'subtree', rootNodeId: 'card', runId: 'run-7' }).ok,
    ).toBe(false);
  });
});

describe('isApplicableReply', () => {
  it('treats a runtime reply that only steers as not applicable', () => {
    expect(
      isApplicableReply({
        mutations: [],
        steering: { runId: 'r', nodeId: 'n', instruction: 'warmer' },
      }),
    ).toBe(false);
  });

  it('treats a reply with mutations and no steering as applicable', () => {
    expect(isApplicableReply({ mutations: [{}] })).toBe(true);
  });
});
