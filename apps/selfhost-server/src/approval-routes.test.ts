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
          where: async () => [{ id: 'run-1', graphSnapshot: options.graph }],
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
});
