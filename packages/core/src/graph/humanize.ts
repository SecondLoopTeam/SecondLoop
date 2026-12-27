import type { DataTypeSpec, GraphIR, GraphNode, MediaKind } from '../contracts/graph.js';
import type { TypeDiagnostic } from '../contracts/mutation.js';
import type { GraphIssue } from './topology.js';
import { isArtifactNode, isStepNode } from './topology.js';

/**
 * The single source of plain-Chinese labels for graph concepts.
 *
 * Core keeps its machine-readable English messages for tests and logs; everything a person
 * reads in the workbench goes through this module, so no internal id, code or media enum
 * ever leaks into the interface.
 */

export const MEDIA_LABEL_ZH: Record<MediaKind, string> = {
  text: '纯文本',
  markdown: '文案',
  json: '结构化文案',
  image: '图片',
  audio: '音频',
  video: '视频',
  bundle: '文件包',
};

/**
 * The parenthetical a list artifact carries after its media name.
 *
 * Structured and text collections are always a 「列表」 — their item count lives in the
 * corner `×N` badge, so the label never stutters a runtime total. Media and file
 * collections name what one more unit is: several pictures are 「多张」, several clips or
 * tracks are 「多段」, and several packaged files are 「多份」.
 */
const LIST_SUFFIX_ZH: Record<MediaKind, string> = {
  text: '（列表）',
  markdown: '（列表）',
  json: '（列表）',
  image: '（多张）',
  video: '（多段）',
  audio: '（多段）',
  bundle: '（多份）',
};

export function formatLabel(dataType: DataTypeSpec): string {
  const label = MEDIA_LABEL_ZH[dataType.media];
  return dataType.cardinality === 'list' ? `${label}${LIST_SUFFIX_ZH[dataType.media]}` : label;
}

function findNode(graph: GraphIR, nodeId: string | undefined): GraphNode | undefined {
  if (nodeId === undefined) return undefined;
  return graph.nodes.find((node) => node.id === nodeId);
}

function findEdge(graph: GraphIR, edgeId: string | undefined) {
  if (edgeId === undefined) return undefined;
  return graph.edges.find((edge) => edge.id === edgeId);
}

function edgeEndpoints(graph: GraphIR, edgeId: string | undefined): {
  sourceLabel?: string;
  targetLabel?: string;
  sourceNode?: GraphNode;
  targetNode?: GraphNode;
} {
  const edge = findEdge(graph, edgeId);
  if (edge === undefined) return {};
  const sourceNode = findNode(graph, edge.source);
  const targetNode = findNode(graph, edge.target);
  return {
    ...(sourceNode === undefined ? {} : { sourceLabel: sourceNode.label }),
    ...(targetNode === undefined ? {} : { targetLabel: targetNode.label }),
    ...(sourceNode === undefined ? {} : { sourceNode }),
    ...(targetNode === undefined ? {} : { targetNode }),
  };
}

function nodeWord(node: GraphNode | undefined): string {
  return node !== undefined && isArtifactNode(node) ? '产物' : '步骤';
}

function labelOf(node: GraphNode | undefined, fallback: string): string {
  return node?.label ?? fallback;
}

function graphIssueTitleAndMessage(
  issue: GraphIssue,
  graph: GraphIR,
): { title: string; message: string } {
  const node = findNode(graph, issue.nodeId);
  const edge = findEdge(graph, issue.edgeId);
  const { sourceLabel, targetLabel, sourceNode, targetNode } = edgeEndpoints(graph, issue.edgeId);
  const edgeText =
    sourceLabel !== undefined && targetLabel !== undefined
      ? `连线「${sourceLabel} → ${targetLabel}」`
      : '连线';

  switch (issue.code) {
    case 'duplicate_node_id':
      return node === undefined
        ? { title: '节点重复', message: '有节点被重复定义' }
        : { title: '节点重复', message: `${nodeWord(node)}「${node.label}」重复出现` };
    case 'duplicate_edge_id':
      return {
        title: '连线重复',
        message:
          sourceLabel !== undefined && targetLabel !== undefined
            ? `${edgeText}重复出现`
            : '存在重复的连线',
      };
    case 'unknown_node_reference':
      return { title: '连线异常', message: '有一条连线指向了不存在的节点' };
    case 'self_loop_edge':
      return {
        title: '连线异常',
        message: `${nodeWord(node ?? sourceNode ?? targetNode)}「${labelOf(
          node ?? sourceNode ?? targetNode,
          '某个节点',
        )}」不能连接到自身`,
      };
    case 'non_bipartite_edge':
      return {
        title: '连线异常',
        message:
          sourceLabel !== undefined && targetLabel !== undefined
            ? `「${sourceLabel}」与「${targetLabel}」之间不能直接连接，连线必须连接步骤与产物`
            : '连线必须连接步骤与产物',
      };
    case 'unknown_slot': {
      const stepNode =
        sourceNode !== undefined && isStepNode(sourceNode)
          ? sourceNode
          : targetNode !== undefined && isStepNode(targetNode)
            ? targetNode
            : undefined;
      return {
        title: '连线接口异常',
        message:
          stepNode !== undefined
            ? `步骤「${stepNode.label}」的连线接口不存在`
            : '连线的接口不存在',
      };
    }
    case 'direction_mismatch':
      return {
        title: '连线方向异常',
        message:
          sourceLabel !== undefined && targetLabel !== undefined
            ? `「${sourceLabel}」到「${targetLabel}」的连线方向不正确`
            : '连线的方向不正确',
      };
    case 'missing_entry_artifacts':
      return { title: '缺少入口产物', message: '图中没有任何入口产物，无法开始运行' };
    case 'orphan_step':
      return {
        title: '步骤未连接',
        message:
          node !== undefined
            ? `步骤「${node.label}」没有连接到任何产物`
            : '有步骤没有连接到任何产物',
      };
    case 'duplicate_port_slot':
      return {
        title: '端口重复',
        message:
          node !== undefined ? `步骤「${node.label}」的端口重复` : '步骤的端口重复',
      };
    case 'invalid_port_slot':
      return {
        title: '端口无效',
        message:
          node !== undefined
            ? `步骤「${node.label}」的端口名称不合法`
            : '步骤的端口名称不合法',
      };
    case 'loop_edge_without_iteration_ceiling':
      return {
        title: '循环次数上限无效',
        message:
          edge !== undefined
            ? `${edgeText}的循环次数上限不合法`
            : '循环连线的次数上限不合法',
      };
    case 'unbounded_cycle':
      return {
        title: '存在无法终止的循环',
        message: '流程中存在无法终止的循环，请添加循环次数上限或断开回路',
      };
    case 'invalid_budget':
      return {
        title: '运行预算无效',
        message:
          node !== undefined
            ? `步骤「${node.label}」的运行预算设置不合法`
            : '步骤的运行预算设置不合法',
      };
    case 'light_step_without_spec':
      return {
        title: '步骤缺少执行配置',
        message:
          node !== undefined
            ? `步骤「${node.label}」还没有配置执行内容`
            : '有步骤还没有配置执行内容',
      };
    case 'skill_step_without_ref':
      return {
        title: '步骤未选择技能',
        message:
          node !== undefined ? `步骤「${node.label}」还没有选择技能` : '有步骤还没有选择技能',
      };
    case 'step_without_output_contract':
      return {
        title: '步骤缺少输出声明',
        message:
          node !== undefined
            ? `步骤「${node.label}」没有声明输出产物`
            : '有步骤没有声明输出产物',
      };
    default:
      return {
        title: '结构异常',
        message: '工作流结构存在问题，请检查步骤与连线配置',
      };
  }
}

export function describeGraphIssue(issue: GraphIssue, graph: GraphIR): string {
  return graphIssueTitleAndMessage(issue, graph).message;
}

/** The short Chinese heading for a structural issue, shared by the preflight report. */
export function graphIssueCategoryLabel(issue: GraphIssue, graph: GraphIR): string {
  return graphIssueTitleAndMessage(issue, graph).title;
}

export function describeTypeDiagnostic(diagnostic: TypeDiagnostic, graph: GraphIR): string {
  const { sourceNode, targetNode } = edgeEndpoints(graph, diagnostic.edgeId ?? undefined);
  let artifactNode: GraphNode | undefined;
  let stepNode: GraphNode | undefined;

  for (const candidate of [sourceNode, targetNode]) {
    if (candidate === undefined) continue;
    if (isArtifactNode(candidate)) artifactNode = candidate;
    else if (isStepNode(candidate)) stepNode = candidate;
  }

  if (diagnostic.nodeId !== undefined) {
    const node = findNode(graph, diagnostic.nodeId);
    if (node !== undefined) {
      if (isStepNode(node) && stepNode === undefined) stepNode = node;
      else if (isArtifactNode(node) && artifactNode === undefined) artifactNode = node;
    }
  }

  const artifactLabel = artifactNode?.label ?? '该产物';
  const stepLabel = stepNode?.label ?? '该步骤';

  switch (diagnostic.layer) {
    case 'media':
      return `「${artifactLabel}」与「${stepLabel}」内容格式不匹配`;
    case 'cardinality':
      return `「${artifactLabel}」的份数形式与「${stepLabel}」需要的不一致`;
    case 'fields':
      return `「${artifactLabel}」缺少「${stepLabel}」需要的部分字段，可能影响后续处理`;
    case 'media_constraints':
      return `「${artifactLabel}」的画幅或文件格式与「${stepLabel}」的要求不一致`;
    case 'slot':
      return `「${stepLabel}」的连线接口不匹配`;
    default:
      return `「${artifactLabel}」与「${stepLabel}」的连线存在格式问题`;
  }
}
