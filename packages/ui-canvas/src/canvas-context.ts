import { createContext, useContext } from 'react';
import type { ApprovalDecision } from '@secondloop/core';
import type { LodTier } from './lod.js';
import type { NodeRuntime, NodeStream } from './run-state.js';

/**
 * The canvas supplies per-node runtime state to cards through context rather than
 * through `node.data`.
 *
 * React Flow memoises nodes by data identity, so folding a live stream into `data`
 * would rebuild every node on every delta. Context lets one card re-render while the
 * rest of the graph stays untouched, and it keeps `node.data` limited to what came out
 * of the saved graph.
 */

export interface DecisionOptions {
  /**
   * Minted by the card that produced the decision. Required, not optional: a decision
   * without one is indistinguishable from a new decision when the request is retried.
   */
  idempotencyKey: string;
  revisionInstruction?: string;
  selectedBranchNodeId?: string;
}

export interface CanvasActions {
  onRerun(nodeId: string): void;
  onAbort(nodeId: string): void;
  onSteer(nodeId: string, instruction: string): void;
  onDecision(nodeId: string, decision: ApprovalDecision, options: DecisionOptions): void;
  onOpenTrace(nodeId: string): void;
}

export interface CanvasRuntimeValue extends CanvasActions {
  /** Which run the runtime state belongs to; part of a decision's identity. */
  runId: string | null;
  lod: LodTier;
  runtimes: Readonly<Record<string, NodeRuntime>>;
  streams: Readonly<Record<string, NodeStream>>;
}

export const CanvasRuntimeContext = createContext<CanvasRuntimeValue | null>(null);

export function useCanvasRuntime(): CanvasRuntimeValue {
  const value = useContext(CanvasRuntimeContext);
  if (value === null) {
    throw new Error('canvas components must be rendered inside <CanvasRuntimeContext.Provider>');
  }
  return value;
}
