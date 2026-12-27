import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '@secondloop/ui-canvas';
import {
  acceptSkillEvolutionProposal,
  getSkillEvolutionRecord,
  getSkillEvolutionState,
  isSkillVersionConflict,
  listAllSkillEvolutionRecords,
  listSkillEvolutionRecords,
  listSkillVersionTrials,
  listSkillVersions,
  markSkillEvolutionRecordsRead,
  promoteSkillVersion,
  rejectSkillEvolutionProposal,
  restoreSkillEvolutionNode,
  retireSkillVersion,
  rollbackSkillVersion,
  startSkillVersionTrial,
  trialIneligibleReasons,
  SKILL_VERSION_CONFLICT_MESSAGE,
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


describe('Skill version API client (Issue 110)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists versions and trials with graphId + nodeId query params and unwraps payloads', async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url = String(input);
        const body = url.includes('/trials')
          ? { trials: [{ id: 'tr-1' }] }
          : { versions: [{ id: 'skv-1' }] };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    const versionsResponse = await listSkillVersions('g 1', 'n/1');
    const trials = await listSkillVersionTrials('g1', 'n1');
    expect(versionsResponse.versions.map((item) => item.id)).toEqual(['skv-1']);
    expect(trials.map((item) => item.id)).toEqual(['tr-1']);
    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      '/api/workbench/evolution/versions?graphId=g+1&nodeId=n%2F1',
      '/api/workbench/evolution/trials?graphId=g1&nodeId=n1',
    ]);
    expect(calls.map(([, init]) => init.method)).toEqual(['GET', 'GET']);
  });

  it('unwraps versions with totalVersions and restore events (Issue #152/#153)', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          versions: [{ id: 'skv-1', versionNumber: 3 }],
          totalVersions: 50,
          events: [{ id: 'evt-1', kind: 'rolled_back', createdAt: '2026-01-01T00:00:00.000Z', targetVersionNumber: 2 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await listSkillVersions('g1', 'n1');
    expect(result.versions.map((item) => item.id)).toEqual(['skv-1']);
    expect(result.totalVersions).toBe(50);
    expect(result.events?.[0]?.kind).toBe('rolled_back');
  });

  it('posts promote, retire, rollback and trial start to the locked routes', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ version: { id: 'skv-1' }, trial: { id: 'tr-1' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await promoteSkillVersion('skv/1', { graphId: 'g1', nodeId: 'n1', epoch: 2 });
    await retireSkillVersion('skv/2', {
      graphId: 'g1',
      nodeId: 'n1',
      fallbackVersionId: 'skv-1',
      reason: 'manual',
    });
    await rollbackSkillVersion({
      graphId: 'g1',
      nodeId: 'n1',
      targetVersionId: 'skv-1',
      reason: '退化',
    });
    await startSkillVersionTrial({
      graphId: 'g1',
      nodeId: 'n1',
      candidateVersionId: 'skv-2',
      baselineVersionId: 'skv-1',
      mode: 'shadow',
      sampleN: 3,
      itemKeys: ['item-1'],
    });

    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      '/api/workbench/evolution/versions/skv%2F1/promote',
      '/api/workbench/evolution/versions/skv%2F2/retire',
      '/api/workbench/evolution/versions/rollback-to',
      '/api/workbench/evolution/trials',
    ]);
    expect(calls.map(([, init]) => init.method)).toEqual(['POST', 'POST', 'POST', 'POST']);
    expect(JSON.parse(String(calls[0]?.[1].body))).toEqual({
      graphId: 'g1',
      nodeId: 'n1',
      epoch: 2,
    });
    expect(JSON.parse(String(calls[1]?.[1].body))).toEqual({
      graphId: 'g1',
      nodeId: 'n1',
      fallbackVersionId: 'skv-1',
      reason: 'manual',
    });
    expect(JSON.parse(String(calls[2]?.[1].body))).toEqual({
      graphId: 'g1',
      nodeId: 'n1',
      targetVersionId: 'skv-1',
      reason: '退化',
    });
    expect(JSON.parse(String(calls[3]?.[1].body))).toEqual({
      graphId: 'g1',
      nodeId: 'n1',
      candidateVersionId: 'skv-2',
      baselineVersionId: 'skv-1',
      mode: 'shadow',
      sampleN: 3,
      itemKeys: ['item-1'],
    });
  });

  it('classifies CAS conflicts and extracts fail-closed trial blockers', () => {
    expect(isSkillVersionConflict(new ApiRequestError(409, { error: 'version_conflict' }))).toBe(
      true,
    );
    expect(isSkillVersionConflict(new Error(SKILL_VERSION_CONFLICT_MESSAGE))).toBe(true);
    expect(isSkillVersionConflict(new Error('boom'))).toBe(false);

    const blocked = Object.assign(new ApiRequestError(400, { error: 'trial_ineligible' }), {
      code: 'trial_ineligible',
      reasons: ['工具 browser_click 属于浏览器能力，禁止受控试跑', '步骤绑定了确定性 mcp 调用，禁止受控试跑'],
    });
    expect(trialIneligibleReasons(blocked)).toEqual([
      { message: '工具 browser_click 属于浏览器能力，禁止受控试跑' },
      { message: '步骤绑定了确定性 mcp 调用，禁止受控试跑' },
    ]);
    expect(trialIneligibleReasons(new Error('boom'))).toBeNull();
  });


  it('starts a shadow trial without itemKeys (server derives samples) and accepts itemKeys', async () => {
    const okFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ trial: { id: 'tr-1', status: 'pending' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', okFetch);
    const trial = await startSkillVersionTrial({
      graphId: 'g1',
      nodeId: 'n1',
      candidateVersionId: 'skv-2',
      baselineVersionId: 'skv-1',
      mode: 'shadow',
      sampleN: 3,
    });
    expect(trial.id).toBe('tr-1');
    expect(JSON.parse(String((okFetch.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({
      graphId: 'g1',
      nodeId: 'n1',
      candidateVersionId: 'skv-2',
      baselineVersionId: 'skv-1',
      mode: 'shadow',
      sampleN: 3,
    });
    vi.unstubAllGlobals();

    const failFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ error: 'item_key_required', message: 'shadow 试跑必须提供 itemKey' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', failFetch);
    await expect(
      startSkillVersionTrial({
        graphId: 'g1',
        nodeId: 'n1',
        candidateVersionId: 'skv-2',
        mode: 'shadow',
        sampleN: 3,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'item_key_required' });
  });
});
