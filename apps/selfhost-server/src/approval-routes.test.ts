import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, GraphIR } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';

/**
 * The pending-approval list is derived, not stored.
 *
 * "Parked" means the log has a `checkpoint_waiting` for a node and the `approvals` table has
 * no row answering it. Both halves matter: a list built from the event log alone keeps
 * offering a checkpoint the operator already cleared, and one built from the table alone
 * cannot show a node that has not been answered yet. The top bar's badge reads this list, so
 * a wrong answer is a badge that never clears — or one that clears before anyone decided.
 */
function harness(options: {
  graph: GraphIR;
  events: CanvasStreamEvent[];
  decided: Array<{ nodeId: string; attempt: number }>;
  graphId?: string;
  /** Run status; the route branches on it, so a fake that omits it hides whole paths. */
  status?: string;
}) {
  const deps = {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      imageModel: 'gpt-image-2',
      llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
    },
    db: {
      select: () => {
        const chain = {
          from: () => chain,
          where: async () => [
            { id: 'run-1', graphSnapshot: options.graph, status: options.status ?? 'running' },
          ],
        };
        return chain;
      },
    },
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    workflows: {
      latest: async () => ({ graphId: options.graphId ?? 'graph-1' }),
    },
    eventBus: { replayAfterSeq: async () => options.events },
    // The route reads decisions through a second select; distinguishing them by call order
    // keeps the fake small without depending on table identity at runtime.
    approvals: options.decided,
  } as unknown as Dependencies;

  // `approvals` rows are fetched with their own select, so the fake answers the second call
  // with them. Wrapping the original keeps the first (runs) select intact.
  const originalSelect = (deps.db as unknown as { select: () => unknown }).select;
  let calls = 0;
  (deps.db as unknown as { select: () => unknown }).select = () => {
    calls += 1;
    if (calls === 1) return originalSelect();
    const chain = { from: () => chain, where: async () => options.decided };
    return chain;
  };

  return createApiRoutes(deps);
}

function graphWith(nodeIds: string[]): GraphIR {
  return {
    graphId: 'graph-1',
    version: 1,
    nodes: nodeIds.map((id) => ({
      id,
      nodeType: 'artifact' as const,
      label: id,
      dataType: { media: 'markdown' as const, cardinality: 'single' as const },
    })),
    edges: [],
    blackboardSchemaVersion: 1,
  };
}

function waiting(seq: number, nodeId: string, attempt = 1): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId,
    attempt,
    seq,
    kind: 'checkpoint_waiting',
    payload: {},
    ts: seq,
  } as CanvasStreamEvent;
}

function browserLogin(
  seq: number,
  nodeId: string,
  payload: Record<string, unknown>,
  attempt = 1,
): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId,
    attempt,
    seq,
    kind: 'checkpoint_waiting',
    payload: { checkpointKind: 'browser_login', ...payload },
    ts: seq,
  } as CanvasStreamEvent;
}

function artifactReady(seq: number, nodeId: string, attempt = 1): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId,
    attempt,
    seq,
    kind: 'artifact_ready',
    payload: { artifactId: `art-${nodeId}` },
    ts: seq,
  } as CanvasStreamEvent;
}

/** A step node plus the artifact it fills, wired with a `step_to_artifact` edge. */
function stepGraph(stepId = 'step-1', artifactId = 'art-1'): GraphIR {
  return {
    graphId: 'graph-1',
    version: 1,
    nodes: [
      {
        id: stepId,
        nodeType: 'step',
        label: '研究步骤',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'web-researcher', skillVersion: '0.1.0' },
        config: {},
        inputs: [],
        outputs: [],
        budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
      },
      {
        id: artifactId,
        nodeType: 'artifact',
        label: '报告',
        dataType: { media: 'json', cardinality: 'single' },
      },
    ],
    edges: [
      {
        id: 'e1',
        source: stepId,
        target: artifactId,
        direction: 'step_to_artifact',
        kind: 'data',
        slot: 'report',
      },
    ],
    blackboardSchemaVersion: 1,
  } as unknown as GraphIR;
}

describe('GET /approvals/pending', () => {
  it('lists a node that stopped at a checkpoint and has no decision yet', async () => {
    const app = harness({
      graph: graphWith(['note']),
      events: [waiting(1, 'note')],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));

    await expect(response.json()).resolves.toEqual({
      approvals: [{ runId: 'run-1', nodeId: 'note', attempt: 1, artifactNodeId: 'note' }],
    });
  });

  it('drops a node once its decision is recorded', async () => {
    const app = harness({
      graph: graphWith(['note']),
      events: [waiting(1, 'note')],
      decided: [{ nodeId: 'note', attempt: 1 }],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));

    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  /**
   * A rejection re-enters the same node as attempt 2. The attempt-1 decision must not clear
   * it: the operator is being asked about a different draft.
   */
  it('keeps a later attempt pending even though an earlier one was answered', async () => {
    const app = harness({
      graph: graphWith(['note']),
      events: [waiting(1, 'note', 1), waiting(2, 'note', 2)],
      decided: [{ nodeId: 'note', attempt: 1 }],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));

    await expect(response.json()).resolves.toEqual({
      approvals: [{ runId: 'run-1', nodeId: 'note', attempt: 2, artifactNodeId: 'note' }],
    });
  });

  it('ignores a checkpoint on something that is not an artifact', async () => {
    const app = harness({
      // `write-note` is absent from the snapshot, so the event names a node the graph
      // cannot place: a stale or foreign event must not become a badge.
      graph: graphWith(['note']),
      events: [waiting(1, 'write-note')],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));

    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('lists a browser_login checkpoint on a step node with its drawer fields', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserLogin(1, 'step-1', {
          browserSessionId: 'sess-1',
          profileKey: 'github',
          reason: '需要登录',
          loginUrl: 'https://github.com/login',
          currentUrl: 'https://github.com/settings',
          stepLabel: '研究竞品',
          profileDisplayName: 'GitHub 主账号',
          waitTimeoutSec: 300,
          deadlineAt: '2026-12-15T10:05:00.000Z',
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));

    await expect(response.json()).resolves.toEqual({
      approvals: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          artifactNodeId: 'step-1',
          checkpointKind: 'browser_login',
          browserSessionId: 'sess-1',
          profileKey: 'github',
          reason: '需要登录',
          loginUrl: 'https://github.com/login',
          currentUrl: 'https://github.com/settings',
          stepLabel: '研究竞品',
          profileDisplayName: 'GitHub 主账号',
          waitTimeoutSec: 300,
          deadlineAt: '2026-12-15T10:05:00.000Z',
        },
      ],
    });
  });

  it('drops a path-A browser_login checkpoint once the step fills its artifact', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [browserLogin(1, 'step-1', { browserSessionId: 'sess-1' }), artifactReady(2, 'art-1')],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));

    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('keeps a suspended (path-B) browser_login checkpoint even after a partial artifact', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserLogin(1, 'step-1', { browserSessionId: 'sess-1' }),
        browserLogin(2, 'step-1', { browserSessionId: 'sess-1', suspended: true }),
        artifactReady(3, 'art-1'),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<{ suspended?: boolean }> };
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]?.suspended).toBe(true);
  });

  it('drops a browser_login checkpoint once the operator records a resume', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [browserLogin(1, 'step-1', { browserSessionId: 'sess-1', suspended: true })],
      decided: [{ nodeId: 'step-1', attempt: 1 }],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));

    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  /**
   * Path B end to end: the online wait window elapsed, the container was released, and the
   * Skill then failed the step because it could not read the page. The checkpoint has to stay
   * visible on that failed run — otherwise the operator never sees the pending login and the
   * only way forward is a manual re-run. Skipping every `failed` run up front did exactly
   * that, and the fake rows here had no `status` column, which is why no test caught it.
   */
  it('keeps a suspended browser_login checkpoint on a failed run', async () => {
    const app = harness({
      graph: stepGraph(),
      status: 'failed',
      events: [browserLogin(1, 'step-1', { browserSessionId: 'sess-1', suspended: true })],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<{ nodeId: string; suspended?: boolean }> };
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]?.nodeId).toBe('step-1');
    expect(body.approvals[0]?.suspended).toBe(true);
  });

  it('keeps a suspended browser_login checkpoint on an aborted run', async () => {
    const app = harness({
      graph: stepGraph(),
      status: 'aborted',
      events: [browserLogin(1, 'step-1', { browserSessionId: 'sess-1', suspended: true })],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: unknown[] };
    expect(body.approvals).toHaveLength(1);
  });

  it('drops every ordinary checkpoint on a failed run', async () => {
    const app = harness({
      graph: graphWith(['note']),
      status: 'failed',
      events: [waiting(1, 'note')],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));

    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('drops an unsuspended browser_login checkpoint on a failed run', async () => {
    const app = harness({
      graph: stepGraph(),
      status: 'failed',
      events: [browserLogin(1, 'step-1', { browserSessionId: 'sess-1' })],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));

    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });
});
