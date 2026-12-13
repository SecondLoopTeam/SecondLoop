import { useEffect, useRef } from 'react';
import { autoGrowTextarea, shouldSendOnEnter } from './chat-input.js';

/**
 * A chat/instruction textarea with the workbench's shared Enter / Shift+Enter / IME rules.
 *
 * Deliberately unstyled beyond what the caller passes in: each of the four call sites sits
 * in a different container (a floating capsule, a drawer, a small card, a full-width empty
 * state) but they must all behave identically. So behaviour lives here and appearance is a
 * `className` prop.
 */
export interface ChatTextareaProps {
  value: string;
  onChange(value: string): void;
  onSubmit(): void;
  placeholder?: string;
  className?: string;
  /** Height in pixels the box grows to before it starts scrolling internally. */
  maxHeight?: number;
  rows?: number;
  disabled?: boolean;
  ariaLabel?: string;
  autoFocus?: boolean;
}

export function ChatTextarea(props: ChatTextareaProps) {
  const ref = useRef<HTMLTextAreaElement>(null);

  // Grow on every value change (including programmatic resets such as a sent message being
  // cleared), not only while typing.
  useEffect(() => {
    autoGrowTextarea(ref.current, props.maxHeight ?? 160);
  }, [props.value, props.maxHeight]);

  return (
    <textarea
      ref={ref}
      rows={props.rows ?? 1}
      value={props.value}
      disabled={props.disabled}
      placeholder={props.placeholder}
      aria-label={props.ariaLabel ?? props.placeholder}
      autoFocus={props.autoFocus}
      onChange={(event) => {
        props.onChange(event.target.value);
        autoGrowTextarea(event.currentTarget, props.maxHeight ?? 160);
      }}
      onKeyDown={(event) => {
        if (shouldSendOnEnter(event)) {
          event.preventDefault();
          props.onSubmit();
        }
      }}
      className={props.className}
    />
  );
}
