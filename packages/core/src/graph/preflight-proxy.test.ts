import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  DataTypeSpec,
  GraphIR,
  GraphNode,
  PortSpec,
  SettingsResponse,
  SkillSummary,
  StepNode,
} from '../index.js';
import type { PreflightInput, PreflightProxyInput } from '../contracts/preflight.js';
import { evaluatePreflight } from './preflight.js';

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: MD };
}

function artifact(id: string, label: string): ArtifactNode {
  return { id, nodeType: 'artifact', label, dataType: MD };
}

function skill(name: string, allowedTools: string[]): SkillSummary {
  return {
    uri: `skill://${name}`,
    name,
    description: '',
    role: 'business',
    allowedTools,
    executionTier: 'agentic',
    inputs: [],
    outputs: [],
    configSchema: [],
  };
}

function settings(): SettingsResponse {
  const view = {
    protocol: 'openai' as const,
    baseUrl: 'https://example.com/v1',
    defaultModel: 'model',
    hasApiKey: true,
    source: 'ui' as const,
    inheritAgent: false,
    advancedParams: {},
  };
  return {
    agent: view,
    fastText: view,
    image: view,
    ready: { agent: true, fastText: true, image: true },
  };
}

/** A single browser skill step wired between an entry and an output artifact. */
function browserStepGraph(config: Record<string, unknown>, id = 'step-browse'): GraphIR {
  const node: StepNode = {
    id,
    nodeType: 'step',
    label: '抓取站点',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'browser-skill', skillVersion: '1.0.0' },
    inputs: [port('in')],
    outputs: [port('out')],
    config,
    budget: { maxTokens: 8192 },
  };
  const entry = artifact(`${id}-entry`, '入口');
  const out = artifact(`${id}-out`, '产物');
  const nodes: GraphNode[] = [entry, node, out];
  return {
    graphId: 'graph-proxy-preflight',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes,
    edges: [
      {
        id: `${id}-e-in`,
        source: entry.id,
        target: id,
        direction: 'artifact_to_step',
        slot: 'in',
        kind: 'data',
      },
      {
        id: `${id}-e-out`,
        source: id,
        target: out.id,
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ],
  };
}

function input(
  graph: GraphIR,
  proxy?: PreflightProxyInput,
): PreflightInput {
  return {
    graph,
    settings: settings(),
    skills: [skill('browser-skill', ['browser_goto'])],
    skillsUnavailable: false,
    browserProfiles: [],
    ...(proxy === undefined ? {} : { proxy }),
  };
}

const targetDouyin = { targetUrl: 'https://www.douyin.com/search/x' };

describe('evaluatePreflight proxy findings', () => {
  it('emits nothing when no proxy state is supplied', () => {
    const report = evaluatePreflight(input(browserStepGraph(targetDouyin)));
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toEqual([]);
  });

  it('suggests (not blocks) when the global default proxy is unavailable', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'pool', available: false },
        siteRules: [],
      }),
    );
    expect(report.blocks).toEqual([]);
    const suggestion = report.suggestions.find(
      (item) => item.id === 'suggest:browser:step-browse:proxy-unavailable',
    );
    expect(suggestion).toMatchObject({
      severity: 'suggest',
      category: 'proxy',
      action: { kind: 'open-proxy' },
    });
  });

  it('blocks when a targeted site explicitly binds an unavailable proxy', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'direct', available: true },
        siteRules: [{ domain: 'douyin.com', egressKind: 'pool', available: false }],
      }),
    );
    const block = report.blocks.find(
      (item) => item.id === 'block:browser:step-browse:proxy-required:douyin.com',
    );
    expect(block).toMatchObject({
      severity: 'block',
      category: 'proxy',
      action: { kind: 'open-proxy' },
    });
    expect(report.suggestions).toEqual([]);
    // A proxy block carries no canvas edge, so nothing is added to blockedEdgeIds.
    expect(report.blockedEdgeIds).toEqual([]);
  });

  it('does not block when the explicitly bound proxy is available', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'direct', available: true },
        siteRules: [{ domain: 'douyin.com', egressKind: 'node', available: true }],
      }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toEqual([]);
  });

  it('does not block a direct site binding and does not suggest the global default', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        // An unavailable global default would normally nag, but this site binds direct.
        defaultEgress: { kind: 'node', available: false },
        siteRules: [{ domain: 'douyin.com', egressKind: 'direct', available: true }],
      }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toEqual([]);
  });

  it('suggests the global default when the node targets a site with no explicit rule', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'node', available: false },
        siteRules: [{ domain: 'xiaohongshu.com', egressKind: 'pool', available: true }],
      }),
    );
    expect(
      report.suggestions.some(
        (item) => item.id === 'suggest:browser:step-browse:proxy-unavailable',
      ),
    ).toBe(true);
  });

  it('blocks on a wildcard rule (subdomain) that is unavailable', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'direct', available: true },
        siteRules: [{ domain: '*.douyin.com', egressKind: 'pool', available: false }],
      }),
    );
    expect(
      report.blocks.some(
        (item) => item.id === 'block:browser:step-browse:proxy-required:douyin.com',
      ),
    ).toBe(true);
  });

  it('blocks on a full-subdomain rule that is unavailable', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'direct', available: true },
        siteRules: [{ domain: 'www.douyin.com', egressKind: 'node', available: false }],
      }),
    );
    expect(
      report.blocks.some(
        (item) => item.id === 'block:browser:step-browse:proxy-required:www.douyin.com',
      ),
    ).toBe(true);
  });

  it('blocks on an uppercase/trailing-dot rule that is unavailable', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'direct', available: true },
        siteRules: [{ domain: 'DOUYIN.COM.', egressKind: 'pool', available: false }],
      }),
    );
    expect(
      report.blocks.some(
        (item) => item.id === 'block:browser:step-browse:proxy-required:douyin.com',
      ),
    ).toBe(true);
  });

  it('emits a remote-DNS transparency suggestion when a proxy egress is actually used', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'direct', available: true },
        siteRules: [{ domain: 'douyin.com', egressKind: 'pool', available: true }],
        remoteDns: true,
      }),
    );
    const suggestion = report.suggestions.find(
      (item) => item.id === 'suggest:browser:step-browse:proxy-remote-dns',
    );
    expect(suggestion).toMatchObject({ severity: 'suggest', category: 'proxy' });
  });

  it('does not emit a remote-DNS suggestion when the step goes direct', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'direct', available: true },
        siteRules: [{ domain: 'douyin.com', egressKind: 'direct', available: true }],
        remoteDns: true,
      }),
    );
    expect(
      report.suggestions.some((item) => item.id.endsWith('proxy-remote-dns')),
    ).toBe(false);
  });

  it('lets a narrower direct rule override a broader unavailable rule (no false block)', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'direct', available: true },
        siteRules: [
          { domain: 'www.douyin.com', egressKind: 'direct', available: true },
          { domain: 'douyin.com', egressKind: 'pool', available: false },
        ],
      }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toEqual([]);
  });

  it('matches a site rule written with a port (douyin.com:443) and blocks when unavailable', () => {
    const report = evaluatePreflight(
      input(browserStepGraph(targetDouyin), {
        defaultEgress: { kind: 'direct', available: true },
        siteRules: [{ domain: 'douyin.com:443', egressKind: 'pool', available: false }],
      }),
    );
    expect(
      report.blocks.some(
        (item) => item.id === 'block:browser:step-browse:proxy-required:douyin.com',
      ),
    ).toBe(true);
  });
});
