import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeCanvasStreamEvent } from '@secondloop/adapter-tests';
import type { CanvasStreamEvent } from '@secondloop/core';
import { createSelfhostEventBus, type SelfhostEventBus } from '../src/event-bus.js';
import { clearRunSecrets, registerRunSecret } from '../src/secret-registry.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

/**
 * The event bus owns per-run seq allocation.
 *
 * It used to be the callers' job — the interpreter, `onToolEvent`, the checkpoint and abort
 * writers each read `max(seq)+1` from the log — so two concurrent writers could mint the
 * same `(runId, seq)` and `onConflictDoNothing` silently dropped one event. These tests pin
 * the centralized allocator: concurrent publishes to one run get strictly increasing,
 * duplicate-free seqs, and no row is lost to a collision.
 */

let database: TestDatabase;
let bus: SelfhostEventBus;

beforeAll(async () => {
  database = await createTestDatabase();
  bus = createSelfhostEventBus({ db: database.db });
});

afterAll(async () => {
  bus.closeAll();
  await database.close();
});

let counter = 0;
function uniqueRunId(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

describe('SelfhostEventBus seq allocation', () => {
  it('assigns strictly increasing, contiguous, duplicate-free seqs under concurrent publishes', async () => {
    const runId = uniqueRunId('run-concurrent');
    const total = 25;

    // Fire them all at once: without serialization several would read the same `lastSeq`
    // and hand `onConflictDoNothing` the same seq, losing all but one row.
    await Promise.all(
      Array.from({ length: total }, (_value, index) =>
        bus.publish(
          runId,
          makeCanvasStreamEvent({ runId, nodeId: `node-${index}`, seq: 0, payload: { index } }),
        ),
      ),
    );

    const events = await bus.replayAfterSeq(runId, 0);
    const seqs = events.map((event) => event.seq);

    expect(events).toHaveLength(total);
    expect(seqs).toEqual(Array.from({ length: total }, (_value, index) => index + 1));
    expect(new Set(seqs).size).toBe(total);
    // Every distinct node survived: a (runId, seq) collision would have dropped one silently.
    expect(new Set(events.map((event) => event.nodeId)).size).toBe(total);
  });

  it('ignores the caller-supplied seq and allocates its own', async () => {
    const runId = uniqueRunId('run-ignore-seq');
    // Two callers both computed "max+1 = 1" by reading an empty log — the classic race.
    await bus.publish(runId, makeCanvasStreamEvent({ runId, nodeId: 'first', seq: 1 }));
    await bus.publish(runId, makeCanvasStreamEvent({ runId, nodeId: 'second', seq: 1 }));

    const events = await bus.replayAfterSeq(runId, 0);
    expect(events.map((event) => event.seq)).toEqual([1, 2]);
    expect(events.map((event) => event.nodeId)).toEqual(['first', 'second']);
  });

  it('keeps runs isolated from each other under concurrent load', async () => {
    const runA = uniqueRunId('run-a');
    const runB = uniqueRunId('run-b');
    await Promise.all([
      ...Array.from({ length: 6 }, (_value, index) =>
        bus.publish(runA, makeCanvasStreamEvent({ runId: runA, nodeId: `a-${index}`, seq: 0 })),
      ),
      ...Array.from({ length: 6 }, (_value, index) =>
        bus.publish(runB, makeCanvasStreamEvent({ runId: runB, nodeId: `b-${index}`, seq: 0 })),
      ),
    ]);

    const [a, b] = await Promise.all([
      bus.replayAfterSeq(runA, 0),
      bus.replayAfterSeq(runB, 0),
    ]);
    expect(a.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(b.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(a.every((event) => event.runId === runA)).toBe(true);
    expect(b.every((event) => event.runId === runB)).toBe(true);
  });

  it('seeds from the durable log so a restarted process continues past existing rows', async () => {
    const runId = uniqueRunId('run-reseed');
    await bus.publish(runId, makeCanvasStreamEvent({ runId, seq: 0 }));
    await bus.publish(runId, makeCanvasStreamEvent({ runId, seq: 0 }));

    // A fresh bus has an empty in-memory counter; its first publish must read the committed
    // max rather than restart at 1 and collide with the rows already on disk.
    const restarted = createSelfhostEventBus({ db: database.db });
    try {
      await restarted.publish(runId, makeCanvasStreamEvent({ runId, seq: 0 }));
      const events = await restarted.replayAfterSeq(runId, 0);
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    } finally {
      restarted.closeAll();
    }
  });
});

/**
 * `canvas_events` is the single durable convergence point for backend events (Issue #33 WP5).
 * A step that prints or throws a decrypted shared-parameter secret must not leave a plaintext in
 * the log or on the live fan-out, while ordinary text must pass through untouched.
 */
describe('SelfhostEventBus secret scrubbing (Issue #33 WP5)', () => {
  const SECRET = 'tok_live_ABC123secretVALUE';

  it('scrubs a registered secret from the persisted row and the live fan-out', async () => {
    const runId = uniqueRunId('run-scrub');
    registerRunSecret(runId, SECRET);
    const received: CanvasStreamEvent[] = [];
    const unsubscribe = await bus.subscribe(runId, (event) => received.push(event));
    try {
      await bus.publish(
        runId,
        makeCanvasStreamEvent({
          runId,
          nodeId: 'node-a',
          kind: 'tool_update',
          payload: {
            message: `step printed ${SECRET}`,
            detail: { error: `boom: ${SECRET}` },
          },
        }),
      );
      const [stored] = await bus.replayAfterSeq(runId, 0);
      expect(JSON.stringify(stored?.payload)).not.toContain(SECRET);
      expect(JSON.stringify(stored?.payload)).toContain('***');
      // The live subscriber sees the same redacted payload as the durable log.
      expect(JSON.stringify(received[0]?.payload)).not.toContain(SECRET);
    } finally {
      unsubscribe();
      clearRunSecrets(runId);
    }
  });

  it('scrubs credential-shaped text even with no registered secret', async () => {
    const runId = uniqueRunId('run-scrub-pattern');
    await bus.publish(
      runId,
      makeCanvasStreamEvent({
        runId,
        kind: 'tool_update',
        payload: { message: 'api_key=abcdef123456' },
      }),
    );
    const [stored] = await bus.replayAfterSeq(runId, 0);
    expect(JSON.stringify(stored?.payload)).toContain('***');
    expect(JSON.stringify(stored?.payload)).not.toContain('abcdef123456');
  });

  it('does not touch ordinary payload text', async () => {
    const runId = uniqueRunId('run-scrub-plain');
    await bus.publish(
      runId,
      makeCanvasStreamEvent({
        runId,
        kind: 'artifact_ready',
        payload: { artifactId: 'artifact-1', summary: '普通文案，无需打码' },
      }),
    );
    const [stored] = await bus.replayAfterSeq(runId, 0);
    expect(stored?.payload).toEqual({ artifactId: 'artifact-1', summary: '普通文案，无需打码' });
  });
});
