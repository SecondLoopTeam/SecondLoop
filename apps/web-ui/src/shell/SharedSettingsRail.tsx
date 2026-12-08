import type { BlackboardSnapshot } from '@secondloop/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';

/**
 * The shared settings rail.
 *
 * Collapsed by default — that is a subtraction rule, not a preference: it holds cross-step
 * material that an operator looks at occasionally, while the graph is what they look at
 * constantly. The trigger sits at the canvas's top-left and carries the entry count, so the
 * rail's contents are never a surprise.
 *
 * Two sections, and the split matters. *Shared parameters* are values every step reads;
 * *shared material* is files. They are separated because a file needs a size and a copy
 * action while a value needs an editor, and mixing them would give both the wrong controls.
 * Storage paths are never shown: an operator names a file, not a protocol URI.
 */

export interface SharedSettingsRailProps {
  blackboard: BlackboardSnapshot;
  onChange(next: BlackboardSnapshot): void;
  /** The number of entries plus assets, for the collapsed trigger. */
  count: number;
  expanded: boolean;
  onToggle(): void;
  onUpload(): void;
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  const encoded: string | undefined = JSON.stringify(value);
  return encoded === undefined ? String(value) : encoded;
}

function parseValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Prose is a string, not a parse failure.
    return raw;
  }
}

/** The readable file name a storage URI ends with; the protocol path is not for display. */
function fileNameOf(uri: string): string {
  const tail = uri.split('/').at(-1) ?? uri;
  return tail;
}

export function SharedSettingsRail(props: SharedSettingsRailProps) {
  const { blackboard, onChange, expanded, onToggle } = props;
  const entries = Object.entries(blackboard.entries);
  const assets = Object.entries(blackboard.assetUris);

  // The raw text of each row is local truth: re-deriving it from the parsed value on every
  // keystroke would rewrite `1.` into `1` and move the caret out from under the operator.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [newKey, setNewKey] = useState('');
  const emitted = useRef<BlackboardSnapshot | null>(null);

  useEffect(() => {
    if (emitted.current === blackboard) return;
    setDrafts({});
  }, [blackboard]);

  const commit = useCallback(
    (nextEntries: Record<string, unknown>) => {
      const snapshot: BlackboardSnapshot = { ...blackboard, entries: nextEntries };
      emitted.current = snapshot;
      onChange(snapshot);
    },
    [blackboard, onChange],
  );

  const setEntry = (key: string, raw: string) => {
    commit({ ...blackboard.entries, [key]: parseValue(raw) });
  };

  const removeEntry = (key: string) => {
    const next = { ...blackboard.entries };
    delete next[key];
    commit(next);
  };

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={onToggle}
        className="absolute left-3 top-3 z-30 flex h-11 items-center gap-1.5 rounded-lg border border-border bg-surface px-2 text-xs font-label-md text-text-primary floating-shadow transition-all duration-150 hover:bg-surface-sunken active:scale-95 md:h-7"
      >
        <Icon name="dashboard" size={15} className="text-text-secondary" />
        <span>共享设定 · {props.count}</span>
        <Icon name="chevron_right" size={14} className="text-text-secondary" />
      </button>
    );
  }

  return (
    <aside className="z-20 flex h-full w-[260px] shrink-0 flex-col border-r border-border bg-surface">
      <div className="border-b border-border/60 px-space-md py-space-sm">
        <div className="flex items-center justify-between">
          <span className="font-title-md text-title-md text-text-primary">共享设定</span>
          <button
            type="button"
            aria-label="收起"
            onClick={onToggle}
            className="flex h-6 w-6 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
          >
            <Icon name="chevron_left" size={16} />
          </button>
        </div>
        <p className="mt-1 font-body-sm text-body-sm leading-snug text-text-secondary">
          跨步骤共享的全局参数与参考素材（区别于每次运行的入口输入）
        </p>
      </div>

      <div className="flex-1 space-y-space-lg overflow-y-auto p-space-md">
        <section>
          <div className="mb-space-sm flex items-center justify-between">
            <span className="font-label-sm text-label-sm text-text-secondary">共享参数</span>
            <span className="font-mono-sm text-mono-sm text-text-muted">{entries.length}</span>
          </div>
          <div className="space-y-space-sm">
            {entries.map(([key, value]) => (
              <div
                key={key}
                className="group rounded-lg border border-border bg-surface p-space-sm transition-colors hover:bg-surface-sunken/50"
              >
                <div className="mb-1 flex items-center justify-between">
                  <div className="flex min-w-0 items-baseline gap-1.5">
                    <span className="font-label-md text-label-md font-medium text-text-primary">
                      {key}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5 opacity-70 group-hover:opacity-100">
                    <button
                      type="button"
                      aria-label={`编辑 ${key}`}
                      onClick={() => setEditing(editing === key ? null : key)}
                      className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
                    >
                      <Icon name="edit" size={13} />
                    </button>
                    <button
                      type="button"
                      aria-label={`删除 ${key}`}
                      onClick={() => removeEntry(key)}
                      className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-danger-soft hover:text-danger"
                    >
                      <Icon name="delete" size={13} />
                    </button>
                  </div>
                </div>
                {editing === key ? (
                  <input
                    autoFocus
                    defaultValue={drafts[key] ?? formatValue(value)}
                    onChange={(event) =>
                      setDrafts((current) => ({ ...current, [key]: event.target.value }))
                    }
                    onBlur={(event) => {
                      setEntry(key, event.target.value);
                      setEditing(null);
                    }}
                    className="w-full rounded border border-border bg-surface-raised px-1.5 py-1 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none"
                  />
                ) : (
                  <div className="break-words rounded bg-surface-sunken px-1.5 py-1 font-body-sm text-body-sm text-text-primary">
                    {formatValue(value)}
                  </div>
                )}
              </div>
            ))}
          </div>

          <form
            className="mt-space-sm flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              const key = newKey.trim();
              if (key === '') return;
              commit({ ...blackboard.entries, [key]: '' });
              setNewKey('');
            }}
          >
            <input
              value={newKey}
              onChange={(event) => setNewKey(event.target.value)}
              placeholder="参数名"
              className="h-7 min-w-0 flex-1 rounded-lg border border-dashed border-border bg-transparent px-2 font-label-md text-label-md text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
            />
            <button
              type="submit"
              className="flex h-7 shrink-0 items-center justify-center gap-1 rounded-lg border border-dashed border-border px-2 font-label-md text-label-md text-text-secondary hover:border-accent hover:text-accent"
            >
              + 新增参数
            </button>
          </form>
        </section>

        <section className="border-t border-border/60 pt-space-sm">
          <div className="mb-space-sm flex items-center justify-between">
            <span className="font-label-sm text-label-sm text-text-secondary">共享素材</span>
            <span className="font-mono-sm text-mono-sm text-text-muted">{assets.length}</span>
          </div>
          <div className="space-y-space-sm">
            {assets.map(([key, uri]) => (
              <div
                key={key}
                className="group rounded-lg border border-border bg-surface p-space-sm transition-colors hover:bg-surface-sunken/50"
              >
                <div className="mb-1 flex items-center justify-between">
                  <div className="flex min-w-0 items-center gap-1">
                    <Icon name="description" size={14} className="text-text-secondary" />
                    <span className="truncate font-label-md text-label-md font-medium text-text-primary">
                      {key}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5 opacity-70 group-hover:opacity-100">
                    <button
                      type="button"
                      aria-label={`复制 ${key}`}
                      onClick={() => void navigator.clipboard.writeText(uri)}
                      className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
                    >
                      <Icon name="content_copy" size={13} />
                    </button>
                    <button
                      type="button"
                      aria-label={`删除 ${key}`}
                      onClick={() => {
                        const next = { ...blackboard.assetUris };
                        delete next[key];
                        onChange({ ...blackboard, assetUris: next });
                      }}
                      className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-danger-soft hover:text-danger"
                    >
                      <Icon name="delete" size={13} />
                    </button>
                  </div>
                </div>
                <div className="truncate rounded bg-surface-sunken px-1.5 py-1 font-mono-sm text-mono-sm text-text-secondary">
                  {fileNameOf(uri)}
                </div>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={props.onUpload}
            className="mt-space-sm flex h-7 w-full items-center justify-center gap-1 rounded-lg border border-dashed border-border font-label-md text-label-md text-text-secondary transition-colors hover:border-accent hover:bg-surface-sunken hover:text-accent"
          >
            + 上传共享素材
          </button>
        </section>
      </div>
    </aside>
  );
}
