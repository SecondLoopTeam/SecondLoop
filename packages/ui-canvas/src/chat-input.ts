/**
 * Shared keyboard handling for the workbench's chat/instruction inputs.
 *
 * Four places accept a quick instruction — the workflow agent panel, the step inspector's
 * single-node chat, a running step card's soft-correction box, and the empty workbench's
 * "describe it" box. They all need the same two rules, and getting either wrong is a
 * data-loss bug, not a preference:
 *
 * 1. `Enter` sends, `Shift+Enter` inserts a newline.
 * 2. While an IME is composing (Chinese/Japanese/Korean input), `Enter` belongs to the IME
 *    — picking a candidate — and must never submit the half-typed instruction.
 *
 * The pure predicates live here so they can be unit-tested without a DOM, and the one
 * `ChatTextarea` component wires them to an auto-growing `<textarea>`.
 */

/** Minimal shape of the React keyboard event these helpers read. */
export interface ComposerKeyEvent {
  key: string;
  shiftKey: boolean;
  keyCode: number;
  nativeEvent: { isComposing?: boolean };
}

/**
 * Whether the browser's IME is mid-composition.
 *
 * `nativeEvent.isComposing` is the modern signal; `keyCode === 229` is the fallback some
 * browsers report on the Enter that commits a candidate, where `isComposing` is already
 * false. Checking both is what stops a Chinese user pressing Enter to choose a word from
 * sending a partial sentence.
 */
export function isImeComposing(event: ComposerKeyEvent): boolean {
  return event.nativeEvent.isComposing === true || event.keyCode === 229;
}

/** `Enter` that should submit: not Shift+Enter, not an IME commit. */
export function shouldSendOnEnter(event: ComposerKeyEvent): boolean {
  return event.key === 'Enter' && !event.shiftKey && !isImeComposing(event);
}

/**
 * Grow a textarea to fit its content, up to `maxHeight`, then scroll internally.
 *
 * Called on every change rather than only on mount: the box starts one line tall and has to
 * open up as the operator types a longer instruction.
 */
export function autoGrowTextarea(el: HTMLTextAreaElement | null, maxHeight = 160): void {
  if (el === null) return;
  el.style.height = 'auto';
  const next = Math.min(el.scrollHeight, maxHeight);
  el.style.height = `${String(next)}px`;
  el.style.overflowY = el.scrollHeight > maxHeight ? 'auto' : 'hidden';
}
