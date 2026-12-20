import { EventEmitter } from 'node:events';
import type {
  BuildEvent,
  BuildEventPort,
  BuildPhase,
  BuildStreamEvent,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import {
  insertBuildEventRow,
  readBuildEventsAfterSeq,
  readMaxBuildEventSeq,
  setBuildJobSeq,
} from '@secondloop/db';
import { scrubRunValue } from './secret-registry.js';

/**
 * Postgres `BuildEventPort` for the self-hosted control plane (Issue #35 WP-A).
 *
 * Same replay-then-subscribe shape as {@link createSelfhostEventBus}, but on its own
 * `build_events` table so a build job's phase-level stream never collides with a live run's
 * node-level events. `append` serializes per `creationId` so two concurrent emitters can never
 * mint the same `(creationId, seq)`; `replayAfterSeq` powers SSE reconnection dedupe.
 *
 * Every event is scrubbed (against the job's registered secrets + credential patterns) before
 * it is written or fanned out, so `build_events.payload` never holds plaintext (Issue #33).
 */

export interface SelfhostBuildEventBus extends BuildEventPort {
  /** Drop every live subscriber; used on shutdown and between tests. */
  closeAll(): void;
}

export interface SelfhostBuildEventBusOptions {
  db: RepositoryDb;
}

/** The coarse phase an event belongs to, derived from its kind (the `build_events.phase` column). */
export function phaseForEvent(event: BuildEvent): BuildPhase {
  switch (event.kind) {
    case 'stage':
      return event.phase;
    case 'ability_loaded':
      return 'loading_capabilities';
    case 'round_started':
    case 'draft_ready':
      return 'drafting';
    case 'validation':
      return 'validating';
    case 'repair_round':
      return 'repairing';
    case 'applied':
      return 'finalizing';
    case 'settled':
      return 'done';
    default:
      return 'drafting';
  }
}

export function createSelfhostBuildEventBus(
  options: SelfhostBuildEventBusOptions,
): SelfhostBuildEventBus {
  const { db } = options;
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  // Highest seq handed out per creationId, seeded once from the log (never rolled back).
  const lastSeq = new Map<string, number>();
  // One promise chain per creationId serializes allocation+publish.
  const writeChains = new Map<string, Promise<number>>();

  const channel = (creationId: string): string => `build:${creationId}`;

  async function initLastSeq(creationId: string): Promise<number> {
    const cached = lastSeq.get(creationId);
    if (cached !== undefined) return cached;
    const seeded = Math.max(await readMaxBuildEventSeq(db, creationId), lastSeq.get(creationId) ?? 0);
    lastSeq.set(creationId, seeded);
    return seeded;
  }

  async function publishSerialized(creationId: string, event: BuildEvent): Promise<number> {
    // Scrub before it is written or fanned out: a reasoning/content delta can echo a value the
    // model saw, and a draft batch carries step prompt/config text.
    const safe = scrubRunValue(creationId, event);
    const phase = phaseForEvent(safe);
    const base = await initLastSeq(creationId);
    let seq = base + 1;
    let ts = Date.now();
    let written = await insertBuildEventRow(db, creationId, seq, ts, phase, safe.kind, safe);
    lastSeq.set(creationId, seq);
    if (!written) {
      // The cached counter lagged a durable row (a restarted process). Resync once and retry.
      seq = Math.max(await readMaxBuildEventSeq(db, creationId), lastSeq.get(creationId) ?? 0) + 1;
      ts = Date.now();
      written = await insertBuildEventRow(db, creationId, seq, ts, phase, safe.kind, safe);
      lastSeq.set(creationId, seq);
    }
    if (!written) return seq;

    // Keep `build_jobs.seq` truthful (P2-3): append owns the seq, so it records the high-water
    // mark here rather than leaving the column stuck at 0. Best-effort — a failed bookkeeping
    // write must not drop an event that is already durable.
    await setBuildJobSeq(db, creationId, seq).catch(() => undefined);

    emitter.emit(channel(creationId), { ...safe, seq, ts, creationId });
    return seq;
  }

  return {
    async append(creationId: string, event: BuildEvent): Promise<number> {
      const previous = writeChains.get(creationId) ?? Promise.resolve(0);
      const next = previous
        .catch(() => 0)
        .then(() => publishSerialized(creationId, event));
      writeChains.set(
        creationId,
        next.catch(() => 0),
      );
      return next;
    },

    async replayAfterSeq(creationId: string, afterSeq: number): Promise<BuildStreamEvent[]> {
      const rows = await readBuildEventsAfterSeq(db, creationId, afterSeq);
      return rows.map((row) => ({
        ...(row.payload as BuildEvent),
        seq: row.seq,
        ts: row.ts,
        creationId,
      }));
    },

    subscribe(
      creationId: string,
      onEvent: (event: BuildStreamEvent) => void,
    ): () => void {
      const listener = (event: BuildStreamEvent): void => onEvent(event);
      emitter.on(channel(creationId), listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        emitter.off(channel(creationId), listener);
      };
    },

    closeAll(): void {
      emitter.removeAllListeners();
      lastSeq.clear();
      writeChains.clear();
    },
  };
}
