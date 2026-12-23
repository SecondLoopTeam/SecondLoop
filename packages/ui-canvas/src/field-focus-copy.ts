import type { FieldFocus } from '@secondloop/core';

/**
 * The one-sentence, plain-language field-gap notice for a single-source focus (Issue #83 §1).
 *
 * It names the upstream source, every missing field (never truncated — the whole list is the
 * point), and which target still has to sync, then invites the click. Kept in one place so the
 * step card and the artifact card cannot drift into two different phrasings of the same gap.
 */
export function fieldGapMessage(focus: FieldFocus): string {
  const fields = focus.missingFields.join('、');
  const count = focus.missingFields.length;
  const target = focus.focusKind === 'artifact' ? '产物' : '下游步骤';
  return `上游「${focus.upstreamLabel}」新增了 ${fields} 共 ${count} 个字段，${target}「${focus.downstreamLabel}」尚未同步 · 点击处理`;
}
