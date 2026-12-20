import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { convertToModelMessages, isLoopFinished, safeValidateUIMessages, streamText, tool } from 'ai';
import type { ToolSet, UIMessage } from 'ai';
import { z } from 'zod';
import type {
  AgentScope,
  BlackboardSnapshot,
  GraphIR,
  GraphMutation,
  SkillSummary,
} from '@secondloop/core';
import { applyMutations, buildSharedContextForAgent, MutationError, normalizeBlackboard, secretParamKeys, skillDeclaresBrowserTools, validateGraph, validateTypes } from '@secondloop/core';
import { createCredentialResolver, type ResolvedModel } from '@secondloop/adapters-selfhost';
import type { Hono } from 'hono';
import type { Dependencies } from './deps.js';
import { listSkills } from './skills.js';
import { collectConflicts, describeNode, MEDIA_KINDS, sanitizeMutations } from './agent.js';
import type { AccountConnectionSummary } from './agent.js';
import { describeAccountConnections, summarizeBrowserProfiles } from './agent.js';
import {
  GRAPH_MUTATION_HARD_RULES,
  GRAPH_MUTATION_KINDS,
  GRAPH_MUTATION_SHAPES,
  OBJECTIVE_FIDELITY_RULES,
  MUTATION_KINDS_REQUIRING_NODE_ID,
  NODE_SCOPED_MUTATION_KINDS,
  SET_BLACKBOARD_USAGE,
  renderGraphMutationExample,
  validateSetBlackboardShape,
} from './graph-mutation-contract.js';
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

export interface ChatSnapshot {
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  revision: number;
  skills: readonly SkillSummary[];
  scope: AgentScope;
  /** The operator's real account connections, so a browser step can bind a real profileKey. */
  connections?: AccountConnectionSummary[];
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
        : { kind: 'graph' },
    nodes: snapshot.graph.nodes.map((node) => ({
      id: node.id,
      kind: node.nodeType,
      summary: describeNode(node),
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
    accounts: snapshot.connections ?? [],
    diagnostics,
    issues: validateGraph(snapshot.graph).map((issue) => issue.message),
  };
}

/** The `list_skills` tool body. */
export function listSkillsForAgent(skills: readonly SkillSummary[]): Record<string, unknown> {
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
    dataType: { media: port.dataType.media, cardinality: port.dataType.cardinality },
  });
  return {
    skills: skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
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
  diagnostics?: unknown[];
  issues?: string[];
  baseRevision?: number;
  error?: string;
}

function scopeNodeIds(snapshot: ChatSnapshot, graph: GraphIR): Set<string> {
  return snapshot.scope.kind === 'node'
    ? new Set([snapshot.scope.nodeId])
    : new Set(graph.nodes.map((node) => node.id));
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
 * Matches `validateStepNode`'s budget rule (Issue #30): `budget` is optional and only the
 * single-request `maxTokens` cap remains. `maxSteps` / `maxTotalTokens` / `timeoutSec` are
 * legacy fields the runtime ignores.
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
  context: { secretKeys?: Iterable<string> } = {},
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
        if (stepKind !== 'skill' && stepKind !== 'light') {
          return `第 ${position} 条 addStep 的 node.kind 必须是 "skill" 或 "light"（当前为 ${JSON.stringify(stepKind ?? null)}）。`;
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
  // Structural shape check first: a batch of `{ op }`, `{ type }` or flattened nodes used
  // to be silently dropped and reported as "mutations 为空或越权", which sent the model
  // guessing the same wrong shape again. Name the exact defect instead.
  const structuralError = validateMutationStructure(rawMutations, snapshot.scope, {
    secretKeys: secretParamKeys(normalizeBlackboard(snapshot.blackboard)),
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

  try {
    // Structural validation is postponed so its issues can be returned to the model rather
    // than thrown away as a 500. Everything downstream of `applyMutations` — including the
    // `validateGraph` / `validateTypes` reads — stays inside the try: a node that slipped
    // past the shape check with a missing `budget` or `outputs` would otherwise throw a raw
    // `TypeError` ("Cannot read properties of undefined …") out of `validateGraph` and
    // become an English 500. Here it becomes a clear Chinese correction instead.
    const applied = applyMutations(snapshot.graph, sanitized, { validate: false });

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

    const conflicts = collectConflicts(snapshot.graph, sanitized, snapshot.scope);
    const diff = applied.diff;
    return {
      ok: true,
      summary,
      mutations: sanitized,
      addedNodes: diff.addedNodes.map((node) => node.id),
      removedNodes: [...diff.removedNodeIds],
      updatedNodes: diff.modifiedNodes.map((node) => node.nodeId),
      addedEdges: diff.addedEdges.map((edge) => edge.id),
      removedEdges: [...diff.removedEdgeIds],
      conflicts,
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
export function createWorkflowAgentTools(snapshot: ChatSnapshot): ToolSet {
  const proposeDescription = [
    '提交一份工作流修改方案（GraphMutation 数组）。工具会立即校验，若不合格会返回具体的中文纠错，请据此修正后重提。',
    `每条 mutation 必须有字符串 kind，合法值：${GRAPH_MUTATION_KINDS.join(', ')}（勿用 op/type/action）。`,
    '字段结构、节点/端口规则与端到端最小示例见系统提示中的「GraphMutation 契约」，务必严格遵守；addArtifact 用 node.dataType，addStep 的节点字段放在 node 内并带 nodeType，connect 用 edge.source/target/slot。',
  ].join('\n');

  return {
    inspect_workflow: tool({
      description:
        '读取当前工作流的节点、连线、黑板摘要、当前 revision，以及类型与结构诊断。修改前应先调用它了解现状。',
      inputSchema: z.object({}),
      execute: async () => inspectWorkflow(snapshot),
    }),
    list_skills: tool({
      description: '读取可用的公共技能列表及其端口契约（输入/输出槽位与类型）。',
      inputSchema: z.object({}),
      execute: async () => listSkillsForAgent(snapshot.skills),
    }),
    propose_workflow_changes: tool({
      description: proposeDescription,
      inputSchema: z.object({
        summary: z.string().describe('一句话说明这次改了什么，用操作者的语言。'),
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
  };
}

/**
 * The request-body fields the dialog may tune, whitelisted.
 *
 * `advancedParams` is persisted as an opaque JSON blob; spreading it wholesale into the
 * outgoing body (as a first cut did) would let a stored `stream:false`, `tools` or `messages`
 * key hijack the AI SDK request. Only a small, explicit set of sampling knobs is forwarded,
 * and `reasoningEffort` is renamed to the OpenAI wire field it belongs to.
 */
export function safeAdvancedParams(advanced: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  if (typeof advanced['temperature'] === 'number' && Number.isFinite(advanced['temperature'])) {
    safe['temperature'] = advanced['temperature'];
  }
  if (typeof advanced['reasoningEffort'] === 'string') {
    safe['reasoning_effort'] = advanced['reasoningEffort'];
  }
  return safe;
}

function buildModel(resolved: ResolvedModel) {
  const advanced = safeAdvancedParams(resolved.advancedParams);
  const provider = createOpenAICompatible({
    name: 'secondloop-agent',
    baseURL: resolved.baseUrl.replace(/\/+$/u, ''),
    apiKey: resolved.apiKey,
    includeUsage: true,
    // Merge only the whitelisted sampling knobs; spread order keeps the transport's own
    // `stream` / `messages` / `tools` authoritative.
    transformRequestBody: (args) => ({ ...args, ...advanced }),
  });
  return provider(resolved.model);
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
  const message = error instanceof Error ? error.message : String(error);
  console.error('[agent-chat] upstream error', { statusCode, name, message });
}

/** Accept only the two `AgentScope` shapes the agent understands. */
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
  return 'invalid';
}

export function buildSystemPrompt(
  scope: AgentScope,
  connections: readonly AccountConnectionSummary[] = [],
  sharedContext?: ReturnType<typeof buildSharedContextForAgent>,
): string {
  const scopeLine =
    scope.kind === 'node'
      ? `本次仅限修改节点「${scope.nodeId}」本身（标签、类型、配置、端口、指令）；严禁新增/删除节点、改黑板或改连线。`
      : '本次可修改整个工作流（新增/删除节点、改连线、改黑板）。';
  return [
    '你是 SecondLoop 工作流编辑助手，用简体中文和操作者对话。',
    scopeLine,
    '你可以调用工具：inspect_workflow（查看现有节点/连线/黑板/诊断）、list_skills（查公共技能与端口契约）、propose_workflow_changes（提交修改方案）。',
    '修改流程：先 inspect_workflow 了解现状，需要技能时再 list_skills 查端口，然后用 propose_workflow_changes 一次性提交完整方案；如果返回校验错误，请阅读错误、修正后再次提交；不要假装已经应用。',
    '不要直接声称你改动了画布——真正的改动由操作者点击“预览 / 应用”完成。',
    '',
    '## 网站账号连接（浏览器步骤专用）',
    describeAccountConnections(connections),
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
    ...GRAPH_MUTATION_SHAPES,
    '',
    '节点与端口要点：',
    '- artifact 的载体是 node.dataType = { media, cardinality }；media ∈ markdown|text|json|image|audio|video|bundle，cardinality ∈ single|list。没有 artifactType 这种字段。',
    '- step 用 kind:"skill" 时必须有 skillRef:{skillId,skillVersion}（skillVersion 可默认 "1.0.0"）；step 的 inputs/outputs 直接使用 list_skills 返回的端口对象（它已是完整 PortSpec：{ slot, label, required, dataType:{ media, cardinality } }），照抄即可，切勿只写 { slot, media, cardinality }。用 kind:"light" 时用 lightSpec:{mode:"inline_prompt",prompt}（或 mode:"builtin_transform",transformOp）。',
    '- 每个 step 至少声明一个 outputs 输出端口；并且必须能运行：链路要以一个带 sourceInput 的入口产物（无入边）开头，逐级 connect 进入下游 step 的输入端口。',
    '- connect 的 edge 只需 { source, target, slot }：source/target 是节点 id（可以是同一列表里前面 addArtifact/addStep 刚建的 id），slot 必须是接收方 step 声明的端口名（artifact→step 用该 step 的 inputs，step→artifact 用该 step 的 outputs）。',
    '- 浏览器步骤（技能 allowedTools 含 browser_*）默认不绑定网站账号：node.config / patch.config 不填 browserProfileKey，登录态会在运行时按网站主域自动记忆与复用；仅当操作者明确指定使用某个真实存在且状态为 active 的账号连接时才绑定该 profileKey，绝不绑定 pending_login、expired、revoked 等失效账号。目标全部写进 config.objective（单一输入框，可含起始网址/站点名；未提供网址时不要编造固定网址）；不要再产出 targetUrl、maxPages、scope 键。浏览器类任务统一选用 `browser-agent` 技能。',
    '- 不要为浏览器步骤的 objective 写入「不登录」「无需登录」「禁止登录」等禁止登录的强禁令，除非操作者明确要求禁止登录：运行时遇到登录墙会主动请求人工登录并继续，写入此禁令只会让步骤在登录墙前卡死。',
    '- 若某公共技能在 list_skills 里标注 inputs 为 []，你一旦把它放进流程，就必须给该 step 额外声明一个与上游产物 media 匹配的输入端口并 connect 进来（否则会因“既无输入端口又无入边”而无法运行）；真正无需上游数据的孤立步骤不适合放进有上游的链路。',
    '- 需要跨步骤共享上下文时可用 setBlackboard 写黑板条目；但黑板不能代替连线，每个 step 仍然要有输入端口与入边。',
    '- 单节点模式下只能用 updateStep / updateArtifactType / setApproval / setSourceInput 等单节点修改，不能新增/删除节点或改连线。',
    '',
    '端到端最小示例（一条完整合法方案，可直接套用）：',
    renderGraphMutationExample(),
    '',
    'Hard rules:',
    ...GRAPH_MUTATION_HARD_RULES,
    '',
    ...OBJECTIVE_FIDELITY_RULES,
    '',
    SKILL_AUTHORING_RULES,
    '',
    SKILL_CREATOR_METHODOLOGY,
  ].join('\n');
}

export interface AgentChatParams {
  graphId?: string;
  /** Validated before use; an invalid shape short-circuits to a 400 before any model call. */
  scope?: unknown;
  messages: unknown;
}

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
        message: 'scope 必须为 { kind: "graph" } 或包含非空 nodeId 的 { kind: "node" }。',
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

  const resolver = createCredentialResolver({
    db: deps.db,
    workspaceId: deps.config.workspaceId,
    signingSecret: deps.config.signingSecret,
    env: {
      baseUrl: deps.config.llm.baseUrl,
      apiKey: deps.config.llm.apiKey,
      model: deps.config.llm.defaultModel,
      imageModel: deps.config.imageModel,
    },
  });
  const resolved = await resolver.resolve('agent');
  if (resolved === null) {
    return Response.json(
      {
        error: 'model_not_configured',
        message: '还没有可用的 Agent 模型凭据，请先在设置中填写 Base URL 与 API Key。',
      },
      { status: 400 },
    );
  }
  if (resolved.protocol !== 'openai') {
    return Response.json(
      {
        error: 'unsupported_protocol',
        message: `当前仅支持 OpenAI 兼容协议的 Agent 模型（已配置为 ${resolved.protocol}）。`,
      },
      { status: 400 },
    );
  }

  const skills = await listSkills(deps.config.skillsRoot);
  const connections = summarizeBrowserProfiles(await readBrowserProfiles(deps));
  const snapshot: ChatSnapshot = {
    graph: draft.graph,
    blackboard: draft.blackboard,
    revision: draft.revision,
    skills,
    scope: scope ?? { kind: 'graph' },
    connections,
  };

  const systemPrompt = buildSystemPrompt(
    snapshot.scope,
    connections,
    buildSharedContextForAgent(snapshot.blackboard),
  );
  const result = streamText({
    model: buildModel(resolved),
    system: systemPrompt,
    messages: modelMessages,
    tools: createWorkflowAgentTools(snapshot),
    // No fixed step ceiling (Issue #30). The SDK's default is one step, so the explicit
    // `isLoopFinished()` condition lets the tool loop continue until the model naturally
    // ends its turn with a non-tool-call response.
    stopWhen: isLoopFinished(),
    abortSignal: signal,
    // One retry absorbs a single network blip without making a hard 5xx
    //（or a bad key) wait ~10s through the SDK's default backoff before failing.
    maxRetries: 1,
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
      | { graphId?: unknown; scope?: unknown; messages?: unknown }
      | null;
    if (body === null) {
      return c.json({ error: 'invalid_body', message: '请求体必须是 JSON 对象。' }, 400);
    }

    return streamAgentChat(
      deps,
      {
        ...(typeof body.graphId === 'string' ? { graphId: body.graphId } : {}),
        ...(body.scope === undefined ? {} : { scope: body.scope }),
        messages: body.messages,
      },
      c.req.raw.signal,
    );
  });
}
