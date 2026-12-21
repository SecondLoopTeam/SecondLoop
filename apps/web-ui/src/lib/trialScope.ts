import type { TrialScope } from '../api.js';

/**
 * Trial-run sampling (Issue #52 stage B).
 *
 * Three tiers sit beside the run button: one item, the first N (or a hand-picked set), and
 * the full list. The state lives in the shell and is turned into the `trialScope` body
 * field at trigger time, so a normal run stays byte-identical to before when the full tier
 * is selected.
 */

export type TrialMode = 'single' | 'first_n' | 'selected' | 'all';

export interface TrialState {
  mode: TrialMode;
  n: number;
  itemKeys: string[];
}

export const DEFAULT_TRIAL_STATE: TrialState = { mode: 'all', n: 5, itemKeys: [] };

export const TRIAL_MODES: readonly { id: TrialMode; label: string }[] = [
  { id: 'single', label: '试跑 1 条' },
  { id: 'first_n', label: '前 N 条' },
  { id: 'selected', label: '手选条目' },
  { id: 'all', label: '全量' },
];

/**
 * Build the `trialScope` payload, or `undefined` when the full list is selected.
 *
 * `n` is only meaningful for `first_n`, `itemKeys` only for `selected`, so neither leaks
 * into a mode where the server would have to ignore it.
 */
export function buildTrialScope(state: TrialState): TrialScope | undefined {
  switch (state.mode) {
    case 'single':
      // Canonical shape per the B1 contract: one item is firstN with n = 1.
      return { mode: 'firstN', n: 1 };
    case 'first_n':
      // The frozen contract names the first-N mode `firstN`; the server also accepts the
      // snake_case alias, but sending the canonical value keeps the payload contract-clean.
      return { mode: 'firstN', n: Math.max(1, Math.floor(state.n)) };
    case 'selected':
      return { mode: 'specific', itemKeys: [...state.itemKeys] };
    case 'all':
      return undefined;
  }
}

/** Clamp the N input to a sane positive integer as the operator types. */
export function normalizeTrialN(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return parsed;
}

/** The notice shown when switching from a trial tier to full: cached trial items are reused. */
export function trialToFullCacheHint(): string {
  return '已切到全量运行：试跑产出的结果会直接复用缓存，不会重复计费';
}

/** Whether the operator picked a mode that narrows the run. */
export function isTrialNarrowed(state: TrialState): boolean {
  return state.mode !== 'all';
}

/**
 * Whether the selected run should carry the 「试跑预览」 badge (Issue #52 stage B).
 *
 * A run started this session is remembered from the POST response, but that set is lost on
 * a refresh. The durable signal is the run's own frozen `trialScope`, which `buildRunView`
 * returns on every read; either source is enough, so a reloaded or historical trial run
 * keeps its badge.
 */
export function isTrialPreviewRun(params: {
  selectedRunId: string | null;
  sessionTrialRunIds: ReadonlySet<string>;
  runTrialScope: TrialScope | null | undefined;
}): boolean {
  if (params.selectedRunId === null) return false;
  if (params.sessionTrialRunIds.has(params.selectedRunId)) return true;
  return params.runTrialScope !== undefined && params.runTrialScope !== null;
}

/** A short description of the active trial scope for the run button tooltip. */
export function trialScopeSummary(state: TrialState): string {
  switch (state.mode) {
    case 'single':
      return '试跑 1 条';
    case 'first_n':
      return `试跑前 ${String(Math.max(1, Math.floor(state.n)))} 条`;
    case 'selected':
      return state.itemKeys.length === 0
        ? '手选条目（尚未选择）'
        : `试跑手选 ${String(state.itemKeys.length)} 条`;
    case 'all':
      return '全量运行';
  }
}
