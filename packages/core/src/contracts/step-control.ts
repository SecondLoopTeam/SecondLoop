/**
 * The step-internal control protocol (Issue #23 WP2).
 *
 * A running Skill container has one bidirectional channel to the control plane: it polls
 * `/internal/control` for typed commands and it can report a suspected stall on that same
 * channel. The command set is deliberately small and closed — a queue of typed directives,
 * not free text — so the harness can hold a hard boundary (block / terminate) at the tool
 * seam and WP4 can reuse the exact same channel for operator takeover.
 *
 * This lives in `@secondloop/core` so both sides agree on the wire shape byte for byte: the
 * container harness type-imports it (erased at build time, so no runtime dependency), and the
 * self-host server imports it as a normal value/type.
 */

import type { BrowserCheckpointKind } from './browser.js';

/**
 * One directive from the control plane to a running step.
 *
 * `steer` and `hint` both inject an operator instruction into the next model turn; `steer` is
 * the ordinary "nudge while it works", `hint` is the resume payload of a stall decision.
 * `pause` parks the loop until a matching `resume`/`stop`; `resume` releases it; `stop`
 * terminates the run. `id` is assigned by the server so a re-poll cannot re-deliver one.
 */
export type StepControlCommand =
  | { id: string; kind: 'steer'; instruction: string }
  | { id: string; kind: 'hint'; instruction: string }
  | { id: string; kind: 'pause' }
  | { id: string; kind: 'resume' }
  | { id: string; kind: 'stop'; reason?: string };

/** The command kinds a container may receive. */
export type StepControlCommandKind = StepControlCommand['kind'];

/**
 * Checkpoint kinds a *step* (not the browser gateway) can park on.
 *
 * `stalled` is WP2: the result-state guard saw repeated no-progress and paused for a human
 * decision. `operator_takeover` is reserved for WP4's full takeover flow and reuses the same
 * pause/resume channel.
 */
export type StepCheckpointKind = 'stalled' | 'operator_takeover';

/**
 * Every checkpoint kind a pending-approval surface can show: the browser intervention kinds
 * (`BrowserCheckpointKind`) plus the step-level `stalled` / `operator_takeover` kinds.
 *
 * Kept distinct from `BrowserCheckpointKind` so browser-specific branches stay exhaustive and
 * a step checkpoint never gets projected through browser-only fields.
 */
export type PendingCheckpointKind = BrowserCheckpointKind | StepCheckpointKind;

/**
 * What a stall report carries to the control plane.
 *
 * `stallReason` is a Chinese operator-facing summary; `recentActions` is a bounded tail of
 * what the step was doing; `currentUrl`/`browserSessionId` locate the page the operator would
 * take over. The control plane enriches this with the run location from the job token — the
 * container is not trusted to assert `runId`/`nodeId`.
 */
export interface StallReport {
  stallReason: string;
  recentActions: string[];
  currentUrl?: string;
  browserSessionId?: string;
}

/** The three decisions an operator can make on a `stalled` checkpoint. */
export type StallDecision = 'continue' | 'takeover' | 'stop';
