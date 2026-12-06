import { describe, expect, it } from 'vitest';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';

/**
 * "Test connection" has to test what the operator is looking at.
 *
 * The button sits inside the credential form, so its question is "does what I just typed
 * work". It used to probe only the *saved* row, which answered a different question: a
 * freshly typed wrong key came back `ok: true` because the previous key was still stored,
 * and the operator discovered the mistake on the first real run. That is the silent success
 * the plan forbids by name.
 *
 * These cases drive the real Hono app with a stubbed `fetch`, so the assertion covers the
 * draft parsing, the key reuse and the probe together — none of them is the fix alone.
 */
function harness(probe: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; authorization: string; body: string }> = [];
  // `probeOpenAiCompatible` calls the global `fetch` on purpose: it must hit the endpoint
  // the operator typed, not whatever the gateway was built with at boot. Stubbing the
  // global keeps the test on that same path instead of adding a seam only tests use.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = init ?? {};
    calls.push({
      url: String(input),
      authorization: String((request.headers as Record<string, string>)['authorization']),
      body: String(request.body),
    });
    return probe(String(input), request);
  }) as typeof fetch;
  const deps = {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      llm: {
        baseUrl: 'https://env.example/v1',
        apiKey: 'env-key',
        defaultModel: 'env-model',
      },
      imageModel: 'gpt-image-2',
    },
    db: {
      // `createCredentialResolver` reads a row per role; none exist, so the environment
      // values are the stored configuration.
      select: () => {
        const chain = {
          from: () => chain,
          where: () => chain,
          limit: async () => [],
          orderBy: () => chain,
          then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
        };
        return chain;
      },
    },
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    workflows: { latest: async () => null, list: async () => [] },
    workbench: {},
    durableRunner: { runner: { sendHumanSignal: async () => {} } },
    sandbox: { abortJob: async () => {}, killJob: async () => {} },
    repository: { getActiveJobId: async () => null },
  } as unknown as Dependencies;
  return { app: createApiRoutes(deps), calls };
}

function post(body: unknown): Request {
  return new Request('http://127.0.0.1/settings/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * A row saved without a key is a normal state, not a corrupt one.
 *
 * `save` writes an empty ciphertext when the operator saves a model name without retyping
 * the key and no row existed yet. `describe` reported that as `hasApiKey: false`, but
 * `resolve` handed the empty string to `decryptSecret`, which threw — and because reading
 * the settings screen resolves every role, one keyless row answered the whole screen with
 * a 500. That is the screen an operator would use to supply the missing key.
 */
describe('GET /settings', () => {
  it('reports a keyless row instead of failing the whole screen', async () => {
    const row = {
      workspaceId: 'ws-test',
      provider: 'agent',
      protocol: 'openai',
      baseUrl: 'https://ui.example/v1',
      apiKeyCiphertext: '',
      defaultModel: 'ui-model',
      inheritAgent: false,
      advancedParamsJson: {},
      updatedAt: new Date(),
    };
    const app = createApiRoutes({
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: '' },
        imageModel: '',
      },
      db: {
        select: () => {
          const chain = {
            from: () => chain,
            where: () => chain,
            limit: async () => [row],
            orderBy: () => chain,
            then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([row]).then(resolve),
          };
          return chain;
        },
      },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      workflows: { latest: async () => null, list: async () => [] },
      workbench: {},
      durableRunner: { runner: { sendHumanSignal: async () => {} } },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies);

    const response = await app.request(
      new Request('http://127.0.0.1/settings', {
        headers: { authorization: 'Bearer test' },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { agent: { hasApiKey: boolean } };
    expect(body.agent.hasApiKey).toBe(false);
  });
});

describe('POST /settings/test', () => {
  it('probes the draft key, not the stored one, so a wrong key fails immediately', async () => {
    const { app, calls } = harness(
      () => new Response('{"error":"invalid key"}', { status: 401 }),
    );

    const response = await app.request(
      post({
        role: 'agent',
        draft: {
          protocol: 'openai',
          baseUrl: 'https://typed.example/v1',
          defaultModel: 'typed-model',
          apiKey: 'typed-wrong-key',
        },
      }),
    );

    const body = (await response.json()) as { ok: boolean; message: string };
    expect(body.ok).toBe(false);
    expect(body.message).toContain('401');
    // The typed endpoint and key are what went out; probing the saved ones is the bug.
    expect(calls[0]?.url).toBe('https://typed.example/v1/chat/completions');
    expect(calls[0]?.authorization).toBe('Bearer typed-wrong-key');
    expect(calls[0]?.body).toContain('typed-model');
  });

  it('reuses the stored key when the draft leaves it blank', async () => {
    const { app, calls } = harness(() => new Response('{}', { status: 200 }));

    await app.request(
      post({
        role: 'agent',
        draft: {
          protocol: 'openai',
          baseUrl: 'https://typed.example/v1',
          defaultModel: 'typed-model',
          apiKey: '',
        },
      }),
    );

    // Same rule as `PUT /api/settings`: a blank field means "keep the key I already have".
    expect(calls[0]?.authorization).toBe('Bearer env-key');
  });

  it('refuses an unsupported protocol instead of reporting success', async () => {
    const { app, calls } = harness(() => new Response('{}', { status: 200 }));

    const response = await app.request(
      post({
        role: 'agent',
        draft: {
          protocol: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          defaultModel: 'claude',
          apiKey: 'x',
        },
      }),
    );

    const body = (await response.json()) as { ok: boolean; message: string };
    expect(body.ok).toBe(false);
    expect(body.message).toContain('anthropic');
    // Nothing was probed: the protocol is rejected before any network call.
    expect(calls).toHaveLength(0);
  });

  it('falls back to the saved configuration when no draft is sent', async () => {
    const { app, calls } = harness(() => new Response('{}', { status: 200 }));

    await app.request(post({ role: 'agent' }));

    expect(calls[0]?.url).toBe('https://env.example/v1/chat/completions');
    expect(calls[0]?.authorization).toBe('Bearer env-key');
  });
});
