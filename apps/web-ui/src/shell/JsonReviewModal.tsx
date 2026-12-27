import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewSurfaceShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';
import { ReviewReferenceSidebar } from './ReviewReferenceSidebar.js';
import { ArtifactDiffView, prettyJson, validateJson } from '@secondloop/ui-canvas';
import { JsonContentPanel } from './artifact-review/JsonContentPanel.js';
import { ReadOnlyNoticeBanner } from './artifact-review/ReadOnlyNoticeBanner.js';
import { aiBaselineForMedia } from './artifact-review/ArtifactContentPanel.js';
import { diffJsonText } from '../lib/textDiff.js';

export { JSON_TABLE_PAGE_SIZE } from './artifact-review/JsonContentPanel.js';

/**
 * The structured-JSON review.
 *
 * JSON is not "text that happens to have braces": the operator judges it field by field, so
 * the default body is a structure editor. The field UI itself now lives in the shared
 * `artifact-review/JsonContentPanel` (so Wave 2's multi-copy review reuses the exact same
 * cells, tree and table); this modal keeps the tab state machine, the raw-text editor and the
 * compare view around it.
 *
 * The raw tab starts from `prettyJson` and refuses to save a body that does not parse; the
 * compare tab pretty-prints both sides before diffing so a change is a readable line.
 *
 * `readOnly` turns the whole surface into a viewer: a read-only banner, the structure view
 * without edit affordances, a read-only raw editor, and a footer with only 「关闭」. Leaving
 * `readOnly` undefined keeps the previous editable behaviour exactly.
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
  /** 只读查看：禁用所有编辑 / 保存 / 替换 / 恢复 / 采纳放行 / 驳回，仅允许查看与复制。 */
  readOnly?: boolean;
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

type ParseResult = { ok: true; value: unknown } | { ok: false; error: string };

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

export function JsonReviewModal(props: JsonReviewModalProps) {
  const readOnly = props.readOnly === true;
  // 只有拿到可成功解析的 JSON 原稿才算有效基线；未传/非法文本一律不出空壳对比页签。
  // 有效旧原稿与 `aiOriginalLoading` 同传时不闪现加载态页签。
  const hasBaseline = aiBaselineForMedia('json', props.aiOriginal) && props.aiOriginalLoading !== true;
  const [mode, setMode] = useState<'form' | 'raw'>('form');
  const [comparing, setComparing] = useState<boolean>(
    () => props.initialTab === 'compare' && hasBaseline && parseDraft(props.text).ok,
  );
  const [draft, setDraft] = useState(() => formatDraft(props.text));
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
      if (hasBaseline) {
        setComparing(true);
      } else {
        setComparing(false);
        setMode('form');
      }
    } else if (props.initialTab === 'readable') {
      setComparing(false);
      setMode('form');
    } else if (props.initialTab === 'raw') {
      setComparing(false);
      setMode('raw');
    }
  }, [props.initialTab, hasBaseline]);

  // compare 请求但无有效基线：回退到字段表单，绝不摆空壳页签。
  useEffect(() => {
    if (comparing && !hasBaseline) {
      setComparing(false);
      setMode('form');
    }
  }, [comparing, hasBaseline]);

  // 正文无法解析时唯一的可信界面是原始文本：字段表单页签不可能画出不存在的结构，
  // 所以降级时把状态机本身同步到「原始文本」（不只是由 parsed.ok 推导高亮），这样
  // 操作者把非法原文改回合法时页签仍停在原文编辑，textarea 不会被卸载、焦点不丢。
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
  // 仅激活「对比」页签才计算差异；否则每次击键/复制都会全量重跑。
  const compareDiff = useMemo(() => {
    if (tab !== 'compare') return null;
    const original = resolveAiJson(props.aiOriginal);
    const current = parseDraft(draft);
    if (!original.present || !current.ok) return null;
    // 双方先格式化再逐行 diff：嵌套字段的改动才读得出是哪一行变了。
    return diffJsonText(original.value, current.value);
  }, [tab, props.aiOriginal, draft]);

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

  return (
    <ReviewSurfaceShell
      icon="data_object"
      title={props.label}
      dirty={readOnly ? false : changed}
      onRequestClose={props.onClose}
      badges={
        <>
          {props.waitingApproval ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-warning-soft px-2 py-0.5 font-label-sm text-label-sm text-warning-ink">
              <span className="h-1.5 w-1.5 rounded-full bg-warning" />
              待确认
            </span>
          ) : null}
          {props.manual ? (
            <span className="inline-flex shrink-0 items-center rounded-lg bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
              已手动改稿
            </span>
          ) : null}
          {readOnly ? (
            <span
              data-json-readonly-badge="true"
              className="inline-flex shrink-0 items-center rounded-lg bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary"
            >
              只读
            </span>
          ) : null}
        </>
      }
      sourceLabel={props.sourceLabel}
      headerActions={
        <>
          <div className="inline-flex items-center rounded-lg border border-border/60 bg-surface-sunken p-0.5">
            {(hasBaseline ? JSON_TABS : JSON_TABS.filter((item) => item.id !== 'compare')).map((item) => (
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
          {!readOnly && props.hasAiOriginal === true && (props.manual || changed) ? (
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
          readOnly={readOnly}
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
      <main data-json-active-tab={tab} className="flex h-full w-[65%] min-w-0 flex-col overflow-y-auto bg-surface px-6 py-6 select-text">
        {readOnly ? <ReadOnlyNoticeBanner /> : null}
        {props.previewError === undefined ? null : (
          <div className="mb-space-md rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 py-2 font-body-sm text-body-sm text-danger-ink">
            <p className="font-label-sm text-label-sm">预览读取失败</p>
            <p className="mt-0.5 leading-snug">{props.previewError}</p>
            {props.onRetryPreview === undefined ? null : (
              <button
                type="button"
                onClick={props.onRetryPreview}
                className="mt-1.5 h-6 rounded border border-danger/40 bg-surface px-2 font-label-sm text-label-sm text-danger-ink hover:bg-danger-soft"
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

        {tab === 'compare' && hasBaseline ? (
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
          <JsonContentPanel
            value={parsed.ok ? parsed.value : undefined}
            readOnly={readOnly}
            resetKey={`${props.label}\u0000${props.text}`}
            onChange={(next) => setDraft(prettyJson(next))}
          />
        ) : (
          <div className="mx-auto flex w-full max-w-[720px] flex-1 flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-label-sm text-label-sm text-text-secondary">
                原始文本按 2 空格缩进显示；非法 JSON 会就地报错并禁止保存。
              </p>
              {readOnly ? null : (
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
              )}
            </div>
            {validation.ok ? null : (
              <p
                data-json-raw-error="true"
                className="rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
              >
                {validation.error}
              </p>
            )}
            <textarea
              aria-label="原始 JSON 文本"
              data-json-raw-editor="true"
              readOnly={readOnly}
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
    </ReviewSurfaceShell>
  );
}
