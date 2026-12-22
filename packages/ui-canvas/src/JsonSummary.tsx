import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { listBadge, objectBadge, summarizeScalar } from './json-shape.js';
import type { JsonShape, ScalarType } from './json-shape.js';

/**
 * A JSON artifact read as counts and first values — the card and reference sizes.
 *
 * The card cannot draw a whole tree, and it should not try: what an operator needs from a
 * JSON artifact at a glance is "how much is in it, and what does the top of it look like".
 * The shape rules live in `json-shape.ts`; this component is only their layout, so the tree
 * in the drawer and the summary on the card can never disagree about what an entry is.
 */
export interface JsonSummaryProps {
  shape: JsonShape;
  density: 'card' | 'reference';
  /**
   * The parsed value, when it is available. The shape alone carries counts, but a first-item
   * clue needs the values; without it the summary still draws its badges rather than lying.
   */
  value?: unknown;
}

/** The card keeps at most four top-level entries before it fades. */
const CARD_MAX_ENTRIES = 4;

/** A top-level array's first entries, as compact one-line clues. */
const CARD_MAX_ARRAY_ENTRIES = 3;

/** How much of a scalar the reference row prints before it ellipsizes. */
const REFERENCE_MAX_CHARS = 28;

const DENSITY_ROOT: Record<JsonSummaryProps['density'], string> = {
  card: 'max-h-[156px] overflow-hidden rounded-[4px] border border-border-step/50 bg-surface-sunken p-2',
  reference: 'max-h-[96px] overflow-hidden',
};

const CELL_CLASS: Record<JsonSummaryProps['density'], string> = {
  card: 'flex items-baseline justify-between gap-2 font-mono-sm text-mono-sm',
  reference: 'flex items-baseline justify-between gap-1.5 font-mono-sm text-mono-sm',
};

/**
 * A scalar's ink and type word, by JSON type.
 *
 * Exported within the package so `JsonSummary` and `JsonTreeView` share one map instead of
 * each keeping a copy that can drift from the theme tokens. (The shell's review modal still
 * carries its own copy outside this package's boundary.)
 */
export const SCALAR_INK: Record<ScalarType, string> = {
  string: 'text-json-string',
  number: 'text-json-number',
  boolean: 'text-json-boolean',
  null: 'text-json-null',
};

export const SCALAR_TYPE_LABEL: Record<ScalarType, string> = {
  string: '字符串',
  number: '数字',
  boolean: '布尔',
  null: 'null',
};

function truncate(text: string, max = REFERENCE_MAX_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function ScalarText(props: { value: unknown; max?: number }) {
  const summary = summarizeScalar(props.value);
  return (
    <span
      className={`${SCALAR_INK[summary.type]} ${
        summary.type === 'null' ? 'italic' : ''
      } min-w-0 truncate`}
      data-scalar-type={summary.type}
      title={summary.text}
    >
      {truncate(summary.text, props.max)}
    </span>
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A human-readable first value from an object: its `title`/`name`, else its first string field.
 * The old clue printed `{ } N 字段 title:` — a meaningless badge squeezed into a 276px row —
 * while the actual value is what tells the operator what the entry is.
 */
function objectFirstValue(entry: Record<string, unknown>): string | undefined {
  const keys = Object.keys(entry);
  const preferred = ['title', 'name'].find(
    (key) => typeof entry[key] === 'string' && (entry[key] as string).length > 0,
  );
  const key = preferred ?? keys.find((candidate) => typeof entry[candidate] === 'string');
  return key === undefined ? undefined : (entry[key] as string);
}

/** The one-line clue for an array entry: its first meaningful value, or a count for objects. */
function arrayEntryClue(entry: unknown): ReactNode {
  if (Array.isArray(entry)) {
    return <span className="text-text-secondary">{listBadge(entry.length)}</span>;
  }
  if (isPlainObject(entry)) {
    const text = objectFirstValue(entry);
    if (text === undefined) {
      return <span className="text-text-secondary">{objectBadge(Object.keys(entry).length)}</span>;
    }
    return (
      <span className="min-w-0 truncate" title={text}>
        {text}
      </span>
    );
  }
  return <ScalarText value={entry} />;
}

function EntryRow(props: {
  label: string;
  density: JsonSummaryProps['density'];
  children: ReactNode;
}) {
  return (
    <div className={CELL_CLASS[props.density]} data-json-summary-entry="true">
      <span className="shrink-0 text-json-key">{props.label}</span>
      <span className="min-w-0 truncate text-right">{props.children}</span>
    </div>
  );
}

function ObjectSummary(props: {
  shape: JsonShape & { kind: 'object' };
  density: JsonSummaryProps['density'];
  value?: unknown;
}) {
  const { shape, value } = props;
  const badge = objectBadge(shape.fieldCount);
  if (!isPlainObject(value)) {
    return (
      <p className="font-mono-sm text-mono-sm text-text-secondary" data-json-summary-badge="object">
        {badge}
      </p>
    );
  }
  const entries = Object.entries(value).slice(0, CARD_MAX_ENTRIES);
  return (
    <div className="space-y-1" data-json-summary-badge="object">
      <p className="font-mono-sm text-mono-sm text-text-secondary">{badge}</p>
      {entries.map(([key, entry], index) => {
        if (Array.isArray(entry)) {
          return (
            <div key={key} data-json-summary-field={key}>
              <EntryRow label={key} density={props.density}>
                <span className="shrink-0 text-text-secondary">{listBadge(entry.length)}</span>
              </EntryRow>
              {entry.length > 0 ? (
                <div
                  className="flex min-w-0 items-baseline pl-3 font-mono-sm text-mono-sm text-text-secondary"
                  data-json-summary-array-clue={key}
                >
                  {arrayEntryClue(entry[0])}
                </div>
              ) : null}
            </div>
          );
        }
        return (
          <EntryRow key={key} label={key} density={props.density}>
            {isPlainObject(entry) ? (
              <span className="text-text-secondary">{objectBadge(Object.keys(entry).length)}</span>
            ) : (
              <ScalarText
                value={entry}
                max={index === 0 ? REFERENCE_MAX_CHARS * 2 : REFERENCE_MAX_CHARS}
              />
            )}
          </EntryRow>
        );
      })}
    </div>
  );
}

function ArraySummary(props: { shape: JsonShape & { kind: 'array' }; value?: unknown }) {
  const { shape, value } = props;
  const entries = Array.isArray(value) ? value.slice(0, CARD_MAX_ARRAY_ENTRIES) : [];
  return (
    <div className="space-y-1" data-json-summary-badge="array">
      <p className="font-mono-sm text-mono-sm text-text-secondary">{listBadge(shape.entryCount)}</p>
      {entries.map((entry, index) => (
        <div
          key={String(index)}
          className="flex min-w-0 items-baseline gap-1.5 font-mono-sm text-mono-sm"
          data-json-summary-array-entry={String(index)}
        >
          <span className="shrink-0 text-text-muted">{String(index)}</span>
          <span className="min-w-0 truncate">{arrayEntryClue(entry)}</span>
        </div>
      ))}
    </div>
  );
}

function ScalarSummary(props: { value?: unknown }) {
  const summary = summarizeScalar(props.value);
  return (
    <p className="font-mono-sm text-mono-sm">
      <span className={`${SCALAR_INK[summary.type]} ${summary.type === 'null' ? 'italic' : ''}`}>
        {truncate(summary.text, 60)}
      </span>
    </p>
  );
}

/**
 * Whether the summary is taller than the height it was given.
 *
 * The fade is only applied when something is actually cut off: fading a four-entry summary
 * that fits made its last line look washed out for no reason. Measured after layout, the same
 * way the card's prose preview does it.
 */
function useOverflowing(deps: readonly unknown[]): {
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

export function JsonSummary(props: JsonSummaryProps) {
  const { shape, density, value } = props;
  const { ref, overflowing } = useOverflowing([shape, value, density]);
  return (
    <div
      ref={ref}
      className={`${DENSITY_ROOT[density]} font-mono-sm text-mono-sm ${
        overflowing ? 'card-text-fade' : ''
      }`}
      data-json-summary={density}
    >
      {shape.kind === 'object' ? (
        <ObjectSummary
          shape={shape}
          density={density}
          {...(value === undefined ? {} : { value })}
        />
      ) : shape.kind === 'array' ? (
        <ArraySummary shape={shape} {...(value === undefined ? {} : { value })} />
      ) : (
        <ScalarSummary {...(value === undefined ? {} : { value })} />
      )}
    </div>
  );
}