import { describe, expect, it } from 'vitest';
import type { GraphIR } from '../contracts/graph.js';
import type { EnvironmentRefCandidate } from './env-resolution.js';
import {
  collectEnvReferences,
  evaluateMissingEnvBindings,
  resolveEnvironmentRef,
} from './env-resolution.js';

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


describe('collectEnvReferences (Issue #203 shared scanner)', () => {
  it('collects explicit env tokens and ignores escaped ones and non-env tokens', () => {
    const keys = collectEnvReferences(
      'A {{env:ONE}} B \\{{env:ESCAPED}} C {{ env:TWO }} {{param:NOT_ENV}} {{env:}}',
    );
    expect([...keys]).toEqual(['ONE', 'TWO']);
  });

  it('tolerates empty and missing text', () => {
    expect(collectEnvReferences(null).size).toBe(0);
    expect(collectEnvReferences(undefined).size).toBe(0);
    expect(collectEnvReferences('').size).toBe(0);
  });

  it('does not treat a double-backslash-prefixed token as a live reference', () => {
    // Runtime scanner semantics: the backslash immediately before `{{` escapes the token; with
    // two backslashes the second one is the immediate escape, matching replaceEnvTokens.
    expect([...collectEnvReferences('\\\\{{env:DOUBLE}} {{env:REAL}}')]).toEqual(['REAL']);
  });
});

describe('evaluateMissingEnvBindings (Issue #203 pre-trial gaps)', () => {
  function graphWithStep(): GraphIR {
    return {
      graphId: 'g-env',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'step-1',
          nodeType: 'step',
          label: '生成文案',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: {
            skillId: 'copy',
            skillVersion: '1',
            variant: {
              skillMarkdown: '使用 {{env:VARIANT_KEY}}',
              scripts: { 'run.mjs': 'console.log("ok")' },
            },
          },
          inputs: [],
          outputs: [],
          config: {
            prompt: 'Hi {{env:BRAND_NAME}} \\{{env:ESCAPED}} token={{env:TOKEN}}',
            envBindings: {
              BRAND_NAME: { kind: 'plain', ref: 'BRAND_NAME' },
              API_KEY: { kind: 'secret', ref: 'API_KEY' },
              READY_SECRET: { kind: 'secret', ref: 'vault-ready' },
            },
          },
          budget: { maxTokens: 100 },
        },
      ],
      edges: [],
    } as unknown as GraphIR;
  }

  it('aggregates envBindings, env references and secretRefs into structured gaps', () => {
    const gaps = evaluateMissingEnvBindings({
      graph: graphWithStep(),
      blackboard: {
        entries: { PLAIN_ENTRY: 'ready' },
        params: [{ key: 'SHARED_SECRET', secret: true }],
        secretRefs: {
          SHARED_SECRET: { vaultId: 'vault-unfilled', version: 1, filled: false },
          READY_SECRET: { vaultId: 'vault-ready', version: 1, filled: true },
        },
      },
      environment: [{ key: 'BRAND_NAME', kind: 'plain', filled: true }],
    });

    const find = (source: string, key: string) =>
      gaps.find((gap) => gap.source === source && gap.key === key);

    expect(find('envBindings', 'BRAND_NAME')).toBeUndefined();
    expect(find('envBindings', 'vault-ready')).toBeUndefined();
    expect(find('envBindings', 'API_KEY')).toMatchObject({
      key: 'API_KEY',
      kind: 'secret',
      source: 'envBindings',
      nodeId: 'step-1',
    });
    expect(find('envReference', 'TOKEN')).toMatchObject({
      key: 'TOKEN',
      source: 'envReference',
      nodeId: 'step-1',
      kind: 'secret',
    });
    expect(find('envReference', 'VARIANT_KEY')).toMatchObject({
      key: 'VARIANT_KEY',
      source: 'envReference',
      nodeId: 'step-1',
    });
    expect(find('envReference', 'BRAND_NAME')).toBeUndefined();
    expect(find('envReference', 'ESCAPED')).toBeUndefined();
    expect(find('secretRefs', 'SHARED_SECRET')).toMatchObject({
      key: 'SHARED_SECRET',
      kind: 'secret',
      source: 'secretRefs',
    });
    expect(find('secretRefs', 'READY_SECRET')).toBeUndefined();
    for (const gap of gaps) expect(gap.reason.length).toBeGreaterThan(0);
  });

  it('marks references missing when a filled value is not available in any layer', () => {
    const gaps = evaluateMissingEnvBindings({
      graph: graphWithStep(),
      environment: { API_KEY: { key: 'API_KEY', kind: 'secret', status: 'pending' } },
    });
    expect(gaps.some((gap) => gap.key === 'API_KEY' && gap.source === 'envBindings')).toBe(true);
    expect(gaps.some((gap) => gap.key === 'TOKEN' && gap.source === 'envReference')).toBe(true);
  });
});


describe('evaluateMissingEnvBindings alias priority and escapes (Issue #203 review fixes)', () => {
  function graphWith(config: Record<string, unknown>): GraphIR {
    return {
      graphId: 'g-alias',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'step-1',
          nodeType: 'step',
          label: '写文案',
          kind: 'light',
          executionTier: 'fast',
          lightSpec: { mode: 'inline_prompt', prompt: '写' },
          inputs: [],
          outputs: [],
          config,
          budget: { maxTokens: 100 },
        },
      ],
      edges: [],
    } as unknown as GraphIR;
  }

  it('treats LOCAL -> REMOTE as filled when the target REMOTE is filled', () => {
    const gaps = evaluateMissingEnvBindings({
      graph: graphWith({
        prompt: '使用 {{env:LOCAL}}',
        envBindings: { LOCAL: { kind: 'plain', ref: 'REMOTE' } },
      }),
      blackboard: { entries: { REMOTE: '已填写的目标值' } },
    });
    expect(gaps).toEqual([]);
  });

  it('reports both binding and interpolation gaps when the alias target is missing', () => {
    const gaps = evaluateMissingEnvBindings({
      graph: graphWith({
        prompt: '使用 {{env:LOCAL}}',
        envBindings: { LOCAL: { kind: 'plain', ref: 'REMOTE' } },
      }),
      blackboard: { entries: {} },
    });
    expect(gaps.some((gap) => gap.source === 'envBindings' && gap.key === 'REMOTE')).toBe(true);
    expect(gaps.some((gap) => gap.source === 'envReference' && gap.key === 'LOCAL')).toBe(true);
  });

  it('does not let a same-named blackboard item mask a missing explicit binding target', () => {
    const gaps = evaluateMissingEnvBindings({
      graph: graphWith({
        prompt: '使用 {{env:LOCAL}}',
        envBindings: { LOCAL: { kind: 'plain', ref: 'REMOTE' } },
      }),
      // The local alias key is filled in the blackboard, but the explicit target REMOTE is not.
      blackboard: { entries: { LOCAL: '无关同名黑板项' } },
    });
    expect(gaps.some((gap) => gap.source === 'envBindings' && gap.key === 'REMOTE')).toBe(true);
    expect(gaps.some((gap) => gap.source === 'envReference' && gap.key === 'LOCAL')).toBe(true);
  });

  it('accepts an alias filled from environment metadata when no blackboard target exists', () => {
    const gaps = evaluateMissingEnvBindings({
      graph: graphWith({
        prompt: '使用 {{env:LOCAL}}',
        envBindings: { LOCAL: { kind: 'secret', ref: 'REMOTE_SECRET' } },
      }),
      environment: [{ key: 'REMOTE_SECRET', kind: 'secret', filled: true }],
    });
    expect(gaps).toEqual([]);
  });

  it('ignores double-backslash escaped tokens in step prompt interpolation', () => {
    const gaps = evaluateMissingEnvBindings({
      graph: graphWith({ prompt: '字面量 \\\\{{env:DOUBLE_ESCAPED}}' }),
    });
    expect(gaps).toEqual([]);
  });
});


describe('evaluateMissingEnvBindings explicit secret binding vaultId matching (R1 review fix)', () => {
  function graphWith(config: Record<string, unknown>): GraphIR {
    return {
      graphId: 'g-secret-binding',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'step-1',
          nodeType: 'step',
          label: '写文案',
          kind: 'light',
          executionTier: 'fast',
          lightSpec: { mode: 'inline_prompt', prompt: '写' },
          inputs: [],
          outputs: [],
          config,
          budget: { maxTokens: 100 },
        },
      ],
      edges: [],
    } as unknown as GraphIR;
  }

  it('does not treat a same-named shared secret key as a filled explicit secret binding', () => {
    const gaps = evaluateMissingEnvBindings({
      graph: graphWith({
        prompt: '{{env:ALIAS}} 与 {{env:SHARED_SECRET}}',
        envBindings: { ALIAS: { kind: 'secret', ref: 'SHARED_SECRET' } },
      }),
      blackboard: {
        params: [{ key: 'SHARED_SECRET', secret: true }],
        secretRefs: {
          SHARED_SECRET: { vaultId: 'vault-shared', version: 1, filled: true },
        },
      },
    });
    expect(gaps.some((gap) => gap.source === 'envBindings' && gap.key === 'SHARED_SECRET')).toBe(true);
    expect(gaps.some((gap) => gap.source === 'envReference' && gap.key === 'ALIAS')).toBe(true);
    // No explicit binding on SHARED_SECRET itself: the normal workflow key path stays filled.
    expect(gaps.some((gap) => gap.source === 'envReference' && gap.key === 'SHARED_SECRET')).toBe(false);
  });
});
