import { describe, expect, it } from 'vitest';
import type { ModelTarget } from '@secondloop/core';
import { createModelTransport, ModelTransportError } from '../src/model-transport.js';

/**
 * A network-level failure has no HTTP status, so the operator must not see a raw English
 * `fetch failed`. The text probe and image generation share one Chinese message (Issue #62 UXR).
 */

const NETWORK_MESSAGE = '无法连接渠道，请检查接口地址或网络';

function target(overrides: Partial<ModelTarget> = {}): ModelTarget {
  return {
    modelId: 'm1',
    providerId: 'p1',
    providerName: 'relay',
    modelKey: 'relay/model',
    displayName: 'model',
    kind: 'llm',
    protocol: 'openai',
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: false, tiers: [] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaults: {},
    enabled: true,
    ...overrides,
  };
}

/** A fetch that rejects the way Node's fetch does when the host is unreachable. */
const networkFetch: typeof fetch = async () => {
  throw new TypeError('fetch failed');
};

describe('network failure message', () => {
  it('probeText returns one Chinese line and never echoes `fetch failed`', async () => {
    const transport = createModelTransport({ fetchImpl: networkFetch, retryDelayMs: 0 });
    const result = await transport.probeText(target(), { apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1' });
    expect(result.ok).toBe(false);
    expect(result.message).toBe(NETWORK_MESSAGE);
    expect(result.message).not.toContain('fetch failed');
  });

  it('listModels maps a network throw to one Chinese line and never echoes `fetch failed`', async () => {
    const transport = createModelTransport({ fetchImpl: networkFetch, retryDelayMs: 0 });
    let caught: unknown;
    try {
      await transport.listModels(
        { protocol: 'openai' },
        { apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1' },
        'http://127.0.0.1:1/v1',
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ModelTransportError);
    expect((caught as Error).message).toBe(NETWORK_MESSAGE);
    expect((caught as Error).message).not.toContain('fetch failed');
  });

  it('listModels maps a timeout to a Chinese message', async () => {
    const timeoutFetch: typeof fetch = async () => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    };
    const transport = createModelTransport({ fetchImpl: timeoutFetch, retryDelayMs: 0 });
    let caught: unknown;
    try {
      await transport.listModels(
        { protocol: 'openai' },
        { apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1' },
        'http://127.0.0.1:1/v1',
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ModelTransportError);
    expect((caught as Error).message).toBe('拉取模型列表超时，请检查接口地址或网络');
    expect((caught as Error).message).not.toContain('timeout');
  });

  it('generateImage maps a network throw to the same Chinese message', async () => {
    const transport = createModelTransport({ fetchImpl: networkFetch, retryDelayMs: 0 });
    const imageTarget: ModelTarget = {
      ...target(),
      kind: 'image',
      capabilities: {
        vision: 'unknown',
        toolCall: false,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['image'],
      },
    };
    let caught: unknown;
    try {
      await transport.generateImage(
        imageTarget,
        { apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1' },
        { prompt: 'a lake' },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ModelTransportError);
    expect((caught as Error).message).toBe(NETWORK_MESSAGE);
    expect((caught as Error).message).not.toContain('fetch failed');
  });
});
