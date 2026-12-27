import type {
  ArtifactNode,
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  GraphNode,
  LightTransformOp,
  McpServerMount,
  McpStepBinding,
  PortSpec,
  SkillVariantOverride,
  SourceAttachment,
  SourceInput,
  StepModelBinding,
  StepNode,
} from '../contracts/graph.js';
import { sourceInputAttachments } from '../contracts/graph.js';
import type { GraphDiff, GraphMutation, VariantPackageChange } from '../contracts/mutation.js';
import { diffSkillVariants } from '../contracts/skill-evolution.js';
import type {
  StepModelIndex,
  StepModelMutationOrigin,
  StepModelPatchErrorCode,
} from './step-models.js';
import { applyStepModelPatch } from './step-models.js';
import { DEFAULT_STEP_BUDGET, isArtifactNode, isStepNode, validateGraph } from './topology.js';

/**
 * The deterministic mutation primitives.
 *
 * Every edit to a draft — a card dragged into a connection, a field retyped, an agent's
 * proposed batch — goes through `applyMutations`. Nothing writes a whole `GraphIR` over
 * the top of another, because that is exactly how `positions`, `budget` and private
 * variants get silently lost when two code paths disagree about the full shape.
 *
 * Applying is pure: it returns the new graph plus a structured diff, and the caller
 * decides whether to persist. `dryRun` is therefore free — it is the same call, with the
 * result thrown away.
 */

export class MutationError extends Error {
  readonly mutation: GraphMutation;
  /**
   * A stable machine code when the failure has one the caller must branch on without
   * matching a message. Only the model-binding rejections carry one today
   * (`user_selected_protected`, `invalid_source_for_agent`, `model_not_found`,
   * `model_kind_mismatch`).
   */
  readonly code?: StepModelPatchErrorCode;

  constructor(mutation: GraphMutation, message: string, code?: StepModelPatchErrorCode) {
    super(message);
    this.name = 'MutationError';
    this.mutation = mutation;
    if (code !== undefined) this.code = code;
  }
}

/** Who is asking for a change. Recorded on the mutation, not on the graph. */
export type GraphMutationOrigin = StepModelMutationOrigin;

/**
 * The extras a batch may carry besides the graph itself.
 *
 * Both fields are optional so every existing call site keeps compiling and keeps its exact
 * behaviour: `origin` defaults to `'user'` (a UI edit), and without a `modelIndex` no
 * existence/kind check on `models` bindings is possible — the caller owns it then.
 */
export interface ApplyMutationsOptions {
  validate?: boolean;
  /** Defaults to `'user'`. The main agent's proposal path must pass `'agent'`. */
  origin?: GraphMutationOrigin;
  /** The model centre's index, used to validate `updateStep`'s `models` patch. */
  modelIndex?: StepModelIndex;
}

/** The part of the options every mutation arm may need. */
interface MutationContext {
  origin: GraphMutationOrigin;
  modelIndex?: StepModelIndex;
}

export interface ApplyResult {
  graph: GraphIR;
  diff: GraphDiff;
}

/** A mutation's effect on a single node, recorded so a diff can be assembled once. */
type NodeChange =
  | { type: 'add'; node: GraphNode }
  | { type: 'remove'; node: GraphNode }
  | { type: 'modify'; before: GraphNode; after: GraphNode };

type EdgeChange =
  | { type: 'add'; edge: BipartiteEdge }
  | { type: 'remove'; edge: BipartiteEdge }
  | { type: 'modify'; before: BipartiteEdge; after: BipartiteEdge };

/**
 * Apply a batch in order.
 *
 * The batch is atomic in the sense that matters: it either produces a graph that passes
 * structural validation, or it throws. A partially-valid intermediate is allowed *within*
 * the batch — adding a step and then connecting it is two mutations that are only jointly
 * well formed — which is why validation happens at the end rather than per step.
 */
export function applyMutations(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
  options: ApplyMutationsOptions = {},
): ApplyResult {
  const nodeChanges: NodeChange[] = [];
  const edgeChanges: EdgeChange[] = [];
  const variants: GraphDiff['variants'] = [];
  const promotedSkillIds: string[] = [];
  let blackboardChanged = false;

  const context = mutationContext(options);

  let nodes = [...graph.nodes];
  let edges = [...graph.edges];
  let version = graph.version;

  for (const mutation of mutations) {
    const outcome = applyOne(mutation, nodes, edges, context);
    nodes = outcome.nodes;
    edges = outcome.edges;
    if (outcome.nodeChange) nodeChanges.push(outcome.nodeChange);
    if (outcome.edgeChange) edgeChanges.push(outcome.edgeChange);
    if (outcome.variant) variants.push(outcome.variant);
    if (outcome.promotedSkillId !== undefined) promotedSkillIds.push(outcome.promotedSkillId);
    if (outcome.blackboardChanged) blackboardChanged = true;
    if (outcome.versionBump) version += 1;
  }

  const next: GraphIR = {
    ...graph,
    version,
    nodes,
    edges,
  };

  // Structural validation only. Type diagnostics are a separate, three-state report that
  // the caller renders: a yellow connection must be storable so the operator can come
  // back to it.
  if (options.validate !== false) {
    const issues = validateGraph(next);
    if (issues.length > 0) {
      throw new MutationError(
        mutations[0] ?? { kind: 'setBlackboard' },
        `the resulting graph is not well formed: ${issues.map((issue) => issue.message).join('; ')}`,
      );
    }
  }

  return {
    graph: next,
    diff: buildDiff(nodeChanges, edgeChanges, variants, promotedSkillIds, blackboardChanged),
  };
}

/** A mutation a lenient batch dropped, with why it could not land. */
export interface SkippedMutation {
  mutation: GraphMutation;
  reason: string;
}

export interface LenientApplyResult {
  graph: GraphIR;
  skipped: SkippedMutation[];
}

/**
 * A `setApproval` that asks for neither approval nor deliverable is a no-op *only when the
 * target cannot carry approval, or currently has nothing to turn off*. On an artifact that is
 * currently flagged (`requiresApproval === true` or `deliverable === true`), `{false,false}`
 * is a real edit — closing the checkpoint — and must be applied, not skipped.
 */
function isEmptyApproval(mutation: GraphMutation, nodes: readonly GraphNode[]): boolean {
  if (
    mutation.kind !== 'setApproval' ||
    mutation.requiresApproval !== false ||
    mutation.deliverable !== false
  ) {
    return false;
  }
  const node = nodes.find((candidate) => candidate.id === mutation.nodeId);
  // A non-artifact target (including one that does not exist) holds no approval, so the
  // mutation is a no-op there; the step case would also be a type mismatch caught elsewhere.
  if (node === undefined || !isArtifactNode(node)) return true;
  return node.requiresApproval !== true && node.deliverable !== true;
}

/**
 * The one error class a lenient batch swallows: a single-node verb pointed at the wrong kind
 * of node.
 *
 * `setApproval` and `setSourceInput` are persisted on an *artifact*; a model that wires a
 * step node and then hangs approval off it gets a `MutationError`. That is a mistake worth
 * dropping, because the rest of the proposal (the steps, the edges) is still usable — it is
 * not a reason to reject the whole one-sentence build. Everything else — an unknown node, a
 * non-entry source input, a structurally invalid result — is a real error and must propagate.
 *
 * Detected structurally, not by parsing the message: the node exists and is not an artifact,
 * which is the only way these two verbs can fail with a type mismatch.
 */
function isTargetKindMismatch(error: MutationError, nodes: readonly GraphNode[]): boolean {
  const mutation = error.mutation;
  if (mutation.kind !== 'setApproval' && mutation.kind !== 'setSourceInput') return false;
  const node = nodes.find((candidate) => candidate.id === mutation.nodeId);
  return node !== undefined && !isArtifactNode(node);
}

/**
 * Apply a batch the way {@link applyMutations} does, but tolerate the model-authored
 * mistakes that should not sink a whole creation.
 *
 * Two mutation shapes are skipped and recorded instead of throwing:
 *
 * - an empty `setApproval` (`requiresApproval:false, deliverable:false`) on a target that could
 *   not carry approval or has nothing flagged to turn off — a genuine no-op;
 * - a `setApproval` / `setSourceInput` whose target exists but is a step, not an artifact
 *   (the "approval is persisted on an artifact" class of error).
 *
 * Every other failure is rethrown exactly as `applyMutations` would. The result is still
 * structurally validated, so a batch that leaves the graph ill-formed fails loudly rather
 * than persisting a broken draft. Purity is preserved: this only reorders the same pure
 * primitives, with no I/O, clock or randomness.
 */
export function applyMutationsLenient(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
  options: ApplyMutationsOptions = {},
): LenientApplyResult {
  const skipped: SkippedMutation[] = [];
  const context = mutationContext(options);

  let nodes = [...graph.nodes];
  let edges = [...graph.edges];
  let version = graph.version;

  for (const mutation of mutations) {
    if (isEmptyApproval(mutation, nodes)) {
      skipped.push({
        mutation,
        reason: 'setApproval with requiresApproval=false and deliverable=false is a no-op',
      });
      continue;
    }

    try {
      const outcome = applyOne(mutation, nodes, edges, context);
      nodes = outcome.nodes;
      edges = outcome.edges;
      if (outcome.versionBump) version += 1;
    } catch (error) {
      if (error instanceof MutationError && isTargetKindMismatch(error, nodes)) {
        skipped.push({ mutation, reason: error.message });
        continue;
      }
      throw error;
    }
  }

  const next: GraphIR = {
    ...graph,
    version,
    nodes,
    edges,
  };

  if (options.validate !== false) {
    const issues = validateGraph(next);
    if (issues.length > 0) {
      throw new MutationError(
        mutations[0] ?? { kind: 'setBlackboard' },
        `the resulting graph is not well formed: ${issues.map((issue) => issue.message).join('; ')}`,
      );
    }
  }

  return { graph: next, skipped };
}

interface OneOutcome {
  nodes: GraphNode[];
  edges: BipartiteEdge[];
  nodeChange?: NodeChange;
  edgeChange?: EdgeChange;
  variant?: GraphDiff['variants'][number];
  promotedSkillId?: string;
  blackboardChanged?: boolean;
  versionBump?: boolean;
}

/** Write the merged bindings onto a node, dropping the field entirely when nothing is pinned. */
function assignModels(node: StepNode, models: StepModelBinding | undefined): StepNode {
  if (models === undefined) {
    const { models: _cleared, ...withoutModels } = node;
    return withoutModels;
  }
  return { ...node, models };
}

/**
 * Stamp and validate the bindings a step is created or edited with.
 *
 * Returns the merged bindings (`undefined` = every slot follows the default), throwing the same
 * `MutationError` codes `updateStep` produces. Split out of the two mutation arms so a freshly
 * added step and an edited one can never disagree on what a legal binding is.
 */
function normalizedModels(
  mutation: GraphMutation,
  stepId: string,
  existing: StepModelBinding | undefined,
  patch: StepModelBinding | null,
  context: MutationContext,
): StepModelBinding | undefined {
  const merged = applyStepModelPatch({
    stepId,
    ...(existing === undefined ? {} : { existing }),
    patch,
    origin: context.origin,
    ...(context.modelIndex === undefined ? {} : { index: context.modelIndex }),
  });
  const rejection = merged.errors[0];
  if (rejection !== undefined) {
    throw new MutationError(mutation, rejection.message, rejection.code);
  }
  return merged.models;
}

/**
 * Validate and normalise an MCP step binding supplied by a mutation (Issue #89).
 *
 * The binding lives on the top-level `StepNode.mcp` field — never in `config.mcp` (the caller
 * rejects that double-write separately). Field names mirror `McpStepBinding` byte for byte; a
 * malformed binding is a hard reject so an unexecutable step can never be saved.
 */
function normalizeMcpBinding(
  mutation: GraphMutation,
  binding: unknown,
): McpStepBinding {
  if (typeof binding !== 'object' || binding === null || Array.isArray(binding)) {
    throw new MutationError(mutation, 'MCP 步骤必须提供 mcp 绑定对象（serverId / toolName / arguments）。');
  }
  const record = binding as Record<string, unknown>;
  const serverId = typeof record['serverId'] === 'string' ? record['serverId'].trim() : '';
  const toolName = typeof record['toolName'] === 'string' ? record['toolName'].trim() : '';
  if (serverId === '') {
    throw new MutationError(mutation, 'MCP 步骤的 mcp.serverId 必须是非空字符串。');
  }
  if (toolName === '') {
    throw new MutationError(mutation, 'MCP 步骤的 mcp.toolName 必须是非空字符串。');
  }
  const rawArguments = record['arguments'];
  if (
    rawArguments !== undefined &&
    (typeof rawArguments !== 'object' || rawArguments === null || Array.isArray(rawArguments))
  ) {
    throw new MutationError(mutation, 'MCP 步骤的 mcp.arguments 必须是对象。');
  }
  const argumentsObject = (rawArguments ?? {}) as Record<string, unknown>;
  const noCacheRaw = record['noCache'];
  if (noCacheRaw !== undefined && typeof noCacheRaw !== 'boolean') {
    throw new MutationError(mutation, 'MCP 步骤的 mcp.noCache 必须是布尔值。');
  }
  return {
    serverId,
    toolName,
    arguments: { ...argumentsObject },
    ...(noCacheRaw === true ? { noCache: true } : {}),
  };
}

/**
 * Validate and normalise a `kind:'skill'` step's dynamic MCP mounts (Issue #93).
 *
 * A mount is `{ serverId, allowedTools? }`. The server id must be a non-empty string and, when
 * present, `allowedTools` must be a list of non-empty strings. Two mounts for the same server are
 * rejected (one mount per server) so a step can never declare the same server twice with
 * conflicting tool ranges.
 */
function normalizeMcpServerMounts(mutation: GraphMutation, value: unknown): McpServerMount[] {
  if (!Array.isArray(value)) {
    throw new MutationError(mutation, 'mcpServers 必须是数组。');
  }
  const seen = new Set<string>();
  const mounts: McpServerMount[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new MutationError(mutation, 'mcpServers 的每一项必须是对象（serverId / allowedTools）。');
    }
    const record = entry as Record<string, unknown>;
    const serverId = typeof record['serverId'] === 'string' ? record['serverId'].trim() : '';
    if (serverId === '') {
      throw new MutationError(mutation, 'mcpServers.serverId 必须是非空字符串。');
    }
    if (seen.has(serverId)) {
      throw new MutationError(mutation, `mcpServers 中服务器 "${serverId}" 重复挂载。`);
    }
    seen.add(serverId);
    const rawAllowed = record['allowedTools'];
    let allowedTools: string[] | undefined;
    if (rawAllowed !== undefined) {
      if (
        !Array.isArray(rawAllowed) ||
        rawAllowed.some((tool) => typeof tool !== 'string' || tool.trim() === '')
      ) {
        throw new MutationError(mutation, 'mcpServers.allowedTools 必须是非空字符串数组。');
      }
      allowedTools = rawAllowed.map((tool) => tool.trim());
    }
    mounts.push({ serverId, ...(allowedTools === undefined ? {} : { allowedTools }) });
  }
  return mounts;
}

/**
 * Reject MCP-related double-writes in `config`: the only canonical homes are the top-level
 * `StepNode.mcp` / `StepNode.mcpServers` / `StepNode.allowCache` fields.
 *
 * Issue #157: `itemExecutionMode` is likewise an execution-time switch stored only on the
 * top-level node field, never inside `config`.
 */
function rejectConfigMcp(mutation: GraphMutation, config: unknown): void {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return;
  if (Object.prototype.hasOwnProperty.call(config, 'mcp')) {
    throw new MutationError(
      mutation,
      'MCP 配置只能写在步骤顶层的 mcp 字段（StepNode.mcp），禁止写入 config.mcp。',
    );
  }
  if (Object.prototype.hasOwnProperty.call(config, 'mcpServers')) {
    throw new MutationError(
      mutation,
      'MCP 服务器挂载只能写在步骤顶层的 mcpServers 字段（StepNode.mcpServers），禁止写入 config.mcpServers。',
    );
  }
  if (Object.prototype.hasOwnProperty.call(config, 'allowCache')) {
    throw new MutationError(
      mutation,
      '缓存开关只能写在步骤顶层的 allowCache 字段（StepNode.allowCache），禁止写入 config.allowCache。',
    );
  }
  if (Object.prototype.hasOwnProperty.call(config, 'itemExecutionMode')) {
    throw new MutationError(
      mutation,
      '逐条执行节奏只能写在步骤顶层的 itemExecutionMode 字段（StepNode.itemExecutionMode），禁止写入 config.itemExecutionMode。',
    );
  }
}

/** Issue #157: validate the top-level per-item scheduling mode before storing it. */
function normalizeItemExecutionMode(
  mutation: GraphMutation,
  value: unknown,
): 'parallel' | 'serial' | undefined {
  if (value === undefined) return undefined;
  if (value !== 'parallel' && value !== 'serial') {
    throw new MutationError(mutation, 'itemExecutionMode 只能是 "parallel" 或 "serial"。');
  }
  return value;
}

function mutationContext(options: ApplyMutationsOptions): MutationContext {
  return {
    origin: options.origin ?? 'user',
    ...(options.modelIndex === undefined ? {} : { modelIndex: options.modelIndex }),
  };
}

function applyOne(
  mutation: GraphMutation,
  nodes: GraphNode[],
  edges: BipartiteEdge[],
  context: MutationContext,
): OneOutcome {
  switch (mutation.kind) {
    case 'addArtifact':
    case 'addStep': {
      const expected = mutation.kind === 'addArtifact' ? 'artifact' : 'step';
      if (mutation.node.nodeType !== expected) {
        throw new MutationError(mutation, `${mutation.kind} expects a ${expected} node`);
      }
      if (nodes.some((node) => node.id === mutation.node.id)) {
        throw new MutationError(mutation, `node "${mutation.node.id}" already exists`);
      }
      // A step may be born with its model bindings already chosen: a one-sentence build hands
      // the agent's picks straight into `addStep`. Without the same validation `updateStep` gets,
      // a new step would store a model that does not exist and a source of `undefined` (which the
      // drawer reads as "follow the default" while the runtime sees a pin).
      let node = mutation.node;
      if (node.nodeType === 'step') {
        // A brand-new node has no stored bindings, so nothing can be "locked" on it yet.
        const models = normalizedModels(
          mutation,
          node.id,
          undefined,
          node.models ?? null,
          context,
        );
        node = assignModels({ ...node }, models);
        // Issue #89: an MCP step's binding is canonical on the top-level `mcp` field.
        rejectConfigMcp(mutation, node.config);
        // Issue #157: reject an invalid scheduling mode on creation rather than storing it.
        normalizeItemExecutionMode(mutation, node.itemExecutionMode);
        if (node.kind === 'mcp') {
          // Issue #93: `mcp` (a single deterministic call) and `mcpServers` (dynamic skill
          // mounts) are semantically exclusive; reject a new mcp step that carries mounts.
          if (node.mcpServers !== undefined) {
            throw new MutationError(
              mutation,
              'kind 为 "mcp" 的步骤不能挂载 mcpServers（请改用单动作 mcp 绑定）。',
            );
          }
          const binding = normalizeMcpBinding(mutation, node.mcp);
          node = { ...node, mcp: binding, config: node.config ?? {} };
          const { skillRef: _droppedSkill, lightSpec: _droppedLight, ...rest } = node;
          node = rest;
        } else if (node.mcp !== undefined) {
          throw new MutationError(
            mutation,
            `step "${node.id}" 带有 mcp 绑定但 kind 不是 "mcp"`,
          );
        } else if (node.mcpServers !== undefined) {
          // Issue #93: dynamic server mounts belong to a `kind:'skill'` step and must pass the
          // same validation `updateStep` applies.
          if (node.kind !== 'skill') {
            throw new MutationError(
              mutation,
              '只有 kind 为 "skill" 的步骤才能挂载 mcpServers。',
            );
          }
          node = { ...node, mcpServers: normalizeMcpServerMounts(mutation, node.mcpServers) };
        }
      }
      return {
        nodes: [...nodes, node],
        edges,
        nodeChange: { type: 'add', node },
        versionBump: true,
      };
    }

    case 'removeNode': {
      const node = nodes.find((candidate) => candidate.id === mutation.nodeId);
      if (node === undefined) throw new MutationError(mutation, `node "${mutation.nodeId}" does not exist`);

      // Removing a node removes every edge that touched it. Leaving a dangling edge would
      // make the graph structurally invalid, and asking the caller to disconnect first
      // would turn one intent into an unbounded number of round trips.
      const dropped = edges.filter(
        (edge) => edge.source === mutation.nodeId || edge.target === mutation.nodeId,
      );
      return {
        nodes: nodes.filter((candidate) => candidate.id !== mutation.nodeId),
        edges: edges.filter(
          (edge) => edge.source !== mutation.nodeId && edge.target !== mutation.nodeId,
        ),
        nodeChange: { type: 'remove', node },
        ...(dropped[0] === undefined ? {} : { edgeChange: { type: 'remove', edge: dropped[0] } }),
        versionBump: true,
      };
    }

    case 'updateArtifactType': {
      const node = requireArtifact(nodes, mutation.nodeId, mutation);
      const after: ArtifactNode = {
        ...node,
        dataType: mutation.dataType,
        ...(mutation.label === undefined ? {} : { label: mutation.label }),
      };
      return {
        nodes: nodes.map((candidate) => (candidate.id === node.id ? after : candidate)),
        edges,
        nodeChange: { type: 'modify', before: node, after },
        versionBump: true,
      };
    }

    case 'updateStep': {
      const node = requireStep(nodes, mutation.nodeId, mutation);
      const patch = mutation.patch;
      let after: StepNode = { ...node };

      // Issue #93: `mcp` (a single deterministic call) and `mcpServers` (dynamic skill mounts)
      // are semantically exclusive; reject a patch that tries to set both at once.
      if (patch.mcp !== undefined && patch.mcpServers !== undefined) {
        throw new MutationError(
          mutation,
          'mcp 与 mcpServers 互斥，不能在同一次 updateStep 中同时提供。',
        );
      }

      if (patch.label !== undefined) after = { ...after, label: patch.label };
      if (patch.config !== undefined) {
        rejectConfigMcp(mutation, patch.config);
        after = { ...after, config: patch.config };
      }
      if (patch.inputs !== undefined) after = { ...after, inputs: patch.inputs };
      if (patch.outputs !== undefined) after = { ...after, outputs: patch.outputs };
      if (patch.executionTier !== undefined) {
        after = { ...after, executionTier: patch.executionTier };
      }

      if (patch.models !== undefined) {
        // Bindings are written only through this arm: the undo/redo stack replays the same
        // mutations, so a side channel would make a model change survive an undo.
        after = assignModels(
          after,
          normalizedModels(mutation, node.id, node.models, patch.models, context),
        );
      }

      if (patch.skillId !== undefined) {
        // Switching skill resets the variant: a private copy of the *old* skill's body
        // applied to the new skill's identity would claim to be a variant of something it
        // was never derived from.
        after = {
          ...after,
          kind: 'skill',
          skillRef: {
            skillId: patch.skillId,
            skillVersion: patch.skillVersion ?? '1.0.0',
          },
        };
      } else if (patch.variant !== undefined) {
        const base = after.skillRef;
        if (base === undefined) {
          throw new MutationError(mutation, `step "${node.id}" has no skill to derive a variant of`);
        }
        if (patch.variant === null) {
          // Dropping a variant returns the step to the public skill, so the ports it
          // inherited from the variant must go back to the skill's declaration too —
          // otherwise the step would keep a contract its source no longer has.
          const { variant: _dropped, ...withoutVariant } = base;
          after = { ...after, skillRef: withoutVariant };
        } else {
          after = { ...after, skillRef: { ...base, variant: patch.variant } };
        }
      }

      if (patch.lightPrompt !== undefined) {
        after = {
          ...after,
          kind: 'light',
          executionTier: 'fast',
          lightSpec: { mode: 'inline_prompt', prompt: patch.lightPrompt },
        };
        const { skillRef: _dropped, ...rest } = after;
        after = rest;
      }
      if (patch.transformOp !== undefined) {
        after = {
          ...after,
          kind: 'light',
          executionTier: 'fast',
          lightSpec: {
            mode: 'builtin_transform',
            transformOp: patch.transformOp,
            ...(patch.transformConfig === undefined ? {} : { transformConfig: patch.transformConfig }),
          },
        };
        const { skillRef: _dropped, ...rest } = after;
        after = rest;
      }

      if (patch.mcp !== undefined) {
        // Issue #89: a supplied binding converts the step to `kind: 'mcp'`. Its configuration
        // lives only on the top-level `mcp` field; skill/light definitions are dropped so the
        // runtime cannot mistake it for a skill step.
        const binding = normalizeMcpBinding(mutation, patch.mcp);
        after = { ...after, kind: 'mcp', executionTier: 'fast', mcp: binding };
        // Issue #93: a deterministic `mcp` step never keeps dynamic mounts, so drop any that
        // were carried over from a former skill step.
        const {
          skillRef: _droppedSkill,
          lightSpec: _droppedLight,
          mcpServers: _droppedMcpServers,
          ...rest
        } = after;
        after = rest;
      }

      if (patch.mcpServers !== undefined) {
        // Issue #93: dynamic server mounts belong to a `kind:'skill'` step and live only on the
        // top-level `mcpServers` field (never `config`). A deterministic `mcp` step rejects them
        // outright — the two modes are mutually exclusive.
        if (after.kind === 'mcp') {
          throw new MutationError(
            mutation,
            'kind 为 "mcp" 的步骤不能挂载 mcpServers（请改用单动作 mcp 绑定）。',
          );
        }
        const mounts = normalizeMcpServerMounts(mutation, patch.mcpServers);
        after = { ...after, mcpServers: mounts };
        // Defensive: an `mcpServers` write never coexists with an `mcp` binding.
        const { mcp: _droppedMcp, ...rest } = after;
        after = rest;
      }

      if (patch.allowCache !== undefined) {
        // Issue #93: an execution-time cache switch, stored on the top-level `allowCache` field.
        after = { ...after, allowCache: patch.allowCache };
      }

      if (patch.itemExecutionMode !== undefined) {
        // Issue #157: an execution-time scheduling switch, stored on the top-level field so
        // toggling it never invalidates the input hash or the step-definition fingerprint.
        after = {
          ...after,
          itemExecutionMode: normalizeItemExecutionMode(mutation, patch.itemExecutionMode),
        };
      }

      return {
        nodes: nodes.map((candidate) => (candidate.id === node.id ? after : candidate)),
        edges,
        nodeChange: { type: 'modify', before: node, after },
        versionBump: true,
      };
    }

    case 'forkSkillVariant': {
      const node = requireStep(nodes, mutation.nodeId, mutation);
      const base = node.skillRef;
      if (base === undefined) {
        throw new MutationError(mutation, `step "${node.id}" has no public skill to derive from`);
      }
      // Scripts are the variant's whole set (Issue #42): an omitted map inherits what the
      // previous variant carried, `{}` clears it, and a supplied map replaces it.
      const scripts = resolvedScripts(mutation.scripts ?? base.variant?.scripts);
      const variant: SkillVariantOverride = {
        baseSkillId: base.skillId,
        baseSkillVersion: base.skillVersion,
        // Deterministic per node: forking the same step twice replaces its variant rather
        // than accumulating unnamed copies, which is what makes an edit-then-undo land
        // back on exactly the previous body.
        variantId: `${node.id}-variant`,
        skillMarkdown: mutation.skillMarkdown,
        ...(scripts === undefined ? {} : { scripts }),
        inputs: mutation.inputs ?? base.variant?.inputs ?? node.inputs,
        outputs: mutation.outputs ?? base.variant?.outputs ?? node.outputs,
      };
      const after: StepNode = {
        ...node,
        skillRef: { ...base, variant },
        inputs: variant.inputs,
        outputs: variant.outputs,
      };
      return {
        nodes: nodes.map((candidate) => (candidate.id === node.id ? after : candidate)),
        edges,
        nodeChange: { type: 'modify', before: node, after },
        variant: { nodeId: node.id, variantId: variant.variantId, baseSkillId: variant.baseSkillId },
        versionBump: true,
      };
    }

    case 'promoteVariantToSkill':
    case 'exportLightToSkill': {
      const node = requireStep(nodes, mutation.nodeId, mutation);
      // The write itself belongs to the control plane: `packages/core` is pure and has no
      // filesystem. What happens here is the graph side — the node stops being a private
      // variant (or a light step) and starts pointing at the public skill.
      const after: StepNode = {
        ...node,
        kind: 'skill',
        skillRef: {
          skillId: mutation.targetSkillId,
          skillVersion: '1.0.0',
        },
      };
      const { lightSpec: _dropped, ...withoutLight } = after;
      const final: StepNode = node.kind === 'light' ? withoutLight : after;
      return {
        nodes: nodes.map((candidate) => (candidate.id === node.id ? final : candidate)),
        edges,
        nodeChange: { type: 'modify', before: node, after: final },
        promotedSkillId: mutation.targetSkillId,
        versionBump: true,
      };
    }

    case 'connect': {
      const request = mutation.edge;
      const source = nodes.find((node) => node.id === request.source);
      const target = nodes.find((node) => node.id === request.target);
      if (source === undefined) throw new MutationError(mutation, `node "${request.source}" does not exist`);
      if (target === undefined) throw new MutationError(mutation, `node "${request.target}" does not exist`);
      if (isArtifactNode(source) === isArtifactNode(target)) {
        throw new MutationError(
          mutation,
          `edges must run between an artifact and a step, not ${source.nodeType} -> ${target.nodeType}`,
        );
      }

      const id = request.id ?? defaultEdgeId(request.source, request.target, request.slot);
      if (edges.some((edge) => edge.id === id)) {
        throw new MutationError(mutation, `edge "${id}" already exists`);
      }

      const fanout = resolveConnectFanout(request, source, target);
      const edge: BipartiteEdge = {
        id,
        source: request.source,
        target: request.target,
        direction: isArtifactNode(source) ? 'artifact_to_step' : 'step_to_artifact',
        slot: request.slot,
        kind: request.kind ?? 'data',
        ...(request.condition === undefined ? {} : { condition: request.condition }),
        ...(request.maxIterations === undefined ? {} : { maxIterations: request.maxIterations }),
        // `whole` is the omitted default, so only an actual element fan-out is written; this
        // keeps every pre-stage-B edge byte-identical to what it was.
        ...(fanout === 'element' ? { fanout } : {}),
        ...(request.lineageInherit === true ? { lineageInherit: true } : {}),
      };
      return {
        nodes,
        edges: [...edges, edge],
        edgeChange: { type: 'add', edge },
        versionBump: true,
      };
    }

    case 'disconnect': {
      const edge = edges.find((candidate) => candidate.id === mutation.edgeId);
      if (edge === undefined) throw new MutationError(mutation, `edge "${mutation.edgeId}" does not exist`);
      return {
        nodes,
        edges: edges.filter((candidate) => candidate.id !== mutation.edgeId),
        edgeChange: { type: 'remove', edge },
        versionBump: true,
      };
    }

    case 'setApproval': {
      const node = nodes.find((candidate) => candidate.id === mutation.nodeId);
      if (node === undefined) throw new MutationError(mutation, `node "${mutation.nodeId}" does not exist`);
      if (!isArtifactNode(node)) {
        throw new MutationError(
          mutation,
          `approval is persisted on an artifact, but "${mutation.nodeId}" is a step`,
        );
      }
      const after: ArtifactNode = {
        ...node,
        requiresApproval: mutation.requiresApproval,
        ...(mutation.deliverable === undefined ? {} : { deliverable: mutation.deliverable }),
      };
      return {
        nodes: nodes.map((candidate) => (candidate.id === node.id ? after : candidate)),
        edges,
        nodeChange: { type: 'modify', before: node, after },
        versionBump: true,
      };
    }

    case 'setSourceInput': {
      const node = nodes.find((candidate) => candidate.id === mutation.nodeId);
      if (node === undefined) throw new MutationError(mutation, `node "${mutation.nodeId}" does not exist`);
      if (!isArtifactNode(node)) {
        throw new MutationError(
          mutation,
          `source input lives on an entry artifact, but "${mutation.nodeId}" is a step`,
        );
      }
      // Only an entry has an input to set. A mid-graph artifact's value comes from the step
      // that fills it, so accepting one here would create a second, silently ignored source
      // of truth for the same slot.
      if (edges.some((edge) => edge.target === node.id && edge.kind !== 'branch')) {
        throw new MutationError(
          mutation,
          `"${mutation.nodeId}" is not an entry: something already fills it`,
        );
      }
      const after: ArtifactNode = {
        ...node,
        sourceInput: mergeSourceInput(node.sourceInput, mutation),
      };
      return {
        nodes: nodes.map((candidate) => (candidate.id === node.id ? after : candidate)),
        edges,
        nodeChange: { type: 'modify', before: node, after },
        versionBump: true,
      };
    }

    case 'setBlackboard':
      // The blackboard is not a node and not an edge, so the graph is untouched; the flag
      // is what tells the caller the *draft* changed and its hash must be recomputed.
      return { nodes, edges, blackboardChanged: true };

    default: {
      // A caller can post any JSON. Without this branch an unknown kind fell through to
      // `undefined`, and the first property read on it surfaced as
      // "Cannot read properties of undefined (reading 'nodes')" — a server fault where the
      // truth is that the request named a mutation that does not exist.
      const unknown = mutation as { kind?: unknown };
      throw new MutationError(
        mutation,
        `unknown mutation kind ${JSON.stringify(unknown.kind)}`,
      );
    }
  }
}

/**
 * Merge a `setSourceInput` mutation into an entry's existing source input.
 *
 * The mutation is a *patch*, not a whole-object overwrite: a UI that edits just the text must
 * not silently wipe the attachments, and one that adds/removes a file must not wipe the text.
 * Rules, in order:
 *
 * - `value`, when present, replaces the text; the existing attachment list is kept.
 * - `attachments`, when present, is the new authoritative list (adds/removes are expressed as
 *   the full array by the caller); `value` is kept. An explicit list replaces the stored
 *   attachments outright — a legacy single `assetUri` is *not* folded back in, because that
 *   resurrected a file the operator had just deleted (sending `attachments: []` emptied the
 *   list, the fold re-added the old URI, and the first delete looked ignored).
 * - legacy `assetUri`, when present *without* `attachments`, is merged into the attachment list
 *   rather than overwriting it; a file with the same `assetUri` is replaced, not duplicated.
 *
 * Either way the two attachment shapes never coexist on the result: once anything touches the
 * files, the stored form is the modern `attachments` array and the deprecated `assetUri` is
 * dropped, so {@link sourceInputAttachments} cannot double-count a file.
 */
export function mergeSourceInput(
  existing: SourceInput | undefined,
  mutation: Extract<GraphMutation, { kind: 'setSourceInput' }>,
): SourceInput {
  const next: SourceInput = { ...(existing ?? {}) };

  if (mutation.value !== undefined) next.value = mutation.value;

  if (mutation.attachments !== undefined) {
    // An explicit list is authoritative: keep only what the caller sent (deduped by URI).
    const byUri = new Map<string, SourceAttachment>();
    for (const attachment of mutation.attachments) byUri.set(attachment.assetUri, attachment);
    next.attachments = [...byUri.values()];
    delete next.assetUri;
  } else if (mutation.assetUri !== undefined) {
    const base = sourceInputAttachments(existing);
    const byUri = new Map<string, SourceAttachment>();
    for (const attachment of base) byUri.set(attachment.assetUri, attachment);
    byUri.set(mutation.assetUri, { assetUri: mutation.assetUri });
    next.attachments = [...byUri.values()];
    delete next.assetUri;
  }

  return next;
}

function requireArtifact(
  nodes: readonly GraphNode[],
  nodeId: string,
  mutation: GraphMutation,
): ArtifactNode {
  const node = nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined) throw new MutationError(mutation, `node "${nodeId}" does not exist`);
  if (!isArtifactNode(node)) {
    throw new MutationError(mutation, `node "${nodeId}" is a step, not an artifact`);
  }
  return node;
}

function requireStep(
  nodes: readonly GraphNode[],
  nodeId: string,
  mutation: GraphMutation,
): StepNode {
  const node = nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined) throw new MutationError(mutation, `node "${nodeId}" does not exist`);
  if (!isStepNode(node)) {
    throw new MutationError(mutation, `node "${nodeId}" is an artifact, not a step`);
  }
  return node;
}

/**
 * The scripts map to store on a forked variant, cloned so the caller's object is never
 * shared with the graph. An empty map is stored as absence: for the hash, the serialised
 * draft and the diff, "no scripts" and "an empty script set" are the same thing.
 */
function resolvedScripts(
  scripts: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (scripts === undefined) return undefined;
  const names = Object.keys(scripts);
  if (names.length === 0) return undefined;
  const copy: Record<string, string> = {};
  for (const name of names) {
    const source = scripts[name];
    if (source !== undefined) copy[name] = source;
  }
  return copy;
}

/** Stable edge id, so the same connection drawn twice resolves to the same edge. */
export function defaultEdgeId(source: string, target: string, slot: string): string {
  return `e-${source}-${target}-${slot}`;
}

/**
 * Resolve a `connect`'s requested fan-out intent into the stored `fanout` (Issue #52 stage B).
 *
 * The UI/model only expresses *intent* (`fanout: 'element'` means "process each item"); the
 * actual element fan-out is only valid for a genuine `list -> single` wire, so anything else
 * is downgraded to `whole`. This keeps a mistaken intent from producing a structurally odd
 * edge rather than failing the whole batch.
 */
function resolveConnectFanout(
  request: Extract<GraphMutation, { kind: 'connect' }>['edge'],
  source: GraphNode,
  target: GraphNode,
): 'element' | 'whole' {
  if (request.fanout !== 'element') return 'whole';

  const cardinalityOf = (spec: DataTypeSpec | undefined): DataTypeSpec['cardinality'] | undefined =>
    spec?.cardinality;

  let sourceCardinality: DataTypeSpec['cardinality'] | undefined;
  let targetCardinality: DataTypeSpec['cardinality'] | undefined;
  if (isArtifactNode(source)) {
    sourceCardinality = cardinalityOf(source.dataType);
    const step = target as StepNode;
    targetCardinality = cardinalityOf(
      step.inputs.find((port) => port.slot === request.slot)?.dataType,
    );
  } else {
    const step = source as StepNode;
    sourceCardinality = cardinalityOf(
      step.outputs.find((port) => port.slot === request.slot)?.dataType,
    );
    targetCardinality = cardinalityOf((target as ArtifactNode).dataType);
  }

  return sourceCardinality === 'list' && targetCardinality === 'single' ? 'element' : 'whole';
}

function buildDiff(
  nodeChanges: readonly NodeChange[],
  edgeChanges: readonly EdgeChange[],
  variants: GraphDiff['variants'],
  promotedSkillIds: string[],
  blackboardChanged: boolean,
): GraphDiff {
  const addedNodes: GraphNode[] = [];
  const removedNodeIds: string[] = [];
  const modifiedNodes: GraphDiff['modifiedNodes'] = [];
  const addedEdges: BipartiteEdge[] = [];
  const removedEdgeIds: string[] = [];
  const modifiedEdges: GraphDiff['modifiedEdges'] = [];

  // A node added and then modified inside one batch must show up as "added", not as
  // "added plus modified": the operator sees the end state, and a double entry would
  // highlight the same card twice.
  const addedNodeIds = new Set<string>();
  for (const change of nodeChanges) {
    if (change.type === 'add') {
      addedNodes.push(change.node);
      addedNodeIds.add(change.node.id);
    }
  }
  for (const change of nodeChanges) {
    if (change.type === 'add') continue;
    if (change.type === 'remove') {
      removedNodeIds.push(change.node.id);
      continue;
    }
    if (addedNodeIds.has(change.after.id)) {
      const index = addedNodes.findIndex((node) => node.id === change.after.id);
      if (index >= 0) addedNodes[index] = change.after;
      continue;
    }
    modifiedNodes.push({ nodeId: change.after.id, before: change.before, after: change.after });
  }

  const addedEdgeIds = new Set<string>();
  for (const change of edgeChanges) {
    if (change.type === 'add') {
      addedEdges.push(change.edge);
      addedEdgeIds.add(change.edge.id);
    }
  }
  for (const change of edgeChanges) {
    if (change.type === 'add') continue;
    if (change.type === 'remove') {
      removedEdgeIds.push(change.edge.id);
      continue;
    }
    if (addedEdgeIds.has(change.before.id)) continue;
    modifiedEdges.push({ edgeId: change.before.id, before: change.before, after: change.after });
  }

  return {
    addedNodes,
    removedNodeIds,
    modifiedNodes,
    addedEdges,
    removedEdgeIds,
    modifiedEdges,
    variants,
    variantChanges: collectVariantChanges(nodeChanges),
    promotedSkillIds,
    blackboardChanged,
  };
}

/** The private variant a node carries, if any. */
function variantOfNode(node: GraphNode): SkillVariantOverride | undefined {
  return isStepNode(node) ? node.skillRef?.variant : undefined;
}

/**
 * Derive the file-level variant package changes from the recorded node changes.
 *
 * Done from `before`/`after` nodes rather than inside each mutation arm so every path that
 * writes a variant (fork, whole-object `updateStep`, dropping the variant) reports the same
 * file-level added/updated/removed set. `scripts` is diffed as a whole set, so a key that
 * disappeared is `removed`.
 */
function collectVariantChanges(nodeChanges: readonly NodeChange[]): VariantPackageChange[] {
  const changes: VariantPackageChange[] = [];
  for (const change of nodeChanges) {
    if (change.type === 'remove') continue;
    const before = change.type === 'modify' ? variantOfNode(change.before) : undefined;
    const afterNode = change.type === 'add' ? change.node : change.after;
    const after = variantOfNode(afterNode);
    if (before === undefined && after === undefined) continue;
    const packageDiff = diffSkillVariants(before, after);
    const scriptsChanged =
      packageDiff.scripts.added.length > 0 ||
      packageDiff.scripts.updated.length > 0 ||
      packageDiff.scripts.removed.length > 0;
    if (!packageDiff.skillMarkdownChanged && !scriptsChanged) continue;
    const variantId = after?.variantId ?? before?.variantId;
    if (variantId === undefined) continue;
    changes.push({ nodeId: afterNode.id, variantId, packageDiff });
  }
  return changes;
}

/** Whether a diff changes nothing an operator would need to look at. */
export function isEmptyDiff(diff: GraphDiff): boolean {
  return (
    diff.addedNodes.length === 0 &&
    diff.removedNodeIds.length === 0 &&
    diff.modifiedNodes.length === 0 &&
    diff.addedEdges.length === 0 &&
    diff.removedEdgeIds.length === 0 &&
    diff.modifiedEdges.length === 0 &&
    diff.variants.length === 0 &&
    (diff.variantChanges?.length ?? 0) === 0 &&
    diff.promotedSkillIds.length === 0 &&
    !diff.blackboardChanged
  );
}

/**
 * A fresh step node with sane defaults.
 *
 * Lives here rather than in the UI so the agent and the canvas create identical nodes:
 * a step the agent adds must be editable in the same drawer, with the same budget shape, as
 * one a human added.
 */
export function newStepNode(params: {
  id: string;
  label: string;
  skillId: string;
  skillVersion?: string;
  inputs?: PortSpec[];
  outputs?: PortSpec[];
  config?: Record<string, unknown>;
  executionTier?: StepNode['executionTier'];
}): StepNode {
  return {
    id: params.id,
    nodeType: 'step',
    label: params.label,
    kind: 'skill',
    executionTier: params.executionTier ?? 'agentic',
    skillRef: {
      skillId: params.skillId,
      skillVersion: params.skillVersion ?? '1.0.0',
    },
    inputs: params.inputs ?? [],
    outputs: params.outputs ?? [],
    config: params.config ?? {},
    budget: { ...DEFAULT_STEP_BUDGET },
  };
}

/** A fresh light step: the directory-free glue form. */
export function newLightStep(params: {
  id: string;
  label: string;
  prompt?: string;
  transformOp?: LightTransformOp;
  transformConfig?: Record<string, unknown>;
  inputs?: PortSpec[];
  outputs?: PortSpec[];
}): StepNode {
  const isPrompt = params.prompt !== undefined;
  return {
    id: params.id,
    nodeType: 'step',
    label: params.label,
    kind: 'light',
    // Both light forms run without a container, so both are `fast` by construction.
    executionTier: 'fast',
    lightSpec: isPrompt
      ? { mode: 'inline_prompt', prompt: params.prompt ?? '' }
      : {
          mode: 'builtin_transform',
          ...(params.transformOp === undefined ? {} : { transformOp: params.transformOp }),
          ...(params.transformConfig === undefined
            ? {}
            : { transformConfig: params.transformConfig }),
        },
    inputs: params.inputs ?? [],
    outputs: params.outputs ?? [],
    config: {},
    budget: { ...DEFAULT_STEP_BUDGET },
  };
}

/**
 * A fresh deterministic MCP step (Issue #89).
 *
 * The binding goes on the top-level `mcp` field only; `config` stays empty so no server URL or
 * command can leak into a prompt, and `executionTier` is `fast` because an MCP call consumes
 * zero model tokens.
 */
export function newMcpStep(params: {
  id: string;
  label: string;
  mcp: McpStepBinding;
  inputs?: PortSpec[];
  outputs?: PortSpec[];
}): StepNode {
  return {
    id: params.id,
    nodeType: 'step',
    label: params.label,
    kind: 'mcp',
    executionTier: 'fast',
    mcp: {
      serverId: params.mcp.serverId,
      toolName: params.mcp.toolName,
      arguments: { ...params.mcp.arguments },
      ...(params.mcp.noCache === true ? { noCache: true } : {}),
    },
    inputs: params.inputs ?? [],
    outputs: params.outputs ?? [],
    config: {},
    budget: { ...DEFAULT_STEP_BUDGET },
  };
}

/** A fresh artifact node. */
export function newArtifactNode(params: {
  id: string;
  label: string;
  media: ArtifactNode['dataType']['media'];
  cardinality?: ArtifactNode['dataType']['cardinality'];
  requiresApproval?: boolean;
  deliverable?: boolean;
  semanticTag?: string;
  requiredFields?: ArtifactNode['dataType']['requiredFields'];
}): ArtifactNode {
  return {
    id: params.id,
    nodeType: 'artifact',
    label: params.label,
    dataType: {
      media: params.media,
      cardinality: params.cardinality ?? 'single',
      ...(params.semanticTag === undefined ? {} : { semanticTag: params.semanticTag }),
      ...(params.requiredFields === undefined ? {} : { requiredFields: params.requiredFields }),
    },
    ...(params.requiresApproval === undefined ? {} : { requiresApproval: params.requiresApproval }),
    ...(params.deliverable === undefined ? {} : { deliverable: params.deliverable }),
  };
}
