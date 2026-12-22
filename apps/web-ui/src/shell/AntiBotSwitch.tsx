import type { JSX } from 'react';

/**
 * The section's one switch.
 *
 * A `role="switch"` button rather than a styled checkbox: the Stitch design draws this exact
 * 36×20 track with a 16px knob, and the three places it appears (桌面隐身模式, 全局默认轻度拟人,
 * 站点轻度拟人) all need the same geometry. `aria-checked` is the state a screen reader and the
 * tests both read; the label rides on the surrounding text via `aria-labelledby`.
 */
export interface AntiBotSwitchProps {
  checked: boolean;
  /** Accessible name when the visible label is not associated by id. */
  label: string;
  disabled?: boolean;
  onChange(next: boolean): void;
}

export function AntiBotSwitch(props: AntiBotSwitchProps): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled === true}
      onClick={() => props.onChange(!props.checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40 ${
        props.checked ? 'bg-accent-solid' : 'bg-border'
      }`}
    >
      <span
        className={`inline-block h-4 w-4 transform rounded-full bg-white transition duration-150 ${
          props.checked ? 'translate-x-[18px]' : 'translate-x-[2px]'
        }`}
      />
    </button>
  );
}