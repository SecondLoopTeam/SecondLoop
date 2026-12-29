import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  GraphIR,
  InvokeFastNodeParams,
  InvokeFastNodeResult,
  PortSpec,
  SkillVariantOverride,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import {
  SKILL_EVOLVE_REQUESTED_EVENT,
  applyMutations,
  enforceStepProvenance,
  skillVariantHash,
  type GraphMutation,
} from '@secondloop/core';
import type { SkillSelfTestRequest, SkillSelfTestRunner } from '@secondloop/adapters-selfhost';
import {
  clearRunSecrets,
  createLocalWorkflowRuntime,
  createPgliteDatabaseRuntime,
  registerRunSecret,
} from '@secondloop/adapters-selfhost';
import { createWorkbenchStore } from '@secondloop/db';
import {
  artifacts,
  runNodeVariantOverrides,
  runs,
  sandboxResults,
  skillEvolutionAbsorbPool,
  skillEvolutionAttempts,
  skillEvolutionProposals,
  skillRunInsights,
  skillVersionSamples,
} from '@secondloop/db/schema';
import { withDb } from '../../../packages/db/src/test-support.js';
import { createApiRoutes } from './routes.js';
import type { Dependencies } from './deps.js';
import {
  collectKnownOneTimeValues,
  createSkillEvolveFunction,
  executeSkillEvolution,
  resolveSelfTestReplay,
  type SkillEvolutionRequest,
} from './skill-evolve-function.js';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';
import { recordSkillRunInsightsAtNodeEnd } from './skill-run-insights.js';
import {
  countPendingAbsorbEntries,
  finishSkillEvolutionAttempt,
  insightFingerprint,
  loadRunNodeVariantOverride,
  releaseEvolutionClaim,
  startSkillEvolutionAttempt,
  tryAcquireEvolutionClaim,
} from './skill-evolve-runtime.js';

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

/**
 * Patch the fixture's private variant on the writer step.
 *
 * A stage-B test needs a draft that differs from the run's frozen snapshot, so this keeps the
 * node identity and only replaces the declared variant fields.
 */
function withVariant(graph: GraphIR, patch: Partial<SkillVariantOverride>): GraphIR {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      if (node.nodeType !== 'step' || node.id !== 's-1' || node.skillRef?.variant === undefined) {
        return node;
      }
      return {
        ...node,
        skillRef: { ...node.skillRef, variant: { ...node.skillRef.variant, ...patch } },
      };
    }),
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
    "model_snapshot" jsonb,
    "mcp_snapshot" jsonb,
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
    "invalidated" boolean DEFAULT false NOT NULL,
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
  /**
   * The draft graph, when it must differ from the run's frozen snapshot (the hand-edit case):
   * the run froze `graph`, the operator has since moved `draftGraph`.
   */
  draftGraph?: GraphIR;
  /** Extra evidence rows, for two attempts of one node competing for the evolution claim. */
  extraInsights?: Array<{
    attempt: number;
    triggerReason?: string;
    failingTool?: string;
    outcome?: 'failed' | 'succeeded' | 'timed_out' | 'stalled_resumed';
  }>;
  /**
   * Per-item evidence rows (Issue #52 stage B review P0-3): two items of one node both record
   * attempt 1, so each needs its own `skill_run_insights` row keyed by the item.
   */
  itemInsights?: string[];
  /** Issue #68: shape the primary insight evidence for guard/unlock tests. */
  insightOutcome?: 'failed' | 'succeeded' | 'timed_out' | 'stalled_resumed' | 'aborted';
  insightTriggerReason?: string | null;
  insightSummary?: Record<string, unknown>;
  insightSignals?: Record<string, unknown>;
  /** Temp workdirRoot used to stage Gate 3 replay inputs. */
  workdirRoot?: string;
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
    const draftGraph = options.draftGraph ?? graph;
    const blackboard = {
      version: 1,
      contentHash: 'h',
      entries: options.blackboardEntries ?? {},
      assetUris: {},
    };
    await workbench.save({
      workspaceId: 'ws-1',
      graphId: graph.graphId,
      graph: draftGraph,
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
    const insightOutcome = options.insightOutcome ?? 'failed';
    await db.insert(skillRunInsights).values({
      id: `sri:${runId}:${nodeId}:${attempt}`,
      workspaceId: 'ws-1',
      runId,
      nodeId,
      attempt,
      skillId: 'writer',
      skillVersion: '1.0.0',
      variantId: 's-1-variant',
      outcome: insightOutcome,
      triggerReason:
        options.insightTriggerReason === undefined
          ? insightOutcome === 'failed'
            ? 'tool_error'
            : 'repeated_mechanical_ops'
          : options.insightTriggerReason,
      summary: (options.insightSummary ?? {
        version: 1,
        steps: [
          { kind: 'tool', name: 'browser_extract', ok: false, error: 'element not found' },
        ],
        retries: 1,
      }) as never,
      signals: {
        outcome: insightOutcome,
        hasToolError: insightOutcome === 'failed',
        hasScriptErrorOrTimeout: false,
        hadStall: false,
        hadTakeoverOrHint: false,
        aborted: false,
        externalNoise: false,
        repeatedMechanicalOps: false,
        existingScriptCount: 0,
        ...(options.insightSignals ?? {}),
      } as never,
    });
    for (const itemKey of options.itemInsights ?? []) {
      await db.insert(skillRunInsights).values({
        id: `sri:${runId}:${nodeId}:${itemKey}:${String(attempt)}`,
        workspaceId: 'ws-1',
        runId,
        nodeId,
        itemKey,
        attempt,
        skillId: 'writer',
        skillVersion: '1.0.0',
        variantId: 's-1-variant',
        outcome: 'succeeded',
        triggerReason: 'repeated_mechanical_ops',
        summary: {
          version: 1,
          steps: [
            { kind: 'tool', name: 'browser_extract', ok: false, error: 'element not found' },
          ],
          retries: 1,
        },
        signals: {
          outcome: 'succeeded',
          hasToolError: false,
          hasScriptErrorOrTimeout: false,
          hadStall: false,
          hadTakeoverOrHint: false,
          aborted: false,
          externalNoise: false,
          repeatedMechanicalOps: false,
          existingScriptCount: 0,
        },
      });
    }
    for (const extra of options.extraInsights ?? []) {
      const extraOutcome = extra.outcome ?? 'failed';
      await db.insert(skillRunInsights).values({
        id: `sri:${runId}:${nodeId}:${String(extra.attempt)}`,
        workspaceId: 'ws-1',
        runId,
        nodeId,
        attempt: extra.attempt,
        skillId: 'writer',
        skillVersion: '1.0.0',
        variantId: 's-1-variant',
        outcome: extraOutcome,
        triggerReason:
          extra.triggerReason ??
          (extraOutcome === 'failed' ? 'tool_error' : 'repeated_mechanical_ops'),
        summary: {
          version: 1,
          steps: [
            {
              kind: 'tool',
              name: extra.failingTool ?? 'browser_extract',
              ok: false,
              error: 'element not found',
            },
          ],
          retries: 1,
        },
        signals: {
          outcome: extraOutcome,
          hasToolError: extraOutcome === 'failed',
          hasScriptErrorOrTimeout: false,
          hadStall: false,
          hadTakeoverOrHint: false,
          aborted: false,
          externalNoise: false,
          repeatedMechanicalOps: false,
          existingScriptCount: 0,
        },
      });
    }
    const deps = {
      config: {
        workspaceId: 'ws-1',
        actorId: 'operator',
        skillsRoot: '/nonexistent',
        ...(options.workdirRoot === undefined ? {} : { workdirRoot: options.workdirRoot }),
      },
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
      {
        replies: [candidateReply()],
        selfTestRunner: okRunner(runnerCalls),
        insightOutcome: 'succeeded',
      },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(runnerCalls),
        });

        expect(result.status).toBe('applied');
        expect(result.attempts).toBe(1);
        expect(result.summary).toContain('元素定位失败');
        expect(llmCalls).toHaveLength(1);
        expect(llmCalls[0]?.profile).toBe('light');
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

  it.each(['failed', 'timed_out'] as const)(
    'stages a %s-derived candidate as pending without overriding the draft or recording a runtime override',
    async (insightOutcome) => {
      await withEvolveHarness(
        { replies: [candidateReply()], insightOutcome },
        async ({ deps, workbench, db, request }) => {
          const result = await executeSkillEvolution(deps, request, {
            selfTestRunner: okRunner(),
          });
          expect(result.status).toBe('pending');
          expect(result.proposalId).toBeDefined();

          const draft = await workbench.load('ws-1', 'g-1');
          expect(draft?.revision).toBe(1);
          const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
          expect(node.skillRef?.variant?.skillMarkdown).toBe(PREVIOUS_MARKDOWN);
          expect(node.skillRef?.variant?.scripts).toEqual({});

          const proposalRows = await db.select().from(skillEvolutionProposals);
          expect(proposalRows).toHaveLength(1);
          expect(proposalRows[0]?.status).toBe('pending');
          expect(await loadRunNodeVariantOverride(db, 'run-1', 's-1')).toBeNull();
          expect(await db.select().from(runNodeVariantOverrides)).toHaveLength(0);
        },
      );
    },
  );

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
        insightOutcome: 'succeeded',
      },
      async ({ deps, db, llmCalls, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.reason).not.toBe('step node has no draft-private variant');
        // Issue #109 L3: a step whose skill declares controlled browser tools cannot be
        // replayed offline, so the candidate is staged pending (never auto-applied).
        expect(result.status).toBe('pending');
        expect(llmCalls).toHaveLength(1);
        expect(log).toHaveBeenCalled();
        const rows = await db.select().from(skillEvolutionProposals);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.summary).toContain('浏览器');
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
        insightOutcome: 'succeeded',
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
        expect(rows[0]?.previousVariant).toEqual(manualPackage);
        expect(rows[0]?.baseVariant).toEqual(previousPackage());
        expect(info).toHaveBeenCalled();
      },
    );
  });

  it('feeds a gate failure back into one retry and applies the fixed candidate', async () => {
    const runnerCalls: SkillSelfTestRequest[] = [];
    await withEvolveHarness(
      {
        insightOutcome: 'succeeded',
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

  it('abandons when the same failing candidate repeats and leaves the draft untouched', async () => {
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

  it('retries structurally invalid replies until one repeats, with no fixed round cap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withEvolveHarness(
      { replies: [JSON.stringify({ summary: 's', skillMarkdown: '# M' }), 'not json'] },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('abandoned');
        // Two different invalid replies each get a retry; the repeated third answer stops it.
        expect(llmCalls).toHaveLength(3);
        expect(result.attempts).toBe(3);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(0);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
        expect(warn).toHaveBeenCalled();
      },
    );
  });

  it('keeps repairing beyond the old two-round cap when each failure differs', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withEvolveHarness(
      {
        insightOutcome: 'succeeded',
        replies: [
          candidateReply({ scripts: { 'collect.mjs': 'function (' } }),
          candidateReply({ scripts: { 'collect.mjs': 'a'.repeat(128 * 1024 + 1) } }),
          candidateReply(),
        ],
      },
      async ({ deps, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('applied');
        expect(result.attempts).toBe(3);
        expect(llmCalls).toHaveLength(3);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(1);
      },
    );
  });

  it('normalizes Gate 3 self-test temp paths so the same failure stops the loop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let runnerCalls = 0;
    const failingRunner: SkillSelfTestRunner = {
      async run() {
        const index = runnerCalls;
        runnerCalls += 1;
        return {
          ok: false,
          exitCode: 1,
          timedOut: false,
          durationMs: 1,
          stdout: '',
          stderr: '',
          checks: [
            {
              script: 'collect.mjs',
              phase: 'smoke',
              ok: false,
              exitCode: 1,
              stderr: `Error at /tmp/sl-selftest-${index === 0 ? 'aaa111' : 'bbb222'}/skill/scripts/collect.mjs:1`,
            },
          ],
        };
      },
    };
    await withEvolveHarness(
      {
        replies: [
          candidateReply({ summary: '第一次', scripts: { 'collect.mjs': "console.log('one');" } }),
          candidateReply({ summary: '第二次', scripts: { 'collect.mjs': "console.log('two');" } }),
        ],
      },
      async ({ deps, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: failingRunner,
        });
        expect(result.status).toBe('abandoned');
        expect(result.attempts).toBe(2);
        expect(llmCalls).toHaveLength(2);
        expect(runnerCalls).toBe(2);
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(0);
      },
    );
  });

  it('stops when a retry only changes summary/whitespace but keeps the same candidate package', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withEvolveHarness(
      {
        replies: [
          candidateReply({ summary: '第一次', scripts: { 'collect.mjs': 'function (' } }),
          candidateReply({ summary: '换了个说法', scripts: { 'collect.mjs': 'function (' } }),
        ],
      },
      async ({ deps, llmCalls, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('abandoned');
        expect(result.attempts).toBe(2);
        expect(llmCalls).toHaveLength(2);
        expect(result.reason).toContain('内容相同');
        expect((await db.select().from(skillEvolutionProposals)).length).toBe(0);
      },
    );
  });

  it('uses a stable error signature for model-call failures with dynamic request ids', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withEvolveHarness(
      {
        replies: [
          new Error('llm upstream responded 502: {"request_id":"req-aaa"}'),
          new Error('llm upstream responded 502: {"request_id":"req-bbb"}'),
        ],
      },
      async ({ deps, llmCalls, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('abandoned');
        expect(result.attempts).toBe(2);
        expect(llmCalls).toHaveLength(2);
        expect(result.reason).toContain('模型调用失败');
        expect(result.reason).toContain('502');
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
      { replies: [candidateReply()], insightOutcome: 'succeeded' },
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
        insightOutcome: 'succeeded',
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
  it('registers the scheduler function for the evolution event', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let capturedConfig: unknown;
    let capturedHandler:
      | ((args: { event: { data: unknown }; step: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> } }) => Promise<unknown>)
      | undefined;
    const deps = {
      scheduler: {
        runtime: {
          defineFunction: (config: unknown, handler: typeof capturedHandler) => {
            capturedConfig = config;
            capturedHandler = handler;
            return { id: (config as { id: string }).id, config, handler };
          },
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
    expect(source).toContain('createSkillEvolveFunction(deps)');
    expect(source).toContain('deps.scheduler.mountRoutes(app, schedulerRegistration as never)');
  });
});

describe('hot inheritance and the single-writer merge gate (Issue #52 stage B)', () => {
  const OTHER_FIX = '另外把脚本失败时的重试写进规范。';

  it('serializes two attempts of one node: one applies, the other is deduped from the pool', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        insightOutcome: 'succeeded',
        extraInsights: [{ attempt: 2, outcome: 'succeeded' }],
      },
      async ({ deps, workbench, llmCalls, db, request }) => {
        // Both items of the same node finished at almost the same moment and each asked for
        // evolution; one must win the claim and the other must be parked, never written in
        // parallel.
        const [first, second] = await Promise.all([
          executeSkillEvolution(deps, request, { selfTestRunner: okRunner() }),
          executeSkillEvolution(deps, { ...request, attempt: 2 }, { selfTestRunner: okRunner() }),
        ]);
        expect([first.status, second.status].sort()).toEqual(['applied', 'queued']);
        expect(llmCalls).toHaveLength(1);

        const proposalRows = await db.select().from(skillEvolutionProposals);
        expect(proposalRows.filter((row) => row.status === 'applied')).toHaveLength(1);

        const poolRows = await db.select().from(skillEvolutionAbsorbPool);
        expect(poolRows).toHaveLength(1);
        // Same evidence revisiting the version that was just fixed: deduped, not re-evolved.
        expect(poolRows[0]?.status).toBe('deduped');
        expect(await countPendingAbsorbEntries(db, 'run-1', 's-1')).toBe(0);

        // A durable replay of the parked attempt (a fresh process, so a fresh in-memory cache)
        // sees the settled queue row and does not evolve the same evidence a second time.
        const replayed = await executeSkillEvolution(
          { ...deps } as unknown as Dependencies,
          { ...request, attempt: 2 },
          { selfTestRunner: okRunner() },
        );
        expect(replayed.status).toBe('skipped');
        expect(llmCalls).toHaveLength(1);

        // The applied evolution is recorded as this run's runtime variant, with the same hash
        // a queued item will write into `run_items.variant_hash`.
        const draft = await workbench.load('ws-1', 'g-1');
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        const override = await loadRunNodeVariantOverride(db, 'run-1', 's-1');
        expect(override?.proposalId).toBe(
          proposalRows.find((row) => row.status === 'applied')?.id,
        );
        const appliedVariant = node.skillRef?.variant;
        if (appliedVariant === undefined) throw new Error('draft variant missing');
        expect(override?.variantHash).toBe(skillVariantHash(appliedVariant));
        expect(log).toHaveBeenCalled();
      },
    );
  });

  it('drains a parked attempt as an incremental merge on top of the version just applied', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const mergedMarkdown = `${PROPOSED_MARKDOWN}\n\n${OTHER_FIX}`;
    const replies = (params: InvokeFastNodeParams, index: number): string => {
      // The second (drained) candidate must be derived from the version the first one applied.
      if (index === 0) return candidateReply();
      const prompt = String((params.messages[0] as { content?: unknown })?.content ?? '');
      if (!prompt.includes('增量合并') || !prompt.includes('collect.mjs')) {
        return JSON.stringify({ noChange: true, summary: '未看到最新版本' });
      }
      return candidateReply({ skillMarkdown: mergedMarkdown });
    };

    await withEvolveHarness(
      {
        replies,
        insightOutcome: 'succeeded',
        // A different failing tool is a new boundary, so this attempt is not deduplicated.
        extraInsights: [
          {
            attempt: 2,
            outcome: 'stalled_resumed',
            triggerReason: 'script_error',
            failingTool: 'run_script',
          },
        ],
      },
      async ({ deps, workbench, llmCalls, db, request }) => {
        const results = await Promise.all([
          executeSkillEvolution(deps, request, { selfTestRunner: okRunner() }),
          executeSkillEvolution(deps, { ...request, attempt: 2 }, { selfTestRunner: okRunner() }),
        ]);
        expect(results.map((result) => result.status).sort()).toEqual(['applied', 'queued']);
        // The drain asked the model once, on top of the freshly applied variant.
        expect(llmCalls).toHaveLength(2);

        const draft = await workbench.load('ws-1', 'g-1');
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        expect(node.skillRef?.variant?.skillMarkdown).toContain(OTHER_FIX);
        expect(node.skillRef?.variant?.scripts).toEqual({
          'collect.mjs': "process.stdout.write('ok');",
        });
        const applied = (await db.select().from(skillEvolutionProposals)).filter(
          (row) => row.status === 'applied',
        );
        expect(applied).toHaveLength(2);
        const poolRows = await db.select().from(skillEvolutionAbsorbPool);
        expect(poolRows[0]?.status).toBe('absorbed');
      },
    );
  });

  it('stages an output-contract change as pending instead of applying it mid-batch', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const baseGraph = graphWith(previousPackage());
    const listPort: PortSpec = {
      slot: 'result',
      label: 'result',
      required: true,
      dataType: { media: 'markdown', cardinality: 'list' },
    };
    // The draft's variant declares a LIST output while the run froze a SINGLE one: applying it
    // would rewrite the data contract every item of this batch is validated against.
    const draftGraph = withVariant(baseGraph, { outputs: [listPort] });

    await withEvolveHarness(
      { replies: [candidateReply()], draftGraph },
      async ({ deps, workbench, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('pending');
        const rows = await db.select().from(skillEvolutionProposals);
        expect(rows[0]?.status).toBe('pending');
        expect(rows[0]?.summary).toContain('输出契约变更');
        // The draft was never touched and no runtime override was recorded.
        const draft = await workbench.load('ws-1', 'g-1');
        expect(draft?.revision).toBe(1);
        expect(await loadRunNodeVariantOverride(db, 'run-1', 's-1')).toBeNull();
      },
    );
  });

  it('never overwrites a hand-edited draft: the candidate is staged pending', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const manualMarkdown = `${PREVIOUS_MARKDOWN}\n\n## 人工补充\n\n只跑白天时段。`;
    const manualGraph = withVariant(graphWith(previousPackage()), {
      skillMarkdown: manualMarkdown,
    });

    await withEvolveHarness(
      { replies: [candidateReply()], draftGraph: manualGraph },
      async ({ deps, workbench, db, request }) => {
        const result = await executeSkillEvolution(deps, request, {
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('pending');
        const draft = await workbench.load('ws-1', 'g-1');
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        expect(node.skillRef?.variant?.skillMarkdown).toBe(manualMarkdown);
        const rows = await db.select().from(skillEvolutionProposals);
        expect(rows[0]?.status).toBe('pending');
        expect(rows[0]?.previousVariant).toEqual({
          skillMarkdown: manualMarkdown,
          scripts: previousPackage().scripts,
        });
        expect(rows[0]?.baseVariant).toEqual(previousPackage());
        expect(await loadRunNodeVariantOverride(db, 'run-1', 's-1')).toBeNull();
      },
    );
  });

  it('is idempotent on replay: the second delivery writes nothing again', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await withEvolveHarness(
      { replies: [candidateReply()], insightOutcome: 'succeeded' },
      async ({ deps, workbench, db, request }) => {
        const first = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        const revisionAfterFirst = (await workbench.load('ws-1', 'g-1'))?.revision;
        const second = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(first.status).toBe('applied');
        expect(second.status).toBe(first.status);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(revisionAfterFirst);
        expect(await db.select().from(skillEvolutionProposals)).toHaveLength(1);
        expect(await db.select().from(runNodeVariantOverrides)).toHaveLength(1);
      },
    );
  });
});

/**
 * Issue #52 stage B review P0-3 / P1-1: two items of one node, both at attempt 1.
 *
 * Every identity the engine used — the in-process idempotency key, the absorb-pool primary key,
 * the `skill_run_insights` lookup — was keyed on `(run, node, attempt)`, so the second item's
 * request either shared the first item's promise or was swallowed by `ON CONFLICT DO NOTHING`.
 * The queue now keys on the item and a loser that finds the lease free re-drains it itself, so
 * no parked request is left `pending` with no writer.
 */
describe('per-item evolution identities (P0-3, P1-1)', () => {
  it('parks two items of the same attempt separately and drains both', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        itemInsights: ['e1', 'e2'],
        selfTestRunner: okRunner(),
        insightOutcome: 'succeeded',
      },
      async ({ deps, db, request }) => {
        // Hold the lease ourselves so both items are forced through the parking path.
        const acquiredByTest = await tryAcquireEvolutionClaim(db, {
          runId: request.runId,
          nodeId: request.nodeId,
          token: 'holder',
        });
        expect(acquiredByTest).toBe(true);

        const first = await executeSkillEvolution(deps, { ...request, itemKey: 'e1' });
        const second = await executeSkillEvolution(deps, { ...request, itemKey: 'e2' });
        expect(first.status).toBe('queued');
        expect(second.status).toBe('queued');

        const parked = await db.select().from(skillEvolutionAbsorbPool);
        expect(parked.map((row) => row.itemKey).sort()).toEqual(['e1', 'e2']);
        expect(parked.every((row) => row.status === 'pending')).toBe(true);

        // The writer lands, releases, and the queue is drained — nothing is left `pending`.
        await releaseEvolutionClaim(db, {
          runId: request.runId,
          nodeId: request.nodeId,
          token: 'holder',
        });
        await executeSkillEvolution(deps, { ...request, itemKey: 'e1' }, { selfTestRunner: okRunner() });

        const drained = await db.select().from(skillEvolutionAbsorbPool);
        expect(drained.every((row) => row.status !== 'pending')).toBe(true);
        expect(log).toHaveBeenCalled();
      },
    );
  });

  it('does not reuse the first item’s result for the second item', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        itemInsights: ['e1', 'e2'],
        selfTestRunner: okRunner(),
        insightOutcome: 'succeeded',
      },
      async ({ deps, db, request }) => {
        // Both items are answerable at once because each has its own insights row; the
        // hardened identity means the second call is not served from the first's promise.
        const first = await executeSkillEvolution(deps, { ...request, itemKey: 'e1' }, {
          selfTestRunner: okRunner(),
        });
        const second = await executeSkillEvolution(deps, { ...request, itemKey: 'e2' }, {
          selfTestRunner: okRunner(),
        });
        expect(first.status).toBe('applied');
        // e2's own evidence was looked up (a shared promise would report the identical result
        // object), and the engine ran rather than skipping for "no insights row".
        expect(second.reason).not.toBe('no skill_run_insights row for attempt');
        expect(second.status).not.toBe('failed');
        const insightsRead = await db
          .select({ id: skillRunInsights.id, itemKey: skillRunInsights.itemKey })
          .from(skillRunInsights);
        expect(
          insightsRead
            .filter((row) => row.itemKey !== '')
            .map((row) => row.id)
            .sort(),
        ).toEqual(['sri:run-1:s-1:e1:1', 'sri:run-1:s-1:e2:1']);
        expect(log).toHaveBeenCalled();
      },
    );
  });
});


describe('attempts lifecycle and entry guards (Issue #68)', () => {
  const nodeFingerprint = (graph: GraphIR): string => {
    const node = graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
    return computeStepDefinitionFingerprint(node);
  };

  async function insertAppliedUnread(
    db: Parameters<Parameters<typeof withEvolveDb>[0]>[0],
    input: { id: string; nodeId?: string; fingerprint: string; createdAt?: Date },
  ): Promise<void> {
    await db.insert(skillEvolutionProposals).values({
      id: input.id,
      workspaceId: 'ws-1',
      graphId: 'g-1',
      nodeId: input.nodeId ?? 's-1',
      baseRevision: 1,
      preChangeRevision: 1,
      previousVariant: previousPackage(),
      proposedVariant: { skillMarkdown: PROPOSED_MARKDOWN, scripts: { 'collect.mjs': "process.stdout.write('ok');" } },
      summary: '先前建议',
      status: 'applied',
      definitionFingerprint: input.fingerprint,
      baseVariant: previousPackage(),
      ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
    });
  }

  async function insertPendingProposal(
    db: Parameters<Parameters<typeof withEvolveDb>[0]>[0],
    input: { id: string; nodeId?: string; fingerprint?: string | null },
  ): Promise<void> {
    await db.insert(skillEvolutionProposals).values({
      id: input.id,
      workspaceId: 'ws-1',
      graphId: 'g-1',
      nodeId: input.nodeId ?? 's-1',
      baseRevision: 1,
      preChangeRevision: 1,
      previousVariant: previousPackage(),
      proposedVariant: { skillMarkdown: PROPOSED_MARKDOWN, scripts: { 'collect.mjs': "process.stdout.write('ok');" } },
      summary: '待审建议',
      status: 'pending',
      ...(input.fingerprint === undefined ? {} : { definitionFingerprint: input.fingerprint }),
    });
  }

  it('records a running attempt before the model and an applied terminal attempt', async () => {
    await withEvolveHarness(
      { replies: [candidateReply()], insightOutcome: 'succeeded' },
      async ({ deps, db, request }) => {
      const original = deps.llmGateway.invokeFastNode.bind(deps.llmGateway);
      let seen: string | undefined;
      deps.llmGateway.invokeFastNode = async (params) => {
        const rows = await db.select().from(skillEvolutionAttempts);
        seen = rows[0]?.status;
        expect(rows[0]?.finishedAt).toBeNull();
        return await original(params);
      };
      const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
      expect(result.status).toBe('applied');
      expect(seen).toBe('running');
      const rows = await db.select().from(skillEvolutionAttempts);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.status).toBe('applied');
      expect(row.reasonCode).toBe('applied');
      expect(row.gateStatus).toBe('passed');
      expect(row.rounds).toBe(1);
      expect(row.durationMs).toBeGreaterThanOrEqual(0);
      expect(row.finishedAt).not.toBeNull();
      expect(row.gateSummary).toMatchObject({
        manifestChecked: false,
        degraded: true,
        definitionFingerprint: nodeFingerprint(graphWith(previousPackage())),
      });
      expect(row.insightFingerprint).toBeTruthy();
    });
  });

  it('records a pending terminal attempt when the draft moved under the candidate', async () => {
    const manualGraph = withVariant(graphWith(previousPackage()), {
      skillMarkdown: `${PREVIOUS_MARKDOWN}\n\n## 人工补充\n\n只跑白天时段。`,
    });
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        graph: graphWith(previousPackage()),
        draftGraph: manualGraph,
      },
      async ({ deps, db, request }) => {
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result.status).toBe('pending');
        const rows = await db.select().from(skillEvolutionAttempts);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          status: 'pending',
          reasonCode: 'pending',
          gateStatus: 'passed',
          rounds: 1,
        });
        expect(rows[0]?.gateSummary).toMatchObject({ manifestChecked: false, degraded: true });
      },
    );
  });

  it('records a failed attempt with the Chinese gate reason and rounds', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withEvolveHarness(
      {
        replies: [
          candidateReply({ scripts: { 'collect.mjs': 'function (' } }),
          candidateReply({ scripts: { 'collect.mjs': 'function (' } }),
        ],
      },
      async ({ deps, db, request }) => {
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result.status).toBe('abandoned');
        const rows = await db.select().from(skillEvolutionAttempts);
        expect(rows).toHaveLength(1);
        const row = rows[0]!;
        expect(row.status).toBe('failed');
        expect(row.reasonCode).toBe('gate_failed');
        expect(row.reasonMessage).toContain('语法检查未通过');
        expect(row.gateStatus).toBe('failed');
        expect(row.rounds).toBe(2);
        expect(row.durationMs).toBeGreaterThanOrEqual(0);
        expect(row.gateSummary?.manifestChecked).toBe(false);
      },
    );
  });

  it('blocks with pending_unreviewed without superseding or calling the model', async () => {
    await withEvolveHarness({ replies: [candidateReply()] }, async ({ deps, db, llmCalls, request }) => {
      const fp = nodeFingerprint(graphWith(previousPackage()));
      await insertPendingProposal(db, { id: 'sep-pending-same', fingerprint: fp });
      const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
      expect(result).toEqual({ status: 'skipped', reason: 'pending_unreviewed' });
      expect(llmCalls).toHaveLength(0);
      const proposals = await db.select().from(skillEvolutionProposals);
      expect(proposals.find((row) => row.id === 'sep-pending-same')?.status).toBe('pending');
      const attempts = await db.select().from(skillEvolutionAttempts);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        status: 'skipped',
        reasonCode: 'pending_unreviewed',
      });
      expect(attempts[0]?.reasonMessage).toContain('未处理的优化建议');
    });
  });

  it('supersedes stale pending suggestions and lets an unread old-fingerprint suggestion stop suppressing', async () => {
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        insightOutcome: 'succeeded',
        insightSignals: { repeatedMechanicalOps: true, existingScriptCount: 1 },
      },
      async ({ deps, db, llmCalls, request }) => {
        await insertAppliedUnread(db, {
          id: 'sep-old-applied',
          fingerprint: 'old-fp',
          createdAt: new Date('2026-12-01T00:00:00Z'),
        });
        await insertPendingProposal(db, { id: 'sep-old-pending', fingerprint: 'old-fp' });
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result.status).toBe('applied');
        expect(llmCalls).toHaveLength(1);
        const proposals = await db.select().from(skillEvolutionProposals);
        expect(proposals.find((row) => row.id === 'sep-old-pending')?.status).toBe('superseded');
        expect(proposals.find((row) => row.id === 'sep-old-applied')?.status).toBe('applied');
      },
    );
  });

  it('suppresses an unread proposal only for the success class on the same fingerprint', async () => {
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        insightOutcome: 'succeeded',
        insightSignals: { repeatedMechanicalOps: true, existingScriptCount: 1 },
      },
      async ({ deps, db, llmCalls, request }) => {
        const fp = nodeFingerprint(graphWith(previousPackage()));
        await insertAppliedUnread(db, { id: 'sep-unread-same', fingerprint: fp });
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result).toEqual({ status: 'skipped', reason: 'unread_unacknowledged' });
        expect(llmCalls).toHaveLength(0);
        const attempts = await db.select().from(skillEvolutionAttempts);
        expect(attempts[0]).toMatchObject({
          status: 'skipped',
          reasonCode: 'unread_unacknowledged',
        });
      },
    );

    await withEvolveHarness({ replies: [candidateReply()] }, async ({ deps, db, llmCalls, request }) => {
      const fp = nodeFingerprint(graphWith(previousPackage()));
      await insertAppliedUnread(db, { id: 'sep-unread-failure', fingerprint: fp });
      const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
      expect(result.status).toBe('pending');
      expect(llmCalls).toHaveLength(1);
    });
  });

  it('enforces the minimum interval for the success class only', async () => {
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        insightOutcome: 'succeeded',
        insightSignals: { repeatedMechanicalOps: true, existingScriptCount: 1 },
      },
      async ({ deps, db, llmCalls, request }) => {
        await startSkillEvolutionAttempt(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          runId: 'run-previous',
          attempt: 1,
          insightFingerprint: 'other-evidence',
          startedAt: new Date(Date.now() - 60_000),
        });
        await finishSkillEvolutionAttempt(db, {
          id: 'sea:run-previous:s-1::1',
          status: 'failed',
          reasonCode: 'gate_failed',
          reasonMessage: 'x',
        });
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result).toEqual({ status: 'skipped', reason: 'min_interval' });
        expect(llmCalls).toHaveLength(0);
        const rows = await db.select().from(skillEvolutionAttempts);
        expect(rows.find((row) => row.runId === 'run-1')).toMatchObject({
          status: 'skipped',
          reasonCode: 'min_interval',
        });
      },
    );

    await withEvolveHarness({ replies: [candidateReply()] }, async ({ deps, db, llmCalls, request }) => {
      await startSkillEvolutionAttempt(db, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        runId: 'run-previous',
        attempt: 1,
        insightFingerprint: 'other-evidence',
        startedAt: new Date(Date.now() - 60_000),
      });
      const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
      expect(result.status).toBe('pending');
      expect(llmCalls).toHaveLength(1);
    });
  });

  it('does not let its own skipped attempts push the minimum interval forward', async () => {
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        insightOutcome: 'succeeded',
        insightSignals: { repeatedMechanicalOps: true, existingScriptCount: 1 },
      },
      async ({ deps, db, llmCalls, request }) => {
        // A real attempt older than the interval, plus a `skipped` row this guard itself wrote
        // one minute ago. Only the real attempt may count, otherwise every run re-arms the
        // cooldown and a busy workflow never evaluates again (Issue #68 P1-1 / P2-3).
        await startSkillEvolutionAttempt(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          runId: 'run-old',
          attempt: 1,
          insightFingerprint: 'other-evidence',
          startedAt: new Date(Date.now() - 10 * 60_000),
        });
        await finishSkillEvolutionAttempt(db, {
          id: 'sea:run-old:s-1::1',
          status: 'failed',
          reasonCode: 'gate_failed',
          reasonMessage: 'x',
        });
        await startSkillEvolutionAttempt(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          runId: 'run-skipped',
          attempt: 1,
          insightFingerprint: 'other-evidence',
          startedAt: new Date(Date.now() - 60_000),
        });
        await finishSkillEvolutionAttempt(db, {
          id: 'sea:run-skipped:s-1::1',
          status: 'skipped',
          reasonCode: 'min_interval',
          reasonMessage: 'x',
        });
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result.status).toBe('applied');
        expect(llmCalls).toHaveLength(1);
      },
    );
  });

  it('lets a step-definition unlock break the minimum interval', async () => {
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        insightOutcome: 'succeeded',
        insightSignals: {
          repeatedMechanicalOps: false,
          existingScriptCount: 1,
          unlockedByDefinitionChange: true,
        },
      },
      async ({ deps, db, llmCalls, request }) => {
        await startSkillEvolutionAttempt(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          runId: 'run-previous',
          attempt: 1,
          insightFingerprint: 'other-evidence',
          startedAt: new Date(Date.now() - 60_000),
        });
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result.status).toBe('applied');
        expect(llmCalls).toHaveLength(1);
      },
    );
  });

  it('brakes after two consecutive same-evidence failures and resets when the step fingerprint moved', async () => {
    await withEvolveHarness({ replies: [candidateReply()] }, async ({ deps, db, llmCalls, request }) => {
      const fp = nodeFingerprint(graphWith(previousPackage()));
      const insightRows = await db.select().from(skillRunInsights);
      const evidence = insightFingerprint({
        outcome: insightRows[0]!.outcome,
        triggerReason: insightRows[0]!.triggerReason,
        signals: insightRows[0]!.signals,
        summary: insightRows[0]!.summary,
      });
      for (const index of [0, 1]) {
        const runId = `run-failed-${String(index)}`;
        await startSkillEvolutionAttempt(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          runId,
          attempt: 1,
          insightFingerprint: evidence,
          startedAt: new Date(Date.now() - 3600_000 - index * 1000),
        });
        await finishSkillEvolutionAttempt(db, {
          id: `sea:${runId}:s-1::1`,
          status: 'failed',
          reasonCode: 'gate_failed',
          reasonMessage: '失败',
          gateSummary: { definitionFingerprint: fp },
        });
      }
      const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
      expect(result).toEqual({ status: 'failed', reason: 'repair_brake' });
      expect(llmCalls).toHaveLength(0);
      const current = (await db.select().from(skillEvolutionAttempts)).find(
        (row) => row.runId === 'run-1',
      );
      expect(current).toMatchObject({
        status: 'failed',
        reasonCode: 'repair_brake',
        reasonMessage: '连续自动修复未解决，请人工介入检查',
      });
    });

    await withEvolveHarness({ replies: [candidateReply()] }, async ({ deps, db, llmCalls, request }) => {
      const insightRows = await db.select().from(skillRunInsights);
      const evidence = insightFingerprint({
        outcome: insightRows[0]!.outcome,
        triggerReason: insightRows[0]!.triggerReason,
        signals: insightRows[0]!.signals,
        summary: insightRows[0]!.summary,
      });
      for (const index of [0, 1]) {
        const runId = `run-failed-old-${String(index)}`;
        await startSkillEvolutionAttempt(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          runId,
          attempt: 1,
          insightFingerprint: evidence,
          startedAt: new Date(Date.now() - 3600_000 - index * 1000),
        });
        await finishSkillEvolutionAttempt(db, {
          id: `sea:${runId}:s-1::1`,
          status: 'failed',
          reasonCode: 'gate_failed',
          reasonMessage: '失败',
          gateSummary: { definitionFingerprint: 'stale-fp' },
        });
      }
      const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
      expect(result.status).toBe('pending');
      expect(llmCalls).toHaveLength(1);
    });
  });

  it('forwards Gate 3 replay inputDir and records a non-degraded attempt summary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-evolve-replay-'));
    try {
      const dir = join(root, 'run-replay-s-1-1-abc');
      await mkdir(join(dir, 'input', 'upstream'), { recursive: true });
      await writeFile(join(dir, 'input', 'index.json'), '{"topic":"x"}', 'utf8');
      await writeFile(join(dir, 'input', 'upstream', 'note.md'), '# note', 'utf8');
      const runnerCalls: SkillSelfTestRequest[] = [];
      await withEvolveHarness(
        {
          replies: [candidateReply()],
          runId: 'run-replay',
          workdirRoot: root,
          insightOutcome: 'succeeded',
        },
        async ({ deps, db, request }) => {
          const result = await executeSkillEvolution(deps, request, {
            selfTestRunner: okRunner(runnerCalls),
          });
          expect(result.status).toBe('applied');
          expect(runnerCalls[0]?.replay?.inputDir).toBe(join(dir, 'input'));
          const attempt = (await db.select().from(skillEvolutionAttempts))[0];
          expect(attempt?.gateSummary?.degraded).toBeUndefined();
          expect(attempt?.gateSummary?.manifestChecked).toBe(false);
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('records manifestChecked when the self-test reports a manifest check', async () => {
    const runner: SkillSelfTestRunner = {
      async run(request) {
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          durationMs: 1,
          stdout: '',
          stderr: '',
          checks: [
            ...Object.keys(request.scripts).map((script) => ({
              script,
              phase: 'smoke' as const,
              ok: true,
              exitCode: 0,
            })),
            { script: 'manifest.json', phase: 'manifest' as const, ok: true },
          ],
        };
      },
    };
    await withEvolveHarness(
      { replies: [candidateReply()], insightOutcome: 'succeeded' },
      async ({ deps, db, request }) => {
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: runner });
        expect(result.status).toBe('applied');
        const attempt = (await db.select().from(skillEvolutionAttempts))[0];
        expect(attempt?.gateSummary).toMatchObject({ manifestChecked: true, degraded: true });
      },
    );
  });

  it('recordSkillRunInsightsAtNodeEnd unlocks Case B and supersedes old pending on a fingerprint change', async () => {
    const runId = 'run-unlock';
    const graph = graphWith(previousPackage());
    await withEvolveDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph,
        blackboard,
        positions: {},
        pushUndo: false,
      });
      await db.insert(runs).values({
        id: runId,
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graphVersion: 1,
        graphSnapshot: graph,
        blackboardSnapshot: blackboard,
        status: 'succeeded',
      });
      await insertAppliedUnread(db, {
        id: 'sep-applied-old-fp',
        fingerprint: 'old-fp',
        createdAt: new Date('2026-12-01T00:00:00Z'),
      });
      await insertPendingProposal(db, { id: 'sep-pending-old-fp', fingerprint: 'old-fp' });
      await db.insert(sandboxResults).values({
        runId,
        nodeId: 's-1',
        attempt: 1,
        idempotencyKey: 'idem-unlock',
        status: 'succeeded',
        processSummary: {
          version: 1,
          steps: [],
          retries: 0,
          repeatedMechanicalOpsHint: true,
        },
      });
      const insights = await recordSkillRunInsightsAtNodeEnd(db, {
        runId,
        workspaceId: 'ws-1',
        nodeId: 's-1',
        attempt: 1,
        skillId: 'writer',
        skillVersion: '1.0.0',
        variantId: 's-1-variant',
        existingScriptCount: 1,
        snapshotScriptCount: 0,
        nodeOutcome: { status: 'succeeded' },
      });
      expect(insights?.signals.unlockedByDefinitionChange).toBe(true);
      expect(insights?.signals.snapshotScriptCount).toBe(0);
      expect(insights?.triggerReason).toBe('repeated_mechanical_ops');
      const proposals = await db.select().from(skillEvolutionProposals);
      expect(proposals.find((row) => row.id === 'sep-pending-old-fp')?.status).toBe('superseded');
      expect(proposals.find((row) => row.id === 'sep-applied-old-fp')?.status).toBe('applied');
      const saved = await db.select().from(skillRunInsights).where(eq(skillRunInsights.runId, runId));
      expect(saved[0]?.signals.unlockedByDefinitionChange).toBe(true);
      expect(saved[0]?.signals.snapshotScriptCount).toBe(0);
    });
  });
});

describe('F1c rework: unlock convergence and brake boundaries', () => {
  const nodeFingerprintOf = (graph: GraphIR): string => {
    const node = graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
    return computeStepDefinitionFingerprint(node);
  };

  it('does not unlock again after a no_change_needed evaluation for the same fingerprint (P1-1)', async () => {
    const runId = 'run-nc-next';
    const graph = graphWith(previousPackage());
    await withEvolveDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph,
        blackboard,
        positions: {},
        pushUndo: false,
      });
      await db.insert(runs).values({
        id: runId,
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graphVersion: 1,
        graphSnapshot: graph,
        blackboardSnapshot: blackboard,
        status: 'succeeded',
      });
      const currentFingerprint = nodeFingerprintOf(graph);
      await db.insert(skillEvolutionProposals).values({
        id: 'sep-applied-old',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: previousPackage(),
        proposedVariant: { skillMarkdown: PROPOSED_MARKDOWN, scripts: { 'collect.mjs': "process.stdout.write('ok');" } },
        summary: '先前建议',
        status: 'applied',
        definitionFingerprint: 'old-fp',
      });
      await db.insert(skillEvolutionAttempts).values({
        id: 'sea:run-prior:s-1::1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        runId: 'run-prior',
        attempt: 1,
        status: 'skipped',
        reasonCode: 'no_change_needed',
        reasonMessage: '模型判断当前技能无需修改',
        gateSummary: { definitionFingerprint: currentFingerprint },
        createdAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(Date.now() - 60_000),
      });
      await db.insert(sandboxResults).values({
        runId,
        nodeId: 's-1',
        attempt: 1,
        idempotencyKey: 'idem-nc-next',
        status: 'succeeded',
        processSummary: {
          version: 1,
          steps: [],
          retries: 0,
          repeatedMechanicalOpsHint: true,
        },
      });
      const insights = await recordSkillRunInsightsAtNodeEnd(db, {
        runId,
        workspaceId: 'ws-1',
        nodeId: 's-1',
        attempt: 1,
        skillId: 'writer',
        skillVersion: '1.0.0',
        variantId: 's-1-variant',
        existingScriptCount: 1,
        snapshotScriptCount: 0,
        nodeOutcome: { status: 'succeeded' },
      });
      expect(insights?.signals.unlockedByDefinitionChange).toBe(false);
      expect(insights?.triggerReason ?? null).toBeNull();
    });
  });

  it('still enforces min_interval after a no_change_needed row even when unlock is flagged (P1-1)', async () => {
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        insightOutcome: 'succeeded',
        insightTriggerReason: 'definition_changed',
        insightSignals: {
          repeatedMechanicalOps: true,
          existingScriptCount: 1,
          unlockedByDefinitionChange: true,
        },
      },
      async ({ deps, db, llmCalls, request }) => {
        const fp = nodeFingerprintOf(graphWith(previousPackage()));
        const insightRows = await db.select().from(skillRunInsights);
        const evidence = insightFingerprint({
          outcome: insightRows[0]!.outcome,
          triggerReason: insightRows[0]!.triggerReason,
          signals: insightRows[0]!.signals,
          summary: insightRows[0]!.summary,
        });
        await startSkillEvolutionAttempt(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          runId: 'run-nc',
          attempt: 1,
          insightFingerprint: evidence,
          startedAt: new Date(Date.now() - 60_000),
        });
        await finishSkillEvolutionAttempt(db, {
          id: 'sea:run-nc:s-1::1',
          status: 'skipped',
          reasonCode: 'no_change_needed',
          reasonMessage: '无需修改',
          gateSummary: { definitionFingerprint: fp },
        });
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result).toEqual({ status: 'skipped', reason: 'min_interval' });
        expect(llmCalls).toHaveLength(0);
      },
    );
  });

  it('records definitionFingerprint on an exception failure (P1-6)', async () => {
    await withEvolveHarness({ replies: [candidateReply()] }, async ({ deps, db, request }) => {
      const fp = nodeFingerprintOf(graphWith(previousPackage()));
      const originalLoad = deps.workbench.load.bind(deps.workbench);
      let loads = 0;
      deps.workbench.load = async (workspaceId, graphId) => {
        loads += 1;
        if (loads === 2) throw new Error('draft load exploded');
        return await originalLoad(workspaceId, graphId);
      };
      const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
      expect(result.status).toBe('failed');
      const row = (await db.select().from(skillEvolutionAttempts)).find(
        (attempt) => attempt.runId === 'run-1',
      );
      expect(row).toMatchObject({ status: 'failed', reasonCode: 'exception' });
      expect(row?.gateSummary?.definitionFingerprint).toBe(fp);
    });
  });

  it('resets the brake after a step edit changes the definition fingerprint (P1-6)', async () => {
    const oldFp = nodeFingerprintOf(graphWith(previousPackage()));
    const editedGraph = withVariant(graphWith(previousPackage()), {
      skillMarkdown: `${PREVIOUS_MARKDOWN}\n\n## 人工改动\n\n只处理新格式。`,
    });
    const newFp = nodeFingerprintOf(editedGraph);
    expect(newFp).not.toBe(oldFp);
    await withEvolveHarness(
      { replies: [candidateReply()], draftGraph: editedGraph },
      async ({ deps, db, llmCalls, request }) => {
        const insightRows = await db.select().from(skillRunInsights);
        const evidence = insightFingerprint({
          outcome: insightRows[0]!.outcome,
          triggerReason: insightRows[0]!.triggerReason,
          signals: insightRows[0]!.signals,
          summary: insightRows[0]!.summary,
        });
        for (const index of [0, 1]) {
          const runId = `run-exc-${String(index)}`;
          await startSkillEvolutionAttempt(db, {
            workspaceId: 'ws-1',
            graphId: 'g-1',
            nodeId: 's-1',
            runId,
            attempt: 1,
            insightFingerprint: evidence,
            startedAt: new Date(Date.now() - 3600_000 - index * 1000),
          });
          await finishSkillEvolutionAttempt(db, {
            id: `sea:${runId}:s-1::1`,
            status: 'failed',
            reasonCode: 'exception',
            reasonMessage: '优化执行异常：boom',
            gateSummary: { definitionFingerprint: oldFp },
          });
        }
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result.status).not.toBe('failed');
        expect(llmCalls).toHaveLength(1);
      },
    );
  });

  it('does not accumulate old fp1 failures across an fp2 segment when the step reverts to fp1 (P1-6)', async () => {
    const fp1 = nodeFingerprintOf(graphWith(previousPackage()));
    const fp2 = nodeFingerprintOf(
      withVariant(graphWith(previousPackage()), {
        skillMarkdown: `${PREVIOUS_MARKDOWN}\n\n## 临时改动\n\n不同指纹。`,
      }),
    );
    expect(fp2).not.toBe(fp1);
    await withEvolveHarness({ replies: [candidateReply()] }, async ({ deps, db, llmCalls, request }) => {
      const insightRows = await db.select().from(skillRunInsights);
      const evidence = insightFingerprint({
        outcome: insightRows[0]!.outcome,
        triggerReason: insightRows[0]!.triggerReason,
        signals: insightRows[0]!.signals,
        summary: insightRows[0]!.summary,
      });
      const seeds = [
        { runId: 'run-fp1-a', fp: fp1, offset: 3600_000 },
        { runId: 'run-fp1-b', fp: fp1, offset: 3500_000 },
        { runId: 'run-fp2-newer', fp: fp2, offset: 100_000 },
      ];
      for (const seed of seeds) {
        await startSkillEvolutionAttempt(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          runId: seed.runId,
          attempt: 1,
          insightFingerprint: evidence,
          startedAt: new Date(Date.now() - seed.offset),
        });
        await finishSkillEvolutionAttempt(db, {
          id: `sea:${seed.runId}:s-1::1`,
          status: 'failed',
          reasonCode: 'gate_failed',
          reasonMessage: '失败',
          gateSummary: { definitionFingerprint: seed.fp },
        });
      }
      const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
      expect(result).not.toEqual({ status: 'failed', reason: 'repair_brake' });
      expect(llmCalls).toHaveLength(1);
    });
  });
});

describe('mounted MCP evolution gates (Issue #93 P2-4)', () => {
  it('skips the offline Gate 3 replay and still stages a proposal-only pending row', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const base = graphWith(previousPackage());
      const mcpGraph: GraphIR = {
        ...base,
        nodes: base.nodes.map((node) =>
          node.nodeType === 'step' && node.id === 's-1'
            ? { ...node, mcpServers: [{ serverId: 'srv-a' }] }
            : node,
        ),
      };
      const runnerCalls: SkillSelfTestRequest[] = [];
      const failingRunner: SkillSelfTestRunner = {
        async run(request) {
          runnerCalls.push(request);
          throw new Error('Gate 3 must be skipped for mounted MCP servers');
        },
      };
      await withEvolveHarness(
        { replies: [candidateReply()], graph: mcpGraph },
        async ({ deps, db, request }) => {
          const result = await executeSkillEvolution(deps, request, {
            selfTestRunner: failingRunner,
          });
          expect(result.status).toBe('pending');
          expect(result.proposalId).toBeTruthy();
          expect(runnerCalls).toHaveLength(0);
          const rows = await db.select().from(skillEvolutionProposals);
          expect(rows).toHaveLength(1);
          expect(rows[0]?.status).toBe('pending');
          expect(rows[0]?.summary).toContain('外部 MCP');
        },
      );
    } finally {
      log.mockRestore();
    }
  });
});

describe('Issue #109 L3: replay resolution + degraded staging', () => {
  it('fills inputDir + stdin/args + baselineArtifacts from the real run workdir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-replay-extras-'));
    try {
      const dir = join(root, 'run-x-s-1-1-abc');
      await mkdir(join(dir, 'input'), { recursive: true });
      await writeFile(join(dir, 'input', 'a.txt'), 'hi', 'utf8');
      await mkdir(join(dir, 'output'), { recursive: true });
      await writeFile(
        join(dir, 'output', 'manifest.json'),
        JSON.stringify({
          schemaVersion: 1,
          summary: 'ok',
          artifacts: [{ relativePath: 'report.md', type: 'markdown', mimeType: 'text/markdown' }],
        }),
        'utf8',
      );
      await writeFile(join(dir, 'replay.json'), JSON.stringify({ stdin: 'in', args: ['--a'] }), 'utf8');
      const deps = { config: { workdirRoot: root } } as unknown as Dependencies;
      const replay = await resolveSelfTestReplay(deps, { runId: 'run-x', nodeId: 's-1', attempt: 1 });
      expect(replay.inputDir).toBe(join(dir, 'input'));
      expect(replay.stdin).toBe('in');
      expect(replay.args).toEqual(['--a']);
      expect(replay.baselineArtifacts).toEqual([{ type: 'markdown', relativePath: 'report.md' }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('marks input_missing when a configured workdir has no matching run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-replay-empty-'));
    try {
      const deps = { config: { workdirRoot: root } } as unknown as Dependencies;
      const replay = await resolveSelfTestReplay(deps, { runId: 'run-y', nodeId: 's-1', attempt: 1 });
      expect(replay.degraded).toBe(true);
      expect(replay.degradedReason).toBe('input_missing');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('stages pending when a configured workdir has no recorded input (never auto-applies)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-evolve-no-input-'));
    try {
      await withEvolveHarness(
        { replies: [candidateReply()], workdirRoot: root, insightOutcome: 'succeeded' },
        async ({ deps, db, request }) => {
          const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
          expect(result.status).toBe('pending');
          const rows = await db.select().from(skillEvolutionProposals);
          expect(rows).toHaveLength(1);
          expect(rows[0]?.summary ?? '').toContain('降级待人工确认');
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('Issue #109 L2: baseline stats reach the reflection prompt', () => {
  it('injects desensitised long-term stats + failure clusters from recorded samples', async () => {
    await withEvolveHarness(
      { replies: [candidateReply()], insightOutcome: 'succeeded' },
      async ({ deps, db, llmCalls, request }) => {
        await db.execute(
          sql.raw(`CREATE TABLE "skill_version_samples" (
            "id" text PRIMARY KEY NOT NULL,
            "workspace_id" text NOT NULL,
            "graph_id" text NOT NULL,
            "node_id" text NOT NULL,
            "content_hash" text,
            "version_id" text,
            "run_id" text NOT NULL,
            "item_key" text DEFAULT '' NOT NULL,
            "attempt" integer NOT NULL,
            "skill_id" text NOT NULL,
            "skill_version" text NOT NULL,
            "outcome" text NOT NULL,
            "failure_category" text,
            "duration_ms" integer,
            "prompt_tokens" integer,
            "completion_tokens" integer,
            "sandbox_seconds" double precision,
            "model_calls" integer,
            "step_count" integer,
            "retries" integer,
            "signals" jsonb,
            "created_at" timestamp with time zone DEFAULT now() NOT NULL
          )`),
        );
        const seeds = [
          { outcome: 'succeeded' as const, durationMs: 1000, promptTokens: 400, completionTokens: 100, modelCalls: 1 },
          { outcome: 'succeeded' as const, durationMs: 1200, promptTokens: 420, completionTokens: 120, modelCalls: 1 },
          {
            outcome: 'failed' as const,
            failureCategory: 'tool_error' as const,
            durationMs: 2000,
            promptTokens: 500,
            completionTokens: 150,
            modelCalls: 2,
          },
        ];
        for (const [index, seed] of seeds.entries()) {
          await db.insert(skillVersionSamples).values({
            id: `svs-${String(index)}`,
            workspaceId: 'ws-1',
            graphId: 'g-1',
            nodeId: 's-1',
            runId: `r-${String(index)}`,
            attempt: 1,
            skillId: 'writer',
            skillVersion: '1.0.0',
            outcome: seed.outcome,
            failureCategory: 'failureCategory' in seed ? seed.failureCategory : null,
            durationMs: seed.durationMs,
            promptTokens: seed.promptTokens,
            completionTokens: seed.completionTokens,
            modelCalls: seed.modelCalls,
            signals: {} as never,
          });
        }
        await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        const prompt = String(
          (llmCalls[0]?.messages?.[0] as { content?: unknown } | undefined)?.content ?? '',
        );
        expect(prompt).toContain('"successRate"');
        expect(prompt).toContain('"failureClusters"');
        expect(prompt).toContain('tool_error');
      },
    );
  });
});


describe('Issue #109 review P0-2/P0-3 engine regressions', () => {
  it('stages pending when the snapshot mounts MCP but the draft removed it mid-run (P0-2 drift bypass)', async () => {
    const snapshot = graphWith(previousPackage());
    (snapshot.nodes.find((n) => n.id === 's-1') as StepNode).mcpServers = [{ serverId: 'srv-x' }];
    const draft = graphWith(previousPackage());
    await withEvolveHarness(
      {
        replies: [candidateReply()],
        graph: snapshot,
        draftGraph: draft,
        insightOutcome: 'succeeded',
        selfTestRunner: okRunner(),
      },
      async ({ deps, workbench, request }) => {
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: okRunner() });
        expect(result.status).toBe('pending');
        const d = await workbench.load('ws-1', 'g-1');
        expect(d?.revision).toBe(1);
        const node = d?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
        expect(node.mcpServers).toBeUndefined();
      },
    );
  });

  it('stages pending when the container reports ok:true but degraded for empty input (P0-3)', async () => {
    const runner: SkillSelfTestRunner = {
      async run(request) {
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          durationMs: 1,
          stdout: '',
          stderr: '',
          degraded: true,
          checks: Object.keys(request.scripts).map((s) => ({
            script: s,
            phase: 'smoke' as const,
            ok: true,
            degraded: true,
          })),
        };
      },
    };
    await withEvolveHarness(
      { replies: [candidateReply()], insightOutcome: 'succeeded' },
      async ({ deps, workbench, request }) => {
        const result = await executeSkillEvolution(deps, request, { selfTestRunner: runner });
        expect(result.status).toBe('pending');
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
      },
    );
  });
});

describe('Issue #181 local-retry wrapper behavior', () => {
  async function createRetryHarness(failures: number) {
    const dir = await mkdtemp(join(tmpdir(), 'sl-skill-evolve-retry-'));
    const database = await createPgliteDatabaseRuntime({ dataDir: dir });
    await database.connect();
    await database.migrate();
    let remaining = failures;
    const realDb = database.db;
    const proxyDb = new Proxy(realDb as unknown as Record<PropertyKey, unknown>, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'insert') {
          return (...args: unknown[]) => {
            if (remaining > 0) {
              remaining -= 1;
              throw new Error('transient-db-outage');
            }
            return (value as (...inner: unknown[]) => unknown).apply(target, args);
          };
        }
        return (value as (...args: unknown[]) => unknown).bind(target);
      },
    });
    const runtime = createLocalWorkflowRuntime({
      db: realDb,
      pollIntervalMs: 10,
      retryBaseBackoffMs: 10,
      retryMaxBackoffMs: 30,
      leaseMs: 2_000,
    });
    const deps = {
      config: { workspaceId: 'ws-retry', skillsRoot: '/nonexistent' },
      db: proxyDb,
      scheduler: { runtime },
    } as unknown as Dependencies;
    createSkillEvolveFunction(deps);
    await runtime.start();
    return {
      database,
      runtime,
      dir,
      remaining: () => remaining,
      setRemaining: (value: number) => {
        remaining = value;
      },
      close: async () => {
        await runtime.stop();
        await database.close();
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      },
    };
  }

  it('retries twice on transient failures and succeeds on the third attempt', async () => {
    const h = await createRetryHarness(2);
    try {
      await h.database.db.insert(runs).values({
        id: 'run-evolve-retry',
        workspaceId: 'ws-retry',
        graphId: 'g-1',
        graphVersion: 1,
        graphSnapshot: {},
        blackboardSnapshot: {},
        status: 'running',
      });
      await h.database.db.insert(skillEvolutionAbsorbPool).values({
        runId: 'run-evolve-retry',
        nodeId: 's-1',
        itemKey: '',
        attempt: 1,
        status: 'applied',
        fingerprint: 'fp-retry',
      });
      await h.runtime.send({
        name: SKILL_EVOLVE_REQUESTED_EVENT,
        data: { runId: 'run-evolve-retry', nodeId: 's-1', attempt: 1 },
      });
      const deadline = Date.now() + 10_000;
      let row:
        | (typeof import('@secondloop/db/schema').workflowRuns.$inferSelect)
        | undefined;
      const { workflowRuns } = await import('@secondloop/db/schema');
      const { eq: eqOp } = await import('drizzle-orm');
      while (Date.now() < deadline) {
        const rows = await h.database.db
          .select()
          .from(workflowRuns)
          .where(eqOp(workflowRuns.functionId, 'secondloop-skill-evolve'));
        row = rows[0];
        if (row?.status === 'succeeded' || row?.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(row?.status).toBe('succeeded');
      expect(row?.attempts).toBe(2);
      expect(h.remaining()).toBe(0);
      expect(row?.output).toMatchObject({ status: 'skipped' });
    } finally {
      await h.close();
    }
  }, 30_000);

  it('fails after retries are exhausted on persistent transient failures', async () => {
    const h = await createRetryHarness(99);
    try {
      await h.runtime.send({
        name: SKILL_EVOLVE_REQUESTED_EVENT,
        data: { runId: 'run-evolve-fail', nodeId: 's-1', attempt: 1 },
      });
      const { workflowRuns } = await import('@secondloop/db/schema');
      const { eq: eqOp } = await import('drizzle-orm');
      const deadline = Date.now() + 10_000;
      let row:
        | (typeof import('@secondloop/db/schema').workflowRuns.$inferSelect)
        | undefined;
      while (Date.now() < deadline) {
        const rows = await h.database.db
          .select()
          .from(workflowRuns)
          .where(eqOp(workflowRuns.functionId, 'secondloop-skill-evolve'));
        row = rows[0];
        if (row?.status === 'succeeded' || row?.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(row?.status).toBe('failed');
      expect(row?.attempts).toBe(3);
      expect(row?.lastError).toContain('transient-db-outage');
    } finally {
      await h.close();
    }
  }, 30_000);
});
