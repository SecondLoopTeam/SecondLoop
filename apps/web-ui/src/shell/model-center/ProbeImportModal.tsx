import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelKind, ProviderView } from '@secondloop/core';
import { Icon } from '../../icons/Icon.js';
import { isTopEscapeScope, pushEscapeScope } from '../modal-escape-scope.js';
import { useModalFocusTrap } from '../useModalFocusTrap.js';
import { imageSupportedByProtocol } from './labels.js';
import { Badge } from './primitives.js';

export interface ProbeModelOption {
  modelKey: string;
  displayName?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
}

export interface ImportSelection {
  modelKey: string;
  displayName: string;
  kind: ModelKind;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
}

export interface ProbeImportModalProps {
  provider: ProviderView;
  models: ProbeModelOption[];
  busy: boolean;
  /** The channel's model list is still being fetched. */
  loading?: boolean;
  /** Friendly server message shown when the channel returned an empty list. */
  notice?: string | null;
  error: string | null;
  onImport(selection: ImportSelection[]): void;
  onRetry(): void;
  onClose(): void;
}

let importScopeSeq = 0;

/**
 * The "拉取模型" import dialog (Issue #62).
 *
 * Lists the models the channel advertised, lets the operator tick the ones to add and pick a
 * kind per row (语言模型 by default). An Anthropic channel cannot generate images, so the
 * image option is disabled with a plain Chinese reason rather than hidden — the operator can
 * see why the choice is unavailable.
 */
export function ProbeImportModal(props: ProbeImportModalProps) {
  const imageAllowed = imageSupportedByProtocol(props.provider.protocol);
  const [rows, setRows] = useState<Record<string, { checked: boolean; kind: ModelKind }>>(() => {
    const initial: Record<string, { checked: boolean; kind: ModelKind }> = {};
    for (const model of props.models) initial[model.modelKey] = { checked: true, kind: 'llm' };
    return initial;
  });

  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const scopeRef = useRef(`probe-import-${(importScopeSeq += 1)}`);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;
  useEffect(() => {
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  // Keep the row state in lockstep with `props.models`: a failed pull starts with an empty
  // list and a successful retry fills it, so rows added later must get a default entry (and
  // rows that disappeared must be dropped) or the render body would read `undefined`.
  useEffect(() => {
    setRows((current) => {
      const next: Record<string, { checked: boolean; kind: ModelKind }> = {};
      for (const model of props.models) {
        next[model.modelKey] = current[model.modelKey] ?? { checked: true, kind: 'llm' };
      }
      return next;
    });
  }, [props.models]);

  const rowFor = (modelKey: string): { checked: boolean; kind: ModelKind } =>
    rows[modelKey] ?? { checked: true, kind: 'llm' };

  const selected = useMemo(
    () =>
      props.models
        .filter((model) => rowFor(model.modelKey).checked)
        .map((model) => {
          const row = rowFor(model.modelKey);
          return {
            modelKey: model.modelKey,
            displayName: model.displayName ?? model.modelKey,
            kind: row.kind,
            ...(model.inputTokenLimit === undefined ? {} : { inputTokenLimit: model.inputTokenLimit }),
            ...(model.outputTokenLimit === undefined
              ? {}
              : { outputTokenLimit: model.outputTokenLimit }),
          };
        }),
    [props.models, rows],
  );

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-text-primary/30 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="probe-import-title"
        className="flex max-h-[80vh] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-center justify-between border-b border-border px-space-lg py-space-md">
          <div className="flex items-center gap-2">
            <h2 id="probe-import-title" className="font-headline-sm text-headline-sm text-text-primary">
              从渠道拉取模型
            </h2>
            <Badge tone="accent">{props.provider.name}</Badge>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="flex flex-col gap-2 overflow-y-auto px-space-lg py-space-md">
          {props.loading === true ? (
            <div className="flex items-center justify-between gap-2 rounded-lg bg-surface-sunken px-2.5 py-1.5">
              <span
                role="status"
                aria-live="polite"
                className="inline-flex items-center gap-2 font-body-sm text-body-sm text-text-secondary"
              >
                <Icon
                  name="progress_activity"
                  size={16}
                  className="animate-spin text-accent motion-reduce:animate-none"
                />
                正在从渠道拉取模型列表…
              </span>
              <button type="button" onClick={props.onRetry} disabled className={RETRY_BUTTON}>
                重试
              </button>
            </div>
          ) : props.models.length === 0 ? (
            props.error !== null ? (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-danger-soft/50 px-2.5 py-1.5">
                <span role="alert" aria-live="assertive" className="font-body-sm text-body-sm text-danger">
                  {props.error}
                </span>
                <button type="button" onClick={props.onRetry} className={RETRY_BUTTON}>
                  重试
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-raised px-2.5 py-1.5">
                <p role="status" aria-live="polite" className="font-body-sm text-body-sm text-text-secondary">
                  {props.notice ?? '该渠道没有返回可导入的模型。'}
                </p>
                <button type="button" onClick={props.onRetry} className={RETRY_BUTTON}>
                  重试
                </button>
              </div>
            )
          ) : (
            <>
              <p className="font-body-sm text-body-sm text-text-secondary">
                勾选要导入的模型，并为每个模型选择类型（默认语言模型）。
              </p>
              {!imageAllowed ? (
                <p className="rounded-lg bg-warning-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm text-warning-ink">
                  该渠道使用 Anthropic 协议，不支持生图，因此仅能导入语言模型。
                </p>
              ) : null}
              <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
                {props.models.map((model) => {
                  const row = rowFor(model.modelKey);
                  return (
                    <div key={model.modelKey} className="flex items-center justify-between gap-3 px-3 py-2">
                      <label className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={row.checked}
                          onChange={(event) =>
                            setRows((current) => ({
                              ...current,
                              [model.modelKey]: {
                                ...(current[model.modelKey] ?? { checked: true, kind: 'llm' }),
                                checked: event.target.checked,
                              },
                            }))
                          }
                        />
                        <span className="truncate font-mono-sm text-mono-sm text-text-primary">
                          {model.modelKey}
                        </span>
                        {model.inputTokenLimit === undefined ? null : (
                          <Badge>{model.inputTokenLimit} tokens</Badge>
                        )}
                      </label>
                      <select
                        aria-label={`${model.modelKey} 类型`}
                        className="h-7 rounded-lg border border-border bg-surface px-2 font-label-md text-label-md text-text-primary"
                        value={row.kind}
                        onChange={(event) =>
                          setRows((current) => ({
                            ...current,
                            [model.modelKey]: {
                              ...(current[model.modelKey] ?? { checked: true, kind: 'llm' }),
                              kind: event.target.value as ModelKind,
                            },
                          }))
                        }
                      >
                        <option value="llm">语言模型</option>
                        <option value="image" disabled={!imageAllowed}>
                          生图模型{imageAllowed ? '' : '（协议不支持）'}
                        </option>
                      </select>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {props.loading !== true && props.models.length > 0 && props.error !== null ? (
            <div className="flex items-center justify-between gap-2 rounded-lg bg-danger-soft/50 px-2.5 py-1.5">
              <span role="alert" aria-live="assertive" className="font-body-sm text-body-sm text-danger">
                {props.error}
              </span>
              <button type="button" onClick={props.onRetry} className={RETRY_BUTTON}>
                重试
              </button>
            </div>
          ) : null}
        </div>

        <footer className="flex items-center justify-between gap-2 border-t border-border bg-surface-sunken/40 px-space-lg py-space-md">
          <span className="font-body-sm text-body-sm text-text-secondary">
            已选择 {selected.length} 个模型
          </span>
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
              onClick={() => props.onImport(selected)}
              disabled={props.busy || selected.length === 0}
              className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {props.busy ? '导入中…' : `导入 ${selected.length} 个模型`}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

const RETRY_BUTTON =
  'h-7 shrink-0 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40';
