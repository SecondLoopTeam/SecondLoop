import type { ReactNode } from 'react';

/**
 * The handful of small controls the model-centre screens share. Kept together so the 20px
 * switch, the pill badge and the inline status line are drawn once and cannot drift between
 * the provider cards, the model rows and the S1B drawer.
 */

const PILL =
  'inline-flex items-center gap-1 rounded-lg px-2 py-0.5 font-label-sm text-label-sm whitespace-nowrap';

type Tone = 'neutral' | 'accent' | 'success' | 'danger' | 'warning';

const TONE_CLASS: Record<Tone, string> = {
  neutral: 'bg-surface-sunken text-text-secondary',
  accent: 'bg-accent-soft/60 text-accent-ink',
  success: 'bg-success/15 text-success',
  danger: 'bg-danger-soft/50 text-danger',
  warning: 'bg-warning-soft/50 text-warning-ink',
};

export function Badge({
  children,
  tone = 'neutral',
  dot = false,
}: {
  children: ReactNode;
  tone?: Tone;
  dot?: boolean;
}) {
  return (
    <span className={`${PILL} ${TONE_CLASS[tone]}`}>
      {dot ? (
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            tone === 'success'
              ? 'bg-success'
              : tone === 'danger'
                ? 'bg-danger'
                : tone === 'warning'
                  ? 'bg-warning'
                  : tone === 'accent'
                    ? 'bg-accent'
                    : 'bg-text-muted'
          }`}
        />
      ) : null}
      {children}
    </span>
  );
}

export interface ToggleProps {
  checked: boolean;
  onChange(next: boolean): void;
  /** Accessible name; the switch has no visible label of its own in the row. */
  label: string;
  disabled?: boolean;
}

/** The 20×36 switch the design uses everywhere. `role="switch"` + `aria-checked`. */
export function Toggle({ checked, onChange, label, disabled = false }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40 ${
        checked ? 'bg-accent-solid' : 'bg-border'
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition duration-150 ${
          checked ? 'translate-x-4' : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}

/**
 * One inline status line: a quiet success or a red failure, always 中文. `role="status"` /
 * `aria-live` so a probe result is announced instead of only coloured.
 */
export function InlineStatus({
  ok,
  message,
}: {
  ok: boolean | undefined;
  message: string | undefined;
}) {
  if (message === undefined) return null;
  return (
    <span
      role="status"
      aria-live="polite"
      className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-0.5 font-mono-sm text-mono-sm ${
        ok === false ? 'bg-danger-soft/50 text-danger' : 'bg-success/15 text-success'
      }`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${ok === false ? 'bg-danger' : 'bg-success'}`} />
      {message}
    </span>
  );
}

/** A labelled form field. `htmlFor`/`id` keep the label associated for screen readers. */
export function Field({
  id,
  label,
  required = false,
  hint,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label
        htmlFor={id}
        className="flex items-center gap-1 font-label-md text-label-md text-text-primary"
      >
        <span>{label}</span>
        {required ? (
          <span aria-hidden="true" className="text-danger">
            *
          </span>
        ) : null}
      </label>
      {children}
      {hint === undefined ? null : (
        <p className="font-body-sm text-body-sm text-text-muted">{hint}</p>
      )}
    </div>
  );
}

export const FIELD_CLASS =
  'h-8 w-full rounded-lg border border-border bg-surface px-space-sm font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';
