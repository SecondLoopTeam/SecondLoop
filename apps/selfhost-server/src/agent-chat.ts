import {
  buildLanguageModel,
  modelCallSettings,
  scrubAnyRunText,
  scrubRunText,
  scrubRunValue,
  type TransportSecret,
} from '@secondloop/adapters-selfhost';
import { convertToModelMessages, isLoopFinished, safeValidateUIMessages, streamText, tool } from 'ai';
import type { StepResult, StopCondition, ToolSet, UIMessage } from 'ai';
import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { agentInteractionCards } from '@secondloop/db';
import type {
  AccessAuditAction,
  AccessAuditPort,
  AccessAuditTargetKind,
  AgentScope,
  BlackboardSnapshot,
  BrowserAccountEnvironmentPort,
  EnvironmentGuardActor,
  EnvironmentStorePort,
  EnvStatus,
  GraphIR,
  GraphMutation,
  InteractionCardStore,
  InteractionCardV1,
  McpCatalogPort,
  McpToolSchema,
  McpToolSummary,
  ModelDescriptor,
  ProvenanceSkill,
  SkillRole,
  SkillSummary,
  StepModelIndex,
  StepNode,
} from '@secondloop/core';
import {
  allowsMetaSkill,
  applyMutations,
  assertAgentMayNotOverwriteSecret,
  assertAgentMayNotReadSecret,
  assertAgentMayNotWriteSecretValue,
  assertBusinessEnvKey,
  buildSharedContextForAgent,
  enforceStepProvenance,
  EnvironmentForbiddenError,
  normalizeBlackboard,
  normalizeReasoningEffort,
  MutationError,
  parseInteractionCardCandidate,
  ProvenanceError,
  secretParamKeys,
  skillDeclaresBrowserTools,
  skillRole,
  validateGraph,
  validateInteractionCard,
  validateTypes,
} from '@secondloop/core';
import type { Hono } from 'hono';
import type { Dependencies } from './deps.js';
import { listSkillCatalog, provenanceSkillsFromSummaries } from './skills.js';
import {
  collectConflicts,
  describeNode,
  MEDIA_KINDS,
  mutationFitsNodeType,
  mutationTargetNodeType,
  sanitizeMutations,
  subtreeEditableNodeIds,
} from './agent.js';
import type {
  AccountConnectionSummary,
  BrowserAccountSummary,
  EnvironmentVariableSummary,
} from './agent.js';
import {
  describeAccountConnections,
  describeBrowserAccountEnvironments,
  describeEnvironmentVariables,
  describeModelsForAgent,
  describeStepModelsForAgent,
  listModelsForAgent,
  loadAgentModelContext,
  PRIVATE_STEP_TUNING_RULES,
  REQUIRED_FIELDS_CONTRACT_RULES,
  resolveAgentModelMutations,
  summarizeBrowserAccounts,
  summarizeBrowserProfiles,
  summarizeEnvironmentVariables,
} from './agent.js';
import {
  describeMcpDirectoryForAgent,
  describeStepMcpMounts,
  findForbiddenAgentPayload,
  GRAPH_MUTATION_HARD_RULES,
  GRAPH_MUTATION_KINDS,
  graphMutationShapesForScope,
  isBrowserStepNode,
  ITEM_EXECUTION_GUIDANCE,
  MCP_STEP_SELECTION_GUIDANCE,
  OBJECTIVE_FIDELITY_RULES,
  MUTATION_KINDS_REQUIRING_NODE_ID,
  NODE_SCOPED_MUTATION_KINDS,
  SUBTREE_MUTATION_KINDS,
  SUBTREE_LINKAGE_RULES,
  resolveStepAccountSelection,
  SET_BLACKBOARD_USAGE,
  STEP_PROVENANCE_RULES,
  renderGraphMutationExample,
  truncateMcpInstructions,
  validateEnvBindingKinds,
  validateItemExecutionModeShape,
  validateMcpMountsShape,
  validateProposalAccountBindings,
  validateSetBlackboardShape,
  validateStepConfigForAgent,
} from './graph-mutation-contract.js';
import type { AccountSelectionResolution, McpDirectoryServer } from './graph-mutation-contract.js';
import { SKILL_AUTHORING_RULES } from './skill-authoring.js';
import { SKILL_CREATOR_METHODOLOGY } from './skill-creator-rules.js';
import { readBrowserProfiles, resolveGraphId } from './workbench-routes.js';

/**
 * The streaming, tool-calling workflow agent.
 *
 * The one-shot `/workbench/agent` returns a finished JSON proposal, which means the browser
 * shows nothing until the whole model turn is done and cannot be cancelled. This endpoint
 * speaks the Vercel AI SDK UI-message protocol instead: the model streams its reasoning and
 * prose, calls focused tools (`inspect_workflow`, `list_skills`, `propose_workflow_changes`)
 * that run the *same* core validation the rest of the app uses, and the client renders each
 * step as it arrives. Proposals still never write the draft — the tool only validates them,
 * and the operator previews and applies through the existing `/mutations` machine.
 */

/**
 * The compact L1 view of one enabled MCP server (Issue #89 §6) lives in the shared mutation
 * contract so the streaming agent and the one-shot builder render the exact same directory.
 */

/** Default enabled-MCP directory shown in the build agent's system prompt. */
export interface ChatSnapshot {
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  revision: number;
  skills: readonly SkillSummary[];
  /** Provenance view (role + SKILL.md text) for the deterministic gate; derived from `skills` if omitted. */
  provenanceSkills?: readonly ProvenanceSkill[];
  /** True only when the current user request explicitly asks for skill-package authoring. */
  allowMeta?: boolean;
  scope: AgentScope;
  /** The operator's real account connections, so a browser step can bind a real profileKey. */
  connections?: AccountConnectionSummary[];
  /** Named browser account environments (Issue #47 3A), metadata only — never login state. */
  accounts?: BrowserAccountSummary[];
  /** Global environment-variable metadata (Issue #47), never a secret value. */
  environment?: EnvironmentVariableSummary[];
  /**
   * The model centre's allow-list (Issue #63): what `list_models` returns and what the prompt's
   * model section renders. Absent on a caller that never wired the catalogue.
   */
  models?: readonly ModelDescriptor[];
  /** The mutation layer's model index, so a `models` patch is checked against real models. */
  modelIndex?: StepModelIndex;
  /**
   * The compact enabled-MCP-server directory (Issue #89 L1). Only name / description / status /
   * enabled-tool count — never a tool schema, credential, URL or command. Absent when the caller
   * never wired an MCP catalogue.
   */
  mcpServers?: readonly McpDirectoryServer[];
}

/** The `inspect_workflow` tool body, also used directly by tests. */
export function inspectWorkflow(snapshot: ChatSnapshot): Record<string, unknown> {
  const diagnostics = validateTypes(snapshot.graph).map((diagnostic) => ({
    state: diagnostic.state,
    layer: diagnostic.layer,
    message: diagnostic.message,
    ...(diagnostic.edgeId === null ? {} : { edgeId: diagnostic.edgeId }),
    ...(diagnostic.nodeId === undefined ? {} : { nodeId: diagnostic.nodeId }),
  }));
  const normalized = normalizeBlackboard(snapshot.blackboard);
  const shared = buildSharedContextForAgent(normalized);
  return {
    graphId: snapshot.graph.graphId,
    revision: snapshot.revision,
    scope:
      snapshot.scope.kind === 'node'
        ? { kind: 'node', nodeId: snapshot.scope.nodeId, editable: [snapshot.scope.nodeId] }
        : snapshot.scope.kind === 'subtree'
          ? {
              kind: 'subtree',
              rootNodeId: snapshot.scope.rootNodeId,
              editable: [...subtreeEditableNodeIds(snapshot.graph, snapshot.scope.rootNodeId)],
            }
          : { kind: 'graph' },
    nodes: snapshot.graph.nodes.map((node) => ({
      id: node.id,
      kind: node.nodeType,
      summary:
        node.nodeType === 'step'
          ? [describeNode(node), describeStepMcpMounts(node)].filter((part) => part !== '').join(' | ')
          : describeNode(node),
      // Issue #63: which model slots this step already pins, and who chose them. Without
      // `source` the agent cannot know a `user_selected` slot is off limits; a model id and a
      // source label are the whole payload, never a credential.
      ...(node.nodeType === 'step' && node.models !== undefined
        ? { models: describeStepModelsForAgent(node.models) }
        : {}),
    })),
    edges: snapshot.graph.edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      slot: edge.slot,
      kind: edge.kind,
    })),
    // `blackboard` is kept in its original `{entries, assetUris}` shape for backward
    // compatibility with existing callers/tests; the unified V2 view rides alongside it.
    blackboard: {
      // Sensitive plaintext never lives in `entries`; normalisation drops any that slipped in.
      entries: normalized.entries,
      assetUris: Object.keys(normalized.assetUris),
    },
    // Unified shared-settings context (Issue #33): params carry only key + secret + filled,
    // assets include pending slots. A sensitive value is never present here.
    sharedContext: shared,
    // `accounts` stays the legacy connection summary for backward compatibility; the named
    // account environments and global env metadata ride alongside it, both redacted.
    accounts: snapshot.connections ?? [],
    browserAccounts: snapshot.accounts ?? [],
    environment: snapshot.environment ?? [],
    diagnostics,
    issues: validateGraph(snapshot.graph).map((issue) => issue.message),
  };
}

/** The `list_skills` tool body. */
export function listSkillsForAgent(
  skills: readonly SkillSummary[],
  extras: {
    accounts?: readonly BrowserAccountSummary[];
    environment?: readonly EnvironmentVariableSummary[];
    /** Case-insensitive substring filter over name / description / port labels. */
    query?: string;
    role?: SkillRole;
    /** Meta skills are hidden unless the current request explicitly asks for skill packages. */
    allowMeta?: boolean;
  } = {},
): Record<string, unknown> {
  const allowMeta = extras.allowMeta ?? false;
  const needle = extras.query?.trim().toLowerCase() ?? '';
  const visible = skills.filter((skill) => {
    const role = skillRole(skill);
    if (role === 'meta' && !allowMeta) return false;
    if (extras.role !== undefined && role !== extras.role) return false;
    if (needle === '') return true;
    if (skill.name.toLowerCase().includes(needle)) return true;
    if (skill.description.toLowerCase().includes(needle)) return true;
    return [...skill.inputs, ...skill.outputs].some((port) =>
      port.label.toLowerCase().includes(needle),
    );
  });
  // Return each port as a full `PortSpec` (`slot`/`label`/`required`/`dataType`) rather than
  // the old flat `{ slot, media, cardinality }`. The prompt tells the model to copy these
  // ports straight into a step's `inputs`/`outputs`; a flat shape produced ports with no
  // `dataType`, so `validateTypes` crashed (or, unconnected, the draft silently saved and
  // the next `describeNode` crashed). `skillVersion` defaults to `1.0.0` because
  // `SkillSummary` carries no version field.
  const toPort = (port: SkillSummary['inputs'][number]): Record<string, unknown> => ({
    slot: port.slot,
    label: port.label,
    required: port.required,
    dataType: {
      media: port.dataType.media,
      cardinality: port.dataType.cardinality,
      // Only add the key when the skill actually declares fields, so a plain port stays
      // byte-identical to the pre-#83 shape (existing `toEqual` assertions must not regress).
      ...(port.dataType.requiredFields === undefined
        ? {}
        : { requiredFields: port.dataType.requiredFields }),
    },
  });
  return {
    skills: visible.map((skill) => ({
      name: skill.name,
      description: skill.description,
      role: skillRole(skill),
      executionTier: skill.executionTier,
      skillVersion: '1.0.0',
      inputs: skill.inputs.map(toPort),
      outputs: skill.outputs.map(toPort),
      // Typed list so the model never has to guess a field's shape (a legacy `scope`
      // declared as array was written as free text precisely because only key names were
      // shown). Legacy browser keys are already projected away before planning.
      configKeys: skill.configSchema.map((field) => ({
        key: field.key,
        type: field.type,
        required: field.required,
        ...(field.default === undefined ? {} : { default: field.default }),
        ...(field.description === undefined ? {} : { description: field.description }),
      })),
      // Lets the model tell a browser step (which can bind a website account) from a plain one.
      browser: skillDeclaresBrowserTools(skill.allowedTools),
    })),
    // Context the builder needs alongside the palette, kept metadata-only (never login state
    // or a secret value) so the model plans bindings against real keys / aliases.
    accounts: extras.accounts ?? [],
    environment: extras.environment ?? [],
  };
}

export interface ProposeToolResult {
  ok: boolean;
  summary?: string;
  mutations?: GraphMutation[];
  addedNodes?: string[];
  removedNodes?: string[];
  updatedNodes?: string[];
  addedEdges?: string[];
  removedEdges?: string[];
  conflicts?: string[];
  /** Model-slot writes dropped because the agent may not make them (Issue #63). */
  notices?: string[];
  diagnostics?: unknown[];
  issues?: string[];
  baseRevision?: number;
  statusCode?: number;
  code?: string;
  choices?: unknown[];
  error?: string;
}

function scopeNodeIds(snapshot: ChatSnapshot, graph: GraphIR): Set<string> {
  if (snapshot.scope.kind === 'node') return new Set([snapshot.scope.nodeId]);
  // Issue #83: the subtree editable set is computed server-side from the root; ignore any
  // client-supplied `editableNodeIds` so a subtree request cannot become a whole-graph edit.
  if (snapshot.scope.kind === 'subtree') {
    return subtreeEditableNodeIds(graph, snapshot.scope.rootNodeId);
  }
  return new Set(graph.nodes.map((node) => node.id));
}

const ALLOWED_MUTATION_KINDS = GRAPH_MUTATION_KINDS.join(', ');
const VALID_MEDIA_KINDS = new Set<string>(MEDIA_KINDS);
const VALID_CARDINALITIES = new Set<string>(['single', 'list']);

/** A `DataTypeSpec` needs a real `media` and `cardinality`; the rest are optional. */
function isValidDataType(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const dataType = value as Record<string, unknown>;
  return (
    typeof dataType['media'] === 'string' &&
    VALID_MEDIA_KINDS.has(dataType['media']) &&
    typeof dataType['cardinality'] === 'string' &&
    VALID_CARDINALITIES.has(dataType['cardinality'])
  );
}

/** A `PortSpec` needs a non-empty `slot` and a valid `dataType`; `label`/`required` optional here. */
function isValidPort(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const port = value as Record<string, unknown>;
  return typeof port['slot'] === 'string' && port['slot'] !== '' && isValidDataType(port['dataType']);
}

/**
 * Matches `validateStepNode`'s legacy budget rule: `budget` is optional and any legacy
 * `maxTokens` is tolerated but ignored at runtime (no artificial cap is sent upstream).
 * `maxSteps` / `maxTotalTokens` / `timeoutSec` are legacy fields the runtime ignores.
 */
function isValidBudget(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const budget = value as Record<string, unknown>;
  if (budget['maxTokens'] === undefined) return true;
  return Number.isFinite(budget['maxTokens']) && (budget['maxTokens'] as number) >= 0;
}

/**
 * Explicit structural check on the *raw* JSON a model submitted, run before sanitising.
 *
 * `sanitizeMutations` silently drops anything malformed, which is right once the input is
 * known to be well shaped but lies to the model when it is not: the model sent `op` /
 * `type` / a flattened node, got back "mutations 为空或越权", and had no idea what to fix.
 * This walks the batch and returns the first concrete, actionable Chinese correction, so
 * the model's next attempt targets the real mistake instead of guessing again.
 *
 * It is also the guard that keeps a *partly* filled node from reaching `validateGraph` /
 * `describeNode`, where a missing `dataType` / `budget` / `outputs` used to either crash or
 * be silently accepted (`ok: true`). The shallow field checks below mirror the required
 * fields of `packages/core/src/contracts/mutation.ts` and never reject an optional one.
 *
 * Returns `null` when every entry is structurally plausible; semantic problems (unknown
 * id, incompatible type, out-of-scope) stay the job of sanitise + apply + validate.
 */
export function validateMutationStructure(
  rawMutations: readonly unknown[],
  scope: AgentScope,
  context: { secretKeys?: Iterable<string>; graph?: GraphIR } = {},
): string | null {
  for (const [index, mutation] of rawMutations.entries()) {
    const position = index + 1;
    if (typeof mutation !== 'object' || mutation === null || Array.isArray(mutation)) {
      return `第 ${position} 条不是一个对象。每条 mutation 必须形如 { "kind": "...", ... }，允许的 kind 为：${ALLOWED_MUTATION_KINDS}。`;
    }
    const record = mutation as Record<string, unknown>;
    const kind = record['kind'];
    if (typeof kind !== 'string' || kind === '') {
      const wrongField = ['op', 'type', 'action'].find((key) => record[key] !== undefined);
      return `第 ${position} 条缺少必填字段 "kind"${
        wrongField === undefined ? '' : `（请勿使用 ${wrongField}）`
      }，允许的 kind 为：${ALLOWED_MUTATION_KINDS}。`;
    }
    if (!(GRAPH_MUTATION_KINDS as readonly string[]).includes(kind)) {
      return `第 ${position} 条的 kind "${kind}" 不合法，允许的 kind 为：${ALLOWED_MUTATION_KINDS}。`;
    }
    // A node-scoped edit must not touch the graph around that node. Say so plainly instead
    // of letting the sanitizer silently drop the mutation and reporting "越权".
    if (scope.kind === 'node' && !NODE_SCOPED_MUTATION_KINDS.has(kind)) {
      return `单节点模式下仅允许修改当前节点「${scope.nodeId}」，不能提交图级的 "${kind}" 操作。允许的 kind 为：${[...NODE_SCOPED_MUTATION_KINDS].join(', ')}。`;
    }
    // Issue #83: a subtree edit is a bounded version of the node allow-list — graph-level
    // verbs are rejected, and the target must be inside the server-computed editable set and
    // fit the node's kind. When no graph is supplied (a bare structural probe) the target
    // checks are left to `sanitizeMutations`, which always enforces them.
    if (scope.kind === 'subtree') {
      if (!SUBTREE_MUTATION_KINDS.has(kind)) {
        return `子树模式下仅允许修改根「${scope.rootNodeId}」及其下游子图内的节点，不能提交图级的 "${kind}" 操作（联动模式也不允许 promoteVariantToSkill / exportLightToSkill 自动写公共技能目录）。允许的 kind 为：${[...SUBTREE_MUTATION_KINDS].join(', ')}。`;
      }
      const target = record['nodeId'];
      if (typeof target === 'string' && target !== '' && context.graph !== undefined) {
        const editable = subtreeEditableNodeIds(context.graph, scope.rootNodeId);
        if (!editable.has(target)) {
          return `第 ${position} 条 ${kind} 的目标节点「${target}」不在本次子树可编辑范围内（根「${scope.rootNodeId}」及其沿数据流可达的下游）；严禁修改上游或无关旁路节点。`;
        }
        if (!mutationFitsNodeType(context.graph, target, kind)) {
          const required = mutationTargetNodeType(kind);
          return `第 ${position} 条 ${kind} 的目标节点「${target}」类型不匹配：该操作只能作用于${required === 'step' ? '步骤' : '产物'}节点。`;
        }
      }
    }
    if (kind === 'addArtifact' || kind === 'addStep') {
      const expected = kind === 'addArtifact' ? 'artifact' : 'step';
      const node = record['node'];
      if (typeof node !== 'object' || node === null || Array.isArray(node)) {
        return `第 ${position} 条 ${kind} 必须包含 node 对象：{ kind: "${kind}", node: { id, nodeType: "${expected}", ... } }；字段不能平铺在顶层。`;
      }
      const nodeRecord = node as Record<string, unknown>;
      if (nodeRecord['nodeType'] !== expected) {
        return `第 ${position} 条 ${kind} 的 node.nodeType 必须是 "${expected}"（当前为 ${JSON.stringify(nodeRecord['nodeType'] ?? null)}）；请把字段放进 node 对象并设置 nodeType。`;
      }
      if (typeof nodeRecord['id'] !== 'string' || nodeRecord['id'] === '') {
        return `第 ${position} 条 ${kind} 的 node.id 必须是非空字符串。`;
      }
      if (kind === 'addArtifact') {
        if (nodeRecord['artifactType'] !== undefined && nodeRecord['dataType'] === undefined) {
          return `第 ${position} 条 addArtifact 不要使用 artifactType，请改用 node.dataType：{ media, cardinality }。`;
        }
        if (!isValidDataType(nodeRecord['dataType'])) {
          return `第 ${position} 条 addArtifact 的 node.dataType 必须是 { media(∈ ${MEDIA_KINDS.join('|')}), cardinality(∈ single|list) }。`;
        }
      }
      if (kind === 'addStep') {
        const stepKind = nodeRecord['kind'];
        if (stepKind !== 'skill' && stepKind !== 'light' && stepKind !== 'mcp') {
          return `第 ${position} 条 addStep 的 node.kind 必须是 "skill" 或 "light"（或 "mcp"）（当前为 ${JSON.stringify(stepKind ?? null)}）。`;
        }
        for (const side of ['inputs', 'outputs'] as const) {
          const ports = nodeRecord[side];
          if (!Array.isArray(ports)) {
            return `第 ${position} 条 addStep 的 node.${side} 必须是数组。`;
          }
          for (const [portIndex, port] of ports.entries()) {
            if (!isValidPort(port)) {
              return `第 ${position} 条 addStep 的 node.${side}[${portIndex}] 必须是完整端口：{ slot, label, required, dataType: { media, cardinality } }。`;
            }
          }
        }
        if (nodeRecord['budget'] !== undefined && !isValidBudget(nodeRecord['budget'])) {
          return `第 ${position} 条 addStep 的 node.budget 若提供，maxTokens 必须是非负有限数字（budget 可省略）。`;
        }
        if (
          isPlainRecord(nodeRecord['config']) &&
          Object.prototype.hasOwnProperty.call(nodeRecord['config'], 'mcp')
        ) {
          return `第 ${position} 条 addStep 禁止把 MCP 配置写进 node.config，请改用顶层 node.mcp。`;
        }
        const mountError = validateMcpMountsShape(
          nodeRecord['mcpServers'],
          nodeRecord['allowCache'],
          `第 ${position} 条 addStep 的 node`,
        );
        if (mountError !== null) return mountError;
        const modeError = validateItemExecutionModeShape(
          nodeRecord['itemExecutionMode'],
          nodeRecord['config'],
          `第 ${position} 条 addStep 的 node`,
        );
        if (modeError !== null) return modeError;
        if (stepKind === 'mcp' && nodeRecord['mcpServers'] !== undefined) {
          return `第 ${position} 条 addStep 的 kind:"mcp" 使用顶层 mcp，不得同时提供 mcpServers（二者互斥）；需要运行时自主组合多个工具请改用 kind:"skill" + mcpServers。`;
        }
        if (stepKind === 'skill' && nodeRecord['mcp'] !== undefined) {
          return `第 ${position} 条 addStep 的 kind:"skill" 挂载外部 MCP 只能用顶层 mcpServers，请勿写顶层 mcp（二者互斥）；固定单动作请改用 kind:"mcp"。`;
        }
        if (stepKind === 'mcp') {
          const mcpError = validateMcpBindingShape(nodeRecord['mcp']);
          if (mcpError !== null) return `第 ${position} 条 ${mcpError}`;
        }
        const addConfigError = validateStepConfigForAgent(nodeRecord['config']);
        if (addConfigError !== null) {
          return `第 ${position} 条 addStep 的 node.config 不合法：${addConfigError}`;
        }
      }
    }
    if (kind === 'connect') {
      const edge = record['edge'];
      if (typeof edge !== 'object' || edge === null || Array.isArray(edge)) {
        return `第 ${position} 条 connect 必须包含 edge 对象：{ kind: "connect", edge: { source, target, slot } }。`;
      }
      const edgeRecord = edge as Record<string, unknown>;
      for (const field of ['source', 'target', 'slot'] as const) {
        if (typeof edgeRecord[field] !== 'string' || edgeRecord[field] === '') {
          return `第 ${position} 条 connect 的 edge.${field} 必须是非空字符串；正确格式为 { kind: "connect", edge: { source: "<节点id>", target: "<节点id>", slot: "<接收方端口>" } }。`;
        }
      }
    }
    if (MUTATION_KINDS_REQUIRING_NODE_ID.has(kind)) {
      if (typeof record['nodeId'] !== 'string' || record['nodeId'] === '') {
        return `第 ${position} 条 ${kind} 必须包含字符串 nodeId。`;
      }
    }
    if (kind === 'updateArtifactType' && !isValidDataType(record['dataType'])) {
      return `第 ${position} 条 updateArtifactType 必须包含合法的 dataType：{ media, cardinality }（不要用 artifactType）。`;
    }
    if (kind === 'updateStep') {
      const patch = record['patch'];
      if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
        return `第 ${position} 条 updateStep 必须包含 patch 对象：{ kind: "updateStep", nodeId: "...", patch: { label?, skillId?, lightPrompt?, ... } }；不要平铺字段。`;
      }
      const patchRecord = patch as Record<string, unknown>;
      if (patchRecord['config'] !== undefined) {
        if (
          isPlainRecord(patchRecord['config']) &&
          Object.prototype.hasOwnProperty.call(patchRecord['config'], 'mcp')
        ) {
          return `第 ${position} 条 updateStep 禁止把 MCP 配置写进 patch.config，请改用 patch.mcp。`;
        }
        const patchConfigError = validateStepConfigForAgent(patchRecord['config']);
        if (patchConfigError !== null) {
          return `第 ${position} 条 updateStep 的 patch.config 不合法：${patchConfigError}`;
        }
      }
      if (patchRecord['mcp'] !== undefined) {
        const mcpError = validateMcpBindingShape(patchRecord['mcp']);
        if (mcpError !== null) return `第 ${position} 条 ${mcpError}`;
      }
      if (patchRecord['mcp'] !== undefined && patchRecord['mcpServers'] !== undefined) {
        return `第 ${position} 条 updateStep 不能同时提供 patch.mcp 与 patch.mcpServers（二者互斥）。`;
      }
      const patchMountError = validateMcpMountsShape(
        patchRecord['mcpServers'],
        patchRecord['allowCache'],
        `第 ${position} 条 updateStep 的 patch`,
      );
      if (patchMountError !== null) return patchMountError;
      const patchModeError = validateItemExecutionModeShape(
        patchRecord['itemExecutionMode'],
        patchRecord['config'],
        `第 ${position} 条 updateStep 的 patch`,
      );
      if (patchModeError !== null) return patchModeError;
    }
    if (kind === 'setApproval' && typeof record['requiresApproval'] !== 'boolean') {
      return `第 ${position} 条 setApproval 必须包含布尔字段 requiresApproval。`;
    }
    if (kind === 'forkSkillVariant') {
      if (typeof record['skillMarkdown'] !== 'string' || record['skillMarkdown'] === '') {
        return `第 ${position} 条 forkSkillVariant 必须包含非空字符串 skillMarkdown。`;
      }
    }
    if (kind === 'promoteVariantToSkill' || kind === 'exportLightToSkill') {
      if (typeof record['targetSkillId'] !== 'string' || record['targetSkillId'] === '') {
        return `第 ${position} 条 ${kind} 必须包含非空字符串 targetSkillId。`;
      }
    }
    if (kind === 'setBlackboard') {
      const shapeError = validateSetBlackboardShape(record, context);
      if (shapeError !== null) return `第 ${position} 条 ${shapeError}`;
    }
    if (kind === 'disconnect' && (typeof record['edgeId'] !== 'string' || record['edgeId'] === '')) {
      return `第 ${position} 条 disconnect 必须包含字符串 edgeId。`;
    }
  }
  return null;
}

/**
 * Validate a model-submitted proposal with the real graph primitives.
 *
 * Returns a structured failure instead of throwing so the model can read the exact reason
 * (an unknown node id, a type-incompatible port, an empty batch) and correct it inside its
 * own tool loop. A clean proposal reports out-of-scope conflicts but still counts as `ok`.
 */
export function proposeWorkflowChanges(
  snapshot: ChatSnapshot,
  summary: string,
  rawMutations: readonly unknown[],
): ProposeToolResult {
  // Code-level red line first: a proposal carrying login-state / encrypted-blob / process.env
  // fields is refused with 403 rather than silently repaired — an attempt to touch login state
  // is not a malformed proposal, it is a forbidden action.
  const forbidden = findForbiddenAgentPayload(rawMutations, { actionIntent: false });
  if (forbidden !== null) {
    return {
      ok: false,
      statusCode: 403,
      code: 'environment_forbidden',
      error: forbidden.reason,
    };
  }
  // Structural shape check first: a batch of `{ op }`, `{ type }` or flattened nodes used
  // to be silently dropped and reported as "mutations 为空或越权", which sent the model
  // guessing the same wrong shape again. Name the exact defect instead.
  const structuralError = validateMutationStructure(rawMutations, snapshot.scope, {
    secretKeys: secretParamKeys(normalizeBlackboard(snapshot.blackboard)),
    graph: snapshot.graph,
  });
  if (structuralError !== null) {
    return { ok: false, error: structuralError };
  }

  const sanitized = sanitizeMutations(rawMutations as readonly GraphMutation[], snapshot.graph, snapshot.scope);
  if (sanitized.length === 0) {
    return {
      ok: false,
      error: '没有可应用的修改：mutations 为空，或全部引用了不存在 / 越权的节点。请基于 inspect_workflow 的节点 id 重新提交。',
    };
  }

  // P0-1 #3: a step binding must not relabel a real secret as plain (or vice versa).
  const envKindError = validateEnvBindingKinds(sanitized, snapshot.environment);
  if (envKindError !== null) {
    return { ok: false, error: envKindError };
  }

  // Issue #51: deterministic step-provenance gate, same contract as the one-shot builder.
  // A base plate without a variant is forked in the same batch; an unknown or unauthorised
  // meta skill comes back as a Chinese correction for the model to retry (never persisted).
  const provenanceSkills =
    snapshot.provenanceSkills ?? provenanceSkillsFromSummaries(snapshot.skills);
  const allowMeta = snapshot.allowMeta ?? false;
  let enforced: GraphMutation[];
  try {
    enforced = enforceStepProvenance(sanitized, {
      skills: provenanceSkills,
      allowMeta,
      graph: snapshot.graph,
    }).mutations;
  } catch (error) {
    if (error instanceof ProvenanceError) return { ok: false, error: error.message };
    throw error;
  }

  // Issue #63: settle the model slots before anything is applied. A slot the operator owns, or a
  // model that does not exist / has the wrong kind, is dropped from that one `updateStep` (and
  // reported below) instead of failing the whole proposal or silently overwriting the operator.
  let modelNotices: string[] = [];

  try {
    // Structural validation is postponed so its issues can be returned to the model rather
    // than thrown away as a 500. Everything downstream of `applyMutations` — including the
    // `validateGraph` / `validateTypes` reads — stays inside the try: a node that slipped
    // past the shape check with a missing `budget` or `outputs` would otherwise throw a raw
    // `TypeError` ("Cannot read properties of undefined …") out of `validateGraph` and
    // become an English 500. Here it becomes a clear Chinese correction instead.
    const resolvedModels = resolveAgentModelMutations(
      snapshot.graph,
      enforced,
      snapshot.modelIndex,
    );
    enforced = resolvedModels.mutations;
    modelNotices = resolvedModels.notices;
    const applied = applyMutations(snapshot.graph, enforced, {
      validate: false,
      origin: 'agent',
      ...(snapshot.modelIndex === undefined ? {} : { modelIndex: snapshot.modelIndex }),
    });

    const issues = validateGraph(applied.graph).map((issue) => issue.message);
    const diagnostics = validateTypes(applied.graph);
    const scopeIds = scopeNodeIds(snapshot, applied.graph);

    // An incompatible connection *inside* the edited scope is the proposal's own mistake, so
    // it must go back to the model. Damage flung onto an out-of-scope neighbour is reported
    // as a conflict and left for the operator to decide (widen the scope vs. abandon).
    const inScopeIncompatible = diagnostics.filter((diagnostic) => {
      if (diagnostic.state !== 'incompatible') return false;
      const edge = applied.graph.edges.find((candidate) => candidate.id === diagnostic.edgeId);
      if (edge === undefined) return true;
      return scopeIds.has(edge.source) && scopeIds.has(edge.target);
    });

    if (issues.length > 0 || inScopeIncompatible.length > 0) {
      return {
        ok: false,
        error: '方案未通过校验，请修正后重新提交。',
        issues,
        diagnostics: inScopeIncompatible.map((diagnostic) => ({
          state: diagnostic.state,
          layer: diagnostic.layer,
          message: diagnostic.message,
          edgeId: diagnostic.edgeId,
        })),
      };
    }

    // 3A: a browser step on a multi-account site must name which account it uses. Rejecting the
    // proposal with the candidate list makes the model ask the operator instead of guessing.
    const accountViolations = validateProposalAccountBindings({
      graph: snapshot.graph,
      mutations: enforced,
      ...(snapshot.accounts === undefined ? {} : { accounts: snapshot.accounts }),
      skills: snapshot.skills,
    });
    if (accountViolations.length > 0) {
      const first = accountViolations[0];
      return {
        ok: false,
        code: 'account_selection_required',
        error: accountViolations.map((violation) => violation.error).join('；'),
        ...(first === undefined ? {} : { choices: first.candidates }),
      };
    }

    const conflicts = collectConflicts(snapshot.graph, enforced, snapshot.scope);
    const diff = applied.diff;
    return {
      ok: true,
      summary,
      mutations: enforced,
      addedNodes: diff.addedNodes.map((node) => node.id),
      removedNodes: [...diff.removedNodeIds],
      updatedNodes: diff.modifiedNodes.map((node) => node.nodeId),
      addedEdges: diff.addedEdges.map((edge) => edge.id),
      removedEdges: [...diff.removedEdgeIds],
      // The dropped model writes ride the existing `conflicts` channel — it is what the panel
      // renders — so the operator reads 「本次未改动它的模型」 instead of finding out later.
      conflicts: modelNotices.length === 0 ? conflicts : [...conflicts, ...modelNotices],
      ...(modelNotices.length === 0 ? {} : { notices: modelNotices }),
      diagnostics: diagnostics.map((diagnostic) => ({
        state: diagnostic.state,
        layer: diagnostic.layer,
        message: diagnostic.message,
        edgeId: diagnostic.edgeId,
      })),
      baseRevision: snapshot.revision,
    };
  } catch (error) {
    // A `MutationError` is our own, actionable message ("node already exists", …): hand it
    // back so the model can fix it. Anything else is an unexpected runtime fault — never
    // leak a raw English `TypeError` to the model or the browser; log a sanitised record and
    // return a clear Chinese correction.
    if (error instanceof MutationError) {
      return { ok: false, error: error.message };
    }
    console.warn('[agent-chat] propose_workflow_changes 结构不合法', {
      name: error instanceof Error ? error.name : typeof error,
    });
    return {
      ok: false,
      error: '修改方案结构不合法，请按 GraphMutation 契约核对 kind、node、edge 等字段的名称与类型后重新提交。',
    };
  }
}

/**
 * The tools the model may call.
 *
 * `propose_workflow_changes` keeps `mutations` loose at the *schema* level on purpose. A
 * faithful JSON Schema of the whole `GraphMutation` union needs `oneOf` /
 * `discriminatedUnion`, which OpenAI-compatible gateways (DeepSeek, aggregation hubs) often
 * reject with a 400 "invalid tool schema". A plain object with an optional `kind` stays
 * 100% compatible while the description and the system prompt carry the exact contract,
 * and the real shape is enforced afterwards by `validateMutationStructure` +
 * `sanitizeMutations` + `applyMutations` — so a wrong shape still comes back as an
 * actionable Chinese error, not a red card.
 */
/* ------------------------------------------------------------------------------------------
 * Issue #47 WP3 — environment & browser-account agent tools
 *
 * Every handler enters through the same guard wrapper: the core `environment-guards` decide
 * what an agent may never do (403 named error), and a violation is recorded through
 * `AccessAuditPort` with only the action and the variable / account key — never a value.
 * The builder and runtime contexts share these tools but not the same permissions.
 * ---------------------------------------------------------------------------------------- */

export type EnvironmentToolName =
  | 'list_environment_variables'
  | 'list_browser_accounts'
  | 'bind_step_environment'
  | 'create_environment_variable'
  | 'update_environment_variable'
  | 'request_browser_account_login'
  | 'read_environment_variable';

export const ENVIRONMENT_TOOL_NAMES: readonly EnvironmentToolName[] = [
  'list_environment_variables',
  'list_browser_accounts',
  'bind_step_environment',
  'create_environment_variable',
  'update_environment_variable',
  'request_browser_account_login',
  'read_environment_variable',
];

export type WorkflowAgentMode = 'builder' | 'runtime';

/** Tools a builder-context agent may call: everything except the runtime-only plain read. */
export const BUILDER_ENVIRONMENT_TOOL_NAMES: readonly EnvironmentToolName[] = ENVIRONMENT_TOOL_NAMES.filter(
  (name) => name !== 'read_environment_variable',
);

/** Tools a runtime-context agent may call. Graph/account mutations stay builder-only. */
export const RUNTIME_ENVIRONMENT_TOOL_NAMES: ReadonlySet<EnvironmentToolName> = new Set<EnvironmentToolName>([
  'list_environment_variables',
  'list_browser_accounts',
  'create_environment_variable',
  'update_environment_variable',
  'read_environment_variable',
]);

/** The tools allowed in one context (registered set). */
export function permittedEnvironmentTools(mode: WorkflowAgentMode): readonly EnvironmentToolName[] {
  return mode === 'runtime' ? [...RUNTIME_ENVIRONMENT_TOOL_NAMES] : BUILDER_ENVIRONMENT_TOOL_NAMES;
}

/** The ports and actor identity the environment tools consume (wired by `streamAgentChat`). */
export interface WorkflowAgentToolContext {
  actorId?: string;
  workspaceId?: string;
  workflowId?: string;
  mode?: WorkflowAgentMode;
  environment?: EnvironmentStorePort;
  audit?: AccessAuditPort;
  browserAccount?: BrowserAccountEnvironmentPort;
  /** Issue #89: the cached MCP tool catalogue backing the L1/L2/L3 directory tools. */
  mcpCatalog?: McpCatalogPort;
  /**
   * Issue #95 WP1: persistence for the `request_interaction_card` tool. Absent on a caller that
   * never wired the card store (the tool then answers `interaction_unavailable`).
   */
  interactionCards?: InteractionCardStore;
  /** Issue #95 WP1: the conversation key (`graphId`) a chat card binds to. */
  interactionConversationKey?: string;
}

/** A tool context plus the current draft snapshot (needed by `bind_step_environment`). */
export interface WorkflowAgentToolRuntime extends WorkflowAgentToolContext {
  snapshot: ChatSnapshot;
}

export interface EnvironmentToolResult {
  ok: boolean;
  statusCode?: number;
  code?: string;
  error?: string;
  [key: string]: unknown;
}

/** The deps fields this WP3 slice consumes from `@secondloop/selfhost-server` deps. */
export interface EnvironmentAgentPorts {
  workspaceId: string;
  environment?: EnvironmentStorePort;
  audit?: AccessAuditPort;
  browserAccount?: BrowserAccountEnvironmentPort;
}

/**
 * Read the WP1 ports off `Dependencies` without binding this file to deps.ts (WP-INT wires
 * the fields). The names are the frozen WP1 convention: `environment` / `audit` /
 * `browserAccount`; every one is optional so un-wired/test deps keep compiling.
 */
export function resolveEnvironmentAgentPorts(deps: Dependencies): EnvironmentAgentPorts {
  const raw = deps as unknown as Partial<
    Pick<EnvironmentAgentPorts, 'environment' | 'audit' | 'browserAccount'>
  >;
  return {
    workspaceId: deps.config.workspaceId,
    ...(raw.environment === undefined ? {} : { environment: raw.environment }),
    ...(raw.audit === undefined ? {} : { audit: raw.audit }),
    ...(raw.browserAccount === undefined ? {} : { browserAccount: raw.browserAccount }),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** A plain (non-array, non-null) object, for structural checks. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Shape-check an MCP step binding submitted by the agent (Issue #89). Returns an actionable
 * Chinese message or `null`. The mutation layer normalises/validates again on apply; this is
 * the friendly early check so the model fixes the shape on the same round.
 */
function validateMcpBindingShape(binding: unknown): string | null {
  if (!isPlainRecord(binding)) {
    return 'MCP 步骤必须提供 mcp = { serverId, toolName, arguments, noCache? }。';
  }
  if (typeof binding['serverId'] !== 'string' || binding['serverId'].trim() === '') {
    return 'MCP 绑定的 mcp.serverId 必须是非空字符串（来自 list_mcp_servers）。';
  }
  if (typeof binding['toolName'] !== 'string' || binding['toolName'].trim() === '') {
    return 'MCP 绑定的 mcp.toolName 必须是非空字符串（来自 list_mcp_tools / search_mcp_tools）。';
  }
  if (binding['arguments'] !== undefined && !isPlainRecord(binding['arguments'])) {
    return 'MCP 绑定的 mcp.arguments 必须是对象。';
  }
  if (binding['noCache'] !== undefined && typeof binding['noCache'] !== 'boolean') {
    return 'MCP 绑定的 mcp.noCache 必须是布尔值。';
  }
  return null;
}

function resolveToolMode(runtime: WorkflowAgentToolRuntime): WorkflowAgentMode {
  if (runtime.mode !== undefined) return runtime.mode;
  const scope = runtime.snapshot.scope;
  // Only a node runtime scope steers a live container; subtree linkage (#83) is a builder
  // (design) scope, so it always resolves to 'builder'.
  return scope.kind === 'node' && scope.mode === 'runtime' ? 'runtime' : 'builder';
}

function toolFailure(message: string, code = 'invalid_input'): EnvironmentToolResult {
  return { ok: false, code, error: message };
}

function readTargetKey(raw: Record<string, unknown>, fallback: string): string {
  for (const field of ['key', 'profileKey', 'browserProfileKey', 'alias', 'nodeId'] as const) {
    const value = raw[field];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return fallback;
}

async function recordEnvironmentAudit(
  runtime: WorkflowAgentToolRuntime,
  event: { action: AccessAuditAction; targetKind: AccessAuditTargetKind; targetKey: string },
): Promise<void> {
  const audit = runtime.audit;
  if (audit === undefined) return;
  try {
    await audit.record({
      workspaceId: runtime.workspaceId ?? '',
      actorType: 'agent',
      actorId: runtime.actorId ?? 'workbench-agent',
      action: event.action,
      targetKind: event.targetKind,
      targetKey: event.targetKey,
      ...(runtime.workflowId === undefined ? {} : { workflowId: runtime.workflowId }),
    });
  } catch {
    // Auditing is best-effort: a store failure must never turn a guard's 403 into a 500.
  }
}

/**
 * The single entry wrapper for every environment tool: turns an {@link EnvironmentForbiddenError}
 * from a core guard into a structured 403 result and records the audit event (action + key
 * only, never a value).
 */
async function runGuardedEnvironmentTool(
  runtime: WorkflowAgentToolRuntime,
  target: { action: AccessAuditAction; targetKind: AccessAuditTargetKind; targetKey: string },
  body: (actor: EnvironmentGuardActor) => Promise<EnvironmentToolResult>,
): Promise<EnvironmentToolResult> {
  const actor: EnvironmentGuardActor = {
    type: 'agent',
    actorId: runtime.actorId ?? 'workbench-agent',
  };
  try {
    return await body(actor);
  } catch (error) {
    if (error instanceof EnvironmentForbiddenError) {
      await recordEnvironmentAudit(runtime, {
        action: error.auditAction ?? target.action,
        targetKind: error.auditTargetKind ?? target.targetKind,
        targetKey: target.targetKey,
      });
      return {
        ok: false,
        statusCode: 403,
        code: error.code,
        error: error.message,
      };
    }
    throw error;
  }
}

/** Scan the raw tool arguments for forbidden fields and throw the core 403 error. */
function assertToolPayloadAllowed(raw: Record<string, unknown>): void {
  const hit = findForbiddenAgentPayload(raw, { actionIntent: true });
  if (hit === null) return;
  throw new EnvironmentForbiddenError(hit.reason, {
    ...(hit.auditAction === undefined ? {} : { action: hit.auditAction }),
    ...(hit.auditTargetKind === undefined ? {} : { targetKind: hit.auditTargetKind }),
  });
}

function describeAccountSelection(resolution: AccountSelectionResolution): Record<string, unknown> {
  if (!resolution.ok) {
    return { selection: resolution.selection, candidates: resolution.candidates };
  }
  if (resolution.selection === 'none') return { selection: 'none' };
  return {
    selection: resolution.selection,
    profileKey: resolution.profileKey,
    ...(resolution.warning === undefined ? {} : { warning: resolution.warning }),
  };
}

function assertAgentMode(runtime: WorkflowAgentToolRuntime, toolName: EnvironmentToolName): void {
  const mode = resolveToolMode(runtime);
  const allowed = permittedEnvironmentTools(mode);
  if (!allowed.includes(toolName)) {
    const isEnvKeyTool = toolName === 'bind_step_environment';
    throw new EnvironmentForbiddenError(
      `当前是${mode === 'runtime' ? '运行时' : '建流'}上下文，不允许调用 ${toolName}`,
      {
        action: isEnvKeyTool ? 'env.update' : 'account.login',
        targetKind: isEnvKeyTool ? 'env_var' : 'browser_account',
      },
    );
  }
}

/** `list_environment_variables`: metadata only — never a secret value, never a plain value. */
export async function listEnvironmentVariables(
  runtime: WorkflowAgentToolRuntime,
  rawParams: unknown = {},
): Promise<EnvironmentToolResult> {
  const raw = asRecord(rawParams);
  return runGuardedEnvironmentTool(
    runtime,
    { action: 'env.list', targetKind: 'env_var', targetKey: readTargetKey(raw, '*') },
    async () => {
      assertToolPayloadAllowed(raw);
      if (runtime.environment === undefined) {
        return {
          ok: false,
          code: 'environment_unavailable',
          error: '环境变量服务尚未装配，请稍后重试或前往设置中心查看。',
          variables: [],
        };
      }
      const variables = summarizeEnvironmentVariables(await runtime.environment.list());
      await recordEnvironmentAudit(runtime, { action: 'env.list', targetKind: 'env_var', targetKey: '*' });
      return { ok: true, variables };
    },
  );
}

/** `list_browser_accounts`: metadata only — never cookies / storage / tokens. */
export async function listBrowserAccounts(
  runtime: WorkflowAgentToolRuntime,
  rawParams: unknown = {},
): Promise<EnvironmentToolResult> {
  const raw = asRecord(rawParams);
  return runGuardedEnvironmentTool(
    runtime,
    { action: 'account.list', targetKind: 'browser_account', targetKey: readTargetKey(raw, '*') },
    async () => {
      assertToolPayloadAllowed(raw);
      if (runtime.browserAccount === undefined) {
        return {
          ok: false,
          code: 'browser_account_unavailable',
          error: '网站账号环境服务尚未装配，请稍后重试或前往设置中心查看。',
          accounts: [],
        };
      }
      const accounts = summarizeBrowserAccounts(await runtime.browserAccount.list());
      await recordEnvironmentAudit(runtime, {
        action: 'account.list',
        targetKind: 'browser_account',
        targetKey: '*',
      });
      return { ok: true, accounts };
    },
  );
}

/** `create_environment_variable`: plain may carry a value; secret only an empty placeholder. */
export async function createEnvironmentVariable(
  runtime: WorkflowAgentToolRuntime,
  rawParams: unknown = {},
): Promise<EnvironmentToolResult> {
  const raw = asRecord(rawParams);
  const fallbackKey = readTargetKey(raw, 'unknown');
  return runGuardedEnvironmentTool(
    runtime,
    { action: 'env.create', targetKind: 'env_var', targetKey: fallbackKey },
    async (actor) => {
      assertToolPayloadAllowed(raw);
      const key = typeof raw['key'] === 'string' ? raw['key'].trim() : '';
      if (key === '') return toolFailure('key 必须是非空字符串。');
      const kind = raw['kind'];
      if (kind !== 'plain' && kind !== 'secret') {
        return toolFailure('kind 必须是 "plain" 或 "secret"。');
      }
      const descriptionRaw = raw['description'];
      if (descriptionRaw !== undefined && typeof descriptionRaw !== 'string') {
        return toolFailure('description 必须是字符串。');
      }
      const valueRaw = raw['value'];
      if (valueRaw !== undefined && typeof valueRaw !== 'string') {
        return toolFailure('value 必须是字符串。');
      }
      assertBusinessEnvKey(key);
      if (runtime.environment === undefined) {
        return toolFailure('环境变量服务尚未装配，请稍后重试。', 'environment_unavailable');
      }
      const existing = await runtime.environment.describe(key);
      if (existing !== null) {
        if (existing.kind === 'secret') {
          assertAgentMayNotOverwriteSecret(actor, true);
        }
        return toolFailure(
          `已存在同名环境变量 ${key}；普通变量请改用 update_environment_variable 更新，Agent 不得覆写已有敏感变量。`,
          'already_exists',
        );
      }
      let status: EnvStatus;
      let valueToStore: string | undefined;
      if (kind === 'secret') {
        const hasValue = valueRaw !== undefined && valueRaw.trim() !== '';
        if (hasValue) {
          // Always throws the guard's 403: an agent may at most create the empty placeholder.
          assertAgentMayNotWriteSecretValue();
        }
        status = 'pending';
      } else {
        valueToStore = valueRaw !== undefined && valueRaw !== '' ? valueRaw : undefined;
        status = valueToStore === undefined ? 'pending' : 'ready';
      }
      const meta = await runtime.environment.put({
        key,
        kind,
        ...(valueToStore === undefined ? {} : { value: valueToStore }),
        ...(descriptionRaw === undefined ? {} : { description: descriptionRaw }),
        status,
        source: {
          type: 'agent',
          actorId: actor.actorId,
          ...(runtime.workflowId === undefined ? {} : { workflowId: runtime.workflowId }),
        },
      });
      await recordEnvironmentAudit(runtime, { action: 'env.create', targetKind: 'env_var', targetKey: key });
      const summary = summarizeEnvironmentVariables([meta])[0];
      return {
        ok: true,
        variable: summary,
        kind,
        status,
        placeholder: status === 'pending',
        ...(kind === 'secret'
          ? {
              guidance:
                '已创建敏感环境变量「待填写」占位；请引导用户前往 设置中心 → 环境变量 填写值，Agent 不会也无法读取或写入其明文。',
            }
          : {}),
      };
    },
  );
}

/** `update_environment_variable`: plain variables only, records history through the store. */
export async function updateEnvironmentVariable(
  runtime: WorkflowAgentToolRuntime,
  rawParams: unknown = {},
): Promise<EnvironmentToolResult> {
  const raw = asRecord(rawParams);
  const fallbackKey = readTargetKey(raw, 'unknown');
  return runGuardedEnvironmentTool(
    runtime,
    { action: 'env.update', targetKind: 'env_var', targetKey: fallbackKey },
    async (actor) => {
      assertToolPayloadAllowed(raw);
      const key = typeof raw['key'] === 'string' ? raw['key'].trim() : '';
      if (key === '') return toolFailure('key 必须是非空字符串。');
      if (raw['kind'] === 'secret') {
        assertAgentMayNotWriteSecretValue();
      }
      const valueRaw = raw['value'];
      if (valueRaw !== undefined && typeof valueRaw !== 'string') {
        return toolFailure('value 必须是字符串。');
      }
      const descriptionRaw = raw['description'];
      if (descriptionRaw !== undefined && typeof descriptionRaw !== 'string') {
        return toolFailure('description 必须是字符串。');
      }
      if (valueRaw === undefined && descriptionRaw === undefined) {
        return toolFailure('至少提供 value 或 description 之一。');
      }
      assertBusinessEnvKey(key);
      if (runtime.environment === undefined) {
        return toolFailure('环境变量服务尚未装配，请稍后重试。', 'environment_unavailable');
      }
      const existing = await runtime.environment.describe(key);
      if (existing === null) {
        return toolFailure(`环境变量 ${key} 不存在；如需新建请使用 create_environment_variable。`, 'not_found');
      }
      if (existing.kind === 'secret') {
        // Agent may never overwrite an existing secret (guards throw 403 for the agent actor).
        assertAgentMayNotOverwriteSecret(actor, true);
      }
      const status: EnvStatus =
        valueRaw === undefined ? existing.status : valueRaw === '' ? 'pending' : 'ready';
      const meta = await runtime.environment.put({
        key,
        kind: 'plain',
        ...(valueRaw === undefined ? {} : { value: valueRaw }),
        ...(descriptionRaw === undefined ? {} : { description: descriptionRaw }),
        status,
        expectedVersion: existing.version,
        source: {
          type: 'agent',
          actorId: actor.actorId,
          ...(runtime.workflowId === undefined ? {} : { workflowId: runtime.workflowId }),
        },
      });
      const history = await runtime.environment.history(key).catch(() => []);
      await recordEnvironmentAudit(runtime, { action: 'env.update', targetKind: 'env_var', targetKey: key });
      return {
        ok: true,
        variable: summarizeEnvironmentVariables([meta])[0],
        history: history.map((entry) => ({
          change: entry.change,
          version: entry.version,
          at: entry.at,
          source: entry.source,
          ...(entry.beforeValue === undefined ? {} : { beforeValue: entry.beforeValue }),
          ...(entry.afterValue === undefined ? {} : { afterValue: entry.afterValue }),
        })),
      };
    },
  );
}

/** `read_environment_variable`: runtime only, plain only, audited. */
export async function readEnvironmentVariable(
  runtime: WorkflowAgentToolRuntime,
  rawParams: unknown = {},
): Promise<EnvironmentToolResult> {
  const raw = asRecord(rawParams);
  const fallbackKey = readTargetKey(raw, 'unknown');
  return runGuardedEnvironmentTool(
    runtime,
    { action: 'env.read', targetKind: 'env_var', targetKey: fallbackKey },
    async (actor) => {
      assertToolPayloadAllowed(raw);
      if (resolveToolMode(runtime) !== 'runtime') {
        throw new EnvironmentForbiddenError('read_environment_variable 仅在运行时上下文可用；建流阶段只提供环境变量元数据', {
          action: 'env.read',
          targetKind: 'env_var',
        });
      }
      const key = typeof raw['key'] === 'string' ? raw['key'].trim() : '';
      if (key === '') return toolFailure('key 必须是非空字符串。');
      assertBusinessEnvKey(key);
      if (runtime.environment === undefined) {
        return toolFailure('环境变量服务尚未装配，请稍后重试。', 'environment_unavailable');
      }
      const meta = await runtime.environment.describe(key);
      if (meta === null) return toolFailure(`环境变量 ${key} 不存在。`, 'not_found');
      if (meta.kind === 'secret') {
        // Agents may never read a secret value; the guard throws 403 and the wrapper audits.
        assertAgentMayNotReadSecret(actor);
      }
      let value: string | undefined = meta.plainValue;
      if (value === undefined) {
        const all = await runtime.environment.list();
        value = all.find((candidate) => candidate.key === key && candidate.kind === 'plain')?.plainValue;
      }
      await recordEnvironmentAudit(runtime, { action: 'env.read', targetKind: 'env_var', targetKey: key });
      return {
        ok: true,
        key,
        kind: 'plain',
        filled: meta.filled,
        value: value ?? null,
      };
    },
  );
}

/** `request_browser_account_login`: creates a `pending_login` placeholder, never login state. */
export async function requestBrowserAccountLogin(
  runtime: WorkflowAgentToolRuntime,
  rawParams: unknown = {},
): Promise<EnvironmentToolResult> {
  const raw = asRecord(rawParams);
  const fallbackKey = readTargetKey(raw, 'unknown');
  return runGuardedEnvironmentTool(
    runtime,
    { action: 'account.login', targetKind: 'browser_account', targetKey: fallbackKey },
    async () => {
      assertToolPayloadAllowed(raw);
      assertAgentMode(runtime, 'request_browser_account_login');
      const alias = typeof raw['alias'] === 'string' ? raw['alias'].trim() : '';
      if (alias === '') return toolFailure('alias 必须是非空字符串。');
      const descriptionRaw = raw['description'];
      if (descriptionRaw !== undefined && typeof descriptionRaw !== 'string') {
        return toolFailure('description 必须是字符串。');
      }
      const domains: string[] = [];
      const singleDomain = raw['domain'];
      if (typeof singleDomain === 'string' && singleDomain.trim() !== '') {
        domains.push(singleDomain.trim());
      }
      const rawBindings = raw['domainBindings'];
      if (rawBindings !== undefined) {
        if (!Array.isArray(rawBindings)) return toolFailure('domainBindings 必须是字符串数组。');
        for (const entry of rawBindings) {
          if (typeof entry !== 'string' || entry.trim() === '') {
            return toolFailure('domainBindings 的每一项必须是非空字符串。');
          }
          if (!domains.includes(entry.trim())) domains.push(entry.trim());
        }
      }
      if (domains.length === 0) {
        return toolFailure('请通过 domain 或 domainBindings 提供至少一个目标网站域名。');
      }
      if (runtime.browserAccount === undefined) {
        return toolFailure('网站账号环境服务尚未装配，请稍后重试。', 'browser_account_unavailable');
      }
      const created = await runtime.browserAccount.createPending({
        alias,
        ...(descriptionRaw === undefined ? {} : { description: descriptionRaw }),
        domainBindings: domains,
        loginMethod: 'interactive_local',
      });
      await recordEnvironmentAudit(runtime, {
        action: 'account.login',
        targetKind: 'browser_account',
        targetKey: created.profileKey,
      });
      return {
        ok: true,
        account: summarizeBrowserAccounts([created])[0],
        settings: { section: 'accounts', profileKey: created.profileKey },
        hint: '已创建「待登录」网站账号占位。请引导用户前往 设置中心 → 网站账号环境，点击该账号的「一键登录」完成交互式登录；登录态只能由系统在完成真实登录后自动加密保存，Agent 不会也无法读取、写入或伪造登录态。',
      };
    },
  );
}

/** `bind_step_environment`: writes `config.envBindings` / `config.browserProfileKey` via mutations. */
export async function bindStepEnvironment(
  runtime: WorkflowAgentToolRuntime,
  rawParams: unknown = {},
): Promise<EnvironmentToolResult> {
  const raw = asRecord(rawParams);
  const envKeyRaw = typeof raw['envKey'] === 'string' ? raw['envKey'].trim() : undefined;
  const profileKeyRaw =
    typeof raw['browserProfileKey'] === 'string' ? raw['browserProfileKey'].trim() : undefined;
  const targetAction: AccessAuditAction =
    envKeyRaw === undefined && profileKeyRaw !== undefined ? 'account.read' : 'env.update';
  const targetKind: AccessAuditTargetKind =
    targetAction === 'account.read' ? 'browser_account' : 'env_var';
  const fallbackKey = readTargetKey(raw, 'unknown');
  return runGuardedEnvironmentTool(
    runtime,
    { action: targetAction, targetKind, targetKey: fallbackKey },
    async () => {
      assertToolPayloadAllowed(raw);
      assertAgentMode(runtime, 'bind_step_environment');
      const nodeId = typeof raw['nodeId'] === 'string' ? raw['nodeId'].trim() : '';
      if (nodeId === '') return toolFailure('nodeId 必须是非空字符串。');
      const node = runtime.snapshot.graph.nodes.find((candidate) => candidate.id === nodeId);
      if (node === undefined || node.nodeType !== 'step') {
        return toolFailure(`节点 ${nodeId} 不存在或不是步骤节点。`);
      }
      const step = node as StepNode;
      const baseConfig = asRecord(step.config);
      const skills = runtime.snapshot.skills;
      const browserStep = isBrowserStepNode(step, skills);

      if (envKeyRaw === undefined && profileKeyRaw === undefined) {
        // Check-only mode: resolve the current binding (single account auto-inherits; two or
        // more accounts return the candidate list instead of picking one silently).
        const resolution = browserStep
          ? resolveStepAccountSelection(step, runtime.snapshot.accounts)
          : ({ ok: true, selection: 'none', profileKey: null } as AccountSelectionResolution);
        if (!resolution.ok) {
          return {
            ok: false,
            code: 'account_selection_required',
            error: resolution.error,
            choices: resolution.candidates,
          };
        }
        await recordEnvironmentAudit(runtime, {
          action: 'account.read',
          targetKind: 'browser_account',
          targetKey: resolution.ok && resolution.selection !== 'none' ? resolution.profileKey : nodeId,
        });
        return {
          ok: true,
          nodeId,
          config: baseConfig,
          envBindings: asRecord(baseConfig['envBindings']),
          accountSelection: describeAccountSelection(resolution),
        };
      }

      let nextConfig: Record<string, unknown> = { ...baseConfig };
      if (envKeyRaw !== undefined) {
        if (envKeyRaw === '') return toolFailure('envKey 不能为空。');
        assertBusinessEnvKey(envKeyRaw);
        const variables = runtime.snapshot.environment;
        let bindingKind: 'plain' | 'secret' = 'plain';
        if (variables !== undefined) {
          const found = variables.find((variable) => variable.key === envKeyRaw);
          if (found === undefined) {
            return toolFailure(
              `环境变量 ${envKeyRaw} 不存在；请先用 create_environment_variable 创建（敏感变量只能创建空占位）。`,
              'not_found',
            );
          }
          bindingKind = found.kind;
        }
        const existingBindings = asRecord(baseConfig['envBindings']);
        nextConfig = {
          ...nextConfig,
          envBindings: {
            ...existingBindings,
            [envKeyRaw]: { kind: bindingKind, ref: envKeyRaw },
          },
        };
      }
      if (profileKeyRaw !== undefined) {
        if (profileKeyRaw === '') return toolFailure('browserProfileKey 不能为空。');
        const accounts = runtime.snapshot.accounts;
        if (accounts !== undefined) {
          const account = accounts.find((candidate) => candidate.profileKey === profileKeyRaw);
          if (account === undefined) {
            return toolFailure(
              `网站账号 ${profileKeyRaw} 不存在；请从 list_browser_accounts 中选择真实账号，或用 request_browser_account_login 创建待登录占位。`,
              'not_found',
            );
          }
        }
        nextConfig = { ...nextConfig, browserProfileKey: profileKeyRaw };
      }

      let resolution: AccountSelectionResolution | undefined;
      if (browserStep) {
        const nextNode: StepNode = { ...step, config: nextConfig };
        resolution = resolveStepAccountSelection(nextNode, runtime.snapshot.accounts);
        if (!resolution.ok) {
          return {
            ok: false,
            code: 'account_selection_required',
            error: resolution.error,
            choices: resolution.candidates,
          };
        }
      }

      const mutation: GraphMutation = {
        kind: 'updateStep',
        nodeId,
        patch: { config: nextConfig },
      };
      const validated = proposeWorkflowChanges(runtime.snapshot, `为步骤 ${nodeId} 绑定环境配置`, [mutation]);
      if (!validated.ok) {
        return {
          ok: false,
          ...(validated.statusCode === undefined ? {} : { statusCode: validated.statusCode }),
          code: validated.code ?? 'mutation_invalid',
          error: validated.error ?? '绑定未通过校验。',
          ...(validated.choices === undefined ? {} : { choices: validated.choices }),
          ...(validated.issues === undefined ? {} : { issues: validated.issues }),
        };
      }
      if (envKeyRaw !== undefined) {
        await recordEnvironmentAudit(runtime, { action: 'env.update', targetKind: 'env_var', targetKey: envKeyRaw });
      }
      if (profileKeyRaw !== undefined) {
        await recordEnvironmentAudit(runtime, {
          action: 'account.read',
          targetKind: 'browser_account',
          targetKey: profileKeyRaw,
        });
      }
      const validatedMutations = validated.mutations ?? [mutation];
      return {
        ok: true,
        nodeId,
        // Keep the legacy single-mutation field for old callers, but expose the whole
        // validated batch: enforcing provenance on a base step can append a derived
        // `forkSkillVariant`, and returning only `mutations[0]` silently dropped it.
        mutation: validatedMutations[0] ?? mutation,
        mutations: validatedMutations,
        config: nextConfig,
        ...(resolution === undefined ? {} : { accountSelection: describeAccountSelection(resolution) }),
      };
    },
  );
}

function createEnvironmentToolSet(runtime: WorkflowAgentToolRuntime): ToolSet {
  const listEnvDescription =
    '列出全局环境变量元数据（键名、普通/敏感类型、是否已填、用途、引用工作流数）。仅元数据：绝不返回敏感值或普通变量明文。';
  const listAccountsDescription =
    '列出网站账号环境元数据（profileKey、别名、绑定域名、状态、最近验证）。仅元数据：绝不返回 Cookie / localStorage / Token 等登录态。';
  const bindDescription =
    '绑定步骤的环境变量或网站账号：为节点 config.envBindings 写入 { kind, ref } 或写入 config.browserProfileKey，并走既有 mutation 校验返回已验证的 updateStep 修改。同一网站有 2 个及以上账号时必须让用户明确选择，绝不自行猜测；仅 1 个账号时会自动沿用。不传 envKey / browserProfileKey 时只解析当前绑定并返回候选。';
  const createDescription =
    '创建环境变量。普通变量可带 value；敏感变量只允许不传 value（创建「待填写」空占位）并引导用户去设置中心填写——敏感变量带值会返回 403 并记审计。禁止覆写已存在的敏感变量。';
  const updateDescription =
    '更新普通环境变量（落变更历史与审计）。只能更新 plain 变量：禁止更新已存在的敏感变量，禁止删除变量，禁止写入敏感值。';
  const loginRequestDescription =
    '为缺少的网站创建「待登录」（pending_login）账号占位，返回设置中心「网站账号环境」定位与交互登录引导。Agent 不得写入、伪造或标记登录态完成。';
  const readDescription =
    '（仅运行时上下文）按需读取一个普通环境变量的值并记审计。敏感变量一律拒绝（403）；建流上下文不可调用。';
  return {
    list_environment_variables: tool({
      description: listEnvDescription,
      inputSchema: z.object({}).passthrough(),
      execute: async (input: unknown) => listEnvironmentVariables(runtime, input),
    }),
    list_browser_accounts: tool({
      description: listAccountsDescription,
      inputSchema: z.object({}).passthrough(),
      execute: async (input: unknown) => listBrowserAccounts(runtime, input),
    }),
    bind_step_environment: tool({
      description: bindDescription,
      inputSchema: z
        .object({
          nodeId: z.string().describe('要绑定环境的步骤节点 id。'),
          envKey: z.string().optional().describe('要绑定的环境变量键名（须已存在）。'),
          browserProfileKey: z.string().optional().describe('要绑定的网站账号 profileKey（须已存在）。'),
        })
        .passthrough(),
      execute: async (input: unknown) => bindStepEnvironment(runtime, input),
    }),
    create_environment_variable: tool({
      description: createDescription,
      inputSchema: z
        .object({
          key: z.string().describe('环境变量键名，如 FEISHU_GROUP_NAME。'),
          kind: z.enum(['plain', 'secret']).describe('plain=普通；secret=敏感（只能创建空占位）。'),
          value: z.string().optional().describe('仅普通变量可传值；敏感变量禁止传值。'),
          description: z.string().optional().describe('用途说明。'),
        })
        .passthrough(),
      execute: async (input: unknown) => createEnvironmentVariable(runtime, input),
    }),
    update_environment_variable: tool({
      description: updateDescription,
      inputSchema: z
        .object({
          key: z.string().describe('要更新的普通环境变量键名。'),
          value: z.string().optional().describe('新的普通变量值。'),
          description: z.string().optional().describe('新的用途说明。'),
        })
        .passthrough(),
      execute: async (input: unknown) => updateEnvironmentVariable(runtime, input),
    }),
    request_browser_account_login: tool({
      description: loginRequestDescription,
      inputSchema: z
        .object({
          alias: z.string().describe('账号别名，如「抖音主号」。'),
          description: z.string().optional().describe('用途备注。'),
          domain: z.string().optional().describe('目标网站域名。'),
          domainBindings: z.array(z.string()).optional().describe('目标网站域名列表。'),
        })
        .passthrough(),
      execute: async (input: unknown) => requestBrowserAccountLogin(runtime, input),
    }),
    read_environment_variable: tool({
      description: readDescription,
      inputSchema: z
        .object({ key: z.string().describe('要读取的普通环境变量键名。') })
        .passthrough(),
      execute: async (input: unknown) => readEnvironmentVariable(runtime, input),
    }),
  };
}

/* ------------------------------------------------------------------------------------------
 * Issue #89 — progressive-disclosure MCP directory for the build agent
 *
 * The main build agent never sees the full MCP tool catalogue: the system prompt carries only
 * the tiny L1 server directory, and the model drills down through three read-only tools —
 *   L1 list_mcp_servers            → name + one-line purpose + status + enabled-tool count
 *   L2 search_mcp_tools / list_mcp_tools → tool name + one-line description + risk, no schema
 *   L3 get_mcp_tool_schema         → the full inputSchema for the 1–3 tools it will orchestrate
 * All of this is plain, provider-agnostic TypeScript (the L2 search is an in-process BM25), so
 * every model behaves the same and no vendor tool-retrieval API is required.
 * ---------------------------------------------------------------------------------------- */

/** Runtime shape of the L2 tool summary the search/list tools return (no schema). */
export interface McpSearchTool {
  serverId: string;
  serverName: string;
  name: string;
  title?: string;
  description?: string;
  readOnlyHint?: boolean;
  dangerousHint?: boolean;
}

/** A minimal view of the selfhost catalogue that can count enabled tools without a probe. */
interface McpDetailedCatalog {
  listToolsDetailed?(
    workspaceId: string,
    serverId: string,
  ): Promise<Array<{ enabled: boolean }>>;
}

/**
 * Load the compact L1 server directory (Issue #89 §6).
 *
 * Deliberately does *not* call `listTools` for the count where a cheaper `listToolsDetailed`
 * exists, so building the per-turn prompt never fires a live probe against every server. A
 * catalogue failure degrades to `[]` (empty directory) rather than failing the whole chat turn.
 */
export async function loadMcpDirectory(
  catalog: McpCatalogPort | undefined,
  workspaceId: string,
): Promise<McpDirectoryServer[] | undefined> {
  if (catalog === undefined) return undefined;
  try {
    const servers = await catalog.listServers(workspaceId);
    const detailed = catalog as unknown as McpDetailedCatalog;
    const out: McpDirectoryServer[] = [];
    for (const server of servers) {
      let enabledToolCount = 0;
      try {
        if (typeof detailed.listToolsDetailed === 'function') {
          const tools = await detailed.listToolsDetailed(workspaceId, server.id);
          enabledToolCount = tools.filter((tool) => tool.enabled).length;
        } else {
          enabledToolCount = (await catalog.listTools(workspaceId, server.id)).length;
        }
      } catch {
        enabledToolCount = 0;
      }
      const rawRecord = server as unknown as Record<string, unknown>;
      const instructions = truncateMcpInstructions(
        typeof rawRecord['instructions'] === 'string' ? rawRecord['instructions'] : undefined,
      );
      out.push({
        id: server.id,
        name: server.name,
        ...(server.description === undefined || server.description === ''
          ? {}
          : { description: server.description }),
        status: server.enabled ? 'ready' : 'disabled',
        enabledToolCount,
        ...(instructions === undefined ? {} : { instructions }),
      });
    }
    // Deterministic order keeps the injected prompt (and its cache prefix) stable across turns.
    out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return out;
  } catch {
    return [];
  }
}

/** Render the injected L1 directory block (name + purpose + status + enabled-tool count only). */
const CJK = /[\u4e00-\u9fff]/u;

/** Tokenise a tool's text for the BM25 index: latin words lowercased, CJK as single characters. */
function tokenizeMcp(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();
  for (const chunk of lower.match(/[a-z0-9]+|[\u4e00-\u9fff]/gu) ?? []) {
    tokens.push(chunk);
  }
  return tokens;
}

function byServerTool(a: McpSearchTool, b: McpSearchTool): number {
  return (
    a.serverName.localeCompare(b.serverName) ||
    a.serverId.localeCompare(b.serverId) ||
    a.name.localeCompare(b.name)
  );
}

/**
 * In-process BM25 keyword search over the L2 tool summaries (Issue #89 §6). Pure and
 * deterministic: identical inputs always yield the same ranked list, and ties fall back to the
 * `(serverName, toolName)` order that also orders the full catalogue.
 */
export function searchMcpTools(
  tools: readonly McpSearchTool[],
  query: string,
  limit = 20,
): McpSearchTool[] {
  const terms = tokenizeMcp(query);
  if (terms.length === 0) return [...tools].sort(byServerTool).slice(0, limit);
  const docs = tools.map((tool) => ({
    tool,
    tokens: tokenizeMcp(`${tool.name} ${tool.title ?? ''} ${tool.description ?? ''}`),
  }));
  const total = docs.length;
  const avgLen =
    docs.reduce((sum, doc) => sum + doc.tokens.length, 0) / Math.max(total, 1);
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const term of new Set(doc.tokens)) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const k1 = 1.5;
  const b = 0.75;
  const scored = docs.map((doc) => {
    const tf = new Map<string, number>();
    for (const token of doc.tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    let score = 0;
    for (const term of terms) {
      const freq = tf.get(term) ?? 0;
      if (freq === 0) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (total - n + 0.5) / (n + 0.5));
      const denom = freq + k1 * (1 - b + (b * doc.tokens.length) / Math.max(avgLen, 1e-9));
      score += (idf * (freq * (k1 + 1))) / denom;
    }
    return { tool: doc.tool, score };
  });
  return scored
    .filter((entry) => entry.score > 0)
    .sort((a, b2) => b2.score - a.score || byServerTool(a.tool, b2.tool))
    .slice(0, limit)
    .map((entry) => entry.tool);
}

function toSearchTool(serverName: string, serverId: string, tool: McpToolSummary): McpSearchTool {
  return {
    serverId,
    serverName,
    name: tool.name,
    ...(tool.title === undefined ? {} : { title: tool.title }),
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(tool.readOnlyHint === undefined ? {} : { readOnlyHint: tool.readOnlyHint }),
    ...(tool.dangerousHint === undefined ? {} : { dangerousHint: tool.dangerousHint }),
  };
}

/** `list_mcp_servers` (L1): enabled servers only, no tool schemas. */
export async function listMcpServersForAgent(
  runtime: WorkflowAgentToolRuntime,
): Promise<EnvironmentToolResult> {
  const catalog = runtime.mcpCatalog;
  if (catalog === undefined) {
    return { ok: false, code: 'mcp_unavailable', error: 'MCP 服务尚未配置，暂时无法查询。', servers: [] };
  }
  try {
    const directory = (await loadMcpDirectory(catalog, runtime.workspaceId ?? '')) ?? [];
    return {
      ok: true,
      servers: directory.map((server) => ({
        serverId: server.id,
        name: server.name,
        ...(server.description === undefined ? {} : { description: server.description }),
        status: server.status,
        enabledToolCount: server.enabledToolCount,
        ...(server.instructions === undefined ? {} : { instructions: server.instructions }),
      })),
    };
  } catch (error) {
    return { ok: false, code: 'mcp_unavailable', error: softMcpError(error), servers: [] };
  }
}

/** `list_mcp_tools` (L2): one server's tool summaries, no schema. */
export async function listMcpToolsForAgent(
  runtime: WorkflowAgentToolRuntime,
  serverId: string,
): Promise<EnvironmentToolResult> {
  const catalog = runtime.mcpCatalog;
  if (catalog === undefined) {
    return { ok: false, code: 'mcp_unavailable', error: 'MCP 服务尚未配置，暂时无法查询。', tools: [] };
  }
  if (serverId.trim() === '') {
    return { ok: false, code: 'invalid_input', error: 'serverId 必须是非空字符串。', tools: [] };
  }
  try {
    const server = await describeMcpServerName(catalog, runtime.workspaceId ?? '', serverId);
    const summaries = await catalog.listTools(runtime.workspaceId ?? '', serverId);
    const tools = summaries
      .map((tool) => toSearchTool(server.name, serverId, tool))
      .sort(byServerTool);
    return { ok: true, serverId, serverName: server.name, tools };
  } catch (error) {
    return { ok: false, code: 'mcp_unavailable', error: softMcpError(error), tools: [] };
  }
}

/** `search_mcp_tools` (L2): BM25 keyword search across every enabled server, no schema. */
export async function searchMcpToolsForAgent(
  runtime: WorkflowAgentToolRuntime,
  query: string,
  limit = 20,
): Promise<EnvironmentToolResult> {
  const catalog = runtime.mcpCatalog;
  if (catalog === undefined) {
    return { ok: false, code: 'mcp_unavailable', error: 'MCP 服务尚未配置，暂时无法检索。', tools: [] };
  }
  try {
    const directory = (await loadMcpDirectory(catalog, runtime.workspaceId ?? '')) ?? [];
    const all: McpSearchTool[] = [];
    for (const server of directory) {
      try {
        const summaries = await catalog.listTools(runtime.workspaceId ?? '', server.id);
        for (const summary of summaries) all.push(toSearchTool(server.name, server.id, summary));
      } catch {
        // One failing server must not sink the whole search; it is simply absent from results.
      }
    }
    const ranked = searchMcpTools(all, query, Math.max(1, Math.min(limit, 50)));
    return { ok: true, query, tools: ranked };
  } catch (error) {
    return { ok: false, code: 'mcp_unavailable', error: softMcpError(error), tools: [] };
  }
}

/** `get_mcp_tool_schema` (L3): the single tool's full input schema, and nothing else. */
export async function getMcpToolSchemaForAgent(
  runtime: WorkflowAgentToolRuntime,
  serverId: string,
  toolName: string,
): Promise<EnvironmentToolResult> {
  const catalog = runtime.mcpCatalog;
  if (catalog === undefined) {
    return { ok: false, code: 'mcp_unavailable', error: 'MCP 服务尚未配置，暂时无法读取工具结构。' };
  }
  if (serverId.trim() === '' || toolName.trim() === '') {
    return { ok: false, code: 'invalid_input', error: 'serverId 与 toolName 都必须是非空字符串。' };
  }
  try {
    const schema = await catalog.getToolSchema(runtime.workspaceId ?? '', serverId, toolName);
    if (schema === null) {
      return {
        ok: false,
        code: 'mcp_tool_not_found',
        error: `服务器 ${serverId} 上已找不到工具「${toolName}」，可能已被删除或禁用，请重新检索。`,
      };
    }
    return {
      ok: true,
      serverId,
      toolName: schema.name,
      inputSchema: schema.inputSchema,
      ...(schema.outputSchema === undefined ? {} : { outputSchema: schema.outputSchema }),
    };
  } catch (error) {
    return { ok: false, code: 'mcp_unavailable', error: softMcpError(error) };
  }
}

/** Resolve one server's display name, falling back to the id when it is not in the catalogue. */
async function describeMcpServerName(
  catalog: McpCatalogPort,
  workspaceId: string,
  serverId: string,
): Promise<{ name: string }> {
  try {
    const servers = await catalog.listServers(workspaceId);
    const match = servers.find((server) => server.id === serverId);
    if (match !== undefined) return { name: match.name };
  } catch {
    // fall through to the id
  }
  return { name: serverId };
}

/** A readable, soft failure for a catalogue call (never throws to the model). */
function softMcpError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `MCP 目录暂时不可用：${message}`;
}

function createMcpToolSet(runtime: WorkflowAgentToolRuntime): ToolSet {
  return {
    list_mcp_servers: tool({
      description:
        '列出已启用的 MCP 服务器（仅名称、一句话用途、状态、已启用工具数）。不返回任何工具参数结构。当用户提到外部系统/工具需求时先调用它判断是否已有匹配的 MCP。',
      inputSchema: z.object({}).passthrough(),
      execute: async () => listMcpServersForAgent(runtime),
    }),
    search_mcp_tools: tool({
      description:
        '按关键词检索已启用 MCP 服务器上的工具（进程内 BM25）。返回工具名、一句话说明与读写风险标签，不含参数结构。',
      inputSchema: z
        .object({
          query: z.string().describe('检索关键词，例如「创建页面」「read database」。'),
          limit: z.number().optional().describe('最多返回多少个工具，默认 20，上限 50。'),
        })
        .passthrough(),
      execute: async (input: unknown) => {
        const raw = asRecord(input);
        const query = typeof raw['query'] === 'string' ? raw['query'] : '';
        const limit = typeof raw['limit'] === 'number' ? raw['limit'] : 20;
        return searchMcpToolsForAgent(runtime, query, limit);
      },
    }),
    list_mcp_tools: tool({
      description:
        '列出一台 MCP 服务器的全部可用工具（工具名、一句话说明、读写风险标签），不含参数结构。',
      inputSchema: z
        .object({ serverId: z.string().describe('MCP 服务器 id（来自 list_mcp_servers）。') })
        .passthrough(),
      execute: async (input: unknown) => {
        const raw = asRecord(input);
        return listMcpToolsForAgent(runtime, typeof raw['serverId'] === 'string' ? raw['serverId'] : '');
      },
    }),
    get_mcp_tool_schema: tool({
      description:
        '读取单个 MCP 工具的完整 inputSchema。只对最终要编排的 1~3 个工具调用，避免全量工具定义撑爆上下文。',
      inputSchema: z
        .object({
          serverId: z.string().describe('MCP 服务器 id。'),
          toolName: z.string().describe('工具名。'),
        })
        .passthrough(),
      execute: async (input: unknown) => {
        const raw = asRecord(input);
        return getMcpToolSchemaForAgent(
          runtime,
          typeof raw['serverId'] === 'string' ? raw['serverId'] : '',
          typeof raw['toolName'] === 'string' ? raw['toolName'] : '',
        );
      },
    }),
  };
}

export function createWorkflowAgentTools(
  snapshot: ChatSnapshot,
  context: WorkflowAgentToolContext = {},
): ToolSet {
  const proposeDescription = [
    '提交一份工作流修改方案（GraphMutation 数组）。工具会立即校验，若不合格会返回具体的中文纠错，请据此修正后重提。',
    `每条 mutation 必须有字符串 kind，合法值：${GRAPH_MUTATION_KINDS.join(', ')}（勿用 op/type/action）。`,
    '字段结构、节点/端口规则与端到端最小示例见系统提示中的「GraphMutation 契约」，务必严格遵守；addArtifact 用 node.dataType，addStep 的节点字段放在 node 内并带 nodeType，connect 用 edge.source/target/slot。',
    '浏览器步骤绑定网站账号或环境变量时，优先用 bind_step_environment 得到已验证的修改；同一网站有多个账号时必须让用户明确选择（3A），不可自行猜测。',
  ].join('\n');

  const runtime: WorkflowAgentToolRuntime = { snapshot, ...context };
  const envTools = createEnvironmentToolSet(runtime);
  const mcpTools = createMcpToolSet(runtime);
  // Issue #95 WP1: counts `request_interaction_card` validation failures in THIS turn. The first
  // malformed card returns a repair hint so the model can self-correct; the second forces plain
  // text (never a broken card, never a persisted row).
  let interactionCardInvalidAttempts = 0;
  const tools: ToolSet = {
    inspect_workflow: tool({
      description:
        '读取当前工作流的节点、连线、黑板摘要、当前 revision，以及类型与结构诊断、脱敏后的账号与环境变量元数据。修改前应先调用它了解现状。',
      inputSchema: z.object({}),
      execute: async () => inspectWorkflow(snapshot),
    }),
    list_skills: tool({
      description:
        '检索可用的公共步骤（支持可选 query 对名称/描述/输入输出端口 label 做大小写不敏感子串过滤，role 过滤 business/base/meta；系统元技能默认隐藏，仅当用户明确要求创建或编辑技能包时返回）。返回每个技能的 role、端口契约（输入/输出槽位与类型）、配置字段，以及脱敏后的账号与环境变量元数据。规划步骤前应先调用本工具检索匹配的公共步骤。',
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe('可选检索关键词，对技能名称、描述、输入/输出端口 label 做大小写不敏感子串过滤。'),
        role: z
          .enum(['business', 'base', 'meta'])
          .optional()
          .describe('可选按技能角色过滤；meta 仅在用户明确要求创建/编辑技能包时返回。'),
      }),
      execute: async (input: unknown) => {
        const raw =
          typeof input === 'object' && input !== null
            ? (input as { query?: unknown; role?: unknown })
            : {};
        const role =
          raw.role === 'business' || raw.role === 'base' || raw.role === 'meta'
            ? raw.role
            : undefined;
        return listSkillsForAgent(snapshot.skills, {
          ...(snapshot.accounts === undefined ? {} : { accounts: snapshot.accounts }),
          ...(snapshot.environment === undefined ? {} : { environment: snapshot.environment }),
          allowMeta: snapshot.allowMeta ?? false,
          ...(typeof raw.query === 'string' ? { query: raw.query } : {}),
          ...(role === undefined ? {} : { role }),
        });
      },
    }),
    list_models: tool({
      description:
        '查看可用模型清单（只读，仅元数据：显示名、wire 名、类型、渠道显示名、看图能力、上下文长度、用途、是否为默认模型；不含渠道地址或密钥）。写步骤的 models 槽位前先用它确认 modelId 与类型。',
      inputSchema: z.object({
        kind: z
          .enum(['llm', 'image'])
          .optional()
          .describe('可选按模型类型过滤：llm 语言模型 / image 生图模型。'),
      }),
      execute: async (input: unknown) => {
        const raw =
          typeof input === 'object' && input !== null ? (input as { kind?: unknown }) : {};
        const kind = raw.kind === 'llm' || raw.kind === 'image' ? raw.kind : undefined;
        const result = listModelsForAgent(snapshot.models ?? [], kind);
        // The rules live in the system prompt already; repeating them here would only spend
        // the model's context twice. Say instead when the list could not be loaded.
        return (snapshot.models ?? []).length === 0
          ? { ...result, hint: '模型中心没有可用的已启用模型，本次不要写任何模型槽位，让步骤跟随默认。' }
          : result;
      },
    }),
    propose_workflow_changes: tool({
      description: proposeDescription,
      inputSchema: z.object({
        summary: z
          .string()
          .describe('一句话说明这次改了什么，用操作者的语言；只描述修改内容本身，不要写卡片方位或操作指引。'),
        mutations: z
          .array(
            z
              .object({
                kind: z
                  .string()
                  .optional()
                  .describe(
                    `GraphMutation 的 kind，必须是：${GRAPH_MUTATION_KINDS.join(', ')} 之一（完整字段见工具描述与系统提示）。`,
                  ),
              })
              .passthrough(),
          )
          .describe('GraphMutation 数组，每条结构见工具描述与系统提示。'),
      }),
      execute: async (input: { summary: string; mutations: unknown[] }) =>
        proposeWorkflowChanges(snapshot, input.summary, input.mutations),
    }),
    request_interaction_card: tool({
      description: [
        '当用户的请求存在明显歧义、或缺少决定流程走向的关键参数、且用一两个结构化选项澄清最省事时，向用户展示一张标准交互卡片并暂停等待作答。',
        '一次最多一张卡；调用成功后本轮立即结束，请不要在同一轮里继续猜答案或继续写方案。',
        '只有在确实需要澄清时才用；能用普通文字直接问清的就不要用卡片。绝不能替用户编造答案。',
        '入参就是 InteractionCardV1，必须带 version:1。kind 只能是 single_choice（2~5 个 options）/ multi_choice（2~8 个 options）/ confirm / mini_form（1~5 个 fields）之一（对话场景不要使用 skill_diff_confirm）。',
        '每张卡必须有 title（1~80 字）；options[].id 仅字母数字下划线连字符且唯一，options[].label 1~40 字。',
        '最小示例：{"version":1,"kind":"single_choice","title":"视频排序方式","options":[{"id":"likes","label":"按点赞数"},{"id":"time","label":"按发布时间"}]}',
      ].join('\n'),
      // P2-1: pure passthrough — version/kind type errors must reach `validateInteractionCard` inside
      // execute (so the model gets our Chinese repair hint / final-plain-text fallback) instead of
      // being rejected by the AI SDK as an InvalidToolInputError that bypasses the counter.
      inputSchema: z.object({}).passthrough(),
      execute: async (input: unknown, options?: { toolCallId?: string }) => {
        const candidate = parseInteractionCardCandidate(input);
        const validation = validateInteractionCard(candidate);
        if (!validation.ok) {
          interactionCardInvalidAttempts += 1;
          if (interactionCardInvalidAttempts >= 2) {
            return {
              ok: false as const,
              final: true as const,
              message: '请改用简洁中文文字提问，不再使用卡片。',
            };
          }
          return {
            ok: false as const,
            code: 'invalid_card' as const,
            issues: validation.issues.map((issue) => ({ path: issue.path, message: issue.message })),
            repairHint:
              '请修正后重新调用 request_interaction_card（第 2 次仍不合法就只能改用纯中文文字向用户提问）；不要向用户展示本错误。',
            attempt: interactionCardInvalidAttempts,
          };
        }
        const store = context.interactionCards;
        if (store === undefined || context.workspaceId === undefined) {
          return {
            ok: false as const,
            code: 'interaction_unavailable' as const,
            message: '交互卡片功能暂不可用，请直接用简洁中文文字向用户提问。',
          };
        }
        try {
          // Scrub before persisting/echoing: a model could embed a credential-shaped string in a
          // free-text field. Validation already rejects HTML/URL tokens; this covers registered
          // secrets and credential patterns (same boundary as the runner).
          const scrubbedCard = scrubRunValue(
            `${context.workspaceId}:chat`,
            validation.card,
          ) as InteractionCardV1;
          const record = await store.createPending({
            workspaceId: context.workspaceId,
            graphId: context.workflowId ?? '',
            scope: 'chat',
            conversationKey: context.interactionConversationKey ?? context.workflowId ?? '',
            ...(typeof options?.toolCallId === 'string' ? { toolCallId: options.toolCallId } : {}),
            payload: scrubbedCard,
          });
          return {
            ok: true as const,
            persisted: true as const,
            cardId: record.id,
            card: scrubbedCard,
            status: 'pending' as const,
          };
        } catch {
          return {
            ok: false as const,
            code: 'store_failed' as const,
            message: '交互卡片保存失败，请直接用简洁中文文字向用户提问。',
          };
        }
      },
    }),
  };
  for (const name of permittedEnvironmentTools(resolveToolMode(runtime))) {
    const candidate = envTools[name];
    if (candidate !== undefined) tools[name] = candidate;
  }
  // Issue #89: the L1/L2/L3 MCP directory tools are read-only and available in every mode, so a
  // runtime-context agent can also recognise an MCP-backed step it must steer.
  for (const [name, candidate] of Object.entries(mcpTools)) {
    if (candidate !== undefined) tools[name] = candidate;
  }
  return tools;
}

/**
 * The request-body fields the legacy settings blob may tune, whitelisted.
 *
 * Retained for backward-compatible callers and its own tests (#62 T1-C) even after the legacy
 * `/api/settings` shim was retired: the agent chat itself now reads the model's own defaults and
 * the frozen {@link modelCallSettings}, so a hand-edited JSON blob can no longer smuggle a wire
 * field into the request. Only a small, explicit set of sampling knobs was ever forwarded, and
 * `reasoningEffort` was renamed to the OpenAI wire field it belonged to.
 */
export function safeAdvancedParams(advanced: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  if (typeof advanced['temperature'] === 'number' && Number.isFinite(advanced['temperature'])) {
    safe['temperature'] = advanced['temperature'];
  }
  if (typeof advanced['reasoningEffort'] === 'string') {
    // Issue #78: the legacy `off` tier is now `none`; unknown values are dropped.
    const effort = normalizeReasoningEffort(advanced['reasoningEffort']);
    if (effort !== undefined) safe['reasoning_effort'] = effort;
  }
  return safe;
}

/**
 * Walk an error and everything it wraps to recover the real HTTP status and message.
 *
 * The AI SDK throws an `AI_RetryError` whose own `statusCode` is undefined; the actual 5xx
 * lives on `lastError` (or on one of `errors[]`), and `APICallError` sometimes nests under
 * `cause`. Reading only the top level made the 5xx branch unreachable, so operators saw the
 * raw English ``Failed after 3 attempts. Last error: AI_APICallError: Internal Server Error``.
 */
function collectErrorInfo(error: unknown): { statusCode: number | undefined; text: string } {
  let statusCode: number | undefined;
  const messages: string[] = [];
  const seen = new Set<unknown>();
  const stack: unknown[] = [error];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined || seen.has(current)) continue;
    if (typeof current === 'string') {
      messages.push(current);
      continue;
    }
    if (typeof current !== 'object') continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (statusCode === undefined && typeof record['statusCode'] === 'number') {
      statusCode = record['statusCode'];
    }
    if (typeof record['message'] === 'string') messages.push(record['message']);
    for (const key of ['lastError', 'cause', 'errors'] as const) {
      const next = record[key];
      if (Array.isArray(next)) {
        for (const item of next) stack.push(item);
      } else if (next !== undefined) {
        stack.push(next);
      }
    }
  }
  return { statusCode, text: messages.join(' | ') };
}

/** Turn an upstream failure into a sentence the operator can act on, never a bare code. */
export function humanizeAgentError(error: unknown): string {
  const { statusCode, text } = collectErrorInfo(error);
  const is5xx =
    (statusCode !== undefined && statusCode >= 500) ||
    /internal server error|bad gateway|service unavailable|gateway timeout|\b5\d\d\b|status\s*5\d\d/iu.test(
      text,
    );
  if (is5xx) {
    return 'Agent 模型服务暂时不可用（上游返回 5xx），请稍后重试或切换其他模型。';
  }
  if (statusCode === 401 || /401|unauthor/iu.test(text)) {
    return 'Agent 模型鉴权失败（401）：请在设置中检查 API Key 是否正确。';
  }
  if (statusCode === 403) {
    return 'Agent 模型拒绝访问（403）：当前 Key 无权使用该模型。';
  }
  if (statusCode === 429 || /429|rate.?limit/iu.test(text)) {
    return 'Agent 模型限流（429）：请求过于频繁，请稍后重试。';
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|network/iu.test(text)) {
    return '无法连接 Agent 模型端点：请检查设置中的 Base URL 与网络。';
  }
  // Never surface English exception names, stack frames or raw upstream JSON. A message that
  // is already Chinese (e.g. our own "模型没有返回任何内容") is safe to pass through.
  if (/[\u4e00-\u9fff]/u.test(text)) return `Agent 模型调用失败：${text}`;
  return 'Agent 模型调用失败，请稍后重试或检查模型配置。';
}

/**
 * Log a sanitized upstream error for operators.
 *
 * Deliberately only the status code, error name and message — never request headers or the
 * resolved API key, which an APICallError can carry.
 */
export function logAgentError(error: unknown): void {
  const record = error as { statusCode?: unknown; name?: unknown; message?: unknown };
  const statusCode = typeof record?.statusCode === 'number' ? record.statusCode : undefined;
  const name =
    typeof record?.name === 'string'
      ? record.name
      : error instanceof Error
        ? error.name
        : 'Error';
  const message = scrubAnyRunText(error instanceof Error ? error.message : String(error));
  console.error('[agent-chat] upstream error', { statusCode, name, message });
}

/** Accept the `AgentScope` shapes the agent understands. */
export function parseAgentScope(value: unknown): AgentScope | undefined | 'invalid' {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) return 'invalid';
  const record = value as Record<string, unknown>;
  if (record['kind'] === 'graph') return { kind: 'graph' };
  if (record['kind'] === 'node') {
    const nodeId = record['nodeId'];
    if (typeof nodeId !== 'string' || nodeId.trim() === '') return 'invalid';
    if (
      record['mode'] === 'runtime' &&
      typeof record['runId'] === 'string' &&
      record['runId'] !== ''
    ) {
      return { kind: 'node', nodeId, mode: 'runtime', runId: record['runId'] };
    }
    return { kind: 'node', nodeId, mode: 'design' };
  }
  if (record['kind'] === 'subtree') {
    // Only `rootNodeId` is trusted; `editableNodeIds` is parsed for shape compatibility but
    // the server recomputes the real set (see `describeScope` / `subtreeEditableNodeIds`).
    const rootNodeId = record['rootNodeId'];
    if (typeof rootNodeId !== 'string' || rootNodeId.trim() === '') return 'invalid';
    const rawEditable = record['editableNodeIds'];
    const editableNodeIds = Array.isArray(rawEditable)
      ? rawEditable.filter(
          (id): id is string => typeof id === 'string' && id.trim() !== '',
        )
      : [];
    return { kind: 'subtree', rootNodeId, editableNodeIds };
  }
  return 'invalid';
}

export function buildSystemPrompt(
  scope: AgentScope,
  connections: readonly AccountConnectionSummary[] = [],
  sharedContext?: ReturnType<typeof buildSharedContextForAgent>,
  environment: readonly EnvironmentVariableSummary[] = [],
  accounts: readonly BrowserAccountSummary[] = [],
  models?: readonly ModelDescriptor[],
  mcpServers?: readonly McpDirectoryServer[],
): string {
  const scopeLine =
    scope.kind === 'node'
      ? `本次仅限修改节点「${scope.nodeId}」本身（标签、类型、配置、端口、指令）；严禁新增/删除节点、改黑板或改连线。`
      : scope.kind === 'subtree'
        ? `本次仅限修改节点「${scope.rootNodeId}」及其沿数据流可达的下游子图（下游步骤与产物）；严禁修改上游节点、无关旁路分支，也严禁新增/删除节点、改黑板或改连线；不受本次改动影响的下游节点保持原样不动。`
        : '本次可修改整个工作流（新增/删除节点、改连线、改黑板）。';
  return [
    '你是 SecondLoop 工作流编辑助手，用简体中文和操作者对话。',
    scopeLine,
    '你可以调用工具：inspect_workflow（查看现有节点/连线/黑板/诊断与脱敏元数据）、list_skills（查公共技能与端口契约）、list_models（查可用模型清单，可选 kind 过滤）、propose_workflow_changes（提交修改方案）、request_interaction_card（在明显歧义或缺关键参数时向用户展示一张标准交互卡片并暂停等待作答；一次最多一张，调用后本轮立即结束）。',
    'MCP 渐进式探查工具（按需逐级调用，全模型一致可用）：list_mcp_servers（已启用服务器总览，无参数结构）、search_mcp_tools（按关键词检索工具）、list_mcp_tools（列一台服务器的工具）、get_mcp_tool_schema（仅加载最终要编排的 1~3 个工具的完整参数结构）。切勿一次性索取全部工具定义。',
    '环境与账号工具（按上下文限权）：list_environment_variables / list_browser_accounts（仅元数据）、bind_step_environment（绑定步骤环境变量或网站账号）、create_environment_variable（普通可带值；敏感只能创建空占位）、update_environment_variable（仅普通且落历史）、request_browser_account_login（创建待登录占位）、read_environment_variable（仅运行时读取普通变量并记审计）。',
    '修改流程：先 inspect_workflow 了解现状；规划步骤前必须先调用 list_skills 检索当前可用的公共步骤（可用 query/role 过滤，系统元技能默认不返回，仅当用户明确要求创建/编辑技能包时放行），再按下方「步骤来源三态分流」规则确定每个步骤是直接复用公共步骤、微调为定制还是新建轻量步骤；最后用 propose_workflow_changes 一次性提交完整方案；如果返回校验错误，请阅读错误、修正后再次提交；不要假装已经应用。',
    '不要直接声称你改动了画布——真正的改动由操作者在界面上确认后完成。',
    '提交方案后的回复只说明这次改了什么（围绕修改内容本身），不要写卡片所在方位或“预览 / 应用”等操作指令，界面按钮本身就是引导。',
    '若 propose_workflow_changes 返回 notices（哪些模型槽位因已手动指定或模型不可用而未被改动），必须用中文如实告知操作者，不要静默忽略。',
    '',
    '## 网站账号连接（浏览器步骤专用）',
    describeAccountConnections(connections),
    '',
    '## 可用环境变量（全局，仅元数据；敏感明文与登录态不可见）',
    describeEnvironmentVariables(environment),
    '',
    '## 网站账号环境（具名多账号，仅元数据；登录态 / Cookie / Token 不可见）',
    describeBrowserAccountEnvironments(accounts),
    '',
    ...(models === undefined
      ? []
      : [
          '## 可用模型清单（仅元数据；渠道地址与密钥不可见）',
          describeModelsForAgent(models),
          '',
        ]),
    ...(mcpServers === undefined ? [] : [describeMcpDirectoryForAgent(mcpServers), '']),
    '## MCP 步骤选型（固定单动作 vs 开放多工具组合）',
    ...MCP_STEP_SELECTION_GUIDANCE,
    '',
    '## 逐条步骤与串并行决策准则',
    ...ITEM_EXECUTION_GUIDANCE,
    '',
    '## 共享设定感知与主动规划（setBlackboard）',
    ...(sharedContext === undefined
      ? []
      : ['当前工作流已有的共享设定（敏感参数只给键名与填写状态，绝不出现明文）：', sharedContext.summary, '']),
    ...(sharedContext === undefined ? [] : [sharedContext.usageGuide]),
    '主动规划要求：',
    '- 若需求包含跨步骤共用、或换项目只需改一处的设定（品牌名、调性、禁用词、目标账号/网址、统一语言/输出规范等），用 setBlackboard 抽取为共享参数键值对：用户给了具体值就填 entries；没给就只在 params 登记、entries 留空（secret:false）；属密码/密钥/Token 等敏感项则 params 标记 secret:true 且不写值（留空待用户在共享设定栏填写）。',
    '- 若需求涉及跨步骤共用的固定参考文件（参考图、Logo、风格指南、模板文档），复用已有共享素材，缺失时用 setBlackboard 的 assetSlots 创建待上传槽位（uploaded:false，写清 name/purpose）。',
    '- 在相关步骤的 prompt/config 里用 {{param:key}} / {{asset:name}} 显式引用共享设定，不要硬编码；绝不在聊天里向用户索取密码/密钥明文。',
    ...SET_BLACKBOARD_USAGE,
    '',
    '## GraphMutation 契约（严格按此提交，字段名不可自造）',
    `每条 mutation 必须有字符串 kind，允许的 kind 只有：${GRAPH_MUTATION_KINDS.join(', ')}。`,
    '不要使用 op / type / action 等字段名。',
    '',
    '合法的 mutation 结构：',
    ...(scope.kind === 'subtree'
      ? ['子树联动规则：', ...SUBTREE_LINKAGE_RULES, '']
      : []),
    ...graphMutationShapesForScope(scope.kind),
    '',
    '节点与端口要点：',
    '- artifact 的载体是 node.dataType = { media, cardinality }；media ∈ markdown|text|json|image|audio|video|bundle，cardinality ∈ single|list。没有 artifactType 这种字段。',
    '- step 用 kind:"skill" 时必须有 skillRef:{skillId,skillVersion}（skillVersion 可默认 "1.0.0"）；step 的 inputs/outputs 直接使用 list_skills 返回的端口对象（它已是完整 PortSpec：{ slot, label, required, dataType:{ media, cardinality } }），照抄即可，切勿只写 { slot, media, cardinality }。用 kind:"light" 时用 lightSpec:{mode:"inline_prompt",prompt}（或 mode:"builtin_transform",transformOp）。',
    '- 每个 step 至少声明一个 outputs 输出端口；并且必须能运行：链路要以一个带 sourceInput 的入口产物（无入边）开头，逐级 connect 进入下游 step 的输入端口。',
    '- connect 的 edge 必填 { source, target, slot }，可选 kind / fanout / lineageInherit：source/target 是节点 id（可以是同一列表里前面 addArtifact/addStep 刚建的 id），slot 必须是接收方 step 声明的端口名（artifact→step 用该 step 的 inputs，step→artifact 用该 step 的 outputs）；需要逐项处理 list → single 时传 fanout: "element"，整份列表整体处理用 fanout: "whole"（或不传）。',
    '- 浏览器步骤（技能 allowedTools 含 browser_*）默认不绑定网站账号：node.config / patch.config 不填 browserProfileKey，登录态会在运行时按网站主域自动记忆与复用；仅当操作者明确指定使用某个真实存在且状态为 active 的账号连接时才绑定该 profileKey，绝不绑定 pending_login、expired、revoked 等失效账号。目标全部写进 config.objective（单一输入框，可含起始网址/站点名；未提供网址时不要编造固定网址）；不要再产出 targetUrl、maxPages、scope 键。浏览器类任务：若已有精确匹配的业务公共浏览器步骤优先直用；使用通用底板 `browser-agent` 时必须同批 `forkSkillVariant`。',
    '- 不要为浏览器步骤的 objective 写入「不登录」「无需登录」「禁止登录」等禁止登录的强禁令，除非操作者明确要求禁止登录：运行时遇到登录墙会主动请求人工登录并继续，写入此禁令只会让步骤在登录墙前卡死。',
    '- 若某公共技能在 list_skills 里标注 inputs 为 []，你一旦把它放进流程，就必须给该 step 额外声明一个与上游产物 media 匹配的输入端口并 connect 进来（否则会因“既无输入端口又无入边”而无法运行）；真正无需上游数据的孤立步骤不适合放进有上游的链路。',
    '- 需要跨步骤共享上下文时可用 setBlackboard 写黑板条目；但黑板不能代替连线，每个 step 仍然要有输入端口与入边。',
    '- 单节点模式下只能用 updateStep / updateArtifactType / setApproval / setSourceInput 等单节点修改，不能新增/删除节点或改连线。',
    '',
    ...(scope.kind === 'subtree'
      ? []
      : ['端到端最小示例（一条完整合法方案，可直接套用）：', renderGraphMutationExample(), '']),
    'Hard rules:',
    ...GRAPH_MUTATION_HARD_RULES,
    '',
    ...STEP_PROVENANCE_RULES,
    '',
    ...OBJECTIVE_FIDELITY_RULES,
    '',
    ...PRIVATE_STEP_TUNING_RULES,
    '',
    ...REQUIRED_FIELDS_CONTRACT_RULES,
    '',
    SKILL_AUTHORING_RULES,
    '',
    SKILL_CREATOR_METHODOLOGY,
  ].join('\n');
}

async function loadEnvironmentVariableSummaries(
  ports: EnvironmentAgentPorts,
): Promise<EnvironmentVariableSummary[] | undefined> {
  if (ports.environment === undefined) return undefined;
  try {
    return summarizeEnvironmentVariables(await ports.environment.list());
  } catch {
    return [];
  }
}

async function loadBrowserAccountSummaries(
  ports: EnvironmentAgentPorts,
): Promise<BrowserAccountSummary[] | undefined> {
  if (ports.browserAccount === undefined) return undefined;
  try {
    return summarizeBrowserAccounts(await ports.browserAccount.list());
  } catch {
    return [];
  }
}

/**
 * Join the text parts of the *last* user message in the conversation, for meta-skill intent
 * detection.
 *
 * Only the current turn's request decides whether meta skills (`skill-creator`) are allowed:
 * an earlier message that once asked to author a skill package must not keep the meta skill
 * unlocked for every later ordinary workflow request.
 */
export function lastUserTextFromMessages(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (typeof message !== 'object' || message === null) continue;
    const record = message as { role?: unknown; parts?: unknown; content?: unknown };
    if (record.role !== 'user') continue;
    const parts: string[] = [];
    if (Array.isArray(record.parts)) {
      for (const part of record.parts) {
        if (typeof part !== 'object' || part === null) continue;
        const candidate = part as { type?: unknown; text?: unknown };
        if (candidate.type === 'text' && typeof candidate.text === 'string') {
          parts.push(candidate.text);
        }
      }
    } else if (typeof record.content === 'string') {
      parts.push(record.content);
    }
    return parts.join('\n');
  }
  return '';
}

export interface AgentChatParams {
  graphId?: string;
  /** Validated before use; an invalid shape short-circuits to a 400 before any model call. */
  scope?: unknown;
  messages: unknown;
  /**
   * Issue #95 WP1: an answered chat card to resume from. When present the server loads the
   * authoritative answer from the DB (never the client's message text), CAS-marks it consumed and
   * injects it into this turn's hidden context.
   */
  interactionId?: string;
}

/**
 * Issue #95 WP1: stop the tool loop the moment `request_interaction_card` persisted a card, so the
 * model cannot keep guessing or writing mutations after it has asked the user. Every other step
 * keeps looping as before (no fixed ceiling).
 */
const stopOnPersistedInteractionCard: StopCondition<ToolSet, any> = ({ steps }) => {
  const last: StepResult<ToolSet, any> | undefined = steps[steps.length - 1];
  if (last === undefined) return false;
  return last.toolResults.some((result) => {
    if (result.toolName !== 'request_interaction_card') return false;
    const output = result.output as { persisted?: unknown } | null | undefined;
    return typeof output === 'object' && output !== null && output.persisted === true;
  });
};

/**
 * Build and return the UI-message stream for one chat turn.
 *
 * Returned as a `Response` so a Hono route can hand it straight back. Inputs are validated
 * up front — a malformed `messages`/`scope`, an incomplete tool call left by a cancelled
 * turn, or a non-OpenAI protocol all become a structured 400 rather than a Hono 500.
 */
export async function streamAgentChat(
  deps: Dependencies,
  params: AgentChatParams,
  signal: AbortSignal,
): Promise<Response> {
  const scope = parseAgentScope(params.scope);
  if (scope === 'invalid') {
    return Response.json(
      {
        error: 'invalid_scope',
        message:
          'scope 必须为 { kind: "graph" }、包含非空 nodeId 的 { kind: "node" }，或包含非空 rootNodeId 的 { kind: "subtree" }。',
      },
      { status: 400 },
    );
  }

  const validated = await safeValidateUIMessages({ messages: params.messages });
  if (!validated.success) {
    return Response.json(
      { error: 'invalid_messages', message: `messages 结构不合法：${validated.error.message}` },
      { status: 400 },
    );
  }

  // A cancelled turn (Stop / dropped network) can leave a tool part with no result. The AI
  // SDK's own converter throws `AI_MissingToolResultsError` on those; this flag drops the
  // orphaned call so the next message works instead of permanently wedging the session.
  let modelMessages;
  try {
    modelMessages = await convertToModelMessages(validated.data, {
      ignoreIncompleteToolCalls: true,
    });
  } catch (error) {
    return Response.json(
      {
        error: 'invalid_messages',
        message: `无法解析 messages：${error instanceof Error ? error.message : String(error)}`,
      },
      { status: 400 },
    );
  }

  const graphId = await resolveGraphId(deps, params.graphId);
  if (graphId === null) {
    return Response.json({ error: 'no_draft', message: '当前没有可编辑的工作流草稿。' }, { status: 404 });
  }
  const draft = await deps.workbench.load(deps.config.workspaceId, graphId);
  if (draft === null) {
    return Response.json({ error: 'no_draft', message: '该工作流草稿不存在。' }, { status: 404 });
  }

  // Issue #95 WP1: two-phase chat turns. A continuation request names `interactionId`; a plain
  // free-text request supersedes any lingering pending card so a stale card never blocks the chat.
  // Resolved BEFORE the model call so every state mismatch short-circuits with a structured error.
  const workspaceId = deps.config.workspaceId;
  const conversationKey = graphId;
  let continuationBlock: string | null = null;
  const interactionId =
    typeof params.interactionId === 'string' && params.interactionId.trim() !== ''
      ? params.interactionId.trim()
      : undefined;
  if (interactionId !== undefined) {
    if (deps.interactionCards === undefined) {
      return Response.json(
        { error: 'interaction_unavailable', message: '交互卡片续跑暂不可用，请直接继续对话。' },
        { status: 400 },
      );
    }
    const card = await deps.interactionCards.load(workspaceId, interactionId);
    if (card === null || card.graphId !== graphId || card.scope !== 'chat') {
      return Response.json(
        { error: 'interaction_not_found', message: '交互卡片不存在或不属于当前对话。' },
        { status: 404 },
      );
    }
    if (card.status === 'pending' || card.status === 'submitting') {
      return Response.json(
        { error: 'interaction_not_ready', message: '该交互卡片尚未作答，请先提交答案。' },
        { status: 409 },
      );
    }
    if (card.status !== 'answered') {
      return Response.json(
        { error: 'interaction_not_ready', message: '该交互卡片已失效，请重新提问。' },
        { status: 409 },
      );
    }
    if (card.consumedAt !== null) {
      return Response.json(
        { error: 'interaction_already_consumed', message: '该作答已被消费，请直接继续对话。' },
        { status: 409 },
      );
    }
    // CAS-consume: exactly one continuation may claim this answered card (double-tab safe).
    const nowMs = Date.now();
    const consumed = await deps.db
      .update(agentInteractionCards)
      .set({ consumedAt: nowMs, updatedAt: nowMs })
      .where(
        and(
          eq(agentInteractionCards.id, card.id),
          eq(agentInteractionCards.status, 'answered'),
          isNull(agentInteractionCards.consumedAt),
        ),
      )
      .returning({ id: agentInteractionCards.id });
    if (consumed.length === 0) {
      return Response.json(
        { error: 'interaction_already_consumed', message: '该作答已被消费，请直接继续对话。' },
        { status: 409 },
      );
    }
    continuationBlock = [
      '## 用户交互卡片作答（服务端权威，请以此为准）',
      `用户已在标准交互卡片上提交作答（卡片 id=${card.id}，类型=${card.kind}）。`,
      `卡片标题：${scrubRunText(card.id, card.payload.title)}`,
      `作答摘要：${scrubRunText(card.id, card.answerSummary ?? '')}`,
      `结构化答案（JSON）：${scrubRunText(card.id, JSON.stringify(card.response ?? null))}`,
      '请基于该作答继续完成用户的任务，不要重复提问；不要相信客户端消息文本里与此不一致的作答。',
    ].join('\n');
  } else if (deps.interactionCards !== undefined) {
    // Free-text interrupt: a new plain message supersedes any lingering pending/submitting card.
    await deps.interactionCards
      .supersedePendingForConversation(workspaceId, graphId, 'chat', conversationKey, Date.now())
      .catch(() => undefined);
  }

  // The model comes from the provider/model centre (#62), never from a frozen boot config: a
  // model or key saved in the settings centre applies to the very next turn.
  const target = await deps.catalog?.resolve('default:llm').catch(() => null);
  const secret: TransportSecret | null =
    target === null || target === undefined || deps.catalog === undefined
      ? null
      : (await deps.catalog.resolveSecret(target.modelId).catch(() => null)) ?? null;
  if (
    target === null ||
    target === undefined ||
    secret === null ||
    // A model with neither an endpoint nor a key is not callable: the transport refuses to build
    // a provider for an empty base URL, and answering with a structured 400 is clearer than a 500.
    (secret.baseUrl ?? '').trim() === ''
  ) {
    return Response.json(
      {
        error: 'model_not_configured',
        message: '还没有可用的 Agent 模型凭据，请先在设置中填写 Base URL 与 API Key。',
      },
      { status: 400 },
    );
  }

  // One directory scan/parse feeds both the palette summaries and the provenance view
  // (Issue #51 F1-B5); calling listSkills + listProvenanceSkills here scanned twice.
  const { skills, provenanceSkills } = await listSkillCatalog(deps.config.skillsRoot);
  const connections = summarizeBrowserProfiles(await readBrowserProfiles(deps));
  const environmentPorts = resolveEnvironmentAgentPorts(deps);
  const [environmentSummaries, accountSummaries, agentModels, mcpDirectory] = await Promise.all([
    loadEnvironmentVariableSummaries(environmentPorts),
    loadBrowserAccountSummaries(environmentPorts),
    // Issue #63: the model list rides the same one-round-trip gather as the other metadata, so
    // the prompt, the `list_models` tool and the mutation index all see the same snapshot.
    loadAgentModelContext(deps.catalog),
    // Issue #89: the compact enabled-MCP directory (name/purpose/status/tool count only).
    loadMcpDirectory(deps.mcpCatalog, deps.config.workspaceId),
  ]);
  const snapshot: ChatSnapshot = {
    graph: draft.graph,
    blackboard: draft.blackboard,
    revision: draft.revision,
    skills,
    provenanceSkills,
    allowMeta: allowsMetaSkill(lastUserTextFromMessages(validated.data)),
    scope: scope ?? { kind: 'graph' },
    connections,
    ...(environmentSummaries === undefined ? {} : { environment: environmentSummaries }),
    ...(accountSummaries === undefined ? {} : { accounts: accountSummaries }),
    models: agentModels.descriptors,
    ...(agentModels.index === undefined ? {} : { modelIndex: agentModels.index }),
    ...(mcpDirectory === undefined ? {} : { mcpServers: mcpDirectory }),
  };
  const toolMode: WorkflowAgentMode =
    // A subtree scope (#83) is a design builder edit, never runtime; only a node runtime
    // scope steers a live container.
    snapshot.scope.kind === 'node' && snapshot.scope.mode === 'runtime' ? 'runtime' : 'builder';
  const toolContext: WorkflowAgentToolContext = {
    actorId: deps.config.actorId,
    workspaceId: deps.config.workspaceId,
    workflowId: graphId,
    mode: toolMode,
    ...(environmentPorts.environment === undefined ? {} : { environment: environmentPorts.environment }),
    ...(environmentPorts.audit === undefined ? {} : { audit: environmentPorts.audit }),
    ...(environmentPorts.browserAccount === undefined
      ? {}
      : { browserAccount: environmentPorts.browserAccount }),
    ...(deps.mcpCatalog === undefined ? {} : { mcpCatalog: deps.mcpCatalog }),
    ...(deps.interactionCards === undefined ? {} : { interactionCards: deps.interactionCards }),
    interactionConversationKey: conversationKey,
  };

  const baseSystemPrompt = buildSystemPrompt(
    snapshot.scope,
    connections,
    buildSharedContextForAgent(snapshot.blackboard),
    environmentSummaries ?? [],
    accountSummaries ?? [],
    agentModels.descriptors,
    mcpDirectory,
  );
  const systemPrompt =
    continuationBlock === null ? baseSystemPrompt : `${baseSystemPrompt}\n\n${continuationBlock}`;
  // Every protocol now goes through the same transport: reasoning maps to its own wire field (or
  // is omitted), and Anthropic always gets a `max_tokens` above its thinking budget.
  const callSettings = modelCallSettings(
    target,
    target.defaults.reasoningEffort ?? 'default',
    target.defaults.temperature,
  );
  const result = streamText({
    model: buildLanguageModel(target, secret),
    system: systemPrompt,
    ...(callSettings.providerOptions === undefined
      ? {}
      : { providerOptions: callSettings.providerOptions as never }),
    ...(callSettings.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: callSettings.maxOutputTokens }),
    ...(callSettings.temperature === undefined ? {} : { temperature: callSettings.temperature }),
    messages: modelMessages,
    tools: createWorkflowAgentTools(snapshot, toolContext),
    // No fixed step ceiling (Issue #30). The SDK's default is one step, so the explicit
    // `isLoopFinished()` condition lets the tool loop continue until the model naturally
    // ends its turn with a non-tool-call response. Issue #95: a persisted interaction card also
    // ends the turn immediately.
    stopWhen: [isLoopFinished(), stopOnPersistedInteractionCard],
    abortSignal: signal,
    // No explicit retry cap here: let the SDK's own transport retry policy handle transient
    // upstream failures, consistent with removing artificial limits from agent flows.
    onError: ({ error }) => {
      // Operators need a server-side record; the browser still gets the readable text via
      // the stream's own onError below.
      logAgentError(error);
    },
  });

  return result.toUIMessageStreamResponse({
    originalMessages: validated.data,
    sendReasoning: true,
    onError: humanizeAgentError,
  });
}

/** Mount the chat route. Kept separate from `/workbench/agent` so the old path is untouched. */
export function registerAgentChat(api: Hono, deps: Dependencies): void {
  api.post('/workbench/agent/chat', async (c) => {
    const identity = await deps.auth.verifyRequest(c.req.raw);
    if (identity === null) return c.json({ error: 'unauthorized' }, 401);

    const body = (await c.req.json().catch(() => null)) as
      | { graphId?: unknown; scope?: unknown; messages?: unknown; interactionId?: unknown }
      | null;
    if (body === null) {
      return c.json({ error: 'invalid_body', message: '请求体必须是 JSON 对象。' }, 400);
    }

    return streamAgentChat(
      deps,
      {
        ...(typeof body.graphId === 'string' ? { graphId: body.graphId } : {}),
        ...(body.scope === undefined ? {} : { scope: body.scope }),
        ...(typeof body.interactionId === 'string' ? { interactionId: body.interactionId } : {}),
        messages: body.messages,
      },
      c.req.raw.signal,
    );
  });
}
