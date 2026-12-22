import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserProfileSummary, GraphIR } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import * as skillsModule from './skills.js';
import { agentMutate, validateBlackboardForStore } from './workbench-routes.js';

vi.mock('./skills.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./skills.js')>();
  return {
    ...actual,
    listSkills: vi.fn(actual.listSkills),
    listProvenanceSkills: vi.fn(actual.listProvenanceSkills),
    listSkillCatalog: vi.fn(actual.listSkillCatalog),
  };
});

/**
 * The drawer's one-shot "让 AI 改" endpoint.
 *
 * `workflow-routes` and the streaming chat both learned to hand the model the operator's real
 * account connections; this path was the one left behind, so an instruction like "bind the
 * douyin test account" always ran against an empty account context. These tests pin the
 * wiring: the shared reader's summary must reach the prompt.
 */

const EMPTY: GraphIR = {
  graphId: 'g1',
  version: 1,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 1,
};

function makeDeps(
  captured: string[],
  profiles?: BrowserProfileSummary[],
  skillsRoot = '/definitely/not/a/skills/dir',
): Dependencies {
  return {
    config: {
      workspaceId: 'ws-test',
      actorId: 'operator',
      signingSecret: 'secret',
      skillsRoot,
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    workflows: {
      async latest() {
        return { graphId: 'g1' };
      },
    },
    workbench: {
      async load() {
        return {
          graph: EMPTY,
          blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' },
          positions: {},
          revision: 2,
        };
      },
    },
    llmGateway: {
      async invokeFastNode(params: { messages: Array<{ content: unknown }> }) {
        captured.push(String(params.messages[0]?.content ?? ''));
        return { outputText: JSON.stringify({ summary: '', mutations: [] }) };
      },
    },
    ...(profiles === undefined
      ? {}
      : { browserProfileStore: { listProfiles: async () => profiles } }),
  } as unknown as Dependencies;
}

describe('validateBlackboardForStore', () => {
  it('accepts a v1 snapshot and normalises it to V2', () => {
    const result = validateBlackboardForStore({
      version: 1,
      entries: { topic: '冷萃咖啡' },
      assetUris: { 'logo.png': 'sl://local/uploads/logo.png' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // v1 entries become non-secret params; the legacy assetUris fold into uploaded assets.
    expect(result.blackboard.params).toEqual([{ key: 'topic', secret: false }]);
    expect(result.blackboard.assets).toHaveLength(1);
    expect(result.blackboard.assets[0]).toMatchObject({ name: 'logo.png', uploaded: true });
  });

  it('rejects a non-object payload', () => {
    expect(validateBlackboardForStore(null).ok).toBe(false);
    expect(validateBlackboardForStore('x').ok).toBe(false);
  });

  it('rejects entries that are not key-value objects', () => {
    const result = validateBlackboardForStore({ entries: ['a'] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/entries/u);
  });

  it('rejects a secret plaintext stored in entries', () => {
    const result = validateBlackboardForStore({
      entries: { dbPassword: 'hunter2' },
      params: [{ key: 'dbPassword', secret: true }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/敏感参数/u);
  });

  it('rejects a malformed secretRef', () => {
    const result = validateBlackboardForStore({
      entries: {},
      secretRefs: { dbPassword: { vaultId: 'v1', version: 'x', filled: true } },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/secretRefs/u);
  });
});

describe('agentMutate', () => {
  it('passes real account connections into the one-shot agent prompt (M-3)', async () => {
    const captured: string[] = [];
    const deps = makeDeps(captured, [
      {
        id: 'p1',
        workspaceId: 'ws-test',
        ownerActorId: 'operator',
        profileKey: 'douyin-test',
        displayName: '抖音测试号',
        startUrl: 'https://www.douyin.com',
        allowedDomains: ['douyin.com'],
        status: 'active',
        stateVersion: 0,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ]);

    await agentMutate(deps, {
      scope: { kind: 'graph' },
      instruction: '用我的抖音测试号抓取热门视频',
      baseRevision: 2,
      graphId: 'g1',
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain('可用账号连接');
    expect(captured[0]).toContain('douyin-test');
    expect(captured[0]).toContain('抖音测试号');
  });

  it('still works with no browserProfileStore (empty context, no crash)', async () => {
    const captured: string[] = [];
    const deps = makeDeps(captured);

    await agentMutate(deps, {
      scope: { kind: 'graph' },
      instruction: 'x',
      baseRevision: 2,
      graphId: 'g1',
    });

    expect(captured[0]).toContain('（暂无）');
  });

  it('scans the skill catalog once and passes provenance skills to the proposer (Issue #51 F3-A)', async () => {
    const catalogSpy = vi.mocked(skillsModule.listSkillCatalog);
    const skillsSpy = vi.mocked(skillsModule.listSkills);
    const provenanceSpy = vi.mocked(skillsModule.listProvenanceSkills);
    catalogSpy.mockClear();
    skillsSpy.mockClear();
    provenanceSpy.mockClear();

    const captured: string[] = [];
    const root = await mkdtemp(join(tmpdir(), 'sl-agent-mutate-skills-'));
    try {
      await mkdir(join(root, 'base-skill'));
      await writeFile(
        join(root, 'base-skill', 'SKILL.md'),
        [
          '---',
          'name: base-skill',
          'description: 底板',
          'role: base',
          'executionTier: agentic',
          'inputs: []',
          'outputs: []',
          'configSchema: []',
          '---',
          '',
          '# 底板原文',
        ].join('\n'),
      );
      const deps = makeDeps(captured, undefined, root);
      await agentMutate(deps, {
        scope: { kind: 'graph' },
        instruction: 'x',
        baseRevision: 2,
        graphId: 'g1',
      });

      expect(catalogSpy).toHaveBeenCalledTimes(1);
      expect(skillsSpy).not.toHaveBeenCalled();
      expect(provenanceSpy).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
describe('agentMutate signal propagation', () => {
  it('threads the request AbortSignal into the agent gateway call', async () => {
    const captured: string[] = [];
    const deps = makeDeps(captured);
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    (deps as unknown as { llmGateway: { invokeFastNode: (params: { signal?: AbortSignal }) => Promise<unknown> } }).llmGateway = {
      async invokeFastNode(params: { signal?: AbortSignal }) {
        seenSignal = params.signal;
        return { outputText: JSON.stringify({ summary: '', mutations: [] }) };
      },
    };

    await agentMutate(deps, {
      scope: { kind: 'graph' },
      instruction: '加一个封面步骤',
      baseRevision: 2,
      graphId: 'g1',
      signal: controller.signal,
    });

    expect(seenSignal).toBe(controller.signal);
  });
});
