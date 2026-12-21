import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';
import { ReviewReferenceSidebar } from './ReviewReferenceSidebar.js';
import { ArtifactDiffView } from '@secondloop/ui-canvas';
import { diffText } from '../lib/textDiff.js';
import { clearLocalDraft, loadLocalDraft, saveLocalDraft } from '../local-draft.js';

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
  /** Read-only shared material list (Issue #33); optional so older callers keep working. */
  sharedAssets?: ReadonlyArray<import('./ReviewReferenceSidebar.js').SharedAssetView>;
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
  /** 打开即定位到的页签；缺省「可读排版」。 */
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
  /**
   * Stable key for local IndexedDB draft protection (Issue #52 §2). When present, an
   * uncommitted rewrite survives a refresh / crash and reopens restored. Absent disables it,
   * so older callers and tests are unaffected.
   */
  draftKey?: string;
}

/** Structured fields the text artifacts in this product actually carry. */
const READABLE_KEYS = ['标题', '标签', '封面描述', '正文'] as const;

/** 顶部三页签：可读排版 / 原文编辑 / 对比 AI 原稿。 */
const TEXT_TABS: ReadonlyArray<{ id: TextReviewTab; label: string }> = [
  { id: 'readable', label: '可读排版' },
  { id: 'raw', label: '原文编辑' },
  { id: 'compare', label: '对比 AI 原稿' },
];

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

export type TextReviewTab = 'readable' | 'raw' | 'compare';

export function TextReviewModal(props: TextReviewModalProps) {
  const [tab, setTab] = useState<TextReviewTab>(props.initialTab ?? 'readable');
  const [draft, setDraft] = useState(props.text);
  const [copied, setCopied] = useState(false);
  const [restoredDraft, setRestoredDraft] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setDraft(props.text);
  }, [props.text]);

  /*
   * Local draft protection: restore any uncommitted rewrite saved before a refresh/crash,
   * then keep saving the current draft as the operator types. The write is debounced so a
   * burst of keystrokes is one IndexedDB put, and it stays a safety net only — an
   * unavailable store is a silent no-op.
   */
  const draftKey = props.draftKey;
  useEffect(() => {
    if (draftKey === undefined) return;
    let active = true;
    void loadLocalDraft(draftKey).then((saved) => {
      if (!active || saved === null) return;
      // Only restore when it actually differs from what the server returned, or the banner
      // would appear over an identical body.
      if (saved !== props.text) {
        setDraft(saved);
        setRestoredDraft(true);
      }
    });
    return () => {
      active = false;
    };
    // Only re-run when the key changes (a different node/run), not on every text update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  useEffect(() => {
    if (draftKey === undefined) return;
    const timer = setTimeout(() => {
      void saveLocalDraft(draftKey, draft);
    }, 400);
    return () => clearTimeout(timer);
  }, [draft, draftKey]);

  // 卸载时清掉「已复制」的回位定时器，避免在死组件上 setState。
  useEffect(
    () => () => {
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
    },
    [],
  );

  // 外部再次要求定位到某个页签时（例如从画布打开「对比 AI 原稿」）同步过去。
  useEffect(() => {
    if (props.initialTab !== undefined) setTab(props.initialTab);
  }, [props.initialTab]);

  const aiText = props.aiOriginal?.text;
  // 是否展示「对比 AI 原稿」：显式非 human_relay（hasAiOriginal=false 且无基线）时隐藏。
  const canCompare =
    props.aiOriginalLoading === true || props.aiOriginal !== null && props.aiOriginal !== undefined || props.hasAiOriginal !== false;
  // 仅激活「对比」页签才计算差异；否则每次击键/复制都会全量重跑。
  const compareDiff = useMemo(
    () => (tab === 'compare' && typeof aiText === 'string' ? diffText(aiText, draft) : null),
    [tab, aiText, draft],
  );

  const changed = draft !== props.text;
  const fields = splitFields(draft);
  const title = fields.find((field) => field.key === '标题')?.value;
  const tags = fields.find((field) => field.key === '标签')?.value;
  const body = fields.find((field) => field.key === '正文')?.value ?? (title === undefined ? draft : '');

  const copyDraft = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
      copiedTimer.current = globalThis.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard permission is the browser's call; a refusal leaves the button as it was.
    }
  }, [draft]);

  const commit = useCallback(() => props.onChange(draft), [draft, props]);
  const dropLocalDraft = useCallback(() => {
    if (draftKey !== undefined) void clearLocalDraft(draftKey);
  }, [draftKey]);
  const handleApprove = useCallback(() => {
    commit();
    dropLocalDraft();
    if (changed) props.onSaveOnly();
    props.onApprove();
    props.onClose();
  }, [changed, commit, dropLocalDraft, props]);
  const handleSaveOnly = useCallback(() => {
    commit();
    dropLocalDraft();
    props.onSaveOnly();
  }, [commit, dropLocalDraft, props]);
  /*
   * Two different "undo" intents share this affordance:
   * - already a manual version → delete it on the server (`onRestore`) and close;
   * - only a local unsaved edit → reset the draft in place. Deleting a server row here would
   *   wipe a saved manual version the operator still wanted, and closing would hide the text.
   */
  const handleRestore = useCallback(() => {
    dropLocalDraft();
    if (props.manual) {
      props.onRestore();
      props.onClose();
      return;
    }
    setDraft(props.text);
    setRestoredDraft(false);
  }, [dropLocalDraft, props]);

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
            {(canCompare ? TEXT_TABS : TEXT_TABS.filter((item) => item.id !== 'compare')).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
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
          <button
            type="button"
            onClick={() => void copyDraft()}
            className="hidden h-8 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken lg:flex"
          >
            <Icon name="content_copy" size={14} />
            <span>{copied ? '已复制' : '一键复制'}</span>
          </button>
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
          changed={changed}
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
        {restoredDraft ? (
          <div
            data-draft-restored="true"
            className="mb-space-md flex items-start gap-2 rounded-lg border border-accent/40 bg-accent-soft/50 px-2.5 py-2 font-body-sm text-body-sm text-accent-ink"
          >
            <Icon name="history" size={15} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1">已恢复上次未提交的本地草稿，提交或保存后将自动清除。</span>
            <button
              type="button"
              onClick={handleRestore}
              className="shrink-0 underline"
            >
              丢弃草稿
            </button>
          </div>
        ) : null}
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
            ) : compareDiff === null ? (
              <div
                data-diff-no-original="true"
                className="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-surface-sunken/40 px-space-lg py-space-xl text-center"
              >
                <p className="font-body-md text-body-md text-text-secondary">
                  该产物无 AI 原稿，暂无对比内容
                </p>
              </div>
            ) : (
              <ArtifactDiffView
                mode="text"
                segments={compareDiff.segments}
                count={compareDiff.count}
              />
            )}
          </div>
        ) : tab === 'raw' ? (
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

      <ReviewReferenceSidebar
        upstream={props.upstream}
        sharedSettings={props.sharedSettings}
        {...(props.sharedAssets === undefined ? {} : { sharedAssets: props.sharedAssets })}
      />
    </ReviewModalShell>
  );
}

export { READABLE_KEYS };
