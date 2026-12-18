import { useEffect, useRef, useState } from 'react';
import { isImeComposing } from './chat-input.js';

/**
 * The in-place rename popover.
 *
 * Renaming is an edit to one string, so it should not cost a modal or a drawer: the operator
 * picks 重命名 (or presses F2), the old name is selected in a small field near the card, and
 * Enter commits. `Esc` and a click outside cancel without a write, and an empty name is not
 * a rename at all — it is a slip, so it never reaches the shell.
 */
export interface NodeRenameEditorProps {
  nodeId: string;
  /** The node's current label, pre-filled and pre-selected. */
  initialLabel: string;
  /** Where the editor sits, in viewport pixels. */
  anchor: { x: number; y: number };
  /** Called with the trimmed, non-empty new name. */
  onCommit(label: string): void;
  onCancel(): void;
}

export function NodeRenameEditor(props: NodeRenameEditorProps) {
  const { initialLabel, onCommit, onCancel } = props;
  const [value, setValue] = useState(initialLabel);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    input.select();
  }, [initialLabel]);

  // A press anywhere outside the field cancels, matching Escape.
  useEffect(() => {
    function onDown(event: PointerEvent) {
      const target = event.target as Node;
      if (inputRef.current !== null && inputRef.current.contains(target)) return;
      onCancel();
    }
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [onCancel]);

  const commit = (): void => {
    const label = value.trim();
    // An empty name is a slip, not an edit: keep the field open so the operator can type.
    if (label === '') return;
    onCommit(label);
  };

  const offset = {
    left: Math.max(8, Math.min(props.anchor.x, window.innerWidth - 248)),
    top: Math.max(8, Math.min(props.anchor.y, window.innerHeight - 64)),
  };

  return (
    <div
      className="fixed z-50 w-[240px] rounded-lg border border-border bg-surface-raised p-2 floating-shadow"
      style={{ left: offset.left, top: offset.top }}
    >
      <input
        ref={inputRef}
        type="text"
        value={value}
        aria-label="重命名节点"
        className="h-8 w-full rounded border border-border bg-surface px-2 text-body-sm text-text-primary"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            // While an IME is composing, this Enter picks a candidate — the same guard the
            // command palette and the composers use. Without it a Chinese name is committed
            // half-typed by the very keystroke that was only choosing a word.
            if (isImeComposing(event)) return;
            commit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          }
        }}
      />
    </div>
  );
}
