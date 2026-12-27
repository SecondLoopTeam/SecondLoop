import { useEffect, useRef, useState } from 'react';
import type { TrialMode, TrialState } from '../lib/trialScope.js';
import { normalizeTrialN, trialScopeSummary } from '../lib/trialScope.js';
import { Icon } from '../icons/Icon.js';

/**
 * Trial-run sampling controls beside the run button (Issue #52 stage B).
 *
 * Three tiers: one item, the first N (or a hand-picked subset), and the full list. Rendered
 * as a slot inside `TopBar`, deliberately compact: the freeze-list action moved to the list
 * artifact cards, because a permanent 「入口列表」 selector plus 「冻结当前列表为测试数据」
 * button in the bar was 300px of controls for an action an operator performs on a *list*,
 * not on every run — and that width is what pushed the bar into overflow at 1280/1440.
 */

export interface TrialItemCandidate {
  key: string;
  label: string;
}

export interface TrialRunControlsProps {
  state: TrialState;
  onChange(next: TrialState): void;
  /** Called when the operator moves from a trial tier back to 全量, for the cache hint. */
  onSwitchToFull?(): void;
  itemCandidates?: readonly TrialItemCandidate[];
  disabled?: boolean;
}

const SEGMENT_BASE =
  'h-6 whitespace-nowrap rounded px-1.5 font-label-sm text-label-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50';

/** The three design tiers beside the run button; hand-pick is a compact icon beside them. */
const TIER_BUTTONS: readonly { id: TrialMode; label: string }[] = [
  { id: 'single', label: '试跑1条' },
  { id: 'first_n', label: '前N条' },
  { id: 'all', label: '全量' },
];

export function TrialRunControls(props: TrialRunControlsProps) {
  const { state, onChange, disabled = false } = props;
  const [picking, setPicking] = useState(false);
  const prevModeRef = useRef(state.mode);
  const items = props.itemCandidates ?? [];
  const scopeSummary = trialScopeSummary(state);

  // External resets (workflow switch, snapshot read-only) must close a panel that was left
  // open; otherwise its checkboxes stay clickable against the new context (Issue #159 R1).
  // Only close when the mode actually changes away from selected, not on the render before
  // the parent applies the selected-mode change triggered by this very click.
  useEffect(() => {
    const previous = prevModeRef.current;
    prevModeRef.current = state.mode;
    if (disabled) {
      setPicking(false);
      return;
    }
    if (state.mode !== 'selected' && previous === 'selected') setPicking(false);
  }, [disabled, state.mode]);

  const chooseMode = (mode: TrialState['mode']): void => {
    if (disabled) return;
    setPicking(false);
    if (mode === state.mode) return;
    if (mode === 'all' && state.mode !== 'all') props.onSwitchToFull?.();
    onChange({ ...state, mode });
  };

  const toggleItem = (key: string): void => {
    if (disabled) return;
    const has = state.itemKeys.includes(key);
    onChange({
      ...state,
      mode: 'selected',
      itemKeys: has ? state.itemKeys.filter((item) => item !== key) : [...state.itemKeys, key],
    });
  };

  return (
    <div
      data-trial-controls="true"
      className="flex shrink-0 flex-wrap items-center gap-1"
      title={scopeSummary}
    >
      <div
        role="group"
        aria-label="试跑抽样"
        className="flex items-center gap-0.5 rounded-lg border border-border bg-surface-sunken p-0.5"
      >
        {TIER_BUTTONS.map((mode) => {
          const active = state.mode === mode.id;
          return (
            <button
              key={mode.id}
              type="button"
              data-trial-mode={mode.id}
              aria-pressed={active}
              disabled={disabled}
              onClick={() => chooseMode(mode.id)}
              className={`${SEGMENT_BASE} ${
                active
                  ? 'border border-border bg-surface font-semibold text-accent-ink'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              {mode.label}
            </button>
          );
        })}
        <button
          type="button"
          data-trial-mode="selected"
          aria-pressed={state.mode === 'selected'}
          aria-label="手选指定条目"
          title={`手选指定条目${state.itemKeys.length > 0 ? `（已选 ${String(state.itemKeys.length)} 条）` : ''}`}
          disabled={disabled}
          onClick={() => {
            if (disabled) return;
            if (state.mode === 'selected') {
              setPicking((open) => !open);
              return;
            }
            onChange({ ...state, mode: 'selected' });
            setPicking(true);
          }}
          className={`${SEGMENT_BASE} flex items-center gap-0.5 ${
            state.mode === 'selected'
              ? 'border border-border bg-surface font-semibold text-accent-ink'
              : 'text-text-secondary hover:text-text-primary'
          }`}
        >
          <Icon name="fact_check" size={12} />
          {state.itemKeys.length > 0 ? String(state.itemKeys.length) : ''}
        </button>
      </div>

      {state.mode === 'first_n' ? (
        <label className="flex items-center gap-1 rounded-lg border border-border bg-surface px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
          <span>前</span>
          <input
            type="number"
            min={1}
            aria-label="试跑前 N 条的数量"
            value={state.n}
            disabled={disabled}
            onChange={(event) =>
              onChange({ ...state, n: normalizeTrialN(event.target.value) })
            }
            className="h-5 w-10 rounded border border-border bg-surface-sunken px-1 text-center font-mono-sm text-mono-sm text-text-primary outline-none focus:border-accent"
          />
          <span>条</span>
        </label>
      ) : null}

      {picking && !disabled ? (
        <div
          data-trial-item-picker="true"
          className="fixed left-3 top-14 z-[70] max-h-64 w-64 overflow-y-auto rounded-xl border border-border bg-surface p-2 shadow-lg"
        >
          <p className="mb-1 px-1 font-label-sm text-label-sm text-text-secondary">
            手选指定条目（{items.length} 条可用）
          </p>
          {items.length === 0 ? (
            <p className="px-1 py-2 font-body-sm text-body-sm text-text-muted">
              运行一次后可从条目清单中手选
            </p>
          ) : (
            <ul className="space-y-0.5">
              {items.map((item) => (
                <li key={item.key}>
                  <label className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-1 font-body-sm text-body-sm text-text-primary hover:bg-surface-sunken">
                    <input
                      type="checkbox"
                      checked={state.itemKeys.includes(item.key)}
                      disabled={disabled}
                      onChange={() => toggleItem(item.key)}
                      className="h-3.5 w-3.5 disabled:cursor-not-allowed disabled:opacity-50"
                    />
                    <span className="min-w-0 truncate">{item.label}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

    </div>
  );
}
