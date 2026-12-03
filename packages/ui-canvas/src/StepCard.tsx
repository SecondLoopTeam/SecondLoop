import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useCallback, useState } from 'react';
import { useCanvasRuntime } from './canvas-context.js';
import type { StepFlowNode } from './graph-to-flow.js';
import { formatCost, formatDuration } from './run-state.js';
import { SOURCE_LABEL, sourceOf } from './skill-variant.js';
import { StreamProgress } from './StreamProgress.js';

/**
 * A step, drawn as a compact action card.
 *
 * Deliberately smaller than an artifact card: the artifact is the thing being judged, the
 * step is the thing that made it. What it carries is what an operator needs while a run is
 * in flight — progress, tool calls, cost, the reason it failed — plus the two runtime
 * levers (soft steer, hard abort) and the two design-time doors (config drawer, agent).
 *
 * `executionTier` is read-only here. It is derived from the step's source, so offering a
 * control for it would offer an edit the server would refuse.
 */

const STATE_LABEL: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  waiting_approval: 'Waiting',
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

export function StepCard(props: NodeProps<StepFlowNode>) {
  const { id, data } = props;
  const runtime = useCanvasRuntime();
  const { lod, runtimes, streams } = runtime;
  const node = runtimes[id];
  const stream = streams[id];
  const [steering, setSteering] = useState(false);
  const [instruction, setInstruction] = useState('');

  const state = node?.state ?? 'queued';
  const status = statusOf(state);
  const source = sourceOf(data.kind, data.variantBase !== undefined);
  const usage = stream?.usage;

  const submitSteer = useCallback(() => {
    const text = instruction.trim();
    if (text.length === 0) return;
    runtime.onSteer(id, text);
    setInstruction('');
    setSteering(false);
  }, [id, instruction, runtime]);

  const classes = [
    'slc-card',
    'slc-card--step',
    `slc-card--${lod}`,
    `slc-card--${status}`,
    `slc-card--type-${data.typeState}`,
    data.ghost ? 'slc-card--ghost' : '',
  ]
    .filter((name) => name.length > 0)
    .join(' ');

  return (
    <article
      className={classes}
      data-node-id={id}
      data-node-kind="step"
      data-lod={lod}
      data-type-state={data.typeState}
      aria-label={`${data.label} — ${data.executionTier} step, ${STATE_LABEL[state] ?? state}`}
    >
      <Handle type="target" position={Position.Left} className="slc-handle slc-handle--in" />
      <Handle type="source" position={Position.Right} className="slc-handle slc-handle--out" />

      <header className="slc-card__head">
        <span className={`slc-light slc-light--${status}`} aria-hidden="true" />
        <span className="slc-card__title" title={data.label}>
          {data.label}
        </span>
        <span
          className={`slc-badge slc-badge--source-${source}`}
          title={data.variantBase === undefined ? undefined : `Forked from ${data.variantBase}`}
        >
          {SOURCE_LABEL[source]}
        </span>
      </header>

      <p className="slc-card__subhead">
        <span className="slc-card__tier" title="Derived from the step's source; not editable here">
          {data.executionTier}
        </span>
        {data.skillId === undefined ? null : (
          <span className="slc-card__skill" title={data.skillId}>
            {data.skillId}
          </span>
        )}
        {data.transformOp === undefined ? null : (
          <span className="slc-card__skill">{data.transformOp}</span>
        )}
        <span className="slc-card__state">{STATE_LABEL[state] ?? state}</span>
      </p>

      {lod === 'overview' ? null : <StreamProgress stream={stream} compact={lod === 'standard'} />}

      {lod === 'overview' ? null : usage === undefined ? null : (
        <p className="slc-card__usage">
          {usage.durationMs === undefined ? null : <span>{formatDuration(usage.durationMs)}</span>}
          {usage.estimatedCostUsdMicros === undefined ? null : (
            <span>{formatCost(usage.estimatedCostUsdMicros)}</span>
          )}
          {usage.tokens === undefined ? null : <span>{usage.tokens.toLocaleString()} tok</span>}
        </p>
      )}

      {node?.error === undefined ? null : <p className="slc-card__error">{node.error}</p>}
      {node?.skipReason === undefined ? null : (
        <p className="slc-card__skip">Skipped: {node.skipReason}</p>
      )}

      {lod === 'overview' ? null : (
        <footer className="slc-card__actions nodrag nopan">
          <button type="button" onClick={() => runtime.onOpenConfig(id)} title="Edit this step's config">
            Configure
          </button>
          <button type="button" onClick={() => runtime.onOpenAgent(id)} title="Edit this step with the agent">
            Agent
          </button>
          <button type="button" onClick={() => setSteering((open) => !open)} title="Soft steer: keep the work, change the direction">
            Steer
          </button>
          <button
            type="button"
            className="slc-card__danger"
            onClick={() => runtime.onAbort(id)}
            title="Hard abort: stop this step now"
          >
            Abort
          </button>
          {lod === 'detail' ? (
            <button type="button" onClick={() => runtime.onOpenTrace(id)}>
              Trace
            </button>
          ) : null}
        </footer>
      )}

      {lod !== 'overview' && steering ? (
        <form
          className="slc-card__steer nodrag nopan"
          onSubmit={(event) => {
            event.preventDefault();
            submitSteer();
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
