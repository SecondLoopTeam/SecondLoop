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
