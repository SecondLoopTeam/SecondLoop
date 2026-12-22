import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acceptSkillEvolutionProposal,
  getSkillEvolutionRecord,
  getSkillEvolutionState,
  listAllSkillEvolutionRecords,
  listSkillEvolutionRecords,
  markSkillEvolutionRecordsRead,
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

  it('lists records with graphId/cursor/unreadOnly and fetches one record by id', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ records: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await listSkillEvolutionRecords({ graphId: 'g 1' });
    await listSkillEvolutionRecords({ graphId: 'g1', cursor: 'c2', unreadOnly: true });
    await getSkillEvolutionRecord({ id: 'rec/1' });

    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      '/api/workbench/evolution/records?graphId=g+1',
      '/api/workbench/evolution/records?graphId=g1&cursor=c2&unreadOnly=true',
      '/api/workbench/evolution/records/proposal?id=rec%2F1',
    ]);
    expect(calls.map(([, init]) => init.method)).toEqual(['GET', 'GET', 'GET']);
  });


  it('walks every records page so histories over 20 rows are fully collected (P1-4)', async () => {
    const pages = [
      {
        records: Array.from({ length: 20 }, (_, index) => ({ id: `rec-${String(index + 1)}` })),
        nextCursor: '20',
      },
      {
        records: Array.from({ length: 5 }, (_, index) => ({ id: `rec-${String(index + 21)}` })),
      },
    ];
    let call = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      const body = pages[call] ?? { records: [] };
      call += 1;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await listAllSkillEvolutionRecords({ graphId: 'g1' });
    expect(result.records).toHaveLength(25);
    expect(result.records[20]?.id).toBe('rec-21');
    const urls = (fetchMock.mock.calls as Array<[string, RequestInit]>).map(([url]) => url);
    expect(urls).toEqual([
      '/api/workbench/evolution/records?graphId=g1',
      '/api/workbench/evolution/records?graphId=g1&cursor=20',
    ]);
  });

  it('posts batch mark-as-read with ids or graphId', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ updated: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await markSkillEvolutionRecordsRead({ ids: ['rec-1', 'rec-2'] });
    await markSkillEvolutionRecordsRead({ graphId: 'g1' });

    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      '/api/workbench/evolution/records/read',
      '/api/workbench/evolution/records/read',
    ]);
    expect(JSON.parse(String(calls[0]?.[1].body))).toEqual({ ids: ['rec-1', 'rec-2'] });
    expect(JSON.parse(String(calls[1]?.[1].body))).toEqual({ graphId: 'g1' });
  });
});
