import { describe, expect, it } from 'vitest';
import type { EnvironmentRefCandidate } from './env-resolution.js';
import { resolveEnvironmentRef } from './env-resolution.js';

/**
 * The single environment resolution rule (Issue #47 §3).
 *
 * These tests pin the one thing every runtime / builder path depends on: step explicit >
 * workflow shared parameter > global environment variable, with the winning layer labelled so
 * the UI can say "来自全局" vs "本工作流已覆盖全局". They also pin the fail-closed `null`.
 */

const plain = (ref: string): EnvironmentRefCandidate => ({ kind: 'plain', ref });
const secret = (ref: string): EnvironmentRefCandidate => ({ kind: 'secret', ref });

describe('resolveEnvironmentRef precedence', () => {
  it('prefers a step explicit binding over workflow and global', () => {
    const result = resolveEnvironmentRef({
      key: 'BRAND_NAME',
      stepConfig: { envBindings: { BRAND_NAME: plain('step:brand') } },
      workflowParams: { BRAND_NAME: plain('workflow:brand') },
      globalMeta: { BRAND_NAME: plain('global:brand') },
    });
    expect(result).toEqual({ source: 'step', kind: 'plain', ref: 'step:brand' });
  });

  it('falls back to the workflow shared parameter over the global variable', () => {
    const result = resolveEnvironmentRef({
      key: 'BRAND_NAME',
      workflowParams: { BRAND_NAME: plain('workflow:brand') },
      globalMeta: { BRAND_NAME: plain('global:brand') },
    });
    expect(result).toEqual({ source: 'workflow', kind: 'plain', ref: 'workflow:brand' });
  });

  it('falls back to the global variable when no higher layer defines the key', () => {
    const result = resolveEnvironmentRef({
      key: 'FEISHU_WEBHOOK_SECRET',
      globalMeta: { FEISHU_WEBHOOK_SECRET: secret('env.vault-1') },
    });
    expect(result).toEqual({ source: 'global', kind: 'secret', ref: 'env.vault-1' });
  });

  it('returns null when no layer defines the key (fail-closed)', () => {
    expect(
      resolveEnvironmentRef({
        key: 'MISSING',
        stepConfig: { envBindings: { OTHER: plain('x') } },
        workflowParams: { ANOTHER: plain('y') },
        globalMeta: { SOMETHING: plain('z') },
      }),
    ).toBeNull();
  });

  it('does not treat an inherited object member as a configured key', () => {
    expect(
      resolveEnvironmentRef({
        key: 'toString',
        workflowParams: {},
        globalMeta: {},
      }),
    ).toBeNull();
  });

  it('returns null for an empty key', () => {
    expect(resolveEnvironmentRef({ key: '', globalMeta: { '': plain('x') } })).toBeNull();
  });

  it('tolerates absent layers', () => {
    expect(resolveEnvironmentRef({ key: 'K' })).toBeNull();
    expect(resolveEnvironmentRef({ key: 'K', stepConfig: null, workflowParams: null })).toBeNull();
  });
});
