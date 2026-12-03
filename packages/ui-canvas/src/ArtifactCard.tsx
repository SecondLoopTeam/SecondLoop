import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useCallback, useState } from 'react';
import type { ApprovalDecision } from '@secondloop/core';
import { checkpointScope, useDecisionKeys } from './approval-key.js';
import { useCanvasRuntime } from './canvas-context.js';
import type { FlowNode } from './graph-to-flow.js';
import { StreamProgress } from './StreamProgress.js';

/**
 * One skill execution, drawn at one of three zoom tiers.
 *
 * The tier is the only difference between the three branches below, and each tier
 * answers a different question: *what is this?* (overview), *what did it produce and
 * what can I do about it?* (standard), *why did it produce that?* (detail).
 */

const STATE_LABEL: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  waiting_approval: 'Waiting for approval',
  succeeded: 'Succeeded',
  failed: 'Failed',
  aborted: 'Aborted',
  skipped: 'Skipped',
};

function statusOf(state: string): 'idle' | 'busy' | 'waiting' | 'ok' | 'bad' {
  switch (state) {
    case 'running':
      return 'busy';
    case 'waiting_approval':
      return 'waiting';
    case 'succeeded':
      return 'ok';
    case 'failed':
    case 'aborted':
      return 'bad';
    default:
      return 'idle';
  }
}

function firstLine(text: string, limit: number): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

export function ArtifactCard({ id, data }: NodeProps<FlowNode>) {
  const { runId, lod, runtimes, streams, onRerun, onAbort, onSteer, onDecision, onOpenTrace } =
    useCanvasRuntime();
  const runtime = runtimes[id];
  const stream = streams[id];
  const [steering, setSteering] = useState(false);
  const [instruction, setInstruction] = useState('');

  const state = runtime?.state ?? 'queued';
  const status = statusOf(state);
  const attempt = runtime?.attempt ?? 0;
  const artifact = runtime?.artifact;
  const summary = artifact?.summary ?? stream?.text ?? '';
  const branchCandidates = runtime?.branchCandidates ?? [];
  const isWaiting = runtime?.awaitingApproval === true || state === 'waiting_approval';

  const keyFor = useDecisionKeys(checkpointScope(runId ?? '', id, attempt));

  const decide = useCallback(
    (decision: ApprovalDecision, selectedBranchNodeId?: string) => {
      onDecision(id, decision, {
        idempotencyKey: keyFor(decision, selectedBranchNodeId),
        ...(selectedBranchNodeId === undefined ? {} : { selectedBranchNodeId }),
      });
    },
    [id, keyFor, onDecision],
  );

  return (
    <article
      className={`slc-card slc-card--${lod} slc-card--${status}`}
      data-node-id={id}
      data-lod={lod}
      aria-label={`${data.skillId} ${STATE_LABEL[state] ?? state}`}
    >
      <Handle type="target" position={Position.Left} className="slc-handle" />
      <Handle type="source" position={Position.Right} className="slc-handle" />

      <header className="slc-card__head">
        <span className={`slc-light slc-light--${status}`} aria-hidden="true" />
        <span className="slc-card__skill" title={data.skillId}>
          {data.skillId}
        </span>
        {lod === 'overview' ? null : (
          <span className="slc-card__tier" title={data.executionTier}>
            {data.executionTier}
          </span>
        )}
        {data.checkpointAfter ? (
          <span className="slc-card__badge" title="Checkpoint after this node">
            CP
          </span>
        ) : null}
        {data.entry ? (
          <span className="slc-card__badge slc-card__badge--entry" title="Entry node">
            IN
          </span>
        ) : null}
      </header>

      <p className="slc-card__state">{STATE_LABEL[state] ?? state}</p>

      {artifact?.type === 'image' && runtime?.artifactUrl !== undefined ? (
        <img className="slc-card__thumb" src={runtime.artifactUrl} alt={artifact.summary} />
      ) : lod === 'overview' && summary.length > 0 ? (
        <p className="slc-card__thumb-text">{firstLine(summary, 80)}</p>
      ) : null}

      {lod === 'overview' ? null : (
        <p className="slc-card__summary">{firstLine(summary, lod === 'detail' ? 400 : 160)}</p>
      )}

      {lod === 'overview' ? null : <StreamProgress stream={stream} compact={lod === 'standard'} />}

      {runtime?.error !== undefined ? <p className="slc-card__error">{runtime.error}</p> : null}
      {runtime?.skipReason !== undefined ? (
        <p className="slc-card__skip">Skipped: {runtime.skipReason}</p>
      ) : null}

      {lod === 'detail' ? (
        <dl className="slc-card__meta">
          <div>
            <dt>Attempt</dt>
            <dd>{attempt}</dd>
          </div>
          <div>
            <dt>inputHash</dt>
            <dd title={artifact?.inputHash ?? 'not computed yet'}>
              {artifact === undefined ? '—' : artifact.inputHash.slice(0, 12)}
            </dd>
          </div>
          <div>
            <dt>Version</dt>
            <dd>{data.skillVersion}</dd>
          </div>
          <div>
            <dt>Artifact</dt>
            <dd>{artifact === undefined ? '—' : `${artifact.type} · ${artifact.sizeBytes} B`}</dd>
          </div>
        </dl>
      ) : null}

      {lod === 'overview' ? null : (
        <footer className="slc-card__actions nodrag nopan">
          <button type="button" onClick={() => onRerun(id)} title="Re-run this node and its downstream">
            Rerun
          </button>
          <button
            type="button"
            className="slc-card__danger"
            onClick={() => onAbort(id)}
            title="Hard abort: stop this node now"
          >
            Abort
          </button>
          <button type="button" onClick={() => setSteering((open) => !open)} title="Soft steer">
            Steer
          </button>
          {isWaiting ? (
            <>
              <button type="button" className="slc-card__approve" onClick={() => decide('approve')}>
                Approve
              </button>
              <button type="button" onClick={() => decide('reject')}>
                Reject
              </button>
            </>
          ) : null}
          {lod === 'detail' ? (
            <button type="button" onClick={() => onOpenTrace(id)}>
              Trace
            </button>
          ) : null}
        </footer>
      )}

      {lod !== 'overview' && isWaiting && branchCandidates.length > 0 ? (
        <div className="slc-card__branches nodrag nopan">
          <span className="slc-card__branches-label">Pick a branch</span>
          {branchCandidates.map((candidate) => (
            <button key={candidate} type="button" onClick={() => decide('branch_select', candidate)}>
              {candidate}
            </button>
          ))}
        </div>
      ) : null}

      {lod !== 'overview' && steering ? (
        <form
          className="slc-card__steer nodrag nopan"
          onSubmit={(event) => {
            event.preventDefault();
            const text = instruction.trim();
            if (text.length === 0) return;
            onSteer(id, text);
            setInstruction('');
            setSteering(false);
          }}
        >
          <input
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            placeholder="Soft steer instruction"
            aria-label="Soft steer instruction"
          />
          <button type="submit">Send</button>
        </form>
      ) : null}
    </article>
  );
}
