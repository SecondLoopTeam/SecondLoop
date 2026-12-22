import { describe, expect, it } from 'vitest';
import type { ModelView } from '../ports/catalog.js';
import type { ModelDescriptor, ModelTarget } from './types.js';

/**
 * AC5 structural guard: the runtime and management DTOs must not name an API key or an
 * endpoint. This is asserted twice — at compile time (a forbidden key makes the assertion
 * type `false`, which fails `tsc`) and at runtime (`Object.keys` on real shaped instances).
 */

type ForbiddenKey = 'apiKey' | 'api_key' | 'baseUrl' | 'base_url';
type HasNoForbiddenKey<T> = Extract<keyof T, ForbiddenKey> extends never ? true : false;

// These four lines are compile-time assertions: if any type below gained an `apiKey` /
// `baseUrl` field, the conditional resolves to `false` and `tsc` rejects the `= true`.
const _targetHasNoCredentialField: HasNoForbiddenKey<ModelTarget> = true;
const _descriptorHasNoCredentialField: HasNoForbiddenKey<ModelDescriptor> = true;
const _modelViewHasNoCredentialField: HasNoForbiddenKey<ModelView> = true;

function forbiddenKeys(value: object): string[] {
  const forbidden: ForbiddenKey[] = ['apiKey', 'api_key', 'baseUrl', 'base_url'];
  return Object.keys(value).filter((key) => (forbidden as string[]).includes(key));
}

describe('model DTO credential boundary', () => {
  it('ModelTarget carries no api key or endpoint', () => {
    const sample: ModelTarget = {
      modelId: 'm1',
      providerId: 'p1',
      providerName: '渠道',
      modelKey: 'gpt-4o',
      displayName: 'GPT-4o',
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
    };
    expect(forbiddenKeys(sample)).toEqual([]);
    // Compile-time guards are referenced so they are not tree-shaken away.
    expect([_targetHasNoCredentialField, _descriptorHasNoCredentialField, _modelViewHasNoCredentialField]).toEqual([
      true,
      true,
      true,
    ]);
  });

  it('ModelDescriptor carries no api key or endpoint', () => {
    const sample: ModelDescriptor = {
      modelId: 'm1',
      displayName: 'GPT-4o',
      modelKey: 'gpt-4o',
      kind: 'llm',
      providerName: '渠道',
      protocol: 'openai',
      capabilities: {
        vision: 'unknown',
        toolCall: true,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
      source: 'db',
    };
    expect(forbiddenKeys(sample)).toEqual([]);
  });

  it('ModelView carries no api key or endpoint', () => {
    const sample: ModelView = {
      id: 'm1',
      providerId: 'p1',
      providerName: '渠道',
      modelKey: 'gpt-4o',
      displayName: 'GPT-4o',
      kind: 'llm',
      protocol: 'openai',
      protocolInherited: true,
      capabilities: {
        vision: 'unknown',
        toolCall: true,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
      defaults: {},
      visionState: 'unknown',
      enabled: true,
      sortOrder: 0,
      source: 'db',
    };
    expect(forbiddenKeys(sample)).toEqual([]);
  });
});
