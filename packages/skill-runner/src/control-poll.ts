import type { AgentTool } from '@earendil-works/pi-agent-core';

/**
 * Soft steering: the sandbox asks the control plane whether the operator has said
 * anything new, and folds the answer into the next model turn.
 *
 * The polling direction is deliberate. A container cannot hold an inbound socket open
 * through the control plane's restarts, and a push would need a queue per job; a short
 * poll is the smallest thing that survives both.
 *
 * Two rules make it safe to call in the agent loop:
 *
 * - An instruction is yielded once. The server may keep returning a pending instruction
 *   until it is acknowledged, so the poller remembers what it has already handed over.
 * - A transport failure yields nothing instead of throwing. Losing a steer costs the
 *   operator a re-run; letting the steering channel kill the run costs the whole run.
 */

export interface ControlPollerOptions {
  controlUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export interface ControlPoller {
  /** Instructions not yet handed to the agent. Empty when there are none. */
  poll(): Promise<string[]>;
}

interface ControlResponse {
  instructions?: unknown;
}

export function createControlPoller(options: ControlPollerOptions): ControlPoller {
  const fetchImpl = options.fetchImpl ?? fetch;
  const delivered = new Set<string>();

  return {
    async poll(): Promise<string[]> {
      let response: Response;
      try {
        response = await fetchImpl(options.controlUrl, {
          method: 'GET',
          headers: { authorization: `Bearer ${options.token}` },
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

      const instructions = Array.isArray(body.instructions) ? body.instructions : [];
      const fresh: string[] = [];
      for (const entry of instructions) {
        if (typeof entry !== 'string' || entry === '') continue;
        if (delivered.has(entry)) continue;
        delivered.add(entry);
        fresh.push(entry);
      }
      return fresh;
    },
  };
}

/**
 * A tool the agent can call to check for steering without ending its turn.
 *
 * Without this the agent would only notice a correction between turns, which for a long
 * single turn is the same as never noticing it.
 */
export function createCheckControlTool(poller: ControlPoller): AgentTool {
  return {
    name: 'check_control',
    label: 'Check for operator instructions',
    description:
      'Ask whether the operator has added or changed anything. Call it before each substantial step. Returns an empty result when nothing is pending.',
    parameters: { type: 'object', properties: {}, additionalProperties: false } as never,
    execute: async () => {
      const instructions = await poller.poll();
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
