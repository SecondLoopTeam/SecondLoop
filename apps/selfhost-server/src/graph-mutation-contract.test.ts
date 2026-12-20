import { describe, expect, it } from 'vitest';
import type { GraphMutation } from '@secondloop/core';
import {
  validateEnvBindingKinds,
  validateStepConfigForAgent,
} from './graph-mutation-contract.js';

/**
 * Regression tests for the P0-1 #3 / P2-5 gates: a step binding may not relabel a real secret
 * as plain, and a host-owned (not merely prefixed) name is still rejected while common
 * business keys are allowed.
 */
describe('validateEnvBindingKinds', () => {
  const environment = [
    { key: 'FEISHU_WEBHOOK_SECRET', kind: 'secret' as const },
    { key: 'BRAND_NAME', kind: 'plain' as const },
  ];

  it('rejects a plain binding that points at a real secret', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's1',
        patch: { config: { envBindings: { LEAK: { kind: 'plain', ref: 'FEISHU_WEBHOOK_SECRET' } } } },
      } as unknown as GraphMutation,
    ];
    const error = validateEnvBindingKinds(mutations, environment);
    expect(error).not.toBeNull();
    expect(error).toContain('FEISHU_WEBHOOK_SECRET');
    expect(error).toContain('secret');
  });

  it('rejects a secret binding that points at a real plain variable', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: { id: 's2', config: { envBindings: { X: { kind: 'secret', ref: 'BRAND_NAME' } } } },
      } as unknown as GraphMutation,
    ];
    expect(validateEnvBindingKinds(mutations, environment)).toContain('plain');
  });

  it('rejects a plain binding whose localKey is a real secret even when its ref is plain (R2-P0-1)', () => {
    const env = [
      { key: 'P', kind: 'plain' as const },
      { key: 'S', kind: 'secret' as const },
    ];
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's5',
        patch: { config: { envBindings: { S: { kind: 'plain', ref: 'P' } } } },
      } as unknown as GraphMutation,
    ];
    const error = validateEnvBindingKinds(mutations, env);
    expect(error).not.toBeNull();
    expect(error).toContain('S');
    expect(error).toContain('plain');
  });

  it('allows a matching kind and skips an unknown ref', () => {
    const matching: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's3',
        patch: { config: { envBindings: { S: { kind: 'secret', ref: 'FEISHU_WEBHOOK_SECRET' } } } },
      } as unknown as GraphMutation,
    ];
    expect(validateEnvBindingKinds(matching, environment)).toBeNull();
    const unknownRef: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's4',
        patch: { config: { envBindings: { S: { kind: 'plain', ref: 'env.deadbeef' } } } },
      } as unknown as GraphMutation,
    ];
    expect(validateEnvBindingKinds(unknownRef, environment)).toBeNull();
  });
});

describe('validateStepConfigForAgent — business key names (P2-5)', () => {
  it('allows common business secret names such as OPENAI_API_KEY / SECRET_TOKEN / AWS_REGION', () => {
    for (const key of ['OPENAI_API_KEY', 'SECRET_TOKEN', 'AWS_REGION', 'ANTHROPIC_API_KEY']) {
      expect(
        validateStepConfigForAgent({ envBindings: { [key]: { kind: 'plain', ref: key } } }),
      ).toBeNull();
    }
  });

  it('still rejects the literal process.env and exact host-owned names', () => {
    expect(
      validateStepConfigForAgent({ envBindings: { 'process.env': { kind: 'plain', ref: 'x' } } }),
    ).not.toBeNull();
  });
});
