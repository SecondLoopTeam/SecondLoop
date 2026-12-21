/**
 * Same-source derived-id validation (Issue #52 stage B, main-line 2).
 *
 * When an `element` edge carries `lineageInherit`, the outputs of a step must derive from the
 * source items *by identity*: every produced element keeps the `elementId` of the source entry
 * it was built from. That contract is what lets a step reorder or filter the list while the
 * runtime can still prove provenance — and what makes a hallucinated id or a silently dropped
 * item fail closed instead of shipping a corrupt list downstream.
 *
 * This module is pure (no I/O, no clock, no randomness) so the planner, the interpreter and
 * the tests all reason about it identically. It never sees a `lineageId`: the caller maps its
 * per-item iteration onto `sourceIds` and hands the produced `elementId`s back here.
 */

/** How many source items an output is expected to keep. */
export type LineageOutputMode = 'one_to_one' | 'subset';

/** One output element: only its source `elementId` matters for provenance. */
export interface LineageOutputItem {
  /** The id of the source entry this element derives from. Absent means "cannot be traced". */
  elementId?: string;
}

export interface ValidateLineageOutputParams {
  /** Stable ids of the source items, in their source order. */
  sourceIds: readonly string[];
  /** The elements the step produced, in whatever order it chose. */
  outputItems: readonly LineageOutputItem[];
  /**
   * `one_to_one` requires every source id to appear exactly once (a permutation is fine).
   * `subset` allows dropping items (a filtered subset) but every kept id must be a real one.
   */
  mode: LineageOutputMode;
  /** How many items the step reports it kept, when it filtered. Checked against the output. */
  filteredCount?: number;
  /** How many source items there were in total, passed through for the run record. */
  totalCount?: number;
}

export type LineageOutputErrorCode =
  | 'empty_element_id'
  | 'unknown_element_id'
  | 'duplicate_element_id'
  | 'missing_element'
  | 'count_mismatch';

export interface LineageOutputError {
  code: LineageOutputErrorCode;
  message: string;
  elementId?: string;
}

export interface LineageOutputValidation {
  /** Fail-closed: false whenever any error is present. */
  ok: boolean;
  mode: LineageOutputMode;
  errors: LineageOutputError[];
  stats: {
    sourceCount: number;
    outputCount: number;
    filteredCount?: number;
    totalCount?: number;
  };
}

/**
 * Validate a same-source derived list against its source ids.
 *
 * Reordering is always allowed (comparison is by set membership, not position). A `subset`
 * drops the "must appear" rule, and `filteredCount`/`totalCount` are echoed back so the run
 * record keeps the "kept N of M" that a filter implies. Any hallucinated id, duplicate id,
 * missing id (in `one_to_one`) or count inconsistency is a hard error — the result is
 * `ok: false` with a structured reason, never a thrown exception, so the runtime can decide
 * how to fail the item.
 */
export function validateLineageOutput(
  params: ValidateLineageOutputParams,
): LineageOutputValidation {
  const { sourceIds, outputItems, mode } = params;
  const sourceSet = new Set(sourceIds);
  const errors: LineageOutputError[] = [];
  const seen = new Set<string>();

  for (const item of outputItems) {
    const elementId = item.elementId;
    if (elementId === undefined || elementId === '') {
      errors.push({
        code: 'empty_element_id',
        message: '输出条目缺少 elementId，无法追溯到来源条目',
      });
      continue;
    }
    if (!sourceSet.has(elementId)) {
      errors.push({
        code: 'unknown_element_id',
        message: `输出条目 elementId "${elementId}" 不在来源集合中（疑似幻觉 ID）`,
        elementId,
      });
      continue;
    }
    if (seen.has(elementId)) {
      errors.push({
        code: 'duplicate_element_id',
        message: `输出条目 elementId "${elementId}" 重复出现`,
        elementId,
      });
      continue;
    }
    seen.add(elementId);
  }

  if (mode === 'one_to_one') {
    for (const sourceId of sourceIds) {
      if (!seen.has(sourceId)) {
        errors.push({
          code: 'missing_element',
          message: `一对一模式下来源条目 "${sourceId}" 未出现在输出中`,
          elementId: sourceId,
        });
      }
    }
  }

  const { filteredCount, totalCount } = params;
  if (filteredCount !== undefined && filteredCount !== outputItems.length) {
    errors.push({
      code: 'count_mismatch',
      message: `filteredCount(${filteredCount}) 与输出条目数(${outputItems.length}) 不一致`,
    });
  }
  if (totalCount !== undefined && totalCount !== sourceIds.length) {
    errors.push({
      code: 'count_mismatch',
      message: `totalCount(${totalCount}) 与来源条目数(${sourceIds.length}) 不一致`,
    });
  }

  return {
    ok: errors.length === 0,
    mode,
    errors,
    stats: {
      sourceCount: sourceIds.length,
      outputCount: outputItems.length,
      ...(filteredCount === undefined ? {} : { filteredCount }),
      ...(totalCount === undefined ? {} : { totalCount }),
    },
  };
}
