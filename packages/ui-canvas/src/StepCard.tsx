import { Handle, Position, useUpdateNodeInternals } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useCallback, useEffect, useState } from 'react';
import { useCanvasRuntime } from './canvas-context.js';
import type { BranchOutput, StepFlowNode } from './graph-to-flow.js';
import { describeSkipReason, formatCost, formatDuration } from './run-state.js';
import { SOURCE_BADGE, sourceOf } from './skill-variant.js';
import { StreamProgress } from './StreamProgress.js';
import { ChatTextarea } from './ChatTextarea.js';
import { describeRunError } from './error-text.js';
import { stopControlClick } from './card-events.js';
import { CardIcon } from './icons.js';
import type { CardIconName } from './icons.js';

/**
 * A step, drawn as a compact action card.
 *
 * Deliberately a different *shape* from an artifact card, not just a different colour: a
 * grey badge with a 12px radius against the artifact's white 8px sheet. That is what makes
 * the bipartite graph readable at a glance — "the thing being judged" and "the thing that
 * made it" never look interchangeable.
 *
 * What it carries is what an operator needs while a run is in flight: the source of the
 * definition (public skill / this graph's skill / light step), the runtime micro-state, the
 * cost, and — only while something is actually happening — the actions that cannot wait.
 * Everything else lives in the floating bar above the card or in the inspector.
 *
 * `executionTier`, `skillId`, the prompt body, the budget and the raw trace are *not* on
 * the card: the first two are derived from the source it already shows, and the rest are
 * drawer material.
 */

type Status = 'idle' | 'busy' | 'waiting' | 'ok' | 'bad';

function statusOf(state: string): Status {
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

/** Status dot, as the design draws it: one dot, four meanings, never a word. */
const DOT_CLASS: Record<Status, string> = {
  idle: 'bg-text-muted',
  busy: 'bg-accent animate-pulse',
  waiting: 'bg-warning animate-pulse',
  ok: 'bg-success',
  bad: 'bg-danger',
};

/** The 3px strip down the left edge: the same four meanings, readable at any zoom. */
const STRIP_CLASS: Record<Status, string> = {
  idle: 'bg-text-muted/35',
  busy: 'bg-accent animate-pulse',
  waiting: 'bg-warning animate-pulse',
  ok: 'bg-success',
  bad: 'bg-danger',
};

/** The action glyph: a public/derived skill, a light prompt, or a builtin transform. */
function actionIconOf(data: StepFlowNode['data']): CardIconName {
  if (data.lightMode === 'builtin_transform') return 'tune';
  if (data.kind === 'light') return 'bolt';
  return 'auto_awesome';
}

const BRANCH_PILL: Record<BranchOutput['tone'], string> = {
  success: 'border-success/50 bg-success-soft text-success-ink',
  danger: 'border-danger/50 bg-danger-soft text-danger-ink',
  neutral: 'border-border-step bg-card-artifact text-text-secondary',
};

export function StepCard(props: NodeProps<StepFlowNode>) {
  const { id, data, selected } = props;
  const runtime = useCanvasRuntime();
  const { lod, runtimes, streams } = runtime;
  const node = runtimes[id];
  const stream = streams[id];
  const [steering, setSteering] = useState(false);
  const [instruction, setInstruction] = useState('');

  const state = node?.state ?? 'queued';
  const status = statusOf(state);
  const source = sourceOf(data.kind, data.variantBase !== undefined);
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

  const lastTool = stream?.tools.at(-1);
  const toolLine =
    lastTool === undefined
      ? '正在执行…'
      : lastTool.detail === undefined
        ? lastTool.name
        : `${lastTool.name} · ${lastTool.detail}`;

  const skipped = node?.skipReason !== undefined;
  const errorText = node?.error === undefined ? undefined : describeRunError(node.error);

  /*
   * One outline at a time. Selection outranks run state — it is what the operator just did —
   * and run state outranks the type problem, which the edge already draws in full.
   */
  const surface = selected
    ? 'border-2 border-accent ring-4 ring-accent/15'
    : status === 'bad'
      ? 'border border-danger/40'
      : status === 'waiting'
        ? 'border border-warning/50'
        : status === 'busy'
          ? 'border border-accent/50'
          : 'border border-border-step';

  const showFloatingBar = lod !== 'overview';
  const floatingBarVisible = selected
    ? 'opacity-100'
    : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto';

  // Zoomed out, the card is a map pin: head, title and a couple of lines. Its buttons and
  // micro-metrics belong to the working zoom, not the map.
  const expanded = lod !== 'overview';
  const branchSignature = data.branchOutputs.map((branch) => branch.handleId).join('|');
  const forked = data.branchOutputs.length > 0;

  /*
   * React Flow caches each node's handle positions. A card whose handle set or height
   * changed without telling it keeps drawing edges to where a handle used to be, and warns
   * `008` when an edge names a handle it cannot find — which is exactly what a fork whose
   * branch list arrived after the first render would do. The signature covers the handle
   * set; the rest are the state changes that change the card's height.
   */
  const updateNodeInternals = useUpdateNodeInternals();
  useEffect(() => {
    updateNodeInternals(id);
  }, [
    updateNodeInternals,
    id,
    branchSignature,
    lod,
    status,
    steering,
    usageLine,
    errorText,
    data.label,
  ]);

  return (
    <article
      className={[
        'group relative w-[256px] rounded-[12px] bg-card-step',
        surface,
        data.ghost ? 'border-dashed opacity-40' : '',
      ]
        .filter((name) => name.length > 0)
        .join(' ')}
      data-node-id={id}
      data-node-kind="step"
      data-lod={lod}
      data-type-state={data.typeState}
      aria-label={data.label}
      onClick={stopControlClick}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2.5 !w-2.5 !border-2 !border-success !bg-surface"
      />

      {/*
       * The floating action bar.
       *
       * Two layers on purpose: the outer one is a transparent bridge that reaches down to the
       * card's top edge (`pb-2`), the inner one is the visible capsule. Without the bridge the
       * pointer crossed a gap that belonged to neither element, `group-hover` dropped the bar,
       * and it flickered away from under the cursor on the way to a button.
       */}
      {showFloatingBar ? (
        <div
          className={`nodrag nopan absolute bottom-full left-0 z-20 pb-2 transition-opacity ${floatingBarVisible}`}
        >
          <div className="floating-shadow flex items-center gap-1 rounded-[8px] border border-border-step bg-card-artifact px-1.5 py-1">
            <FloatingAction
              icon="play_arrow"
              label="单跑"
              onClick={() => runtime.onRerun(id, 'single')}
            />
            <FloatingDivider />
            <FloatingAction
              icon="fast_forward"
              label="重跑下游"
              onClick={() => runtime.onRerun(id, 'downstream')}
            />
            <FloatingDivider />
            <FloatingAction
              icon="info"
              label="查看详情"
              onClick={() => runtime.onSelectNode(id)}
            />
          </div>
        </div>
      ) : null}

      <div className="flex">
        <div
          className={`w-[3px] shrink-0 rounded-l-[12px] ${
            skipped ? 'border border-dashed border-text-muted bg-transparent' : STRIP_CLASS[status]
          }`}
          aria-hidden="true"
        />

        <div className="min-w-0 flex-1 px-3.5 pb-2.5 pt-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASS[status]}`}
                aria-hidden="true"
              />
              <CardIcon
                name={status === 'bad' ? 'error' : actionIconOf(data)}
                size={16}
                className={
                  status === 'busy'
                    ? 'text-accent'
                    : status === 'ok'
                      ? 'text-success'
                      : status === 'bad'
                        ? 'text-danger'
                        : 'text-text-secondary'
                }
              />
            </div>
            <span
              className="shrink-0 rounded-[4px] border border-border-step bg-card-artifact px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary"
              title={data.variantBase === undefined ? undefined : `派生自 ${data.variantBase}`}
            >
              {SOURCE_BADGE[source]}
            </span>
          </div>

          {/*
           * Two lines, wrapped, never a fixed header height: a Chinese step name is often
           * longer than one line, and clipping it at 32px is what made the card unreadable.
           * Past two lines the clamp keeps the card one card tall, and the full name is on
           * the title tooltip.
           */}
          <h3
            className={`mt-1.5 break-words font-title-md text-title-md leading-snug text-text-primary ${
              lod === 'overview' ? 'line-clamp-1' : 'line-clamp-2'
            }`}
            title={data.label}
          >
            {data.label}
          </h3>

          {status === 'busy' ? (
            <div className="mt-2 space-y-2">
              {expanded ? (
                <div className="inline-flex max-w-full items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-mono-sm text-mono-sm text-accent-ink">
                  <CardIcon name="travel_explore" size={12} />
                  <span className="truncate">{toolLine}</span>
                </div>
              ) : null}
              <StreamProgress
                stream={stream}
                compact={lod === 'standard'}
                maxLines={lod === 'overview' ? 2 : lod === 'detail' ? 5 : 3}
                fade={expanded}
                showTools={false}
              />
              {expanded ? (
                <div className="nodrag nopan flex items-center gap-2 border-t border-border-step/70 pt-2">
                  <button
                    type="button"
                    className="h-7 flex-1 rounded-[4px] border border-border-step bg-card-artifact font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                    onClick={() => setSteering((open) => !open)}
                  >
                    软纠偏
                  </button>
                  <button
                    type="button"
                    className="h-7 flex-1 rounded-[4px] border border-danger/30 bg-danger-soft font-label-md text-label-md text-danger-ink hover:bg-danger-solid hover:text-white"
                    onClick={() => runtime.onAbort(id)}
                  >
                    中止
                  </button>
                </div>
              ) : null}
              {expanded && steering ? (
                <form
                  className="nodrag nopan nowheel flex items-center gap-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    submitSteer();
                  }}
                >
                  <ChatTextarea
                    value={instruction}
                    onChange={setInstruction}
                    onSubmit={submitSteer}
                    placeholder="软纠偏指令"
                    ariaLabel="软纠偏指令"
                    maxHeight={72}
                    className="min-h-7 min-w-0 flex-1 resize-none rounded-[4px] border border-border-step bg-card-artifact px-1.5 py-0.5 font-label-sm text-label-sm"
                  />
                  <button
                    type="submit"
                    disabled={instruction.trim() === ''}
                    className="h-7 rounded-[4px] bg-accent-solid px-2 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover disabled:opacity-40"
                  >
                    发送
                  </button>
                </form>
              ) : null}
            </div>
          ) : status === 'bad' ? (
            <div className="mt-2 space-y-2">
              <p className="line-clamp-3 rounded-[4px] bg-danger-soft px-2 py-1.5 font-body-sm text-body-sm leading-snug text-danger-ink">
                {errorText ?? '这一步没有跑成功，可以重试'}
              </p>
              {expanded ? (
                <button
                  type="button"
                  className="nodrag nopan flex h-7 w-full items-center justify-center gap-1 rounded-[4px] bg-danger-solid font-label-md text-label-md text-white hover:opacity-90"
                  onClick={() => runtime.onRerun(id, 'downstream')}
                >
                  <CardIcon name="refresh" size={14} />
                  重试
                </button>
              ) : null}
            </div>
          ) : (expanded && usageLine !== '') || skipped || errorText !== undefined ? (
            <div className="mt-2 space-y-1.5">
              {expanded && usageLine !== '' ? (
                <div className="truncate rounded-[4px] border border-border-step/70 bg-card-artifact px-2 py-1 font-mono-sm text-mono-sm text-text-secondary">
                  {usageLine}
                </div>
              ) : null}
              {errorText === undefined ? null : (
                <p className="line-clamp-3 rounded-[4px] bg-danger-soft px-2 py-1.5 font-body-sm text-body-sm leading-snug text-danger-ink">
                  {errorText}
                </p>
              )}
              {skipped ? (
                <p className="rounded-[4px] border border-dashed border-text-muted px-2 py-1 font-body-sm text-body-sm text-text-secondary">
                  已跳过：{describeSkipReason(node?.skipReason ?? '')}
                </p>
              ) : null}
            </div>
          ) : null}

          {/*
           * The named fork handles.
           *
           * The handle is always mounted, even when the zoom tier hides the label: React
           * Flow resolves an edge's `sourceHandle` against the handles currently in the DOM,
           * so unmounting a pill at overview zoom would make its edge disappear (and warn
           * `008`). At that zoom the pill shrinks to its dot, which is all a map pin needs.
           */}
          {forked ? (
            <div className="mt-2 flex flex-col items-end gap-1.5">
              {data.branchOutputs.map((branch) => (
                <div
                  key={branch.handleId}
                  className={`nodrag nopan relative -mr-3.5 inline-flex items-center gap-1 rounded-full border ${
                    expanded ? 'px-2 py-0.5' : 'p-1'
                  } ${BRANCH_PILL[branch.tone]}`}
                >
                  {expanded ? (
                    <span className="font-label-sm text-label-sm">{branch.label}</span>
                  ) : null}
                  {/*
                   * A 16px hit area around an 8px dot: the visible mark stays the design's
                   * size while the target the pointer has to hit is large enough to grab. The
                   * handle is taken out of React Flow's absolute positioning so it can sit
                   * inline at the end of the pill it belongs to.
                   */}
                  <Handle
                    type="source"
                    position={Position.Right}
                    id={branch.handleId}
                    className="!static !m-0 !flex !h-4 !w-4 !min-h-0 !min-w-0 !transform-none !items-center !justify-center !rounded-full !border-0 !bg-transparent"
                  >
                    <span
                      className="pointer-events-none h-2 w-2 rounded-full bg-current"
                      aria-hidden="true"
                    />
                  </Handle>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {/*
       * The plain right-hand source handle. A fork keeps it as well: an ordinary data edge
       * out of the same step has nowhere else to attach, and the drag-off-a-card gesture
       * starts here. It moves up to the head when the card forks, because the branch pills
       * are flush with the card's right edge and a centred handle would sit on top of one.
       */}
      <Handle
        type="source"
        position={Position.Right}
        style={forked ? { top: '1.25rem' } : undefined}
        className="!h-2.5 !w-2.5 !border-2 !border-success !bg-surface"
      />
    </article>
  );
}

function FloatingAction(props: {
  icon: CardIconName;
  label: string;
  onClick(): void;
}) {
  const { icon, label, onClick } = props;
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
      onClick={onClick}
    >
      <CardIcon name={icon} size={13} />
      {label}
    </button>
  );
}

function FloatingDivider() {
  return <span className="h-3 w-px bg-border-step" aria-hidden="true" />;
}
