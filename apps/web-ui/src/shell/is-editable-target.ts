/**
 * Whether a key event target is a text-entry surface.
 *
 * The shell listens for single-key shortcuts (the command palette, "focus next pending",
 * etc.) on the document. Those keys must not fire while the operator is typing into an
 * input, a textarea, a select or a contenteditable region, or a plain "n" would open a
 * palette instead of being typed. The check is duck-typed rather than `instanceof` so it is
 * safe on any `EventTarget` — a real DOM node or a plain object in a test — and has no side
 * effects.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') return false;

  const element = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    contentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
  };

  const tagName = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : '';
  if (tagName === 'input' || tagName === 'textarea' || tagName === 'select') return true;

  if (element.isContentEditable === true) return true;
  if (element.contentEditable === 'true') return true;

  if (typeof element.getAttribute === 'function') {
    if (element.getAttribute('contenteditable') === 'true') return true;
    if (element.getAttribute('role') === 'textbox') return true;
  }

  return false;
}
