import type { GraphMutation } from './mutation.js';

/**
 * The coarse phase the whole build job is in.
 *
 * Deliberately independent of `CanvasStreamEventKind`: a build job is a first-class,
 * persisted, resumable task (Issue #35 2B), not a live `run`. Reusing the run's node-level
 * event kinds would tempt the canvas UI to read `node_*` events that this stream never emits.
 *
 * `loading_capabilities` -> `drafting` -> `validating` -> (`repairing`)* -> `finalizing`
 * -> `done`; a paused/stopped/failed job stops wherever it was.
 */
export type BuildPhase =
  | 'loading_capabilities'
  | 'drafting'
  | 'validating'
  | 'repairing'
  | 'finalizing'
  | 'done';

/**
 * One streamed fact about a build job (Issue #35 §1.4).
 *
 * Every variant is honest: real phases, real capability counts, real reasoning/content
 * deltas, real validation/repair rounds. There is intentionally no percentage or ETA
 * variant — the UI derives only elapsed time and received-character counts.
 *
 * Payloads that leave the process (persisted to `build_events`, replayed to the browser)
 * are already desensitized by the emitter; this contract does not restate that rule.
 */
export type BuildEvent =
  | { kind: 'stage'; phase: BuildPhase; status: 'started' | 'done' | 'error'; detail?: string; durationMs?: number }
  | { kind: 'ability_loaded'; skillCount: number; accountCount: number; durationMs: number }
  | { kind: 'round_started'; round: number }
  | { kind: 'reasoning_delta'; text: string }
  | { kind: 'content_delta'; chars: number }
  | { kind: 'heartbeat'; elapsedMs: number; contentChars: number; reasoningChars: number; idleMs: number }
  | { kind: 'draft_ready'; mutations: GraphMutation[]; round: number }
  | { kind: 'validation'; round: number; ok: boolean; conflicts: string[]; reason?: string }
  | { kind: 'repair_round'; round: number; reason: string }
  | { kind: 'applied'; graphId: string; stepCount: number; edgeCount: number }
  | { kind: 'settled'; graphId: string; stepCount: number; edgeCount: number; repairRounds: number; durationMs: number }
  | { kind: 'paused'; round: number; reasonType: 'duplicate' | 'max_rounds'; reason: string }
  | { kind: 'stopped' }
  | { kind: 'failed'; message: string; code?: string };

/**
 * A {@link BuildEvent} as it travels over SSE and is stored in `build_events`.
 *
 * The envelope carries the monotonic `seq` (per `creationId`) that `afterSeq` reconnection
 * dedupes on, the wall-clock `ts`, and the owning `creationId`. Flattened onto the event so
 * consumers can `switch (event.kind)` directly without unwrapping a nested field.
 */
export type BuildStreamEvent = BuildEvent & {
  seq: number;
  ts: number;
  creationId: string;
};
