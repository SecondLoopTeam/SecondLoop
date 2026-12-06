import { useCallback, useRef } from 'react';
import type { ApprovalDecision } from '@secondloop/core';

/**
 * What a decision carries from the panel to the shell.
 *
 * The server cannot infer the attempt, so it travels with the decision: a rejected node
 * reopens the same checkpoint on the next attempt, and a decision aimed at attempt 1 must
 * not be applied to attempt 2.
 */
export interface ApprovalSubmission {
  nodeId: string;
  attempt: number;
  decision: ApprovalDecision;
  idempotencyKey: string;
  selectedBranchNodeId?: string;
  revisionInstruction?: string;
}

/**
 * Idempotency keys for human decisions.
 *
 * A double-clicked Approve must not produce two decisions, and a retried request must
 * not either — so the key identifies *what* is being decided (run, node, attempt,
 * choice), not when the button was pressed. Every click on the same open checkpoint
 * reuses the key minted by the first one; once the attempt advances the checkpoint
 * scope changes and the cache is dropped, so a retried attempt never inherits the
 * previous attempt's keys.
 */

/** Identifies one open checkpoint: the thing a decision is about. */
export function checkpointScope(runId: string, nodeId: string, attempt: number): string {
  return [runId, nodeId, String(attempt)].join('|');
}

export type DecisionKeyFor = (
  decision: ApprovalDecision,
  selectedBranchNodeId?: string,
) => string;

export function useDecisionKeys(scope: string): DecisionKeyFor {
  const held = useRef<{ scope: string; keys: Map<string, string> }>({
    scope,
    keys: new Map(),
  });

  return useCallback(
    (decision: ApprovalDecision, selectedBranchNodeId?: string) => {
      if (held.current.scope !== scope) held.current = { scope, keys: new Map() };
      const cache = held.current.keys;
      const variant = `${decision}|${selectedBranchNodeId ?? ''}`;
      const existing = cache.get(variant);
      if (existing !== undefined) return existing;
      const key = crypto.randomUUID();
      cache.set(variant, key);
      return key;
    },
    [scope],
  );
}
