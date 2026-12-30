import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, GraphIR } from '@secondloop/core';
import { artifacts as artifactsTable, nodeExecutions, runs } from '@secondloop/db/schema';
import type { Dependencies } from './deps.js';
import {
  cachedArtifactIdFromEvents,
  createApiRoutes,
  failureReasonFromEvents,
  stateFromEvents,
  usageFromEvents,
} from './routes.js';
import {
  borrowProducerTerminal,
  checkpointStatus,
  deriveArtifactNodeState,
  deriveRunStatus,
  deriveStatusFromEvents,
  effectiveCheckpointWaits,
  entryArtifactIdSet,
  stateFromProducedArtifacts,
} from './run-status.js';

/**
 * The canvas reads node state from the run view, and the run view derives it from the
 * event log. An earlier version read `node_executions` instead — a table the run path
 * never fills — so every node rendered as `queued` even after the run had succeeded.
 * These cases pin the mapping to the events the interpreter actually emits.
 */

function event(
  seq: number,
  kind: CanvasStreamEvent['kind'],
  payload: Record<string, unknown> = {},
  attempt = 1,
): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId: 'card',
    attempt,
    seq,
    kind,
    payload,
    ts: 1_700_000_000_000 + seq,
  } as CanvasStreamEvent;
}

describe('stateFromEvents', () => {
  it('reports a node with no events as queued', () => {
    expect(stateFromEvents([], 'card', false, false, false)).toBe('queued');
  });

  it('reports a started node as running', () => {
    expect(
      stateFromEvents([event(1, 'node_queued'), event(2, 'node_started')], 'card', false, false, false),
    ).toBe(
      'running',
    );
  });

  it('reports a node that produced an artifact as succeeded', () => {
    const events = [event(1, 'node_started'), event(2, 'artifact_ready')];
    expect(stateFromEvents(events, 'card', false, false, false)).toBe('succeeded');
  });

  it('reports a parked checkpoint as waiting_approval until it is answered', () => {
    const events = [event(1, 'artifact_ready'), event(2, 'checkpoint_waiting')];
    expect(stateFromEvents(events, 'card', true, false, false)).toBe('waiting_approval');
    // Once a decision exists the node is no longer waiting; its artifact stands.
    expect(stateFromEvents(events, 'card', true, true, false)).toBe('succeeded');
  });

  it('reports a failure even when the node had started', () => {
    const events = [event(1, 'node_started'), event(2, 'node_failed', { reason: 'timeout' })];
    expect(stateFromEvents(events, 'card', false, false, false)).toBe('failed');
  });

  it('distinguishes a rejected node from a failed one', () => {
    const events = [event(1, 'node_started'), event(2, 'node_failed', { reason: 'rejected' })];
    expect(stateFromEvents(events, 'card', false, true, false)).toBe('aborted');
  });

  it('ignores other nodes in the same run', () => {
    const other = { ...event(1, 'node_failed'), nodeId: 'brief' };
    expect(stateFromEvents([other], 'card', false, false, false)).toBe('queued');
  });

  it('treats a recorded artifact as success even when the log lost the event', () => {
    // A fast node's artifact row is written in a memoized step; on replay the
    // `artifact_ready` event is not re-emitted, so the log alone says `running` forever.
    const events = [event(1, 'node_queued'), event(2, 'node_started')];
    expect(stateFromEvents(events, 'card', false, false, false)).toBe('running');
    expect(stateFromEvents(events, 'card', false, false, true)).toBe('succeeded');
  });

  it('does not let a recorded artifact mask a failure', () => {
    const events = [event(1, 'node_started'), event(2, 'node_failed', { reason: 'timeout' })];
    expect(stateFromEvents(events, 'card', false, false, true)).toBe('failed');
  });

  it('takes the latest attempt', () => {
    const events = [
      event(1, 'node_started', {}, 1),
      event(2, 'node_failed', { reason: 'timeout' }, 1),
      event(3, 'node_started', {}, 2),
      event(4, 'artifact_ready', {}, 2),
    ];
    expect(stateFromEvents(events, 'card', false, false, false)).toBe('succeeded');
  });
});

/**
 * A cache hit emits `artifact_ready` naming the *original* artifact, and writes no row for
 * this run — that is what a hit means. Deriving the card from `artifacts.run_id` alone made
 * the card go blank exactly when the cache worked, so the event is the link back to the row.
 */
describe('cachedArtifactIdFromEvents', () => {
  const hit = (seq: number, artifactId: string) =>
    event(seq, 'artifact_ready', { fromCache: true, artifactId });

  it('returns the artifact a cache hit points at', () => {
    expect(cachedArtifactIdFromEvents([hit(1, 'artifact-old')], 'card')).toBe('artifact-old');
  });

  it('ignores a fresh artifact_ready, which has its own row for this run', () => {
    const fresh = event(1, 'artifact_ready', { artifactId: 'artifact-new' });
    expect(cachedArtifactIdFromEvents([fresh], 'card')).toBeUndefined();
  });

  it('takes the latest hit when a node hit the cache more than once', () => {
    expect(
      cachedArtifactIdFromEvents([hit(1, 'artifact-first'), hit(2, 'artifact-second')], 'card'),
    ).toBe('artifact-second');
  });

  it('ignores a hit belonging to another node', () => {
    const other = { ...hit(1, 'artifact-old'), nodeId: 'other' };
    expect(cachedArtifactIdFromEvents([other], 'card')).toBeUndefined();
  });
});

/**
 * A failed card has to say why. The reason lives on the `node_failed` event, and the card had
 * no way to reach it, so every failure read as a bare `Failed`.
 */
describe('failureReasonFromEvents', () => {
  it('prefers the executor message over a bare reason', () => {
    const events = [event(1, 'node_failed', { reason: 'rejected', error: 'sandbox exited 1' })];
    expect(failureReasonFromEvents(events, 'card')).toBe('sandbox exited 1');
  });

  it('falls back to the reason when no message was reported', () => {
    expect(failureReasonFromEvents([event(1, 'node_failed', { reason: 'rejected' })], 'card')).toBe(
      'rejected',
    );
  });

  it('reports nothing for a node that did not fail', () => {
    expect(failureReasonFromEvents([event(1, 'node_started')], 'card')).toBeUndefined();
  });

  it('ignores another node\'s failure', () => {
    const other = { ...event(1, 'node_failed', { error: 'elsewhere' }), nodeId: 'brief' };
    expect(failureReasonFromEvents([other], 'card')).toBeUndefined();
  });
});


/**
 * A step's cost is reported on its *artifact's* event, not its own.
 *
 * The interpreter emits `node_queued`/`node_started` under the step id and `artifact_ready`
 * under the artifact id it filled. Looking for usage on the step id alone found nothing, so
 * every sandbox step showed a blank usage line — a node that had just run a model four
 * times looked exactly like one that did nothing.
 */
describe('usageFromEvents', () => {
  function nodeEvent(
    seq: number,
    nodeId: string,
    kind: CanvasStreamEvent['kind'],
    payload: Record<string, unknown> = {},
  ): CanvasStreamEvent {
    return { runId: 'run-1', nodeId, attempt: 1, seq, kind, payload, ts: seq } as CanvasStreamEvent;
  }

  it('finds the usage an artifact event carries for its step', () => {
    const usage = { promptTokens: 2048, completionTokens: 384, sandboxSeconds: 12, modelCalls: 4 };
    const events = [
      nodeEvent(1, 'make-cover', 'node_started'),
      nodeEvent(2, 'cover', 'artifact_ready', { usage, fromCache: false }),
    ];

    expect(usageFromEvents(events, 'make-cover', ['cover'])).toEqual(usage);
  });

  it('keeps the elapsed time, so a refreshed card still shows it', () => {
    // The card's readout is elapsed time, and `sandboxSeconds` is not it: a step that never
    // got a container (an LLM-only step) reports zero there while still having taken time.
    // Dropping `durationMs` left the duration visible only while the stream was live.
    const usage = {
      promptTokens: 2048,
      completionTokens: 384,
      sandboxSeconds: 0,
      modelCalls: 4,
      durationMs: 1840,
    };
    const events = [nodeEvent(2, 'note', 'artifact_ready', { usage, fromCache: false })];

    expect(usageFromEvents(events, 'write-note', ['note'])?.durationMs).toBe(1840);
  });

  it('reads nothing back from a cache hit, which reports no cost', () => {
    const events = [nodeEvent(1, 'cover', 'artifact_ready', { fromCache: true })];
    expect(usageFromEvents(events, 'make-cover', ['cover'])).toBeUndefined();
  });
});

/**
 * A cache hit must not erase what the real execution cost.
 *
 * A node is entered more than once in a single run: the first pass executes it and emits
 * `artifact_ready` carrying the usage the executor measured, and a later pass finds the
 * artifact cached and emits `artifact_ready` with no usage at all — no work was done, so
 * there was nothing to report. Reading the newest event unconditionally let that empty
 * re-emit win, so a step that had spent 1000 prompt tokens showed no cost line once the
 * page was refreshed. Observed on a real run whose `write-note` card was blank while its
 * own event log carried `{promptTokens: 1000, completionTokens: 200}`.
 */

describe('usageFromEvents with a later cache hit', () => {
  function nodeEvent(
    seq: number,
    nodeId: string,
    kind: CanvasStreamEvent['kind'],
    payload: Record<string, unknown> = {},
  ): CanvasStreamEvent {
    return { runId: 'run-1', nodeId, attempt: 1, seq, kind, payload, ts: seq } as CanvasStreamEvent;
  }

  it('keeps the numbers from the execution that actually ran', () => {
    const events: CanvasStreamEvent[] = [
      nodeEvent(1, 'note', 'artifact_ready', {
        fromCache: false,
        usage: { promptTokens: 1000, completionTokens: 200, modelCalls: 1, sandboxSeconds: 3 },
      }),
      // The second pass re-entered the node and hit the cache: no measurement to report.
      nodeEvent(2, 'note', 'artifact_ready', { fromCache: true }),
    ];

    expect(usageFromEvents(events, 'write-note', ['note'])).toEqual({
      promptTokens: 1000,
      completionTokens: 200,
      modelCalls: 1,
      sandboxSeconds: 3,
    });
  });

  it('still returns nothing when no event ever reported a cost', () => {
    const events: CanvasStreamEvent[] = [
      nodeEvent(1, 'note', 'artifact_ready', { fromCache: true }),
    ];

    expect(usageFromEvents(events, 'write-note', ['note'])).toBeUndefined();
  });
});

/**
 * Entry artifacts and failed producers must never leave a card spinning.
 *
 * An entry is the run's input: no step writes it, so it emits no `artifact_ready` and has no
 * producer — deriving it from its own empty log read `queued` and the canvas pulsed “等待生成…”
 * forever. A produced artifact whose step failed is the mirror image: the terminal event lands
 * under the *step* id, so the artifact, left to its own empty log, also read `queued`.
 */
describe('stateFromEvents for entries', () => {
  it('never reports an entry as queued when it has no events and no artifact', () => {
    expect(stateFromEvents([], 'entry', false, false, false, true)).toBe('succeeded');
  });

  it('reports an entry with a recorded artifact as succeeded despite zero events', () => {
    expect(stateFromEvents([], 'entry', false, false, true, true)).toBe('succeeded');
  });

  it('keeps an entry quiet even while a decision about it is pending', () => {
    expect(stateFromEvents([], 'entry', true, false, false, true)).toBe('waiting_approval');
  });

  it('never derives a busy state for an entry, even from stray run events', () => {
    // Only a node_started event, and it must actually target the entry — the shared `event`
    // helper defaults to nodeId 'card', which would leave the entry's own log empty and prove
    // nothing. No artifact_ready here on purpose: that would take the recorded-artifact
    // terminal branch instead of the isEntry gate this case is pinning.
    const stray = [{ ...event(1, 'node_started'), nodeId: 'entry' }];
    expect(stateFromEvents(stray, 'entry', false, false, false, true)).toBe('succeeded');
  });

  it('treats a recorded artifact with zero events as succeeded, not queued', () => {
    expect(stateFromEvents([], 'art', false, false, true, false)).toBe('succeeded');
    expect(stateFromEvents([], 'art', false, false, false, false)).toBe('queued');
  });
});

describe('entryArtifactIdSet', () => {
  function graphWith(edges: GraphIR['edges']): GraphIR {
    return {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'text', cardinality: 'single' } },
        { id: 'step', nodeType: 'step', label: 's', kind: 'skill', executionTier: 'fast', skillRef: { skillId: 'x', skillVersion: '1' }, inputs: [], outputs: [], config: {}, budget: { maxTokens: 1 } },
        { id: 'out', nodeType: 'artifact', label: '产物', dataType: { media: 'markdown', cardinality: 'single' } },
      ],
      edges,
    } as GraphIR;
  }

  it('names only artifact nodes with no incoming edge', () => {
    const graph = graphWith([
      { id: 'e1', source: 'entry', target: 'step', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 'step', target: 'out', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ]);
    expect([...entryArtifactIdSet(graph)]).toEqual(['entry']);
  });
});

describe('borrowProducerTerminal', () => {
  it('borrows a failed, aborted or skipped producer to stop spinning', () => {
    expect(borrowProducerTerminal('queued', ['failed'])).toBe('failed');
    expect(borrowProducerTerminal('running', ['aborted'])).toBe('aborted');
    expect(borrowProducerTerminal('queued', ['skipped'])).toBe('skipped');
  });

  it('takes the worst terminal across several producers (failure beats skip)', () => {
    // A loop edge can add a checking step as a second producer; the real data producer
    // skipped must not be masked by a failing checker, and vice versa a failure must win.
    expect(borrowProducerTerminal('queued', ['skipped', 'failed'])).toBe('failed');
    expect(borrowProducerTerminal('queued', ['succeeded', 'skipped'])).toBe('skipped');
  });

  it('leaves a busy artifact busy when no producer has gone terminal', () => {
    expect(borrowProducerTerminal('queued', ['running'])).toBe('queued');
    expect(borrowProducerTerminal('running', [])).toBe('running');
  });

  it('never overrides a terminal artifact state', () => {
    expect(borrowProducerTerminal('succeeded', ['failed'])).toBe('succeeded');
  });
});

describe('deriveArtifactNodeState', () => {
  const base = {
    events: [] as CanvasStreamEvent[],
    nodeId: 'art',
    awaiting: false,
    answered: false,
    hasRecordedArtifact: false,
    isEntry: false,
  };

  it('derives an entry as succeeded even when a stale execution row says running', () => {
    expect(
      deriveArtifactNodeState({ ...base, nodeId: 'entry', isEntry: true, executionState: 'running' }),
    ).toBe('succeeded');
    expect(
      deriveArtifactNodeState({ ...base, nodeId: 'entry', isEntry: true, executionState: 'queued' }),
    ).toBe('succeeded');
  });

  it('overrides a stale running execution row for a recorded artifact', () => {
    expect(
      deriveArtifactNodeState({ ...base, hasRecordedArtifact: true, executionState: 'running' }),
    ).toBe('succeeded');
  });

  it('borrows the producing step terminal state so a failed product closes', () => {
    const events = [{ ...event(1, 'node_failed', { reason: 'timeout' }), nodeId: 'step' }];
    expect(deriveArtifactNodeState({ ...base, events, producerNodeIds: ['step'] })).toBe('failed');
  });

  it('borrows abort and skip from the producer too', () => {
    const aborted = [{ ...event(1, 'node_aborted'), nodeId: 'step' }];
    expect(deriveArtifactNodeState({ ...base, events: aborted, producerNodeIds: ['step'] })).toBe(
      'aborted',
    );
    const skipped = [{ ...event(1, 'node_skipped'), nodeId: 'step' }];
    expect(deriveArtifactNodeState({ ...base, events: skipped, producerNodeIds: ['step'] })).toBe(
      'skipped',
    );
  });

  it('keeps a product queued while its producer is still running', () => {
    const events = [{ ...event(1, 'node_started'), nodeId: 'step' }];
    expect(deriveArtifactNodeState({ ...base, events, producerNodeIds: ['step'] })).toBe('queued');
  });

  it('aggregates several producers to the worst terminal', () => {
    // Real producer skipped, loop checker failed: the product must close as failed.
    const events = [
      { ...event(1, 'node_skipped'), nodeId: 'step-a' },
      { ...event(2, 'node_failed'), nodeId: 'step-b' },
    ];
    expect(
      deriveArtifactNodeState({ ...base, events, producerNodeIds: ['step-a', 'step-b'] }),
    ).toBe('failed');
  });
});

describe('stateFromProducedArtifacts closes on a terminal product', () => {
  const started = [{ ...event(1, 'node_started'), nodeId: 'step' }];
  it('propagates aborted and skipped instead of falling through to running', () => {
    expect(stateFromProducedArtifacts(['aborted'], started)).toBe('aborted');
    expect(stateFromProducedArtifacts(['skipped'], started)).toBe('skipped');
  });

  it('lets a pending decision outrank a pruned sibling', () => {
    expect(stateFromProducedArtifacts(['waiting_approval', 'skipped'], started)).toBe(
      'waiting_approval',
    );
    expect(stateFromProducedArtifacts(['aborted', 'waiting_approval'], started)).toBe(
      'waiting_approval',
    );
  });

  it('does not read a partial success as skipped', () => {
    expect(stateFromProducedArtifacts(['succeeded', 'skipped'], started)).toBe('succeeded');
    expect(stateFromProducedArtifacts(['succeeded', 'aborted'], started)).toBe('aborted');
  });

  it('still reports running when a product is merely absent and the step has started', () => {
    expect(stateFromProducedArtifacts(['queued'], started)).toBe('running');
    expect(stateFromProducedArtifacts(['queued'], [])).toBe('queued');
    expect(stateFromProducedArtifacts([], started)).toBe('running');
    // A finished sibling does not hide an output still generating: keep the step running.
    expect(stateFromProducedArtifacts(['succeeded', 'queued'], started)).toBe('running');
  });
});

describe('deriveRunStatus aborted branch', () => {
  it('reports aborted from node states when the stored status is not terminal', () => {
    expect(deriveRunStatus('running', ['succeeded', 'aborted'])).toBe('aborted');
  });

  it('keeps a stored terminal status authoritative', () => {
    expect(deriveRunStatus('succeeded', ['aborted'])).toBe('succeeded');
    expect(deriveRunStatus('failed', ['aborted'])).toBe('failed');
  });
});

/**
 * Issue #133: concurrent item events belong to the individual items, never the parent.
 *
 * A cached item's `artifact_ready` used to satisfy the whole artifact node, so the step and
 * the run flipped to succeeded while six sibling items were still running — and the cache
 * flag stuck to the parent. The parent only closes on the aggregate event with no itemKey.
 */
function elementGraph(): GraphIR {
  return {
    graphId: 'graph-element',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'list-src',
        nodeType: 'artifact',
        label: '源列表',
        dataType: { media: 'json', cardinality: 'list', elementType: { media: 'json', cardinality: 'single' } },
      },
      {
        id: 's-elem',
        nodeType: 'step',
        label: '并发处理',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 1 },
      },
      {
        id: 'a-mid',
        nodeType: 'artifact',
        label: '结果列表',
        dataType: { media: 'json', cardinality: 'list', elementType: { media: 'json', cardinality: 'single' } },
      },
    ],
    edges: [
      {
        id: 'e-src',
        source: 'list-src',
        target: 's-elem',
        direction: 'artifact_to_step',
        slot: 'item',
        kind: 'data',
        fanout: 'element',
      },
      {
        id: 'e-mid',
        source: 's-elem',
        target: 'a-mid',
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ],
  } as GraphIR;
}

function itemEvent(
  seq: number,
  nodeId: string,
  kind: CanvasStreamEvent['kind'],
  itemKey: string,
  payload: Record<string, unknown> = {},
  attempt = 1,
): CanvasStreamEvent {
  return { ...event(seq, kind, payload, attempt), nodeId, itemKey } as CanvasStreamEvent;
}

describe('concurrent item parent derivation (Issue #133)', () => {
  it('keeps step, artifact and run running when one cached item finished and six run', () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 'a-mid', 'artifact_ready', 'e1', { fromCache: true, artifactId: 'old-a' }),
      ...Array.from({ length: 6 }, (_, index) =>
        itemEvent(index + 2, 's-elem', 'node_started', `e${String(index + 2)}`),
      ),
    ];

    expect(deriveStatusFromEvents(elementGraph(), events, [], 'queued')).toBe('running');

    const artifactState = deriveArtifactNodeState({
      events,
      nodeId: 'a-mid',
      awaiting: false,
      answered: false,
      hasRecordedArtifact: false,
      isEntry: false,
      producerNodeIds: ['s-elem'],
    });
    expect(artifactState).toBe('running');
    expect(
      stateFromProducedArtifacts(
        [artifactState],
        events.filter((entry) => entry.nodeId === 's-elem'),
      ),
    ).toBe('running');
    expect(cachedArtifactIdFromEvents(events, 'a-mid')).toBeUndefined();
  });

  it('keeps the parent running when the first uncached item succeeded and siblings run', () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 'a-mid', 'artifact_ready', 'e1', { fromCache: false, artifactId: 'fresh-a' }),
      ...Array.from({ length: 5 }, (_, index) =>
        itemEvent(index + 2, 's-elem', 'node_started', `e${String(index + 2)}`),
      ),
    ];

    expect(deriveStatusFromEvents(elementGraph(), events, [], 'queued')).toBe('running');
  });

  it('shows waiting_approval when an item waits for a decision and another succeeded', () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 'a-mid', 'artifact_ready', 'e1', { fromCache: false, artifactId: 'fresh-a' }),
      itemEvent(2, 'a-mid', 'checkpoint_waiting', 'e2', { checkpointKind: 'stalled' }),
      itemEvent(3, 's-elem', 'node_started', 'e3'),
    ];
    const approvals: Array<{ nodeId: string; attempt: number; itemKey?: string }> = [];

    expect(deriveStatusFromEvents(elementGraph(), events, approvals, 'queued')).toBe(
      'waiting_approval',
    );
    expect(
      deriveArtifactNodeState({
        events,
        nodeId: 'a-mid',
        awaiting: true,
        answered: false,
        hasRecordedArtifact: false,
        isEntry: false,
        producerNodeIds: ['s-elem'],
        approvals,
      }),
    ).toBe('waiting_approval');

    // Once that item's decision is recorded, the parent stays running until the aggregate.
    expect(
      deriveStatusFromEvents(
        elementGraph(),
        events,
        [{ nodeId: 'a-mid', attempt: 1, itemKey: 'e2' }],
        'queued',
      ),
    ).toBe('running');
  });

  it('only reaches a terminal state after the whole aggregate artifact_ready', () => {
    const items: CanvasStreamEvent[] = [
      itemEvent(1, 'a-mid', 'artifact_ready', 'e1', { fromCache: false, artifactId: 'a1' }),
      itemEvent(2, 'a-mid', 'artifact_ready', 'e2', { fromCache: true, artifactId: 'a2' }),
      itemEvent(3, 's-elem', 'node_started', 'e1'),
      itemEvent(4, 's-elem', 'node_started', 'e2'),
    ];
    expect(deriveStatusFromEvents(elementGraph(), items, [], 'queued')).toBe('running');

    const aggregate = { ...event(5, 'artifact_ready', { fromCache: false, artifactId: 'agg' }), nodeId: 'a-mid' };
    expect(deriveStatusFromEvents(elementGraph(), [...items, aggregate], [], 'queued')).toBe(
      'succeeded',
    );
  });

  it('resolves item checkpoints per itemKey, not by a sibling decision', () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 'a-mid', 'checkpoint_waiting', 'e1'),
      itemEvent(2, 'a-mid', 'checkpoint_waiting', 'e2'),
    ];
    expect(
      checkpointStatus(events, [{ nodeId: 'a-mid', attempt: 1, itemKey: 'e1' }], 'a-mid'),
    ).toEqual({ awaiting: true, answered: false });
    expect(
      checkpointStatus(
        events,
        [
          { nodeId: 'a-mid', attempt: 1, itemKey: 'e1' },
          { nodeId: 'a-mid', attempt: 1, itemKey: 'e2' },
        ],
        'a-mid',
      ),
    ).toEqual({ awaiting: true, answered: true });
  });
});

describe('concurrent item attempt and sibling overrides (Issue #133 review round 1)', () => {
  it('keeps the parent running when a rejected artifact retries as attempt 2', () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 's-elem', 'node_started', 'e1', {}, 1),
      itemEvent(2, 'a-mid', 'artifact_ready', 'e1', { fromCache: false, artifactId: 'a1' }, 1),
      itemEvent(3, 'a-mid', 'checkpoint_waiting', 'e1', {}, 1),
      itemEvent(4, 'a-mid', 'node_failed', 'e1', { reason: 'rejected' }, 1),
      itemEvent(5, 's-elem', 'node_started', 'e1', {}, 2),
    ];
    const approvals = [{ nodeId: 'a-mid', attempt: 1, itemKey: 'e1', decision: 'reject' }];
    expect(deriveStatusFromEvents(elementGraph(), events, approvals, 'queued')).toBe('running');
    expect(
      deriveArtifactNodeState({
        events,
        nodeId: 'a-mid',
        awaiting: false,
        answered: false,
        hasRecordedArtifact: false,
        isEntry: false,
        producerNodeIds: ['s-elem'],
        approvals,
      }),
    ).toBe('running');
  });

  it('keeps the parent running when one item failed and a sibling is still running/queued', () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 's-elem', 'node_started', 'e1', {}, 1),
      itemEvent(2, 's-elem', 'node_failed', 'e1', { error: 'boom' }, 1),
      itemEvent(3, 's-elem', 'node_started', 'e2', {}, 1),
      itemEvent(4, 's-elem', 'node_queued', 'e3', {}, 1),
    ];
    expect(deriveStatusFromEvents(elementGraph(), events, [], 'queued')).toBe('running');
    expect(stateFromEvents(events, 's-elem', false, false, false)).toBe('running');
    expect(
      deriveArtifactNodeState({
        events,
        nodeId: 'a-mid',
        awaiting: false,
        answered: false,
        hasRecordedArtifact: false,
        isEntry: false,
        producerNodeIds: ['s-elem'],
      }),
    ).toBe('running');
  });

  it('reopens the parent when a new attempt starts after an old aggregate artifact_ready', () => {
    const concurrentEvents: CanvasStreamEvent[] = [
      itemEvent(1, 's-elem', 'node_started', 'e1', {}, 1),
      itemEvent(2, 'a-mid', 'artifact_ready', 'e1', { fromCache: false, artifactId: 'a1' }, 1),
      { ...event(3, 'artifact_ready', { fromCache: false, artifactId: 'agg' }, 1), nodeId: 'a-mid' },
      itemEvent(4, 's-elem', 'node_started', 'e1', {}, 2),
    ];
    expect(deriveStatusFromEvents(elementGraph(), concurrentEvents, [], 'queued')).toBe('running');
    expect(
      deriveArtifactNodeState({
        events: concurrentEvents,
        nodeId: 'a-mid',
        awaiting: false,
        answered: false,
        hasRecordedArtifact: false,
        isEntry: false,
        producerNodeIds: ['s-elem'],
      }),
    ).toBe('running');

    const wholeRetryEvents: CanvasStreamEvent[] = [
      { ...event(1, 'node_started', {}, 1), nodeId: 's-elem' },
      { ...event(2, 'artifact_ready', { fromCache: false, artifactId: 'agg' }, 1), nodeId: 'a-mid' },
      { ...event(3, 'node_started', {}, 2), nodeId: 's-elem' },
    ];
    expect(deriveStatusFromEvents(elementGraph(), wholeRetryEvents, [], 'queued')).toBe('running');
    expect(
      deriveArtifactNodeState({
        events: wholeRetryEvents,
        nodeId: 'a-mid',
        awaiting: false,
        answered: false,
        hasRecordedArtifact: false,
        isEntry: false,
        producerNodeIds: ['s-elem'],
      }),
    ).toBe('running');
  });

  it('uses event order, not cross-item attempt numbers, when a retry starts after a higher-attempt aggregate', () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 'a-mid', 'artifact_ready', 'e1', { fromCache: false, artifactId: 'a1' }, 3),
      { ...event(2, 'artifact_ready', { fromCache: false, artifactId: 'agg' }, 3), nodeId: 'a-mid' },
      itemEvent(3, 's-elem', 'node_started', 'e2', {}, 2),
    ];
    expect(deriveStatusFromEvents(elementGraph(), events, [], 'queued')).toBe('running');
    expect(
      deriveArtifactNodeState({
        events,
        nodeId: 'a-mid',
        awaiting: false,
        answered: false,
        hasRecordedArtifact: false,
        isEntry: false,
        producerNodeIds: ['s-elem'],
      }),
    ).toBe('running');
  });

  it('closes on an attempt-1 aggregate after a retried item failed on attempt 2', () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 's-elem', 'node_started', 'e1', {}, 1),
      itemEvent(2, 'a-mid', 'artifact_ready', 'e1', { fromCache: false, artifactId: 'a1' }, 1),
      itemEvent(3, 'a-mid', 'checkpoint_waiting', 'e1', {}, 1),
      itemEvent(4, 'a-mid', 'node_failed', 'e1', { reason: 'rejected' }, 1),
      itemEvent(5, 's-elem', 'node_started', 'e1', {}, 2),
      itemEvent(6, 's-elem', 'node_failed', 'e1', { error: 'boom' }, 2),
      {
        ...event(
          7,
          'artifact_ready',
          { fromCache: false, artifactId: 'agg', partial: true },
          1,
        ),
        nodeId: 'a-mid',
      },
    ];
    const approvals = [{ nodeId: 'a-mid', attempt: 1, itemKey: 'e1', decision: 'reject' }];
    expect(deriveStatusFromEvents(elementGraph(), events, approvals, 'queued')).toBe('succeeded');
    expect(
      deriveArtifactNodeState({
        events,
        nodeId: 'a-mid',
        awaiting: false,
        answered: false,
        hasRecordedArtifact: false,
        isEntry: false,
        producerNodeIds: ['s-elem'],
        approvals,
      }),
    ).toBe('succeeded');
  });

  it('keeps a human-relayed artifact succeeded after its producer is skipped as relayed', () => {
    const events: CanvasStreamEvent[] = [
      {
        ...event(1, 'artifact_ready', { fromCache: false, artifactId: 'relay-a' }, 1),
        nodeId: 'a-mid',
      },
      {
        ...event(2, 'node_skipped', { reason: 'relayed' }, 1),
        nodeId: 's-elem',
      },
    ];
    expect(
      deriveArtifactNodeState({
        events,
        nodeId: 'a-mid',
        awaiting: false,
        answered: false,
        hasRecordedArtifact: false,
        isEntry: false,
        producerNodeIds: ['s-elem'],
      }),
    ).toBe('succeeded');
    expect(stateFromEvents(events, 's-elem', false, false, false)).toBe('skipped');
    expect(deriveStatusFromEvents(elementGraph(), events, [], 'queued')).toBe('succeeded');
  });

  it('drops dead/expired checkpoint waits in the shared effective set', () => {
    const events = [
      { ...event(1, 'checkpoint_waiting', {}, 1), nodeId: 'a-mid', itemKey: 'e1' },
      { ...event(2, 'node_started', {}, 2), nodeId: 'a-mid', itemKey: 'e1' },
    ];
    expect(effectiveCheckpointWaits(events, [])).toEqual([]);

    const pending = [{ ...event(3, 'checkpoint_waiting', {}, 1), nodeId: 'a-mid', itemKey: 'e2' }];
    expect(effectiveCheckpointWaits(pending, [])).toHaveLength(1);
    expect(effectiveCheckpointWaits(pending, [], { terminalRun: true })).toEqual([]);
    expect(
      effectiveCheckpointWaits(pending, [{ nodeId: 'a-mid', attempt: 1, itemKey: 'e2' }]),
    ).toEqual([]);
  });

  it('treats a pending wait as waiting even when a whole aggregate artifact_ready is present', () => {
    const events: CanvasStreamEvent[] = [
      { ...event(1, 'checkpoint_waiting', {}, 1), nodeId: 'a-mid' },
      { ...event(2, 'artifact_ready', { fromCache: false, artifactId: 'agg' }, 1), nodeId: 'a-mid' },
    ];
    expect(stateFromEvents(events, 'a-mid', true, false, false)).toBe('waiting_approval');
    expect(stateFromEvents(events, 'a-mid', true, false, true)).toBe('waiting_approval');
    expect(deriveStatusFromEvents(elementGraph(), events, [], 'running')).toBe('waiting_approval');
  });
});

/**
 * The cache flag must follow the last whole-step artifact event only. A historical item hit
 * cannot stick to the parent, and a later fresh whole artifact clears an earlier cache hit.
 */
describe('cachedArtifactIdFromEvents whole-event scope (Issue #133)', () => {
  it('ignores an item-scoped cache hit', () => {
    const itemHit = {
      ...event(1, 'artifact_ready', { fromCache: true, artifactId: 'old-a' }),
      nodeId: 'a-mid',
      itemKey: 'e1',
    } as CanvasStreamEvent;
    expect(cachedArtifactIdFromEvents([itemHit], 'a-mid')).toBeUndefined();
  });

  it('reads only the last whole artifact_ready event', () => {
    const events = [
      event(1, 'artifact_ready', { fromCache: true, artifactId: 'old-a' }),
      event(2, 'artifact_ready', { fromCache: false, artifactId: 'new-a' }),
    ];
    expect(cachedArtifactIdFromEvents(events, 'card')).toBeUndefined();
  });
});


describe('GET /runs/:runId RunView.baseRunId passthrough (Issue #203)', () => {
  function chainFor(rows: unknown[]) {
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(rows),
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return chain;
  }

  it('echoes baseRunId onto the run view when present and omits it for root runs', async () => {
    for (const baseRunId of ['run-parent', undefined]) {
      const runRow = {
        id: 'run-1',
        workspaceId: 'ws-test',
        graphId: 'g-1',
        graphVersion: 1,
        status: 'succeeded',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        graphSnapshot: {
          graphId: 'g-1',
          version: 1,
          blackboardSchemaVersion: 1,
          nodes: [
            {
              id: 'note',
              nodeType: 'artifact',
              label: 'Note',
              dataType: { media: 'markdown', cardinality: 'single' },
            },
          ],
          edges: [],
        },
        ...(baseRunId === undefined ? {} : { baseRunId }),
      };
      const countChain = {
        from: () => countChain,
        innerJoin: () => countChain,
        where: () => Promise.resolve([{ total: 1 }]),
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve([{ total: 1 }]).then(resolve),
      };
      const deps = {
        config: {
          workspaceId: 'ws-test',
          signingSecret: 'secret',
          llm: { baseUrl: '', apiKey: '', defaultModel: '' },
          imageModel: '',
        },
        db: {
          select: (fields?: unknown) => {
            if (fields !== undefined) return countChain;
            return {
              from: (table: unknown) =>
                table === runs
                  ? chainFor([runRow])
                  : table === nodeExecutions || table === artifactsTable
                    ? chainFor([])
                    : chainFor([]),
            };
          },
        },
        auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
        eventBus: { replayAfterSeq: async () => [] },
        storage: { getDownloadUrl: async () => 'http://127.0.0.1/x' },
      } as unknown as Dependencies;
      const app = createApiRoutes(deps);
      const response = await app.request(new Request('http://127.0.0.1/runs/run-1'));
      expect(response.status).toBe(200);
      const view = (await response.json()) as Record<string, unknown>;
      expect(view['baseRunId']).toBe(baseRunId);
    }
  });
});
