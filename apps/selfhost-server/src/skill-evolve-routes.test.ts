import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type {
  AcceptSkillEvolutionProposalResponse,
  ArtifactNode,
  BipartiteEdge,
  GetSkillEvolutionStateResponse,
  GraphIR,
  PortSpec,
  RejectSkillEvolutionProposalResponse,
  RestoreSkillEvolutionResponse,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import { diffSkillVariants } from '@secondloop/core';
import type { SkillSelfTestRunner } from '@secondloop/adapters-selfhost';
import { createWorkbenchStore } from '@secondloop/db';
import {
  runs,
  skillEvolutionAttempts,
  skillEvolutionClaims,
  skillEvolutionProposals,
} from '@secondloop/db/schema';
import { eq } from 'drizzle-orm';
import { withDb } from '../../../packages/db/src/test-support.js';
import type { Dependencies } from './deps.js';
import {
  applyOrStageSkillEvolution,
  insertSkillEvolutionProposal,
  loadSkillEvolutionProposal,
} from './skill-evolve-guard.js';
import {
  startSkillEvolutionAttempt,
  tryAcquireEvolutionClaim,
} from './skill-evolve-runtime.js';
import {
  acceptSkillEvolutionProposal,
  mutateDraft,
  registerSkillEvolutionRoutes,
  rejectSkillEvolutionProposal,
  restoreSkillEvolution,
  undoDraft,
} from './workbench-routes.js';

const PORT = (slot: string): PortSpec => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
});

const validMarkdown = (body: string): string =>
  ['---', 'name: writer', 'description: Writes a note', '---', '', body].join('\n');

function pkg(tag: string): SkillVariantPackage {
  return {
    skillMarkdown: validMarkdown(`# Writer ${tag}\n\nBody ${tag}.`),
    scripts: { [`${tag}.js`]: `process.stdout.write('${tag}');` },
  };
}

function stepNode(id: string, skillId: string, variant: SkillVariantPackage): StepNode {
  return {
    id,
    nodeType: 'step',
    label: 'Write',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId,
      skillVersion: '1.0.0',
      variant: {
        baseSkillId: skillId,
        baseSkillVersion: '1.0.0',
        variantId: `${id}-variant`,
        skillMarkdown: variant.skillMarkdown,
        scripts: { ...variant.scripts },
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

function twoStepGraph(
  first: SkillVariantPackage,
  second: SkillVariantPackage,
  secondLabel = 'Write 2',
): GraphIR {
  const artifact = (id: string, label: string): ArtifactNode => ({
    id,
    nodeType: 'artifact',
    label,
    dataType: { media: 'markdown', cardinality: 'single' },
  });
  const s1 = stepNode('s-1', 'writer-one', first);
  const s2 = stepNode('s-2', 'writer-two', second);
  s2.label = secondLabel;
  const edges: BipartiteEdge[] = [
    { id: 'e1', source: 'a-in', target: 's-1', direction: 'artifact_to_step', slot: 'topic', kind: 'data' },
    { id: 'e2', source: 's-1', target: 'a-mid', direction: 'step_to_artifact', slot: 'result', kind: 'data' },
    { id: 'e3', source: 'a-mid', target: 's-2', direction: 'artifact_to_step', slot: 'topic', kind: 'data' },
    { id: 'e4', source: 's-2', target: 'a-out', direction: 'step_to_artifact', slot: 'result', kind: 'data' },
  ];
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [artifact('a-in', 'Input'), s1, artifact('a-mid', 'Mid'), s2, artifact('a-out', 'Output')],
    edges,
  };
}

function okRunner(): SkillSelfTestRunner {
  return {
    async run(request) {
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

function request(
  method: string,
  path: string,
  body?: unknown,
  authenticated = true,
): Request {
  const headers: Record<string, string> = {};
  if (authenticated) headers.authorization = 'Bearer test';
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

interface RouteHarness {
  app: Hono;
  deps: Dependencies;
  workbench: ReturnType<typeof createWorkbenchStore>;
}

async function withRouteHarness(
  initialGraph: GraphIR,
  run: (ctx: RouteHarness) => Promise<void>,
): Promise<void> {
  await withDb(async (db) => {
    const workbench = createWorkbenchStore(db);
    const deps = {
      config: { workspaceId: 'ws-1' },
      auth: {
        verifyRequest: async (req: Request) =>
          req.headers.get('authorization') === 'Bearer test'
            ? { actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }
            : null,
      },
      workflows: { latest: async () => ({ graphId: initialGraph.graphId }) },
      workbench,
      db,
    } as unknown as Dependencies;
    await workbench.save({
      workspaceId: 'ws-1',
      graphId: initialGraph.graphId,
      graph: initialGraph,
      blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
      positions: {},
      pushUndo: false,
    });
    const app = new Hono();
    registerSkillEvolutionRoutes(app, deps);
    await run({ app, deps, workbench });
  });
}

describe('GET /workbench/evolution', () => {
  it('requires identity', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app }) => {
      const res = await app.request(request('GET', '/workbench/evolution?graphId=g-1', undefined, false));
      expect(res.status).toBe(401);
    });
  });

  it('returns applied state and a pending view with the file-level diff', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const applied = await applyOrStageSkillEvolution(
        {
          graphId: 'g-1',
          nodeId: 's-1',
          workspaceId: 'ws-1',
          previousVariant: pkg('old1'),
          proposedVariant: pkg('new1'),
          summary: '补充了脚本',
        },
        { deps, selfTestRunner: okRunner() },
      );
      expect(applied.status).toBe('applied');

      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(2);
      // Pending proposal for the other node, computed against the current revision.
      const pendingPrevious: SkillVariantPackage = {
        skillMarkdown: validMarkdown('# Writer old2\n\nBody old2.'),
        scripts: { 'old2.js': 'old body', 'drop.js': 'drop me' },
      };
      const pendingProposed: SkillVariantPackage = {
        skillMarkdown: validMarkdown('# Writer old2\n\nImproved body.'),
        scripts: { 'old2.js': 'new body', 'add.js': 'add me' },
      };
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-2',
        baseRevision: 2,
        preChangeRevision: 2,
        previousVariant: pendingPrevious,
        proposedVariant: pendingProposed,
        summary: '新增 add.js',
        status: 'pending',
      });

      const res = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      expect(res.status).toBe(200);
      const state = (await res.json()) as GetSkillEvolutionStateResponse;
      expect(state.nodes['s-1']?.applied).toMatchObject({
        proposalId: applied.proposalId,
        variantId: 's-1-variant',
        summary: '补充了脚本',
        previousVariant: pkg('old1'),
      });
      expect(typeof state.nodes['s-1']?.applied?.createdAt).toBe('string');
      expect(state.nodes['s-1']?.pending).toBeUndefined();

      expect(state.nodes['s-2']?.applied).toBeUndefined();
      expect(state.nodes['s-2']?.pending).toMatchObject({
        id: pending.id,
        status: 'pending',
        summary: '新增 add.js',
        skillPackageDiff: diffSkillVariants(pendingPrevious, pendingProposed),
      });
      expect(state.nodes['s-2']?.pending?.skillPackageDiff).toEqual({
        skillMarkdownChanged: true,
        scripts: { added: ['add.js'], updated: ['old2.js'], removed: ['drop.js'] },
      });
    });
  });
});

describe('POST /workbench/evolution/proposals/:id/accept', () => {
  it('applies the proposed variant to the node, pushes undo, and marks the proposal applied', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: '采纳候选',
        status: 'pending',
      });

      const res = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, { baseRevision: 1 }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as AcceptSkillEvolutionProposalResponse;
      expect(body.revision).toBe(2);
      expect(body.proposal.status).toBe('applied');
      expect(body.proposal.skillPackageDiff).toEqual(diffSkillVariants(pkg('old1'), pkg('new1')));
      expect(body.node.applied).toMatchObject({
        proposalId: pending.id,
        variantId: 's-1-variant',
        previousVariant: pkg('old1'),
      });
      expect(body.node.pending).toBeUndefined();
      expect(body.canUndo).toBe(true);
      expect(body.diff.modifiedNodes.some((entry) => entry.nodeId === 's-1')).toBe(true);
      const node = body.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(pkg('new1').skillMarkdown);
      expect(node.skillRef?.variant?.scripts).toEqual(pkg('new1').scripts);

      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(2);
      const row = await loadSkillEvolutionProposal(deps, 'ws-1', pending.id);
      expect(row?.status).toBe('applied');
    });
  });

  it('accepts a pending proposal after the draft moved, keeping current node metadata and pushing undo', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      // The operator hand-edits the very node the proposal targets: the draft moves to
      // revision 2 and the node's variant metadata changes. Under the full schema the variant
      // change expires pending auto proposals, so the stale-baseline pending row is staged
      // afterwards (baseRevision still 1) to exercise accept's moved-draft handling.
      const beforeEdit = await workbench.load('ws-1', 'g-1');
      const originalNode = beforeEdit?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      const originalVariant = originalNode.skillRef?.variant;
      expect(originalVariant).toBeDefined();
      const edited = await mutateDraft(deps, {
        graphId: 'g-1',
        baseRevision: 1,
        mutations: [
          {
            kind: 'updateStep',
            nodeId: 's-1',
            patch: {
              label: 'Manual Edit',
              variant: {
                ...originalVariant!,
                variantId: 's-1-manual-variant',
                skillMarkdown: validMarkdown('# Writer manual\n\nHand edited.'),
                scripts: { 'manual.js': "process.stdout.write('manual');" },
              },
            },
          },
        ],
        label: 'manual edit',
      });
      expect(edited.revision).toBe(2);

      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: '采纳被搁置的候选',
        status: 'pending',
      });

      const res = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, { baseRevision: 2 }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as AcceptSkillEvolutionProposalResponse;
      expect(body.revision).toBe(3);
      expect(body.proposal.status).toBe('applied');
      const manualPackage: SkillVariantPackage = {
        skillMarkdown: validMarkdown('# Writer manual\n\nHand edited.'),
        scripts: { 'manual.js': "process.stdout.write('manual');" },
      };
      expect(body.proposal.previousVariant).toEqual(manualPackage);
      expect(body.proposal.preChangeRevision).toBe(2);
      expect(body.node.applied).toMatchObject({
        proposalId: pending.id,
        previousVariant: manualPackage,
      });
      expect(body.node.pending).toBeUndefined();
      expect(body.canUndo).toBe(true);

      const node = body.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.label).toBe('Manual Edit');
      expect(node.skillRef?.variant).toMatchObject({
        baseSkillId: 'writer-one',
        baseSkillVersion: '1.0.0',
        variantId: 's-1-manual-variant',
        skillMarkdown: pkg('new1').skillMarkdown,
        scripts: pkg('new1').scripts,
      });
      expect(node.skillRef?.variant?.inputs).toEqual([PORT('topic')]);
      expect(node.skillRef?.variant?.outputs).toEqual([PORT('result')]);

      // Undo reverts only the accept, back to the operator's hand edit.
      const undone = await undoDraft(deps, 3, 'g-1');
      const undoneNode = undone.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(undoneNode.skillRef?.variant?.skillMarkdown).toBe(validMarkdown('# Writer manual\n\nHand edited.'));
      const row = await loadSkillEvolutionProposal(deps, 'ws-1', pending.id);
      expect(row?.status).toBe('applied');

      // Restore after accepting a pending proposal returns to the operator's hand edit
      // V_manual, NOT the stale V0 snapshot the proposal was computed against (P1-3).
      const restoredRes = await app.request(
        request('POST', '/workbench/evolution/restore', { graphId: 'g-1', nodeId: 's-1' }),
      );
      expect(restoredRes.status).toBe(200);
      const restoredBody = (await restoredRes.json()) as RestoreSkillEvolutionResponse;
      const restoredNode = restoredBody.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(restoredNode.skillRef?.variant?.skillMarkdown).toBe(manualPackage.skillMarkdown);
      expect(restoredNode.skillRef?.variant?.scripts).toEqual(manualPackage.scripts);
      const rowAfterRestore = await loadSkillEvolutionProposal(deps, 'ws-1', pending.id);
      expect(rowAfterRestore?.status).toBe('rolled_back');
    });
  });

  it('claims the proposal before touching the draft (concurrent reject wins → 409, draft unchanged)', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: '只应用一次',
        status: 'pending',
      });
      const originalLoad = workbench.load.bind(workbench);
      let raced = false;
      workbench.load = async (workspaceId, graphId) => {
        if (!raced) {
          raced = true;
          // A concurrent reject lands between accept's proposal read and its CAS claim.
          await deps.db
            .update(skillEvolutionProposals)
            .set({ status: 'rejected' })
            .where(eq(skillEvolutionProposals.id, pending.id));
        }
        return await originalLoad(workspaceId, graphId);
      };
      const res = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, { baseRevision: 1 }),
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'proposal_not_pending', status: 'rejected' });
      // The proposal claim failed first, so the draft was never mutated.
      const draft = await originalLoad('ws-1', 'g-1');
      expect(draft?.revision).toBe(1);
      const node = draft?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(pkg('old1').skillMarkdown);
      const row = await loadSkillEvolutionProposal(deps, 'ws-1', pending.id);
      expect(row?.status).toBe('rejected');
    });
  });

  it('rolls the proposal applied→pending when the draft save fails after the claim', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: '保存冲突回滚',
        status: 'pending',
      });
      const originalLoad = workbench.load.bind(workbench);
      let loads = 0;
      workbench.load = async (workspaceId, graphId) => {
        loads += 1;
        const draft = await originalLoad(workspaceId, graphId);
        // The second load is mutateDraft's; simulate a concurrent edit raising the revision.
        if (loads === 2 && draft !== null) return { ...draft, revision: draft.revision + 1 };
        return draft;
      };
      const res = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, { baseRevision: 1 }),
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'revision_conflict', revision: 2 });
      const row = await loadSkillEvolutionProposal(deps, 'ws-1', pending.id);
      expect(row?.status).toBe('pending');
      expect(row?.previousVariant).toEqual(pkg('old1'));
      expect(row?.preChangeRevision).toBe(1);
      const draft = await originalLoad('ws-1', 'g-1');
      expect(draft?.revision).toBe(1);
      const node = draft?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(pkg('old1').skillMarkdown);
    });
  });

  it('uses the current draft revision when accept omits baseRevision', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: '无基线采纳',
        status: 'pending',
      });
      const edited = await mutateDraft(deps, {
        graphId: 'g-1',
        baseRevision: 1,
        mutations: [{ kind: 'updateStep', nodeId: 's-2', patch: { label: 'Edited' } }],
        label: 'manual edit',
      });
      expect(edited.revision).toBe(2);

      const res = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, {}),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as AcceptSkillEvolutionProposalResponse;
      expect(body.revision).toBe(3);
      expect(body.proposal.status).toBe('applied');
      const node = body.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(pkg('new1').skillMarkdown);
      expect(node.skillRef?.variant?.scripts).toEqual(pkg('new1').scripts);
    });
  });

  it('answers 409 for a stale baseRevision or a concurrent save without writing', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: '采纳候选',
        status: 'pending',
      });

      const edited = await mutateDraft(deps, {
        graphId: 'g-1',
        baseRevision: 1,
        mutations: [{ kind: 'updateStep', nodeId: 's-2', patch: { label: 'Edited' } }],
        label: 'manual edit',
      });
      expect(edited.revision).toBe(2);

      const stale = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, { baseRevision: 1 }),
      );
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: 'revision_conflict', revision: 2 });
      const stillPending = await loadSkillEvolutionProposal(deps, 'ws-1', pending.id);
      expect(stillPending?.status).toBe('pending');
      const afterStale = await workbench.load('ws-1', 'g-1');
      expect(afterStale?.revision).toBe(2);
      const staleNode = afterStale?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(staleNode.skillRef?.variant?.skillMarkdown).toBe(pkg('old1').skillMarkdown);

      // A competing edit lands between accept's revision check and its CAS save.
      const originalSave = workbench.save.bind(workbench);
      let competingWritten = false;
      workbench.save = async (params) => {
        if (!competingWritten) {
          competingWritten = true;
          const current = await workbench.load('ws-1', 'g-1');
          if (current !== null) {
            const competingGraph: GraphIR = {
              ...current.graph,
              nodes: current.graph.nodes.map((node) =>
                node.id === 's-2' ? { ...node, label: 'Concurrent edit' } : node,
              ),
            };
            await originalSave({
              ...params,
              graph: competingGraph,
              baseRevision: current.revision,
              pushUndo: true,
              undoLabel: 'concurrent edit',
            });
          }
        }
        return await originalSave(params);
      };

      const lost = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, { baseRevision: 2 }),
      );
      expect(lost.status).toBe(409);
      expect(await lost.json()).toMatchObject({ error: 'revision_conflict', revision: 3 });
      const pendingAfterLoss = await loadSkillEvolutionProposal(deps, 'ws-1', pending.id);
      expect(pendingAfterLoss?.status).toBe('pending');
      const afterLoss = await workbench.load('ws-1', 'g-1');
      expect(afterLoss?.revision).toBe(3);
      const lossNode = afterLoss?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(lossNode.skillRef?.variant?.skillMarkdown).toBe(pkg('old1').skillMarkdown);
      const competingNode = afterLoss?.graph.nodes.find((n) => n.id === 's-2') as StepNode;
      expect(competingNode.label).toBe('Concurrent edit');
    });
  });

  it('404s an unknown proposal and 409s a non-pending one through the service function', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      const missing = await app.request(
        request('POST', '/workbench/evolution/proposals/does-not-exist/accept', {}),
      );
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: 'proposal_not_found' });

      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: 'x',
        status: 'pending',
      });
      await acceptSkillEvolutionProposal(deps, pending.id, { baseRevision: 1 });
      await expect(acceptSkillEvolutionProposal(deps, pending.id, {})).rejects.toThrow(/not pending/u);
    });
  });
});

describe('POST /workbench/evolution/proposals/:id/reject', () => {
  it('marks a pending proposal rejected without changing the draft', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: '拒绝候选',
        status: 'pending',
      });
      const res = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/reject`),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as RejectSkillEvolutionProposalResponse;
      expect(body.proposal.status).toBe('rejected');
      expect(body.proposal.skillPackageDiff).toEqual(diffSkillVariants(pkg('old1'), pkg('new1')));
      expect(body.node.pending).toBeUndefined();
      expect(body.node.applied).toBeUndefined();
      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(1);
      await expect(rejectSkillEvolutionProposal(deps, pending.id)).rejects.toThrow(/not pending/u);
    });
  });
});

describe('POST /workbench/evolution/restore', () => {
  it('restores only that node, pushes its own undo, and does not disturb later edits on other nodes', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const applied = await applyOrStageSkillEvolution(
        {
          graphId: 'g-1',
          nodeId: 's-1',
          workspaceId: 'ws-1',
          previousVariant: pkg('old1'),
          proposedVariant: pkg('new1'),
          summary: '应用 s-1',
        },
        { deps, selfTestRunner: okRunner() },
      );
      expect(applied.status).toBe('applied');

      // A later operator edit on the *other* node (and its undo entry) must survive restore.
      const later = await mutateDraft(deps, {
        graphId: 'g-1',
        baseRevision: 2,
        mutations: [{ kind: 'updateStep', nodeId: 's-2', patch: { label: 'Operator later edit' } }],
        label: 'operator edit on s-2',
      });
      expect(later.revision).toBe(3);

      // A stale CAS guard is refused before any mutation.
      const stale = await app.request(
        request('POST', '/workbench/evolution/restore', { graphId: 'g-1', nodeId: 's-1', baseRevision: 2 }),
      );
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: 'revision_conflict', revision: 3 });

      const res = await app.request(
        request('POST', '/workbench/evolution/restore', { graphId: 'g-1', nodeId: 's-1' }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as RestoreSkillEvolutionResponse;
      expect(body.revision).toBe(4);
      expect(body.canUndo).toBe(true);
      expect(body.node.applied).toBeUndefined();
      expect(body.node.pending).toBeUndefined();
      const s1 = body.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      const s2 = body.graph.nodes.find((n) => n.id === 's-2') as StepNode;
      expect(s1.skillRef?.variant?.skillMarkdown).toBe(pkg('old1').skillMarkdown);
      expect(s1.skillRef?.variant?.scripts).toEqual(pkg('old1').scripts);
      // The other node's later edit is untouched.
      expect(s2.label).toBe('Operator later edit');
      expect(s2.skillRef?.variant?.skillMarkdown).toBe(pkg('old2').skillMarkdown);

      const row = await loadSkillEvolutionProposal(deps, 'ws-1', applied.proposalId);
      expect(row?.status).toBe('rolled_back');

      // Restore pushed its own undo entry: undoing it reverts only s-1 back to the evolved
      // variant while s-2's later edit stays put (it never invokes the global draft undo).
      const undone = await undoDraft(deps, 4, 'g-1');
      const afterUndo1 = undone.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      const afterUndo2 = undone.graph.nodes.find((n) => n.id === 's-2') as StepNode;
      expect(afterUndo1.skillRef?.variant?.skillMarkdown).toBe(pkg('new1').skillMarkdown);
      expect(afterUndo2.label).toBe('Operator later edit');

      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(5);
    });
  });

  it('404s when the node has no applied proposal', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      const res = await app.request(
        request('POST', '/workbench/evolution/restore', { graphId: 'g-1', nodeId: 's-1' }),
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: 'proposal_not_found' });
      await expect(restoreSkillEvolution(deps, { graphId: 'g-1', nodeId: 's-1' })).rejects.toThrow(
        /proposal not found/u,
      );
    });
  });
});

describe('accept re-check (Issue #68)', () => {
  it('400s a pending proposal whose step fingerprint drifted (proposal_stale)', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: '基于旧版步骤',
        status: 'pending',
      });
      // Move the node definition after the proposal was staged.
      await deps.db
        .update(skillEvolutionProposals)
        .set({ definitionFingerprint: 'stale-fingerprint' })
        .where(eq(skillEvolutionProposals.id, pending.id));
      const res = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, { baseRevision: 1 }),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'proposal_stale',
        message: '该建议基于旧版步骤，请先重新优化',
      });
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
      expect((await loadSkillEvolutionProposal(deps, 'ws-1', pending.id))?.status).toBe('pending');
    });
  });

  it('400s a pending proposal with a syntax-broken package', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: {
          skillMarkdown: validMarkdown('# Writer new\n\nBroken script.'),
          scripts: { 'broken.js': 'function (' },
        },
        summary: '语法错误',
        status: 'pending',
      });
      const res = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, { baseRevision: 1 }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe('proposal_syntax_invalid');
      expect(body.message).toContain('语法');
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
      expect((await loadSkillEvolutionProposal(deps, 'ws-1', pending.id))?.status).toBe('pending');
    });
  });

  it('accepts a pending proposal staged because it changes the output contract', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps, workbench }) => {
      const contractMarkdown = [
        '---',
        'name: writer-one',
        'description: Writes a note',
        'outputs:',
        '  - slot: result',
        '    label: result',
        '    required: true',
        '    dataType:',
        '      media: markdown',
        '      cardinality: list',
        '---',
        '',
        '# Writer new',
      ].join('\n');
      const pending = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: { skillMarkdown: contractMarkdown, scripts: {} },
        summary: '改输出契约',
        status: 'pending',
      });
      const res = await app.request(
        request('POST', `/workbench/evolution/proposals/${pending.id}/accept`, { baseRevision: 1 }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as AcceptSkillEvolutionProposalResponse;
      expect(body.proposal.status).toBe('applied');
      expect(body.revision).toBe(2);
      const draft = await workbench.load('ws-1', 'g-1');
      const node = draft?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(contractMarkdown);
    });
  });
});

async function seedRunRow(db: Dependencies['db'], runId: string): Promise<void> {
  await db.insert(runs).values({
    id: runId,
    workspaceId: 'ws-1',
    graphId: 'g-1',
    graphVersion: 1,
    graphSnapshot: twoStepGraph(pkg('old1'), pkg('old2')),
    blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    status: 'succeeded',
  });
}

describe('records routes (Issue #68)', () => {
  async function seedRecords(db: Dependencies['db']) {
    await seedRunRow(db, 'run-42');
    const attempt = await startSkillEvolutionAttempt(db, {
      workspaceId: 'ws-1',
      graphId: 'g-1',
      nodeId: 's-1',
      runId: 'run-42',
      attempt: 1,
    });
    // A live claim keeps this seeded attempt genuinely `running`; without one the read model
    // now normalises it to `interrupted` failed (F1c P1-3).
    await tryAcquireEvolutionClaim(db, { runId: 'run-42', nodeId: 's-1', token: 'active' });
    const base = {
      workspaceId: 'ws-1',
      graphId: 'g-1',
      baseRevision: 1,
      preChangeRevision: 1,
      previousVariant: pkg('old1'),
      proposedVariant: pkg('new1'),
      summary: 'x',
    };
    await db.insert(skillEvolutionProposals).values([
      {
        ...base,
        id: 'sep-newest',
        nodeId: 's-1',
        status: 'applied',
        sourceAttemptId: attempt.id,
        definitionFingerprint: 'fp-new',
        baseVariant: pkg('old1'),
        createdAt: new Date('2026-12-22T12:00:03Z'),
      },
      {
        ...base,
        id: 'sep-middle',
        nodeId: 's-2',
        status: 'pending',
        createdAt: new Date('2026-12-22T12:00:02Z'),
      },
      {
        ...base,
        id: 'sep-oldest',
        nodeId: 's-2',
        status: 'rejected',
        acknowledgedAt: new Date('2026-12-22T12:01:00Z'),
        createdAt: new Date('2026-12-22T12:00:01Z'),
      },
    ]);
    return { attempt };
  }

  it('lists newest first with sourceRunId, cursor pagination and unreadOnly', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await seedRecords(deps.db);
      const first = await app.request(
        request('GET', '/workbench/evolution/records?graphId=g-1&unreadOnly=true&limit=1'),
      );
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as {
        records: Array<{ id: string; sourceRunId?: string; acknowledgedAt?: string; baseVariant?: unknown; definitionFingerprint?: string }>;
        nextCursor?: string;
      };
      expect(firstBody.records.map((record) => record.id)).toEqual(['sep-newest']);
      expect(firstBody.records[0]?.sourceRunId).toBe('run-42');
      expect(firstBody.records[0]?.baseVariant).toEqual(pkg('old1'));
      expect(firstBody.records[0]?.definitionFingerprint).toBe('fp-new');
      expect(firstBody.records[0]?.acknowledgedAt).toBeUndefined();
      expect(firstBody.nextCursor).toBe('1');

      const second = await app.request(
        request(
          'GET',
          `/workbench/evolution/records?graphId=g-1&unreadOnly=true&limit=1&cursor=${firstBody.nextCursor ?? ''}`,
        ),
      );
      const secondBody = (await second.json()) as { records: Array<{ id: string }>; nextCursor?: string };
      expect(secondBody.records.map((record) => record.id)).toEqual(['sep-middle']);
      expect(secondBody.nextCursor).toBeUndefined();

      const all = await app.request(request('GET', '/workbench/evolution/records?graphId=g-1'));
      const allBody = (await all.json()) as { records: Array<{ id: string; acknowledgedAt?: string }> };
      // The seeded running attempt is itself a record (Issue #68 P0-1); proposals follow.
      expect(allBody.records.map((record) => record.id)).toEqual([
        'sea:run-42:s-1::1',
        'sep-newest',
        'sep-middle',
        'sep-oldest',
      ]);
      expect(allBody.records[3]?.acknowledgedAt).toBe('2026-12-22T12:01:00.000Z');
    });
  });

  it('returns one record detail and 404s an unknown id', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await seedRecords(deps.db);
      const found = await app.request(
        request('GET', '/workbench/evolution/records/proposal?id=sep-newest'),
      );
      expect(found.status).toBe(200);
      const body = (await found.json()) as { record: { id: string; sourceRunId?: string } };
      expect(body.record.id).toBe('sep-newest');
      expect(body.record.sourceRunId).toBe('run-42');

      const missing = await app.request(
        request('GET', '/workbench/evolution/records/proposal?id=missing'),
      );
      expect(missing.status).toBe(404);
      const noId = await app.request(request('GET', '/workbench/evolution/records/proposal'));
      expect(noId.status).toBe(400);
    });
  });

  it('marks selected records read and marks all unread in a graph read', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await seedRecords(deps.db);
      const stateBefore = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      const beforeBody = (await stateBefore.json()) as GetSkillEvolutionStateResponse;
      expect(beforeBody.nodes['s-1']?.unreadCount).toBe(1);
      expect(beforeBody.nodes['s-2']?.unreadCount).toBe(1);

      const markOne = await app.request(
        request('POST', '/workbench/evolution/records/read', { ids: ['sep-newest'] }),
      );
      expect(markOne.status).toBe(200);
      expect(await markOne.json()).toEqual({ updated: 1 });

      const remaining = await app.request(
        request('GET', '/workbench/evolution/records?graphId=g-1&unreadOnly=true'),
      );
      const remainingBody = (await remaining.json()) as { records: Array<{ id: string }> };
      expect(remainingBody.records.map((record) => record.id)).toEqual(['sep-middle']);

      const markAll = await app.request(
        request('POST', '/workbench/evolution/records/read', { graphId: 'g-1' }),
      );
      expect(await markAll.json()).toEqual({ updated: 1 });
      const again = await app.request(
        request('POST', '/workbench/evolution/records/read', { graphId: 'g-1' }),
      );
      expect(await again.json()).toEqual({ updated: 0 });

      const stateAfter = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      const afterBody = (await stateAfter.json()) as GetSkillEvolutionStateResponse;
      expect(afterBody.nodes['s-1']?.unreadCount).toBe(0);
      expect(afterBody.nodes['s-2']?.unreadCount).toBe(0);
    });
  });
});

describe('failed attempts on the state and records surfaces (Issue #68 P0-1)', () => {
  const ATTEMPT_ID = 'sea:run-brake:s-1::1';
  const CREATED_AT = new Date('2026-12-22T12:00:05Z');

  async function seedFailedAttempt(db: Dependencies['db']): Promise<void> {
    // A `repair_brake` failure has no proposal row: the brake writes only an attempt. Before
    // the read surface carried attempts this was invisible in every API (tester probe F).
    await db.insert(skillEvolutionAttempts).values({
      id: ATTEMPT_ID,
      workspaceId: 'ws-1',
      graphId: 'g-1',
      nodeId: 's-1',
      runId: 'run-brake',
      attempt: 1,
      status: 'failed',
      reasonCode: 'repair_brake',
      reasonMessage: '连续自动修复未解决，请人工介入检查',
      createdAt: CREATED_AT,
      finishedAt: CREATED_AT,
    });
  }

  it('exposes the newest attempt on the node and counts it as unread', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await seedFailedAttempt(deps.db);
      const res = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      expect(res.status).toBe(200);
      const body = (await res.json()) as GetSkillEvolutionStateResponse;
      const node = body.nodes['s-1'];
      expect(node?.latestAttempt?.id).toBe(ATTEMPT_ID);
      expect(node?.latestAttempt?.status).toBe('failed');
      expect(node?.latestAttempt?.reasonCode).toBe('repair_brake');
      expect(node?.attempts?.map((attempt) => attempt.id)).toEqual([ATTEMPT_ID]);
      expect(node?.unreadCount).toBe(1);
      // A node with only attempts (no proposal) still shows up on the canvas.
      expect(body.nodes['s-2']).toBeUndefined();
    });
  });

  it('keeps the failed attempt as latestAttempt when a later skipped guard row exists', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await seedFailedAttempt(deps.db);
      // A rerun inside the 5-minute interval writes a `skipped(min_interval)` row newer than
      // the failure. It must stay in `attempts` but never become `latestAttempt`, or the
      // card's 「优化失败」 badge and unread dot disappear (WP6b regression).
      await deps.db.insert(skillEvolutionAttempts).values({
        id: 'sea:run-skip:s-1::1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        runId: 'run-skip',
        attempt: 1,
        status: 'skipped',
        reasonCode: 'min_interval',
        reasonMessage: '距离上次自动优化不足 5 分钟，已跳过本次优化',
        createdAt: new Date('2026-12-22T12:00:09Z'),
        finishedAt: new Date('2026-12-22T12:00:09Z'),
      });
      const res = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      expect(res.status).toBe(200);
      const body = (await res.json()) as GetSkillEvolutionStateResponse;
      const node = body.nodes['s-1'];
      expect(node?.latestAttempt?.id).toBe(ATTEMPT_ID);
      expect(node?.latestAttempt?.status).toBe('failed');
      expect(node?.attempts?.map((attempt) => attempt.status)).toEqual(['skipped', 'failed']);
      expect(node?.unreadCount).toBe(1);
    });
  });

  it('omits latestAttempt when the node only has skipped attempts', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await deps.db.insert(skillEvolutionAttempts).values({
        id: 'sea:run-skip-only:s-1::1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        runId: 'run-skip-only',
        attempt: 1,
        status: 'skipped',
        reasonCode: 'min_interval',
        reasonMessage: '距离上次自动优化不足 5 分钟，已跳过本次优化',
        createdAt: new Date('2026-12-22T12:00:09Z'),
      });
      const res = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      expect(res.status).toBe(200);
      const body = (await res.json()) as GetSkillEvolutionStateResponse;
      expect(body.nodes['s-1']?.latestAttempt).toBeUndefined();
      // The skipped row itself stays visible in `attempts` for history/debugging.
      expect(body.nodes['s-1']?.attempts?.map((attempt) => attempt.status)).toEqual(['skipped']);
      expect(body.nodes['s-1']?.unreadCount ?? 0).toBe(0);
    });
  });

  it('lists the failed attempt as a merged record, marks it read and clears the counter', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await seedFailedAttempt(deps.db);

      const list = await app.request(
        request('GET', '/workbench/evolution/records?graphId=g-1&unreadOnly=true'),
      );
      const listBody = (await list.json()) as {
        records: Array<{ kind: string; id: string; status?: string; acknowledgedAt?: string }>;
      };
      expect(listBody.records.map((record) => [record.kind, record.id])).toEqual([
        ['attempt', ATTEMPT_ID],
      ]);
      expect(listBody.records[0]?.status).toBe('failed');

      const detail = await app.request(
        request(
          `GET`,
          `/workbench/evolution/records/proposal?id=${encodeURIComponent(ATTEMPT_ID)}`,
        ),
      );
      expect(detail.status).toBe(200);
      const detailBody = (await detail.json()) as {
        record: { kind: string; id: string; nodeId: string; runId: string };
      };
      expect(detailBody.record).toMatchObject({
        kind: 'attempt',
        id: ATTEMPT_ID,
        nodeId: 's-1',
        runId: 'run-brake',
      });

      const mark = await app.request(
        request('POST', '/workbench/evolution/records/read', { ids: [ATTEMPT_ID] }),
      );
      expect(await mark.json()).toEqual({ updated: 1 });

      const after = await app.request(
        request('GET', '/workbench/evolution/records?graphId=g-1&unreadOnly=true'),
      );
      expect(((await after.json()) as { records: unknown[] }).records).toEqual([]);

      const state = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      const stateBody = (await state.json()) as GetSkillEvolutionStateResponse;
      expect(stateBody.nodes['s-1']?.unreadCount).toBe(0);
      expect(typeof stateBody.nodes['s-1']?.latestAttempt?.acknowledgedAt).toBe('string');
    });
  });

  it('merges proposals and failed attempts newest first and marks both with graphId', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await seedFailedAttempt(deps.db);
      await deps.db.insert(skillEvolutionProposals).values({
        id: 'sep-pending',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-2',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old2'),
        proposedVariant: pkg('new2'),
        summary: 'x',
        status: 'pending',
        createdAt: new Date('2026-12-22T12:00:04Z'),
      });

      const list = await app.request(request('GET', '/workbench/evolution/records?graphId=g-1'));
      const records = ((await list.json()) as { records: Array<{ kind: string; id: string }> })
        .records;
      expect(records.map((record) => record.id)).toEqual([ATTEMPT_ID, 'sep-pending']);

      const markAll = await app.request(
        request('POST', '/workbench/evolution/records/read', { graphId: 'g-1' }),
      );
      // One proposal + one failed attempt.
      expect(await markAll.json()).toEqual({ updated: 2 });
    });
  });
});

describe('evolution state running and interrupted claims (Issue #68)', () => {
  it('reports an active claim with its running attempt', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await seedRunRow(deps.db, 'run-running');
      const attempt = await startSkillEvolutionAttempt(deps.db, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        runId: 'run-running',
        attempt: 1,
      });
      expect(
        await tryAcquireEvolutionClaim(deps.db, {
          runId: 'run-running',
          nodeId: 's-1',
          token: 'holder',
        }),
      ).toBe(true);
      const res = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      const body = (await res.json()) as GetSkillEvolutionStateResponse;
      expect(body.nodes['s-1']?.running?.attemptId).toBe(attempt.id);
      expect(typeof body.nodes['s-1']?.running?.startedAt).toBe('string');
      expect(body.nodes['s-1']?.running?.lastInterrupted).toBeUndefined();
    });
  });

  it('reports an expired claim as lastInterrupted and normalises its running attempt as interrupted', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      await seedRunRow(deps.db, 'run-interrupted');
      const attempt = await startSkillEvolutionAttempt(deps.db, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        runId: 'run-interrupted',
        attempt: 1,
      });
      expect(
        await tryAcquireEvolutionClaim(deps.db, {
          runId: 'run-interrupted',
          nodeId: 's-1',
          token: 'dead',
          leaseMs: -1_000,
        }),
      ).toBe(true);
      const res = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      const body = (await res.json()) as GetSkillEvolutionStateResponse;
      const running = body.nodes['s-1']?.running;
      expect(running?.attemptId).toBe(attempt.id);
      expect(typeof running?.lastInterrupted?.acquiredAt).toBe('string');
      expect(typeof running?.lastInterrupted?.expiredAt).toBe('string');
      expect(body.nodes['s-1']?.latestAttempt).toMatchObject({
        id: attempt.id,
        status: 'failed',
        reasonCode: 'interrupted',
        reasonMessage: '优化已中断（后台进程未完成）',
      });
    });
  });

  it('drops running/lastInterrupted after a later applied proposal while keeping the old attempt interrupted', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      const acquiredAt = new Date(Date.now() - 60_000);
      const expiredAt = new Date(Date.now() - 30_000);
      const attempt = await startSkillEvolutionAttempt(deps.db, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        runId: 'run-crashed',
        attempt: 1,
        startedAt: new Date(Date.now() - 55_000),
      });
      await deps.db.insert(skillEvolutionClaims).values({
        runId: 'run-crashed',
        nodeId: 's-1',
        holder: 'dead',
        acquiredAt,
        expiresAt: expiredAt,
      });
      await deps.db.insert(skillEvolutionProposals).values({
        id: 'sep-applied-after',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('old1'),
        proposedVariant: pkg('new1'),
        summary: '之后的成功优化',
        status: 'applied',
        createdAt: new Date(Date.now() - 1_000),
      });

      const res = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      const body = (await res.json()) as GetSkillEvolutionStateResponse;
      const node = body.nodes['s-1'];
      expect(node?.running).toBeUndefined();
      expect(node?.latestAttempt).toMatchObject({
        id: attempt.id,
        status: 'failed',
        reasonCode: 'interrupted',
        reasonMessage: '优化已中断（后台进程未完成）',
      });
      expect(node?.attempts?.[0]).toMatchObject({
        id: attempt.id,
        status: 'failed',
        reasonCode: 'interrupted',
      });

      const recordsRes = await app.request(
        request('GET', '/workbench/evolution/records?graphId=g-1'),
      );
      const recordsBody = (await recordsRes.json()) as {
        records: Array<{ kind: string; id: string; status?: string; reasonCode?: string }>;
      };
      const attemptRecord = recordsBody.records.find(
        (record) => record.kind === 'attempt' && record.id === attempt.id,
      );
      expect(attemptRecord).toMatchObject({ status: 'failed', reasonCode: 'interrupted' });

      // The interrupted row is markable as read even though the DB row still says running.
      const markRes = await app.request(
        request('POST', '/workbench/evolution/records/read', { ids: [attempt.id] }),
      );
      expect(await markRes.json()).toEqual({ updated: 1 });
    });
  });

  it('keeps latestAttempt on the failed attempt when twenty skipped rows follow it', async () => {
    await withRouteHarness(twoStepGraph(pkg('old1'), pkg('old2')), async ({ app, deps }) => {
      const base = Date.now() - 60_000;
      await deps.db.insert(skillEvolutionAttempts).values({
        id: 'sea:run-failure:s-1::1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
        runId: 'run-failure',
        attempt: 1,
        status: 'failed',
        reasonCode: 'repair_brake',
        reasonMessage: '失败',
        createdAt: new Date(base),
      });
      for (let index = 0; index < 20; index += 1) {
        await deps.db.insert(skillEvolutionAttempts).values({
          id: `sea:run-skip-${String(index)}:s-1::1`,
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          runId: `run-skip-${String(index)}`,
          attempt: 1,
          status: 'skipped',
          reasonCode: 'min_interval',
          reasonMessage: '跳过',
          createdAt: new Date(base + 1000 + index),
        });
      }
      const res = await app.request(request('GET', '/workbench/evolution?graphId=g-1'));
      const body = (await res.json()) as GetSkillEvolutionStateResponse;
      const node = body.nodes['s-1'];
      expect(node?.latestAttempt?.id).toBe('sea:run-failure:s-1::1');
      expect(node?.latestAttempt?.status).toBe('failed');
      expect(node?.attempts).toHaveLength(20);
      expect(node?.attempts?.every((attempt) => attempt.status === 'skipped')).toBe(true);
      expect(node?.unreadCount).toBe(1);
    });
  });
});
