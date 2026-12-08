import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * The full-screen text review.
 *
 * A text artifact is *edited*, not chosen between, so this modal is a form rather than a
 * gallery: a readable field view (with the raw text one toggle away), a reference column
 * showing what fed this step, and one primary action whose label depends on whether the
 * operator changed anything.
 *
 * The button rules are the design's, and they are stricter than they look:
 *
 * - Unchanged: "采纳并放行 / 驳回并重跑上游" — the step is simply approved.
 * - Changed: the primary becomes "保存修改并放行", and the quiet row below keeps only
 *   "还原 AI 原稿" and "仅保存暂不放行".
 *
 * There is exactly one primary in either state. A modal that offered both "save" and
 * "approve" would leave the operator guessing which one the downstream actually consumes.
 */

export interface TextReviewModalProps {
  label: string;
  /** The artifact's readable body. */
  text: string;
  /** True when the artifact is already a human-edited version. */
  manual: boolean;
  /** A failed preview request; the body could not be read. */
  previewError?: string;
  /** Retry the failed preview request. */
  onRetryPreview?(): void;
  /** The upstream material and shared settings this step read, for the reference column. */
  upstream: ReadonlyArray<{ label: string; value: string }>;
  sharedSettings: ReadonlyArray<{ key: string; value: string }>;
  /** Already-completed node: the approval area is hidden and only a manual save remains. */
  completed: boolean;
  onChange(text: string): void;
  onApprove(): void;
  onReject(): void;
  /** Save a manual version without releasing the checkpoint. */
    onSaveOnly(): void;
  /** Delete the manual row, returning to the AI original. */
  onRestore(): void;
  onClose(): void;
  busy: boolean;
}

/** Structured fields the text artifacts in this product actually carry. */
const READABLE_KEYS = ['标题', '标签', '封面描述', '正文'] as const;

/**
 * Split a text body into its labelled fields.
 *
 * The workbench's text artifacts are key-value prose (`标题：…`), so the readable view is
 * derived rather than stored — the artifact stays one text blob, and a step that emits a
 * plain paragraph simply shows as the single "正文" field.
 */
function splitFields(text: string): Array<{ key: string; value: string }> {
  const found: Array<{ key: string; value: string }> = [];
  const rest: string[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(标题|标签|封面描述)[:：]\s*(.*)$/u.exec(line);
    if (match !== null) {
      found.push({ key: match[1] ?? '', value: match[2] ?? '' });
    } else {
      rest.push(line);
    }
  }
  if (rest.join('\n').trim() !== '') found.push({ key: '正文', value: rest.join('\n').trim() });
  return found;
}

function joinFields(fields: Array<{ key: string; value: string }>): string {
  return fields
    .map((field) => (field.key === '正文' ? field.value : `${field.key}：${field.value}`))
    .join('\n');
}

export function TextReviewModal(props: TextReviewModalProps) {
  const [raw, setRaw] = useState(false);
  const [draft, setDraft] = useState(props.text);
  const [fields, setFields] = useState(() => splitFields(props.text));
  /**
   * "一键复制" copies what the operator is looking at, not the stored text: after an edit
   * the draft is the thing they mean to paste elsewhere. The label flips briefly so the
   * click is acknowledged without a toast that would cover the field they just copied.
   */
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);

  const copyDraft = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      globalThis.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard permission is the browser's call; a refusal leaves the button as it was
      // rather than claiming a copy that did not happen.
    }
  }, [draft]);

  useEffect(() => {
    setDraft(props.text);
    setFields(splitFields(props.text));
  }, [props.text]);

  const changed = draft !== props.text;

  const setField = (key: string, value: string) => {
    const next = fields.map((field) => (field.key === key ? { key, value } : field));
    setFields(next);
    setDraft(joinFields(next));
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/25 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="text-review-title"
        className="flex max-h-full w-full max-w-[1000px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-start justify-between gap-space-md border-b border-border px-space-xl py-space-lg">
          <div className="flex flex-col gap-1">
            <h1 id="text-review-title" className="font-headline-md text-headline-md text-text-primary">
              {props.label} · 文案审校
            </h1>
            <p className="font-body-sm text-body-sm text-text-secondary">
              默认可读字段视图，可切原始文本；右侧核对上游输入与共享设定。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 gap-space-lg overflow-hidden px-space-xl py-space-lg">
          <div className="flex min-w-0 flex-1 flex-col gap-space-sm">
            {props.previewError === undefined ? null : (
              <div className="rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 py-2 font-body-sm text-body-sm text-danger">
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
            <div className="flex items-center justify-between">
              <span className="font-label-sm text-label-sm text-text-secondary">
                {raw ? '原始文本' : '可读字段'}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copyDraft()}
                  className="flex h-6 items-center gap-1 rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken"
                >
                  <Icon name="content_copy" size={13} />
                  <span>{copied ? '已复制' : '一键复制'}</span>
                </button>
              <div className="grid grid-cols-2 rounded-lg border border-border bg-surface-sunken p-0.5">
                <button
                  type="button"
                  onClick={() => setRaw(false)}
                  className={
                    raw
                      ? 'h-6 rounded px-2 font-label-sm text-label-sm text-text-secondary hover:text-text-primary'
                      : 'h-6 rounded bg-surface px-2 font-label-sm text-label-sm text-accent shadow-sm'
                  }
                >
                  可读字段
                </button>
                <button
                  type="button"
                  onClick={() => setRaw(true)}
                  className={
                    raw
                      ? 'h-6 rounded bg-surface px-2 font-label-sm text-label-sm text-accent shadow-sm'
                      : 'h-6 rounded px-2 font-label-sm text-label-sm text-text-secondary hover:text-text-primary'
                  }
                >
                  原始文本
                </button>
              </div>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {raw ? (
                <textarea
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setFields(splitFields(event.target.value));
                  }}
                  rows={14}
                  className="h-full min-h-[240px] w-full resize-none rounded-lg border border-border bg-surface-raised p-2.5 font-body-sm text-body-sm leading-relaxed text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                />
              ) : (
                <div className="space-y-space-sm">
                  {fields.map((field) => (
                    <div key={field.key} className="flex flex-col gap-0.5">
                      <label className="font-label-sm text-label-sm text-text-secondary">
                        {field.key}
                      </label>
                      <textarea
                        value={field.value}
                        onChange={(event) => setField(field.key, event.target.value)}
                        rows={field.key === '正文' ? 6 : 2}
                        className="w-full resize-none rounded-lg border border-border bg-surface-raised p-2.5 font-body-sm text-body-sm leading-relaxed text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                      />
                    </div>
                  ))}
                  {fields.length === 0 ? (
                    <p className="font-body-sm text-body-sm text-text-muted">这个产物还没有正文。</p>
                  ) : null}
                </div>
              )}
            </div>

            {props.completed ? null : (
              <div className="flex items-center justify-between border-t border-border/60 pt-space-sm">
                <div className="flex items-center gap-2">
                  {props.manual ? (
                    <button
                      type="button"
                      onClick={props.onRestore}
                      className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken"
                    >
                      还原 AI 原稿
                    </button>
                  ) : null}
                  {changed ? (
                    <button
                      type="button"
                      onClick={() => {
                        props.onChange(draft);
                        props.onSaveOnly();
                      }}
                      disabled={props.busy}
                      className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken disabled:opacity-40"
                    >
                      仅保存暂不放行
                    </button>
                  ) : null}
                </div>
                <span className="font-label-sm text-label-sm text-text-muted">
                  {changed ? '已改动，放行后下游消费修改版' : '未改动'}
                </span>
              </div>
            )}

            {props.completed ? (
              <div className="flex items-center justify-end border-t border-border/60 pt-space-sm">
                <button
                  type="button"
                  onClick={() => {
                    props.onChange(draft);
                    props.onSaveOnly();
                  }}
                  disabled={props.busy || !changed}
                  className="h-7 rounded-lg bg-accent-solid px-3 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  保存手动版本（不重跑 AI）
                </button>
              </div>
            ) : null}
          </div>

          <aside className="w-[260px] shrink-0 space-y-space-md overflow-y-auto">
            <section>
              <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">上游输入参考</h3>
              <div className="space-y-1.5">
                {props.upstream.map((entry) => (
                  <div key={entry.label} className="rounded-lg border border-border/50 bg-surface-sunken px-2.5 py-1.5">
                    <div className="font-label-sm text-label-sm text-text-secondary">{entry.label}</div>
                    <div className="mt-0.5 line-clamp-3 font-body-sm text-body-sm text-text-primary">
                      {entry.value}
                    </div>
                  </div>
                ))}
                {props.upstream.length === 0 ? (
                  <p className="font-body-sm text-body-sm text-text-muted">这一步没有上游输入。</p>
                ) : null}
              </div>
            </section>

            <section className="border-t border-border/60 pt-space-md">
              <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">共享设定核对</h3>
              <div className="space-y-1">
                {props.sharedSettings.map((entry) => (
                  <div key={entry.key} className="flex items-baseline gap-1.5 font-body-sm text-body-sm">
                    <span className="shrink-0 text-text-secondary">{entry.key}：</span>
                    <span className="truncate text-text-primary">{entry.value}</span>
                  </div>
                ))}
                {props.sharedSettings.length === 0 ? (
                  <p className="font-body-sm text-body-sm text-text-muted">没有共享设定。</p>
                ) : null}
              </div>
            </section>
          </aside>
        </div>

        {props.completed ? null : (
          <footer className="flex items-center justify-between border-t border-border bg-surface-sunken/40 px-space-xl py-space-md">
            <button
              type="button"
              onClick={props.onReject}
              disabled={props.busy}
              className="h-8 rounded-lg border border-danger/30 bg-danger-soft/30 px-3 font-label-md text-label-md text-danger hover:bg-danger-soft/60 disabled:opacity-40"
            >
              驳回并重跑上游
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={props.onClose}
                className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
              >
                取消
              </button>
              <button
                type="button"
                disabled={props.busy}
                onClick={() => {
                  props.onChange(draft);
                  if (changed) props.onSaveOnly();
                  props.onApprove();
                  props.onClose();
                }}
                className="h-8 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
              >
                {changed ? '保存修改并放行' : '采纳并放行'}
              </button>
            </div>
          </footer>
        )}
      </div>
    </div>
  );
}

export { READABLE_KEYS };
