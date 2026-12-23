import { fieldFocusForDiagnostic, validateTypes } from '@secondloop/core';
import type { GraphIR, GraphMutation, PortSpec } from '@secondloop/core';

/**
 * Issue #83 §1: the pure projection behind the unified right-hand 「上下游联动对齐」 view.
 *
 * `validateTypes` decides *whether* an edge is misaligned; `fieldFocusForDiagnostic` decides
 * *which* node must actually sync and which fields are still missing. This module only folds
 * those two pure core facts into the list the drawer renders and into the safe declaration
 * mutations the 「仅同步字段声明」 (0-LLM) action writes. It never invents a field: every entry
 * comes straight off a real fields-layer warning.
 */

/** One misaligned field group, grouped by the node that still needs to sync. */
export interface AlignmentItem {
  /** Stable handle for React keys / focus; the diagnostic's edge id when present. */
  key: string;
  focusNodeId: string;
  focusKind: 'artifact' | 'step';
  upstreamStepId: string;
  upstreamLabel: string;
  downstreamNodeId: string;
  downstreamLabel: string;
  /** Every field still missing — never truncated. */
  missingFields: string[];
}

/** Fold `validateTypes` + `fieldFocusForDiagnostic` into the alignment list (deduped by key). */
export function buildAlignmentItems(graph: GraphIR): AlignmentItem[] {
  const seen = new Set<string>();
  const items: AlignmentItem[] = [];
  for (const diagnostic of validateTypes(graph)) {
    const focus = fieldFocusForDiagnostic(graph, diagnostic);
    if (focus === null) continue;
    const key =
      diagnostic.edgeId ??
      `${focus.focusNodeId}:${[...focus.missingFields].sort().join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      key,
      focusNodeId: focus.focusNodeId,
      focusKind: focus.focusKind,
      upstreamStepId: focus.upstreamStepId,
      upstreamLabel: focus.upstreamLabel,
      downstreamNodeId: focus.downstreamNodeId,
      downstreamLabel: focus.downstreamLabel,
      missingFields: [...focus.missingFields],
    });
  }
  return items;
}

/** A short, honest one-line phrase for an alignment row, e.g. `上游「A」新增 2 个字段 · 产物「B」未同步`. */
export function alignmentItemSentence(item: AlignmentItem): string {
  const target = item.focusKind === 'artifact' ? '产物' : '下游步骤';
  const n = item.missingFields.length;
  return `上游「${item.upstreamLabel}」新增 ${String(n)} 个字段（${item.missingFields.join('、')}），${target}「${item.downstreamLabel}」尚未同步`;
}

/** Build a plain-Chinese AI instruction from the alignment items (all, or the focused one). */
export function alignmentInstruction(
  items: readonly AlignmentItem[],
  focusNodeId?: string,
): string {
  if (items.length === 0) return '';
  const focused = focusNodeId === undefined ? [] : items.filter((item) => item.focusNodeId === focusNodeId);
  const chosen = focused.length > 0 ? focused : items;
  const parts = chosen.map(
    (item) =>
      `上游「${item.upstreamLabel}」新增字段 ${item.missingFields.join('、')} 需同步到下游「${item.downstreamLabel}」`,
  );
  return `请按上下游联动对齐以下字段缺口：${parts.join('；')}。同步更新受影响的产物与下游步骤的输入字段、指令，以及已有自动化脚本，确保新字段被真实采集产出；不要改动上游与无关分支。`;
}

function withRequiredFields(port: PortSpec, fields: string[]): PortSpec {
  const existing = port.dataType.requiredFields ?? {};
  const next = { ...existing };
  for (const field of fields) {
    if (next[field] === undefined) next[field] = 'string';
  }
  return {
    ...port,
    dataType: { ...port.dataType, requiredFields: next },
  };
}

/**
 * Compute the safe, declaration-only补奇 mutations for the 「仅同步字段声明」 action (0 LLM).
 *
 * Only the `step → artifact` direction (`focusKind === 'artifact'`) is safe: the upstream step
 * has already declared the fields, so mirroring them onto the adjacent artifact's
 * `dataType.requiredFields` merely stops the false warning. The reverse direction (an upstream
 * artifact not declaring fields a downstream step needs) is deliberately skipped — writing
 * fields the producer does not actually output would fake a green state.
 *
 * Each artifact is patched once with its full new `dataType`, so a batch of items on one
 * artifact stays a single `updateArtifactType` (one undo snapshot).
 */
export function buildFieldSyncMutations(
  graph: GraphIR,
  items: readonly AlignmentItem[],
): { mutations: GraphMutation[]; syncedArtifactIds: string[] } {
  const fieldsByArtifact = new Map<string, Set<string>>();
  for (const item of items) {
    if (item.focusKind !== 'artifact') continue;
    const set = fieldsByArtifact.get(item.focusNodeId) ?? new Set<string>();
    for (const field of item.missingFields) set.add(field);
    fieldsByArtifact.set(item.focusNodeId, set);
  }
  const mutations: GraphMutation[] = [];
  const syncedArtifactIds: string[] = [];
  for (const [artifactId, fields] of fieldsByArtifact) {
    const node = graph.nodes.find((candidate) => candidate.id === artifactId);
    if (node === undefined || node.nodeType !== 'artifact') continue;
    const nextDataType = withRequiredFields(
      { slot: 'out', label: '', required: false, dataType: node.dataType },
      [...fields],
    ).dataType;
    mutations.push({ kind: 'updateArtifactType', nodeId: artifactId, dataType: nextDataType });
    syncedArtifactIds.push(artifactId);
  }
  return { mutations, syncedArtifactIds };
}
