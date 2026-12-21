import type { RunView } from '@secondloop/core';
import type { RunNodeItem, SampleTrialResponse } from '../api.js';
import { isTerminalRunStatus } from '../run-refresh.js';
import { normalizeItemState } from '@secondloop/ui-canvas';

/**
 * What one poll of a sample-trial child run observed.
 *
 * The child run is the truth: its status says whether the trial is still going, its node
 * error says why it failed, and its item list says whether anything was actually produced.
 * The old handler polled the item list five times and reported success whenever the run had
 * been *created* — which is how a failed model call and a child run that executed zero items
 * both ended up labelled 「成功」.
 */
export interface SampleTrialObservation {
  status: RunView['status'];
  items: readonly RunNodeItem[];
  /** The error the step node itself carries on the child run, if any. */
  nodeError?: string;
}

export const SAMPLE_TRIAL_POLL_MS = 700;
/** A hard stop for the client loop; reaching it reports 「仍在进行」, never success. */
export const SAMPLE_TRIAL_MAX_POLLS = 240;

function previewOf(item: RunNodeItem): NonNullable<SampleTrialResponse['after']> {
  return {
    ...(item.preview?.kind === undefined ? {} : { kind: item.preview.kind }),
    ...(item.preview?.url === undefined ? {} : { url: item.preview.url }),
    ...(item.preview?.text === undefined ? {} : { text: item.preview.text }),
    ...(item.error === undefined ? {} : { error: item.error }),
  };
}

/**
 * Project one child-run observation onto the drawer's result.
 *
 * Only a terminal run with a real item that carries a real body counts as success. Every
 * other outcome says what actually happened: still running, failed with the step's error, or
 * a run that finished without producing the item.
 */
export function sampleTrialOutcome(
  runId: string,
  itemKey: string,
  observation: SampleTrialObservation,
): SampleTrialResponse {
  if (!isTerminalRunStatus(observation.status)) {
    return { runId, itemKey, state: 'running' };
  }
  const item = observation.items.find((candidate) => candidate.itemKey === itemKey);
  if (item !== undefined) {
    const uiState = normalizeItemState(item.state);
    if (uiState === 'failed') {
      const reason = item.error ?? '这次试跑该条目失败了';
      return { runId, itemKey, state: 'failed', error: reason, after: { error: reason } };
    }
    // A row that carries neither a body nor media is not evidence of a successful preview:
    // the old code called this 「改后（本次试跑 · 成功）（本次试跑没有返回预览）」.
    const hasPreview =
      (item.preview?.text?.trim() ?? '') !== '' || (item.preview?.url ?? '') !== '';
    if (!hasPreview) {
      const reason = '试跑产出了条目，但没有可展示的预览内容，不能算成功';
      return { runId, itemKey, state: 'failed', error: reason, after: { error: reason } };
    }
    return {
      runId,
      itemKey,
      state: item.state,
      ...(item.error === undefined ? {} : { error: item.error }),
      after: previewOf(item),
    };
  }
  const reason =
    observation.status === 'succeeded'
      ? '这次试跑没有产出任何条目（子任务没有真正执行），不能算成功'
      : observation.status === 'aborted'
        ? '这次试跑被中止了，没有产出条目'
        : '这次试跑失败了，没有产出条目';
  return {
    runId,
    itemKey,
    state: 'failed',
    error: observation.nodeError ?? reason,
    after: { error: observation.nodeError ?? reason },
  };
}