import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  GraphIR,
  InvokeFastNodeParams,
  InvokeFastNodeResult,
  PortSpec,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import {
  SKILL_EVOLVE_REQUESTED_EVENT,
  applyMutations,
  enforceStepProvenance,
  type GraphMutation,
} from '@secondloop/core';
import type { SkillSelfTestRequest, SkillSelfTestRunner } from '@secondloop/adapters-selfhost';
import { clearRunSecrets, registerRunSecret } from '@secondloop/adapters-selfhost';
import { createWorkbenchStore } from '@secondloop/db';
import { artifacts, runs, skillEvolutionProposals, skillRunInsights } from '@secondloop/db/schema';
import { withDb } from '../../../packages/db/src/test-support.js';
import { createApiRoutes } from './routes.js';
import type { Dependencies } from './deps.js';
import {
  collectKnownOneTimeValues,
  createSkillEvolveFunction,
  executeSkillEvolution,
  type SkillEvolutionRequest,
} from './skill-evolve-function.js';

const PORT = (slot: string): PortSpec => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
});

const PREVIOUS_MARKDOWN = [
  '---',
  'name: writer',
  'description: Writes a short note',
  'allowedTools:',
  '  - read_file',
  '---',
  '',
  '# Writer',
  '',
  'Write a short note.',
].join('\n');

const PROPOSED_MARKDOWN = [
  '---',
  'name: writer',
  'description: Writes a short note',
  'allowedTools:',
  '  - read_file',
  '---',
  '',
  '# Writer',
  '',
  'Write a short note. Use collect.mjs through run_skill_script to gather input.',
].join('\n');

function previousPackage(): SkillVariantPackage {
  return { skillMarkdown: PREVIOUS_MARKDOWN, scripts: {} };
}

function stepNode(pkg: SkillVariantPackage): StepNode {
  return {
    id: 's-1',
    nodeType: 'step',
    label: 'Write',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'writer',
      skillVersion: '1.0.0',
      variant: {
        baseSkillId: 'writer',
        baseSkillVersion: '1.0.0',
        variantId: 's-1-variant',
        skillMarkdown: pkg.skillMarkdown,
        scripts: { ...pkg.scripts },
        inputs: [PORT('topic')],
        outputs: [PORT('result')],
      },
    },
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
    config: {},
    budget: { maxTokens: 2048 },
  };
}

function graphWith(pkg: SkillVariantPackage): GraphIR {
  const input: ArtifactNode = {
    id: 'a-in',
    nodeType: 'artifact',
    label: 'Input',
    dataType: { media: 'markdown', cardinality: 'single' },
  };
  const output: ArtifactNode = {
    id: 'a-out',
    nodeType: 'artifact',
    label: 'Output',
    dataType: { media: 'markdown', cardinality: 'single' },
  };
  const edges: BipartiteEdge[] = [
    {
      id: 'e-in',
      source: 'a-in',
      target: 's-1',
      direction: 'artifact_to_step',
      slot: 'topic',
      kind: 'data',
    },
    {
      id: 'e-out',
      source: 's-1',
      target: 'a-out',
      direction: 'step_to_artifact',
      slot: 'result',
      kind: 'data',
    },
  ];
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [input, stepNode(pkg), output],
    edges,
  };
}

const EXTRA_DDL = [
  `CREATE TABLE "runs" (
    "id" text PRIMARY KEY NOT NULL,
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "graph_version" integer NOT NULL,
    "graph_snapshot" jsonb NOT NULL,
    "blackboard_snapshot" jsonb NOT NULL,
    "start_node_ids" jsonb,
    "base_run_id" text,
    "trial_scope" jsonb,
    "retry_item_keys" jsonb,
    "frozen_lists" jsonb,
    "status" text NOT NULL,
    "favorite" boolean DEFAULT false NOT NULL,
    "locked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "artifacts" (
    "id" text PRIMARY KEY NOT NULL,
    "workspace_id" text NOT NULL,
    "run_id" text NOT NULL,
    "node_id" text NOT NULL,
    "attempt" integer NOT NULL,
    "input_hash" text NOT NULL,
    "type" text NOT NULL,
    "summary" text NOT NULL,
    "storage_uri" text NOT NULL,
    "size_bytes" bigint NOT NULL,
    "manifest_uri" text,
    "preview_meta" jsonb,
    "origin" text DEFAULT 'run' NOT NULL,
    "item_key" text DEFAULT '' NOT NULL,
    "items" jsonb,
    "partial" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
];

async function withEvolveDb<T>(run: (db: Parameters<Parameters<typeof withDb>[0]>[0]) => Promise<T>): Promise<T> {
  return await withDb(async (db) => {
    for (const statement of EXTRA_DDL) {
      await db.execute(sql.raw(statement));
    }
    return await run(db);
  });
}

function candidateReply(overrides: {
  summary?: string;
  skillMarkdown?: string;
  scripts?: Record<string, string>;
} = {}): string {
  return JSON.stringify({
    summary: overrides.summary ?? '因上次遇到元素定位失败，补充了脚本与规范',
    skillMarkdown: overrides.skillMarkdown ?? PROPOSED_MARKDOWN,
    scripts: overrides.scripts ?? { 'collect.mjs': "process.stdout.write('ok');" },
  });
}

function mockLlm(
  replies: Array<string | Error> | ((params: InvokeFastNodeParams, index: number) => string),
): {
  calls: InvokeFastNodeParams[];
  invokeFastNode: (params: InvokeFastNodeParams) => Promise<InvokeFastNodeResult>;
} {
  const calls: InvokeFastNodeParams[] = [];
  const invokeFastNode = async (params: InvokeFastNodeParams): Promise<InvokeFastNodeResult> => {
    const index = calls.length;
    calls.push(params);
    const reply =
      typeof replies === 'function'
        ? replies(params, index)
        : (replies[Math.min(index, replies.length - 1)] ?? '');
    if (reply instanceof Error) throw reply;
    return {
      outputText: reply,
      usage: { promptTokens: 10, completionTokens: 5, sandboxSeconds: 0, modelCalls: 1 },
    };
  };
  return { calls, invokeFastNode };
}

function okRunner(calls: SkillSelfTestRequest[] = []): SkillSelfTestRunner {
  return {
    async run(request) {
      calls.push(request);
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        stdout: '',
        stderr: '',
        checks: Object.keys(request.scripts).map((script) => ({
          script,
          phase: 'smoke' as const,
          ok: true,
          exitCode: 0,
        })),
      };
    },
  };
}

interface HarnessOptions {
  replies: Array<string | Error> | ((params: InvokeFastNodeParams, index: number) => string);
  blackboardEntries?: Record<string, unknown>;
  selfTestRunner?: SkillSelfTestRunner;
  runId?: string;
  nodeId?: string;
  attempt?: number;
  /** Override the saved draft graph (defaults to the writer variant fixture). */
  graph?: GraphIR;
}

async function withEvolveHarness(
  options: HarnessOptions,
  run: (ctx: {
    deps: Dependencies;
    workbench: ReturnType<typeof createWorkbenchStore>;
    llmCalls: InvokeFastNodeParams[];
    db: Parameters<Parameters<typeof withDb>[0]>[0];
    request: SkillEvolutionRequest;
  }) => Promise<void>,
): Promise<void> {
  await withEvolveDb(async (db) => {
    const workbench = createWorkbenchStore(db);
    const llm = mockLlm(options.replies);
    const runId = options.runId ?? 'run-1';
    const nodeId = options.nodeId ?? 's-1';
    const attempt = options.attempt ?? 1;
    const graph = options.graph ?? graphWith(previousPackage());
    const blackboard = {
      version: 1,
      contentHash: 'h',
      entries: options.blackboardEntries ?? {},
      assetUris: {},
    };
    await workbench.save({
      workspaceId: 'ws-1',
      graphId: graph.graphId,
      graph,
      blackboard,
      positions: {},
      pushUndo: false,
    });
    await db.insert(runs).values({
      id: runId,
      workspaceId: 'ws-1',
      graphId: graph.graphId,
      graphVersion: 1,
      graphSnapshot: graph,
      blackboardSnapshot: blackboard,
      status: 'failed',
    });
    await db.insert(skillRunInsights).values({
      id: `sri:${runId}:${nodeId}:${attempt}`,
      workspaceId: 'ws-1',
      runId,
      nodeId,
      attempt,
      skillId: 'writer',
      skillVersion: '1.0.0',
      variantId: 's-1-variant',
      outcome: 'failed',
      triggerReason: 'tool_error',
      summary: {
        version: 1,
        steps: [
          { kind: 'tool', name: 'browser_extract', ok: false, error: 'element not found' },
        ],
        retries: 1,
      },
      signals: {
        outcome: 'failed',
        hasToolError: true,
        hasScriptErrorOrTimeout: false,
        hadStall: false,
        hadTakeoverOrHint: false,
        aborted: false,
        externalNoise: false,
        repeatedMechanicalOps: false,
        existingScriptCount: 0,
      },
    });
    const deps = {
      config: { workspaceId: 'ws-1', actorId: 'operator', skillsRoot: '/nonexistent' },
      db,
      workbench,
      workflows: { latest: async () => ({ graphId: graph.graphId }) },
      auth: {
        verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }),
      },
      llmGateway: { invokeFastNode: llm.invokeFastNode },
    } as unknown as Dependencies;

    await run({
      deps,
      workbench,
      llmCalls: llm.calls,
      db,
      request: { runId, nodeId, attempt },
    });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  clearRunSecrets('run-known');
});

describe('skill evolution engine', () => {
  it('applies a passing candidate, normalizes allowedTools and logs the proposal', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const runnerCalls: SkillSelfTestRequest[] = [];
    await withEvolveHarness(
      { replies: [candidateReply()], selfTestRunner: okRunner(runnerCalls) },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(runnerCalls),
        });

        expect(result.status).toBe('applied');
        expect(result.attempts).toBe(1);
        expect(result.summary).toContain('元素定位失败');
        expect(llmCalls).toHaveLength(1);
        expect(llmCalls[0]?.role).toBe('fast_text');
        expect(llmCalls[0]?.modelRef).toBe('');
        const prompt = String((llmCalls[0]?.messages[0] as { content?: unknown })?.content ?? '');
        expect(prompt).toContain('browser_extract');
        expect(prompt).toContain('element not found');

        expect(runnerCalls).toHaveLength(1);
        expect(runnerCalls[0]?.scripts).toEqual({ 'collect.mjs': "process.stdout.write('ok');" });

        const draft = await workbench.load('ws-1', 'g-1');
        expect(draft?.revision).toBe(2);
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        const markdown = node.skillRef?.variant?.skillMarkdown ?? '';
        expect(markdown).toContain('allowedTools:');
        expect(markdown).toContain('run_skill_script');
        expect(markdown).toContain('  - read_file');
        expect(node.skillRef?.variant?.scripts).toEqual({
          'collect.mjs': "process.stdout.write('ok');",
        });

        const proposalRows = await db.select().from(skillEvolutionProposals);
        expect(proposalRows).toHaveLength(1);
        expect(proposalRows[0]?.status).toBe('applied');
        expect(proposalRows[0]?.summary).toContain('元素定位失败');
        expect(log).toHaveBeenCalled();
      },
    );
  });

  it('evolves a browser-agent variant auto-derived from the real SKILL.md (Issue #51 F1-C1)', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const browserMarkdown = await readFile(
      fileURLToPath(new URL('../../../skills/browser-agent/SKILL.md', import.meta.url)),
      'utf8',
    );
    const baseGraph = graphWith(previousPackage());
    const baseNode = baseGraph.nodes.find((node) => node.id === 's-1') as StepNode;
    const objectiveUrl = 'https://www.douyin.com/user/MS4wLjABAAAA?sec_uid=123456789';
    const browserNode: StepNode = {
      ...baseNode,
      label: '采集抖音点赞数',
      executionTier: 'fast',
      skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
      config: { objective: `采集抖音主页最近 20 条视频点赞数 ${objectiveUrl}` },
    };
    const baseWithBrowser: GraphIR = {
      ...baseGraph,
      nodes: baseGraph.nodes.map((node) => (node.id === 's-1' ? browserNode : node)),
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's-1',
        patch: { config: browserNode.config },
      },
    ];
    const enforced = enforceStepProvenance(mutations, {
      skills: [
        {
          name: 'browser-agent',
          role: 'base',
          executionTier: 'agentic',
          skillMarkdown: browserMarkdown,
        },
      ],
      allowMeta: false,
      graph: baseWithBrowser,
    });
    expect(enforced.derived).toEqual([{ nodeId: 's-1', baseSkillId: 'browser-agent' }]);
    const graph = applyMutations(baseWithBrowser, enforced.mutations).graph;
    const derivedNode = graph.nodes.find((node) => node.id === 's-1') as StepNode;
    const derivedMarkdown = derivedNode.skillRef?.variant?.skillMarkdown ?? '';
    expect(derivedMarkdown).toContain(objectiveUrl);
    expect(derivedNode.executionTier).toBe('agentic');

    await withEvolveHarness(
      {
        graph,
        replies: [
          candidateReply({
            skillMarkdown: `${derivedMarkdown}\n\n补充：只提取列表页可见字段。`,
            scripts: {},
          }),
        ],
        selfTestRunner: okRunner(),
      },
      async ({ deps, llmCalls, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.reason).not.toBe('step node has no draft-private variant');
        expect(result.status).toBe('applied');
        expect(llmCalls).toHaveLength(1);
        expect(log).toHaveBeenCalled();
      },
    );
  });

  it('short-circuits a noChange reply as skipped with no container, proposal or revision change', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const runnerCalls: SkillSelfTestRequest[] = [];
    await withEvolveHarness(
      {
        replies: [JSON.stringify({ noChange: true, summary: '站点临时故障，无需修改' })],
      },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(runnerCalls),
        });
        expect(result).toEqual({ status: 'skipped', reason: 'no_change_needed' });
        expect(llmCalls).toHaveLength(1);
        expect(runnerCalls).toHaveLength(0);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(0);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
        expect(info).toHaveBeenCalled();
      },
    );
  });

  it('short-circuits an empty diff as skipped without starting the gates', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const runnerCalls: SkillSelfTestRequest[] = [];
    await withEvolveHarness(
      {
        replies: [candidateReply({ skillMarkdown: PREVIOUS_MARKDOWN, scripts: {} })],
      },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(runnerCalls),
        });
        expect(result).toEqual({ status: 'skipped', reason: 'no_change_needed' });
        expect(llmCalls).toHaveLength(1);
        expect(runnerCalls).toHaveLength(0);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(0);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
        expect(info).toHaveBeenCalled();
      },
    );
  });

  it('passes gate 2 for the Douyin benchmark (report.json + process.argv + token: string)', async () => {
    await withEvolveHarness(
      {
        blackboardEntries: { format: 'json', platform: 'douyin' },
        replies: [
          candidateReply({
            skillMarkdown: `${PROPOSED_MARKDOWN}\n\n输出 report.json；字段 token: string。`,
            scripts: {
              'collect.mjs': [
                'const token = process.argv[2];',
                "require('node:fs').writeFileSync('output/report.json', JSON.stringify({ token }));",
              ].join('\n'),
            },
          }),
        ],
      },
      async ({ deps, workbench, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('applied');
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(1);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(2);
      },
    );
  });

  it('stages pending without overwriting a manual edit that landed while the model ran', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await withEvolveHarness(
      { replies: [candidateReply()], selfTestRunner: okRunner() },
      async ({ deps, workbench, db, request }) => {
        const manualPackage: SkillVariantPackage = {
          skillMarkdown: '# Writer\n\nOperator hand-edit while the model ran.',
          scripts: { 'manual.mjs': "process.stdout.write('manual');" },
        };
        const original = deps.llmGateway.invokeFastNode.bind(deps.llmGateway);
        deps.llmGateway.invokeFastNode = async (params) => {
          const saved = await workbench.save({
            workspaceId: 'ws-1',
            graphId: 'g-1',
            graph: graphWith(manualPackage),
            blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
            positions: {},
            baseRevision: 1,
            pushUndo: true,
            undoLabel: 'manual edit',
          });
          expect(saved.ok).toBe(true);
          return await original(params);
        };

        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('pending');
        expect(result.proposalId).toBeDefined();

        // The operator's hand-edit is still what the draft carries at revision 2.
        const draft = await workbench.load('ws-1', 'g-1');
        expect(draft?.revision).toBe(2);
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        expect(node.skillRef?.variant?.skillMarkdown).toBe(manualPackage.skillMarkdown);
        expect(node.skillRef?.variant?.scripts).toEqual(manualPackage.scripts);

        const rows = await db.select().from(skillEvolutionProposals);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.id).toBe(result.proposalId);
        expect(rows[0]?.status).toBe('pending');
        expect(rows[0]?.baseRevision).toBe(1);
        expect(rows[0]?.preChangeRevision).toBe(2);
        expect(rows[0]?.previousVariant).toEqual(previousPackage());
        expect(info).toHaveBeenCalled();
      },
    );
  });

  it('feeds a gate failure back into one retry and applies the fixed candidate', async () => {
    const runnerCalls: SkillSelfTestRequest[] = [];
    await withEvolveHarness(
      {
        replies: [
          candidateReply({ scripts: { 'collect.mjs': 'function (' } }),
          candidateReply({ scripts: { 'collect.mjs': "process.stdout.write('fixed');" } }),
        ],
      },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(runnerCalls),
        });

        expect(result.status).toBe('applied');
        expect(result.attempts).toBe(2);
        expect(llmCalls).toHaveLength(2);
        const secondPrompt = String(
          (llmCalls[1]?.messages[0] as { content?: unknown })?.content ?? '',
        );
        expect(secondPrompt).toContain('语法检查未通过');
        expect(secondPrompt).toContain('上一轮候选未通过');
        // The failing candidate never reached the container self-test.
        expect(runnerCalls).toHaveLength(1);

        const rows = await db.select().from(skillEvolutionProposals);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.status).toBe('applied');
        const draft = await workbench.load('ws-1', 'g-1');
        expect(draft?.revision).toBe(2);
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        expect(node.skillRef?.variant?.scripts).toEqual({
          'collect.mjs': "process.stdout.write('fixed');",
        });
      },
    );
  });

  it('abandons after exhausting the single auto-fix round and leaves the draft untouched', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runnerCalls: SkillSelfTestRequest[] = [];
    await withEvolveHarness(
      {
        replies: [
          candidateReply({ scripts: { 'collect.mjs': 'function (' } }),
          candidateReply({ scripts: { 'collect.mjs': 'function (' } }),
        ],
      },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(runnerCalls),
        });

        expect(result.status).toBe('abandoned');
        expect(result.attempts).toBe(2);
        expect(llmCalls).toHaveLength(2);
        expect(runnerCalls).toHaveLength(0);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(0);
        const draft = await workbench.load('ws-1', 'g-1');
        expect(draft?.revision).toBe(1);
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        expect(node.skillRef?.variant?.skillMarkdown).toBe(PREVIOUS_MARKDOWN);
        expect(node.skillRef?.variant?.scripts).toEqual({});
        expect(warn).toHaveBeenCalled();
      },
    );
  });

  it('retries a structurally invalid model reply once, then abandons if still invalid', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withEvolveHarness(
      { replies: [JSON.stringify({ summary: 's', skillMarkdown: '# M' }), 'not json'] },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('abandoned');
        expect(llmCalls).toHaveLength(2);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(0);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
        expect(warn).toHaveBeenCalled();
      },
    );
  });

  it('rejects an oversized candidate during normalization without applying it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const oversized = candidateReply({
      scripts: { 'big.mjs': 'a'.repeat(128 * 1024 + 1) },
    });
    await withEvolveHarness(
      { replies: [oversized, oversized] },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('abandoned');
        expect(result.reason).toContain('单文件字节上限');
        expect(llmCalls).toHaveLength(2);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(0);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
        expect(warn).toHaveBeenCalled();
      },
    );
  });

  it('is idempotent for a duplicate trigger of the same attempt', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await withEvolveHarness(
      { replies: [candidateReply()] },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const first = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        const second = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(first.status).toBe('applied');
        expect(second).toEqual(first);
        expect(llmCalls).toHaveLength(1);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(1);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(2);
      },
    );
  });

  it('swallows unexpected errors, logs them and leaves the draft untouched', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await withEvolveHarness(
      { replies: [candidateReply()] },
      async ({ deps, workbench, llmCalls, db, request }) => {
        // Simulate an infrastructure failure before any model call.
        (deps.workbench as unknown as { load: () => Promise<never> }).load = async () => {
          throw new Error('draft store unavailable');
        };
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('failed');
        expect(result.reason).toContain('draft store unavailable');
        expect(llmCalls).toHaveLength(0);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(0);
        expect(errorSpy).toHaveBeenCalled();
        // Keep the revision assertion against the unmodified real store.
        const saved = await createWorkbenchStore(db).load('ws-1', 'g-1');
        expect(saved?.revision).toBe(1);
        expect(workbench).toBeDefined();
      },
    );
  });

  it('collects known one-time values from blackboard entries, artifacts, run secrets and vault', async () => {
    await withEvolveDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const runId = 'run-known';
      registerRunSecret(runId, 'runtime-secret-value');
      await db.insert(artifacts).values({
        id: 'art-1',
        workspaceId: 'ws-1',
        runId,
        nodeId: 's-1',
        attempt: 1,
        inputHash: 'hash-1',
        type: 'text',
        summary: 'artifact summary with one-time value acct-998877',
        storageUri: 'sl://local/run-known/report-temp-7788.txt',
        sizeBytes: 12,
      });
      const deps = {
        db,
        workbench,
        secretVault: {
          get: async (_workspaceId: string, vaultId: string) =>
            vaultId === 'acct-secret' ? 'vault-secret-plaintext' : null,
        },
        config: { workspaceId: 'ws-1', actorId: 'operator', skillsRoot: '/nonexistent' },
      } as unknown as Dependencies;
      const values = await collectKnownOneTimeValues(deps, {
        runId,
        workspaceId: 'ws-1',
        blackboard: {
          version: 1,
          contentHash: 'h',
          entries: {
            accountName: 'blackboard-one-time-account',
            nested: { tags: ['nested-one-time-tag'] },
          },
          assetUris: { cover: 'sl://local/run-known/upload-photo-123.png' },
          secretRefs: {
            accountSecret: { vaultId: 'acct-secret', version: 1, filled: true },
          },
        },
      });

      expect(values).toContain('blackboard-one-time-account');
      expect(values).toContain('nested-one-time-tag');
      expect(values).toContain('upload-photo-123.png');
      expect(values).toContain('runtime-secret-value');
      expect(values).toContain('vault-secret-plaintext');
      expect(values).toContain('artifact summary with one-time value acct-998877');
      expect(values).toContain('report-temp-7788.txt');
    });
  });

  it('filters generic deliverable names, low-signal tokens and existing template words (P1-2)', async () => {
    await withEvolveDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const runId = 'run-filter';
      registerRunSecret(runId, 'runtime-secret-value');
      await db.insert(artifacts).values([
        {
          id: 'art-report',
          workspaceId: 'ws-1',
          runId,
          nodeId: 's-1',
          attempt: 1,
          inputHash: 'hash-1',
          type: 'json',
          summary: 'report.json',
          storageUri: 'sl://local/run-filter/report.json',
          sizeBytes: 12,
        },
        {
          id: 'art-manifest',
          workspaceId: 'ws-1',
          runId,
          nodeId: 's-1',
          attempt: 1,
          inputHash: 'hash-1',
          type: 'json',
          summary: 'manifest.json',
          storageUri: 'sl://local/run-filter/manifest.json',
          sizeBytes: 12,
        },
        {
          id: 'art-output',
          workspaceId: 'ws-1',
          runId,
          nodeId: 's-1',
          attempt: 1,
          inputHash: 'hash-1',
          type: 'json',
          summary: 'output.json',
          storageUri: 'sl://local/run-filter/output.json',
          sizeBytes: 12,
        },
      ]);
      const deps = {
        db,
        workbench,
        config: { workspaceId: 'ws-1', actorId: 'operator', skillsRoot: '/nonexistent' },
      } as unknown as Dependencies;
      const values = await collectKnownOneTimeValues(deps, {
        runId,
        workspaceId: 'ws-1',
        blackboard: {
          version: 1,
          contentHash: 'h',
          entries: {
            format: 'json',
            platform: 'douyin',
            enabled: 'true',
            style: 'markdown',
            existingWord: 'existing-template-word',
            accountId: 'acct-998877',
            profileUrl: 'https://www.douyin.com/user/99887766',
          },
          assetUris: { cover: 'sl://local/run-filter/upload-photo-123.png' },
          secretRefs: {},
        },
        previousSkillMarkdown: '# Writer\n\n已有模板词 existing-template-word。',
      });

      expect(values).not.toContain('json');
      expect(values).not.toContain('douyin');
      expect(values).not.toContain('true');
      expect(values).not.toContain('markdown');
      expect(values).not.toContain('existing-template-word');
      expect(values).not.toContain('report.json');
      expect(values).not.toContain('manifest.json');
      expect(values).not.toContain('output.json');
      expect(values).toContain('acct-998877');
      expect(values).toContain('https://www.douyin.com/user/99887766');
      expect(values).toContain('upload-photo-123.png');
      expect(values).toContain('runtime-secret-value');
    });
  });

  it('rejects a candidate that bakes in a known one-time value and passes after the retry', async () => {
    await withEvolveHarness(
      {
        blackboardEntries: { accountName: 'acme-one-time-account-9' },
        replies: [
          candidateReply({
            skillMarkdown: `${PROPOSED_MARKDOWN}\n\nAccount: acme-one-time-account-9`,
          }),
          candidateReply(),
        ],
      },
      async ({ deps, workbench, llmCalls, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('applied');
        expect(llmCalls).toHaveLength(2);
        const secondPrompt = String(
          (llmCalls[1]?.messages[0] as { content?: unknown })?.content ?? '',
        );
        expect(secondPrompt).toContain('sensitive');
        const draft = await workbench.load('ws-1', 'g-1');
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        expect(node.skillRef?.variant?.skillMarkdown).not.toContain('acme-one-time-account-9');
        expect(node.skillRef?.variant?.skillMarkdown).toContain('run_skill_script');
      },
    );
  });
});

describe('skill evolution wiring', () => {
  it('registers the Inngest function for the evolution event', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let capturedConfig: unknown;
    let capturedHandler:
      | ((args: { event: { data: unknown }; step: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> } }) => Promise<unknown>)
      | undefined;
    const deps = {
      inngest: {
        createFunction: (config: unknown, handler: typeof capturedHandler) => {
          capturedConfig = config;
          capturedHandler = handler;
          return { config, handler };
        },
      },
    } as unknown as Dependencies;

    const fn = createSkillEvolveFunction(deps);
    expect(fn).toBeDefined();
    expect(capturedConfig).toMatchObject({
      id: 'secondloop-skill-evolve',
      triggers: [{ event: SKILL_EVOLVE_REQUESTED_EVENT }],
    });
    const result = await capturedHandler?.({
      event: { data: { runId: '', nodeId: '', attempt: 1 } },
      step: { run: async (_id, work) => await work() },
    });
    expect(result).toMatchObject({ status: 'skipped' });
    expect(errorSpy).toHaveBeenCalled();
  });

  it('mounts GET /workbench/evolution through createApiRoutes (not a 404)', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const graph = graphWith(previousPackage());
      await workbench.save({
        workspaceId: 'ws-1',
        graphId: graph.graphId,
        graph,
        blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
        positions: {},
        pushUndo: false,
      });
      const deps = {
        config: {
          workspaceId: 'ws-1',
          actorId: 'operator',
          skillsRoot: '/nonexistent',
          signingSecret: 'secret',
          llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
          imageModel: 'gpt-image-2',
        },
        db,
        workbench,
        workflows: { latest: async () => ({ graphId: graph.graphId }) },
        auth: {
          verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }),
        },
      } as unknown as Dependencies;

      const app = createApiRoutes(deps);
      const res = await app.request('http://127.0.0.1/workbench/evolution?graphId=g-1');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ nodes: {} });
    });
  });

  it('wires the evolution function into main.ts inngestServe functions', async () => {
    const source = await readFile(new URL('./main.ts', import.meta.url), 'utf8');
    expect(source).toContain("import { createSkillEvolveFunction } from './skill-evolve-function.js';");
    expect(source).toContain('functions: [runFunction, createSkillEvolveFunction(deps)]');
  });
});
