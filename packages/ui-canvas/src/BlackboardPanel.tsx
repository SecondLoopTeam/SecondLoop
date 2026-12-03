import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BlackboardSnapshot } from '@secondloop/core';

/**
 * The shared blackboard, as an editor.
 *
 * It renders what it is given and reports every change upward; it never saves. The
 * workbench owns the draft (and its revision), so a panel that kept its own copy
 * could silently overwrite a save that happened while the operator was typing.
 *
 * What it does keep is the *raw text* of each row. The value handed upward is parsed
 * JSON where possible, but re-deriving the textbox contents from that parsed value on
 * every keystroke would rewrite `1.` into `1` and move the caret out from under the
 * operator. So the text is the local truth and the parsed value is the derived one.
 */

export interface BlackboardPanelProps {
  blackboard: BlackboardSnapshot;
  onChange(next: BlackboardSnapshot): void;
  /** True while a save is in flight, so the panel can show that edits are unsaved. */
  dirty: boolean;
}

type EntryRow = { key: string; value: string };

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  // The lib types say `string`, but `JSON.stringify` really returns `undefined` for
  // values it cannot represent (undefined, functions, symbols). Widening the annotation
  // states the runtime truth instead of asserting it away.
  const encoded: string | undefined = JSON.stringify(value);
  return encoded === undefined ? String(value) : encoded;
}

function toRows(entries: Record<string, unknown>): EntryRow[] {
  return Object.entries(entries).map(([key, value]) => ({ key, value: formatValue(value) }));
}

function parseValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed;
  } catch {
    // A value the operator typed as plain prose is a string, not a parse failure.
    return raw;
  }
}

export function BlackboardPanel({ blackboard, onChange, dirty }: BlackboardPanelProps) {
  const [rows, setRows] = useState<EntryRow[]>(() => toRows(blackboard.entries));
  const assets = useMemo<Array<[string, string]>>(
    () => Object.entries(blackboard.assetUris),
    [blackboard.assetUris],
  );
  const [newKey, setNewKey] = useState('');
  const [newAssetKey, setNewAssetKey] = useState('');

  // The snapshot this panel last emitted. A change that came back as that same object
  // is our own edit echoed by the parent and must not reset the textboxes; anything
  // else (a reload, a conflict recovery) replaces them.
  const emitted = useRef<BlackboardSnapshot | null>(null);

  useEffect(() => {
    if (emitted.current === blackboard) return;
    setRows(toRows(blackboard.entries));
  }, [blackboard]);

  const commitEntries = useCallback(
    (next: EntryRow[]) => {
      setRows(next);
      const entries: Record<string, unknown> = {};
      for (const row of next) {
        if (row.key.trim().length === 0) continue;
        entries[row.key] = parseValue(row.value);
      }
      const snapshot: BlackboardSnapshot = { ...blackboard, entries };
      emitted.current = snapshot;
      onChange(snapshot);
    },
    [blackboard, onChange],
  );

  const commitAssets = useCallback(
    (next: Array<[string, string]>) => {      const assetUris: Record<string, string> = {};
      for (const [key, uri] of next) {
        if (key.trim().length === 0) continue;
        assetUris[key] = uri;
      }
      const snapshot: BlackboardSnapshot = { ...blackboard, assetUris };
      emitted.current = snapshot;
      onChange(snapshot);
    },
    [blackboard, onChange],
  );

  const updateRow = (index: number, patch: Partial<EntryRow>): void => {
    commitEntries(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const removeRow = (index: number): void => {
    commitEntries(rows.filter((_, i) => i !== index));
  };

  return (
    <section className="slc-panel slc-blackboard" aria-label="Shared blackboard">
      <header className="slc-panel__head">
        <h2>Blackboard</h2>
        <span className="slc-panel__meta">
          v{blackboard.version}
          {dirty ? <em className="slc-panel__dirty">unsaved</em> : null}
        </span>
      </header>

      <p className="slc-panel__hint" title={blackboard.contentHash}>
        hash {blackboard.contentHash.slice(0, 12)}
      </p>

      {/* The blackboard is side state shared by every step, so it is where DNA goes — not
          where one task's input goes. Saying so here is the only place an operator would
          look before typing a brief into it and invalidating the whole graph. */}
      <p className="slc-panel__hint slc-blackboard__scope">
        Shared across every step: brand voice, banned words, a house style anchor. For one
        task&apos;s specific input, add an entry artifact node on the canvas instead — editing
        this panel invalidates every step that reads it.
      </p>

      <div className="slc-blackboard__entries">
        {rows.length === 0 ? <p className="slc-empty">No entries yet.</p> : null}
        {rows.map((row, index) => (
          <div className="slc-row" key={`${row.key}-${String(index)}`}>
            <input
              className="slc-row__key"
              value={row.key}
              aria-label={`Entry ${String(index + 1)} key`}
              onChange={(event) => updateRow(index, { key: event.target.value })}
            />
            <input
              className="slc-row__value"
              value={row.value}
              aria-label={`Entry ${String(index + 1)} value`}
              onChange={(event) => updateRow(index, { value: event.target.value })}
            />
            <button
              type="button"
              className="slc-row__remove"
              onClick={() => removeRow(index)}
              aria-label={`Remove entry ${row.key}`}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      <form
        className="slc-row slc-row--add"
        onSubmit={(event) => {
          event.preventDefault();
          const key = newKey.trim();
          if (key.length === 0) return;
          commitEntries([...rows, { key, value: '' }]);
          setNewKey('');
        }}
      >
        <input
          value={newKey}
          onChange={(event) => setNewKey(event.target.value)}
          placeholder="New entry key"
          aria-label="New entry key"
        />
        <button type="submit">Add</button>
      </form>

      <h3 className="slc-panel__subhead">Assets</h3>
      {assets.length === 0 ? <p className="slc-empty">No assets yet.</p> : null}
      {assets.map(([key, uri]) => (
        <div className="slc-row" key={key}>
          <input
            className="slc-row__key"
            value={key}
            readOnly
            aria-label={`Asset ${key} key`}
          />
          <input
            className="slc-row__value"
            value={uri}
            aria-label={`Asset ${key} uri`}
            onChange={(event) =>
              commitAssets(
                assets.map(
                  ([existingKey, existingUri]): [string, string] =>
                    existingKey === key
                      ? [key, event.target.value]
                      : [existingKey, existingUri],
                ),
              )
            }
          />
          <button
            type="button"
            className="slc-row__remove"
            onClick={() =>
              commitAssets(assets.filter(([existingKey]) => existingKey !== key))
            }
            aria-label={`Remove asset ${key}`}
          >
            ×
          </button>
        </div>
      ))}

      <form
        className="slc-row slc-row--add"
        onSubmit={(event) => {
          event.preventDefault();
          const key = newAssetKey.trim();
          if (key.length === 0) return;
          commitAssets([...assets, [key, '']]);
          setNewAssetKey('');
        }}
      >
        <input
          value={newAssetKey}
          onChange={(event) => setNewAssetKey(event.target.value)}
          placeholder="New asset key"
          aria-label="New asset key"
        />
        <button type="submit">Add</button>
      </form>
    </section>
  );
}
