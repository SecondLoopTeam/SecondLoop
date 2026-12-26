import type { FieldFocus } from '@secondloop/core';

/**
 * The one-sentence, plain-language field-gap notice for a single-source focus (Issue #83 §1).
 *
 * The card can only hold a short sentence: a long list of missing fields was the thing that
 * blew the 232px card into a wall of text. The summary names at most two fields and folds the
 * rest into a count; the full list stays in the right-hand alignment drawer that the click
 * opens.
 */
export function fieldGapMessage(focus: FieldFocus): string {
  const fields = focus.missingFields.map((field) => field.trim()).filter((field) => field !== '');
  const shown = fields.slice(0, 2).join('、');
  const summary =
    fields.length === 0
      ? '若干字段'
      : fields.length <= 2
        ? `${shown} 共 ${String(fields.length)} 个字段`
        : `${shown} 等 ${String(fields.length)} 个字段`;
  if (focus.focusKind === 'artifact') {
    // step → artifact: the upstream step declared new fields; the adjacent product must mirror them.
    return `上游「${focus.upstreamLabel}」新增了 ${summary}，产物「${focus.downstreamLabel}」尚未同步`;
  }
  // artifact → step: the downstream step's input needs fields the upstream product does not declare.
  return `下游「${focus.downstreamLabel}」需要 ${summary}，上游「${focus.upstreamLabel}」的产物未声明`;
}
