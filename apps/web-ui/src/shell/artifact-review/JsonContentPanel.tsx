import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react';
import {
  ARRAY_PAGE_SIZE,
  isObjectArray,
  listBadge,
  objectArrayCell,
  objectArrayColumns,
  objectBadge,
  prettyJson,
  setAtPath,
  summarizeScalar,
  validateJson,
} from '@secondloop/ui-canvas';
import type { ScalarType } from '@secondloop/ui-canvas';
import {
  computeScrollShadow,
  defaultExpandedKeys,
  collectContainerKeys,
  displayCellText,
  isLongCellText,
  isPlainObject,
  cellCopyText,
  pathKey,
  scalarTypeOf,
} from './json-content-utils.js';
import { isTopEscapeScope, pushEscapeScope } from '../modal-escape-scope.js';

/**
 * The shared, editable JSON body for every JSON review surface.
 *
 * It is the structure editor (top-level scalar cards, uniform-object tables, and a collapsible
 * tree for everything else) extracted from `JsonReviewModal` so Wave 2's multi-copy review can
 * reuse the exact same field UI. Three things changed while extracting, all of them
 * readability fixes for long content:
 *
 * - The `max-w-[720px]` / `px-12` envelope is gone: a JSON document with a wide `likes`-style
 *   column now uses the whole surface.
 * - Table cells no longer hard-`truncate`. A long value wraps (`break-all` for URLs), clamps to
 *   about three lines, and offers 「展开 / 收起」 plus a one-press copy of the raw value.
 * - The `#` row-number column is sticky-left and the table carries its own thin scrollbar and
 *   edge shadow hints, so the far-right columns are discoverable instead of silently cropped.
 *
 * Editing stays strict JSON: a value that does not parse keeps its error inline and never
 * commits. `readOnly` turns every edit / add affordance off while leaving view, expand, copy,
 * paging and the readable/raw switch available.
 */
export interface JsonContentPanelProps {
  /** The parsed JSON value to draw. */
  value: unknown;
  /** When true, disable every edit and add affordance (view / expand / copy / page remain). */
  readOnly?: boolean;
  /** Called with the new root value after an edit. Absent or `readOnly` makes the panel inert. */
  onChange?(next: unknown): void;
  /**
   * Changes whenever the underlying artifact changes (e.g. its source text or label). The
   * expanded set is reset to its defaults when this changes, so a new document does not
   * inherit the previous one's open branches.
   */
  resetKey?: string;
}

/**
 * Structured tables draw at most this many rows before paging.
 *
 * It is the one boundary between "all rows in the DOM" and "batched": laying 5,000 object rows
 * out as a table is a scroll that never finishes rendering. Kept exported because callers and
 * tests reference the exact page size.
 */
export const JSON_TABLE_PAGE_SIZE = 200;

const INPUT_CLASS =
  'h-9 w-full rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

const QUIET_BUTTON_CLASS =
  'h-6 shrink-0 rounded-[4px] border border-border bg-surface px-1.5 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken';

/** The per-cell micro buttons (expand / copy). */
const CELL_BUTTON_CLASS =
  'rounded-[3px] px-1 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken hover:text-text-primary';

/**
 * The hover/focus-revealed copy control on a table cell's top-right corner.
 *
 * Solid `bg-surface` + border + tiny shadow so it never lets the wrapped value bleed through;
 * `text-text-secondary` on `surface` measures 9.35:1 (light) / 9.19:1 (dark), comfortably AA,
 * unlike the old `text-text-muted` at `opacity-70` which the audit measured under 4.5:1.
 */
const CELL_OVERLAY_BUTTON_CLASS =
  'rounded-[4px] border border-border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary shadow-sm hover:bg-surface-sunken hover:text-text-primary focus:outline-none focus:ring-2 focus:ring-accent/25';

let inlineEditorSeq = 0;

/**
 * While an inline editor is open, claim Escape before the review shell can see it.
 *
 * A React synthetic `stopPropagation()` cannot stop a native `window` listener, and a
 * capture-phase listener would run before React's bubble handler — either way the shell's
 * Escape-to-close could fire mid-edit. So we (1) push a LIFO escape scope, which makes the
 * shell's `isTopEscapeScope(REVIEW_MODAL_ESCAPE_SCOPE)` check fail for as long as the editor is
 * open, and (2) register a capture-phase listener that cancels the edit and stops the event.
 * The first Escape therefore only leaves the editor; a later Escape (editor closed) reaches the
 * shell and closes the modal.
 */
function useInlineEditorEscape(active: boolean, onEscape: () => void): void {
  const handlerRef = useRef(onEscape);
  handlerRef.current = onEscape;
  useEffect(() => {
    if (!active) return;
    inlineEditorSeq += 1;
    const scope = `json-inline-editor-${String(inlineEditorSeq)}`;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      handlerRef.current();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      release();
    };
  }, [active]);
}

/** Blur-to-cancel Escape scope for an always-editable form field (top-level scalar card). */
function useFocusEscape(onEscape: () => void): { onFocus: () => void; onBlur: () => void } {
  const [active, setActive] = useState(false);
  useInlineEditorEscape(active, onEscape);
  return { onFocus: () => setActive(true), onBlur: () => setActive(false) };
}

/**
 * A thin, locally scoped scrollbar.
 *
 * The workbench has no global scrollbar restyle and must not gain one — a thin bar reads well
 * on the wide data table and badly on a code column. So the utilities live here, applied to
 * this container only, instead of a global rule.
 */
const THIN_SCROLLBAR_CLASS =
  '[scrollbar-width:thin] [&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-text-muted/70 [&::-webkit-scrollbar-track]:bg-transparent';

const SCALAR_INK: Record<ScalarType, string> = {
  string: 'text-json-string',
  number: 'text-json-number',
  boolean: 'text-json-boolean',
  null: 'text-json-null',
};

const TYPE_LABEL: Record<ScalarType, string> = {
  string: '字符串',
  number: '数字',
  boolean: '布尔',
  null: 'null',
};

function copyToClipboard(text: string): void {
  if (typeof navigator === 'undefined') return;
  const clipboard = navigator.clipboard;
  if (clipboard === undefined) return;
  void clipboard.writeText(text).catch(() => undefined);
}

/** 类型角标，颜色走 `--sl-json-pill-*`。 */
function TypePill({ children }: { children: string }) {
  return (
    <span className="shrink-0 rounded-[4px] border border-json-pill-border bg-json-pill-bg px-1 font-label-sm text-label-sm text-json-pill-ink">
      {children}
    </span>
  );
}

/** A textarea that grows to its content instead of capping at `rows={2}`. */
function AutoResizeTextarea(props: {
  value: string;
  ariaLabel: string;
  className: string;
  dataField?: string;
  onChange(value: string): void;
  onKeyDown?(event: ReactKeyboardEvent<HTMLTextAreaElement>): void;
  onFocus?(): void;
  onBlur?(): void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    element.style.height = 'auto';
    element.style.height = `${String(element.scrollHeight)}px`;
  }, [props.value]);
  return (
    <textarea
      ref={ref}
      aria-label={props.ariaLabel}
      {...(props.dataField === undefined ? {} : { 'data-json-field': props.dataField })}
      rows={1}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
      onKeyDown={props.onKeyDown}
      {...(props.onFocus === undefined ? {} : { onFocus: props.onFocus })}
      {...(props.onBlur === undefined ? {} : { onBlur: props.onBlur })}
      className={`${props.className} resize-none overflow-hidden`}
    />
  );
}

interface ScalarEditorProps {
  value: unknown;
  onCommit(value: unknown): void;
  onCancel(): void;
}

/**
 * A scalar leaf's in-place editor.
 *
 * Strings, numbers and booleans each get their own control; `null` / objects / arrays use a
 * JSON text box parsed strictly (a `null` is just legal JSON). Long strings and structured
 * values use an auto-growing textarea, so editing a full value never means a two-line slit.
 */
function ScalarEditor(props: ScalarEditorProps) {
  const value = props.value;
  const type = scalarTypeOf(value);
  const [text, setText] = useState(() =>
    type === 'string'
      ? (value as string)
      : type === 'number' || type === 'boolean'
        ? String(value)
        : prettyJson(value),
  );
  const [error, setError] = useState<string | null>(null);
  // Escape cancels this editor and is claimed before the shell can treat it as "close".
  useInlineEditorEscape(true, props.onCancel);

  if (type === 'boolean') {
    return (
      <select
        aria-label="编辑布尔值"
        data-scalar-editor="boolean"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          props.onCommit(event.target.value === 'true');
        }}
        className="h-8 rounded-lg border border-border bg-surface px-2 font-body-sm text-body-sm text-text-primary"
      >
        <option value="true">是</option>
        <option value="false">否</option>
      </select>
    );
  }

  const commit = (): void => {
    if (type === 'string') {
      props.onCommit(text);
      return;
    }
    if (type === 'number') {
      const next = Number(text);
      if (text.trim() === '' || Number.isNaN(next)) {
        setError('请输入数字');
        return;
      }
      props.onCommit(next);
      return;
    }
    // null / 对象 / 数组：严格按 JSON 字面量解析，非法就把错误留在格子里，绝不提交。
    const check = validateJson(text);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    props.onCommit(JSON.parse(text) as unknown);
  };

  const multiline =
    type === 'null' ||
    (type === 'string' && ((value as string).length > 40 || (value as string).includes('\n')));
  const editorClass =
    'w-full rounded-lg border border-border bg-surface px-2 py-1 font-mono-sm text-mono-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

  return (
    <div className="flex min-w-0 flex-col gap-1" data-scalar-editor={type}>
      {multiline ? (
        <AutoResizeTextarea
          ariaLabel="编辑 JSON 值"
          className={editorClass}
          value={text}
          onChange={(next) => {
            setText(next);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              props.onCancel();
            } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              commit();
            }
          }}
        />
      ) : (
        <input
          aria-label="编辑值"
          autoFocus
          type={type === 'number' ? 'number' : 'text'}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commit();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              props.onCancel();
            }
          }}
          className={editorClass}
        />
      )}
      {error === null ? null : (
        <span className="font-label-sm text-label-sm text-danger-ink">{error}</span>
      )}
      <span className="flex items-center gap-1">
        <button type="button" onClick={commit} className={QUIET_BUTTON_CLASS}>
          确定
        </button>
        <button type="button" onClick={props.onCancel} className={QUIET_BUTTON_CLASS}>
          取消
        </button>
      </span>
    </div>
  );
}

/** 树里的标量叶子：默认按类型着色显示，点一下就地编辑；`readOnly` 时是纯文本。 */
function LeafScalar(props: { value: unknown; readOnly: boolean; onCommit(value: unknown): void }) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  if (editing && !props.readOnly) {
    return (
      <ScalarEditor
        value={props.value}
        onCommit={(next) => {
          props.onCommit(next);
          setEditing(false);
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }
  const summary = summarizeScalar(props.value);
  // Copy the raw string (without JSON quotes); non-strings copy their summarized text.
  const rawText = typeof props.value === 'string' ? props.value : summary.text;
  const long = isLongCellText(rawText) && summary.type !== 'null';
  const className = `min-w-0 break-all text-left ${SCALAR_INK[summary.type]} ${
    summary.type === 'null' ? 'italic' : ''
  } ${long && !expanded ? 'line-clamp-3' : ''}`;
  const onCopy = (): void => {
    copyToClipboard(rawText);
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 1200);
  };
  const valueElement = props.readOnly ? (
    <span data-json-leaf="true" data-scalar-type={summary.type} className={className}>
      {summary.text}
    </span>
  ) : (
    <button
      type="button"
      data-json-edit-leaf="true"
      data-scalar-type={summary.type}
      onClick={() => setEditing(true)}
      title="点击编辑"
      className={`${className} hover:underline`}
    >
      {summary.text}
    </button>
  );
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-1.5">
      {valueElement}
      {long ? (
        <button
          type="button"
          data-json-leaf-toggle="true"
          onClick={() => setExpanded((previous) => !previous)}
          className={CELL_BUTTON_CLASS}
        >
          {expanded ? '收起' : '展开'}
        </button>
      ) : null}
      <button type="button" data-json-leaf-copy="true" onClick={onCopy} className={CELL_BUTTON_CLASS}>
        {copied ? '已复制' : '复制'}
      </button>
    </span>
  );
}

interface PathTreeProps {
  name: string;
  value: unknown;
  path: readonly (string | number)[];
  expanded: ReadonlySet<string>;
  readOnly: boolean;
  onToggle(path: readonly (string | number)[]): void;
  onEdit(path: readonly (string | number)[], value: unknown): void;
}

/**
 * 嵌套对象 / 非均质数组的可折叠树。
 *
 * 结构与 `ui-canvas` 的 `JsonTreeView` 同一套规则（角标文案、标量着色），但这里多两件事：
 * 叶子可直接编辑，以及大数组按 `ARRAY_PAGE_SIZE` 分批展开——把 500 项一次铺开既卡又读不完。
 */
function PathTree(props: PathTreeProps) {
  const [visible, setVisible] = useState(ARRAY_PAGE_SIZE);
  const shape = useMemo(() => describeShape(props.value), [props.value]);
  const key = pathKey(props.path);

  if (shape.kind === 'scalar') {
    return (
      <div
        className="flex items-baseline gap-1.5 py-0.5"
        data-json-node="scalar"
        data-json-path={key}
      >
        <span className="w-4 shrink-0" aria-hidden="true" />
        <span className="shrink-0 text-json-key">{props.name}</span>
        <TypePill>{TYPE_LABEL[shape.type]}</TypePill>
        <LeafScalar value={props.value} readOnly={props.readOnly} onCommit={(next) => props.onEdit(props.path, next)} />
      </div>
    );
  }

  const open = props.expanded.has(key);
  let children: ReactNode = null;
  if (open) {
    if (shape.kind === 'object') {
      const entries = Object.entries(props.value as Record<string, unknown>);
      children =
        entries.length === 0 ? (
          <p className="py-0.5 font-label-sm text-label-sm text-text-muted">空对象</p>
        ) : (
          entries.map(([childKey, child]) => (
            <PathTree
              key={childKey}
              name={childKey}
              value={child}
              path={[...props.path, childKey]}
              expanded={props.expanded}
              readOnly={props.readOnly}
              onToggle={props.onToggle}
              onEdit={props.onEdit}
            />
          ))
        );
    } else if (shape.entryCount === 0) {
      children = <p className="py-0.5 font-label-sm text-label-sm text-text-muted">空列表</p>;
    } else {
      const list = props.value as unknown[];
      const shown = list.slice(0, visible);
      children = (
        <>
          {shown.map((child, index) => (
            <PathTree
              key={String(index)}
              name={String(index)}
              value={child}
              path={[...props.path, index]}
              expanded={props.expanded}
              readOnly={props.readOnly}
              onToggle={props.onToggle}
              onEdit={props.onEdit}
            />
          ))}
          {list.length > visible ? (
            <button
              type="button"
              data-json-array-load-more="true"
              onClick={() => setVisible((previous) => previous + ARRAY_PAGE_SIZE)}
              className="my-1 rounded-[4px] border border-border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm text-accent hover:bg-surface-sunken"
            >
              展开更多（还有 {list.length - visible} 项，共 {list.length} 项）
            </button>
          ) : null}
        </>
      );
    }
  }

  return (
    <div className="py-0.5" data-json-node={shape.kind} data-json-path={key}>
      <div className="flex items-baseline gap-1.5">
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${open ? '折叠' : '展开'} ${props.name}`}
          onClick={() => props.onToggle(props.path)}
          className="w-4 shrink-0 rounded-[3px] text-center font-label-sm text-label-sm text-text-muted hover:bg-surface-sunken hover:text-text-primary"
        >
          {open ? '▾' : '▸'}
        </button>
        <span className="shrink-0 text-json-key">{props.name}</span>
        <TypePill>
          {shape.kind === 'object' ? objectBadge(shape.fieldCount) : listBadge(shape.entryCount)}
        </TypePill>
      </div>
      {open && children !== null ? (
        <div className="ml-2 border-l border-json-guide pl-3">{children}</div>
      ) : null}
    </div>
  );
}

/** 与 `describeNode` 同义，但只在本地缓存用，避免每次渲染重算 objectArrayColumns。 */
function describeShape(value: unknown): { kind: 'scalar'; type: ScalarType } | { kind: 'object'; fieldCount: number } | { kind: 'array'; entryCount: number } {
  if (Array.isArray(value)) return { kind: 'array', entryCount: value.length };
  if (isPlainObject(value)) return { kind: 'object', fieldCount: Object.keys(value).length };
  return { kind: 'scalar', type: scalarTypeOf(value) };
}

interface TableCellProps {
  cell: unknown;
  readOnly: boolean;
  path: readonly (string | number)[];
  onEdit(path: readonly (string | number)[], value: unknown): void;
}

/**
 * 一个表格单元格的阅读态。
 *
 * 阅读态不再硬 `truncate`：长内容换行、约三行截断并可 「展开 / 收起」，另有「复制」一键取原文。
 * 字符串去掉外层 JSON 双引号，`null` / 数字 / 布尔各用轻色区分，嵌套值按 JSON 摘要呈现。
 * 点击值本身进入严格 JSON 的编辑态；`readOnly` 时值为纯文本、不响应点击。
 */
function TableCell(props: TableCellProps) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const cell = props.cell;

  if (editing && !props.readOnly) {
    return (
      <ScalarEditor
        value={cell}
        onCommit={(next) => {
          props.onEdit(props.path, next);
          setEditing(false);
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }

  if (cell === undefined) {
    if (props.readOnly) {
      return (
        <span
          data-json-missing="true"
          title="字段缺失"
          className="block w-full text-left text-text-muted"
        >
          —
        </span>
      );
    }
    return (
      <button
        type="button"
        data-json-missing="true"
        data-json-cell-edit="true"
        onClick={() => setEditing(true)}
        title="字段缺失（点击补上）"
        className="block w-full text-left text-text-muted hover:underline"
      >
        —
      </button>
    );
  }

  const summary = summarizeScalar(cell);
  const isContainer = typeof cell === 'object' && cell !== null;
  const display = displayCellText(cell);
  const long = isLongCellText(display);
  const isUrlLike = typeof cell === 'string' && display.length > 40 && !/\s/u.test(display);
  const breakClass = isUrlLike ? 'break-all' : 'break-words';
  const ink = isContainer ? 'text-json-key' : SCALAR_INK[summary.type];
  const nullish = !isContainer && cell === null;
  const valueClass = `whitespace-pre-wrap ${breakClass} ${
    long && !expanded ? 'line-clamp-3' : 'block'
  } ${ink} ${nullish ? 'italic' : ''}`;

  const onCopy = (): void => {
    copyToClipboard(cellCopyText(cell));
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 1200);
  };

  const content = (
    <span
      data-json-cell-value="true"
      data-json-cell-expanded={expanded ? 'true' : 'false'}
      className={valueClass}
    >
      {display}
    </span>
  );

  const copyBar = (
    <div
      data-json-cell-copybar="true"
      className={`pointer-events-none absolute right-1.5 top-1.5 flex items-center gap-1 opacity-0 transition-opacity group-hover/cell:pointer-events-auto group-hover/cell:opacity-100 group-focus-within/cell:pointer-events-auto group-focus-within/cell:opacity-100${
        copied ? ' opacity-100 pointer-events-auto' : ''
      }`}
    >
      {long ? (
        <button
          type="button"
          data-json-cell-toggle="true"
          onClick={() => setExpanded((previous) => !previous)}
          className={CELL_OVERLAY_BUTTON_CLASS}
        >
          {expanded ? '收起' : '展开'}
        </button>
      ) : null}
      <button type="button" data-json-cell-copy="true" onClick={onCopy} className={CELL_OVERLAY_BUTTON_CLASS}>
        {copied ? '已复制' : '复制'}
      </button>
    </div>
  );

  if (props.readOnly) {
    return (
      <>
        <div className="min-w-0" data-json-cell-type={isContainer ? 'container' : summary.type}>
          {nullish ? (
            <span data-json-null="true" data-scalar-type="null" className={valueClass}>
              {display}
            </span>
          ) : (
            content
          )}
        </div>
        {copyBar}
      </>
    );
  }

  return (
    <>
      <div className="min-w-0" data-json-cell-type={isContainer ? 'container' : summary.type}>
        <button
          type="button"
          data-json-cell-edit="true"
          {...(nullish
            ? { 'data-json-null': 'true', 'data-scalar-type': 'null' }
            : isContainer
              ? {}
              : { 'data-scalar-type': summary.type })}
          onClick={() => setEditing(true)}
          title={nullish ? 'null（点击编辑）' : '点击编辑'}
          className={`block w-full text-left${nullish ? ' italic' : ''}`}
        >
          {content}
        </button>
      </div>
      {copyBar}
    </>
  );
}

/** Track whether a horizontal scroller has hidden content on either edge. */
function useHorizontalScrollShadow(): {
  ref: RefObject<HTMLDivElement | null>;
  left: boolean;
  right: boolean;
} {
  const ref = useRef<HTMLDivElement>(null);
  const [shadow, setShadow] = useState({ left: false, right: false });
  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const update = (): void =>
      setShadow(
        computeScrollShadow({
          scrollLeft: element.scrollLeft,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        }),
      );
    update();
    element.addEventListener('scroll', update, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(update);
      observer.observe(element);
      // Column-width changes resize the inner table without resizing the scroller box; observe
      // it too so the edge shadows stay correct when only the columns change.
      const table = element.querySelector('table');
      if (table !== null) observer.observe(table);
    }
    return () => {
      element.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, []);
  return { ref, ...shadow };
}

interface ObjectArrayTableProps {
  rows: readonly unknown[];
  path: readonly (string | number)[];
  readOnly: boolean;
  onEdit(path: readonly (string | number)[], value: unknown): void;
}

/** 对象数组的结构化表格：列头取有序并集，`#` 列吸左、横向细滚动 + 边缘渐变，超 200 行分批。 */
function ObjectArrayTable(props: ObjectArrayTableProps) {
  const columns = useMemo(() => objectArrayColumns(props.rows), [props.rows]);
  const [visible, setVisible] = useState(JSON_TABLE_PAGE_SIZE);
  const { ref, left, right } = useHorizontalScrollShadow();
  const shown = props.rows.length <= visible ? props.rows : props.rows.slice(0, visible);
  const remaining = props.rows.length - shown.length;

  return (
    <div data-json-table="true" data-json-row-count={props.rows.length} className="min-w-0">
      <div className="relative">
        <div
          ref={ref}
          data-json-table-scroll="true"
          className={`max-h-[52vh] overflow-auto rounded-lg border border-table-border ${THIN_SCROLLBAR_CLASS}`}
        >
          <table className="min-w-max border-collapse">
            <thead className="sticky top-0 z-20 bg-table-header-bg">
              <tr>
                <th
                  scope="col"
                  data-json-row-number="true"
                  className="sticky left-0 z-30 border-b border-r border-table-border bg-table-header-bg px-2 py-1 text-left font-label-sm text-label-sm text-text-muted shadow-[2px_0_5px_-2px_rgba(15,23,42,0.22)]"
                >
                  #
                </th>
                {columns.map((column) => (
                  <th
                    key={column}
                    scope="col"
                    data-json-column={column}
                    className="whitespace-nowrap border-b border-table-border px-2 py-1 text-left font-label-sm text-label-sm text-json-key"
                  >
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((row, index) => (
                <tr
                  key={String(index)}
                  data-json-table-row={String(index)}
                  className="group odd:bg-table-stripe hover:bg-table-row-hover"
                >
                  <td
                    data-json-row-number="true"
                    className="sticky left-0 z-10 border-b border-r border-table-border bg-surface px-2 py-1 align-top font-mono-sm text-mono-sm text-text-muted shadow-[2px_0_5px_-2px_rgba(15,23,42,0.18)] group-hover:bg-table-row-hover"
                  >
                    {index}
                  </td>
                  {columns.map((column) => (
                    <td
                      key={column}
                      className="group/cell relative max-w-[320px] border-b border-table-border px-2 py-1 align-top font-mono-sm text-mono-sm"
                    >
                      <TableCell
                        cell={objectArrayCell(row, column)}
                        readOnly={props.readOnly}
                        path={[...props.path, index, column]}
                        onEdit={props.onEdit}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {left ? (
          <div
            data-json-scroll-shadow="left"
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 w-8 rounded-l-lg bg-gradient-to-r from-text-primary/25 to-transparent"
          />
        ) : null}
        {right ? (
          <div
            data-json-scroll-shadow="right"
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-8 rounded-r-lg bg-gradient-to-l from-text-primary/25 to-transparent"
          />
        ) : null}
      </div>
      {remaining > 0 ? (
        <button
          type="button"
          data-json-load-more="true"
          onClick={() => setVisible((previous) => previous + JSON_TABLE_PAGE_SIZE)}
          className="mt-1 rounded-[4px] border border-border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm text-accent hover:bg-surface-sunken"
        >
          加载更多（还有 {remaining} 行，共 {props.rows.length} 行）
        </button>
      ) : null}
    </div>
  );
}

/** 顶层标量字段：字段名 + 按类型分派的输入控件（`readOnly` 时只读文本）。 */
function ScalarFieldCard(props: {
  name: string;
  value: string | number | boolean;
  readOnly: boolean;
  onChange(next: unknown): void;
}) {
  const { name, value, readOnly } = props;
  // Escape while focused here leaves the field (blurs) rather than closing the modal.
  const focusEscape = useFocusEscape(() => {
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  });
  return (
    <div className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3">
      <div className="mb-1 font-label-sm text-label-sm text-text-secondary">{name}</div>
      {readOnly ? (
        <div
          data-json-field={name}
          data-json-field-readonly="true"
          className="whitespace-pre-wrap break-words font-body-sm text-body-sm text-text-primary"
        >
          {typeof value === 'string' ? value : String(value)}
        </div>
      ) : typeof value === 'string' ? (
        <AutoResizeTextarea
          ariaLabel={name}
          dataField={name}
          className={INPUT_CLASS}
          value={value}
          onChange={(next) => props.onChange(next)}
          onFocus={focusEscape.onFocus}
          onBlur={focusEscape.onBlur}
        />
      ) : typeof value === 'number' ? (
        <input
          type="number"
          value={value}
          data-json-field={name}
          onChange={(event) =>
            props.onChange(event.target.value === '' ? 0 : Number(event.target.value))
          }
          className={INPUT_CLASS}
        />
      ) : (
        <label className="inline-flex items-center gap-2 font-body-sm text-body-sm text-text-primary">
          <input
            type="checkbox"
            checked={value}
            data-json-field={name}
            onChange={(event) => props.onChange(event.target.checked)}
            className="h-4 w-4 rounded border-border text-accent focus:ring-accent/30"
          />
          {value ? '是' : '否'}
        </label>
      )}
    </div>
  );
}

/** 容器卡片：对象数组直接成表，其余容器成树。 */
function ContainerSection(props: {
  name: string;
  value: unknown;
  path: readonly (string | number)[];
  expanded: ReadonlySet<string>;
  readOnly: boolean;
  onToggle(path: readonly (string | number)[]): void;
  onEdit(path: readonly (string | number)[], value: unknown): void;
}) {
  if (isObjectArray(props.value)) {
    const rows = props.value as unknown[];
    return (
      <div
        className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3"
        data-json-field-table={props.name}
      >
        <div className="mb-2 flex items-center gap-2">
          <span className="font-label-sm text-label-sm text-text-secondary">{props.name}</span>
          <TypePill>{listBadge(rows.length)}</TypePill>
        </div>
        <ObjectArrayTable rows={rows} path={props.path} readOnly={props.readOnly} onEdit={props.onEdit} />
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3">
      <PathTree
        name={props.name}
        value={props.value}
        path={props.path}
        expanded={props.expanded}
        readOnly={props.readOnly}
        onToggle={props.onToggle}
        onEdit={props.onEdit}
      />
    </div>
  );
}

export function JsonContentPanel(props: JsonContentPanelProps) {
  const readOnly = props.readOnly === true;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(defaultExpandedKeys(props.value)),
  );
  const valueRef = useRef(props.value);
  valueRef.current = props.value;
  useEffect(() => {
    setExpanded(new Set(defaultExpandedKeys(valueRef.current)));
    // Only reset when the caller says a different artifact is loaded, never on every edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.resetKey]);

  const editAt = (path: readonly (string | number)[], next: unknown): void => {
    if (readOnly) return;
    props.onChange?.(setAtPath(props.value, path, next));
  };
  const togglePath = (path: readonly (string | number)[]): void => {
    const key = pathKey(path);
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const expandAll = (): void => setExpanded(new Set(collectContainerKeys(props.value)));
  const collapseAll = (): void => setExpanded(new Set());
  const [copiedAll, setCopiedAll] = useState(false);
  const copyAll = (): void => {
    copyToClipboard(prettyJson(props.value));
    setCopiedAll(true);
    globalThis.setTimeout(() => setCopiedAll(false), 1200);
  };

  const rootValue = props.value;
  const rootHasContainers =
    Array.isArray(rootValue) ||
    (isPlainObject(rootValue) &&
      Object.values(rootValue).some((entry) => isPlainObject(entry) || Array.isArray(entry)));

  return (
    <div data-json-content-panel="true" className="flex w-full min-w-0 flex-col gap-space-sm">
      {rootHasContainers ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-label-sm text-label-sm text-text-secondary">
            {readOnly
              ? '只读查看：可展开字段、表格单元格与翻页，但不能编辑。'
              : '直接改字段与表格单元格，保存时写回整份 JSON。'}
          </p>
          <div className="inline-flex items-center gap-1.5">
            <button type="button" data-json-copy-all="true" onClick={copyAll} className={QUIET_BUTTON_CLASS}>
              {copiedAll ? '已复制' : '复制原文'}
            </button>
            <button type="button" data-json-expand-all="true" onClick={expandAll} className={QUIET_BUTTON_CLASS}>
              全部展开
            </button>
            <button type="button" data-json-collapse-all="true" onClick={collapseAll} className={QUIET_BUTTON_CLASS}>
              全部折叠
            </button>
          </div>
        </div>
      ) : null}

      {isPlainObject(rootValue) ? (
        Object.entries(rootValue).length === 0 ? (
          <p className="font-body-sm text-body-sm text-text-muted">这个 JSON 没有字段。</p>
        ) : (
          Object.entries(rootValue).map(([key, field]) => {
            if (typeof field === 'string' || typeof field === 'number' || typeof field === 'boolean') {
              return (
                <ScalarFieldCard
                  key={key}
                  name={key}
                  value={field}
                  readOnly={readOnly}
                  onChange={(next) => editAt([key], next)}
                />
              );
            }
            return (
              <ContainerSection
                key={key}
                name={key}
                value={field}
                path={[key]}
                expanded={expanded}
                readOnly={readOnly}
                onToggle={togglePath}
                onEdit={editAt}
              />
            );
          })
        )
      ) : Array.isArray(rootValue) ? (
        isObjectArray(rootValue) ? (
          <div className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3">
            <ObjectArrayTable rows={rootValue} path={[]} readOnly={readOnly} onEdit={editAt} />
          </div>
        ) : (
          <div className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3">
            <PathTree
              name="根节点"
              value={rootValue}
              path={[]}
              expanded={expanded}
              readOnly={readOnly}
              onToggle={togglePath}
              onEdit={editAt}
            />
          </div>
        )
      ) : (
        <div className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3">
          <div className="mb-1 font-label-sm text-label-sm text-text-secondary">根节点</div>
          <LeafScalar value={rootValue} readOnly={readOnly} onCommit={(next) => editAt([], next)} />
        </div>
      )}
    </div>
  );
}
