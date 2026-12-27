import type {
  BipartiteEdge,
  GraphDiff,
  GraphIR,
  GraphIssue,
  GraphNode,
  TypeDiagnostic,
  TypeMatchState,
} from '@secondloop/core';
import {
  describeGraphIssue,
  describeTypeDiagnostic,
  formatLabel,
  isArtifactNode,
  isStepNode,
} from '@secondloop/core';

/**
 * Turns a graph diff and its diagnostics into plain-Chinese detail lines for the AI change
 * preview panel. No internal id, raw English message or media enum ever reaches the list.
 */

export type DiffDetailTone = 'added' | 'modified' | 'removed';

export interface DiffDetailItem {
  id: string;
  kind: 'node' | 'edge' | 'format';
  tone: DiffDetailTone;
  text: string;
}

export interface DiffDetailCounts {
  addedNodes: number;
  modifiedNodes: number;
  removedNodes: number;
  addedEdges: number;
  modifiedEdges: number;
  removedEdges: number;
}

export interface DiffDetailDiagnostic {
  edgeId?: string;
  nodeId?: string;
  state: TypeMatchState;
  message: string;
}

export interface DiffDetail {
  counts: DiffDetailCounts;
  items: DiffDetailItem[];
  issues: string[];
  conflicts: string[];
  diagnostics: DiffDetailDiagnostic[];
}

function nodeWord(node: GraphNode): string {
  return node.nodeType === 'artifact' ? '产物' : '步骤';
}

function changed(before: unknown, after: unknown): boolean {
  return JSON.stringify(before) !== JSON.stringify(after);
}

function describeNodeChanges(before: GraphNode, after: GraphNode): string[] {
  const parts: string[] = [];

  if (before.label !== after.label) parts.push(`名称改为「${after.label}」`);

  if (isArtifactNode(before) && isArtifactNode(after)) {
    if (changed(before.dataType, after.dataType)) {
      parts.push(
        `内容格式由「${formatLabel(before.dataType)}」改为「${formatLabel(after.dataType)}」`,
      );
    }
    if (before.deliverable !== after.deliverable) parts.push('交付设置已调整');
    if (before.requiresApproval !== after.requiresApproval) parts.push('审批设置已调整');
    if (changed(before.sourceInput, after.sourceInput)) parts.push('入口素材已调整');
  }

  if (isStepNode(before) && isStepNode(after)) {
    if (before.kind !== after.kind) parts.push('步骤类型已调整');
    if (before.executionTier !== after.executionTier) parts.push('执行方式已调整');
    if (changed(before.skillRef, after.skillRef)) parts.push('技能选择已调整');
    if (changed(before.lightSpec, after.lightSpec)) {
      const beforeMode = before.lightSpec?.mode;
      const afterMode = after.lightSpec?.mode;
      if (beforeMode !== afterMode) parts.push('执行方式已调整');
      if (before.lightSpec?.prompt !== after.lightSpec?.prompt) parts.push('指令内容已调整');
      if (
        before.lightSpec?.transformOp !== after.lightSpec?.transformOp ||
        changed(before.lightSpec?.transformConfig, after.lightSpec?.transformConfig)
      ) {
        parts.push('处理配置已调整');
      }
      if (
        beforeMode === afterMode &&
        before.lightSpec?.prompt === after.lightSpec?.prompt &&
        before.lightSpec?.transformOp === after.lightSpec?.transformOp &&
        !changed(before.lightSpec?.transformConfig, after.lightSpec?.transformConfig)
      ) {
        parts.push('执行内容已调整');
      }
    }
    if (changed(before.itemExecutionMode, after.itemExecutionMode)) {
      parts.push('执行节奏已调整');
    }
    if (changed(before.config, after.config)) parts.push('步骤配置已调整');
    // Issue #89: a deterministic MCP step's binding lives on the top-level `mcp` field, so a
    // tool switch or an argument edit must show up as a real change here.
    if (changed(before.mcp, after.mcp)) parts.push('MCP 工具与参数已调整');
    if (changed(before.inputs, after.inputs)) parts.push('输入端口已调整');
    if (changed(before.outputs, after.outputs)) parts.push('输出端口已调整');
    if (changed(before.budget, after.budget)) parts.push('运行预算已调整');
  }

  if (before.nodeType !== after.nodeType) parts.push('节点类型已调整');

  if (parts.length === 0) {
    parts.push(before.nodeType === 'artifact' ? '调整了产物设置' : '调整了步骤设置');
  }
  return parts;
}

function describeEdgeChanges(before: BipartiteEdge, after: BipartiteEdge): string[] {
  const parts: string[] = [];
  if (before.source !== after.source || before.target !== after.target) {
    parts.push('调整连线端点');
  }
  if (before.direction !== after.direction) parts.push('调整连线方向');
  if (before.slot !== after.slot) parts.push('调整连线接口');
  if (before.kind !== after.kind) parts.push('调整连线类型');
  if (before.condition !== after.condition) parts.push('调整连线条件');
  if (before.maxIterations !== after.maxIterations) parts.push('调整循环次数');
  if (parts.length === 0) parts.push('调整连线');
  return parts;
}

export function describeDiffDetail(
  diff: GraphDiff,
  currentGraph: GraphIR,
  extras?: {
    issues?: readonly string[];
    graphIssues?: readonly GraphIssue[];
    conflicts?: readonly string[];
    diagnostics?: readonly TypeDiagnostic[];
  },
): DiffDetail {
  const counts: DiffDetailCounts = {
    addedNodes: diff.addedNodes.length,
    modifiedNodes: diff.modifiedNodes.length,
    removedNodes: diff.removedNodeIds.length,
    addedEdges: diff.addedEdges.length,
    modifiedEdges: diff.modifiedEdges.length,
    removedEdges: diff.removedEdgeIds.length,
  };

  const nodeMap = new Map(currentGraph.nodes.map((node) => [node.id, node]));
  for (const entry of diff.modifiedNodes) nodeMap.set(entry.nodeId, entry.after);
  for (const node of diff.addedNodes) nodeMap.set(node.id, node);

  const edgeMap = new Map(currentGraph.edges.map((edge) => [edge.id, edge]));
  for (const entry of diff.modifiedEdges) edgeMap.set(entry.edgeId, entry.after);
  for (const edge of diff.addedEdges) edgeMap.set(edge.id, edge);
  for (const edgeId of diff.removedEdgeIds) edgeMap.delete(edgeId);

  const lookupGraph: GraphIR = {
    ...currentGraph,
    nodes: [...nodeMap.values()],
    edges: [...edgeMap.values()],
  };

  const labelOf = (nodeId: string): string => nodeMap.get(nodeId)?.label ?? '未知节点';

  const items: DiffDetailItem[] = [];

  diff.addedNodes.forEach((node, index) => {
    items.push({
      id: `added-node-${index}`,
      kind: 'node',
      tone: 'added',
      text: `新增${nodeWord(node)}「${node.label}」`,
    });
  });

  const formatItems: DiffDetailItem[] = [];
  const formatSeen = new Set<string>();
  diff.modifiedNodes.forEach((entry, index) => {
    const parts = describeNodeChanges(entry.before, entry.after);
    items.push({
      id: `modified-node-${index}`,
      kind: 'node',
      tone: 'modified',
      text: `修改${nodeWord(entry.after)}「${entry.after.label}」：${parts.join('；')}`,
    });

    if (
      isArtifactNode(entry.before) &&
      isArtifactNode(entry.after) &&
      changed(entry.before.dataType, entry.after.dataType) &&
      !formatSeen.has(entry.nodeId)
    ) {
      formatSeen.add(entry.nodeId);
      formatItems.push({
        id: `format-${formatItems.length}`,
        kind: 'format',
        tone: 'modified',
        text: `内容格式变更：${formatLabel(entry.before.dataType)} → ${formatLabel(entry.after.dataType)}`,
      });
    }
  });

  diff.removedNodeIds.forEach((nodeId, index) => {
    const node = nodeMap.get(nodeId);
    items.push({
      id: `removed-node-${index}`,
      kind: 'node',
      tone: 'removed',
      text: node === undefined ? '移除一个节点' : `移除${nodeWord(node)}「${node.label}」`,
    });
  });

  diff.addedEdges.forEach((edge, index) => {
    items.push({
      id: `added-edge-${index}`,
      kind: 'edge',
      tone: 'added',
      text: `新增连线：${labelOf(edge.source)} → ${labelOf(edge.target)}`,
    });
  });

  diff.modifiedEdges.forEach((entry, index) => {
    const parts = describeEdgeChanges(entry.before, entry.after);
    items.push({
      id: `modified-edge-${index}`,
      kind: 'edge',
      tone: 'modified',
      text: `修改连线：${labelOf(entry.after.source)} → ${labelOf(entry.after.target)}（${parts.join('、')}）`,
    });
  });

  diff.removedEdgeIds.forEach((edgeId, index) => {
    const edge = edgeMap.get(edgeId) ?? currentGraph.edges.find((candidate) => candidate.id === edgeId);
    items.push({
      id: `removed-edge-${index}`,
      kind: 'edge',
      tone: 'removed',
      text:
        edge === undefined
          ? '删除一条连线'
          : `删除连线：${labelOf(edge.source)} → ${labelOf(edge.target)}`,
    });
  });

  items.push(...formatItems);

  const graphIssues = extras?.graphIssues;
  let issues: string[] = [];
  if (graphIssues !== undefined && graphIssues.length > 0) {
    const seen = new Set<string>();
    for (const issue of graphIssues) {
      const message = describeGraphIssue(issue, lookupGraph);
      if (seen.has(message)) continue;
      seen.add(message);
      issues.push(message);
    }
  } else if ((extras?.issues?.length ?? 0) > 0) {
    issues = ['存在结构性问题，请先修复后再应用'];
  }

  const conflicts = [...(extras?.conflicts ?? [])];

  const diagnostics: DiffDetailDiagnostic[] = (extras?.diagnostics ?? []).map((diagnostic) => ({
    ...(diagnostic.edgeId === null ? {} : { edgeId: diagnostic.edgeId }),
    ...(diagnostic.nodeId === undefined ? {} : { nodeId: diagnostic.nodeId }),
    state: diagnostic.state,
    message: describeTypeDiagnostic(diagnostic, lookupGraph),
  }));

  return { counts, items, issues, conflicts, diagnostics };
}
