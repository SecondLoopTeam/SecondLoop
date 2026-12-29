import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  CanvasStreamEvent,
  GraphIR,
  InvokeFastNodeParams,
  InvokeFastNodeResult,
  PortSpec,
  SkillProcessSummary,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import { shouldEvolve } from '@secondloop/core';
import type { SkillSelfTestRequest, SkillSelfTestRunner } from '@secondloop/adapters-selfhost';
import { createWorkbenchStore } from '@secondloop/db';
import {
  canvasEvents,
  runNodeVariantOverrides,
  runs,
  sandboxResults,
  skillEvolutionAttempts,
  skillEvolutionProposals,
} from '@secondloop/db/schema';
import { withDb } from '../../../packages/db/src/test-support.js';
import type { Dependencies } from './deps.js';
import { executeSkillEvolution } from './skill-evolve-function.js';
import {
  computeSkillEvolutionState,
  latestAppliedSkillEvolutionProposal,
} from './skill-evolve-guard.js';
import { loadRunNodeVariantOverride } from './skill-evolve-runtime.js';
import { recordSkillRunInsightsAtNodeEnd } from './skill-run-insights.js';
import { restoreSkillEvolution } from './workbench-routes.js';

/**
 * Issue #95 WP3: "failure never silently overwrites the draft" — end-to-end assertions.
 *
 * Track 1 (main cd98669) already forces `failed`/`timed_out` candidates into `stagePending`
 * and keeps non-skill infrastructure faults from triggering evolution. These tests drive the
 * REAL chain — recorded run evidence → `recordSkillRunInsightsAtNodeEnd` (classification +
 * `shouldEvolve` trigger) → `executeSkillEvolution` (mocked fast model + stubbed self-test
 * runner) → `applyOrStageSkillEvolution` → DB rows/draft → canvas read model / restore — so
 * that contract cannot regress.
 */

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

/**
 * The engine normalizes a candidate that ships a companion script by declaring
 * `run_skill_script` in `allowedTools`, so an applied variant carries this rendering.
 */
const PROPOSED_MARKDOWN_NORMALIZED = PROPOSED_MARKDOWN.replace(
  '  - read_file\n',
  '  - read_file\n  - run_skill_script\n',
);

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

function mockLlm(replies: string[]): {
  calls: InvokeFastNodeParams[];
  invokeFastNode: (params: InvokeFastNodeParams) => Promise<InvokeFastNodeResult>;
} {
  const calls: InvokeFastNodeParams[] = [];
  const invokeFastNode = async (params: InvokeFastNodeParams): Promise<InvokeFastNodeResult> => {
    const index = calls.length;
    calls.push(params);
    const reply = replies[Math.min(index, replies.length - 1)] ?? '';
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

function failingRunner(): SkillSelfTestRunner {
  return {
    async run(request) {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        durationMs: 1,
        stdout: '',
        stderr: '',
        checks: Object.keys(request.scripts).map((script) => ({
          script,
          phase: 'smoke' as const,
          ok: false,
          exitCode: 1,
          stderr: 'smoke check failed',
        })),
      };
    },
  };
}

interface EvidenceSeed {
  nodeOutcome: { status: 'succeeded' | 'failed' | 'timed_out' | 'aborted'; error?: string };
  sandbox?: { status: string; error?: string; processSummary?: SkillProcessSummary };
  events?: Array<{ kind: CanvasStreamEvent['kind']; payload: Record<string, unknown> }>;
  existingScriptCount?: number;
  runStatus?: string;
}

interface FailureStageContext {
  deps: Dependencies;
  workbench: ReturnType<typeof createWorkbenchStore>;
  db: Parameters<Parameters<typeof withDb>[0]>[0];
  insights: Awaited<ReturnType<typeof recordSkillRunInsightsAtNodeEnd>>;
  llmCalls: InvokeFastNodeParams[];
  request: { runId: string; nodeId: string; attempt: number };
  selfTestRunner: SkillSelfTestRunner;
}

async function withFailureStageEvidence(
  seed: EvidenceSeed,
  replies: string[],
  run: (ctx: FailureStageContext) => Promise<void>,
  options: { selfTestRunner?: SkillSelfTestRunner } = {},
): Promise<void> {
  await withDb(async (db) => {
    for (const statement of EXTRA_DDL) {
      await db.execute(sql.raw(statement));
    }
    const workbench = createWorkbenchStore(db);
    const graph = graphWith(previousPackage());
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
      id: 'run-1',
      workspaceId: 'ws-1',
      graphId: 'g-1',
      graphVersion: 1,
      graphSnapshot: graph,
      blackboardSnapshot: blackboard,
      status: seed.runStatus ?? 'failed',
    });
    if (seed.sandbox !== undefined) {
      await db.insert(sandboxResults).values({
        runId: 'run-1',
        nodeId: 's-1',
        attempt: 1,
        idempotencyKey: 'idem-1',
        status: seed.sandbox.status,
        ...(seed.sandbox.error === undefined ? {} : { error: seed.sandbox.error }),
        ...(seed.sandbox.processSummary === undefined
          ? {}
          : { processSummary: seed.sandbox.processSummary }),
      });
    }
    for (const [index, event] of (seed.events ?? []).entries()) {
      await db.insert(canvasEvents).values({
        runId: 'run-1',
        seq: index + 1,
        nodeId: 's-1',
        attempt: 1,
        ts: 1000 + index,
        kind: event.kind,
        payload: event.payload,
      });
    }
    const llm = mockLlm(replies);
    const deps = {
      config: { workspaceId: 'ws-1', actorId: 'operator', skillsRoot: '/nonexistent' },
      db,
      workbench,
      workflows: { latest: async () => ({ graphId: 'g-1' }) },
      llmGateway: { invokeFastNode: llm.invokeFastNode },
    } as unknown as Dependencies;
    const insights = await recordSkillRunInsightsAtNodeEnd(db, {
      runId: 'run-1',
      workspaceId: 'ws-1',
      nodeId: 's-1',
      attempt: 1,
      skillId: 'writer',
      skillVersion: '1.0.0',
      variantId: 's-1-variant',
      existingScriptCount: seed.existingScriptCount ?? 0,
      nodeOutcome: seed.nodeOutcome,
    });
    await run({
      deps,
      workbench,
      db,
      insights,
      llmCalls: llm.calls,
      request: { runId: 'run-1', nodeId: 's-1', attempt: 1 },
      selfTestRunner: options.selfTestRunner ?? okRunner(),
    });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Issue #95 WP3: failure never silently overwrites the draft', () => {
  it.each(['failed', 'timed_out'] as const)(
    'stages a skill-attributed %s evolution as a pending suggestion only (no applied row, draft untouched, UI waiting)',
    async (outcome) => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const seed: EvidenceSeed =
        outcome === 'failed'
          ? {
              nodeOutcome: { status: 'failed', error: 'step failed: tool error' },
              events: [
                {
                  kind: 'tool_end',
                  payload: {
                    toolName: 'browser_extract',
                    ok: false,
                    error: 'element not found',
                  },
                },
              ],
            }
          : {
              nodeOutcome: { status: 'failed', error: 'sandbox reported timed_out' },
              sandbox: {
                status: 'timed_out',
                error: 'script timed out after 30s',
                processSummary: {
                  version: 1,
                  steps: [
                    {
                      kind: 'script',
                      name: 'collect.mjs',
                      ok: false,
                      error: 'script timed out after 30s',
                    },
                  ],
                },
              },
            };
      await withFailureStageEvidence(seed, [candidateReply()], async ({
        deps,
        workbench,
        db,
        insights,
        request,
        selfTestRunner,
      }) => {
        expect(insights).not.toBeNull();
        expect(insights?.outcome).toBe(outcome);
        // Track 1 classification: an internally attributed failure, not external infra noise.
        expect(insights?.signals.nonSkillFailure).toBeUndefined();
        expect(insights?.triggerReason).not.toBeNull();
        expect(shouldEvolve({ outcome: insights!.outcome, signals: insights!.signals })).toBe(true);

        const result = await executeSkillEvolution(deps, request, { selfTestRunner });

        expect(result.status).toBe('pending');
        expect(result.proposalId).toBeDefined();
        expect(result.attempts).toBe(1);

        const proposalRows = await db.select().from(skillEvolutionProposals);
        expect(proposalRows).toHaveLength(1);
        expect(proposalRows[0]?.status).toBe('pending');
        expect(proposalRows.filter((row) => row.status === 'applied')).toHaveLength(0);
        expect(proposalRows[0]?.summary).toContain('待确认');
        expect(proposalRows[0]?.summary).toContain(
          outcome === 'timed_out' ? '来源运行超时' : '来源运行失败',
        );
        expect(proposalRows[0]?.summary).toContain('不直接覆盖草稿');
        expect(proposalRows[0]?.previousVariant).toEqual(previousPackage());
        expect(proposalRows[0]?.proposedVariant).toEqual({
          skillMarkdown: PROPOSED_MARKDOWN_NORMALIZED,
          scripts: { 'collect.mjs': "process.stdout.write('ok');" },
        });
        expect(
          await latestAppliedSkillEvolutionProposal(deps, 'ws-1', 'g-1', 's-1'),
        ).toBeNull();

        // Draft untouched: same revision and same private variant.
        const draft = await workbench.load('ws-1', 'g-1');
        expect(draft?.revision).toBe(1);
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        expect(node.skillRef?.variant?.skillMarkdown).toBe(PREVIOUS_MARKDOWN);
        expect(node.skillRef?.variant?.scripts).toEqual({});

        // No runtime variant override was written for the staged candidate.
        expect(await db.select().from(runNodeVariantOverrides)).toHaveLength(0);
        expect(await loadRunNodeVariantOverride(db, 'run-1', 's-1')).toBeNull();

        // The attempt row is the structured terminal record of the staged suggestion.
        const attemptRows = await db.select().from(skillEvolutionAttempts);
        expect(attemptRows).toHaveLength(1);
        expect(attemptRows[0]?.status).toBe('pending');
        expect(attemptRows[0]?.gateStatus).toBe('passed');
        expect(proposalRows[0]?.sourceAttemptId).toBe(attemptRows[0]?.id);

        // Canvas/UI read model exposes a pending suggestion awaiting review, never applied.
        const state = await computeSkillEvolutionState(deps, 'ws-1', 'g-1', draft!.graph);
        expect(state.nodes['s-1']?.pending).toBeDefined();
        expect(state.nodes['s-1']?.pending?.status).toBe('pending');
        expect(state.nodes['s-1']?.pending?.summary).toContain('待确认');
        expect(state.nodes['s-1']?.applied).toBeUndefined();
        expect(state.nodes['s-1']?.unreadCount).toBeGreaterThanOrEqual(1);
        expect(state.nodes['s-1']?.latestAttempt?.status).toBe('pending');
      });
    },
  );

  const successCases: Array<{
    name: string;
    expectedOutcome: 'succeeded' | 'stalled_resumed' | 'takeover_resumed';
    seed: EvidenceSeed;
  }> = [
    {
      name: 'succeeded with a self-healed probe error and repeated mechanical ops',
      expectedOutcome: 'succeeded',
      seed: {
        nodeOutcome: { status: 'succeeded' },
        sandbox: {
          status: 'succeeded',
          processSummary: {
            version: 1,
            steps: [
              {
                kind: 'tool',
                name: 'read_file',
                ok: false,
                error: 'ENOENT: no such file or directory',
              },
              { kind: 'tool', name: 'write_file', ok: true },
              {
                kind: 'tool',
                name: 'convert_units',
                ok: true,
                inputShape: '{v:number}',
                resultShape: '{v:number}',
              },
              {
                kind: 'tool',
                name: 'convert_units',
                ok: true,
                inputShape: '{v:number}',
                resultShape: '{v:number}',
              },
            ],
          },
        },
      },
    },
    {
      name: 'stalled_resumed',
      expectedOutcome: 'stalled_resumed',
      seed: {
        nodeOutcome: { status: 'succeeded' },
        events: [
          { kind: 'checkpoint_waiting', payload: { checkpointKind: 'stalled' } },
          {
            kind: 'checkpoint_resolved',
            payload: { checkpointKind: 'stalled', decision: 'resumed' },
          },
        ],
      },
    },
    {
      name: 'takeover_resumed',
      expectedOutcome: 'takeover_resumed',
      seed: {
        nodeOutcome: { status: 'succeeded' },
        events: [
          { kind: 'checkpoint_waiting', payload: { checkpointKind: 'operator_takeover' } },
          {
            kind: 'checkpoint_resolved',
            payload: { checkpointKind: 'operator_takeover', decision: 'resumed' },
          },
        ],
      },
    },
  ];

  it.each(successCases)(
    'still auto-applies a $name evolution and keeps previous_variant restorable',
    async ({ expectedOutcome, seed }) => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      await withFailureStageEvidence(
        { ...seed, runStatus: 'succeeded' },
        [candidateReply()],
        async ({ deps, workbench, db, insights, request, selfTestRunner }) => {
          expect(insights?.outcome).toBe(expectedOutcome);
          expect(insights?.triggerReason).not.toBeNull();
          expect(shouldEvolve({ outcome: insights!.outcome, signals: insights!.signals })).toBe(
            true,
          );

          const result = await executeSkillEvolution(deps, request, { selfTestRunner });
          expect(result.status).toBe('applied');

          const draft = await workbench.load('ws-1', 'g-1');
          expect(draft?.revision).toBe(2);
          const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
          expect(node.skillRef?.variant?.skillMarkdown).toBe(PROPOSED_MARKDOWN_NORMALIZED);
          expect(node.skillRef?.variant?.scripts).toEqual({
            'collect.mjs': "process.stdout.write('ok');",
          });

          const proposalRows = await db.select().from(skillEvolutionProposals);
          expect(proposalRows).toHaveLength(1);
          expect(proposalRows[0]?.status).toBe('applied');
          expect(proposalRows[0]?.previousVariant).toEqual(previousPackage());

          const applied = await latestAppliedSkillEvolutionProposal(deps, 'ws-1', 'g-1', 's-1');
          expect(applied?.id).toBe(proposalRows[0]?.id);

          const overrideRows = await db.select().from(runNodeVariantOverrides);
          expect(overrideRows).toHaveLength(1);
          expect(overrideRows[0]?.proposalId).toBe(result.proposalId);
          expect(overrideRows[0]?.appliedRevision).toBe(2);

          const state = await computeSkillEvolutionState(deps, 'ws-1', 'g-1', draft!.graph);
          expect(state.nodes['s-1']?.applied).toBeDefined();
          expect(state.nodes['s-1']?.pending).toBeUndefined();

          // One-click restore returns only this node to the pre-evolution variant.
          const restored = await restoreSkillEvolution(deps, { graphId: 'g-1', nodeId: 's-1' });
          expect(restored.revision).toBe(3);
          const restoredNode = restored.graph.nodes.find(
            (entry) => entry.id === 's-1',
          ) as StepNode;
          expect(restoredNode.skillRef?.variant?.skillMarkdown).toBe(PREVIOUS_MARKDOWN);
          expect(restoredNode.skillRef?.variant?.scripts).toEqual({});
          const afterRestore = await db.select().from(skillEvolutionProposals);
          expect(afterRestore[0]?.status).toBe('rolled_back');
        },
      );
    },
  );

  const externalFaultCases: Array<{ detail: string; seed: EvidenceSeed }> = [
    {
      detail: 'model unavailable',
      seed: { nodeOutcome: { status: 'failed', error: '所选模型当前不可用' } },
    },
    {
      detail: 'container OOM',
      seed: { nodeOutcome: { status: 'failed', error: 'container out of memory (OOM)' } },
    },
    {
      detail: 'browser Target crashed surfaced via a tool error',
      seed: {
        nodeOutcome: { status: 'failed', error: 'browser_click failed' },
        events: [
          {
            kind: 'tool_end',
            payload: { toolName: 'browser_click', ok: false, error: 'Target crashed' },
          },
        ],
      },
    },
  ];

  it.each(externalFaultCases)(
    'never triggers evolution for an external/non-skill fault ($detail)',
    async ({ seed }) => {
      await withFailureStageEvidence(seed, [candidateReply()], async ({
        deps,
        workbench,
        db,
        insights,
        request,
        selfTestRunner,
        llmCalls,
      }) => {
        expect(insights).not.toBeNull();
        expect(insights?.outcome).toBe('failed');
        // Track 1 classification + trigger guard.
        expect(insights?.signals.nonSkillFailure).toBe(true);
        expect(insights?.signals.externalNoise).toBe(true);
        expect(insights?.triggerReason).toBeNull();
        expect(shouldEvolve({ outcome: insights!.outcome, signals: insights!.signals })).toBe(
          false,
        );

        // Mirrors run-function's wiring: only a non-null triggerReason requests evolution.
        if (insights !== null && insights.triggerReason !== null) {
          await executeSkillEvolution(deps, request, { selfTestRunner });
        }

        expect(llmCalls).toHaveLength(0);
        expect(await db.select().from(skillEvolutionProposals)).toHaveLength(0);
        expect(await db.select().from(skillEvolutionAttempts)).toHaveLength(0);
        expect(await db.select().from(runNodeVariantOverrides)).toHaveLength(0);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
      });
    },
  );

  it('keeps a failed-source candidate that fails the syntax gate as a structured failure (no throw, draft untouched)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const badScript = candidateReply({ scripts: { 'collect.mjs': 'function (' } });
    await withFailureStageEvidence(
      { nodeOutcome: { status: 'failed', error: 'step failed: tool error' } },
      [badScript, badScript],
      async ({ deps, workbench, db, insights, request, selfTestRunner, llmCalls }) => {
        expect(insights?.triggerReason).not.toBeNull();

        const result = await executeSkillEvolution(deps, request, { selfTestRunner });

        expect(result.status).toBe('abandoned');
        expect(result.attempts).toBe(2);
        expect(result.reason).toContain('语法检查未通过');
        expect(llmCalls).toHaveLength(2);

        expect(await db.select().from(skillEvolutionProposals)).toHaveLength(0);
        expect(await db.select().from(runNodeVariantOverrides)).toHaveLength(0);
        const draft = await workbench.load('ws-1', 'g-1');
        expect(draft?.revision).toBe(1);
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        expect(node.skillRef?.variant?.skillMarkdown).toBe(PREVIOUS_MARKDOWN);
        expect(node.skillRef?.variant?.scripts).toEqual({});

        const attemptRows = await db.select().from(skillEvolutionAttempts);
        expect(attemptRows).toHaveLength(1);
        expect(attemptRows[0]?.status).toBe('failed');
        expect(attemptRows[0]?.reasonCode).toBe('gate_failed');
        expect(attemptRows[0]?.gateStatus).toBe('failed');
        const failures =
          (attemptRows[0]?.gateSummary as { failures?: Array<{ gate?: string }> } | null)
            ?.failures ?? [];
        expect(failures.some((failure) => failure.gate === 'syntax')).toBe(true);
        expect(warn).toHaveBeenCalled();
      },
    );
  });

  it('keeps a failed-source candidate that fails the Gate 3 self-test as a structured failure (no throw, draft untouched)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withFailureStageEvidence(
      { nodeOutcome: { status: 'failed', error: 'step failed: tool error' } },
      [
        candidateReply({
          summary: '第一次',
          scripts: { 'collect.mjs': "process.stdout.write('one');" },
        }),
        candidateReply({
          summary: '第二次',
          scripts: { 'collect.mjs': "process.stdout.write('two');" },
        }),
      ],
      async ({ deps, workbench, db, insights, request, selfTestRunner, llmCalls }) => {
        expect(insights?.triggerReason).not.toBeNull();

        const result = await executeSkillEvolution(deps, request, { selfTestRunner });

        expect(result.status).toBe('abandoned');
        expect(result.attempts).toBe(2);
        expect(result.reason).toContain('断网容器自测未通过');
        expect(llmCalls).toHaveLength(2);

        expect(await db.select().from(skillEvolutionProposals)).toHaveLength(0);
        expect(await db.select().from(runNodeVariantOverrides)).toHaveLength(0);
        expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);

        const attemptRows = await db.select().from(skillEvolutionAttempts);
        expect(attemptRows).toHaveLength(1);
        expect(attemptRows[0]?.status).toBe('failed');
        expect(attemptRows[0]?.reasonCode).toBe('gate_failed');
        expect(attemptRows[0]?.gateStatus).toBe('failed');
        const failures =
          (attemptRows[0]?.gateSummary as { failures?: Array<{ gate?: string }> } | null)
            ?.failures ?? [];
        expect(failures.some((failure) => failure.gate === 'selftest')).toBe(true);
      },
      { selfTestRunner: failingRunner() },
    );
  });
});
