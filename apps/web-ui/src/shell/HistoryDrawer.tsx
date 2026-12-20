import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  EnvKind,
  EnvironmentVariableHistoryEntry,
  EnvironmentVariableMeta,
} from '@secondloop/core';
import {
  getEnvironmentVariableHistory,
  rollbackEnvironmentVariable,
} from '../api.js';
import { Icon } from '../icons/Icon.js';
import { LockIcon, PersonIcon } from './env-icons.js';
import {
  describeEnvError,
  formatFullTime,
  formatRelativeTime,
  sourceActorLabel,
} from './env-utils.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';

export interface HistoryDrawerProps {
  open: boolean;
  variables: EnvironmentVariableMeta[];
  /** `null` shows every variable's history; a key narrows the drawer to that variable. */
  focusKey: string | null;
  /** Bumped by the tab after a mutation so the drawer refetches its histories. */
  refreshToken: number;
  onClose(): void;
  /** Re-read the variable list after a rollback; the drawer refetches via `refreshToken`. */
  onChanged(): void | Promise<void>;
}

interface HistoryItem {
  key: string;
  kind: EnvKind;
  variable: EnvironmentVariableMeta;
  entry: EnvironmentVariableHistoryEntry;
}

let drawerScopeSeq = 0;

/**
 * The right-hand change-history drawer. A plain variable shows old/new values and offers a
 * one-click rollback to the preceding version; a secret shows only the fixed copy that says
 * encrypted values are not recorded or rolled back in plaintext.
 */
export function HistoryDrawer(props: HistoryDrawerProps) {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [rollbackBusy, setRollbackBusy] = useState<string | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const scopeRef = useRef(`env-history-drawer-${(drawerScopeSeq += 1)}`);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;

  const targets = useMemo(
    () =>
      props.focusKey === null
        ? props.variables
        : props.variables.filter((variable) => variable.key === props.focusKey),
    [props.variables, props.focusKey],
  );
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const keySignature = targets.map((variable) => `${variable.key}:${variable.kind}`).join('|');

  useEffect(() => {
    if (!props.open) return;
    setRollbackError(null);
    setSuccessMessage(null);
  }, [props.open, props.focusKey]);

  useEffect(() => {
    if (!props.open) return;
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, [props.open]);

  useEffect(() => {
    if (!props.open) return;
    let cancelled = false;
    const current = targetsRef.current;
    if (current.length === 0) {
      setItems([]);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    void Promise.all(
      current.map(async (variable) => {
        const result = await getEnvironmentVariableHistory(variable.key);
        return result.history.map<HistoryItem>((entry) => ({
          key: variable.key,
          kind: variable.kind,
          variable,
          entry,
        }));
      }),
    )
      .then((groups) => {
        if (cancelled) return;
        const flat = groups.flat();
        flat.sort((left, right) => {
          const leftAt = Date.parse(left.entry.at);
          const rightAt = Date.parse(right.entry.at);
          if (!Number.isNaN(leftAt) && !Number.isNaN(rightAt) && rightAt !== leftAt) {
            return rightAt - leftAt;
          }
          return right.entry.version - left.entry.version;
        });
        setItems(flat);
      })
      .catch((fetchError: unknown) => {
        if (cancelled) return;
        setError(describeEnvError(fetchError));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [props.open, props.focusKey, keySignature, props.refreshToken, reloadTick]);

  if (!props.open) return null;

  const rollback = async (item: HistoryItem) => {
    const targetVersion = item.entry.version - 1;
    if (targetVersion < 1) return;
    const busyId = `${item.key}@${String(item.entry.version)}`;
    setRollbackBusy(busyId);
    setRollbackError(null);
    setSuccessMessage(null);
    try {
      await rollbackEnvironmentVariable(item.key, targetVersion);
      setSuccessMessage(`已将「${item.key}」回退到上一版本`);
      await Promise.resolve(props.onChanged());
    } catch (rollbackFailure) {
      setRollbackError(describeEnvError(rollbackFailure));
    } finally {
      setRollbackBusy(null);
    }
  };

  return (
    <aside
      data-env-history-drawer="true"
      aria-label="变更历史与一键回退"
      className="fixed bottom-0 right-0 top-12 z-40 flex w-[390px] max-w-[calc(100vw-220px)] flex-col border-l border-border bg-surface"
    >
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border/60 px-4">
        <div className="flex items-center gap-2">
          <Icon name="history" size={18} className="text-accent" />
          <h2 className="font-title-md text-title-md text-text-primary">变更历史与一键回退</h2>
        </div>
        <button
          type="button"
          aria-label="关闭抽屉"
          onClick={props.onClose}
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
        >
          <Icon name="close" size={18} />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        {successMessage === null ? null : (
          <p
            role="status"
            className="rounded-lg bg-success-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-success-ink"
          >
            {successMessage}
          </p>
        )}
        {rollbackError === null ? null : (
          <p
            role="alert"
            className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
          >
            回退失败：{rollbackError}，可再次点击「一键回退」重试。
          </p>
        )}

        {loading ? (
          <p
            role="status"
            className="rounded-lg border border-dashed border-border bg-surface-sunken px-3 py-3 text-center font-body-sm text-body-sm text-text-secondary"
          >
            正在加载变更历史…
          </p>
        ) : error !== null ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-surface px-3 py-4 text-center">
            <p className="font-body-sm text-body-sm text-danger-ink">
              变更历史加载失败：{error}
            </p>
            <button
              type="button"
              onClick={() => setReloadTick((tick) => tick + 1)}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
            >
              <Icon name="refresh" size={14} />
              <span>重试</span>
            </button>
          </div>
        ) : items.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border bg-surface-sunken px-3 py-4 text-center font-body-sm text-body-sm text-text-secondary">
            还没有变更记录。新增或更新环境变量后，变更会记录在这里。
          </p>
        ) : (
          items.map((item) => {
            const isSecret = item.kind === 'secret';
            const busyId = `${item.key}@${String(item.entry.version)}`;
            const busy = rollbackBusy === busyId;
            const sourceLabel = sourceActorLabel(item.entry.source, item.variable);
            return (
              <div
                key={`${item.key}-${String(item.entry.version)}-${item.entry.at}-${item.entry.change}`}
                data-env-history-key={item.key}
                data-env-history-version={item.entry.version}
                className="flex flex-col gap-2.5 rounded-lg border border-border/60 bg-surface p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {isSecret ? (
                      <LockIcon size={14} className="shrink-0 text-text-secondary" />
                    ) : null}
                    <span className="truncate font-mono-md text-mono-md font-semibold text-text-primary">
                      {item.key}
                    </span>
                  </div>
                  <span
                    className="shrink-0 font-label-sm text-label-sm text-text-secondary"
                    title={formatFullTime(item.entry.at)}
                  >
                    {formatRelativeTime(item.entry.at)}
                  </span>
                </div>

                <div>
                  <span
                    className={
                      item.entry.source.type === 'agent'
                        ? 'inline-flex h-5 items-center gap-1 rounded-lg bg-accent-soft/60 px-1.5 font-label-sm text-label-sm text-accent-ink'
                        : 'inline-flex h-5 items-center gap-1 rounded-lg bg-surface-sunken px-1.5 font-label-sm text-label-sm text-text-secondary'
                    }
                  >
                    {item.entry.source.type === 'agent' ? (
                      <Icon name="smart_toy" size={12} />
                    ) : (
                      <PersonIcon size={12} />
                    )}
                    <span>{sourceLabel}</span>
                  </span>
                </div>

                {isSecret ? (
                  <div className="rounded-lg border border-border/40 bg-surface-sunken/60 p-2.5 font-body-sm text-body-sm text-text-secondary">
                    已更新加密值（敏感变量不记录历史明文，不支持回退明文）
                  </div>
                ) : (
                  <>
                    <div className="flex flex-col gap-1 rounded-lg border border-border/40 bg-surface-sunken/60 p-2 font-mono-sm text-mono-sm">
                      <div className="flex items-start gap-1.5 text-text-secondary">
                        <span className="w-6 shrink-0 font-sans font-label-sm text-label-sm text-text-secondary">
                          旧值
                        </span>
                        <span className="min-w-0 break-all line-through">
                          {item.entry.beforeValue === undefined || item.entry.beforeValue === ''
                            ? '（空值）'
                            : item.entry.beforeValue}
                        </span>
                      </div>
                      <div className="flex items-start gap-1.5 text-text-primary">
                        <span className="w-6 shrink-0 font-sans font-label-sm text-label-sm font-medium text-accent">
                          新值
                        </span>
                        <span className="min-w-0 break-all">
                          {item.entry.afterValue === undefined || item.entry.afterValue === ''
                            ? '（空值）'
                            : item.entry.afterValue}
                        </span>
                      </div>
                    </div>
                    {item.entry.version > 1 ? (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          data-env-action="rollback"
                          disabled={rollbackBusy !== null}
                          onClick={() => void rollback(item)}
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
                        >
                          <Icon name="undo" size={14} />
                          <span>{busy ? '回退中…' : '一键回退'}</span>
                        </button>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
