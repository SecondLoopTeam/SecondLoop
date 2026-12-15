import { useEffect, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';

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
  sourceLabel?: string;
  onChange(text: string): void;
  onApprove(): void;
  onReject(instruction: string): void;
  onSaveOnly(): void;
  onRestore(): void;
  onClose(): void;
  busy: boolean;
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
  const [draft, setDraft] = useState(props.text);

  useEffect(() => {
    setDraft(props.text);
  }, [props.text]);

  const parsed = parseDraft(draft);
  const changed = draft !== props.text;
  // A malformed body forces the raw editor: the form has nothing to draw.
  const showForm = mode === 'form' && parsed.ok && typeof parsed.value === 'object' && parsed.value !== null;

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
            <button
              type="button"
              onClick={() => setMode('form')}
              className={
                mode === 'form'
                  ? 'rounded-md bg-surface px-2.5 py-1 font-label-md text-label-md text-text-primary shadow-sm'
                  : 'rounded-md px-2.5 py-1 font-label-md text-label-md text-text-secondary hover:text-text-primary'
              }
            >
              字段表单
            </button>
            <button
              type="button"
              onClick={() => setMode('raw')}
              className={
                mode === 'raw'
                  ? 'rounded-md bg-surface px-2.5 py-1 font-label-md text-label-md text-text-primary shadow-sm'
                  : 'rounded-md px-2.5 py-1 font-label-md text-label-md text-text-secondary hover:text-text-primary'
              }
            >
              原始文本
            </button>
          </div>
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
          changed={changed && parsed.ok}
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

        {parsed.ok ? null : (
          <div className="mb-space-md rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 py-2 font-body-sm text-body-sm text-danger">
            <p className="font-label-sm text-label-sm">JSON 语法错误，请修复后再保存</p>
            <p className="mt-0.5 leading-snug">{parsed.error}</p>
          </div>
        )}

        {showForm ? (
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

      <aside className="flex h-full w-[35%] flex-col gap-space-lg overflow-y-auto border-l border-border bg-surface-sunken/60 p-space-xl">
        {props.upstream.length === 0 ? null : (
          <section className="space-y-space-sm">
            <h3 className="font-label-md text-label-md text-text-secondary">上游参考资料</h3>
            {props.upstream.map((entry) => (
              <div key={entry.label} className="rounded-xl border border-border/80 bg-surface p-3">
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
                <div key={entry.key} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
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
