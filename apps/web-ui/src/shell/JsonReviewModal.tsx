import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';
import { ReviewReferenceSidebar } from './ReviewReferenceSidebar.js';
import { ArtifactDiffView } from '@secondloop/ui-canvas';
import { diffJson } from '../lib/textDiff.js';

/**
 * The structured-JSON review.
 *
 * JSON is not "text that happens to have braces": the operator judges it field by field, so
 * the default body is a card form (one card per top-level key, editable primitives, a readable
 * summary for nested values) with the raw text one toggle away. A body that no longer parses
 * degrades to the raw editor with the syntax error spelled out, so an invalid hand-edit is
 * never silently saved — the save buttons refuse while the JSON is malformed.
 *
 * Saving goes through the same draft channel as text, but the dispatcher persits it as
 * `type: 'json'` / `.json` — a JSON artifact must not be saved back as markdown.
 */
export interface JsonReviewModalProps {
  label: string;
  /** The artifact's raw JSON text. */
  text: string;
  manual: boolean;
  waitingApproval: boolean;
  previewError?: string;
  onRetryPreview?(): void;
  upstream: ReadonlyArray<{ label: string; value: string; thumbnailUrl?: string }>;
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

function summarize(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) return String(value);
  return encoded.length > 80 ? `${encoded.slice(0, 80)}…` : encoded;
}

export function JsonReviewModal(props: JsonReviewModalProps) {
  const [mode, setMode] = useState<'form' | 'raw'>('form');
  const [comparing, setComparing] = useState<boolean>(props.initialTab === 'compare');
  const [draft, setDraft] = useState(props.text);

  useEffect(() => {
    setDraft(props.text);
  }, [props.text]);

  // 外部再次要求定位到某个页签时同步过去。
  useEffect(() => {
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

  const tab: JsonTab = comparing ? 'compare' : mode;
  const selectTab = (next: JsonTab): void => {
    if (next === 'compare') {
      setComparing(true);
    } else {
      setComparing(false);
      setMode(next);
    }
  };

  const parsed = parseDraft(draft);
  const changed = draft !== props.text;
  // A malformed body forces the raw editor: the form has nothing to draw.
  const showForm = tab === 'form' && parsed.ok && typeof parsed.value === 'object' && parsed.value !== null;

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
    return diffJson(original.value, current.value);
  }, [tab, props.aiOriginal, draft]);

  const updateField = (key: string, next: unknown) => {
    if (!parsed.ok) return;
    const base = parsed.value;
    const copy = Array.isArray(base) ? [...base] : { ...(base as Record<string, unknown>) };
    if (Array.isArray(copy)) copy[Number(key)] = next;
    else copy[key] = next;
    setDraft(JSON.stringify(copy, null, 2));
  };

  const commit = () => props.onChange(draft);
  const handleApprove = () => {
    if (!parsed.ok) return;
    commit();
    if (changed) props.onSaveOnly();
    props.onApprove();
    props.onClose();
  };
  const handleSaveOnly = () => {
    if (!parsed.ok) return;
    commit();
    props.onSaveOnly();
  };
  /*
   * Local unsaved edits reset in place; only an already-saved manual version asks the server
   * to delete its row. Conflating the two wiped a saved manual version on the first undo.
   */
  const handleRestore = () => {
    if (props.manual) {
      props.onRestore();
      props.onClose();
      return;
    }
    setDraft(props.text);
  };

  const entries = showForm
    ? Array.isArray(parsed.value)
      ? (parsed.value as unknown[]).map((value, index) => [String(index), value] as const)
      : Object.entries(parsed.value as Record<string, unknown>)
    : [];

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
      <main className="flex h-full w-[65%] min-w-0 flex-col overflow-y-auto bg-surface px-12 py-9 select-text">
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
          <div className="mb-space-md rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 py-2 font-body-sm text-body-sm text-danger">
            <p className="font-label-sm text-label-sm">JSON 语法错误，请修复后再保存</p>
            <p className="mt-0.5 leading-snug">{parsed.error}</p>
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
                mode="json"
                fields={compareDiff.fields}
                count={compareDiff.count}
              />
            ) : null}
          </div>
        ) : showForm ? (
          <div className="mx-auto w-full max-w-[640px] space-y-space-sm">
            {entries.length === 0 ? (
              <p className="font-body-sm text-body-sm text-text-muted">这个 JSON 没有字段。</p>
            ) : (
              entries.map(([key, value]) => (
                <div
                  key={key}
                  className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3"
                >
                  <div className="mb-1 font-label-sm text-label-sm text-text-secondary">{key}</div>
                  {typeof value === 'string' ? (
                    <input
                      type="text"
                      value={value}
                      onChange={(event) => updateField(key, event.target.value)}
                      className="h-9 w-full rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                    />
                  ) : typeof value === 'number' ? (
                    <input
                      type="number"
                      value={value}
                      onChange={(event) =>
                        updateField(
                          key,
                          event.target.value === '' ? 0 : Number(event.target.value),
                        )
                      }
                      className="h-9 w-full rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                    />
                  ) : typeof value === 'boolean' ? (
                    <label className="inline-flex items-center gap-2 font-body-sm text-body-sm text-text-primary">
                      <input
                        type="checkbox"
                        checked={value}
                        onChange={(event) => updateField(key, event.target.checked)}
                        className="h-4 w-4 rounded border-border text-accent focus:ring-accent/30"
                      />
                      {value ? '是' : '否'}
                    </label>
                  ) : (
                    <div className="rounded-lg border border-border/60 bg-surface px-2.5 py-1.5 font-mono-sm text-mono-sm text-text-secondary">
                      {summarize(value)}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        ) : (
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className="mx-auto min-h-[320px] w-full max-w-[640px] flex-1 resize-none rounded-xl border border-border bg-surface p-4 font-mono-md text-mono-md leading-[22px] text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />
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
