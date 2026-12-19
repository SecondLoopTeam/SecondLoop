import { describe, expect, it } from 'vitest';
import { encryptSecret } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import { classifyVisionProbe } from './settings-routes.js';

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

/**
 * Cap1 (Issue #25): a plain-text ping alone could not tell a multimodal model from a
 * text-only one. `classifyVisionProbe` is the pure decision over the image probe's HTTP
 * outcome; it must never turn an unclassifiable error into a false "no vision".
 */
describe('classifyVisionProbe (Issue #25 Cap1)', () => {
  it.each([
    [200, '', 'true'],
    [201, 'created', 'true'],
    [400, 'vision is not supported by this model', 'false'],
    [422, 'image input is not supported', 'false'],
    [400, 'Invalid content type image_url', 'false'],
    [400, 'unknown variant `image_url`, expected `text`', 'false'],
    [400, 'this model is text-only', 'false'],
    [400, '该模型不支持图片输入', 'false'],
    [400, '不支持视觉能力', 'false'],
    [400, 'Invalid image: exceeds 5MB limit', 'unknown'],
    [422, 'Invalid image format', 'unknown'],
    [400, 'Invalid image data', 'unknown'],
    [400, 'failed to download image: 404', 'unknown'],
    [400, 'image dimensions must be at most 2048x2048', 'unknown'],
    [400, 'maximum context length is 8192 tokens', 'unknown'],
    [422, 'temperature must be between 0 and 2', 'unknown'],
    [401, 'invalid api key', 'unknown'],
    [403, 'forbidden: vision not supported', 'unknown'],
    [429, 'rate limited', 'unknown'],
    [500, 'internal server error: image unsupported', 'unknown'],
    [503, 'service unavailable', 'unknown'],
  ] as const)('status %i detail %s -> %s', (status, detail, expected) => {
    expect(classifyVisionProbe(status, detail)).toBe(expected);
  });
});

describe('POST /settings/test — vision verdict (Issue #25 Cap1)', () => {
  function draftPost(): Request {
    return post({
      role: 'agent',
      draft: {
        protocol: 'openai',
        baseUrl: 'https://typed.example/v1',
        defaultModel: 'vision-model',
        apiKey: 'typed-key',
      },
    });
  }

  it('returns true when the image probe is accepted', async () => {
    const { app } = harness(() => new Response('{}', { status: 200 }));
    const body = (await (await app.request(draftPost())).json()) as {
      ok: boolean;
      supportsVision?: string;
    };
    expect(body.ok).toBe(true);
    expect(body.supportsVision).toBe('true');
  });

  it('returns false when the image probe is explicitly rejected as unsupported', async () => {
    const { app } = harness((_url, init) =>
      String(init.body).includes('image_url')
        ? new Response('vision is not supported by this model', { status: 400 })
        : new Response('{}', { status: 200 }),
    );
    const body = (await (await app.request(draftPost())).json()) as {
      ok: boolean;
      supportsVision?: string;
    };
    expect(body.ok).toBe(true);
    expect(body.supportsVision).toBe('false');
  });

  it('returns unknown for an image-unrelated 400 on the image probe', async () => {
    const { app } = harness((_url, init) =>
      String(init.body).includes('image_url')
        ? new Response('maximum context length exceeded', { status: 400 })
        : new Response('{}', { status: 200 }),
    );
    const body = (await (await app.request(draftPost())).json()) as {
      ok: boolean;
      supportsVision?: string;
    };
    expect(body.ok).toBe(true);
    expect(body.supportsVision).toBe('unknown');
  });
});

/**
 * Saving a changed agent config must probe and persist, not leave the badge on "待确认"
 * (Issue #25 PM addendum 1). A probe failure must never fail the save.
 */
describe('PUT /settings — save-triggered vision probe (Issue #25 Cap1)', () => {
  function saveHarness(
    probe: (url: string, init: RequestInit) => Response,
    initialRows: Array<Record<string, unknown>> = [],
  ) {
    const calls: Array<{ body: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = init ?? {};
      calls.push({ body: String(request.body) });
      return probe(String(input), request);
    }) as typeof fetch;
    const rows: Array<Record<string, unknown>> = initialRows.map((row) => ({ ...row }));
    const inserted: Array<Record<string, unknown>> = [];
    const updated: Array<Record<string, unknown>> = [];
    const chain = (): unknown => {
      const node: Record<string, unknown> = {
        from: () => node,
        where: () => node,
        limit: async () => rows,
        orderBy: () => node,
        then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
      };
      return node;
    };
    const db = {
      select: () => chain(),
      insert: () => ({
        values: (values: Record<string, unknown>) => ({
          onConflictDoUpdate: async () => {
            inserted.push(values);
            const index = rows.findIndex(
              (row) =>
                row['workspaceId'] === values['workspaceId'] &&
                row['provider'] === values['provider'],
            );
            if (index === -1) rows.push({ ...values });
            else rows[index] = { ...rows[index], ...values };
          },
        }),
      }),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            updated.push(values);
            for (const row of rows) Object.assign(row, values);
          },
        }),
      }),
    };
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: 'https://env.example/v1', apiKey: 'env-key', defaultModel: 'env-model' },
        imageModel: 'gpt-image-2',
      },
      db,
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      workflows: { latest: async () => null, list: async () => [] },
      workbench: {},
      durableRunner: { runner: { sendHumanSignal: async () => {} } },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), calls, inserted, updated };
  }

  function put(body: unknown): Request {
    return new Request('http://127.0.0.1/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
      body: JSON.stringify(body),
    });
  }

  it('probes the agent config on save and persists the verdict', async () => {
    const { app, calls, updated } = saveHarness(
      (_url, init) =>
        String(init.body).includes('image_url')
          ? new Response('{}', { status: 200 })
          : new Response('{}', { status: 200 }),
    );

    const response = await app.request(
      put({
        role: 'agent',
        protocol: 'openai',
        baseUrl: 'https://typed.example/v1',
        defaultModel: 'vision-model',
        apiKey: 'typed-key',
      }),
    );

    expect(response.status).toBe(200);
    // An image probe was actually sent as part of saving...
    expect(calls.some((call) => call.body.includes('image_url'))).toBe(true);
    // ...and the verdict was persisted (the update carries the probed `true`).
    expect(updated.at(-1)?.['supportsVision']).toBe('true');
    const body = (await response.json()) as {
      settings: { agent: { supportsVision?: string } };
    };
    expect(body.settings.agent.supportsVision).toBe('true');
  });

  it('never writes false when the plain-text probe fails first', async () => {
    const { app, calls, updated } = saveHarness((_url, init) =>
      String(init.body).includes('image_url')
        ? new Response('vision is not supported by this model', { status: 400 })
        : new Response('invalid api key', { status: 401 }),
    );

    const response = await app.request(
      put({
        role: 'agent',
        protocol: 'openai',
        baseUrl: 'https://typed.example/v1',
        defaultModel: 'vision-model',
        apiKey: 'bad-key',
      }),
    );

    expect(response.status).toBe(200);
    // The image probe is never reached: plain-text connectivity failed first.
    expect(calls.some((call) => call.body.includes('image_url'))).toBe(false);
    expect(updated.at(-1)?.['supportsVision']).toBe('unknown');
    const body = (await response.json()) as {
      settings: { agent: { supportsVision?: string } };
    };
    expect(body.settings.agent.supportsVision).toBe('unknown');
  });

  it('reuses the stored verdict without probing when the config is unchanged', async () => {
    const existingRow = {
      workspaceId: 'ws-test',
      provider: 'agent',
      protocol: 'openai',
      baseUrl: 'https://typed.example/v1',
      apiKeyCiphertext: encryptSecret('secret', 'typed-key'),
      defaultModel: 'vision-model',
      inheritAgent: false,
      supportsVision: 'true',
      advancedParamsJson: {},
      updatedAt: new Date(),
    };
    const { app, calls } = saveHarness(() => new Response('{}', { status: 500 }), [existingRow]);

    const response = await app.request(
      put({
        role: 'agent',
        protocol: 'openai',
        baseUrl: 'https://typed.example/v1',
        defaultModel: 'vision-model',
      }),
    );

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(0);
    const body = (await response.json()) as {
      settings: { agent: { supportsVision?: string } };
    };
    expect(body.settings.agent.supportsVision).toBe('true');
  });
});
