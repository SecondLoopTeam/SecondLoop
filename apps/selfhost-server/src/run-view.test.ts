import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent } from '@secondloop/core';
import {
  cachedArtifactIdFromEvents,
  failureReasonFromEvents,
  stateFromEvents,
  usageFromEvents,
} from './routes.js';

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
