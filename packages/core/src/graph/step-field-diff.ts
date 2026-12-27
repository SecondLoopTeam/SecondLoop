import type {
  BipartiteEdge,
  GraphDiff,
  PortSpec,
  StepNode,
  TypeDiagnostic,
  VariantPackageChange,
} from '../contracts/index.js';
import type { StepModelBinding } from '../contracts/graph.js';

/**
 * 单步字段级改动投影（Issue #82 WP0）。
 *
 * 只做「投影」，不重算 mutations：调用方先 `applyMutations(..., { origin: 'agent' })`
 * 拿到 `GraphDiff`，再把目标步骤的 `modifiedNodes[].before/after`、`variantChanges`、
 * 连线变化与类型诊断交给本函数，得到一份可直接渲染的 `FieldChange[]`。
 *
 * 纯函数：无时钟、无随机、无 IO，输入相同输出逐字节相同（便于快照与前端复用）。
 */

export type StepFieldDiffScope =
  | 'name'
  | 'instruction'
  | 'config'
  | 'ports'
  | 'models'
  | 'variantSource'
  | 'edges';

export type StepFieldDiffKind = 'add' | 'remove' | 'modify';

/**
 * 一项字段级改动。
 *
 * `before` / `after` 是原始投影值：名称/文本为字符串，端口为 `PortSpec` 摘要，模型槽位为
 * `{ modelId?, source?, protected }`，连线为 `BipartiteEdge`，诊断放在 `label` 里给人话。
 * `label` 始终是面向操作者的中文说明。
 */
export interface FieldChange {
  scope: StepFieldDiffScope;
  kind: StepFieldDiffKind;
  before: unknown;
  after: unknown;
  label: string;
}

/**
 * `projectStepFieldDiff` 的第三参数：同一份 `GraphDiff` 中与目标节点相关的切面。
 *
 * 兼容两种调用方式：
 * - 传整个 `diff`（推荐）：`variantChanges`、`addedEdges`、`modifiedEdges` 自动取用
 *   （`removedEdgeIds` 只有 id、无法还原端点，如需投影「移除连线」请另传 `removedEdges`）；
 * - 或直接传 `variantChanges` 数组（早期签名草图）。
 *
 * 显式字段一律覆盖从 `diff` 推导的结果；`addedEdges` / `removedEdges` / `modifiedEdges` /
 * `relatedEdgeIds` 应当只包含与目标节点相关的边（added/modified 会再按端点兜底过滤）。
 */
export interface StepFieldDiffContext {
  diff?: GraphDiff;
  variantChanges?: VariantPackageChange[];
  addedEdges?: BipartiteEdge[];
  /** 被移除的边的完整对象（`diff.removedEdgeIds` 只有 id，故需另传端点）。 */
  removedEdges?: BipartiteEdge[];
  modifiedEdges?: Array<{ edgeId: string; before: BipartiteEdge; after: BipartiteEdge }>;
  /** 目标节点在结果图中相连的全部边 id，供类型诊断过滤。 */
  relatedEdgeIds?: string[];
  /** 结果图的类型诊断（`validateTypes`），只取与目标节点/其连线相关的。 */
  diagnostics?: TypeDiagnostic[];
}

export type StepFieldDiffInput = StepFieldDiffContext | VariantPackageChange[];

const MODEL_SLOTS = ['llm', 'image', 'tts', 'asr', 'video'] as const;

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

interface NormalizedContext {
  variantChanges: VariantPackageChange[];
  addedEdges: BipartiteEdge[];
  removedEdges: BipartiteEdge[];
  modifiedEdges: Array<{ edgeId: string; before: BipartiteEdge; after: BipartiteEdge }>;
  relatedEdgeIds: string[];
  diagnostics: TypeDiagnostic[];
}

function normalizedContext(input: StepFieldDiffInput | undefined): NormalizedContext {
  const ctx: StepFieldDiffContext = Array.isArray(input) ? { variantChanges: input } : (input ?? {});
  return {
    variantChanges: ctx.variantChanges ?? ctx.diff?.variantChanges ?? [],
    addedEdges: ctx.addedEdges ?? ctx.diff?.addedEdges ?? [],
    removedEdges: ctx.removedEdges ?? [],
    modifiedEdges: ctx.modifiedEdges ?? ctx.diff?.modifiedEdges ?? [],
    relatedEdgeIds: ctx.relatedEdgeIds ?? [],
    diagnostics: ctx.diagnostics ?? [],
  };
}

/** 指令正文：skill 步骤取变体 SKILL.md，light 步骤取内联 prompt；公共步骤（无变体）视为空。 */
function instructionBody(node: StepNode | undefined): string {
  if (node === undefined) return '';
  if (node.kind === 'light') return node.lightSpec?.prompt ?? '';
  return node.skillRef?.variant?.skillMarkdown ?? '';
}

function scriptsOf(node: StepNode | undefined): Record<string, string> {
  return node?.skillRef?.variant?.scripts ?? {};
}

/** 把 light 步骤的 transform 参数与 mcp 步骤的绑定折进 config 视图，让「参数变化」在一处比较。 */
function configView(node: StepNode | undefined): Record<string, unknown> {
  const base: Record<string, unknown> = { ...(node?.config ?? {}) };
  if (node?.kind === 'light' && node.lightSpec?.mode === 'builtin_transform') {
    base['transformOp'] = node.lightSpec.transformOp;
    base['transformConfig'] = node.lightSpec.transformConfig;
  }
  // Issue #89: fold the MCP binding into the config dimension so #83 downstream linkage and
  // the field-level diff see a server/tool/arguments/noCache edit as a real change.
  if (node?.kind === 'mcp' && node.mcp !== undefined) {
    base['mcp.serverId'] = node.mcp.serverId;
    base['mcp.toolName'] = node.mcp.toolName;
    base['mcp.arguments'] = node.mcp.arguments;
    base['mcp.noCache'] = node.mcp.noCache === true;
  }
  // Issue #93: a skill step's dynamic server mounts and cache switch are configuration edits too.
  // Only emitted when actually set, so a plain skill step keeps a byte-identical config view.
  if (node?.kind === 'skill' && node.mcpServers !== undefined && node.mcpServers.length > 0) {
    base['mcpServers'] = canonicalMounts(node.mcpServers);
  }
  if (node?.allowCache === true) {
    base['allowCache'] = true;
  }
  // Issue #157: per-item scheduling mode is an execution-time switch; project it when set so
  // a parallel ↔ serial toggle shows up as a field change without touching cache identity.
  if (node?.itemExecutionMode !== undefined) {
    base['itemExecutionMode'] = node.itemExecutionMode;
  }
  return base;
}

/**
 * Canonical projection of dynamic MCP mounts for diffing: sorted by `serverId`, each
 * `allowedTools` list sorted, so a mere reorder reads as no change (Issue #93).
 */
function canonicalMounts(
  mounts: readonly { serverId: string; allowedTools?: string[] }[],
): Array<{ serverId: string; allowedTools?: string[] }> {
  return [...mounts]
    .map((mount) => ({
      serverId: mount.serverId,
      ...(mount.allowedTools === undefined
        ? {}
        : { allowedTools: [...mount.allowedTools].sort() }),
    }))
    .sort((left, right) => left.serverId.localeCompare(right.serverId));
}

function portSummary(port: PortSpec): Record<string, unknown> {
  return {
    slot: port.slot,
    label: port.label,
    required: port.required,
    dataType: port.dataType,
  };
}

interface ModelSlotView {
  modelId?: string;
  source?: string;
  /** 该槽位是否仍由用户手动指定（`source === 'user_selected'`）。 */
  protected: boolean;
}

function modelSlotView(
  binding: StepModelBinding[keyof StepModelBinding] | undefined,
): ModelSlotView | null {
  if (binding === undefined) return null;
  return {
    ...(binding.modelId === undefined ? {} : { modelId: binding.modelId }),
    ...(binding.source === undefined ? {} : { source: binding.source }),
    protected: binding.source === 'user_selected',
  };
}

function modelSlotBinding(node: StepNode | undefined, slot: (typeof MODEL_SLOTS)[number]) {
  return node?.models?.[slot];
}

/**
 * 把一次「改一个步骤」的 diff 投影成字段级 `FieldChange[]`。
 *
 * @param beforeNode 修改前的步骤节点（新增场景可传 undefined，按空处理）
 * @param afterNode  修改后的步骤节点（删除场景可传 undefined，按空处理）
 * @param input      同一份 `GraphDiff` 的相关切面，或直接是 `variantChanges` 数组
 */
export function projectStepFieldDiff(
  beforeNode: StepNode | undefined,
  afterNode: StepNode | undefined,
  input?: StepFieldDiffInput,
): FieldChange[] {
  const ctx = normalizedContext(input);
  const nodeId = afterNode?.id ?? beforeNode?.id ?? '';
  const variantChange = ctx.variantChanges.find((change) => change.nodeId === nodeId);
  const changes: FieldChange[] = [];

  // 1) 步骤名称
  const beforeLabel = beforeNode?.label ?? '';
  const afterLabel = afterNode?.label ?? '';
  if (beforeLabel !== afterLabel) {
    changes.push({
      scope: 'name',
      kind: 'modify',
      before: beforeLabel,
      after: afterLabel,
      label: '步骤名称',
    });
  }

  // 2) 指令正文（SKILL.md / 内联 prompt）
  const beforeBody = instructionBody(beforeNode);
  const afterBody = instructionBody(afterNode);
  if (beforeBody !== afterBody) {
    changes.push({
      scope: 'instruction',
      kind: beforeBody === '' ? 'add' : afterBody === '' ? 'remove' : 'modify',
      before: beforeBody,
      after: afterBody,
      label: '指令正文（SKILL.md）',
    });
  }

  // 3) 动态脚本（有 variant 包差异时以其 authoritative 整集为准，否则回落节点级比较）
  const beforeScripts = scriptsOf(beforeNode);
  const afterScripts = scriptsOf(afterNode);
  const scriptDiffs = variantChange?.packageDiff.scripts;
  if (scriptDiffs !== undefined) {
    for (const name of scriptDiffs.added) {
      changes.push({
        scope: 'instruction',
        kind: 'add',
        before: null,
        after: afterScripts[name] ?? null,
        label: `动态脚本 ${name}`,
      });
    }
    for (const name of scriptDiffs.updated) {
      changes.push({
        scope: 'instruction',
        kind: 'modify',
        before: beforeScripts[name] ?? null,
        after: afterScripts[name] ?? null,
        label: `动态脚本 ${name}`,
      });
    }
    for (const name of scriptDiffs.removed) {
      changes.push({
        scope: 'instruction',
        kind: 'remove',
        before: beforeScripts[name] ?? null,
        after: null,
        label: `动态脚本 ${name}`,
      });
    }
  } else {
    const scriptNames = Array.from(
      new Set([...Object.keys(beforeScripts), ...Object.keys(afterScripts)]),
    ).sort();
    for (const name of scriptNames) {
      const beforeScript = beforeScripts[name];
      const afterScript = afterScripts[name];
      if (beforeScript === afterScript) continue;
      changes.push({
        scope: 'instruction',
        kind: beforeScript === undefined ? 'add' : afterScript === undefined ? 'remove' : 'modify',
        before: beforeScript ?? null,
        after: afterScript ?? null,
        label: `动态脚本 ${name}`,
      });
    }
  }

  // 4) 步骤配置参数（key 级）
  const beforeConfig = configView(beforeNode);
  const afterConfig = configView(afterNode);
  const configKeys = Array.from(
    new Set([...Object.keys(beforeConfig), ...Object.keys(afterConfig)]),
  ).sort();
  for (const key of configKeys) {
    const beforeValue = beforeConfig[key];
    const afterValue = afterConfig[key];
    if (sameValue(beforeValue, afterValue)) continue;
    const hadKey = Object.prototype.hasOwnProperty.call(beforeConfig, key);
    const hasKey = Object.prototype.hasOwnProperty.call(afterConfig, key);
    changes.push({
      scope: 'config',
      kind: !hadKey ? 'add' : !hasKey ? 'remove' : 'modify',
      before: hadKey ? beforeValue : null,
      after: hasKey ? afterValue : null,
      label: `参数 ${key}`,
    });
  }

  // 5) 输入/输出端口（字段名=slot，类型=dataType）
  appendPortChanges(changes, '输入端口', beforeNode?.inputs ?? [], afterNode?.inputs ?? []);
  appendPortChanges(changes, '输出端口', beforeNode?.outputs ?? [], afterNode?.outputs ?? []);

  // 6) 模型槽位（含是否保留用户手选模型标记）
  for (const slot of MODEL_SLOTS) {
    const beforeView = modelSlotView(modelSlotBinding(beforeNode, slot));
    const afterView = modelSlotView(modelSlotBinding(afterNode, slot));
    if (sameValue(beforeView, afterView)) continue;
    const protectedSuffix =
      afterView?.protected === true
        ? '（保留你的手动指定模型）'
        : beforeView?.protected === true
          ? '（⚠ 用户手选模型被改动）'
          : '';
    changes.push({
      scope: 'models',
      kind: beforeView === null ? 'add' : afterView === null ? 'remove' : 'modify',
      before: beforeView,
      after: afterView,
      label: `模型槽位 ${slot}${protectedSuffix}`,
    });
  }

  // 7) 公共步骤 → 私有分叉提示
  const beforeVariant = beforeNode?.skillRef?.variant;
  const afterVariant = afterNode?.skillRef?.variant;
  if (beforeVariant === undefined && afterVariant !== undefined) {
    changes.push({
      scope: 'variantSource',
      kind: 'add',
      before: { source: 'public', baseSkillId: afterVariant.baseSkillId },
      after: {
        source: 'variant',
        baseSkillId: afterVariant.baseSkillId,
        variantId: afterVariant.variantId,
      },
      label: '公共步骤已转为本流程私有定制',
    });
  } else if (beforeVariant !== undefined && afterVariant === undefined) {
    changes.push({
      scope: 'variantSource',
      kind: 'remove',
      before: {
        source: 'variant',
        baseSkillId: beforeVariant.baseSkillId,
        variantId: beforeVariant.variantId,
      },
      after: { source: 'public', baseSkillId: beforeVariant.baseSkillId },
      label: '私有定制已还原为公共步骤',
    });
  } else if (
    beforeVariant !== undefined &&
    afterVariant !== undefined &&
    beforeVariant.baseSkillId !== afterVariant.baseSkillId
  ) {
    changes.push({
      scope: 'variantSource',
      kind: 'modify',
      before: beforeVariant.baseSkillId,
      after: afterVariant.baseSkillId,
      label: '私有定制所基于的公共技能已变更',
    });
  }

  // 8) 下游连线变化 + 类型冲突诊断
  appendEdgeChanges(changes, nodeId, ctx);
  appendTypeDiagnostics(changes, nodeId, ctx);

  return changes;
}

function appendPortChanges(
  changes: FieldChange[],
  labelPrefix: string,
  beforePorts: readonly PortSpec[],
  afterPorts: readonly PortSpec[],
): void {
  const beforeBySlot = new Map(beforePorts.map((port) => [port.slot, port] as const));
  const afterBySlot = new Map(afterPorts.map((port) => [port.slot, port] as const));
  const slots = Array.from(new Set([...beforeBySlot.keys(), ...afterBySlot.keys()])).sort();
  for (const slot of slots) {
    const beforePort = beforeBySlot.get(slot);
    const afterPort = afterBySlot.get(slot);
    if (beforePort !== undefined && afterPort !== undefined && sameValue(beforePort, afterPort)) {
      continue;
    }
    changes.push({
      scope: 'ports',
      kind: beforePort === undefined ? 'add' : afterPort === undefined ? 'remove' : 'modify',
      before: beforePort === undefined ? null : portSummary(beforePort),
      after: afterPort === undefined ? null : portSummary(afterPort),
      label: `${labelPrefix} ${slot}`,
    });
  }
}

function touchesNode(edge: BipartiteEdge, nodeId: string): boolean {
  return edge.source === nodeId || edge.target === nodeId;
}

function appendEdgeChanges(changes: FieldChange[], nodeId: string, ctx: NormalizedContext): void {
  if (nodeId === '') return;
  const related = new Set(ctx.relatedEdgeIds);
  for (const edge of ctx.addedEdges) {
    if (!touchesNode(edge, nodeId) && !related.has(edge.id)) continue;
    changes.push({
      scope: 'edges',
      kind: 'add',
      before: null,
      after: edge,
      label: `新增连线（${edge.slot}）`,
    });
  }
  for (const modified of ctx.modifiedEdges) {
    if (!touchesNode(modified.before, nodeId) && !touchesNode(modified.after, nodeId)) continue;
    changes.push({
      scope: 'edges',
      kind: 'modify',
      before: modified.before,
      after: modified.after,
      label: `连线调整（${modified.after.slot}）`,
    });
  }
  for (const edge of ctx.removedEdges) {
    if (!touchesNode(edge, nodeId) && !related.has(edge.id)) continue;
    changes.push({
      scope: 'edges',
      kind: 'remove',
      before: edge,
      after: null,
      label: `移除连线（${edge.slot}）`,
    });
  }
}

function appendTypeDiagnostics(changes: FieldChange[], nodeId: string, ctx: NormalizedContext): void {
  if (nodeId === '') return;
  const related = new Set(ctx.relatedEdgeIds);
  for (const diagnostic of ctx.diagnostics) {
    if (diagnostic.state === 'valid') continue;
    const edgeHit =
      diagnostic.edgeId !== null &&
      diagnostic.edgeId !== undefined &&
      diagnostic.edgeId !== '' &&
      related.has(diagnostic.edgeId);
    if (diagnostic.nodeId !== nodeId && !edgeHit) continue;
    changes.push({
      scope: 'edges',
      kind: 'modify',
      before: { state: 'valid' },
      after: {
        state: diagnostic.state,
        layer: diagnostic.layer,
        missingFields: diagnostic.missingFields,
      },
      label: diagnostic.message,
    });
  }
}
