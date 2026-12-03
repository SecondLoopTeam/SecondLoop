import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent } from '@secondloop/core';
import { stateFromEvents } from './routes.js';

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
