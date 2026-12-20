import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EnvKind, EnvironmentVariableMeta } from '@secondloop/core';
import {
  createEnvironmentVariable,
  deleteEnvironmentVariable,
  listEnvironmentVariables,
  revealEnvironmentVariable,
  updateEnvironmentVariable,
  type UpdateEnvironmentVariableRequest,
} from '../api.js';
import { Icon } from '../icons/Icon.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { EnvVariableCard } from './EnvVariableCard.js';
import {
  EnvVariableFormModal,
  type EnvVariableFormDraft,
} from './EnvVariableFormModal.js';
import { HistoryDrawer } from './HistoryDrawer.js';
import { SearchIcon } from './env-icons.js';
import { describeEnvError } from './env-utils.js';

type FilterId = 'all' | 'plain' | 'secret' | 'pending';

const FILTERS: Array<{ id: FilterId; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'plain', label: '普通' },
  { id: 'secret', label: '敏感' },
  { id: 'pending', label: '待填写' },
];

type FormState =
  | { mode: 'create' }
  | { mode: 'edit'; variable: EnvironmentVariableMeta };

/**
 * 设置中心 · 环境变量.
 *
 * Lists the workspace's global plain and secret variables, supports create / edit / delete,
 * masks every secret except while its eye toggle is active, and opens the change-history
 * drawer for one variable or the whole workspace. Rollback itself lives in the drawer.
 */
export function EnvVariablesTab() {
  const [variables, setVariables] = useState<EnvironmentVariableMeta[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterId>('all');
  const [infoDismissed, setInfoDismissed] = useState(false);

  const [revealed, setRevealed] = useState<{ key: string; value: string } | null>(null);
  const [revealBusyKey, setRevealBusyKey] = useState<string | null>(null);
  const [revealError, setRevealError] = useState<string | null>(null);

  const [formState, setFormState] = useState<FormState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<EnvironmentVariableMeta | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyFocusKey, setHistoryFocusKey] = useState<string | null>(null);
  const [historyRefresh, setHistoryRefresh] = useState(0);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async (options?: { silent?: boolean }) => {
    if (options?.silent !== true) setLoading(true);
    try {
      const result = await listEnvironmentVariables();
      if (!mountedRef.current) return;
      setVariables(result.variables);
      setLoadError(null);
      setRevealed(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setLoadError(describeEnvError(error));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Losing window focus is also a blur: drop any revealed secret immediately.
  useEffect(() => {
    if (revealed === null) return;
    const clear = () => setRevealed(null);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') clear();
    };
    window.addEventListener('blur', clear);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', clear);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [revealed]);

  // Zero-leak guard: while a secret is revealed, a pointerdown anywhere outside its value
  // box masks it again at once. Clicking the search field or a filter pill does not move
  // focus off the value box, so the blur handler alone missed it — this closes that gap.
  useEffect(() => {
    if (revealed === null) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('[data-env-secret-revealed="true"]') !== null
      ) {
        return;
      }
      setRevealed(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [revealed]);

  const refreshAll = useCallback(async () => {
    setRevealed(null);
    await load({ silent: true });
    if (mountedRef.current) setHistoryRefresh((token) => token + 1);
  }, [load]);

  const filtered = useMemo(() => {
    const list = variables ?? [];
    const query = search.trim().toLowerCase();
    return list.filter((variable) => {
      const matchesSearch =
        query === '' ||
        variable.key.toLowerCase().includes(query) ||
        (variable.description ?? '').toLowerCase().includes(query);
      if (!matchesSearch) return false;
      if (filter === 'plain') return variable.kind === 'plain';
      if (filter === 'secret') return variable.kind === 'secret';
      if (filter === 'pending') return variable.status === 'pending' || !variable.filled;
      return true;
    });
  }, [variables, search, filter]);

  const openCreate = () => {
    setRevealed(null);
    setRevealError(null);
    setFormState({ mode: 'create' });
  };

  const openEdit = (variable: EnvironmentVariableMeta) => {
    setRevealed(null);
    setRevealError(null);
    setFormState({ mode: 'edit', variable });
  };

  const openHistory = (variable: EnvironmentVariableMeta) => {
    setRevealed(null);
    setRevealError(null);
    setHistoryFocusKey(variable.key);
    setHistoryOpen(true);
  };

  const toggleHistory = () => {
    setRevealed(null);
    setRevealError(null);
    setHistoryOpen((open) => {
      if (open) return false;
      setHistoryFocusKey(null);
      return true;
    });
  };

  const closeHistory = () => {
    setHistoryOpen(false);
    setHistoryFocusKey(null);
  };

  const openDelete = (variable: EnvironmentVariableMeta) => {
    setRevealed(null);
    setRevealError(null);
    setDeleteError(null);
    setDeleteTarget(variable);
  };

  const toggleReveal = async (variable: EnvironmentVariableMeta) => {
    if (revealed?.key === variable.key) {
      setRevealed(null);
      return;
    }
    if (revealBusyKey !== null) return;
    setRevealed(null);
    setRevealError(null);
    setRevealBusyKey(variable.key);
    try {
      const result = await revealEnvironmentVariable(variable.key);
      if (!mountedRef.current) return;
      setRevealed({ key: result.key === '' ? variable.key : result.key, value: result.value });
    } catch (error) {
      if (mountedRef.current) {
        setRevealError(`读取敏感值失败：${describeEnvError(error)}`);
      }
    } finally {
      if (mountedRef.current) setRevealBusyKey(null);
    }
  };

  const submitForm = async (draft: EnvVariableFormDraft) => {
    if (formState === null) return;
    if (formState.mode === 'create') {
      await createEnvironmentVariable({
        key: draft.key,
        kind: draft.kind,
        ...(draft.value === '' ? {} : { value: draft.value }),
        ...(draft.description === '' ? {} : { description: draft.description }),
      });
    } else {
      const target = formState.variable;
      const request: UpdateEnvironmentVariableRequest = {
        description: draft.description,
        expectedVersion: target.version,
      };
      if (target.kind === 'plain' || draft.value !== '') {
        request.value = draft.value;
      }
      await updateEnvironmentVariable(target.key, request);
    }
    await refreshAll();
  };

  const confirmDelete = async () => {
    if (deleteTarget === null) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteEnvironmentVariable(deleteTarget.key, deleteTarget.version);
      const removedKey = deleteTarget.key;
      setDeleteTarget(null);
      if (historyFocusKey === removedKey) setHistoryFocusKey(null);
      await refreshAll();
    } catch (error) {
      setDeleteError(describeEnvError(error));
    } finally {
      if (mountedRef.current) setDeleteBusy(false);
    }
  };

  const existingKeys = useMemo(
    () => (variables ?? []).map((variable) => variable.key),
    [variables],
  );

  const formInitial =
    formState?.mode === 'edit'
      ? {
          key: formState.variable.key,
          kind: formState.variable.kind,
          value: formState.variable.kind === 'plain' ? formState.variable.plainValue ?? '' : '',
          description: formState.variable.description ?? '',
          filled: formState.variable.filled,
        }
      : {
          key: '',
          kind: 'plain' as EnvKind,
          value: '',
          description: '',
          filled: false,
        };

  const content = (
    <>
      {infoDismissed ? null : (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-sunken px-3.5 py-2.5">
          <div className="flex items-center gap-2.5 font-body-sm text-body-sm text-text-secondary">
            <Icon name="info" size={18} className="shrink-0 text-accent" />
            <span>
              全局环境变量对全部工作流生效，优先级为：
              <strong className="font-semibold text-text-primary">
                步骤单独指定 &gt; 工作流共享参数 &gt; 全局环境变量
              </strong>
              。
            </span>
          </div>
          <button
            type="button"
            aria-label="收起提示"
            onClick={() => setInfoDismissed(true)}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative w-64 max-w-full">
            <SearchIcon
              size={16}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-secondary"
            />
            <input
              type="text"
              value={search}
              aria-label="按变量名或用途搜索"
              placeholder="按变量名或用途搜索…"
              onChange={(event) => {
                setSearch(event.target.value);
                setRevealed(null);
              }}
              className="h-8 w-full rounded-lg border border-border bg-surface pl-8 pr-3 font-body-sm text-body-sm text-text-primary placeholder:text-text-secondary transition-all focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
            />
          </div>
          <div
            role="group"
            aria-label="类型筛选"
            className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface p-0.5"
          >
            {FILTERS.map((entry) => {
              const active = filter === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setFilter(entry.id);
                    setRevealed(null);
                  }}
                  className={
                    active
                      ? 'h-6 rounded-lg bg-surface-sunken px-2.5 font-label-md text-label-md font-semibold text-accent focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
                      : 'h-6 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
                  }
                >
                  {entry.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-pressed={historyOpen}
            onClick={toggleHistory}
            className={
              historyOpen
                ? 'inline-flex h-8 items-center gap-1.5 rounded-lg border border-accent/40 bg-surface-sunken px-3 font-label-md text-label-md font-semibold text-accent transition-colors focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
                : 'inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
            }
          >
            <Icon name="history" size={16} />
            <span>变更历史</span>
          </button>
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
          >
            <Icon name="add" size={16} />
            <span>新增环境变量</span>
          </button>
        </div>
      </div>

      {revealError === null ? null : (
        <p
          role="alert"
          className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
        >
          {revealError}，可再次点击眼睛重试。
        </p>
      )}

      {loadError === null || variables === null ? null : (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
        >
          <span>环境变量刷新失败：{loadError}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex h-6 items-center gap-1 rounded-lg border border-danger/40 bg-surface px-2 font-label-sm text-label-sm text-danger-ink hover:bg-danger-soft/60 focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
          >
            <Icon name="refresh" size={13} />
            <span>重试</span>
          </button>
        </div>
      )}

      {variables === null && loading ? (
        <p
          role="status"
          className="rounded-lg border border-dashed border-border bg-surface px-3 py-6 text-center font-body-sm text-body-sm text-text-secondary"
        >
          正在读取环境变量…
        </p>
      ) : variables === null ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-surface px-4 py-8 text-center">
          <p role="alert" className="font-body-sm text-body-sm text-danger-ink">
            环境变量加载失败：{loadError ?? '请稍后重试'}
          </p>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
          >
            <Icon name="refresh" size={14} />
            <span>重试</span>
          </button>
        </div>
      ) : variables.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-surface px-6 py-10 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-accent-soft/60 text-accent-ink">
            <Icon name="data_object" size={20} />
          </div>
          <div className="flex flex-col gap-1">
            <p className="font-title-md text-title-md text-text-primary">还没有环境变量</p>
            <p className="max-w-[420px] font-body-sm text-body-sm text-text-secondary">
              全局环境变量可被所有工作流复用，例如飞书群名、接口密钥。先新增一个；若只给单个工作流使用，可在画布左侧「共享设定」里配置工作流共享参数。
            </p>
          </div>
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
          >
            <Icon name="add" size={16} />
            <span>新增环境变量</span>
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-surface px-4 py-8 text-center">
          <p className="font-body-sm text-body-sm text-text-secondary">
            没有匹配的环境变量，试试更换搜索词或筛选条件。
          </p>
          <button
            type="button"
            onClick={() => {
              setSearch('');
              setFilter('all');
              setRevealed(null);
            }}
            className="inline-flex h-7 items-center rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
          >
            清除筛选
          </button>
        </div>
      ) : (
        <ul className="flex flex-col gap-2" aria-label="环境变量列表">
          {filtered.map((variable) => (
            <EnvVariableCard
              key={variable.key}
              variable={variable}
              revealedValue={revealed?.key === variable.key ? revealed.value : null}
              revealBusy={revealBusyKey === variable.key}
              onToggleReveal={(target) => void toggleReveal(target)}
              onHideReveal={() => {
                setRevealed((current) => (current?.key === variable.key ? null : current));
              }}
              onEdit={openEdit}
              onHistory={openHistory}
              onDelete={openDelete}
            />
          ))}
        </ul>
      )}
    </>
  );

  return (
    <section aria-labelledby="env-variables-title" className="flex flex-col gap-4">
      <h2 id="env-variables-title" className="sr-only">
        环境变量
      </h2>
      <div
        className={
          historyOpen
            ? 'flex flex-col gap-4 xl:pr-[390px]'
            : 'flex flex-col gap-4'
        }
      >
        {content}
      </div>

      <HistoryDrawer
        open={historyOpen}
        variables={variables ?? []}
        focusKey={historyFocusKey}
        refreshToken={historyRefresh}
        onClose={closeHistory}
        onChanged={refreshAll}
      />

      {formState === null ? null : (
        <EnvVariableFormModal
          key={formState.mode === 'edit' ? `edit-${formState.variable.key}` : 'create'}
          mode={formState.mode}
          initial={formInitial}
          existingKeys={existingKeys}
          onSubmit={submitForm}
          onClose={() => setFormState(null)}
        />
      )}

      {deleteTarget === null ? null : (
        <ConfirmDialog
          title="删除环境变量"
          message={deleteMessage(deleteTarget)}
          confirmLabel="删除"
          tone="danger"
          busy={deleteBusy}
          error={deleteError}
          onConfirm={() => void confirmDelete()}
          onCancel={() => {
            if (!deleteBusy) {
              setDeleteTarget(null);
              setDeleteError(null);
            }
          }}
        />
      )}
    </section>
  );
}

function deleteMessage(variable: EnvironmentVariableMeta): string {
  const referenced = variable.referencedWorkflows ?? [];
  if (referenced.length === 0) {
    return `确定要删除环境变量「${variable.key}」吗？当前没有工作流引用它，删除后无法恢复。`;
  }
  const names = referenced.map((workflow) => `「${workflow.name}」`).join('、');
  return `确定要删除环境变量「${variable.key}」吗？它仍被 ${String(
    referenced.length,
  )} 个工作流引用：${names}。删除后这些工作流将无法读取该变量，且无法恢复。`;
}
