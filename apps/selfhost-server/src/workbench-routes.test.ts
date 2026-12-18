import { describe, expect, it } from 'vitest';
import type { BrowserProfileSummary, GraphIR } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { agentMutate } from './workbench-routes.js';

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

function makeDeps(captured: string[], profiles?: BrowserProfileSummary[]): Dependencies {
  return {
    config: {
      workspaceId: 'ws-test',
      actorId: 'operator',
      signingSecret: 'secret',
      skillsRoot: '/definitely/not/a/skills/dir',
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
});
