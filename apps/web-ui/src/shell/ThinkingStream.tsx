import { useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';

/**
 * The reasoning stream, or — for a model that emits none — an honest liveness heartbeat.
 *
 * Two rules from the spec, both encoded here:
 *
 * 1. A model that supports reasoning shows its real, scrubbed deltas in a collapsible block,
 *    default expanded to the most recent ~3 lines, auto-sticking to the bottom. The moment
 *    the operator scrolls up, sticking pauses so reading is not yanked back down.
 * 2. A model that emits no reasoning never gets a fabricated summary. It shows the stage
 *    state plus a real received-character count — never a percentage.
 */

function receivedLabel(chars: number): string {
  return chars >= 1000 ? chars.toLocaleString('en-US') : String(chars);
}

export function ThinkingStream(props: {
  reasoning: string;
  contentChars: number;
  reasoningChars: number;
}) {
  const [open, setOpen] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);

  const hasReasoning = props.reasoning.trim() !== '';

  useEffect(() => {
    if (!hasReasoning || !open) return;
    const node = bodyRef.current;
    if (node === null || !stickRef.current) return;
    node.scrollTop = node.scrollHeight;
  }, [props.reasoning, hasReasoning, open]);

  if (!hasReasoning) {
    // Ordinary model, honest downgrade: real elapsed + real received characters, no fake copy.
    return (
      <div
        className="flex items-center gap-2 rounded-xl border border-border/70 bg-surface-sunken/70 px-3 py-2"
        data-build-heartbeat="true"
      >
        <span className="h-2 w-2 shrink-0 animate-pulse-dot rounded-full bg-accent" />
        <span className="font-body-sm text-body-sm text-text-secondary">
          正在接收 AI 编排方案 · 已接收{' '}
          <span className="font-mono-md text-mono-md tabular-nums text-text-primary">
            {receivedLabel(props.contentChars)}
          </span>{' '}
          字
        </span>
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border/70 bg-surface-sunken/70" data-build-thinking="true">
      <div className="flex items-center justify-between border-b border-border/50 px-3 py-1.5">
        <div className="flex items-center gap-1.5">
          <Icon name="auto_awesome" size={14} className="text-accent" />
          <span className="font-label-sm text-label-sm text-text-secondary">AI 思考摘要</span>
        </div>
        <button
          type="button"
          className="rounded px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary transition-colors hover:bg-surface hover:text-text-primary"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? '收起' : '展开'}
        </button>
      </div>
      {open ? (
        <div
          ref={bodyRef}
          onScroll={(event) => {
            const node = event.currentTarget;
            // Stick only while the operator is at (or near) the bottom.
            stickRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
          }}
          className="max-h-[4.6em] space-y-1.5 overflow-y-auto px-3 py-2.5 font-body-sm text-body-sm leading-relaxed text-text-secondary"
          style={{ whiteSpace: 'pre-wrap' }}
        >
          {props.reasoning}
        </div>
      ) : null}
    </div>
  );
}
