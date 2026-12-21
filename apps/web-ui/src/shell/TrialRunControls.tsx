import { useState } from 'react';
import type { TrialMode, TrialState } from '../lib/trialScope.js';
import { normalizeTrialN, trialScopeSummary } from '../lib/trialScope.js';
import { Icon } from '../icons/Icon.js';

/**
 * Trial-run sampling + freeze-list controls beside the run button (Issue #52 stage B).
 *
 * Three tiers: one item, the first N (or a hand-picked subset), and the full list. The
 * freeze action turns any upstream list into frozen test data so a trial run can be repeated
 * against exactly the same inputs. Rendered as a slot inside `TopBar` so the bar's own
 * layout and contrast-tested classes stay untouched.
 */

export interface FreezeCandidate {
  id: string;
  label: string;
}

export interface TrialItemCandidate {
  key: string;
  label: string;
}

export interface TrialRunControlsProps {
  state: TrialState;
  onChange(next: TrialState): void;
  /** Called when the operator moves from a trial tier back to 全量, for the cache hint. */
  onSwitchToFull?(): void;
  freezeCandidates?: readonly FreezeCandidate[];
  freezeNodeId?: string | null;
  onFreezeNodeChange?(nodeId: string): void;
  onFreeze?(): void;
  freezing?: boolean;
  freezeNotice?: string | null;
  itemCandidates?: readonly TrialItemCandidate[];
  disabled?: boolean;
}

const SEGMENT_BASE =
  'h-6 whitespace-nowrap rounded px-2 font-label-sm text-label-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50';

/** The three design tiers beside the run button; hand-pick is the extra fourth control. */
const TIER_BUTTONS: readonly { id: TrialMode; label: string }[] = [
  { id: 'single', label: '试跑 1 条' },
  { id: 'first_n', label: '前 N 条' },
  { id: 'all', label: '全量' },
];

export function TrialRunControls(props: TrialRunControlsProps) {
  const { state, onChange, disabled = false } = props;
  const [picking, setPicking] = useState(false);
  const candidates = props.freezeCandidates ?? [];
  const items = props.itemCandidates ?? [];
  const selectedNodeId = props.freezeNodeId ?? candidates[0]?.id ?? '';
  const scopeSummary = trialScopeSummary(state);

  const chooseMode = (mode: TrialState['mode']): void => {
    setPicking(false);
    if (mode === state.mode) return;
    if (mode === 'all' && state.mode !== 'all') props.onSwitchToFull?.();
    onChange({ ...state, mode });
  };

  const toggleItem = (key: string): void => {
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
      className="flex shrink-0 flex-wrap items-center gap-1.5"
      title={scopeSummary}
    >
      <div
        role="group"
        aria-label="试跑抽样"
        className="flex items-center gap-0.5 rounded-lg border border-border bg-surface-sunken p-0.5"
      >
        <span className="hidden px-1.5 font-label-sm text-label-sm text-text-secondary xl:inline">
          试跑抽样
        </span>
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
          disabled={disabled}
          onClick={() => {
            chooseMode('selected');
            setPicking((open) => !open);
          }}
          className={`${SEGMENT_BASE} ${
            state.mode === 'selected'
              ? 'border border-border bg-surface font-semibold text-accent-ink'
              : 'text-text-secondary hover:text-text-primary'
          }`}
        >
          手选{state.itemKeys.length > 0 ? ` (${String(state.itemKeys.length)})` : ''}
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

      {picking ? (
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
                      onChange={() => toggleItem(item.key)}
                      className="h-3.5 w-3.5"
                    />
                    <span className="min-w-0 truncate">{item.label}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      <div className="flex items-center gap-1">
        {candidates.length === 0 ? null : (
          <select
            aria-label="冻结列表来源节点"
            data-freeze-node-select="true"
            value={selectedNodeId}
            disabled={disabled || props.onFreeze === undefined}
            onChange={(event) => props.onFreezeNodeChange?.(event.target.value)}
            className="h-6 max-w-[140px] rounded border border-border bg-surface px-1.5 font-label-sm text-label-sm text-text-primary outline-none disabled:opacity-50"
          >
            {candidates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.label}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          data-freeze-list="true"
          disabled={disabled || props.onFreeze === undefined || selectedNodeId === '' || props.freezing === true}
          onClick={() => props.onFreeze?.()}
          title="把当前上游列表冻结为测试数据，后续试跑可重复使用同一批条目"
          className="flex h-6 items-center gap-1 whitespace-nowrap rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Icon name="data_object" size={13} className="text-text-secondary" />
          <span>{props.freezing === true ? '冻结中…' : '冻结当前列表为测试数据'}</span>
        </button>
      </div>

      {props.freezeNotice === null || props.freezeNotice === undefined ? null : (
        <span
          data-freeze-notice="true"
          className="whitespace-nowrap font-label-sm text-label-sm text-success-ink"
        >
          {props.freezeNotice}
        </span>
      )}
    </div>
  );
}
