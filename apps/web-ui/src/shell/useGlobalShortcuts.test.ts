// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { resolveShortcut } from './useGlobalShortcuts.js';
import type { ShortcutState } from './useGlobalShortcuts.js';

function key(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent('keydown', init);
}

function state(overrides: Partial<ShortcutState> = {}): ShortcutState {
  return { enabled: true, paletteOpen: false, modalOpen: false, ...overrides };
}

describe('resolveShortcut', () => {
  it('toggles the palette on Cmd/Ctrl+K even from a text field', () => {
    expect(resolveShortcut(key({ key: 'k', metaKey: true }), state(), true)).toBe('togglePalette');
    expect(resolveShortcut(key({ key: 'k', ctrlKey: true }), state(), true)).toBe('togglePalette');
  });

  it('still toggles the palette on Cmd+K when the palette is open (to close it)', () => {
    expect(resolveShortcut(key({ key: 'k', metaKey: true }), state({ paletteOpen: true }), false)).toBe(
      'togglePalette',
    );
  });

  it('swallows every key, Cmd+K included, while a centred modal is open', () => {
    expect(resolveShortcut(key({ key: 'k', metaKey: true }), state({ modalOpen: true }), false)).toBeNull();
    expect(resolveShortcut(key({ key: 'z', metaKey: true }), state({ modalOpen: true }), false)).toBeNull();
    expect(resolveShortcut(key({ key: 'Enter', metaKey: true }), state({ modalOpen: true }), false)).toBeNull();
  });

  it('does nothing at all when disabled', () => {
    expect(resolveShortcut(key({ key: 'k', metaKey: true }), state({ enabled: false }), false)).toBeNull();
    expect(resolveShortcut(key({ key: 'z', metaKey: true }), state({ enabled: false }), false)).toBeNull();
  });

  it('leaves editing keys to a focused text field', () => {
    expect(resolveShortcut(key({ key: 'Backspace' }), state(), true)).toBeNull();
    expect(resolveShortcut(key({ key: 'Delete' }), state(), true)).toBeNull();
    expect(resolveShortcut(key({ key: 'F2' }), state(), true)).toBeNull();
    expect(resolveShortcut(key({ key: 'd', metaKey: true }), state(), true)).toBeNull();
    expect(resolveShortcut(key({ key: 'z', metaKey: true }), state(), true)).toBeNull();
  });

  it('maps the canvas keys when nothing editable has focus', () => {
    expect(resolveShortcut(key({ key: 'z', metaKey: true }), state(), false)).toBe('onUndo');
    expect(resolveShortcut(key({ key: 'z', ctrlKey: true }), state(), false)).toBe('onUndo');
    expect(resolveShortcut(key({ key: 'z', metaKey: true, shiftKey: true }), state(), false)).toBe('onRedo');
    expect(resolveShortcut(key({ key: 'Enter', metaKey: true }), state(), false)).toBe('onRun');
    expect(resolveShortcut(key({ key: 'f', shiftKey: true, altKey: true }), state(), false)).toBe('onTidy');
    expect(resolveShortcut(key({ key: 'j', metaKey: true }), state(), false)).toBe('onFocusNextPending');
    expect(resolveShortcut(key({ key: 'F2' }), state(), false)).toBe('onRenameSelected');
    expect(resolveShortcut(key({ key: 'd', metaKey: true }), state(), false)).toBe('onCopySelected');
    expect(resolveShortcut(key({ key: 'Delete' }), state(), false)).toBe('onDeleteSelected');
    expect(resolveShortcut(key({ key: 'Backspace' }), state(), false)).toBe('onDeleteSelected');
  });

  it('treats Ctrl+Y as redo', () => {
    expect(resolveShortcut(key({ key: 'y', ctrlKey: true }), state(), false)).toBe('onRedo');
  });

  it('ignores non-Cmd+K keys while the palette is open', () => {
    expect(resolveShortcut(key({ key: 'z', metaKey: true }), state({ paletteOpen: true }), false)).toBeNull();
    expect(resolveShortcut(key({ key: 'Backspace' }), state({ paletteOpen: true }), false)).toBeNull();
    expect(resolveShortcut(key({ key: 'Enter', metaKey: true }), state({ paletteOpen: true }), false)).toBeNull();
  });

  it('returns null for keys it does not bind', () => {
    expect(resolveShortcut(key({ key: 'a' }), state(), false)).toBeNull();
    expect(resolveShortcut(key({ key: 'f' }), state(), false)).toBeNull();
  });
});
