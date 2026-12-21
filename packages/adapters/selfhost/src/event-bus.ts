import { EventEmitter } from 'node:events';
import type { CanvasStreamEvent, EventBusPort } from '@secondloop/core';
import { and, asc, desc, eq, gt } from 'drizzle-orm';
import { canvasEvents } from '@secondloop/db/schema';
import type { RepositoryDb } from '@secondloop/db';
import { scrubRunValue } from './secret-registry.js';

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

  // The highest seq this process has handed out, per run. `publish` owns allocation now:
  // the interpreter, `onToolEvent`, the checkpoint publisher and the abort routes all used
  // to compute `max(seq)+1` against the log on their own, so when two of their reads raced
  // (parallel steps in one wave, a tool callback overlapping a checkpoint) they handed the
  // same `(runId, seq)` to `onConflictDoNothing` and one event was silently dropped. A single
  // per-run counter, seeded once from the log, removes the race and the O(N²) rescan.
  const lastSeqByRun = new Map<string, number>();
  // One promise chain per run serializes allocation+publish so two concurrent callers can
  // never observe the same `lastSeq` and mint the same seq.
  const writeChains = new Map<string, Promise<void>>();

  function channel(runId: string): string {
    return `run:${runId}`;
  }

  /** The highest seq already committed for `runId`, or 0 when the run has no events yet. */
  async function readMaxSeq(runId: string): Promise<number> {
    const rows = await db
      .select({ seq: canvasEvents.seq })
      .from(canvasEvents)
      .where(eq(canvasEvents.runId, runId))
      .orderBy(desc(canvasEvents.seq))
      .limit(1);
    return rows[0]?.seq ?? 0;
  }

  /** Seed the per-run counter from the log on first sight, without ever rolling it back. */
  async function initLastSeq(runId: string): Promise<number> {
    const cached = lastSeqByRun.get(runId);
    if (cached !== undefined) return cached;
    // Fold in anything another writer committed while this read was in flight: a stale read
    // must not set the counter back below a seq that is already durable.
    const seeded = Math.max(await readMaxSeq(runId), lastSeqByRun.get(runId) ?? 0);
    lastSeqByRun.set(runId, seeded);
    return seeded;
  }

  /** Insert one event under a fixed seq; returns whether a row was actually written. */
  async function tryInsert(
    runId: string,
    event: CanvasStreamEvent,
    seq: number,
  ): Promise<boolean> {
    const written = await db
      .insert(canvasEvents)
      .values({
        runId,
        seq,
        nodeId: event.nodeId,
        attempt: event.attempt,
        itemKey: event.itemKey ?? null,
        ts: event.ts,
        kind: event.kind,
        payload: event.payload,
      })
      .onConflictDoNothing({ target: [canvasEvents.runId, canvasEvents.seq] })
      // `onConflictDoNothing` returns the inserted rows only, so an empty list is the signal
      // that this seq was already taken and the caller has to resync rather than overwrite.
      .returning({ seq: canvasEvents.seq });
    return written.length > 0;
  }

  /** Allocate the next seq for `runId` and commit the event. Runs inside the per-run chain. */
  async function publishSerialized(runId: string, event: CanvasStreamEvent): Promise<void> {
    // Issue #33 WP5: `canvas_events` is the single durable convergence point for every backend
    // event (node lifecycle, tool events, output previews, error/detail). Scrub the payload's
    // string fields against the run's known secrets + credential patterns *before* it is
    // written or fanned out, so no plaintext ever reaches the log or a live subscriber.
    const safeEvent: CanvasStreamEvent = {
      ...event,
      payload: scrubRunValue(runId, event.payload),
    };
    const base = await initLastSeq(runId);
    let seq = base + 1;
    let written = await tryInsert(runId, safeEvent, seq);
    lastSeqByRun.set(runId, seq);
    if (!written) {
      // The cached counter lagged a row another writer already committed (a restarted
      // process, or a seq seeded just before this run gained rows). Resync past the real max
      // and retry once; a second collision would require another writer bypassing this bus.
      const resynced = Math.max(await readMaxSeq(runId), lastSeqByRun.get(runId) ?? 0);
      seq = resynced + 1;
      written = await tryInsert(runId, safeEvent, seq);
      lastSeqByRun.set(runId, seq);
    }
    // Still colliding means the durable log already holds this event under every seq we
    // could hand it; drop rather than fan out an event the log does not contain.
    if (!written) return;

    // Emit after the row is durable, with the seq this bus actually assigned — the caller's
    // `event.seq` is ignored on purpose, because allocation is centralized here.
    emitter.emit(channel(runId), { ...safeEvent, seq });
  }

  return {
    async publish(runId, event): Promise<void> {
      // Append to this run's chain. The stored chain is caught so one failed publish cannot
      // poison the queue for the run; the caller still sees its own rejection below.
      const previous = writeChains.get(runId) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(() => publishSerialized(runId, event));
      writeChains.set(
        runId,
        next.catch(() => undefined),
      );
      return next;
    },

    async replayAfterSeq(runId, afterSeq): Promise<CanvasStreamEvent[]> {
      // Reading history is unchanged: an SSE client resumes from its last seen seq.
      const rows = await db
        .select({
          runId: canvasEvents.runId,
          seq: canvasEvents.seq,
          nodeId: canvasEvents.nodeId,
          attempt: canvasEvents.attempt,
          itemKey: canvasEvents.itemKey,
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
        ...(row.itemKey === null || row.itemKey === undefined ? {} : { itemKey: row.itemKey }),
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
      // A fresh process (or a fresh test) must reseed from the durable log rather than trust
      // an in-memory counter whose rows it can no longer see.
      lastSeqByRun.clear();
      writeChains.clear();
    },
  };
}
