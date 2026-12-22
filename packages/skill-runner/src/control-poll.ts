import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { StepControlCommand, StallReport } from '@secondloop/core';

/**
 * The step-internal control channel (Issue #23 WP2).
 *
 * One short poll, two directions:
 *
 * - the container **pulls** typed commands (`steer | pause | resume | stop | hint`) the
 *   operator/control plane queued for this step, and
 * - the container **pushes** a suspected-stall report, which the control plane turns into a
 *   `checkpoint_waiting` (kind `stalled`) and a decision.
 *
 * The poll direction is deliberate: a container cannot hold an inbound socket open across a
 * control-plane restart, and a push would need a per-job queue. Two rules make it safe to
 * call inside the agent loop:
 *
 * - a command is yielded once (deduped by its server-assigned `id`), so a re-poll cannot
 *   re-apply a pause/stop; and
 * - a transport failure yields nothing (poll) so a flaky control plane never kills a run.
 *   `reportStall` instead throws, because the harness needs to know its report did not land
 *   and fall back to a local hard stop.
 */

export interface ControlPollerOptions {
  /** E.g. `http://control.test/api/internal/control`. */
  controlUrl: string;
  /** Where to POST a stall report; defaults to the control URL's `/internal/stall` sibling. */
  stallUrl?: string;
  /** Where to report a harness-side pause; defaults to `/internal/control/paused`. */
  pausedUrl?: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** Per-request timeout for a poll, so one hung connection cannot stall the loop. */
  pollTimeoutMs?: number;
}

/** Default per-request timeout for a control poll (a hung fetch must not park forever). */
export const DEFAULT_CONTROL_POLL_TIMEOUT_MS = 10_000;

/**
 * What the harness holds to talk to the control plane. `createControlPoller` returns this;
 * tests pass a fake to exercise the pause/resume/stop boundaries without HTTP.
 */
export interface PausedReportResult {
  mode?: 'stalled' | 'operator_takeover';
  checkpointId?: string;
}

export interface ControlPoller {
  /** Commands not yet handed to the harness. Empty when there are none. */
  pollCommands(): Promise<StepControlCommand[]>;
  /** Report a suspected stall and let the control plane open the decision checkpoint. */
  reportStall(report: StallReport): Promise<void>;
  /**
   * Report that the harness itself parked on a `pause` command (Issue #23 P0-1).
   *
   * The control plane answers with what mode the pause is in: `operator_takeover` (a human
   * takeover owns the wait — no 10-minute local kill) or `stalled` (the container is only
   * parked for an already-open stall decision). Optional so hand-built test pollers that
   * never exercise the pause boundary stay valid.
   */
  reportPaused?(params?: { currentUrl?: string }): Promise<PausedReportResult | void>;
}

interface ControlResponse {
  instructions?: unknown;
  commands?: unknown;
}

function deriveStallUrl(controlUrl: string): string {
  return controlUrl.replace(/\/internal\/control(\?.*)?$/u, '/internal/stall');
}

function derivePausedUrl(controlUrl: string): string {
  return controlUrl.replace(/\/internal\/control(\?.*)?$/u, '/internal/control/paused');
}

/** Stable id for a legacy steering instruction that the server did not tag with one. */
function instructionId(instruction: string): string {
  let hash = 0;
  for (let i = 0; i < instruction.length; i += 1) {
    hash = (hash * 31 + instruction.charCodeAt(i)) | 0;
  }
  return `steer:${String(hash)}:${instruction.slice(0, 32)}`;
}

function normalizeCommand(raw: unknown): StepControlCommand | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const kind = record['kind'];
  const id = typeof record['id'] === 'string' && record['id'] !== '' ? record['id'] : undefined;
  switch (kind) {
    case 'steer':
    case 'hint': {
      const instruction = record['instruction'];
      if (typeof instruction !== 'string' || instruction === '') return null;
      return { id: id ?? instructionId(`${kind}:${instruction}`), kind, instruction };
    }
    case 'pause':
    case 'resume':
      return { id: id ?? instructionId(kind), kind };
    case 'stop': {
      const reason = typeof record['reason'] === 'string' ? record['reason'] : undefined;
      return { id: id ?? instructionId('stop'), kind, ...(reason === undefined ? {} : { reason }) };
    }
    default:
      return null;
  }
}

export function createControlPoller(options: ControlPollerOptions): ControlPoller {
  const fetchImpl = options.fetchImpl ?? fetch;
  const stallUrl = options.stallUrl ?? deriveStallUrl(options.controlUrl);
  const pausedUrl = options.pausedUrl ?? derivePausedUrl(options.controlUrl);
  const requestedTimeout = options.pollTimeoutMs;
  const pollTimeoutMs =
    typeof requestedTimeout === 'number' &&
    Number.isFinite(requestedTimeout) &&
    requestedTimeout > 0
      ? Math.floor(requestedTimeout)
      : DEFAULT_CONTROL_POLL_TIMEOUT_MS;
  const delivered = new Set<string>();

  return {
    async pollCommands(): Promise<StepControlCommand[]> {
      let response: Response;
      try {
        response = await fetchImpl(options.controlUrl, {
          method: 'GET',
          headers: { authorization: `Bearer ${options.token}` },
          signal: AbortSignal.timeout(pollTimeoutMs),
        });
      } catch {
        return [];
      }
      if (!response.ok) return [];

      let body: ControlResponse;
      try {
        body = (await response.json()) as ControlResponse;
      } catch {
        return [];
      }

      const fresh: StepControlCommand[] = [];
      const commands = Array.isArray(body.commands) ? body.commands : [];
      for (const raw of commands) {
        const command = normalizeCommand(raw);
        if (command === null) continue;
        if (delivered.has(command.id)) continue;
        delivered.add(command.id);
        fresh.push(command);
      }
      // Legacy steering queue (drained server-side). Wrapped so the harness handles one
      // command shape regardless of which queue the instruction arrived on.
      const instructions = Array.isArray(body.instructions) ? body.instructions : [];
      for (const entry of instructions) {
        if (typeof entry !== 'string' || entry === '') continue;
        const id = instructionId(entry);
        if (delivered.has(id)) continue;
        delivered.add(id);
        fresh.push({ id, kind: 'steer', instruction: entry });
      }
      return fresh;
    },

    async reportStall(report: StallReport): Promise<void> {
      const response = await fetchImpl(stallUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(pollTimeoutMs),
      });
      if (!response.ok) {
        throw new Error(`stall report rejected: HTTP ${String(response.status)}`);
      }
    },

    async reportPaused(params?: { currentUrl?: string }): Promise<PausedReportResult> {
      const response = await fetchImpl(pausedUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(params ?? {}),
        signal: AbortSignal.timeout(pollTimeoutMs),
      });
      if (!response.ok) {
        throw new Error(`paused report rejected: HTTP ${String(response.status)}`);
      }
      try {
        const body = (await response.json()) as PausedReportResult;
        return body !== null && typeof body === 'object' ? body : {};
      } catch {
        return {};
      }
    },
  };
}

/**
 * A tool the agent can call to check for steering without ending its turn.
 *
 * Only `steer`/`hint` are surfaced as text the model should act on; `pause`/`resume`/`stop`
 * are handled at the harness's tool boundary, never as a tool result the model must parse.
 * The poller dedups, so calling this repeatedly never re-applies a command.
 */
export function createCheckControlTool(poller: ControlPoller): AgentTool {
  return {
    name: 'check_control',
    label: 'Check for operator instructions',
    description:
      'Ask whether the operator has added or changed anything. Call it before each substantial step. Returns an empty result when nothing is pending.',
    parameters: { type: 'object', properties: {}, additionalProperties: false } as never,
    execute: async () => {
      const commands = await poller.pollCommands();
      const instructions = commands
        .filter((command): command is Extract<StepControlCommand, { kind: 'steer' | 'hint' }> =>
          command.kind === 'steer' || command.kind === 'hint',
        )
        .map((command) => command.instruction);
      if (instructions.length === 0) {
        return { content: [{ type: 'text', text: 'No new instructions.' }], details: undefined };
      }
      return {
        content: [
          {
            type: 'text',
            text: [
              'The operator added these instructions. Apply all of them to the work in progress:',
              ...instructions.map((entry) => `- ${entry}`),
            ].join('\n'),
          },
        ],
        details: { instructions },
      };
    },
  };
}
