import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';

/**
 * The centered text / markdown review.
 *
 * A text artifact is *edited*, not chosen between, so the body is a focus-reading column on
 * the left (with the raw editor one toggle away) and a reference column on the right showing
 * the artifacts that actually fed this step plus the shared settings. The approval bar is the
 * shared `ReviewModalFooter`, so "打回重做" carries the operator's revision instruction up the
 * graph the same way it does for every other media kind.
 *
 * The reference column is fed two hops upstream by the dispatcher: a target artifact is
 * written by a *step*, and that step's own inputs are what the operator wants to check the
 * rewrite against. Reading only the direct producer (a step node) is the bug this fixes —
 * it left the column permanently empty because a step carries no text.
 */

export interface TextReviewModalProps {
  label: string;
  /** The artifact's readable body. */
  text: string;
  /** True when the artifact is already a human-edited version. */
  manual: boolean;
  /** `runtime.state === 'waiting_approval' || runtime.awaitingApproval`. */
  waitingApproval: boolean;
  /** A failed preview request; the body could not be read. */
  previewError?: string;
  /** Retry the failed preview request. */
  onRetryPreview?(): void;
  /** Two-hop upstream artifacts, flattened to a label plus a short body. */
  upstream: ReadonlyArray<{ label: string; value: string; thumbnailUrl?: string }>;
  sharedSettings: ReadonlyArray<{ key: string; value: string }>;
  /** The "由「…」生成" hairline in the header. */
  sourceLabel?: string;
  onChange(text: string): void;
  onApprove(): void;
  onReject(instruction: string): void;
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

export function TextReviewModal(props: TextReviewModalProps) {
  const [raw, setRaw] = useState(false);
  const [draft, setDraft] = useState(props.text);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setDraft(props.text);
  }, [props.text]);

  const changed = draft !== props.text;
  const fields = splitFields(draft);
  const title = fields.find((field) => field.key === '标题')?.value;
  const tags = fields.find((field) => field.key === '标签')?.value;
  const body = fields.find((field) => field.key === '正文')?.value ?? (title === undefined ? draft : '');

  const copyDraft = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      globalThis.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard permission is the browser's call; a refusal leaves the button as it was.
    }
  }, [draft]);

  const commit = useCallback(() => props.onChange(draft), [draft, props]);
  const handleApprove = useCallback(() => {
    commit();
    if (changed) props.onSaveOnly();
    props.onApprove();
    props.onClose();
  }, [changed, commit, props]);
  const handleSaveOnly = useCallback(() => {
    commit();
    props.onSaveOnly();
  }, [commit, props]);

  return (
    <ReviewModalShell
      icon="description"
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
            <button
              type="button"
              onClick={() => setRaw(false)}
              className={
                raw
                  ? 'rounded-md px-2.5 py-1 font-label-md text-label-md text-text-secondary hover:text-text-primary'
                  : 'rounded-md bg-surface px-2.5 py-1 font-label-md text-label-md text-text-primary shadow-sm'
              }
            >
              可读排版
            </button>
            <button
              type="button"
              onClick={() => setRaw(true)}
              className={
                raw
                  ? 'rounded-md bg-surface px-2.5 py-1 font-label-md text-label-md text-text-primary shadow-sm'
                  : 'rounded-md px-2.5 py-1 font-label-md text-label-md text-text-secondary hover:text-text-primary'
              }
            >
              原文编辑
            </button>
          </div>
          <button
            type="button"
            onClick={() => void copyDraft()}
            className="hidden h-8 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken lg:flex"
          >
            <Icon name="content_copy" size={14} />
            <span>{copied ? '已复制' : '一键复制'}</span>
          </button>
          {props.manual || changed ? (
            <button
              type="button"
              onClick={() => {
                props.onRestore();
                props.onClose();
              }}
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
          canSave
          changed={changed}
          onApprove={handleApprove}
          onReject={props.onReject}
          onSaveAndApprove={handleApprove}
          onSaveOnly={handleSaveOnly}
          onRestore={() => {
            props.onRestore();
            props.onClose();
          }}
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
        {raw ? (
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className="mx-auto min-h-[320px] w-full max-w-[600px] flex-1 resize-none rounded-xl border border-border bg-surface p-4 font-body-md text-[14px] leading-[24px] text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />
        ) : (
          <div className="mx-auto w-full max-w-[600px] space-y-6">
            {title === undefined || title === '' ? null : (
              <h2 className="font-headline-lg text-headline-lg tracking-tight text-text-primary">
                {title}
              </h2>
            )}
            <div className="space-y-4 font-body-md text-[15px] leading-[26px] text-text-primary">
              {(body === '' ? draft : body).split(/\n{2,}/u).map((para, index) => (
                <p key={`${String(index)}-${para.slice(0, 12)}`} className="whitespace-pre-line">
                  {para}
                </p>
              ))}
            </div>
            {tags === undefined || tags.trim() === '' ? null : (
              <div className="flex flex-wrap items-center gap-2 pt-2">
                {tags
                  .split(/\s+/u)
                  .filter((tag) => tag !== '')
                  .map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center rounded-full bg-accent-soft/60 px-2.5 py-1 font-label-md text-label-md text-accent-ink"
                    >
                      {tag}
                    </span>
                  ))}
              </div>
            )}
            {props.text.trim() === '' ? (
              <p className="font-body-sm text-body-sm text-text-muted">这个产物还没有正文。</p>
            ) : null}
          </div>
        )}
      </main>

      <aside className="flex h-full w-[35%] flex-col gap-space-lg overflow-y-auto border-l border-border bg-surface-sunken/60 p-space-xl">
        {props.upstream.length === 0 ? null : (
          <section className="space-y-space-sm">
            <h3 className="font-label-md text-label-md text-text-secondary">上游参考资料</h3>
            {props.upstream.map((entry) => (
              <div
                key={entry.label}
                className="rounded-xl border border-border/80 bg-surface p-3"
              >
                <div className="flex items-center gap-2.5">
                  {entry.thumbnailUrl === undefined ? null : (
                    <img
                      alt=""
                      src={entry.thumbnailUrl}
                      className="h-[74px] w-14 shrink-0 rounded-lg border border-border/60 object-cover"
                    />
                  )}
                  <div className="min-w-0">
                    <div className="truncate font-title-md text-title-md text-text-primary">
                      {entry.label}
                    </div>
                    <div className="mt-0.5 line-clamp-3 font-body-sm text-body-sm text-text-secondary">
                      {entry.value}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </section>
        )}

        <section className="space-y-space-sm">
          <h3 className="font-label-md text-label-md text-text-secondary">共享设定</h3>
          <div className="divide-y divide-border/40 overflow-hidden rounded-xl border border-border/80 bg-surface">
            {props.sharedSettings.length === 0 ? (
              <p className="px-3.5 py-2.5 font-body-sm text-body-sm text-text-muted">
                没有共享设定。
              </p>
            ) : (
              props.sharedSettings.map((entry) => (
                <div
                  key={entry.key}
                  className="flex items-start justify-between gap-3 px-3.5 py-2.5"
                >
                  <span className="shrink-0 font-body-sm text-body-sm text-text-secondary">
                    {entry.key}
                  </span>
                  <span className="text-right font-body-sm text-body-sm text-text-primary">
                    {entry.value}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>
      </aside>
    </ReviewModalShell>
  );
}

export { READABLE_KEYS };
