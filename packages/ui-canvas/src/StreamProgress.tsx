import type { NodeStream } from './run-state.js';

/**
 * The live part of a card: streamed assistant text, tool activity, and the
 * checkpoint highlight.
 *
 * It renders from a `NodeStream` value and nothing else, so it can be dropped into a
 * card, the approval panel, or a trace view without dragging a data source with it.
 */

export interface StreamProgressProps {
  stream: NodeStream | undefined;
  /** Standard LOD shows tool activity but only the last few lines of text. */
  compact?: boolean;
  /** Lines of streamed text to show; `0` hides the text block entirely. */
  maxLines?: number;
}

const COMPACT_TAIL = 3;
const STANDARD_TAIL = 8;

function tail(text: string, lines: number): string {
  if (lines <= 0 || text.length === 0) return '';
  const all = text.split('\n');
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}

export function StreamProgress({ stream, compact = false, maxLines }: StreamProgressProps) {
  if (stream === undefined) return null;

  const lines = maxLines ?? (compact ? COMPACT_TAIL : STANDARD_TAIL);
  const text = tail(stream.text, lines);
  const running = stream.tools.filter((tool) => tool.status === 'running');

  return (
    <div
      className={`mt-space-xs rounded border px-space-xs py-1 ${
        stream.waiting
          ? 'border-warning/40 bg-warning/10'
          : 'border-border bg-surface-sunken'
      }`}
    >
      {stream.waiting ? (
        <p className="text-label-sm text-warning">Waiting for your decision</p>
      ) : null}

      {text.length > 0 ? (
        <pre className="max-h-24 overflow-hidden whitespace-pre-wrap break-words font-mono-md text-label-sm text-text-muted">
          {text}
        </pre>
      ) : null}

      {stream.tools.length > 0 ? (
        <ul className="mt-1 flex flex-col gap-0.5" aria-label="Tool activity">
          {stream.tools.slice(-4).map((tool) => (
            <li key={tool.id} className="flex items-center gap-1 text-label-sm text-text-muted">
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  tool.status === 'running'
                    ? 'bg-accent'
                    : tool.status === 'failed'
                      ? 'bg-danger'
                      : 'bg-success'
                }`}
              />
              <span className="truncate font-mono-md">{tool.name}</span>
              <span className="text-text-muted">{tool.status}</span>
              {tool.detail !== undefined && !compact ? (
                <span className="truncate text-text-muted">{tool.detail}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {running.length > 0 ? (
        <p className="mt-0.5 text-label-sm text-text-muted" aria-live="polite">
          {running.length === 1 ? `${running[0]?.name} running…` : `${running.length} tools running…`}
        </p>
      ) : null}
    </div>
  );
}
