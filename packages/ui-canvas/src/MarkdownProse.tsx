import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Components } from 'react-markdown';
import type { PreviewDensity } from './artifact-preview.js';

/**
 * Typeset markdown, at the three sizes the workbench draws it.
 *
 * A markdown artifact used to be shown as its first few raw lines, which turned a report into
 * a row of `## 标题` and `|---|` noise. This component is the single renderer the card, the
 * inspector drawer and the upstream reference card share, so a document reads as a document
 * everywhere and the three surfaces differ only in how much room they give it.
 *
 * Two rules are safety, not styling. Raw HTML is *not* run through `rehype-raw`, so a
 * `<script>` or an `<img onerror>` in an artifact stays literal text. Links are opened in a
 * new tab without an opener, and only http(s)/mailto survive — an artifact's prose is model
 * output, so a `javascript:` URL in it must never become a live link.
 */
export interface MarkdownProseProps {
  /** The full markdown body. Empty content draws the quiet 「暂无内容」 placeholder. */
  content: string;
  density: PreviewDensity;
}

/** Only these schemes are real links; anything else is rendered as plain text. */
const SAFE_HREF = /^(?:https?:|mailto:)/iu;

const DENSITY_ROOT: Record<PreviewDensity, string> = {
  // The card clamps its own height and fades the bottom only when it actually overflows.
  // `overflow-hidden` is the clamp; there is deliberately no `overflow-y-auto` on the root,
  // because a card that scrolls vertically would fight the canvas for the wheel. Wide tables
  // are the one exception: their own wrapper is horizontally scrollable and marked
  // `nowheel`/`nodrag` so React Flow does not zoom/pan or drag the node while scrolling it.
  card: 'max-h-[156px] overflow-hidden px-2 py-1.5',
  drawer: '',
  reference: 'max-h-[96px] overflow-hidden',
};

/**
 * Whether a clamped preview's content is taller than the room it was given.
 *
 * Shared by the prose, invalid-JSON and JSON-summary bodies so the fade only appears when
 * there is more below: fading a short body made its last line look washed out for no reason.
 */
export function useOverflowing(deps: readonly unknown[]): {
  ref: RefObject<HTMLDivElement | null>;
  overflowing: boolean;
} {
  const ref = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const measure = (): void => setOverflowing(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, deps);
  return { ref, overflowing };
}

const DENSITY_TEXT: Record<PreviewDensity, string> = {
  card: 'font-body-sm text-body-sm leading-relaxed',
  drawer: 'font-body-md text-body-md leading-relaxed',
  reference: 'font-body-sm text-body-sm leading-snug',
};

/** Inline code: carries its own border, padding and ground. */
const CODE_CLASS =
  'rounded-[3px] border border-md-code-border bg-md-code-bg px-1 font-mono-sm text-mono-sm text-md-code-ink';

/** A fenced block's inner code sits on the `pre` that already draws the frame and padding. */
const CODE_BLOCK_CLASS = 'font-mono-sm text-mono-sm text-md-code-ink';

/**
 * Whether the `code` being rendered is inside a `pre`.
 *
 * `react-markdown` renders a fenced block as `<pre><code>` and passes the code children to
 * our `pre` component; the context tells the `code` component to drop its inline chrome so
 * the block is not drawn with a double border and doubled padding.
 */
const InPreContext = createContext(false);

function proseComponents(density: PreviewDensity): Components {
  const tableWrap = 'my-2 overflow-x-auto nowheel nodrag nopan';
  return {
    a: ({ href, children }) =>
      href !== undefined && SAFE_HREF.test(href) ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-md-link underline underline-offset-2 hover:opacity-80"
          onClick={(event) => {
            // A link inside a markdown card opens the link, not the card's full-screen
            // review: stop the bubble so the card's open gesture never also fires.
            event.stopPropagation();
          }}
        >
          {children}
        </a>
      ) : (
        <span className="text-md-link">{children}</span>
      ),
    p: ({ children }) => (
      <p className="my-1.5 break-words first:mt-0 last:mb-0">{children}</p>
    ),
    h1: ({ children }) => (
      <h1 className="mb-1.5 mt-2 font-title-md text-title-md leading-snug text-text-primary first:mt-0">
        {children}
      </h1>
    ),
    h2: ({ children }) => (
      <h2 className="mb-1.5 mt-2 font-title-md text-title-md leading-snug text-text-primary first:mt-0">
        {children}
      </h2>
    ),
    h3: ({ children }) => (
      <h3 className="mb-1 mt-2 font-label-md text-label-md leading-snug text-text-primary first:mt-0">
        {children}
      </h3>
    ),
    h4: ({ children }) => (
      <h4 className="mb-1 mt-1.5 font-label-sm text-label-sm leading-snug text-text-primary first:mt-0">
        {children}
      </h4>
    ),
    ul: ({ children }) => <ul className="my-1.5 list-disc pl-5">{children}</ul>,
    ol: ({ children }) => <ol className="my-1.5 list-decimal pl-5">{children}</ol>,
    li: ({ children }) => <li className="my-0.5 break-words">{children}</li>,
    blockquote: ({ children }) => (
      <blockquote className="my-2 border-l-2 border-md-quote-border bg-md-quote-bg px-2 py-1 text-text-secondary">
        {children}
      </blockquote>
    ),
    code: ({ children, className }) => {
      const inPre = useContext(InPreContext);
      return (
        <code
          className={`${inPre ? CODE_BLOCK_CLASS : CODE_CLASS}${className === undefined ? '' : ` ${className}`}`}
        >
          {children}
        </code>
      );
    },
    pre: ({ children }) => (
      <InPreContext.Provider value>
        <pre
          className={`my-2 whitespace-pre-wrap break-words rounded-[4px] border border-md-code-border bg-md-code-bg p-2 font-mono-sm text-mono-sm text-md-code-ink ${
            density === 'drawer' ? 'overflow-x-auto whitespace-pre' : ''
          }`}
        >
          {children}
        </pre>
      </InPreContext.Provider>
    ),
    table: ({ children }) => (
      <div className={tableWrap}>
        <table className="w-full border-collapse text-left">{children}</table>
      </div>
    ),
    thead: ({ children }) => <thead>{children}</thead>,
    th: ({ children }) => (
      <th className="border-b border-table-border bg-table-header-bg px-2 py-1 font-label-sm text-label-sm text-text-primary">
        {children}
      </th>
    ),
    td: ({ children }) => (
      <td className="border-b border-table-border px-2 py-1 align-top">{children}</td>
    ),
    tr: ({ children }) => <tr className="even:bg-table-stripe">{children}</tr>,
    hr: () => <hr className="my-2 border-t border-border-subtle" />,
  };
}

export function MarkdownProse({ content, density }: MarkdownProseProps) {
  const { ref, overflowing } = useOverflowing([content, density]);
  if (content.trim().length === 0) {
    return (
      <p
        className="rounded-[4px] bg-surface-sunken/60 px-2 py-1.5 font-body-sm text-body-sm text-text-muted"
        data-markdown-empty="true"
      >
        暂无内容
      </p>
    );
  }
  const fade = density !== 'drawer' && overflowing ? 'card-text-fade' : '';
  return (
    <div
      ref={ref}
      className={`break-words text-text-primary ${DENSITY_TEXT[density]} ${DENSITY_ROOT[density]} ${fade}`}
      data-markdown-prose={density}
    >
      <Markdown remarkPlugins={[remarkGfm]} components={proseComponents(density)}>
        {content}
      </Markdown>
    </div>
  );
}