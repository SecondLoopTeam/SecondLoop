import { describe, expect, it } from 'vitest';
import {
  autoGrowTextarea,
  isImeComposing,
  shouldSendOnEnter,
  type ComposerKeyEvent,
} from './chat-input.js';

/**
 * The two rules every chat box shares: Enter sends / Shift+Enter breaks the line, and an IME
 * mid-composition owns the Enter key. Regressing either is silent data loss (a half-typed
 * Chinese sentence sent as a command), so they are pinned here without a DOM.
 */
function key(overrides: Partial<ComposerKeyEvent> = {}): ComposerKeyEvent {
  return {
    key: 'Enter',
    shiftKey: false,
    keyCode: 13,
    nativeEvent: { isComposing: false },
    ...overrides,
  };
}

describe('shouldSendOnEnter', () => {
  it('sends on a plain Enter', () => {
    expect(shouldSendOnEnter(key())).toBe(true);
  });

  it('does not send on Shift+Enter', () => {
    expect(shouldSendOnEnter(key({ shiftKey: true }))).toBe(false);
  });

  it('does not send while the IME is composing (isComposing)', () => {
    expect(shouldSendOnEnter(key({ nativeEvent: { isComposing: true } }))).toBe(false);
  });

  it('does not send on the keyCode 229 IME-commit Enter', () => {
    expect(shouldSendOnEnter(key({ keyCode: 229 }))).toBe(false);
  });

  it('does not send on any other key', () => {
    expect(shouldSendOnEnter(key({ key: 'a' }))).toBe(false);
    expect(shouldSendOnEnter(key({ key: 'Escape' }))).toBe(false);
  });
});

describe('isImeComposing', () => {
  it('reports composition from either signal', () => {
    expect(isImeComposing(key({ nativeEvent: { isComposing: true } }))).toBe(true);
    expect(isImeComposing(key({ keyCode: 229 }))).toBe(true);
    expect(isImeComposing(key())).toBe(false);
  });
});

describe('autoGrowTextarea', () => {
  it('grows to scrollHeight while under the cap', () => {
    const el = { style: {} as Record<string, string>, scrollHeight: 90 };
    autoGrowTextarea(el as unknown as HTMLTextAreaElement, 160);
    expect(el.style.height).toBe('90px');
    expect(el.style.overflowY).toBe('hidden');
  });

  it('clamps to the cap and scrolls internally past it', () => {
    const el = { style: {} as Record<string, string>, scrollHeight: 240 };
    autoGrowTextarea(el as unknown as HTMLTextAreaElement, 160);
    expect(el.style.height).toBe('160px');
    expect(el.style.overflowY).toBe('auto');
  });
});
