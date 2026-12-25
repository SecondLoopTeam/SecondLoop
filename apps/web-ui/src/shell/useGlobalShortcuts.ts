import { useEffect, useRef } from 'react';
import { isEditableTarget } from './is-editable-target.js';

/**
 * What the global key listener should do, given one key event and the shell's state.
 *
 * Kept as a pure function so the whole key map — including the interception rules that are
 * easy to get subtly wrong — can be tested without mounting a component or synthesising a
 * real focus. The rules are ordered deliberately:
 *
 * 1. A disabled listener does nothing.
 * 2. Any centred modal (settings, preflight, review) swallows everything, `Cmd+K` included:
 *    opening a second layer on top of a dialog the operator is already in is never what they
 *    meant.
 * 3. `Cmd/Ctrl+K` toggles the palette whenever no such modal is up — even from inside a
 *    text field, because the palette is how a keyboard operator escapes a field to run
 *    something, and the design says so explicitly.
 * 4. With the palette open, every other key belongs to the palette's own navigation.
 * 5. Typing in a text field keeps every editing key (`Backspace`, `Delete`, `F2`, `⌘Z`,
 *    `⌘D`, …). These are exactly the keys the canvas binds, so hijacking them made editing a
 *    node's text impossible.
 * 6. Only on the bare canvas do the single-key shortcuts fire.
 */

export interface ShortcutHandlers {
  onTogglePalette(): void;
  onRun(): void;
  onUndo(): void;
  onRedo(): void;
  onTidy(): void;
  onFocusNextPending(): void;
  onRenameSelected(): void;
  onCopySelected(): void;
  onDeleteSelected(): void;
}

export interface ShortcutState {
  enabled: boolean;
  paletteOpen: boolean;
  modalOpen: boolean;
  /** Shared tidy guard (snapshot/new draft/in-flight) so Shift+Alt+F respects it too. */
  tidyDisabled?: boolean;
}

/** The action a key event resolves to, or `null` when it is left for something else. */
export type ResolvedShortcut = keyof ShortcutHandlers | 'togglePalette' | null;

export function resolveShortcut(
  e: KeyboardEvent,
  state: ShortcutState,
  editable: boolean,
): ResolvedShortcut {
  if (!state.enabled) return null;
  // A centred modal owns the keyboard; not even Cmd+K gets through.
  if (state.modalOpen) return null;

  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();

  // Cmd/Ctrl+K is the one shortcut allowed from inside a text field, and it toggles the
  // palette whether it is open (close) or closed (open).
  if (mod && !e.shiftKey && !e.altKey && key === 'k') return 'togglePalette';

  // With the palette open, every other key is the palette's own to navigate/execute.
  if (state.paletteOpen) return null;

  // A focused text field keeps all the editing keys we would otherwise bind on the canvas.
  if (editable) return null;

  // Undo / redo. `Shift+Cmd/Ctrl+Z` and `Ctrl+Y` are both redo.
  if (key === 'z' && mod) return e.shiftKey ? 'onRedo' : 'onUndo';
  if (key === 'y' && e.ctrlKey && !e.metaKey) return 'onRedo';

  // Run the whole graph.
  if (mod && !e.shiftKey && !e.altKey && e.key === 'Enter') return 'onRun';

  // Tidy the canvas: `Shift+Alt+F`, with no command/control modifier. The unified tidy
  // guard (snapshot / new draft / already tidying) disables the shortcut with the buttons.
  if (e.shiftKey && e.altKey && !mod && key === 'f') {
    return state.tidyDisabled === true ? null : 'onTidy';
  }

  // Jump to the next pending decision.
  if (mod && !e.shiftKey && !e.altKey && key === 'j') return 'onFocusNextPending';

  // Rename / copy / delete the selected node.
  if (e.key === 'F2') return 'onRenameSelected';
  if (mod && !e.shiftKey && !e.altKey && key === 'd') return 'onCopySelected';
  if (e.key === 'Delete' || e.key === 'Backspace') return 'onDeleteSelected';

  return null;
}

/**
 * Attach the global key listener once and dispatch through the latest handlers/state.
 *
 * The listener lives in a ref so re-renders (the shell re-renders every poll) never
 * re-subscribe and never see a stale closure; the effect itself runs exactly once.
 */
export function useGlobalShortcuts(handlers: ShortcutHandlers, state: ShortcutState): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = resolveShortcut(event, stateRef.current, isEditableTarget(event.target));
      if (action === null) return;
      event.preventDefault();
      if (action === 'togglePalette') handlersRef.current.onTogglePalette();
      else handlersRef.current[action]();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
