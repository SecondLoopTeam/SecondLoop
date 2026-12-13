import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { convertToModelMessages, safeValidateUIMessages, stepCountIs, streamText, tool } from 'ai';
import type { ToolSet, UIMessage } from 'ai';
import { z } from 'zod';
import type {
  AgentScope,
  BlackboardSnapshot,
  GraphIR,
  GraphMutation,
  SkillSummary,
} from '@secondloop/core';
import { applyMutations, validateGraph, validateTypes } from '@secondloop/core';
import { createCredentialResolver, type ResolvedModel } from '@secondloop/adapters-selfhost';
import type { Hono } from 'hono';
import type { Dependencies } from './deps.js';
import { listSkills } from './skills.js';
import { collectConflicts, describeNode, sanitizeMutations } from './agent.js';
import { resolveGraphId } from './workbench-routes.js';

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
    blackboard: {
      entries: snapshot.blackboard.entries,
      assetUris: Object.keys(snapshot.blackboard.assetUris),
    },
    diagnostics,
    issues: validateGraph(snapshot.graph).map((issue) => issue.message),
  };
}

/** The `list_skills` tool body. */
export function listSkillsForAgent(skills: readonly SkillSummary[]): Record<string, unknown> {
  return {
    skills: skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      executionTier: skill.executionTier,
      inputs: skill.inputs.map((port) => ({
        slot: port.slot,
        media: port.dataType.media,
        cardinality: port.dataType.cardinality,
      })),
      outputs: skill.outputs.map((port) => ({
        slot: port.slot,
        media: port.dataType.media,
        cardinality: port.dataType.cardinality,
      })),
      configKeys: skill.configSchema.map((field) => field.key),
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
  rawMutations: readonly GraphMutation[],
): ProposeToolResult {
  const sanitized = sanitizeMutations(rawMutations, snapshot.graph, snapshot.scope);
  if (sanitized.length === 0) {
    return {
      ok: false,
      error: '没有可应用的修改：mutations 为空，或全部引用了不存在 / 越权的节点。请基于 inspect_workflow 的节点 id 重新提交。',
    };
  }

  let applied;
  try {
    // Structural validation is postponed so its issues can be returned to the model rather
    // than thrown away as a 500.
    applied = applyMutations(snapshot.graph, sanitized, { validate: false });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const issues = validateGraph(applied.graph).map((issue) => issue.message);
  const diagnostics = validateTypes(applied.graph);
  const scopeIds = scopeNodeIds(snapshot, applied.graph);

  // An incompatible connection *inside* the edited scope is the proposal's own mistake, so
  // it must go back to the model. Damage flung onto an out-of-scope neighbour is reported as
  // a conflict and left for the operator to decide (widen the scope vs. abandon).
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
}

/**
 * The tools the model may call.
 *
 * `propose_workflow_changes` accepts the mutations as loosely-typed JSON on purpose: the
 * authoritative validation is `sanitizeMutations` + `applyMutations`, and re-declaring the
 * whole `GraphMutation` union as a zod schema here would be a second source of truth that
 * drifts from the type the rest of the app compiles against.
 */
export function createWorkflowAgentTools(snapshot: ChatSnapshot): ToolSet {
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
      description:
        '提交一份工作流修改方案。mutations 使用 GraphMutation 结构（addArtifact/addStep/connect/updateStep/removeNode 等）。工具会立即校验；若校验不通过会返回具体错误，请据此修正后再次提交。',
      inputSchema: z.object({
        summary: z.string().describe('一句话说明这次改了什么，用操作者的语言。'),
        mutations: z.array(z.unknown()).describe('GraphMutation 数组。'),
      }),
      execute: async (input: { summary: string; mutations: unknown[] }) =>
        proposeWorkflowChanges(snapshot, input.summary, input.mutations as GraphMutation[]),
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

function buildSystemPrompt(scope: AgentScope): string {
  const scopeLine =
    scope.kind === 'node'
      ? `本次仅限修改节点「${scope.nodeId}」本身（标签、类型、配置、端口、指令）；严禁新增/删除节点、改黑板或改连线。`
      : '本次可修改整个工作流（新增/删除节点、改连线、改黑板）。';
  return [
    '你是 SecondLoop 工作流编辑助手，用简体中文和操作者对话。',
    scopeLine,
    '你可以调用工具查看工作流（inspect_workflow）、查询技能（list_skills），并通过 propose_workflow_changes 提交修改方案。',
    '修改流程：先 inspect_workflow 了解现有节点与连线（必要时 list_skills 查端口契约），再 propose_workflow_changes 提交。',
    '如果 propose_workflow_changes 返回校验错误，请阅读错误、修正 mutations 后再次提交；不要假装已经应用。',
    '连线只能在 artifact 与 step 之间，slot 必须是接收方 step 声明的端口，技能 id 必须来自 list_skills。',
    '不要直接声称你改动了画布——真正的改动由操作者点击“预览 / 应用”完成。',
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
  const snapshot: ChatSnapshot = {
    graph: draft.graph,
    blackboard: draft.blackboard,
    revision: draft.revision,
    skills,
    scope: scope ?? { kind: 'graph' },
  };

  const result = streamText({
    model: buildModel(resolved),
    system: buildSystemPrompt(snapshot.scope),
    messages: modelMessages,
    tools: createWorkflowAgentTools(snapshot),
    // Five steps is enough for inspect → propose → (repair → propose) → summary while still
    // bounding a model that keeps retrying a broken proposal.
    stopWhen: stepCountIs(5),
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
