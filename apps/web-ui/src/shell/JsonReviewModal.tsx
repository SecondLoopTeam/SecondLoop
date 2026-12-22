import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';
import { ReviewReferenceSidebar } from './ReviewReferenceSidebar.js';
import {
  ArtifactDiffView,
  describeNode,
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
import { diffJsonText } from '../lib/textDiff.js';

/**
 * The structured-JSON review.
 *
 * JSON is not "text that happens to have braces": the operator judges it field by field, so
 * the default body is a structure editor. Three shapes, each at its own surface:
 *
 * - top-level scalars are a card each with the input its type deserves;
 * - a uniform object array is a data table — every row drawn, columns from the ordered key
 *   union, a literal `null` italic and a missing field a weakened `—`, and no cell truncated;
 * - nested objects and non-uniform arrays are a collapsible tree with type/count badges,
 *   syntax colouring and editable leaves.
 *
 * Every edit goes through `setAtPath`, so the whole document is merged back together and the
 * save writes one JSON string through the same draft channel as text. The raw tab starts from
 * `prettyJson` and refuses to save a body that does not parse; the compare tab pretty-prints
 * both sides before diffing so a change is a readable line, not a single unreadable one-liner.
 */
export interface JsonReviewModalProps {
  label: string;
  /** The artifact's raw JSON text. */
  text: string;
  manual: boolean;
  waitingApproval: boolean;
  previewError?: string;
  onRetryPreview?(): void;
  upstream: ReadonlyArray<import('./ReviewReferenceSidebar.js').UpstreamReferenceView>;
  sharedSettings: ReadonlyArray<{ key: string; value: string }>;
  /** Read-only shared material list (Issue #33); optional so older callers keep working. */
  sharedAssets?: ReadonlyArray<import('./ReviewReferenceSidebar.js').SharedAssetView>;
  sourceLabel?: string;
  onChange(text: string): void;
  onApprove(): void;
  onReject(instruction: string): void;
  onSaveOnly(): void;
  onRestore(): void;
  onClose(): void;
  busy: boolean;
  /** 打开即定位到的页签；'readable' 对应「字段表单」。缺省字段表单。 */
  initialTab?: 'readable' | 'raw' | 'compare';
  /** 已由 App 拉取的 AI 原稿内容（对比基线）。 */
  aiOriginal?: { text?: string; json?: unknown } | null;
  /** AI 原稿仍在读取中。 */
  aiOriginalLoading?: boolean;
  /**
   * 该节点是否存在不可变的 AI 原稿（`aiOriginalArtifactId !== undefined`）。
   * 「对比 / 恢复 AI 原稿」一律以此为守卫，不能只凭 `manual`。
   */
  hasAiOriginal?: boolean;
}

type JsonTab = 'form' | 'raw' | 'compare';

/** 顶部三页签：字段表单 / 原始文本 / 对比 AI 原稿。 */
const JSON_TABS: ReadonlyArray<{ id: JsonTab; label: string }> = [
  { id: 'form', label: '字段表单' },
  { id: 'raw', label: '原始文本' },
  { id: 'compare', label: '对比 AI 原稿' },
];

/**
 * 结构化表格一次画出的行数。
 *
 * 200 行以内只有纵向滚动，全部行都在 DOM 里；超过就按这个常量分批展开——把 5000 行对象
 * 一次性铺成表格，滚动会卡到没法审。它同时是「全量行」与「分批」的唯一边界，不再散落在
 * 各处写成魔法数字。
 */
export const JSON_TABLE_PAGE_SIZE = 200;

const INPUT_CLASS =
  'h-9 w-full rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

/** 雨露均沾的小按钮（树/表格里的次级操作）。 */
const QUIET_BUTTON_CLASS =
  'h-6 shrink-0 rounded-[4px] border border-border bg-surface px-1.5 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken';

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

/** 把 `aiOriginal` 归一成 JSON 值；优先用已解析的 json，否则尝试解析原稿文本。 */
function resolveAiJson(original: { text?: string; json?: unknown } | null | undefined): {
  present: boolean;
  value: unknown;
} {
  if (original === null || original === undefined) return { present: false, value: undefined };
  if (original.json !== undefined) return { present: true, value: original.json };
  if (typeof original.text === 'string') {
    try {
      return { present: true, value: JSON.parse(original.text) as unknown };
    } catch {
      return { present: false, value: undefined };
    }
  }
  return { present: false, value: undefined };
}

type ParseResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

export function parseDraft(draft: string): ParseResult {
  try {
    return { ok: true, value: JSON.parse(draft) as unknown };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

/** 外部文本的呈现形态：能解析就格式化（2 空格），不能解析就原样保留交给错误提示。 */
function formatDraft(text: string): string {
  const parsed = parseDraft(text);
  return parsed.ok ? prettyJson(parsed.value) : text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scalarType(value: unknown): ScalarType {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'null';
}

/** 树/展开状态用的稳定路径键。 */
function pathKey(path: readonly (string | number)[]): string {
  return JSON.stringify(path);
}

/** 收集全部容器路径（对象与数组），供「全部展开」使用。 */
function collectContainerKeys(value: unknown, path: readonly (string | number)[]): string[] {
  if (Array.isArray(value)) {
    const keys = [pathKey(path)];
    value.forEach((entry, index) => keys.push(...collectContainerKeys(entry, [...path, index])));
    return keys;
  }
  if (isPlainObject(value)) {
    const keys = [pathKey(path)];
    for (const [key, entry] of Object.entries(value)) {
      keys.push(...collectContainerKeys(entry, [...path, key]));
    }
    return keys;
  }
  return [];
}

/** 默认只展开顶层容器：深层节点留给操作者点开，避免一屏铺满。 */
function defaultExpandedKeys(value: unknown): string[] {
  if (isPlainObject(value)) {
    const keys: string[] = [];
    for (const [key, entry] of Object.entries(value)) {
      if (isPlainObject(entry) || Array.isArray(entry)) keys.push(pathKey([key]));
    }
    return keys;
  }
  if (Array.isArray(value)) return [pathKey([])];
  return [];
}

/** 类型角标，颜色走 `--sl-json-pill-*`。 */
function TypePill({ children }: { children: string }) {
  return (
    <span className="shrink-0 rounded-[4px] border border-json-pill-border bg-json-pill-bg px-1 font-label-sm text-label-sm text-json-pill-ink">
      {children}
    </span>
  );
}

interface ScalarEditorProps {
  value: unknown;
  onCommit(value: unknown): void;
  onCancel(): void;
}

/**
 * 一个标量叶子的就地编辑器。
 *
 * 编辑器按值类型分派：字符串、数字与布尔各用自己的控件，`null` / 对象 / 数组用一个 JSON
 * 文本框（`null` 也只是一段合法 JSON）。长字符串与结构值用多行框，这样「查看完整内容」与
 * 「编辑」是同一个动作，不会像旧版那样把值截到 80 字。
 */
function ScalarEditor(props: ScalarEditorProps) {
  const value = props.value;
  const type = scalarType(value);
  const [text, setText] = useState(() =>
    type === 'string'
      ? (value as string)
      : type === 'number' || type === 'boolean'
        ? String(value)
        : prettyJson(value),
  );
  const [error, setError] = useState<string | null>(null);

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
    // null / 对象 / 数组：按 JSON 字面量解析，非法就地把错误留在格子里。
    const check = validateJson(text);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    props.onCommit(JSON.parse(text) as unknown);
  };

  const multiline =
    type === 'null' || (type === 'string' && (value as string).length > 40);
  const editorClass =
    'w-full rounded-lg border border-border bg-surface px-2 py-1 font-mono-sm text-mono-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

  return (
    <div className="flex min-w-0 flex-col gap-1" data-scalar-editor={type}>
      {multiline ? (
        <textarea
          aria-label="编辑 JSON 值"
          autoFocus
          rows={2}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              props.onCancel();
            } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              commit();
            }
          }}
          className={editorClass}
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
              props.onCancel();
            }
          }}
          className={editorClass}
        />
      )}
      {error === null ? null : (
        <span className="font-label-sm text-label-sm text-danger">{error}</span>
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

/** 树里的标量叶子：默认按类型着色显示，点一下就地编辑。 */
function LeafScalar(props: { value: unknown; onCommit(value: unknown): void }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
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
  return (
    <button
      type="button"
      data-json-edit-leaf="true"
      data-scalar-type={summary.type}
      onClick={() => setEditing(true)}
      title="点击编辑"
      className={`min-w-0 break-all text-left hover:underline ${SCALAR_INK[summary.type]} ${
        summary.type === 'null' ? 'italic' : ''
      }`}
    >
      {summary.text}
    </button>
  );
}

interface PathTreeProps {
  name: string;
  value: unknown;
  path: readonly (string | number)[];
  expanded: ReadonlySet<string>;
  onToggle(path: readonly (string | number)[]): void;
  onEdit(path: readonly (string | number)[], value: unknown): void;
}

/**
 * 嵌套对象 / 非均质数组的可折叠树。
 *
 * 结构与 `ui-canvas` 的 `JsonTreeView` 同一套规则（角标文案、标量着色、缺列 `—`），但这里
 * 多两件事：叶子可直接编辑，以及一次「全部展开 / 全部折叠」——审校要改值，而展示组件不该
 * 长编辑能力。
 */
function PathTree(props: PathTreeProps) {
  const shape = describeNode(props.value);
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
        <LeafScalar value={props.value} onCommit={(next) => props.onEdit(props.path, next)} />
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
              onToggle={props.onToggle}
              onEdit={props.onEdit}
            />
          ))
        );
    } else if (shape.entryCount === 0) {
      children = <p className="py-0.5 font-label-sm text-label-sm text-text-muted">空列表</p>;
    } else {
      children = (props.value as unknown[]).map((child, index) => (
        <PathTree
          key={String(index)}
          name={String(index)}
          value={child}
          path={[...props.path, index]}
          expanded={props.expanded}
          onToggle={props.onToggle}
          onEdit={props.onEdit}
        />
      ));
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

interface TableCellProps {
  cell: unknown;
  path: readonly (string | number)[];
  onEdit(path: readonly (string | number)[], value: unknown): void;
}

/**
 * 一个表格单元格。
 *
 * 三种事实必须一眼可分：字段缺失（`objectArrayCell` 返回 `undefined`）画成弱化 `—`；字面
 * `null` 画成斜体 `null`；其余按标量类型着色。单元格只显示一行，完整内容放在 `title` 里，
 * 点开编辑器则直接看到全文——宽列不会被截成 80 字的谜语。缺列的 `—` 现在也可点击补上
 * 字段（P2-5），击入的键经 `setAtPath` 写回整份 JSON，不再是一个不可改的占位符。
 */
function TableCell(props: TableCellProps) {
  const [editing, setEditing] = useState(false);
  const { cell } = props;

  if (editing) {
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
    return (
      <button
        type="button"
        data-json-missing="true"
        data-json-cell-edit="true"
        onClick={() => setEditing(true)}
        title="字段缺失（点击补上）"
        className="block w-full truncate text-left text-text-muted hover:underline"
      >
        —
      </button>
    );
  }

  if (cell === null) {
    return (
      <button
        type="button"
        data-json-null="true"
        data-json-cell-edit="true"
        onClick={() => setEditing(true)}
        title="null（点击编辑）"
        className="block w-full truncate text-left italic text-json-null"
      >
        null
      </button>
    );
  }

  if (typeof cell !== 'string' && typeof cell !== 'number' && typeof cell !== 'boolean') {
    const full = prettyJson(cell);
    return (
      <button
        type="button"
        data-json-cell-edit="true"
        onClick={() => setEditing(true)}
        title={full}
        className="block w-full truncate text-left text-json-key"
      >
        {full}
      </button>
    );
  }

  const summary = summarizeScalar(cell);
  return (
    <button
      type="button"
      data-json-cell-edit="true"
      data-scalar-type={summary.type}
      onClick={() => setEditing(true)}
      title={summary.text}
      className={`block w-full truncate text-left ${SCALAR_INK[summary.type]}`}
    >
      {summary.text}
    </button>
  );
}

interface ObjectArrayTableProps {
  rows: readonly unknown[];
  path: readonly (string | number)[];
  onEdit(path: readonly (string | number)[], value: unknown): void;
}

/** 对象数组的结构化表格：列头取有序并集，纵向滚动 + 宽列横向滚动，超 200 行分批。 */
function ObjectArrayTable(props: ObjectArrayTableProps) {
  const columns = useMemo(() => objectArrayColumns(props.rows), [props.rows]);
  const [visible, setVisible] = useState(JSON_TABLE_PAGE_SIZE);
  const shown = props.rows.length <= visible ? props.rows : props.rows.slice(0, visible);
  const remaining = props.rows.length - shown.length;

  return (
    <div data-json-table="true" data-json-row-count={props.rows.length} className="min-w-0">
      <div className="max-h-[52vh] overflow-auto rounded-lg border border-table-border">
        <table className="min-w-max border-collapse">
          <thead className="sticky top-0 bg-table-header-bg">
            <tr>
              <th
                scope="col"
                className="border-b border-table-border px-2 py-1 text-left font-label-sm text-label-sm text-text-muted"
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
                className="odd:bg-table-stripe hover:bg-table-row-hover"
              >
                <td className="border-b border-table-border px-2 py-1 align-top font-mono-sm text-mono-sm text-text-muted">
                  {index}
                </td>
                {columns.map((column) => (
                  <td
                    key={column}
                    className="max-w-[320px] border-b border-table-border px-2 py-1 align-top font-mono-sm text-mono-sm"
                  >
                    <TableCell
                      cell={objectArrayCell(row, column)}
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

/** 顶层标量字段：字段名 + 按类型分派的输入控件（保留旧的 string / number / boolean 分派）。 */
function ScalarFieldCard(props: {
  name: string;
  value: string | number | boolean;
  onChange(next: unknown): void;
}) {
  const { name, value } = props;
  return (
    <div className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3">
      <div className="mb-1 font-label-sm text-label-sm text-text-secondary">{name}</div>
      {typeof value === 'string' ? (
        <input
          type="text"
          value={value}
          data-json-field={name}
          onChange={(event) => props.onChange(event.target.value)}
          className={INPUT_CLASS}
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
        <ObjectArrayTable rows={rows} path={props.path} onEdit={props.onEdit} />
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
        onToggle={props.onToggle}
        onEdit={props.onEdit}
      />
    </div>
  );
}

export function JsonReviewModal(props: JsonReviewModalProps) {
  const [mode, setMode] = useState<'form' | 'raw'>('form');
  const [comparing, setComparing] = useState<boolean>(
    () => props.initialTab === 'compare' && parseDraft(props.text).ok,
  );
  const [draft, setDraft] = useState(() => formatDraft(props.text));
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    const initial = parseDraft(props.text);
    return new Set(initial.ok ? defaultExpandedKeys(initial.value) : []);
  });
  const parsed = parseDraft(draft);
  // 效应里要读到「当前草稿是否合法」，但不能把它写进依赖（否则每次击键都会重放页签同步）。
  const draftValidRef = useRef(parsed.ok);
  draftValidRef.current = parsed.ok;

  useEffect(() => {
    // 原始文本页签默认以 2 空格格式化呈现；非法 JSON 保持原文，错误交给就地提示。
    const next = parseDraft(props.text);
    if (next.ok) {
      setDraft(prettyJson(next.value));
      return;
    }
    setDraft(props.text);
  }, [props.text]);

  // 外部再次要求定位到某个页签时同步过去。畸形正文只有原始文本可信，无论请求哪个
  // 页签都停在原文编辑，否则修正正文时会突然跳到别的页签。
  useEffect(() => {
    if (props.initialTab === undefined) return;
    if (!draftValidRef.current) {
      setComparing(false);
      setMode('raw');
      return;
    }
    if (props.initialTab === 'compare') {
      setComparing(true);
    } else if (props.initialTab === 'readable') {
      setComparing(false);
      setMode('form');
    } else if (props.initialTab === 'raw') {
      setComparing(false);
      setMode('raw');
    }
  }, [props.initialTab]);

  // 换了产物内容就重置展开状态：上一份 JSON 的路径与这一份无关。
  useEffect(() => {
    const next = parseDraft(props.text);
    setExpanded(new Set(next.ok ? defaultExpandedKeys(next.value) : []));
  }, [props.text, props.label]);

  // 正文无法解析时唯一的可信界面是原始文本：字段表单页签不可能画出不存在的结构，
  // 所以降级时把状态机本身同步到「原始文本」（不只是由 parsed.ok 推导高亮），这样
  // 操作者把非法原文改回合法时页签仍停在原文编辑，textarea 不会被卸载、焦点不丢
  // （P2-9 / P2-10）。
  useEffect(() => {
    if (parsed.ok) return;
    setMode('raw');
    setComparing(false);
  }, [parsed.ok]);

  const validation = validateJson(draft);
  // 状态机已在上面的 effect 同步；这里的兜底保证首帧 / 外部文本突变时高亮也不和内容错位。
  const tab: JsonTab = !parsed.ok ? 'raw' : comparing ? 'compare' : mode;
  const selectTab = (next: JsonTab): void => {
    // 畸形正文只有原始文本可看可改：其它页签点击不改变状态机，避免修正后跳到别的页签。
    if (!parsed.ok && next !== 'raw') return;
    if (next === 'compare') {
      setComparing(true);
    } else {
      if (next === 'raw') {
        // 进入原始文本页签时再格式化一次，保证它以 2 空格开场；手改的非法文本不会被吞掉。
        const current = parseDraft(draft);
        if (current.ok) setDraft(prettyJson(current.value));
      }
      setComparing(false);
      setMode(next);
    }
  };

  const parsedText = useMemo(() => parseDraft(props.text), [props.text]);
  /*
   * 改动按语义判断：结构化编辑与原始文本都序列化成 pretty JSON，只比字面会把「同样的内容
   * 排版不同」误报成未保存改动，也让保存按钮永远亮着。
   */
  const changed = useMemo(() => {
    if (!parsed.ok) return draft !== props.text;
    return !(
      parsedText.ok && JSON.stringify(parsedText.value) === JSON.stringify(parsed.value)
    );
  }, [draft, parsed, parsedText, props.text]);

  // A malformed body has no structure to draw: the raw editor takes over.
  const showForm = tab === 'form' && parsed.ok;

  const aiJson = resolveAiJson(props.aiOriginal);
  // 是否展示「对比 AI 原稿」：显式非 human_relay（hasAiOriginal=false 且无基线）时隐藏。
  const canCompare =
    props.aiOriginalLoading === true || props.aiOriginal !== null && props.aiOriginal !== undefined || props.hasAiOriginal !== false;
  // 仅激活「对比」页签才计算差异；否则每次击键/复制都会全量重跑。
  const compareDiff = useMemo(() => {
    if (tab !== 'compare') return null;
    const original = resolveAiJson(props.aiOriginal);
    const current = parseDraft(draft);
    if (!original.present || !current.ok) return null;
    // 双方先格式化再逐行 diff：嵌套字段的改动才读得出是哪一行变了。
    return diffJsonText(original.value, current.value);
  }, [tab, props.aiOriginal, draft]);

  const editAt = (path: readonly (string | number)[], value: unknown): void => {
    if (!parsed.ok) return;
    setDraft(prettyJson(setAtPath(parsed.value, path, value)));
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

  const rootValue = parsed.ok ? parsed.value : undefined;
  const rootHasContainers =
    parsed.ok &&
    (Array.isArray(rootValue) ||
      (isPlainObject(rootValue) &&
        Object.values(rootValue).some((entry) => isPlainObject(entry) || Array.isArray(entry))));

  const commit = (): void => {
    if (!parsed.ok || !changed) return;
    props.onChange(draft);
  };
  const saveAllowed = (): boolean => parsed.ok && changed && validateJson(draft).ok;

  const handleApprove = (): void => {
    // 保存前再校验一次：原始文本可能在渲染与点击之间被手改成非法 JSON。
    if (!parsed.ok || !validateJson(draft).ok) return;
    commit();
    if (changed) props.onSaveOnly();
    props.onApprove();
    props.onClose();
  };
  const handleSaveOnly = (): void => {
    if (!saveAllowed()) return;
    commit();
    props.onSaveOnly();
  };
  /*
   * Local unsaved edits reset in place; only an already-saved manual version asks the server
   * to delete its row. Conflating the two wiped a saved manual version on the first undo.
   */
  const handleRestore = (): void => {
    if (props.manual) {
      props.onRestore();
      props.onClose();
      return;
    }
    setDraft(formatDraft(props.text));
  };

  const expandAll = (): void => {
    setExpanded(new Set(parsed.ok ? collectContainerKeys(parsed.value, []) : []));
  };
  const collapseAll = (): void => setExpanded(new Set());

  return (
    <ReviewModalShell
      icon="data_object"
      title={props.label}
      dirty={changed}
      onRequestClose={props.onClose}
      badges={
        <>
          {props.waitingApproval ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-warning-soft px-2 py-0.5 font-label-sm text-label-sm text-warning-ink">
              <span className="h-1.5 w-1.5 rounded-full bg-warning" />
              待拍板
            </span>
          ) : null}
          {props.manual ? (
            <span className="inline-flex shrink-0 items-center rounded-lg bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
              已手动改稿
            </span>
          ) : null}
        </>
      }
      sourceLabel={props.sourceLabel}
      headerActions={
        <>
          <div className="inline-flex items-center rounded-lg border border-border/60 bg-surface-sunken p-0.5">
            {(canCompare ? JSON_TABS : JSON_TABS.filter((item) => item.id !== 'compare')).map((item) => (
              <button
                key={item.id}
                type="button"
                data-tab={item.id}
                data-active={tab === item.id ? 'true' : 'false'}
                onClick={() => selectTab(item.id)}
                className={
                  tab === item.id
                    ? 'rounded-md bg-surface px-2.5 py-1 font-label-md text-label-md text-text-primary shadow-sm'
                    : 'rounded-md px-2.5 py-1 font-label-md text-label-md text-text-secondary hover:text-text-primary'
                }
              >
                {item.label}
              </button>
            ))}
          </div>
          {props.hasAiOriginal === true && (props.manual || changed) ? (
            <button
              type="button"
              onClick={handleRestore}
              className="flex h-8 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken"
            >
              <Icon name="history" size={14} />
              恢复 AI 原稿
            </button>
          ) : null}
        </>
      }
      footer={
        <ReviewModalFooter
          waitingApproval={props.waitingApproval}
          busy={props.busy}
          manual={props.manual}
          hasAiOriginal={props.hasAiOriginal}
          canSave
          changed={changed && parsed.ok}
          invalid={!parsed.ok}
          onApprove={handleApprove}
          onReject={(instruction) => {
            props.onReject(instruction);
            props.onClose();
          }}
          onSaveAndApprove={handleApprove}
          onSaveOnly={handleSaveOnly}
          onRestore={handleRestore}
          onClose={props.onClose}
        />
      }
    >
      <main data-json-active-tab={tab} className="flex h-full w-[65%] min-w-0 flex-col overflow-y-auto bg-surface px-12 py-9 select-text">
        {props.previewError === undefined ? null : (
          <div className="mb-space-md rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 py-2 font-body-sm text-body-sm text-danger">
            <p className="font-label-sm text-label-sm">预览读取失败</p>
            <p className="mt-0.5 leading-snug">{props.previewError}</p>
            {props.onRetryPreview === undefined ? null : (
              <button
                type="button"
                onClick={props.onRetryPreview}
                className="mt-1.5 h-6 rounded border border-danger/40 bg-surface px-2 font-label-sm text-label-sm text-danger hover:bg-danger-soft"
              >
                重试
              </button>
            )}
          </div>
        )}

        {parsed.ok ? null : (
          <div
            data-json-degraded="true"
            className="mb-space-md rounded-lg border border-warning/40 bg-warning-soft/50 px-2.5 py-2 font-body-sm text-body-sm text-warning-ink"
          >
            <p className="font-label-sm text-label-sm">JSON 格式异常，已切换原文显示</p>
            <p className="mt-0.5 leading-snug">{validation.ok ? 'JSON 语法错误' : validation.error}</p>
          </div>
        )}

        {tab === 'compare' && canCompare ? (
          <div className="mx-auto flex w-full max-w-[720px] flex-1 flex-col">
            {props.aiOriginalLoading === true ? (
              <div
                data-diff-loading="true"
                className="flex flex-1 items-center justify-center gap-2 font-body-md text-body-md text-text-secondary"
              >
                <Icon name="progress_activity" size={16} className="animate-spin text-accent motion-reduce:animate-none" />
                正在读取 AI 原稿…
              </div>
            ) : aiJson.present === false ? (
              <div
                data-diff-no-original="true"
                className="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-surface-sunken/40 px-space-lg py-space-xl text-center"
              >
                <p className="font-body-md text-body-md text-text-secondary">
                  该产物无 AI 原稿，暂无对比内容
                </p>
              </div>
            ) : parsed.ok === false ? (
              <div
                data-diff-invalid="true"
                className="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-surface-sunken/40 px-space-lg py-space-xl text-center"
              >
                <p className="font-body-md text-body-md text-text-secondary">
                  当前草稿不是有效的 JSON，无法对比
                </p>
              </div>
            ) : compareDiff !== null ? (
              <ArtifactDiffView
                mode="text"
                segments={compareDiff.segments}
                count={compareDiff.count}
              />
            ) : null}
          </div>
        ) : showForm ? (
          <div className="mx-auto w-full max-w-[720px] space-y-space-sm">
            {rootHasContainers ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-label-sm text-label-sm text-text-secondary">
                  直接改字段与表格单元格，保存时写回整份 JSON。
                </p>
                <div className="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    data-json-expand-all="true"
                    onClick={expandAll}
                    className={QUIET_BUTTON_CLASS}
                  >
                    全部展开
                  </button>
                  <button
                    type="button"
                    data-json-collapse-all="true"
                    onClick={collapseAll}
                    className={QUIET_BUTTON_CLASS}
                  >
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
                  if (
                    typeof field === 'string' ||
                    typeof field === 'number' ||
                    typeof field === 'boolean'
                  ) {
                    return (
                      <ScalarFieldCard
                        key={key}
                        name={key}
                        value={field}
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
                      onToggle={togglePath}
                      onEdit={editAt}
                    />
                  );
                })
              )
            ) : Array.isArray(rootValue) ? (
              isObjectArray(rootValue) ? (
                <div className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3">
                  <ObjectArrayTable rows={rootValue} path={[]} onEdit={editAt} />
                </div>
              ) : (
                <div className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3">
                  <PathTree
                    name="根节点"
                    value={rootValue}
                    path={[]}
                    expanded={expanded}
                    onToggle={togglePath}
                    onEdit={editAt}
                  />
                </div>
              )
            ) : (
              <div className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3">
                <div className="mb-1 font-label-sm text-label-sm text-text-secondary">根节点</div>
                <LeafScalar value={rootValue} onCommit={(next) => editAt([], next)} />
              </div>
            )}
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-[720px] flex-1 flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-label-sm text-label-sm text-text-secondary">
                原始文本按 2 空格缩进显示；非法 JSON 会就地报错并禁止保存。
              </p>
              <button
                type="button"
                data-json-format="true"
                disabled={!parsed.ok}
                onClick={() => {
                  const current = parseDraft(draft);
                  if (current.ok) setDraft(prettyJson(current.value));
                }}
                className="h-7 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
              >
                格式化
              </button>
            </div>
            {validation.ok ? null : (
              <p
                data-json-raw-error="true"
                className="rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger"
              >
                {validation.error}
              </p>
            )}
            <textarea
              aria-label="原始 JSON 文本"
              data-json-raw-editor="true"
              value={draft}
              spellCheck={false}
              onChange={(event) => setDraft(event.target.value)}
              className="mx-auto min-h-[320px] w-full flex-1 resize-none rounded-xl border border-border bg-surface p-4 font-mono-md text-mono-md leading-[22px] text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
            />
          </div>
        )}
      </main>

      <ReviewReferenceSidebar
        upstream={props.upstream}
        sharedSettings={props.sharedSettings}
        {...(props.sharedAssets === undefined ? {} : { sharedAssets: props.sharedAssets })}
      />
    </ReviewModalShell>
  );
}