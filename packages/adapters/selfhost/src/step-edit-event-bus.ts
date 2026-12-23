import { EventEmitter } from 'node:events';
import type {
  AgentTaskEventBus,
  StepEditEvent,
  StepEditEventKind,
  StepEditPhase,
  StepEditStreamEvent,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import {
  insertStepEditEventRow,
  readMaxStepEditEventSeq,
  readStepEditEventsAfterSeq,
} from '@secondloop/db';
import { scrubRunValue } from './secret-registry.js';

/**
 * Postgres `AgentTaskEventBus` for Agent single-step edit tasks (Issue #82 WP1).
 *
 * Same replay-then-subscribe shape as the #35 build event bus, but on its own `step_edit_events`
 * table (`(task_id, seq)` primary key) so a single-step edit's phase stream never collides with a
 * build job or a live run. `append` serializes per `taskId` so concurrent emitters can never mint
 * the same `(task_id, seq)`; `replayAfterSeq` powers SSE reconnection dedupe.
 *
 * Every event is scrubbed (against the task's registered secrets + credential patterns) before it
 * is written or fanned out, so a reasoning/content delta or draft batch never persists plaintext.
 */

export interface SelfhostStepEditEventBus extends AgentTaskEventBus {
  /** Drop every live subscriber; used on shutdown and between tests. */
  closeAll(): void;
}

export interface SelfhostStepEditEventBusOptions {
  db: RepositoryDb;
}

export function createSelfhostStepEditEventBus(
  options: SelfhostStepEditEventBusOptions,
): SelfhostStepEditEventBus {
  const { db } = options;
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  // Highest seq handed out per taskId, seeded once from the log (never rolled back).
  const lastSeq = new Map<string, number>();
  // One promise chain per taskId serializes allocation + publish.
  const writeChains = new Map<string, Promise<number>>();

  const channel = (taskId: string): string => `step-edit:${taskId}`;

  async function initLastSeq(taskId: string): Promise<number> {
    const cached = lastSeq.get(taskId);
    if (cached !== undefined) return cached;
    const seeded = Math.max(await readMaxStepEditEventSeq(db, taskId), lastSeq.get(taskId) ?? 0);
    lastSeq.set(taskId, seeded);
    return seeded;
  }

  async function publishSerialized(taskId: string, event: StepEditEvent): Promise<number> {
    // Scrub before it is written or fanned out: a reasoning/content delta can echo a value the
    // model saw, and a draft batch carries step prompt/config text.
    const safe = scrubRunValue(taskId, event) as StepEditEvent;
    const base = await initLastSeq(taskId);
    let seq = base + 1;
    let ts = Date.now();
    let written = await insertStepEditEventRow(db, taskId, seq, ts, safe.kind, safe.phase, safe.payload);
    lastSeq.set(taskId, seq);
    if (!written) {
      // The cached counter lagged a durable row (a restarted process). Resync once and retry.
      seq = Math.max(await readMaxStepEditEventSeq(db, taskId), lastSeq.get(taskId) ?? 0) + 1;
      ts = Date.now();
      written = await insertStepEditEventRow(db, taskId, seq, ts, safe.kind, safe.phase, safe.payload);
      lastSeq.set(taskId, seq);
    }
    if (!written) return seq;

    emitter.emit(channel(taskId), {
      seq,
      ts,
      taskId,
      kind: safe.kind,
      phase: safe.phase,
      payload: safe.payload,
    });
    return seq;
  }

  return {
    async append(taskId: string, event: StepEditEvent): Promise<number> {
      const previous = writeChains.get(taskId) ?? Promise.resolve(0);
      const next = previous.catch(() => 0).then(() => publishSerialized(taskId, event));
      writeChains.set(
        taskId,
        next.catch(() => 0),
      );
      return next;
    },

    async replayAfterSeq(taskId: string, afterSeq: number): Promise<StepEditStreamEvent[]> {
      const rows = await readStepEditEventsAfterSeq(db, taskId, afterSeq);
      return rows.map((row) => ({
        seq: row.seq,
        ts: row.ts,
        taskId,
        kind: row.kind as StepEditEventKind,
        phase: row.phase as StepEditPhase,
        payload: row.payload,
      }));
    },

    subscribe(taskId: string, onEvent: (event: StepEditStreamEvent) => void): () => void {
      const listener = (event: StepEditStreamEvent): void => onEvent(event);
      emitter.on(channel(taskId), listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        emitter.off(channel(taskId), listener);
      };
    },

    closeAll(): void {
      emitter.removeAllListeners();
      lastSeq.clear();
      writeChains.clear();
    },
  };
}
