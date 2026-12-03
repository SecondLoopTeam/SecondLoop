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
    <div className={`slc-stream${stream.waiting ? ' slc-stream--waiting' : ''}`}>
      {stream.waiting ? <p className="slc-stream__waiting">Waiting for your decision</p> : null}

      {text.length > 0 ? <pre className="slc-stream__text">{text}</pre> : null}

      {stream.tools.length > 0 ? (
        <ul className="slc-stream__tools" aria-label="Tool activity">
          {stream.tools.slice(-4).map((tool) => (
            <li key={tool.id} className={`slc-tool slc-tool--${tool.status}`}>
              <span className="slc-tool__dot" aria-hidden="true" />
              <span className="slc-tool__name">{tool.name}</span>
              <span className="slc-tool__status">{tool.status}</span>
              {tool.detail !== undefined && !compact ? (
                <span className="slc-tool__detail">{tool.detail}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {running.length > 0 ? (
        <p className="slc-stream__active" aria-live="polite">
          {running.length === 1 ? `${running[0]?.name} running…` : `${running.length} tools running…`}
        </p>
      ) : null}
    </div>
  );
}
