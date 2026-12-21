import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SourceAttachment } from '@secondloop/core';
import { runNamingTask } from './naming-task.js';

/**
 * Issue #41 WP1: the async naming call.
 *
 * These pin the wire the naming request puts on the network (which reasoning effort, which token
 * cap, what is NOT inherited) and the failure containment that keeps naming from ever hurting a
 * build: a relay that rejects `reasoning_effort` is retried once without it and then latched, and
 * an abort / empty answer / non-2xx simply yields no name.
 */

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function cred(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    protocol: 'openai',
    baseUrl: 'https://relay.example/v1',
    apiKey: 'sk-test',
    model: 'gpt-4o',
    advancedParams: {},
    supportsVision: 'unknown',
    ...overrides,
  };
}

function deps(resolved: Record<string, unknown> | null) {
  return {
    credentialResolver: {
      resolve: async (): Promise<Record<string, unknown> | null> => resolved,
    },
  };
}

function jsonResponse(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function captureFetch(
  handler: (req: CapturedRequest, call: number) => Response | Promise<Response>,
): { calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const captured: CapturedRequest = { url, headers, body };
      calls.push(captured);
      return await handler(captured, calls.length - 1);
    }),
  );
  return { calls };
}

const attachments: SourceAttachment[] = [{ assetUri: 'sl://x/a.png', name: 'spec.docx' }];

describe('runNamingTask', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns the cleaned title from the model content', async () => {
    const { calls } = captureFetch(() => jsonResponse('「季度复盘报告」'));
    const result = await runNamingTask(
      deps(cred({ baseUrl: 'https://relay-ok.example/v1' })) as never,
      '帮我做季度复盘',
      attachments,
      new AbortController().signal,
    );
    expect(result).toBe('季度复盘报告');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://relay-ok.example/v1/chat/completions');
    expect(calls[0]?.headers['authorization']).toBe('Bearer sk-test');
    expect(calls[0]?.body['stream']).toBe(false);
  });

  it('sends the reasoning effort decided by the model family (none / minimal / low)', async () => {
    const cases: Array<[string, string, string]> = [
      ['gpt-5.1', 'none', 'https://relay-none.example/v1'],
      ['gpt-5', 'minimal', 'https://relay-min.example/v1'],
      ['o3', 'low', 'https://relay-low.example/v1'],
    ];
    for (const [model, effort, baseUrl] of cases) {
      const { calls } = captureFetch(() => jsonResponse('标题'));
      const result = await runNamingTask(
        deps(cred({ model, baseUrl })) as never,
        '生成标题',
        [],
        new AbortController().signal,
      );
      expect(result).toBe('标题');
      expect(calls[0]?.body['reasoning_effort']).toBe(effort);
      vi.unstubAllGlobals();
    }
  });

  it('does not send reasoning_effort for omitted models', async () => {
    const { calls } = captureFetch(() => jsonResponse('标题'));
    await runNamingTask(
      deps(cred({ model: 'deepseek-r1', baseUrl: 'https://relay-omit.example/v1' })) as never,
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(calls[0]?.body).not.toHaveProperty('reasoning_effort');
  });

  it('never inherits the operator advancedParams.reasoningEffort', async () => {
    const { calls } = captureFetch(() => jsonResponse('标题'));
    await runNamingTask(
      deps(
        cred({
          model: 'gpt-4o',
          baseUrl: 'https://relay-noadv.example/v1',
          advancedParams: { reasoningEffort: 'high' },
        }),
      ) as never,
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(calls[0]?.body).not.toHaveProperty('reasoning_effort');
  });

  it('gives a forced-reasoning model a real completion budget, never a tiny max_tokens', async () => {
    const { calls } = captureFetch(() => jsonResponse('标题'));
    await runNamingTask(
      deps(cred({ model: 'o3', baseUrl: 'https://relay-budget.example/v1' })) as never,
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(calls[0]?.body['max_tokens']).toBeUndefined();
    expect(Number(calls[0]?.body['max_completion_tokens'])).toBeGreaterThanOrEqual(256);
  });

  it('strips reasoning_effort and retries once on a 400 rejection, then latches the endpoint+model', async () => {
    const baseUrl = 'https://relay-400.example/v1';
    const { calls } = captureFetch((req, call) => {
      if (call === 0) return new Response('unsupported parameter: reasoning_effort', { status: 400 });
      expect(req.body).not.toHaveProperty('reasoning_effort');
      return jsonResponse('重试成功名');
    });

    const first = await runNamingTask(
      deps(cred({ model: 'gpt-5.1', baseUrl })) as never,
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(first).toBe('重试成功名');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body['reasoning_effort']).toBe('none');

    // Second call to the same endpoint+model must NOT send the field at all — the latch holds.
    const second = await runNamingTask(
      deps(cred({ model: 'gpt-5.1', baseUrl })) as never,
      '再生成标题',
      [],
      new AbortController().signal,
    );
    expect(second).toBe('重试成功名');
    expect(calls).toHaveLength(3);
    expect(calls[2]?.body).not.toHaveProperty('reasoning_effort');
  });

  it('returns null when the signal is already aborted', async () => {
    captureFetch((_req) => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const controller = new AbortController();
    controller.abort();
    const result = await runNamingTask(
      deps(cred({ baseUrl: 'https://relay-abort.example/v1' })) as never,
      '生成标题',
      [],
      controller.signal,
    );
    expect(result).toBeNull();
  });

  it('returns null when the model returns empty or punctuation-only content', async () => {
    captureFetch(() => jsonResponse('  。。。 '));
    const result = await runNamingTask(
      deps(cred({ baseUrl: 'https://relay-empty.example/v1' })) as never,
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBeNull();
  });

  it('returns null for a non-openai protocol without spending a request', async () => {
    const { calls } = captureFetch(() => jsonResponse('标题'));
    const result = await runNamingTask(
      deps(cred({ protocol: 'anthropic', baseUrl: 'https://relay-anthropic.example/v1' })) as never,
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('returns null when no credential is configured', async () => {
    const result = await runNamingTask(
      deps(null) as never,
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBeNull();
  });

  it('returns null on a non-2xx response that is not a reasoning rejection', async () => {
    captureFetch(() => new Response('upstream exploded', { status: 500 }));
    const result = await runNamingTask(
      deps(cred({ baseUrl: 'https://relay-500.example/v1' })) as never,
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBeNull();
  });

  it('does not strip and retry a 400 about an unrelated field or parameter', async () => {
    for (const detail of ['unknown field: temperature', 'unsupported parameter: temperature']) {
      const { calls } = captureFetch(() => new Response(detail, { status: 400 }));
      const result = await runNamingTask(
        deps(cred({ model: 'gpt-5.1', baseUrl: 'https://relay-unrelated.example/v1' })) as never,
        '生成标题',
        [],
        new AbortController().signal,
      );
      expect(result).toBeNull();
      expect(calls).toHaveLength(1);
      vi.unstubAllGlobals();
    }
  });

  it('strips and retries when the 400 mentions reasoning or thinking', async () => {
    const { calls } = captureFetch((_req, call) => {
      if (call === 0) return new Response('thinking is not supported by this model', { status: 400 });
      return jsonResponse('关闭思考后的标题');
    });
    const result = await runNamingTask(
      deps(cred({ model: 'gpt-5.1', baseUrl: 'https://relay-thinking.example/v1' })) as never,
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBe('关闭思考后的标题');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).not.toHaveProperty('reasoning_effort');
  });

  it('bounds the 400 retry with the same total timeout budget as the first attempt', async () => {
    const original = process.env['SECONDLOOP_NAMING_TIMEOUT_MS'];
    process.env['SECONDLOOP_NAMING_TIMEOUT_MS'] = '600';
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const index = calls;
        calls += 1;
        if (index === 0) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          return new Response('unsupported parameter: reasoning_effort', { status: 400 });
        }
        const signal = init?.signal;
        return await new Promise<Response>((resolve, reject) => {
          const abort = (): void => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', abort);
            resolve(jsonResponse('迟到的标题'));
          }, 350);
          if (signal?.aborted === true) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        });
      }),
    );
    try {
      const result = await runNamingTask(
        deps(cred({ model: 'gpt-5.1', baseUrl: 'https://relay-shared-timeout.example/v1' })) as never,
        '生成标题',
        [],
        new AbortController().signal,
      );
      expect(calls).toBe(2);
      expect(result).toBeNull();
    } finally {
      if (original === undefined) delete process.env['SECONDLOOP_NAMING_TIMEOUT_MS'];
      else process.env['SECONDLOOP_NAMING_TIMEOUT_MS'] = original;
      vi.unstubAllGlobals();
    }
  });
});
