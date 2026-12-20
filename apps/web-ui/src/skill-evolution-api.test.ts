import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acceptSkillEvolutionProposal,
  getSkillEvolutionState,
  rejectSkillEvolutionProposal,
  restoreSkillEvolutionNode,
} from './api.js';

/**
 * The evolution panel consumes the locked WP0 HTTP surface. These pin the exact paths and
 * payloads so the human client and WP6's handlers cannot drift under a rename.
 */
describe('Skill evolution API client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads per-node state by draft graphId', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ nodes: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await getSkillEvolutionState('graph/一');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/workbench/evolution?graphId=graph%2F%E4%B8%80');
    expect(init.method).toBe('GET');
  });

  it('posts accept, reject and restore to the locked routes', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await acceptSkillEvolutionProposal('prop-1', { baseRevision: 4 });
    await rejectSkillEvolutionProposal('prop-1');
    await restoreSkillEvolutionNode({ graphId: 'g1', nodeId: 'step-1', baseRevision: 5 });

    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      '/api/workbench/evolution/proposals/prop-1/accept',
      '/api/workbench/evolution/proposals/prop-1/reject',
      '/api/workbench/evolution/restore',
    ]);
    expect(calls.map(([, init]) => init.method)).toEqual(['POST', 'POST', 'POST']);
    expect(JSON.parse(String(calls[0]?.[1].body))).toEqual({ baseRevision: 4 });
    expect(JSON.parse(String(calls[1]?.[1].body))).toEqual({});
    expect(JSON.parse(String(calls[2]?.[1].body))).toEqual({
      graphId: 'g1',
      nodeId: 'step-1',
      baseRevision: 5,
    });
  });
});
