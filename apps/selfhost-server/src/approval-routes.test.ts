import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, GraphIR } from '@secondloop/core';
import type { BrowserCheckpoint } from '@secondloop/core';
import { buildCheckpointKindFields } from './deps.js';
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

function browserCheckpoint(
  seq: number,
  nodeId: string,
  checkpointKind: 'browser_login' | 'local_network_access' | 'sensitive_action',
  payload: Record<string, unknown>,
  attempt = 1,
): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId,
    attempt,
    seq,
    kind: 'checkpoint_waiting',
    payload: { checkpointKind, ...payload },
    ts: seq,
  } as CanvasStreamEvent;
}

function checkpointResolved(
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
    kind: 'checkpoint_resolved',
    payload,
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
        skillRef: { skillId: 'browser-agent', skillVersion: '0.1.0' },
        config: {},
        inputs: [],
        outputs: [],
        budget: { maxTokens: 8192 },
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

  it('lists a challenge (slider/captcha) checkpoint on a step node with its cue fields', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'challenge',
            browserSessionId: 'sess-9',
            reason: '页面出现滑动验证码，请人工在实时画面完成安全验证后继续',
            currentUrl: 'https://www.douyin.com/user/MS4wLjABAAAA',
            stepLabel: '抓取抖音创作者主页',
            hint: '请拖动滑块',
            challengeKind: 'slider',
            vendor: 'bytedance',
            confidence: 'high',
            frameUrl: 'https://rmc.bytedance.com/verifycenter/captcha/v2',
          },
          ts: 1,
        } as unknown as CanvasStreamEvent,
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
          checkpointKind: 'challenge',
          browserSessionId: 'sess-9',
          reason: '页面出现滑动验证码，请人工在实时画面完成安全验证后继续',
          currentUrl: 'https://www.douyin.com/user/MS4wLjABAAAA',
          stepLabel: '抓取抖音创作者主页',
          hint: '请拖动滑块',
          challengeKind: 'slider',
          vendor: 'bytedance',
          confidence: 'high',
          frameUrl: 'https://rmc.bytedance.com/verifycenter/captcha/v2',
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

  it('lists a local_network_access checkpoint on a step node with its origin fields only', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'local_network_access', {
          checkpointId: 'cp-1',
          browserSessionId: 'sess-1',
          reason: '请求访问本地地址 http://localhost:3000',
          currentUrl: 'http://localhost:3000/',
          origin: 'http://localhost:3000',
          host: 'localhost',
          port: 3000,
          protocol: 'http:',
          waitTimeoutSec: 300,
          deadlineAt: '2026-12-15T10:05:00.000Z',
          // Fields belonging to another kind must not leak through the whitelist.
          loginUrl: 'https://github.com/login',
          action: '发布',
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<Record<string, unknown>> };
    expect(body.approvals).toEqual([
      {
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        artifactNodeId: 'step-1',
        checkpointKind: 'local_network_access',
        checkpointId: 'cp-1',
        browserSessionId: 'sess-1',
        reason: '请求访问本地地址 http://localhost:3000',
        currentUrl: 'http://localhost:3000/',
        origin: 'http://localhost:3000',
        host: 'localhost',
        port: 3000,
        protocol: 'http:',
        waitTimeoutSec: 300,
        deadlineAt: '2026-12-15T10:05:00.000Z',
      },
    ]);
    expect(body.approvals[0]).not.toHaveProperty('loginUrl');
    expect(body.approvals[0]).not.toHaveProperty('action');
  });

  it('lists a sensitive_action checkpoint on a step node with its action fields only', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'sensitive_action', {
          checkpointId: 'cp-2',
          browserSessionId: 'sess-1',
          reason: '即将点击「确认支付」',
          currentUrl: 'https://shop.example.com/checkout',
          siteDomain: 'example.com',
          action: '点击「确认支付」',
          targetSite: 'example.com',
          intent: '完成订单支付',
          elementSummary: '确认支付',
          origin: 'http://localhost:3000',
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<Record<string, unknown>> };
    expect(body.approvals).toEqual([
      {
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        artifactNodeId: 'step-1',
        checkpointKind: 'sensitive_action',
        checkpointId: 'cp-2',
        browserSessionId: 'sess-1',
        reason: '即将点击「确认支付」',
        currentUrl: 'https://shop.example.com/checkout',
        siteDomain: 'example.com',
        action: '点击「确认支付」',
        targetSite: 'example.com',
        intent: '完成订单支付',
        elementSummary: '确认支付',
      },
    ]);
    expect(body.approvals[0]).not.toHaveProperty('origin');
  });

  it('drops a suspended local_network_access checkpoint on a failed run', async () => {
    // Only a suspended browser_login outlives its run (path B). A local-access wait resolves
    // deny/cancel in place on timeout, so a suspended variant is a dead checkpoint.
    const app = harness({
      graph: stepGraph(),
      status: 'failed',
      events: [
        browserCheckpoint(1, 'step-1', 'local_network_access', {
          browserSessionId: 'sess-1',
          origin: 'http://localhost:3000',
          host: 'localhost',
          port: 3000,
          protocol: 'http:',
          suspended: true,
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('drops a suspended local_network_access checkpoint even while the run is still live', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'local_network_access', {
          browserSessionId: 'sess-1',
          origin: 'http://localhost:3000',
          host: 'localhost',
          port: 3000,
          protocol: 'http:',
          suspended: true,
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('drops a suspended sensitive_action checkpoint on a failed run', async () => {
    const app = harness({
      graph: stepGraph(),
      status: 'failed',
      events: [
        browserCheckpoint(1, 'step-1', 'sensitive_action', {
          browserSessionId: 'sess-1',
          action: '点击「确认支付」',
          suspended: true,
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('drops an unsuspended sensitive_action checkpoint on a failed run', async () => {
    const app = harness({
      graph: stepGraph(),
      status: 'failed',
      events: [
        browserCheckpoint(1, 'step-1', 'sensitive_action', {
          browserSessionId: 'sess-1',
          action: '点击「确认支付」',
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('drops a local_network_access checkpoint resolved in place once the step fills its artifact', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'local_network_access', {
          browserSessionId: 'sess-1',
          origin: 'http://localhost:3000',
          host: 'localhost',
          port: 3000,
          protocol: 'http:',
        }),
        artifactReady(2, 'art-1'),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('clears a checkpoint immediately when checkpoint_resolved names its checkpointId', async () => {
    // Path A in-place decision: no artifact_ready yet, but the operator already answered.
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'local_network_access', {
          checkpointId: 'cp-1',
          browserSessionId: 'sess-1',
          origin: 'http://localhost:3000',
          host: 'localhost',
          port: 3000,
          protocol: 'http:',
        }),
        checkpointResolved(2, 'step-1', {
          checkpointId: 'cp-1',
          checkpointKind: 'local_network_access',
          decision: 'allow_once',
          nodeId: 'step-1',
          attempt: 1,
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('clears a checkpoint when checkpoint_resolved matches node+attempt+kind without a checkpointId', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'sensitive_action', {
          checkpointId: 'cp-sensitive',
          browserSessionId: 'sess-1',
          action: '点击「确认支付」',
        }),
        checkpointResolved(2, 'step-1', {
          checkpointKind: 'sensitive_action',
          decision: 'approve',
          nodeId: 'step-1',
          attempt: 1,
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('keeps a newer checkpoint_waiting that arrived after a checkpoint_resolved for the same node', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'local_network_access', {
          checkpointId: 'cp-1',
          browserSessionId: 'sess-1',
          origin: 'http://localhost:3000',
          host: 'localhost',
          port: 3000,
          protocol: 'http:',
        }),
        checkpointResolved(2, 'step-1', {
          checkpointId: 'cp-1',
          checkpointKind: 'local_network_access',
          decision: 'allow_once',
          nodeId: 'step-1',
          attempt: 1,
        }),
        browserCheckpoint(3, 'step-1', 'local_network_access', {
          checkpointId: 'cp-2',
          browserSessionId: 'sess-1',
          origin: 'http://localhost:4000',
          host: 'localhost',
          port: 4000,
          protocol: 'http:',
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<Record<string, unknown>> };
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]).toMatchObject({ checkpointId: 'cp-2', origin: 'http://localhost:4000' });
  });

  it('does not clear a checkpoint whose kind differs from the resolved event', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'local_network_access', {
          checkpointId: 'cp-1',
          browserSessionId: 'sess-1',
          origin: 'http://localhost:3000',
          host: 'localhost',
          port: 3000,
          protocol: 'http:',
        }),
        checkpointResolved(2, 'step-1', {
          checkpointId: 'cp-other',
          checkpointKind: 'sensitive_action',
          decision: 'approve',
          nodeId: 'step-1',
          attempt: 1,
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: unknown[] };
    expect(body.approvals).toHaveLength(1);
  });
});

describe('GET /approvals/pending — authWallEvidence projection (Issue #107 Wave 0)', () => {
  const browserLoginCheckpoint = (evidence: unknown): Record<string, unknown> => ({
    browserSessionId: 'sess-1',
    reason: '需要登录',
    authWallEvidence: evidence,
  });

  it('keeps the sanitised authWallEvidence on a browser_login checkpoint', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserLogin(1, 'step-1', browserLoginCheckpoint({
          schemaVersion: 1,
          evaluatedAt: '2026-01-01T00:00:00.000Z',
          detector: 'rules+vision',
          branch: 'main',
          kind: 'login_wall',
          confidence: 'high',
          signals: ['login', 'qr'],
          candidate: { descriptor: 'div role=button 登录', rect: { x: 1, y: 2, width: 3, height: 4 } },
          pageText: '原始页面文本',
          passwordField: 'hunter2',
        })),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as {
      approvals: Array<{ authWallEvidence?: Record<string, unknown> }>;
    };
    const evidence = body.approvals[0]!.authWallEvidence;
    expect(evidence).toMatchObject({ schemaVersion: 1, detector: 'rules+vision', kind: 'login_wall', confidence: 'high' });
    expect((evidence as { candidate: { rect: unknown } }).candidate.rect).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect((evidence as { signals: string[] }).signals).toEqual(['login', 'qr']);
    const serialized = JSON.stringify(evidence);
    expect(serialized).not.toContain('原始页面文本');
    expect(serialized).not.toContain('hunter2');
  });

  it('drops a non-object authWallEvidence (string / number / null / array) instead of passing it through', async () => {
    const nonObjects: unknown[] = ['原始页面文本 raw page text hunter2', 42, null, ['raw page text', 'hunter2']];
    for (const value of nonObjects) {
      const app = harness({
        graph: stepGraph(),
        events: [browserLogin(1, 'step-1', browserLoginCheckpoint(value))],
        decided: [],
      });
      const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
      const body = (await response.json()) as { approvals: Array<{ authWallEvidence?: unknown }> };
      expect(body.approvals[0]!.authWallEvidence).toBeUndefined();
      expect(JSON.stringify(body.approvals[0])).not.toContain('hunter2');
      expect(JSON.stringify(body.approvals[0])).not.toContain('原始页面文本');
    }
  });

  it('keeps a sanitised authWallEvidence on a challenge checkpoint', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'challenge',
            browserSessionId: 'sess-9',
            reason: '滑动验证码',
            challengeKind: 'slider',
            authWallEvidence: {
              schemaVersion: 1,
              evaluatedAt: '2026-01-01T00:00:00.000Z',
              detector: 'rules+lazy',
              branch: 'challenge',
              kind: 'slider',
              confidence: 'high',
              signals: ['slider'],
              dismiss: { attempted: true, clicked: false, outcome: 'still_present' },
            },
          },
          ts: 1,
        } as unknown as CanvasStreamEvent,
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<{ authWallEvidence?: Record<string, unknown> }> };
    expect(body.approvals[0]!.authWallEvidence).toMatchObject({
      kind: 'slider',
      detector: 'rules+lazy',
      dismiss: { attempted: true, clicked: false, outcome: 'still_present' },
    });
  });

  it('does not attach authWallEvidence to a sensitive_action checkpoint', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'sensitive_action', {
          browserSessionId: 'sess-1',
          action: '点击「确认支付」',
          authWallEvidence: { schemaVersion: 1, kind: 'login_wall', signals: ['login'] },
        }),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as {
      approvals: Array<{ checkpointKind?: string; authWallEvidence?: unknown; action?: string }>;
    };
    expect(body.approvals[0]!.checkpointKind).toBe('sensitive_action');
    expect(body.approvals[0]!.action).toBe('点击「确认支付」');
    expect(body.approvals[0]!.authWallEvidence).toBeUndefined();
  });

  it('projects an over-budget checkpoint_waiting authWallEvidence down to <= 2KiB', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserLogin(1, 'step-1', browserLoginCheckpoint({
          schemaVersion: 1,
          evaluatedAt: '2026-01-01T00:00:00.000Z',
          detector: 'rules+vision',
          branch: 'b'.repeat(4096),
          kind: 'login_wall',
          confidence: 'high',
          signals: Array.from({ length: 60 }, (_, index) => `login-${index}-${'z'.repeat(20)}`),
          pageText: '原始页面文本',
        })),
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<{ authWallEvidence?: Record<string, unknown> }> };
    const evidence = body.approvals[0]!.authWallEvidence;
    expect(evidence).toBeDefined();
    const bytes = new TextEncoder().encode(JSON.stringify(evidence)).length;
    expect(bytes).toBeLessThanOrEqual(2048);
    expect(JSON.stringify(evidence)).not.toContain('原始页面文本');
  });
});

describe('buildCheckpointKindFields (deps onCheckpointWaiting payload, Issue #107 Wave 0)', () => {
  const leakMarkers = ['原始页面文本', 'hunter2', 'alice@example.com', '13800138000'];

  function bigRawEvidence(): Record<string, unknown> {
    return {
      schemaVersion: 1,
      evaluatedAt: '2026-01-01T00:00:00.000Z',
      detector: 'rules+vision',
      branch: 'main',
      kind: 'login_wall',
      confidence: 'high',
      signals: [
        'login',
        'password123',
        'secret',
        'alice@example.com',
        '13800138000',
        '原始页面文本',
        ...Array.from({ length: 50 }, (_, index) => `junk-${index}-${'z'.repeat(20)}`),
      ],
      candidate: { descriptor: 'input type="hunter2" name="alice@example.com" 13800138000 登录' },
      pageText: '原始页面文本',
      inputValue: 'hunter2',
    };
  }

  it('publishes a sanitized authWallEvidence <= 2KiB for a browser_login checkpoint', () => {
    const checkpoint = {
      checkpointKind: 'browser_login',
      browserSessionId: 'sess-1',
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      reason: '需要登录',
      authWallEvidence: bigRawEvidence(),
    } as unknown as BrowserCheckpoint;
    const kindFields = buildCheckpointKindFields(checkpoint, { explicitProfileKey: 'github', profile: { startUrl: 'https://github.com/login', displayName: 'GitHub' } });
    expect(kindFields['loginUrl']).toBe('https://github.com/login');
    const evidence = kindFields['authWallEvidence'] as Record<string, unknown> | undefined;
    expect(evidence).toBeDefined();
    expect(new TextEncoder().encode(JSON.stringify(evidence)).length).toBeLessThanOrEqual(2048);
    for (const marker of leakMarkers) expect(JSON.stringify(evidence)).not.toContain(marker);
  });

  it('publishes a sanitized authWallEvidence for a challenge checkpoint', () => {
    const checkpoint = {
      checkpointKind: 'challenge',
      browserSessionId: 'sess-9',
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      reason: '滑动验证码',
      challengeKind: 'slider',
      authWallEvidence: { ...bigRawEvidence(), kind: 'slider' },
    } as unknown as BrowserCheckpoint;
    const kindFields = buildCheckpointKindFields(checkpoint);
    const evidence = kindFields['authWallEvidence'] as Record<string, unknown> | undefined;
    expect(evidence).toBeDefined();
    expect(new TextEncoder().encode(JSON.stringify(evidence)).length).toBeLessThanOrEqual(2048);
    for (const marker of leakMarkers) expect(JSON.stringify(evidence)).not.toContain(marker);
  });

  it('never carries authWallEvidence for non-browser_login/challenge kinds', () => {
    const sensitive = {
      checkpointKind: 'sensitive_action',
      browserSessionId: 'sess-1',
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      reason: '确认',
      action: '点击确认',
      authWallEvidence: bigRawEvidence(),
    } as unknown as BrowserCheckpoint;
    const localNet = {
      checkpointKind: 'local_network_access',
      browserSessionId: 'sess-1',
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      reason: '本地网络',
      origin: 'http://localhost:3000',
      host: 'localhost',
      port: 3000,
      protocol: 'http:',
      authWallEvidence: bigRawEvidence(),
    } as unknown as BrowserCheckpoint;
    expect(buildCheckpointKindFields(sensitive)['authWallEvidence']).toBeUndefined();
    expect(buildCheckpointKindFields(localNet)['authWallEvidence']).toBeUndefined();
  });


describe('GET /approvals/pending — sibling item isolation (Issue #158)', () => {
  it('resolving item A by checkpointId never clears sibling item B with the same kind', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-a',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'browser_login',
            checkpointId: 'cp-a',
            browserSessionId: 'sess-a',
            itemKey: 'item-a',
          },
          ts: 1,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-b',
          attempt: 1,
          seq: 2,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'browser_login',
            checkpointId: 'cp-b',
            browserSessionId: 'sess-b',
            itemKey: 'item-b',
          },
          ts: 2,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-a',
          attempt: 1,
          seq: 3,
          kind: 'checkpoint_resolved',
          payload: {
            checkpointId: 'cp-a',
            checkpointKind: 'browser_login',
            decision: 'login_completed',
            nodeId: 'step-1',
            attempt: 1,
            itemKey: 'item-a',
          },
          ts: 3,
        } as CanvasStreamEvent,
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as {
      approvals: Array<{ itemKey?: string; checkpointId?: string }>;
    };
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]).toMatchObject({ itemKey: 'item-b', checkpointId: 'cp-b' });
  });

  it('keeps sibling B when a malformed log reuses checkpointId and only payload names the resolved item', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-b',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'browser_login',
            checkpointId: 'cp-shared',
            browserSessionId: 'sess-b',
            itemKey: 'item-b',
          },
          ts: 1,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 2,
          kind: 'checkpoint_resolved',
          payload: {
            checkpointId: 'cp-shared',
            checkpointKind: 'browser_login',
            decision: 'login_completed',
            nodeId: 'step-1',
            attempt: 1,
            itemKey: 'item-a',
          },
          ts: 2,
        } as CanvasStreamEvent,
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<{ itemKey?: string }> };
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]?.itemKey).toBe('item-b');
  });

  it('resolving item A without a checkpointId clears only A via node+item+attempt+kind', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-a',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'sensitive_action',
            browserSessionId: 'sess-a',
            itemKey: 'item-a',
            action: 'A',
          },
          ts: 1,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-b',
          attempt: 1,
          seq: 2,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'sensitive_action',
            browserSessionId: 'sess-b',
            itemKey: 'item-b',
            action: 'B',
          },
          ts: 2,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-a',
          attempt: 1,
          seq: 3,
          kind: 'checkpoint_resolved',
          payload: {
            checkpointKind: 'sensitive_action',
            decision: 'approve',
            nodeId: 'step-1',
            attempt: 1,
            itemKey: 'item-a',
          },
          ts: 3,
        } as CanvasStreamEvent,
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<{ itemKey?: string }> };
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]?.itemKey).toBe('item-b');
  });
  it('keeps sibling B pending after A resolves and then A produces its artifact', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-a',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'browser_login',
            checkpointId: 'cp-a',
            browserSessionId: 'sess-a',
            itemKey: 'item-a',
          },
          ts: 1,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-b',
          attempt: 1,
          seq: 2,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'browser_login',
            checkpointId: 'cp-b',
            browserSessionId: 'sess-b',
            itemKey: 'item-b',
          },
          ts: 2,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-a',
          attempt: 1,
          seq: 3,
          kind: 'checkpoint_resolved',
          payload: {
            checkpointId: 'cp-a',
            checkpointKind: 'browser_login',
            decision: 'login_completed',
            nodeId: 'step-1',
            attempt: 1,
            itemKey: 'item-a',
          },
          ts: 3,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'art-1',
          itemKey: 'item-a',
          attempt: 1,
          seq: 4,
          kind: 'artifact_ready',
          payload: { artifactId: 'art-a', itemKey: 'item-a' },
          ts: 4,
        } as CanvasStreamEvent,
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<{ itemKey?: string }> };
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]?.itemKey).toBe('item-b');
  });

  it('a resolved event with neither itemKey nor checkpointId does not clear ambiguous siblings', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-a',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'sensitive_action',
            browserSessionId: 'sess-a',
            itemKey: 'item-a',
            action: 'A',
          },
          ts: 1,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-b',
          attempt: 1,
          seq: 2,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'sensitive_action',
            browserSessionId: 'sess-b',
            itemKey: 'item-b',
            action: 'B',
          },
          ts: 2,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 3,
          kind: 'checkpoint_resolved',
          payload: {
            checkpointKind: 'sensitive_action',
            decision: 'approve',
            nodeId: 'step-1',
            attempt: 1,
          },
          ts: 3,
        } as CanvasStreamEvent,
      ],
      decided: [],
    });

    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<{ itemKey?: string }> };
    expect(body.approvals.map((entry) => entry.itemKey).sort()).toEqual(['item-a', 'item-b']);
  });

  it('a keyless resolved event still clears a unique item-scoped wait', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-only',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'sensitive_action',
            browserSessionId: 'sess-only',
            itemKey: 'item-only',
            action: 'A',
          },
          ts: 1,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 2,
          kind: 'checkpoint_resolved',
          payload: {
            checkpointKind: 'sensitive_action',
            decision: 'approve',
            nodeId: 'step-1',
            attempt: 1,
          },
          ts: 2,
        } as CanvasStreamEvent,
      ],
      decided: [],
    });
    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });
});
});


describe('step-level checkpoints in GET /approvals/pending (Issue #203)', () => {
  it('surfaces a stalled step checkpoint with step fields and no browser-only fields', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          itemKey: 'item-1',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'stalled',
            reason: '连续无进展',
            hint: '换个思路',
            // Browser-only values must not leak through the step projection.
            loginUrl: 'https://example.com/login',
            candidates: [{ profileKey: 'p1' }],
          },
          ts: 1,
        } as CanvasStreamEvent,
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
          itemKey: 'item-1',
          checkpointKind: 'stalled',
          reason: '连续无进展',
          hint: '换个思路',
          stepLabel: '研究步骤',
        },
      ],
    });
  });

  it('surfaces operator_takeover and maps stallReason to reason', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'operator_takeover',
            stallReason: '人工接管中',
            browserSessionId: 'sess-9',
          },
          ts: 1,
        } as CanvasStreamEvent,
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
          checkpointKind: 'operator_takeover',
          reason: '人工接管中',
          stepLabel: '研究步骤',
          browserSessionId: 'sess-9',
        },
      ],
    });
  });

  it('clears a step checkpoint on a matching checkpoint_resolved event', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: { checkpointKind: 'stalled', reason: '卡住' },
          ts: 1,
        } as CanvasStreamEvent,
        checkpointResolved(2, 'step-1', {
          checkpointKind: 'stalled',
          nodeId: 'step-1',
          attempt: 1,
        }),
      ],
      decided: [],
    });
    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });

  it('keeps browser checkpoints on the browser projection (no step fallback pollution)', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        browserCheckpoint(1, 'step-1', 'sensitive_action', {
          browserSessionId: 'sess-1',
          action: 'publish',
        }),
      ],
      decided: [],
    });
    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as { approvals: Array<Record<string, unknown>> };
    expect(body.approvals).toEqual([
      {
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        artifactNodeId: 'step-1',
        checkpointKind: 'sensitive_action',
        browserSessionId: 'sess-1',
        action: 'publish',
      },
    ]);
  });
});


describe('step checkpoint resolution identity and terminal cleanup (Issue #203 review fixes)', () => {
  it('does not let a delayed resolved event for old checkpoint A clear newer wait B', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'stalled',
            checkpointId: 'checkpoint-a',
            reason: '旧等待',
          },
          ts: 1,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 2,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'stalled',
            checkpointId: 'checkpoint-b',
            reason: '新等待',
          },
          ts: 2,
        } as CanvasStreamEvent,
        checkpointResolved(3, 'step-1', {
          checkpointKind: 'stalled',
          checkpointId: 'checkpoint-a',
          nodeId: 'step-1',
          attempt: 1,
        }),
      ],
      decided: [],
    });
    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    const body = (await response.json()) as {
      approvals: Array<{ reason?: string; checkpointKind?: string }>;
    };
    expect(body.approvals).toHaveLength(1);
    expect(body.approvals[0]).toMatchObject({
      checkpointKind: 'stalled',
      reason: '新等待',
    });
  });

  it('clears a step checkpoint when a later terminal event ends the node', async () => {
    const app = harness({
      graph: stepGraph(),
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'operator_takeover',
            checkpointId: 'checkpoint-c',
            reason: '等待接管',
          },
          ts: 1,
        } as CanvasStreamEvent,
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 2,
          kind: 'node_failed',
          payload: { error: '超时结束' },
          ts: 2,
        } as CanvasStreamEvent,
      ],
      decided: [],
    });
    const response = await app.request(new Request('http://127.0.0.1/approvals/pending'));
    await expect(response.json()).resolves.toEqual({ approvals: [] });
  });
});
