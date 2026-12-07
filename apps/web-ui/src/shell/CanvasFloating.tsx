import { useState } from 'react';
import { Icon } from '../icons/Icon.js';

/**
 * The floating pieces over the canvas.
 *
 * Three separate widgets, deliberately not one toolbar: the zoom cluster is bottom-left, the
 * Meta-Agent capsule is bottom-centre, and the minimap is bottom-right. They stay put while
 * the canvas pans, because an operator reaching for "fit to view" should not have to find it
 * again after every drag.
 *
 * The Meta-Agent is collapsed to a single-line capsule by default. That is a subtraction
 * rule, not a style choice: the transcript is where a conversation lives, and a permanent
 * transcript panel would take a third of the canvas away from the graph it is editing.
 */

export interface CanvasFloatingBarProps {
  zoomPercent: number;
  onZoomIn(): void;
  onZoomOut(): void;
  onFitView(): void;
  onTidy(): void;
}

export function ZoomCluster(props: CanvasFloatingBarProps) {
  return (
    <div className="absolute bottom-3 left-3 z-30 flex h-auto min-h-11 items-center gap-0.5 rounded-lg border border-border bg-surface px-1 floating-shadow md:h-8 md:min-h-0">
      <button
        type="button"
        aria-label="缩小"
        onClick={props.onZoomOut}
        className="flex h-11 w-11 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken md:h-6 md:w-6"
      >
        <Icon name="remove" size={15} />
      </button>
      <span className="px-1.5 font-mono-sm text-mono-sm text-text-primary">{props.zoomPercent}%</span>
      <button
        type="button"
        aria-label="放大"
        onClick={props.onZoomIn}
        className="flex h-11 w-11 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken md:h-6 md:w-6"
      >
        <Icon name="add" size={15} />
      </button>
      <span className="mx-0.5 h-4 w-px bg-border" />
      <button
        type="button"
        aria-label="适应画布"
        onClick={props.onFitView}
        className="flex h-11 w-11 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken md:h-6 md:w-6"
      >
        <Icon name="fit_screen" size={15} />
      </button>
      <button
        type="button"
        aria-label="重新排布"
        onClick={props.onTidy}
        className="flex h-11 w-11 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken md:h-6 md:w-6"
      >
        <Icon name="auto_fix_high" size={15} />
      </button>
    </div>
  );
}

export interface MetaAgentCapsuleProps {
  /** The transcript, shown only once the capsule is expanded. */
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>;
  value: string;
  onChange(value: string): void;
  onSubmit(): void;
  busy: boolean;
  expanded: boolean;
  onToggle(): void;
  /** The preview's one-line summary, shown above the input after a dry run. */
  replySummary: string | null;
}

export function MetaAgentCapsule(props: MetaAgentCapsuleProps) {
  const [hovered, setHovered] = useState(false);

  if (!props.expanded) {
    return (
      <div
        className="absolute bottom-16 left-1/2 z-30 w-[calc(100vw-24px)] max-w-[420px] -translate-x-1/2 md:bottom-3 md:w-auto md:max-w-none"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        <button
          type="button"
          onClick={props.onToggle}
          className="flex h-11 w-full items-center gap-2 rounded-full border border-border bg-surface pl-3 pr-1.5 floating-shadow md:h-10 md:w-auto"
        >
          <Icon name="auto_awesome" size={18} className="shrink-0 text-accent" />
          <span className="min-w-0 flex-1 truncate text-left font-body-md text-body-md text-text-secondary md:flex-none md:min-w-[300px]">
            {props.value === '' ? '输入自然语言，对话修改整个工作流…' : props.value}
          </span>
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-solid text-white hover:bg-accent-solid-hover">
            <Icon name="arrow_upward" size={15} />
          </span>
        </button>
        {hovered ? null : null}
      </div>
    );
  }

  return (
    <div className="absolute bottom-16 left-1/2 z-30 w-[calc(100%-1.5rem)] max-w-[520px] -translate-x-1/2 overflow-hidden rounded-xl border border-border bg-surface floating-shadow lg:bottom-3">
      <header className="flex h-9 items-center justify-between border-b border-border/60 bg-surface-sunken/40 px-3">
        <div className="flex items-center gap-1.5">
          <Icon name="auto_awesome" size={16} className="text-accent" />
          <span className="font-title-md text-title-md text-text-primary">改图</span>
        </div>
        <button
          type="button"
          aria-label="收起"
          onClick={props.onToggle}
          className="flex h-6 w-6 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
        >
          <Icon name="expand_more" size={16} />
        </button>
      </header>

      {props.messages.length > 0 ? (
        <div className="max-h-48 space-y-2 overflow-y-auto px-3 py-2">
          {props.messages.map((message, index) => (
            <div
              key={`${String(index)}-${message.role}`}
              className={
                message.role === 'user'
                  ? 'ml-8 rounded-lg bg-accent-soft/60 px-2.5 py-1.5 font-body-sm text-body-sm text-text-primary'
                  : 'mr-8 rounded-lg bg-surface-sunken px-2.5 py-1.5 font-body-sm text-body-sm text-text-primary'
              }
            >
              {message.text}
            </div>
          ))}
        </div>
      ) : null}

      {props.replySummary === null ? null : (
        <div className="border-t border-border/60 bg-warning-soft/30 px-3 py-1.5 font-body-sm text-body-sm text-warning">
          {props.replySummary}
        </div>
      )}

      <form
        className="flex items-center gap-2 p-2"
        onSubmit={(event) => {
          event.preventDefault();
          props.onSubmit();
        }}
      >
        <input
          value={props.value}
          onChange={(event) => props.onChange(event.target.value)}
          placeholder="输入自然语言，对话修改整个工作流…"
          className="h-8 min-w-0 flex-1 rounded-full border border-border bg-surface-raised px-3 font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
        />
        <button
          type="submit"
          aria-label="发送"
          disabled={props.busy || props.value.trim() === ''}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-solid text-white hover:bg-accent-solid-hover disabled:opacity-40"
        >
          <Icon name="arrow_upward" size={15} />
        </button>
      </form>
    </div>
  );
}

/**
 * The minimap.
 *
 * A real one — it reads the same nodes and edges the canvas draws, so a glance tells an
 * operator where the cards they are not looking at are. The design draws it as a framed
 * thumbnail; the frame is the whole chrome.
 */
export function MiniMapFrame(props: { children: React.ReactNode }) {
  return (
    <div className="absolute bottom-3 right-3 z-30 h-[96px] w-[160px] overflow-hidden rounded-lg border border-border bg-surface p-2 floating-shadow">
      <div className="relative h-full w-full overflow-hidden rounded border border-border/40 bg-surface-sunken/60">
        {props.children}
      </div>
    </div>
  );
}
