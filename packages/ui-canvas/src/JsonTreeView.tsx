import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  describeNode,
  listBadge,
  prettyJson,
  summarizeScalar,
} from './json-shape.js';
import type { JsonShape } from './json-shape.js';
import { SCALAR_INK, SCALAR_TYPE_LABEL } from './JsonSummary.js';

/**
 * A JSON artifact as a collapsible tree — the drawer and reference sizes.
 *
 * The tree is the surface that can show *all* of a JSON artifact honestly, which is why it
 * only appears where there is room for it. Two details are the product's own:
 *
 * - An object is drawn one field per line, never as a wall of table columns. A ten-field row
 *   squeezed into a 400px drawer is unreadable, so a uniform object array becomes one
 *   collapsible node per entry (`[0] 对象 · 10 字段`) instead of a single truncated table row.
 * - A large array is paged, not dumped. Showing 500 rows in a drawer is the same as showing
 *   none, so the first `ARRAY_PAGE_SIZE` entries are drawn and one button offers the rest.
 */
export interface JsonTreeViewProps {
  value: unknown;
  density: 'drawer' | 'reference';
}

/**
 * How many array entries the tree draws at once.
 *
 * One constant rather than a per-call number: the drawer and the reference card must page the
 * same way, and a 500-entry array must not become 500 DOM rows. A press of 展开更多 adds this
 * many again, so any length is reachable in the same number of presses per page.
 */
export const ARRAY_PAGE_SIZE = 40;

const DENSITY_ROOT: Record<JsonTreeViewProps['density'], string> = {
  drawer: 'font-mono-sm text-mono-sm',
  reference: 'font-label-sm text-label-sm',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function copyToClipboard(text: string): void {
  if (typeof navigator === 'undefined') return;
  const clipboard = navigator.clipboard;
  if (clipboard === undefined) return;
  void clipboard.writeText(text).catch(() => undefined);
}

/** The capsule that tells a node's container type or scalar type at a glance. */
function TypePill({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-[4px] border border-json-pill-border bg-json-pill-bg px-1 font-label-sm text-label-sm text-json-pill-ink">
      {children}
    </span>
  );
}

function nodePill(shape: JsonShape): string {
  if (shape.kind === 'object') {
    return shape.fieldCount === 0 ? '空对象' : `对象 · ${shape.fieldCount} 字段`;
  }
  if (shape.kind === 'array') return listBadge(shape.entryCount);
  return SCALAR_TYPE_LABEL[shape.type];
}

/** A scalar leaf: the JSON text, coloured by type, with a literal null italic. */
function ScalarValue({ value }: { value: unknown }) {
  const summary = summarizeScalar(value);
  return (
    <span
      className={`${SCALAR_INK[summary.type]} ${summary.type === 'null' ? 'italic' : ''}`}
      data-scalar-type={summary.type}
    >
      {summary.text}
    </span>
  );
}

/**
 * Roughly how much scalar text fits in three lines of the tree's monospace label.
 *
 * The tree wraps long values instead of clipping them, but a value spanning a screenful still
 * needs a way to stay out of the way; three lines is the preview height the product settles on.
 * jsdom cannot measure line height, so the fold is driven by a character/newline count — enough
 * to assert the expand/collapse toggle deterministically without a layout pass.
 */
const LONG_SCALAR_CHARS = 120;
const LONG_SCALAR_LINES = 3;

/** Whether a scalar should render a 展开 / 收起 toggle instead of a bare wrapped value. */
function isLongScalarText(text: string): boolean {
  return text.length > LONG_SCALAR_CHARS || text.split('\n').length > LONG_SCALAR_LINES;
}

/** A URL has no spaces to wrap on, so it needs `break-all` rather than `break-words`. */
function looksLikeUrl(value: unknown): boolean {
  return typeof value === 'string' && /^(?:https?:\/\/|www\.)/i.test(value);
}

/**
 * A scalar leaf: the JSON text wrapped naturally (never clipped with `truncate`), with a
 * line-clamped preview and a 展开 / 收起 toggle once it runs past roughly three lines.
 *
 * The full, untruncated text is always in the DOM — the clamp is purely visual — so the copy
 * button keeps handing over the original value no matter which state the leaf is in.
 */
function ScalarLeaf(props: { value: unknown; path: string }) {
  const { value, path } = props;
  const text = summarizeScalar(value).text;
  const long = isLongScalarText(text);
  const [expanded, setExpanded] = useState(false);
  const wrapClass = looksLikeUrl(value) ? 'break-all' : 'break-words';
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span
        className={`min-w-0 ${wrapClass} ${long && !expanded ? 'line-clamp-3' : ''}`.trim()}
        data-json-value="true"
        data-json-overflow={long ? (expanded ? 'expanded' : 'collapsed') : undefined}
        title={text}
      >
        <ScalarValue value={value} />
      </span>
      {long ? (
        <button
          type="button"
          aria-label={`${expanded ? '收起' : '展开'} ${path}`}
          aria-expanded={expanded}
          data-json-scalar-toggle="true"
          className="mt-0.5 self-start rounded-[3px] px-1 font-label-sm text-label-sm text-accent hover:bg-surface-sunken"
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((previous) => !previous);
          }}
        >
          {expanded ? '收起' : '展开'}
        </button>
      ) : null}
    </span>
  );
}

/** The per-node copy button, pinned to the right so it never splits a value. */
function CopyButton(props: {
  label: string;
  text: string;
  copyKey: string;
  copiedKey: string | null;
  onCopy(key: string, text: string): void;
}) {
  const { label, text, copyKey, copiedKey, onCopy } = props;
  const copied = copiedKey === copyKey;
  return (
    <button
      type="button"
      aria-label={`复制 ${label}`}
      className="ml-auto shrink-0 rounded-[3px] px-1 font-label-sm text-label-sm text-text-muted hover:bg-surface-sunken hover:text-text-secondary"
      onClick={(event) => {
        event.stopPropagation();
        onCopy(copyKey, text);
      }}
    >
      {copied ? '已复制' : '复制'}
    </button>
  );
}

interface BranchProps {
  name: string;
  /** The full JSON path, so a copied node says where it came from. */
  path: string;
  value: unknown;
  depth: number;
  density: JsonTreeViewProps['density'];
  copiedKey: string | null;
  onCopy(key: string, text: string): void;
  /** The top level opens by default; deeper levels start folded. */
  defaultOpen: boolean;
  index?: number;
}

function JsonBranch(props: BranchProps) {
  const { name, path, value, depth, density, copiedKey, onCopy, defaultOpen, index } = props;
  const shape = describeNode(value);
  const container = shape.kind === 'object' || shape.kind === 'array';
  const [open, setOpen] = useState(defaultOpen);
  const [visible, setVisible] = useState(ARRAY_PAGE_SIZE);
  // Copy the raw value: a string leaf hands over its unquoted text (matching the modal tree and
  // the issue's 「一键复制原文」), while numbers/booleans/null keep their JSON representation.
  const copyText =
    shape.kind === 'scalar'
      ? typeof value === 'string'
        ? value
        : summarizeScalar(value).text
      : prettyJson(value);

  const toggle = container ? (
    <button
      type="button"
      aria-label={`${open ? '折叠' : '展开'} ${name}`}
      aria-expanded={open}
      className="w-4 shrink-0 rounded-[3px] text-center font-label-sm text-label-sm text-text-muted hover:bg-surface-sunken hover:text-text-primary"
      onClick={() => setOpen((previous) => !previous)}
    >
      {open ? '▾' : '▸'}
    </button>
  ) : (
    <span className="w-4 shrink-0" aria-hidden="true" />
  );

  let children: ReactNode = null;
  if (open && shape.kind === 'object' && isPlainObject(value)) {
    children = Object.entries(value).map(([key, entry]) => (
      <JsonBranch
        key={key}
        name={key}
        path={`${path}.${key}`}
        value={entry}
        depth={depth + 1}
        density={density}
        copiedKey={copiedKey}
        onCopy={onCopy}
        defaultOpen={false}
      />
    ));
  } else if (open && shape.kind === 'array' && Array.isArray(value)) {
    children = value.slice(0, visible).map((entry, offset) => (
      <JsonBranch
        key={String(offset)}
        name={shape.uniformObjects ? `[${String(offset)}]` : String(offset)}
        path={`${path}[${String(offset)}]`}
        value={entry}
        depth={depth + 1}
        density={density}
        copiedKey={copiedKey}
        onCopy={onCopy}
        defaultOpen={shape.uniformObjects && offset < 2}
        index={offset}
      />
    ));
    if (value.length > visible) {
      children = (
        <>
          {children}
          <button
            type="button"
            className="my-1 rounded-[4px] border border-border-step bg-card-artifact px-1.5 py-0.5 font-label-sm text-label-sm text-accent hover:bg-surface-sunken"
            data-json-load-more="true"
            onClick={() => setVisible((previous) => previous + ARRAY_PAGE_SIZE)}
          >
            展开更多（还有 {value.length - visible} 项，共 {value.length} 项）
          </button>
        </>
      );
    }
  }

  const nameClass =
    index !== undefined ? 'shrink-0 text-text-muted' : 'shrink-0 text-json-key';

  return (
    <div className="py-0.5" data-json-node={shape.kind} data-json-path={path}>
      <div className="flex items-baseline gap-1.5">
        {toggle}
        <span className={nameClass}>{name}</span>
        <TypePill>{nodePill(shape)}</TypePill>
        {shape.kind === 'scalar' ? <ScalarLeaf value={value} path={path} /> : null}
        <CopyButton
          label={path}
          text={copyText}
          copyKey={path}
          copiedKey={copiedKey}
          onCopy={onCopy}
        />
      </div>
      {open && container ? (
        <div className="ml-2 border-l border-json-guide pl-3">{children}</div>
      ) : null}
    </div>
  );
}

export function JsonTreeView({ value, density }: JsonTreeViewProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const onCopy = (key: string, text: string): void => {
    copyToClipboard(text);
    setCopiedKey(key);
  };
  const rootShape = describeNode(value);

  return (
    <div className={DENSITY_ROOT[density]} data-json-tree={density}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-text-secondary">{nodePill(rootShape)}</span>
        <CopyButton
          label="全部 JSON"
          text={prettyJson(value)}
          copyKey="__all__"
          copiedKey={copiedKey}
          onCopy={onCopy}
        />
      </div>
      <JsonBranch
        name="根节点"
        path="$"
        value={value}
        depth={0}
        density={density}
        copiedKey={copiedKey}
        onCopy={onCopy}
        defaultOpen
      />
    </div>
  );
}