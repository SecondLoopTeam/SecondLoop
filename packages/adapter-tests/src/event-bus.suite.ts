import type { CanvasStreamEvent, EventBusPort } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { makeCanvasStreamEvent } from './fixtures.js';
import { uniqueId, waitFor } from './support.js';

export function describeEventBusPortContract(
  name: string,
  factory: () => EventBusPort | Promise<EventBusPort>,
): void {
  describe(`EventBusPort contract (${name})`, () => {
    it('replayAfterSeq returns only events with seq > afterSeq, in ascending seq order', async () => {
      const bus = await factory();
      const runId = uniqueId('run');
      // Published out of order on purpose: replay must sort by seq, not by arrival.
      const seqs = [4, 1, 5, 2, 3];
      for (const seq of seqs) {
        await bus.publish(runId, makeCanvasStreamEvent({ runId, seq, payload: { seq } }));
      }

      const replayed = await bus.replayAfterSeq(runId, 2);

      expect(replayed.map((event) => event.seq)).toEqual([3, 4, 5]);
    });

    it('replayAfterSeq returns an empty array when nothing is newer than afterSeq', async () => {
      const bus = await factory();
      const runId = uniqueId('run');
      await bus.publish(runId, makeCanvasStreamEvent({ runId, seq: 1 }));
      await bus.publish(runId, makeCanvasStreamEvent({ runId, seq: 2 }));

      await expect(bus.replayAfterSeq(runId, 2)).resolves.toEqual([]);
    });

    it('replayAfterSeq(0) returns the full ordered backlog', async () => {
      const bus = await factory();
      const runId = uniqueId('run');
      await bus.publish(runId, makeCanvasStreamEvent({ runId, seq: 2 }));
      await bus.publish(runId, makeCanvasStreamEvent({ runId, seq: 1 }));

      const replayed = await bus.replayAfterSeq(runId, 0);

      expect(replayed.map((event) => event.seq)).toEqual([1, 2]);
    });

    it('replayAfterSeq keeps runs isolated from each other', async () => {
      const bus = await factory();
      const runA = uniqueId('run');
      const runB = uniqueId('run');
      await bus.publish(runA, makeCanvasStreamEvent({ runId: runA, seq: 1 }));
      await bus.publish(runB, makeCanvasStreamEvent({ runId: runB, seq: 1 }));
      await bus.publish(runB, makeCanvasStreamEvent({ runId: runB, seq: 2 }));

      const replayed = await bus.replayAfterSeq(runA, 0);

      expect(replayed.map((event) => event.seq)).toEqual([1]);
      expect(replayed.every((event) => event.runId === runA)).toBe(true);
    });

    it('replayAfterSeq preserves the full event payload', async () => {
      const bus = await factory();
      const runId = uniqueId('run');
      const event = makeCanvasStreamEvent({
        runId,
        seq: 1,
        kind: 'artifact_ready',
        payload: { artifactId: 'artifact-1', nested: { ok: true } },
      });
      await bus.publish(runId, event);

      const [replayed] = await bus.replayAfterSeq(runId, 0);

      expect(replayed).toEqual(event);
    });

    it('subscribe delivers events published after the subscription and stops after unsubscribe', async () => {
      const bus = await factory();
      const runId = uniqueId('run');
      const received: CanvasStreamEvent[] = [];
      const unsubscribe = await bus.subscribe(runId, (event) => {
        received.push(event);
      });

      await bus.publish(runId, makeCanvasStreamEvent({ runId, seq: 1 }));
      await waitFor(() => received.length === 1, { label: 'first delivery' });
      expect(received.map((event) => event.seq)).toEqual([1]);

      unsubscribe();

      await bus.publish(runId, makeCanvasStreamEvent({ runId, seq: 2 }));
      // Give an adapter that (incorrectly) still delivers a chance to do so.
      await new Promise<void>((resolve) => setTimeout(resolve, 50));

      expect(received.map((event) => event.seq)).toEqual([1]);
    });

    it('subscribe only delivers events for the subscribed run', async () => {
      const bus = await factory();
      const runA = uniqueId('run');
      const runB = uniqueId('run');
      const received: CanvasStreamEvent[] = [];
      const unsubscribe = await bus.subscribe(runA, (event) => {
        received.push(event);
      });

      try {
        await bus.publish(runB, makeCanvasStreamEvent({ runId: runB, seq: 1 }));
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        expect(received).toEqual([]);

        await bus.publish(runA, makeCanvasStreamEvent({ runId: runA, seq: 1 }));
        await waitFor(() => received.length === 1, { label: 'run A delivery' });
        expect(received.every((event) => event.runId === runA)).toBe(true);
      } finally {
        unsubscribe();
      }
    });

    it('supports multiple independent subscribers on one run', async () => {
      const bus = await factory();
      const runId = uniqueId('run');
      const first: number[] = [];
      const second: number[] = [];
      const unsubscribeFirst = await bus.subscribe(runId, (event) => {
        first.push(event.seq);
      });
      const unsubscribeSecond = await bus.subscribe(runId, (event) => {
        second.push(event.seq);
      });

      try {
        await bus.publish(runId, makeCanvasStreamEvent({ runId, seq: 1 }));
        await waitFor(() => first.length === 1 && second.length === 1, { label: 'fan-out' });
        expect(first).toEqual([1]);
        expect(second).toEqual([1]);
      } finally {
        unsubscribeFirst();
        unsubscribeSecond();
      }
    });
  });
}
