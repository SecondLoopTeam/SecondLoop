import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useCallback, useState } from 'react';
import { useCanvasRuntime } from './canvas-context.js';
import type { StepFlowNode } from './graph-to-flow.js';
import { describeSkipReason, formatCost, formatDuration } from './run-state.js';
import { SOURCE_LABEL, sourceOf } from './skill-variant.js';
import { StreamProgress } from './StreamProgress.js';
import { describeRunError } from './error-text.js';

/**
 * A step, drawn as a compact action card.
 *
 * Deliberately a different *shape* from an artifact card, not just a different colour: a
 * grey badge with an 8px radius against the artifact's white 4px sheet. That is what makes
 * the bipartite graph readable at a glance — "the thing being judged" and "the thing that
 * made it" never look interchangeable.
 *
 * What it carries is what an operator needs while a run is in flight: the source of the
 * definition (public skill / this graph's skill / light step), the runtime micro-state, and
 * the cost. `executionTier` is *not* on the card — it is derived from the source, so a
 * control for it would offer an edit the server refuses, and the design keeps it in the
 * drawer instead.
 */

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

const DOT_CLASS: Record<ReturnType<typeof statusOf>, string> = {
  idle: 'bg-text-muted',
  busy: 'bg-accent animate-pulse',
  waiting: 'bg-warning animate-pulse',
  ok: 'bg-success',
  bad: 'bg-danger',
};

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
  // A `request_human_login` checkpoint parks the step until the operator completes a live
  // login. Its payload travels on the stream, so the card can offer the drawer directly.
  const checkpoint = stream?.checkpoint;
  const browserLogin = checkpoint?.checkpointKind === 'browser_login';
  // Live first, run view second. The stream only ever carries a step's own events, and the
  // cost lands on the *artifact's* `artifact_ready` — so right after a refresh, when there is
  // no live frame, the number has to come from the run view or the card reads as free.
  const usage = stream?.usage ?? node?.usage;
  /*
   * Duration, tokens and cost on one mono line, as the design prints them. Assembled before
   * the JSX because a node reports whatever subset it can: a builtin transform has a
   * duration and no tokens, an agent step has all three, and the separator must not double.
   */
  const usageLine = [
    usage?.durationMs === undefined ? null : formatDuration(usage.durationMs),
    usage?.tokens === undefined ? null : `${usage.tokens.toLocaleString()} tok`,
    usage?.estimatedCostUsdMicros === undefined ? null : formatCost(usage.estimatedCostUsdMicros),
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');

  const submitSteer = useCallback(() => {
    const text = instruction.trim();
    if (text.length === 0) return;
    runtime.onSteer(id, text);
    setInstruction('');
    setSteering(false);
  }, [id, instruction, runtime]);

  const borderClass =
    status === 'bad'
      ? 'border-danger'
      : status === 'waiting'
        ? 'border-2 border-warning ring-2 ring-warning/15'
        : status === 'busy'
          ? 'border-2 border-accent ring-2 ring-accent/15'
          : data.typeState === 'incompatible'
            ? 'border-2 border-danger border-dashed'
            : data.typeState === 'warning'
              ? 'border-warning'
              : 'border-border';

  return (
    <article
      className={[
        'relative w-[176px] rounded-xl border bg-card-step floating-shadow',
        borderClass,
        data.ghost ? 'border-dashed opacity-40' : '',
      ]
        .filter((name) => name.length > 0)
        .join(' ')}
      data-node-id={id}
      data-node-kind="step"
      data-lod={lod}
      data-type-state={data.typeState}
      aria-label={data.label}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-3 !w-3 !rounded-full !border-2 !border-success !bg-surface"
      />
      <Handle
        type="source"
        position={Position.Right}
        className="!h-3 !w-3 !rounded-full !border-2 !border-success !bg-surface"
      />

      <header
        className={[
          'flex h-8 items-center justify-between gap-1 rounded-t-xl border-b px-space-sm',
          status === 'busy'
            ? 'border-accent/20 bg-accent-soft/30'
            : status === 'bad'
              ? 'border-danger/20 bg-danger-soft/30'
              : status === 'waiting'
                ? 'border-warning/20 bg-warning-soft/40'
                : 'border-border/60 bg-surface-sunken/40',
        ].join(' ')}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={`h-2 w-2 shrink-0 rounded-full ${DOT_CLASS[status]}`} aria-hidden="true" />
          <span className="line-clamp-2 break-words font-title-md text-title-md text-text-primary" title={data.label}>
            {data.label}
          </span>
        </div>
        <span
          className="shrink-0 rounded bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary"
          title={data.variantBase === undefined ? undefined : `派生自 ${data.variantBase}`}
        >
          {SOURCE_LABEL[source]}
        </span>
      </header>

      <div className="space-y-1.5 p-space-sm">
        {status === 'busy' ? (
          <div className="flex items-center gap-1.5 rounded bg-accent-soft/40 px-1.5 py-1 font-label-sm text-label-sm text-accent">
            <span className="h-2.5 w-2.5 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent" />
            <span className="truncate">
              {stream?.tools.at(-1)?.name ?? '正在执行…'}
            </span>
          </div>
        ) : null}

        {browserLogin ? (
          <div className="nodrag nopan rounded border border-warning/50 bg-warning-soft/60 px-1.5 py-1 font-label-sm text-label-sm text-warning">
            <div className="font-label-md text-label-md">需要登录验证</div>
            <p className="mt-0.5 break-words leading-snug text-text-secondary">
              {checkpoint?.reason ?? '该站点需要登录后才能继续'}
            </p>
            <button
              type="button"
              className="mt-1 h-6 w-full rounded bg-accent-solid text-label-sm text-white hover:bg-accent-solid-hover"
              onClick={() => runtime.onOpenLogin(id)}
            >
              打开登录窗口
            </button>
          </div>
        ) : null}

        {lod !== 'overview' && status !== 'busy' ? (
          <StreamProgress stream={stream} compact={lod === 'standard'} />
        ) : null}

        {usageLine === '' ? null : (
          <div className="rounded bg-surface-sunken px-1.5 py-1 font-mono-sm text-mono-sm text-text-primary">
            {usageLine}
          </div>
        )}

        {node?.error !== undefined ? (
          <div className="rounded bg-danger-soft/60 px-1.5 py-1 font-body-sm text-body-sm leading-snug text-danger">
            {describeRunError(node.error)}
          </div>
        ) : null}

        {node?.skipReason !== undefined ? (
          <div className="rounded border border-dashed border-text-muted px-1.5 py-1 font-body-sm text-body-sm text-text-muted">
            已剪枝：{describeSkipReason(node.skipReason)}
          </div>
        ) : null}

        {lod === 'overview' ? null : (
          <div className="nodrag nopan flex items-center gap-1 pt-0.5">
            {status === 'bad' ? (
              <button
                type="button"
                className="flex h-6 w-full items-center justify-center gap-1 rounded bg-danger text-label-sm text-white hover:opacity-90"
                onClick={() => runtime.onRerun(id, 'downstream')}
              >
                重试
              </button>
            ) : status === 'busy' ? (
              <>
                <button
                  type="button"
                  className="h-6 flex-1 rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken"
                  onClick={() => setSteering((open) => !open)}
                >
                  软纠偏
                </button>
                <button
                  type="button"
                  className="h-6 flex-1 rounded border border-danger/40 bg-danger-soft/40 text-label-sm text-danger hover:bg-danger-soft"
                  onClick={() => runtime.onAbort(id)}
                >
                  中止
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="h-6 flex-1 rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken"
                  onClick={() => runtime.onRerun(id, 'single')}
                >
                  单跑
                </button>
                <button
                  type="button"
                  className="h-6 flex-1 rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken"
                  onClick={() => runtime.onRerun(id, 'downstream')}
                >
                  重跑下游
                </button>
              </>
            )}
          </div>
        )}

        {/* The design's card carries exactly two actions. Configuration and the trace log
            are not buttons here: clicking the card opens the inspector rail, which is where
            the design puts both, and a third button would be a second way in. */}
        {lod === 'detail' ? (
          <div className="nodrag nopan flex items-center gap-1">
            <button
              type="button"
              className="h-6 flex-1 rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken"
              onClick={() => runtime.onRerun(id, 'single')}
            >
              单跑
            </button>
            <button
              type="button"
              className="h-6 flex-1 rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken"
              onClick={() => runtime.onRerun(id, 'downstream')}
            >
              重跑下游
            </button>
          </div>
        ) : null}

        {lod !== 'overview' && steering ? (
          <form
            className="nodrag nopan flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              submitSteer();
            }}
          >
            <input
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
              placeholder="软纠偏指令"
              aria-label="软纠偏指令"
              className="h-6 min-w-0 flex-1 rounded border border-border bg-surface-raised px-1.5 text-label-sm"
            />
            <button
              type="submit"
              className="h-6 rounded bg-accent-solid px-2 text-label-sm text-white hover:bg-accent-solid-hover"
            >
              发送
            </button>
          </form>
        ) : null}
      </div>
    </article>
  );
}
