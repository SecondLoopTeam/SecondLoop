import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  diagnoseStepFailure,
  listInteractionCards,
  respondInteractionCard,
  restorePreviousSkill,
} from './api.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('interaction-cards api', () => {
  it('listInteractionCards: 拼 graphId/scope/status 查询并带 Bearer', async () => {
    const mock = vi.fn(async () => jsonResponse({ cards: [{ id: 'c1' }] }));
    vi.stubGlobal('fetch', mock);
    const cards = await listInteractionCards(
      { graphId: 'g1', scope: 'chat', status: 'pending' },
      '/api',
      'tok',
    );
    expect(cards).toEqual([{ id: 'c1' }]);
    const [url, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/workbench/interaction-cards?graphId=g1&scope=chat&status=pending');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok');
  });

  it('listInteractionCards: 无参数时不带问号', async () => {
    const mock = vi.fn(async () => jsonResponse({ cards: [] }));
    vi.stubGlobal('fetch', mock);
    await listInteractionCards({ taskId: 't1' }, '/api', '');
    const [url] = mock.mock.calls[0] as unknown as [string];
    expect(url).toBe('/api/workbench/interaction-cards?taskId=t1');
  });

  it('respondInteractionCard: POST 到 :id/respond 并序列化 answer', async () => {
    const mock = vi.fn(async () =>
      jsonResponse({ ok: true, card: { id: 'c1', status: 'answered' } }),
    );
    vi.stubGlobal('fetch', mock);
    const result = await respondInteractionCard(
      'c 1',
      { answer: { kind: 'confirm', action: 'confirm' } },
      '/api',
      'tok',
    );
    expect(result.ok).toBe(true);
    const [url, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/workbench/interaction-cards/c%201/respond');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ answer: { kind: 'confirm', action: 'confirm' } });
  });

  it('respondInteractionCard: skip 走 skip:true', async () => {
    const mock = vi.fn(async () => jsonResponse({ ok: true, card: { id: 'c1', status: 'skipped' } }));
    vi.stubGlobal('fetch', mock);
    await respondInteractionCard('c1', { skip: true }, '/api', 'tok');
    const [, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ skip: true });
  });

  it('diagnoseStepFailure: POST /step-edit-tasks 带 diagnose.runId', async () => {
    const mock = vi.fn(async () => jsonResponse({ taskId: 'task-1' }));
    vi.stubGlobal('fetch', mock);
    const result = await diagnoseStepFailure(
      { graphId: 'g1', nodeId: 'n1', baseRevision: 7, runId: 'run-9' },
      '/api',
      'tok',
    );
    expect(result).toEqual({ taskId: 'task-1' });
    const [url, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/step-edit-tasks');
    expect(JSON.parse(String(init.body))).toEqual({
      graphId: 'g1',
      nodeId: 'n1',
      baseRevision: 7,
      diagnose: { runId: 'run-9' },
    });
  });

  it('restorePreviousSkill: POST /workbench/evolution/restore', async () => {
    const mock = vi.fn(async () => jsonResponse({ revision: 5 }));
    vi.stubGlobal('fetch', mock);
    const result = await restorePreviousSkill({ graphId: 'g1', nodeId: 'n1' }, '/api', 'tok');
    expect(result).toEqual({ revision: 5 });
    const [url, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/workbench/evolution/restore');
    expect(init.method).toBe('POST');
  });

  it('非 2xx 抛 ApiRequestError，message 取服务端中文', async () => {
    const mock = vi.fn(async () =>
      jsonResponse({ error: 'interaction_not_pending', message: '这张卡片已处理过了' }, 409),
    );
    vi.stubGlobal('fetch', mock);
    await expect(respondInteractionCard('c1', { skip: true }, '/api', 'tok')).rejects.toMatchObject({
      status: 409,
      message: '这张卡片已处理过了',
    });
  });
});
