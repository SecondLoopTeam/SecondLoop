import type { NodeStream } from './run-state.js';

/**
 * The live part of a card: streamed assistant text, tool activity, and the
 * checkpoint highlight.
 *
 * It renders from a `NodeStream` value and nothing else, so it can be dropped into a
 * card, the approval panel, or a trace view without dragging a data source with it.
 *
 * It draws no surface of its own. The card it lands in owns the background, and a panel
 * drawn here would be a second box inside the card's body — the design's running card is a
 * paragraph of text fading into the card, not a bordered widget.
 */

export interface StreamProgressProps {
  stream: NodeStream | undefined;
  /** Standard LOD shows fewer lines of text than the detail tier. */
  compact?: boolean;
  /** Lines of streamed text to show; `0` hides the text block entirely. */
  maxLines?: number;
  /**
   * Fade the last line out instead of cutting it mid-glyph.
   *
   * The mask ends on transparency, so it works over either card surface and in both themes
   * without knowing what colour that surface is.
   */
  fade?: boolean;
  /**
   * Draw the tool list. Off when the card already names the running tool as a capsule:
   * the same fact twice in one 256px card is what the design's running state avoids.
   */
  showTools?: boolean;
}

const COMPACT_TAIL = 3;
const STANDARD_TAIL = 8;

function tail(text: string, lines: number): string {
  if (lines <= 0 || text.length === 0) return '';
  const all = text.split('\n');
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}

export function StreamProgress({
  stream,
  compact = false,
  maxLines,
  fade = false,
  showTools = true,
}: StreamProgressProps) {
  if (stream === undefined) return null;

  const lines = maxLines ?? (compact ? COMPACT_TAIL : STANDARD_TAIL);
  const text = tail(stream.text, lines);
  const running = stream.tools.filter((tool) => tool.status === 'running');

  if (text.length === 0 && !stream.waiting && (!showTools || stream.tools.length === 0)) {
    return null;
  }

  return (
    <div className="space-y-1">
      {stream.waiting ? (
        <p className="text-label-sm text-warning-ink">等待你拍板</p>
      ) : null}

      {text.length > 0 ? (
        <pre
          data-stream-progress="true"
          className={`overflow-hidden whitespace-pre-wrap break-words font-body-sm text-body-sm leading-[18px] text-text-secondary ${
            fade ? 'card-text-fade' : ''
          }`}
          style={{ maxHeight: `${String(lines * 18)}px` }}
        >
          {text}
        </pre>
      ) : null}

      {showTools && stream.tools.length > 0 ? (
        <ul className="flex flex-col gap-0.5" aria-label="Tool activity">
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
              <span className="truncate font-mono-sm">{tool.name}</span>
              <span>{tool.status}</span>
              {tool.detail !== undefined && !compact ? (
                <span className="truncate">{tool.detail}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {showTools && running.length > 0 ? (
        <p className="text-label-sm text-text-muted" aria-live="polite">
          {running.length === 1 ? `${running[0]?.name} running…` : `${running.length} tools running…`}
        </p>
      ) : null}
    </div>
  );
}
