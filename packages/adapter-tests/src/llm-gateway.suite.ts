import type { LlmGatewayPort } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { FAKE_UPSTREAM_API_KEY, makeNodeBudget } from './fixtures.js';
import { uniqueId } from './support.js';

export interface LlmGatewayPortContractOptions {
  /**
   * The upstream credential the adapter under test was constructed with. The
   * suite asserts this exact string never reaches a sandbox proxy token.
   * Defaults to the exported fixture key — construct the adapter with it.
   */
  upstreamApiKey?: string;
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
  });
}
