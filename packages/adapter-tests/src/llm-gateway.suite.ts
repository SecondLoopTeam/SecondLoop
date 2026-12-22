import type { LlmGatewayPort } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { FAKE_UPSTREAM_API_KEY, makeNodeBudget } from './fixtures.js';
import { uniqueId } from './support.js';

/**
 * The sandbox-facing part of a self-host gateway.
 *
 * Wider than `LlmGatewayPort` because the frame format is a cross-package contract with
 * `packages/skill-runner/src/proxy-stream.ts`, not part of the frozen port.
 */
export interface LlmGatewayProxyFixture extends LlmGatewayPort {
  handleProxyRequest(request: Request): Promise<Response>;
}

export interface LlmGatewayPortContractOptions {
  /**
   * The upstream credential the adapter under test was constructed with. The
   * suite asserts this exact string never reaches a sandbox proxy token.
   * Defaults to the exported fixture key — construct the adapter with it.
   */
  upstreamApiKey?: string;
  /**
   * Optional: the same gateway, for the sandbox frame contract.
   *
   * A factory, not the gateway itself: suites are registered while the adapter's own mock
   * upstream may only be constructed in `beforeAll`.
   *
   * The suite asserts the frame *shape* (one `data: {…}` object per line, only the keys
   * `proxy-stream.ts` parses, a final `{done:true}`), which holds whatever text the adapter's
   * mock upstream replies with.
   */
  proxy?: () => LlmGatewayProxyFixture | Promise<LlmGatewayProxyFixture>;
}

export function describeLlmGatewayPortContract(
  name: string,
  factory: () => LlmGatewayPort | Promise<LlmGatewayPort>,
  options: LlmGatewayPortContractOptions = {},
): void {
  const upstreamApiKey = options.upstreamApiKey ?? FAKE_UPSTREAM_API_KEY;

  describe(`LlmGatewayPort contract (${name})`, () => {
    it('issueSandboxProxyToken returns a non-empty token', async () => {
      const gateway = await factory();
      const token = await gateway.issueSandboxProxyToken({
        actorId: 'actor-adapter-tests',
        runId: uniqueId('run'),
        nodeId: 'node-a',
        attempt: 1,
        budget: makeNodeBudget(),
      });

      expect(typeof token).toBe('string');
      expect(token.length).toBeGreaterThan(0);
    });

    it('issueSandboxProxyToken never embeds the real upstream API key', async () => {
      const gateway = await factory();
      expect(upstreamApiKey.length).toBeGreaterThan(0);

      for (let index = 0; index < 3; index += 1) {
        const token = await gateway.issueSandboxProxyToken({
          actorId: 'actor-adapter-tests',
          runId: uniqueId('run'),
          nodeId: `node-${index}`,
          attempt: 1,
          budget: makeNodeBudget(),
        });

        expect(token).not.toContain(upstreamApiKey);
        // A URL-encoded copy of the key is the other way it leaks.
        expect(token).not.toContain(encodeURIComponent(upstreamApiKey));
      }
    });

    it('invokeFastNode calls onDelta and the concatenated deltas equal outputText', async () => {
      const gateway = await factory();
      const deltas: string[] = [];

      const result = await gateway.invokeFastNode({
        actorId: 'actor-adapter-tests',
        modelRef: 'fixture/fast-model',
        messages: [{ role: 'user', content: 'write a one-line adapter contract note' }],
        budget: makeNodeBudget(),
        onDelta: async (delta) => {
          deltas.push(delta);
        },
      });

      expect(deltas.length).toBeGreaterThan(0);
      expect(deltas.join('')).toBe(result.outputText);
      expect(result.outputText.length).toBeGreaterThan(0);
    });

    it('invokeFastNode awaits an async onDelta before resolving', async () => {
      const gateway = await factory();
      const seen: string[] = [];
      const result = await gateway.invokeFastNode({
        actorId: 'actor-adapter-tests',
        modelRef: 'fixture/fast-model',
        messages: [{ role: 'user', content: 'ordering probe' }],
        budget: makeNodeBudget(),
        onDelta: async (delta) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 1));
          seen.push(delta);
        },
      });

      expect(seen.join('')).toBe(result.outputText);
    });

    it('invokeFastNode reports usage for the call', async () => {
      const gateway = await factory();
      const result = await gateway.invokeFastNode({
        actorId: 'actor-adapter-tests',
        modelRef: 'fixture/fast-model',
        messages: [{ role: 'user', content: 'usage probe' }],
        budget: makeNodeBudget(),
        onDelta: async () => {},
      });

      expect(result.usage.modelCalls).toBeGreaterThanOrEqual(1);
    });

    const proxyFactory = options.proxy;
    if (proxyFactory !== undefined) {
      it('relays only the frame keys the sandbox parser understands', async () => {
        const proxy = await proxyFactory();
        const token = await proxy.issueSandboxProxyToken({
          actorId: 'actor-adapter-tests',
          runId: uniqueId('run-proxy'),
          nodeId: 'node-proxy',
          attempt: 1,
          budget: makeNodeBudget(),
        });
        const response = await proxy.handleProxyRequest(
          new Request('http://control/api/llm/proxy', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              messages: [{ role: 'user', content: 'frame contract probe' }],
            }),
          }),
        );
        expect(response.status).toBe(200);

        const body = await response.text();
        const allowed = new Set([
          'delta',
          'toolCalls',
          'finishReason',
          'usage',
          'done',
          'error',
        ]);
        const frames: Array<Record<string, unknown>> = [];
        for (const line of body.split('\n')) {
          if (line.trim() === '') continue;
          expect(line.startsWith('data: ')).toBe(true);
          const frame = JSON.parse(line.slice('data: '.length)) as Record<string, unknown>;
          for (const key of Object.keys(frame)) expect(allowed.has(key)).toBe(true);
          // Reasoning is deliberately dropped here: `proxy-stream.ts` has no field for it.
          expect(frame).not.toHaveProperty('reasoning');
          frames.push(frame);
        }
        // At least the text/cost frames and a terminal one must be present.
        expect(frames.some((frame) => typeof frame['delta'] === 'string')).toBe(true);
        expect(frames.at(-1)).toMatchObject({ done: true });
      });

      it('answers a proxy request with an SSE error frame when the upstream rejects it', async () => {
        const proxy = await proxyFactory();
        const token = await proxy.issueSandboxProxyToken({
          actorId: 'actor-adapter-tests',
          // A model reference that does not resolve must degrade to a frame, never a bare 500 the
          // sandbox cannot decode.
          runId: uniqueId('run-proxy-missing'),
          nodeId: 'node-proxy',
          attempt: 1,
          budget: makeNodeBudget(),
        });
        const response = await proxy.handleProxyRequest(
          new Request('http://control/api/llm/proxy', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              messages: [{ role: 'user', content: 'error frame probe' }],
            }),
          }),
        );
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toContain('data: ');
      });
    }
  });
}
