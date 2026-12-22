import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelPreflightAffectedStep } from '@secondloop/core';
import {
  exportWorkflow,
  importWorkflow,
  modelPreflightFailureSteps,
  parseFailure,
  startRun,
} from '../../api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('model lifecycle api client', () => {
  it('exposes model_preflight_failed code/details and extracts affected steps', async () => {
    const steps: ModelPreflightAffectedStep[] = [
      {
        stepId: 's1',
        stepLabel: '写文案',
        slot: 'llm',
        modelId: 'dead',
        status: 'missing',
        reason: '模型不存在',
        alternatives: [],
      },
    ];
    const failure = await parseFailure(
      new Response(
        JSON.stringify({
          code: 'model_preflight_failed',
          message: '运行前模型体检未通过',
          details: { steps },
        }),
        { status: 409 },
      ),
    );
    expect(failure.status).toBe(409);
    expect((failure as unknown as { code?: string }).code).toBe('model_preflight_failed');
    expect(modelPreflightFailureSteps(failure)).toEqual(steps);
    expect(modelPreflightFailureSteps(new Error('x'))).toBeNull();
  });

  it('does not treat an ordinary 409 as a model preflight failure', async () => {
    const failure = await parseFailure(
      new Response(JSON.stringify({ error: 'revision_conflict' }), { status: 409 }),
    );
    expect(modelPreflightFailureSteps(failure)).toBeNull();
  });

  it('forwards modelOverrides on startRun', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ runId: 'r1', status: 'queued' }), { status: 201 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await startRun({ graphId: 'g1', modelOverrides: { s1: { llmModelId: 'alt' } } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/runs');
    expect(JSON.parse(String(init.body))).toEqual({
      graphId: 'g1',
      modelOverrides: { s1: { llmModelId: 'alt' } },
    });
  });

  it('calls export and import endpoints with the contract bodies', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ formatVersion: 2, name: '流程', graph: { nodes: [], edges: [] } }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ graphId: 'g2', name: '流程', matched: [], unmapped: [] }),
          { status: 201 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const exported = await exportWorkflow('g/1');
    expect(exported.formatVersion).toBe(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/workflows/g%2F1/export');

    const imported = await importWorkflow({
      export: exported,
      remap: { 's1:llm': { slot: 'llm', modelId: null } },
    });
    expect(imported.graphId).toBe('g2');
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe('/api/workflows/import');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({
      remap: { 's1:llm': { slot: 'llm', modelId: null } },
    });
  });
});
