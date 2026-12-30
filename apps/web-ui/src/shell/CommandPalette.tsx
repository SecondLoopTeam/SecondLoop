import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import { GROUP_LABEL, filterCommands } from './command-filter.js';
import type { PaletteCommand, PaletteGroup } from './command-filter.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * The `Cmd/Ctrl+K` command palette.
 *
 * A centred, keyboard-first front door: type to filter across actions, nodes and
 * workflow/run switching; `↑↓` moves the highlight; `⏎` runs the highlighted command;
 * `Esc` closes. The palette itself does not listen for the global `Cmd+K` — that belongs to
 * `useGlobalShortcuts` — so there is one owner of the open/close state and the palette stays
 * a plain presentational list once it is up.
 *
 * `open` gates a fresh inner dialog rather than CSS visibility: mounting on open resets the
 * query and the highlight each time, and lets the focus trap run against a populated DOM.
 */

export interface CommandPaletteProps {
  open: boolean;
  commands: PaletteCommand[];
  onClose(): void;
  onExecute(id: string): void;
}

const GROUP_ORDER: PaletteGroup[] = ['action', 'goto-node', 'switch'];

export function CommandPalette(props: CommandPaletteProps): ReactElement | null {
  if (!props.open) return null;
  return <PaletteDialog {...props} />;
}

function PaletteDialog(props: CommandPaletteProps): ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useModalFocusTrap(dialogRef);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  // The trap focuses the first control, but focusing the search box explicitly guarantees the
  // operator can type immediately even if the trap runs before layout in a test environment.
  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const filtered = filterCommands(props.commands, query);
  const grouped = GROUP_ORDER.map((group) => ({
    group,
    items: filtered.filter((command) => command.group === group),
  }));
  const flat = grouped.flatMap((bucket) => bucket.items);

  // Keep the highlight in range as the query narrows the list (or widen it again).
  useEffect(() => {
    setActiveIndex((index) => (index > flat.length - 1 ? Math.max(flat.length - 1, 0) : index));
  }, [flat.length]);

  const execute = (id: string) => props.onExecute(id);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // IME composition guard: while a Chinese input method is composing, the Enter that
    // confirms the candidate list must not also execute the highlighted command (which
    // could be 「运行整图」). `isComposing` plus the legacy keyCode 229 cover both paths (F5).
    if (event.nativeEvent.isComposing || (event.nativeEvent as KeyboardEvent).keyCode === 229) {
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((index) => (flat.length === 0 ? 0 : Math.min(index + 1, flat.length - 1)));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const active = flat[activeIndex];
      if (active !== undefined) execute(active.id);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      props.onClose();
    }
  };

  let runningIndex = -1;

  return (
    <div className="sl-app-no-drag fixed inset-0 z-50 flex items-start justify-center bg-scrim/25 px-space-md pt-[15vh] backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-palette-title"
        onKeyDown={onKeyDown}
        className="flex max-h-[70vh] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <h1 id="command-palette-title" className="sr-only">
          命令面板
        </h1>

        <div className="border-b border-border px-space-lg py-space-sm">
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder="搜索命令、节点或运行…"
            aria-label="搜索命令"
            className="h-9 w-full rounded-lg bg-transparent font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:outline-none"
          />
        </div>

        <div className="flex-1 overflow-y-auto px-space-sm py-space-sm">
          {flat.length === 0 ? (
            <p className="px-space-md py-space-lg text-center font-body-sm text-body-sm text-text-muted">
              没有匹配的命令，换个关键词试试。
            </p>
          ) : (
            grouped.map((bucket) =>
              bucket.items.length === 0 ? null : (
                <section key={bucket.group} className="mb-1">
                  <h2 className="px-space-sm py-1 font-label-sm text-label-sm text-text-muted">
                    {GROUP_LABEL[bucket.group]}
                  </h2>
                  <ul role="listbox" aria-label={GROUP_LABEL[bucket.group]}>
                    {bucket.items.map((command) => {
                      runningIndex += 1;
                      const index = runningIndex;
                      return (
                        <li key={command.id} role="option" aria-selected={index === activeIndex}>
                          <button
                            type="button"
                            data-command-id={command.id}
                            onMouseEnter={() => setActiveIndex(index)}
                            onClick={() => execute(command.id)}
                            className={`flex w-full items-center justify-between gap-space-sm rounded-lg px-space-sm py-1.5 text-left font-body-sm text-body-sm transition-colors ${
                              index === activeIndex
                                ? 'bg-accent-soft text-text-primary'
                                : 'text-text-secondary hover:bg-surface-sunken'
                            }`}
                          >
                            <span className="min-w-0 truncate">{command.title}</span>
                            {command.hint === undefined ? null : (
                              <kbd className="shrink-0 rounded border border-border bg-surface-sunken px-1.5 font-mono-sm text-mono-sm text-text-muted">
                                {command.hint}
                              </kbd>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ),
            )
          )}
        </div>

        <footer className="flex items-center justify-between border-t border-border bg-surface-sunken/40 px-space-lg py-space-sm font-body-sm text-body-sm text-text-secondary">
          <span>↑↓ 选择 · ⏎ 执行 · Esc 关闭</span>
          <span>共 {flat.length} 个结果</span>
        </footer>
      </div>
    </div>
  );
}
