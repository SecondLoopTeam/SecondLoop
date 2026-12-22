import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../icons/Icon.js';

/**
 * The grouped model picker the 「使用模型」 section uses for both slots.
 *
 * A native `<select>` cannot carry the S2 option row: a channel heading, a capability chip, a
 * context chip and a truncated purpose note per option. So this is a button plus a grouped
 * listbox panel — the same list the design draws in its expanded state.
 *
 * The panel only ever lists *enabled* models of the right kind: those are the options the
 * aggregate builder put in it, and a disabled model would be a pick the runtime refuses.
 * A `''` value means "follow the default", which is always the first option.
 */

export interface ModelSelectOption {
  id: string;
  label: string;
  /** `多模态`, `200K` — short facts printed on the option's right-hand side. */
  chips?: readonly { text: string; tone?: 'accent' | 'neutral' }[];
  /** Truncated one-line purpose note. */
  note?: string;
}

export interface ModelSelectGroup {
  providerId: string;
  providerName: string;
  options: readonly ModelSelectOption[];
}

export interface ModelSelectProps {
  /** Accessible name of the trigger, e.g. 主模型（语言模型）. */
  ariaLabel: string;
  /** `''` = follow the default; any other value is a `models.id`. */
  value: string;
  /** The first option's text, already carrying the default model's display name. */
  followLabel: string;
  /** What the closed trigger shows. */
  triggerText: string;
  groups: readonly ModelSelectGroup[];
  disabled?: boolean;
  /** Distinguishes the two slots' triggers/panels in the DOM (`llm` / `image`). */
  slot: 'llm' | 'image';
  onChange(modelId: string): void;
}

const TRIGGER_CLASS =
  'flex h-[32px] w-full items-center justify-between gap-2 rounded-lg border border-border bg-surface-raised px-2.5 text-left transition-colors hover:border-text-muted/60 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-60';

export function ModelSelect(props: ModelSelectProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Close on a click anywhere else, so a panel left open cannot sit over the section below.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: Event): void => {
      const root = rootRef.current;
      if (root !== null && event.target instanceof Node && root.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const choose = (modelId: string): void => {
    setOpen(false);
    // Re-picking the current option is still reported: the parent also has to clear things the
    // select cannot see (a legacy `config.model` shadow), and it owns the "nothing to do" check.
    props.onChange(modelId);
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        role="combobox"
        aria-label={props.ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-model-select={props.slot}
        disabled={props.disabled === true}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
        }}
        className={TRIGGER_CLASS}
      >
        <span className="min-w-0 truncate font-body-sm text-body-sm text-text-primary">
          {props.triggerText}
        </span>
        <Icon
          name="expand_more"
          size={16}
          className={`shrink-0 text-text-secondary transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open ? (
        <div
          role="listbox"
          aria-label={props.ariaLabel}
          data-model-select-panel={props.slot}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false);
          }}
          className="absolute left-0 right-0 top-full z-30 mt-1 max-h-[320px] overflow-y-auto rounded-xl border border-border bg-surface-raised shadow-lg"
        >
          <div className="p-1.5">
            <button
              type="button"
              role="option"
              aria-selected={props.value === ''}
              data-model-option=""
              onClick={() => choose('')}
              className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left ${
                props.value === ''
                  ? 'bg-accent-soft/50 font-label-md text-label-md text-accent-ink'
                  : 'font-body-sm text-body-sm text-text-primary hover:bg-surface-sunken'
              }`}
            >
              <span className="truncate">{props.followLabel}</span>
              {props.value === '' ? <Icon name="check" size={14} className="shrink-0" /> : null}
            </button>
          </div>
          {props.groups.map((group) => (
            <div key={group.providerId} className="border-t border-border/60 p-1.5">
              <div className="px-2 py-1 font-label-sm text-label-sm text-text-muted">
                {group.providerName}
              </div>
              {group.options.map((option) => {
                const selected = props.value === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-model-option={option.id}
                    onClick={() => choose(option.id)}
                    className={`flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left ${
                      selected ? 'border border-accent/30 bg-accent-soft/40' : 'hover:bg-surface-sunken'
                    }`}
                  >
                    <span className="flex items-center justify-between gap-1.5">
                      <span className="flex min-w-0 items-center gap-1.5">
                        {selected ? (
                          <Icon name="check" size={14} className="shrink-0 text-accent" />
                        ) : null}
                        <span
                          className={`min-w-0 truncate font-label-md text-label-md ${
                            selected ? 'font-semibold text-accent-ink' : 'text-text-primary'
                          }`}
                        >
                          {option.label}
                        </span>
                      </span>
                      {option.chips === undefined || option.chips.length === 0 ? null : (
                        <span className="flex shrink-0 items-center gap-1">
                          {option.chips.map((chip) => (
                            <span
                              key={chip.text}
                              className={`rounded px-1 font-mono-sm text-mono-sm ${
                                chip.tone === 'accent'
                                  ? 'bg-success-soft text-success-ink'
                                  : 'bg-surface-sunken text-text-secondary'
                              }`}
                            >
                              {chip.text}
                            </span>
                          ))}
                        </span>
                      )}
                    </span>
                    {option.note === undefined ? null : (
                      <span className="truncate font-body-sm text-body-sm text-text-secondary">
                        {option.note}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}