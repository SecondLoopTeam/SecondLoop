import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  PortSpec,
  StepNode,
} from '../contracts/graph.js';
import { projectLegacyBrowserConfig } from './config-compat.js';
import { computeInputHash, effectiveNodeConfig } from './input-hash.js';
import { planExecution, plannedSteps } from './plan.js';

const DEFAULT_OBJECTIVE = "Complete the operator's web task and organize the results.";

describe('projectLegacyBrowserConfig', () => {
  it('folds a natural-language scope into objective and drops maxPages', () => {
    const legacy = {
      scope:
        '仅抓取指定用户主页的最新 20 条公开视频及其点赞数，不登录、不点赞、不评论、不关注，不采集其他用户数据。',
      maxPages: 25,
      objective: '整理该用户的公开视频列表。',
    };

    const projected = projectLegacyBrowserConfig(legacy);

    expect(projected).toEqual({
      objective:
        '整理该用户的公开视频列表。\n范围说明（仅作任务背景，不构成访问限制）：仅抓取指定用户主页的最新 20 条公开视频及其点赞数，不登录、不点赞、不评论、不关注，不采集其他用户数据。',
    });
    expect('scope' in projected).toBe(false);
    expect('maxPages' in projected).toBe(false);
    expect('targetUrl' in projected).toBe(false);
    expect('allowedDomains' in projected).toBe(false);
  });

  it('folds a domain-array scope into objective without turning it into allowedDomains', () => {
    const projected = projectLegacyBrowserConfig({
      scope: ['douyin.com', '*.douyin.com'],
      objective: '收集公开视频。',
    });

    expect(projected).toEqual({
      objective:
        '收集公开视频。\n范围说明（仅作任务背景，不构成访问限制）：douyin.com、*.douyin.com',
    });
    expect('scope' in projected).toBe(false);
    expect('allowedDomains' in projected).toBe(false);
  });

  it('folds targetUrl and drops maxPages', () => {
    const projected = projectLegacyBrowserConfig({
      targetUrl: 'https://www.douyin.com/user/abc',
      maxPages: 3,
      objective: '读取视频列表。',
    });

    expect(projected).toEqual({
      objective: '读取视频列表。\n起始网址参考：https://www.douyin.com/user/abc',
    });
    expect('targetUrl' in projected).toBe(false);
    expect('maxPages' in projected).toBe(false);
  });

  it('is idempotent', () => {
    const once = projectLegacyBrowserConfig({
      targetUrl: 'https://example.com',
      scope: '公开页面',
      maxPages: 5,
      objective: '读取标题。',
    });
    const twice = projectLegacyBrowserConfig(once);
    expect(twice).toBe(once);
    expect(twice).toEqual(once);
  });

  it('returns a config without legacy keys unchanged (fast path)', () => {
    const fresh = { objective: '读取列表页。', browserProfileKey: 'main' };
    const projected = projectLegacyBrowserConfig(fresh);
    expect(projected).toBe(fresh);
    expect(projected).toEqual({ objective: '读取列表页。', browserProfileKey: 'main' });
  });

  it('falls back to a default objective when none survives projection', () => {
    expect(projectLegacyBrowserConfig({ maxPages: 10 })).toEqual({
      objective: DEFAULT_OBJECTIVE,
    });
    expect(projectLegacyBrowserConfig({ scope: '   ', objective: '  ' })).toEqual({
      objective: DEFAULT_OBJECTIVE,
    });
  });
});

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: { ...MD } };
}

function artifactNode(id: string): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType: { ...MD } };
}

function graphWithStepConfig(config: Record<string, unknown>): GraphIR {
  const step: StepNode = {
    id: 's-web',
    nodeType: 'step',
    label: 's-web',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
    inputs: [port('in')],
    outputs: [port('out')],
    config,
    budget: { maxTokens: 8192 },
  };
  const edges: BipartiteEdge[] = [
    {
      id: 'e-in',
      source: 'a-entry',
      target: 's-web',
      direction: 'artifact_to_step',
      slot: 'in',
      kind: 'data',
    },
    {
      id: 'e-out',
      source: 's-web',
      target: 'a-out',
      direction: 'step_to_artifact',
      slot: 'out',
      kind: 'data',
    },
  ];
  return {
    graphId: 'graph-compat',
    version: 1,
    nodes: [artifactNode('a-entry'), step, artifactNode('a-out')],
    edges,
    blackboardSchemaVersion: 1,
  };
}

describe('planExecution legacy browser config projection', () => {
  it('projects before computing the input hash', () => {
    const graph = graphWithStepConfig({
      targetUrl: 'https://example.com',
      maxPages: 4,
      scope: ['example.com'],
      objective: '读取列表。',
    });
    const plan = planExecution({
      graph,
      blackboardContentHash: 'bb',
      artifactsByNode: new Map(),
      startNodeIds: ['a-entry'],
    });
    const [planned] = plannedSteps(plan);
    expect(planned?.effectiveConfig).toEqual({
      objective:
        '读取列表。\n起始网址参考：https://example.com\n范围说明（仅作任务背景，不构成访问限制）：example.com',
    });
    expect(planned?.inputHash).toBe(
      computeInputHash({
        upstreamArtifactHashes: [],
        sourceIdentity: 'skill:browser-agent@1.0.0',
        nodeConfig: planned?.effectiveConfig ?? {},
        blackboardContentHash: 'bb',
        humanRevisionInstructions: [],
        loopIteration: 0,
      }),
    );
  });

  it('leaves a fresh config byte-for-byte identical', () => {
    const graph = graphWithStepConfig({ objective: '读取列表。' });
    const plan = planExecution({
      graph,
      blackboardContentHash: 'bb',
      artifactsByNode: new Map(),
      startNodeIds: ['a-entry'],
    });
    const [planned] = plannedSteps(plan);
    const node = graph.nodes.find((candidate) => candidate.id === 's-web') as StepNode;
    expect(planned?.effectiveConfig).toEqual({ objective: '读取列表。' });
    expect(planned?.effectiveConfig).toEqual(effectiveNodeConfig(node));
  });
});
