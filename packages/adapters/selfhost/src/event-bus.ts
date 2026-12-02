import { EventEmitter } from 'node:events';
import type { CanvasStreamEvent, EventBusPort } from '@secondloop/core';
import { and, asc, eq, gt } from 'drizzle-orm';
import { canvasEvents } from '@secondloop/db/schema';
import type { RepositoryDb } from '@secondloop/db';

/**
 * Canvas event bus: `canvas_events` is the durable log, an in-process EventEmitter is the
 * live fan-out.
 *
 * A single self-hosted control plane is the only publisher and the only subscriber
 * process, so a broker would be pure overhead. Splitting the two jobs is what makes
 * reconnects work: a client that drops its SSE connection calls `replayAfterSeq` for the
 * gap and then re-subscribes, and the sequence number is what stitches the two together.
 */

export interface SelfhostEventBusOptions {
  db: RepositoryDb;
}

export interface SelfhostEventBus extends EventBusPort {
  /** Drop every live subscriber; used on shutdown and between tests. */
  closeAll(): void;
}

export function createSelfhostEventBus(options: SelfhostEventBusOptions): SelfhostEventBus {
  const { db } = options;
  const emitter = new EventEmitter();
  // A busy run fans out to one listener per open browser tab; the default cap of 10
  // would emit a spurious leak warning long before anything is actually wrong.
  emitter.setMaxListeners(0);

  function channel(runId: string): string {
    return `run:${runId}`;
  }

  return {
    async publish(runId, event): Promise<void> {
      // (runId, seq) is the primary key, so a replayed publish is a no-op rather than a
      // duplicate row. That is what makes at-least-once delivery safe end to end.
      await db
        .insert(canvasEvents)
        .values({
          runId,
          seq: event.seq,
          nodeId: event.nodeId,
          attempt: event.attempt,
          ts: event.ts,
          kind: event.kind,
          payload: event.payload,
        })
        .onConflictDoNothing({
          target: [canvasEvents.runId, canvasEvents.seq],
        });

      // Emit after the row is durable: a subscriber that reacts by replaying must not
      // race the write it is being told about.
      emitter.emit(channel(runId), event);
    },

    async replayAfterSeq(runId, afterSeq): Promise<CanvasStreamEvent[]> {
      const rows = await db
        .select({
          runId: canvasEvents.runId,
          seq: canvasEvents.seq,
          nodeId: canvasEvents.nodeId,
          attempt: canvasEvents.attempt,
          ts: canvasEvents.ts,
          kind: canvasEvents.kind,
          payload: canvasEvents.payload,
        })
        .from(canvasEvents)
        .where(and(eq(canvasEvents.runId, runId), gt(canvasEvents.seq, afterSeq)))
        .orderBy(asc(canvasEvents.seq));
      return rows.map((row) => ({
        runId: row.runId,
        nodeId: row.nodeId,
        attempt: row.attempt,
        seq: row.seq,
        ts: row.ts,
        kind: row.kind as CanvasStreamEvent['kind'],
        payload: (row.payload ?? {}) as Record<string, unknown>,
      }));
    },

    async subscribe(runId, onEvent): Promise<() => void> {
      const listener = (event: CanvasStreamEvent): void => {
        onEvent(event);
      };
      emitter.on(channel(runId), listener);

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        emitter.off(channel(runId), listener);
      };
    },

    closeAll(): void {
      emitter.removeAllListeners();
    },
  };
}
