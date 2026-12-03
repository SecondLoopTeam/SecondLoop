import { useCallback, useMemo, useState } from 'react';
import type { ApprovalDecision, RunNodeView, RunView } from '@secondloop/core';
import { checkpointScope, useDecisionKeys } from './approval-key.js';
import { StreamProgress } from './StreamProgress.js';
import type { NodeStream } from './run-state.js';

/**
 * The persistent approval panel.
 *
 * It stays on screen whether or not a checkpoint is open, because the whole point of a
 * checkpoint is that the operator walks away and comes back. The decision is identified
 * by *what* is being decided, so a repeated click on the same open checkpoint carries
 * the same idempotency key and the server can drop the duplicate.
 */

export interface ApprovalSubmission {
  nodeId: string;
  /**
   * The attempt this decision answers.
   *
   * Sent in the request body because the server cannot infer it: a rejected node reopens
   * the same checkpoint on the next attempt, and a decision aimed at attempt 1 must not
   * be applied to attempt 2.
   */
  attempt: number;
  decision: ApprovalDecision;
  idempotencyKey: string;
  selectedBranchNodeId?: string;
  revisionInstruction?: string;
}

export interface ApprovalPanelProps {
  run: RunView | null;
  /** Node the operator has picked; the panel falls back to the first waiting node. */
  activeNodeId: string | null;
  streams: Readonly<Record<string, NodeStream>>;
  onSubmit(submission: ApprovalSubmission): void;
  onSelectNode?(nodeId: string): void;
  pending: boolean;
  error: string | null;
}

function isWaiting(node: RunNodeView): boolean {
  return node.awaitingApproval !== undefined || node.state === 'waiting_approval';
}

export function ApprovalPanel({
  run,
  activeNodeId,
  streams,
  onSubmit,
  onSelectNode,
  pending,
  error,
}: ApprovalPanelProps) {
  const waiting = useMemo(() => (run === null ? [] : run.nodes.filter(isWaiting)), [run]);
  const [revision, setRevision] = useState('');

  const focused = useMemo(() => {
    if (waiting.length === 0) return null;
    return waiting.find((node) => node.nodeId === activeNodeId) ?? waiting[0] ?? null;
  }, [waiting, activeNodeId]);

  const attempt = focused?.awaitingApproval?.attempt ?? focused?.attempt ?? 0;
  const base =
    run === null || focused === null ? '' : checkpointScope(run.runId, focused.nodeId, attempt);
  const keyFor = useDecisionKeys(base);

  const submit = useCallback(
    (decision: ApprovalDecision, selectedBranchNodeId?: string) => {
      if (focused === null) return;
      const instruction = revision.trim();
      onSubmit({
        nodeId: focused.nodeId,
        attempt,
        decision,
        idempotencyKey: keyFor(decision, selectedBranchNodeId),
        ...(selectedBranchNodeId === undefined ? {} : { selectedBranchNodeId }),
        ...(decision === 'reject' && instruction.length > 0
          ? { revisionInstruction: instruction }
          : {}),
      });
    },
    [attempt, focused, keyFor, onSubmit, revision],
  );

  return (
    <section className="slc-panel slc-approval" aria-label="Approval">
      <header className="slc-panel__head">
        <h2>Approval</h2>
        <span className="slc-panel__meta">
          {waiting.length === 0 ? 'idle' : `${String(waiting.length)} waiting`}
        </span>
      </header>

      {run === null ? <p className="slc-empty">Start a run to review checkpoints.</p> : null}

      {run !== null && waiting.length === 0 ? (
        <p className="slc-empty">No checkpoint is waiting on this run.</p>
      ) : null}

      {waiting.length > 1 ? (
        <div className="slc-approval__tabs">
          {waiting.map((node) => (
            <button
              key={node.nodeId}
              type="button"
              className={node.nodeId === focused?.nodeId ? 'is-active' : undefined}
              onClick={() => onSelectNode?.(node.nodeId)}
            >
              {node.nodeId}
            </button>
          ))}
        </div>
      ) : null}

      {focused === null ? null : (
        <div className="slc-approval__body">
          <p className="slc-approval__node">
            <strong>{focused.nodeId}</strong>
            <span>attempt {String(attempt)}</span>
          </p>

          <StreamProgress stream={streams[focused.nodeId]} maxLines={6} />

          {focused.artifact === undefined ? null : (
            <p className="slc-approval__artifact">
              {focused.artifact.type}: {focused.artifact.summary}
            </p>
          )}

          {(focused.awaitingApproval?.branchCandidates.length ?? 0) > 0 ? (
            <div className="slc-approval__branches">
              <h3>Choose a branch</h3>
              {focused.awaitingApproval?.branchCandidates.map((candidate) => (
                <button
                  key={candidate}
                  type="button"
                  disabled={pending}
                  onClick={() => submit('branch_select', candidate)}
                >
                  {candidate}
                </button>
              ))}
            </div>
          ) : null}

          <label className="slc-approval__revision">
            <span>Revision instruction (sent with a rejection)</span>
            <textarea
              value={revision}
              onChange={(event) => setRevision(event.target.value)}
              rows={3}
              placeholder="What should the next attempt change?"
            />
          </label>

          <div className="slc-approval__actions">
            <button type="button" disabled={pending} onClick={() => submit('approve')}>
              Approve
            </button>
            <button
              type="button"
              className="slc-approval__reject"
              disabled={pending}
              onClick={() => submit('reject')}
            >
              Reject &amp; retry
            </button>
          </div>

          {error === null ? null : <p className="slc-approval__error">{error}</p>}
        </div>
      )}
    </section>
  );
}
