import { afterEach, describe, expect, it } from 'vitest';
import {
  createSelfhostLlmGateway,
  type SelfhostLlmGateway,
} from '../src/llm-gateway.js';
import { clearRunSecrets, registerRunSecret } from '../src/secret-registry.js';

/**
 * Upstream error surfaces are redaction boundaries (Issue #33 WP5).
 *
 * A provider's error body can echo a credential or a sensitive parameter the step referenced.
 * The gateway must scrub it before it leaves the control plane — whether it travels as a thrown
 * executor error (fast path) or as an SSE `{ error }` frame back to the sandbox proxy.
 */

const SECRET = '{{SECRET_ffqkmwpd}}';

function gateway(fetchImpl: typeof fetch): SelfhostLlmGateway {
  return createSelfhostLlmGateway({
    llm: { baseUrl: 'http://upstream.test/v1', apiKey: 'k', defaultModel: 'm', imageModel: 'img' },
    signingSecret: 'secret',
    proxyTokenTtlSec: 3600,
    fetchImpl,
    retryDelayMs: 0,
  });
}

afterEach(() => {
  clearRunSecrets('run-scrub');
});

describe('llm gateway upstream error scrubbing', () => {
  it('scrubs a registered secret from a sandbox proxy error frame', async () => {
    const gw = gateway(
      async () => new Response(`invalid credential: ${SECRET}`, { status: 400 }),
    );
    const token = await gw.issueSandboxProxyToken({
      actorId: 'operator',
      runId: 'run-scrub',
      nodeId: 'node-a',
      attempt: 1,
      budget: { maxTokens: 100 },
    });
    registerRunSecret('run-scrub', SECRET);

    const response = await gw.handleProxyRequest(
      new Request('http://control.test/api/internal/llm', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      }),
    );
    const body = await response.text();

    expect(body).not.toContain(SECRET);
    expect(body).toContain('***');
  });

  it('scrubs credential-shaped upstream detail in the fast path even with no registered secret', async () => {
    const gw = gateway(
      async () => new Response('bad request: api_key=abcdef1234567890', { status: 401 }),
    );

    await expect(
      gw.invokeFastNode({
        actorId: 'operator',
        modelRef: '',
        messages: [{ role: 'user', content: 'hi' }],
        budget: { maxTokens: 10 },
        onDelta: async () => {},
      }),
    ).rejects.toThrow(/api_key=\*\*\*/);
  });

  it('scrubs a non-`sk-` known key a provider echoes back (Gemini/custom-relay shape)', async () => {
    const nonSkKey = 'AIzaSyD-non-sk-key-1234567890';
    const gw = gateway(
      async () => new Response(`Incorrect API key provided: ${nonSkKey}`, { status: 401 }),
    );
    const token = await gw.issueSandboxProxyToken({
      actorId: 'operator',
      runId: 'run-scrub',
      nodeId: 'node-a',
      attempt: 1,
      budget: { maxTokens: 100 },
    });
    registerRunSecret('run-scrub', nonSkKey);

    const response = await gw.handleProxyRequest(
      new Request('http://control.test/api/internal/llm', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      }),
    );
    const body = await response.text();
    expect(body).not.toContain(nonSkKey);
    expect(body).toContain('***');
  });
});

/**
 * Issue #33 P1-7: the image tool sends `referencePaths`, but the `images/generations` protocol
 * this gateway speaks has no reference-image input. Silently dropping them (the old behaviour)
 * produced an unrelated image and reported success; the gateway must now degrade loudly.
 */
describe('handleImageRequest — referencePaths are not silently ignored', () => {
  it('returns a clear 501 when the caller sends reference images', async () => {
    let fetched = 0;
    const gw = gateway(async () => {
      fetched += 1;
      return new Response('{}', { status: 200 });
    });
    const token = await gw.issueSandboxProxyToken({
      actorId: 'operator',
      runId: 'run-img',
      nodeId: 'node-img',
      attempt: 1,
      budget: { maxTokens: 100 },
    });

    const response = await gw.handleImageRequest(
      new Request('http://control.test/api/llm/proxy/images', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'a logo', referencePaths: ['/workspace/input/shared/x.png'] }),
      }),
    );

    expect(response.status).toBe(501);
    const body = await response.text();
    expect(body).toContain('参考图');
    // The provider was never called with the references silently dropped.
    expect(fetched).toBe(0);
  });
});
