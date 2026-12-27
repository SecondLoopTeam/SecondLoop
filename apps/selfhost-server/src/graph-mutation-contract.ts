import {
  applyMutationsLenient,
  assertBusinessEnvKey,
  registrableDomain,
  skillDeclaresBrowserTools,
  type AccessAuditAction,
  type AccessAuditTargetKind,
  type GraphIR,
  type GraphMutation,
  type GraphMutationKind as CoreGraphMutationKind,
  type SkillSummary,
  type StepNode,
} from '@secondloop/core';

/**
 * The single source of truth for the `GraphMutation` contract shown to a model.
 *
 * Both the one-shot `/workbench/agent` prompt (`agent.ts`) and the streaming chat agent
 * (`agent-chat.ts`) render from here. Keeping it in one place is what stops the two
 * prompts from drifting — which is exactly how the streaming agent ended up with *no*
 * shape guidance at all and guessed `op` / `type` / `action` six times in a row.
 *
 * Field names below mirror `packages/core/src/contracts/graph.ts` and
 * `packages/core/src/contracts/mutation.ts` byte for byte. Do not rename a field here
 * without changing those types: a friendly prompt that names a field the real validator
 * does not know is worse than no prompt, because it makes the model confidently wrong.
 */

/**
 * Every legal `GraphMutation.kind`, ordered roughly as a builder emits them.
 *
 * This is the authoritative list a model is told about and that the structural validator
 * in `agent-chat.ts` checks against; add a kind here and both follow.
 */
export const GRAPH_MUTATION_KINDS = [
  'addArtifact',
  'addStep',
  'connect',
  'updateStep',
  'updateArtifactType',
  'setApproval',
  'setSourceInput',
  'setBlackboard',
  'disconnect',
  'removeNode',
  'forkSkillVariant',
  'promoteVariantToSkill',
  'exportLightToSkill',
] as const;

export type GraphMutationKind = (typeof GRAPH_MUTATION_KINDS)[number];

/**
 * Compile-time exhaustive check against the core union.
 *
 * Zero runtime cost: the record must name every `CoreGraphMutationKind`, so if
 * `packages/core` ever adds a 14th kind this stops compiling until the list above — and
 * the prompt, the structural validator and the shapes — are updated together. Each value is
 * typed as our local `GraphMutationKind`, so a typo or a missing local kind also fails.
 */
const CORE_KIND_COVERAGE: Record<CoreGraphMutationKind, GraphMutationKind> = {
  addArtifact: 'addArtifact',
  addStep: 'addStep',
  removeNode: 'removeNode',
  updateArtifactType: 'updateArtifactType',
  updateStep: 'updateStep',
  forkSkillVariant: 'forkSkillVariant',
  promoteVariantToSkill: 'promoteVariantToSkill',
  exportLightToSkill: 'exportLightToSkill',
  connect: 'connect',
  disconnect: 'disconnect',
  setApproval: 'setApproval',
  setSourceInput: 'setSourceInput',
  setBlackboard: 'setBlackboard',
};
void CORE_KIND_COVERAGE;

/**
 * Kinds whose payload carries a `nodeId` naming the single node it edits.
 *
 * Exported so the structural validator checks exactly this set instead of re-listing the
 * kinds inline (the review found that list copy-pasted in three places).
 */
export const MUTATION_KINDS_REQUIRING_NODE_ID: ReadonlySet<string> = new Set<string>([
  'removeNode',
  'updateArtifactType',
  'updateStep',
  'setApproval',
  'setSourceInput',
  'forkSkillVariant',
  'promoteVariantToSkill',
  'exportLightToSkill',
]);

/**
 * The kinds a *node-scoped* edit may use.
 *
 * Everything else rewires the graph as a whole (add/remove nodes, connections, blackboard),
 * so under `scope.kind === 'node'` those verbs widen the model's authority past the single
 * node the operator pointed at. Shared with `sanitizeMutations` in `agent.ts` so the prompt,
 * the structural check and the sanitizer cannot disagree about it.
 */
export const NODE_SCOPED_MUTATION_KINDS: ReadonlySet<string> = new Set<string>([
  'updateStep',
  'updateArtifactType',
  'setApproval',
  'setSourceInput',
  'forkSkillVariant',
  'promoteVariantToSkill',
  'exportLightToSkill',
]);

/**
 * Issue #83 P1-4: the verbs a *subtree linkage* proposal may use.
 *
 * Same as the node allow-list EXCEPT the two promotion verbs: they write a skill package to
 * `skills/` after the save and cannot be rolled back by `undoDraft`, so a 1B auto-applied
 * linkage must never trigger them without the operator's explicit action in the normal UI.
 */
export const SUBTREE_MUTATION_KINDS: ReadonlySet<string> = new Set<string>([
  'updateStep',
  'updateArtifactType',
  'setApproval',
  'setSourceInput',
  'forkSkillVariant',
]);

/**
 * One line of JSON per legal mutation shape, matching the real TypeScript types.
 *
 * `...` marks an optional or self-evident sub-object; every field that the validator
 * actually reads is spelled out. Note there is no `artifactType` and no `inlinePrompt` —
 * an artifact's carrier is `node.dataType` and a light step's prompt is
 * `node.lightSpec.prompt`. A `connect` names `edge.source` / `edge.target` / `edge.slot`,
 * not `edge.from` / `edge.to`.
 */
export const GRAPH_MUTATION_SHAPES: readonly string[] = [
  '- {"kind":"addArtifact","node":{"id","nodeType":"artifact","label","dataType":{"media","cardinality","semanticTag"?,"requiredFields"?,"mediaConstraints"?}}}',
  '- {"kind":"addStep","node":{"id","nodeType":"step","label","kind":"skill","executionTier","skillRef":{"skillId","skillVersion","variant"?},"itemExecutionMode"?:"parallel"|"serial","mcpServers"?:[{"serverId","allowedTools"?}],"allowCache"?:false,"inputs":[],"outputs":[],"config":{}}} // kind:"skill" 为公共技能直用（无 variant 即公共）；需微调公共步骤或使用 role=base 底板时，必须在同一批 mutations 中紧随其后追加 forkSkillVariant；自定义/无匹配步骤也可用 kind:"light"。kind:"skill" 挂载外部 MCP 时用顶层 node.mcpServers=[{serverId,allowedTools?}]（serverId 来自 list_mcp_servers，allowedTools 留空即开放该服务器已启用全部工具），allowCache 默认 false（实时不复用缓存；显式允许复用才设 true）；挂载外部 MCP 与顶层 mcp 互斥。逐条步骤的执行节奏写在顶层 node.itemExecutionMode（"parallel" 缺省=同时运行，"serial"=依次逐条），严禁写进 node.config.itemExecutionMode',
  '- {"kind":"addStep","node":{"id","nodeType":"step","label","kind":"light","executionTier":"fast","lightSpec":{"mode":"inline_prompt","prompt":"..."},"itemExecutionMode"?:"parallel"|"serial","inputs":[],"outputs":[],"config":{}}}',
  '- {"kind":"addStep","node":{"id","nodeType":"step","label","kind":"mcp","executionTier":"fast","mcp":{"serverId","toolName","arguments":{},"noCache"?},"itemExecutionMode"?:"parallel"|"serial","inputs":[],"outputs":[],"config":{}}} // 确定性 MCP 步骤：绑定只能写在顶层 mcp（serverId 来自 list_mcp_servers，参数结构先 get_mcp_tool_schema）；严禁写 config.mcp，参数值可用 {{param:key}}/{{asset:name}}/{{env:KEY}} 插值',
  '- {"kind":"connect","edge":{"source","target","slot","kind"?,"fanout"?:"element"|"whole","lineageInherit"?}}',
  '- {"kind":"updateStep","nodeId":"...","patch":{"label"?,"skillId"?,"variant"?,"config"?,"inputs"?,"outputs"?,"lightPrompt"?,"mcp"?,"mcpServers"?,"allowCache"?,"itemExecutionMode"?:"parallel"|"serial"}}',
  '- {"kind":"updateArtifactType","nodeId":"...","dataType":{"media","cardinality","semanticTag"?,"requiredFields"?,"mediaConstraints"?}} // 必须传完整 dataType；可用 requiredFields 给产物补齐/新增字段声明',
  '- {"kind":"setApproval","nodeId":"...","requiresApproval":true,"deliverable":false}',
  '- {"kind":"setSourceInput","nodeId":"...","value":...}',
  '- {"kind":"setBlackboard","entries"?:{key:value},"params"?:[{key,label?,type?,description?,secret}],"assets"?:[{slotId,name,mimeType?,sizeBytes?,purpose?,uploaded,uri?,contentSha256?}],"assetSlots"?:[{slotId,name,purpose?,uploaded:false}],"assetUris"?:{name:uri},"removeKeys"?:[key]}',
  '- {"kind":"disconnect","edgeId":"..."}',
  '- {"kind":"removeNode","nodeId":"..."}',
  '- {"kind":"forkSkillVariant","nodeId":"...","skillMarkdown":"...","scripts"?:{...},"inputs"?:[...],"outputs"?:[...]} // nodeId 必须已存在（或同一批前面 addStep 创建）且为 skill 步骤；skillMarkdown 必须非空（完整 SKILL.md 文本）；可带 scripts/inputs/outputs',
  '- {"kind":"promoteVariantToSkill","nodeId":"...","targetSkillId":"..."}',
  '- {"kind":"exportLightToSkill","nodeId":"...","targetSkillId":"..."}',
];

/**
 * The mutation-shape lines a prompt should show for one scope.
 *
 * A subtree linkage edit may only use `SUBTREE_MUTATION_KINDS`, so showing it the
 * add/remove/connect/setBlackboard/promote shapes contradicts `SUBTREE_LINKAGE_RULES` and
 * tempts the model into verbs that will be rejected. Filter by the shape's own `kind` so the
 * prompt and the validator agree; graph/node scopes keep the full list.
 */
export function graphMutationShapesForScope(
  scopeKind: 'graph' | 'node' | 'subtree',
): readonly string[] {
  if (scopeKind !== 'subtree') return GRAPH_MUTATION_SHAPES;
  return GRAPH_MUTATION_SHAPES.filter((shape) => {
    const match = /"kind":"([a-zA-Z]+)"/u.exec(shape);
    return match !== null && SUBTREE_MUTATION_KINDS.has(match[1] ?? '');
  });
}

/**
 * The invariants a proposal must satisfy; shared verbatim by both prompts.
 *
 * Deliberately unordered (`-`) and free of any streaming-only tool name: `agent.ts` is a
 * one-shot text completion with no tools, so mentioning `list_skills` / `inspect_workflow`
 * there would be confusing. Bullets also stop the numbering from colliding with the
 * numbered rules inside `SKILL_AUTHORING_RULES`.
 */
export const GRAPH_MUTATION_HARD_RULES: readonly string[] = [
  '- An edge must run between an artifact and a step, never step-to-step or artifact-to-artifact.',
  '- `slot` must be a port the receiving step actually declares (its `inputs` for artifact→step, its `outputs` for step→artifact).',
  '- Do not change any node outside your scope.',
  '- `connect.edge.source` / `target` are existing node ids, or ids you add earlier in the SAME mutation list.',
  '- Every step must declare at least one output port; a step that produces nothing fails validation.',
  '- `connect.edge.fanout` 仅是意图：源为 list、目标端口为 single 且需逐项处理时传 `"element"`，服务端据此推导；否则按 `whole`（整份列表作为一个输入），不传即 `whole`（旧图语义不变）。',
  '- `connect.edge.lineageInherit` 为布尔意图：为 `true` 时下游产物按源条目同源派生并沿用源条目的稳定标识（仅在 fanout=element 时有意义，缺省 false）。运行时的具体标识由系统推导，不会出现在连接或 mutation 中。',
  '- 逐条步骤的执行节奏只能写在步骤顶层 `itemExecutionMode`（`"parallel"` 缺省=同时运行，`"serial"`=依次逐条），严禁写进 `config.itemExecutionMode`；选 `serial` 时必须在建图说明里用大白话解释原因。',
];

/**
 * Issue #83 1B: the in-place-only rule for a subtree 「上下游联动对齐」 edit, shared verbatim
 * by the one-shot builder and the streaming chat prompts.
 *
 * The whole point of the subtree scope is to *widen* the single-node edit to the downstream
 * subtree while still forbidding structural surgery. Previously a model that tried to
 * `removeNode` + `addArtifact` + rewire got those verbs silently dropped, leaving a half-applied
 * batch that made the field warnings worse. So the prompt states plainly that only in-place
 * updates are legal, that `updateArtifactType` may carry a full `dataType` (including
 * `requiredFields`), and that a forbidden verb is a validation failure the model must correct.
 */
export const SUBTREE_LINKAGE_RULES: readonly string[] = [
  '- 子树联动只允许「原地更新已有节点」，可用的 kind 只有：updateStep / updateArtifactType / forkSkillVariant / setApproval / setSourceInput；严禁 addStep / addArtifact / removeNode / connect / disconnect / setBlackboard / promoteVariantToSkill / exportLightToSkill。',
  '- 不得通过删除节点再新增同 id、或重连边来“修好”对齐缺口；这类结构改动会被校验直接判定本轮失败并要求你改用原地更新。',
  '- 给产物补齐/新增字段声明用 updateArtifactType，nodeId 指向产物，dataType 传完整对象（media、cardinality 必填），并用 requiredFields 写出缺失字段（如 {"videos[].link":"string"}）；不要只传 { media, cardinality }。',
  '- 下游步骤需要某字段时，在该步骤对应输入端口 inputs[].dataType.requiredFields 声明该字段；上游产物/步骤必须真实声明同一路径（或更具体后代），否则仍算字段缺口。',
  '- 若本轮返回了上述禁止的结构改动，本轮校验会失败并给出修复提示；请据此改用允许的原地更新，不要原样重发。',
];

/**
 * The three-way step provenance rules plus meta-skill isolation, shared verbatim by the
 * one-shot builder prompt and the streaming chat prompt (Issue #51).
 *
 * The validator enforces these deterministically (`enforceStepProvenance`); the prompt
 * states them so the model emits the right shape on the first round instead of relying on
 * repair.
 */
export const STEP_PROVENANCE_RULES: readonly string[] = [
  '步骤来源三态分流与元技能隔离（校验层会确定性强制执行）：',
  '- 规划前先检索可用清单：精确匹配业务公共步骤（role=business）且无需微调（仅填写不改变任务本质的标准 config 参数）→ 直接 addStep 复用并保持「公共」，不要加 variant。',
  '- 业务公共步骤直用 vs 微调 fork：与现有公共步骤能力完全一致、仅填标准参数 → 直接 addStep（无 variant，公共）；需调整目标/规则/提示词/输出要求 → 在同一批 mutations 中 addStep 后紧跟 forkSkillVariant（skillMarkdown 基于该技能原文），落为本图私有「定制」步骤。',
  '- 通用能力底板（role=base，如 browser-agent）用于具体任务 → 必须落为本图定制：优先在同批 addStep 后紧跟 forkSkillVariant；若模型漏写，校验层会基于底板原文确定性自动派生（正常应主动输出）。',
  '- 浏览器类任务：若已有精确匹配的业务公共浏览器步骤优先直用；使用通用底板 `browser-agent` 时必须同批 `forkSkillVariant`。',
  '- 无匹配公共步骤且无需特定技能 → 使用 kind:"light" 创建「轻量」步骤，不要强绑无关公共步骤。',
  '- 系统元技能（role=meta）默认屏蔽，仅当用户明确要求创建或编辑技能包时才可使用；不得把元技能绑为普通业务步骤。',
  '- 绝不编造 skillId 或 variant.baseSkillId；kind:"skill" 的 skillRef.skillId 必须来自可用清单，不存在或已删除的 ID 会被校验拦截并触发修复重试。',
  '- kind:"skill" 且无 variant 即「公共」；业务公共步骤精确直用时必须保持无 variant，不要为了“保险”强行派生私有副本。',
  '- forkSkillVariant 的 nodeId 必须是图中已存在或同一批前面 addStep 创建的 skill 步骤，skillMarkdown 必须非空（可带 scripts/inputs/outputs）。',
];

/**
/**
 * The compact L1 view of one enabled MCP server (Issue #89 §6). This is the *only* thing both
 * build prompts carry by default: name, one-line purpose, status and an enabled-tool count. It
 * deliberately carries no tool schema, URL, command or credential. Shared verbatim by the
 * streaming chat agent (`agent-chat.ts`) and the one-shot builder (`agent.ts`) so the two cannot
 * drift.
 */
export interface McpDirectoryServer {
  id: string;
  name: string;
  description?: string;
  status: 'ready' | 'needs-auth' | 'disabled';
  enabledToolCount: number;
  /** Optional server instructions, truncated to ≤2KB before it ever reaches a prompt. */
  instructions?: string;
}

/** The most server `instructions` may contribute to a prompt, in characters (≤2KB). */
export const MCP_INSTRUCTIONS_MAX_CHARS = 2048;

/** Truncate server-supplied instructions so one verbose server cannot bloat every prompt. */
export function truncateMcpInstructions(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  return trimmed.length <= MCP_INSTRUCTIONS_MAX_CHARS
    ? trimmed
    : `${trimmed.slice(0, MCP_INSTRUCTIONS_MAX_CHARS - 1)}…`;
}

/** Render the injected L1 directory block (name + purpose + status + enabled-tool count only). */
export function describeMcpDirectoryForAgent(
  servers: readonly McpDirectoryServer[] | undefined,
): string {
  if (servers === undefined) return '';
  if (servers.length === 0) {
    return '当前没有已启用的 MCP 服务器。';
  }
  const statusLabel = (status: McpDirectoryServer['status']): string =>
    status === 'ready' ? '已就绪' : status === 'needs-auth' ? '授权已过期' : '已停用';
  const lines = servers.map((server) => {
    const purpose = server.description === undefined ? '' : `：${server.description}`;
    return `- ${server.name}（${statusLabel(server.status)}，已启用 ${String(server.enabledToolCount)} 个工具）${purpose}`;
  });
  return [
    '## 可用 MCP 服务器总目录（仅名称 / 用途 / 状态 / 已启用工具数，不含任何参数结构）',
    ...lines,
    '',
    '当用户提到外部系统 / 外部工具诉求时，先判断上方是否已有匹配的 MCP 服务器；需要具体工具时逐级探查（查服务器 → 检索/列工具 → 仅对最终要编排的 1~3 个工具加载完整参数结构），不要一次性索取全部工具定义。',
    '要新建确定性 MCP 步骤时，用 addStep 传 kind:"mcp" 与顶层 node.mcp = { serverId, toolName, arguments, noCache? }；参数值可用 {{param:key}} / {{asset:name}} / {{env:KEY}} 插值。切勿把 MCP 配置写进 node.config。',
  ].join('\n');
}

/**
 * Issue #157: two-layer decision guidance for per-item step scheduling (fan-out vs whole,
 * parallel vs serial) plus concrete positive/negative examples. Shared verbatim by the
 * one-shot builder (`agent.ts`) and the streaming chat prompt (`agent-chat.ts`).
 */
export const ITEM_EXECUTION_GUIDANCE: readonly string[] = [
  '逐条步骤与串并行决策准则（Issue #157，先判是否拆条，再判同时运行还是依次逐条）：',
  '- 第一层 · 何时拆成逐条步骤 vs 留作单步整体：条目互相独立、单条耗时较重或容易个别失败 → 拆成逐条步骤（上游 list → 目标 single 端口，connect 传 `fanout: "element"`）；前后强依赖（翻页/续写等必须按上一条结果继续）或极轻量批量处理（筛选/排序/汇总/短标题翻译）→ 留作单步整体（`fanout: "whole"` 或不拆）。',
  '- 第二层 · 拆成逐条后，何时选「同时运行（`parallel`）」vs「依次逐条（`serial`）」：纯文本分析、脚本、独立接口、公开无风控网页 → 默认 `itemExecutionMode: "parallel"`（缺省即 parallel）；共用同一登录账号的写操作（发评论/发私信/点赞/下单）或强风控易触发验证码/登录墙的站点 → 默认 `itemExecutionMode: "serial"`。',
  '- 选 `serial` 时，必须在建图说明（summary）里用大白话解释原因（例如「这些评论要用同一个登录账号发送，同时发容易触发平台风控和验证码，所以改成一条一条依次执行」），不能只写「按顺序执行」。',
  '- 逐条执行节奏只能写在步骤顶层 `node.itemExecutionMode` / `patch.itemExecutionMode`，严禁写进 `config.itemExecutionMode`；`"parallel"` 与 `"serial"` 可随时切换，不影响已有缓存与步骤定义。',
  '- 正例（list → single 逐项并发）：上游产物是 list，逐条步骤声明 single 输入端口，connect 写 { source, target, slot, fanout: "element" }；步骤节点写 `itemExecutionMode: "parallel"`（或省略使用缺省值），让互相独立的条目同时处理。',
  '- 反例（whole 整列表整体处理）：需要把整个列表一起排序/汇总/筛选，或翻页抓取必须基于上一页结果继续时，不要拆成逐条步骤；connect 用 `fanout: "whole"`（或不传 fanout），步骤直接接收整份列表作为一个输入整体处理。',
];

/**
 * Issue #93: how a model should choose between the two MCP-backed step kinds. Shared verbatim
 * by the streaming chat prompt (and available to the one-shot builder) so the selection guidance
 * has a single definition and cannot drift.
 */
export const MCP_STEP_SELECTION_GUIDANCE: readonly string[] = [
  'MCP 步骤选型指引（二选一，按任务形态判断；kind:"mcp" 与 mcpServers 互斥）：',
  '- 固定单动作、已知参数、只需要一个固定工具的结果 → 用 kind:"mcp"，顶层 node.mcp = { serverId, toolName, arguments, noCache? }（确定性调用，零模型 token，参数结构先 get_mcp_tool_schema）。',
  '- 开放式任务、需要按需自主组合多个工具／多台服务器的能力 → 用 kind:"skill" 并挂 node.mcpServers = [{ serverId, allowedTools? }]，由技能在运行时通过 MCP 元工具自主挑选与组合；allowCache 默认 false（实时调用、不复用缓存），仅当明确允许复用缓存时才设 true。',
  '- 不要给 kind:"mcp" 写 mcpServers，也不要给 kind:"skill" 写顶层 mcp；固定单动作就用 mcp，开放多工具自主组合就用 mcpServers。',
];

/**
 * Issue #93: describe a skill step's already-mounted MCP servers and cache switch, so an edit
 * agent can see the current mount when planning a change. Returns `''` for a step with no mount.
 */
export function describeStepMcpMounts(node: StepNode): string {
  const mounts = node.mcpServers;
  if (mounts === undefined || mounts.length === 0) return '';
  const servers = mounts
    .map((mount) =>
      mount.allowedTools === undefined || mount.allowedTools.length === 0
        ? mount.serverId
        : `${mount.serverId}[${mount.allowedTools.join(',')}]`,
    )
    .join('、');
  return `已挂载 MCP：${servers}；allowCache=${node.allowCache === true ? 'true' : 'false'}`;
}

/**
 * Issue #93: structural check of an `addStep` / `updateStep` `mcpServers` array plus the
 * `allowCache` boolean. Returns an actionable Chinese message or `null`. The mutual exclusion
 * with a top-level `mcp` and the skill/mcp kind split are enforced by the caller, which knows
 * the step kind.
 */
export function validateMcpMountsShape(
  mcpServers: unknown,
  allowCache: unknown,
  field: string,
): string | null {
  if (allowCache !== undefined && typeof allowCache !== 'boolean') {
    return `${field}.allowCache 必须是布尔值。`;
  }
  if (mcpServers === undefined) return null;
  if (!Array.isArray(mcpServers)) {
    return `${field}.mcpServers 必须是 [{ serverId, allowedTools? }] 数组（serverId 来自 list_mcp_servers）。`;
  }
  for (const [index, mount] of mcpServers.entries()) {
    if (!isPlainObject(mount)) {
      return `${field}.mcpServers[${String(index)}] 必须是 { serverId, allowedTools? } 对象。`;
    }
    const serverId = mount['serverId'];
    if (typeof serverId !== 'string' || serverId.trim() === '') {
      return `${field}.mcpServers[${String(index)}].serverId 必须是非空字符串（来自 list_mcp_servers）。`;
    }
    const allowedTools = mount['allowedTools'];
    if (allowedTools !== undefined) {
      if (
        !Array.isArray(allowedTools) ||
        allowedTools.some((tool) => typeof tool !== 'string' || tool.trim() === '')
      ) {
        return `${field}.mcpServers[${String(index)}].allowedTools 若提供必须是非空字符串数组。`;
      }
    }
  }
  return null;
}

/**
 * Issue #157: structural check for a step's `itemExecutionMode` and its forbidden
 * `config.itemExecutionMode` double-write. Returns an actionable Chinese message or `null`.
 * The scheduling mode lives only on the top-level node/patch field so toggling it never
 * changes the cache key or the step-definition fingerprint.
 */
export function validateItemExecutionModeShape(
  itemExecutionMode: unknown,
  config: unknown,
  field: string,
): string | null {
  if (isPlainObject(config) && Object.prototype.hasOwnProperty.call(config, 'itemExecutionMode')) {
    return `${field} 禁止把执行节奏写进 config（禁止 config.itemExecutionMode），请改用顶层 itemExecutionMode。`;
  }
  if (
    itemExecutionMode !== undefined &&
    itemExecutionMode !== 'parallel' &&
    itemExecutionMode !== 'serial'
  ) {
    return `${field}.itemExecutionMode 只能是 "parallel" 或 "serial"（当前为 ${JSON.stringify(itemExecutionMode ?? null)}）。`;
  }
  return null;
}

/**
 * How `setBlackboard` is meant to be used, shared verbatim by both prompts.
 *
 * The V2 blackboard keeps a physical split the model must respect: normal values go in
 * `entries`, sensitive values never do. A secret is declared with `params[].secret: true`
 * and its value is left for the operator to fill in the shared-settings rail; writing it into
 * `entries` is rejected because that would put a plaintext into every draft/run/undo JSON.
 */
export const SET_BLACKBOARD_USAGE: readonly string[] = [
  'setBlackboard 用于维护跨步骤共享设定（不是连线、不代替步骤的 inputs/outputs）：',
  '- entries：非敏感共享参数的键值对，如 {"brandTone":"克制专业"}。用户给了值才填；没给就只在 params 里登记、entries 留空。',
  '- params：参数元数据 [{key,label?,type?,description?,secret}]。secret 为 true 的参数必须在 entries 中留空（不写值），由用户在共享设定栏填写。',
  '- assets：已上传共享素材元数据 [{slotId,name,mimeType?,sizeBytes?,purpose?,uploaded:true,uri?,contentSha256?}]，复用已有素材或登记已上传文件。',
  '- assetSlots：待上传素材槽位 [{slotId,name,purpose?,uploaded:false}]，用于 AI 判断需要但尚未上传的固定参考文件（如品牌手册、Logo）。',
  '- removeKeys：要一次性从 entries/params/assets 删除的键名或 slotId 列表。',
  '- 相关步骤应在 prompt/config 里用 {{param:key}} / {{asset:name}} 显式引用这些共享设定，不要硬编码；需要输出字面量双花括号时用 \\{{ 转义。',
  '- 绝不在对话里向用户索取密码/密钥明文，也不要把敏感值写进 entries。',
];

/**
 * Bounds for a single `setBlackboard` payload, so a runaway model reply cannot append an
 * unbounded amount of state to a draft in one batch. Sized generously for real workflows.
 */
export const SET_BLACKBOARD_LIMITS = {
  maxEntries: 200,
  maxParams: 200,
  maxAssets: 200,
  maxRemoveKeys: 200,
  maxKeyLength: 128,
  maxValueLength: 100_000,
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function validParamType(value: unknown): boolean {
  return value === 'string' || value === 'number' || value === 'boolean' || value === 'json';
}

/** Structural result of a `setBlackboard` check: an actionable Chinese message or `null`. */
export interface SetBlackboardCheckContext {
  /**
   * Keys already known to be secret in the current snapshot. An `entries` write to one of
   * these is rejected here too, so a plaintext cannot slip in under a previously-declared
   * secret even if the model omits the `params` metadata in this batch.
   */
  secretKeys?: Iterable<string>;
}

/**
 * Field-level validation for one `setBlackboard` payload (Issue #33).
 *
 * Returns a Chinese correction naming the exact defect, or `null` when the payload is a
 * well-shaped shared-settings patch. Structural only: it does not touch the graph or a
 * stored snapshot beyond the `secretKeys` hint, so both the one-shot sanitiser and the
 * streaming `validateMutationStructure` can share it.
 */
export function validateSetBlackboardShape(
  record: Record<string, unknown>,
  context: SetBlackboardCheckContext = {},
): string | null {
  const limits = SET_BLACKBOARD_LIMITS;

  const rawEntries = record['entries'];
  if (rawEntries !== undefined) {
    if (!isPlainObject(rawEntries)) return 'setBlackboard 的 entries 必须是键值对对象。';
    const keys = Object.keys(rawEntries);
    if (keys.length > limits.maxEntries) {
      return `setBlackboard 的 entries 最多 ${String(limits.maxEntries)} 项。`;
    }
    for (const key of keys) {
      if (key === '' || key.length > limits.maxKeyLength) {
        return `setBlackboard 的 entries 键名不能为空且不得超过 ${String(limits.maxKeyLength)} 个字符。`;
      }
      const value = rawEntries[key];
      if (typeof value === 'string' && value.length > limits.maxValueLength) {
        return `setBlackboard 的 entries["${key}"] 值过长（上限 ${String(limits.maxValueLength)} 字符）。`;
      }
    }
  }

  const rawParams = record['params'];
  const paramKeys = new Set<string>();
  const secretKeys = new Set<string>([...(context.secretKeys ?? [])]);
  if (rawParams !== undefined) {
    if (!Array.isArray(rawParams)) return 'setBlackboard 的 params 必须是数组。';
    if (rawParams.length > limits.maxParams) {
      return `setBlackboard 的 params 最多 ${String(limits.maxParams)} 项。`;
    }
    for (const [index, candidate] of rawParams.entries()) {
      if (!isPlainObject(candidate)) return `setBlackboard 的 params[${String(index)}] 必须是对象。`;
      const key = candidate['key'];
      if (!nonEmptyString(key)) return `setBlackboard 的 params[${String(index)}].key 必须是非空字符串。`;
      if (key.length > limits.maxKeyLength) {
        return `setBlackboard 的参数键名不得超过 ${String(limits.maxKeyLength)} 个字符。`;
      }
      if (paramKeys.has(key)) return `setBlackboard 的参数键名重复："${key}"。`;
      paramKeys.add(key);
      if (typeof candidate['secret'] !== 'boolean') {
        return `setBlackboard 的 params["${key}"].secret 必须是布尔值。`;
      }
      if (candidate['secret'] === true) secretKeys.add(key);
      if (candidate['type'] !== undefined && !validParamType(candidate['type'])) {
        return `setBlackboard 的 params["${key}"].type 必须是 string|number|boolean|json。`;
      }
      for (const field of ['label', 'description'] as const) {
        if (candidate[field] !== undefined && typeof candidate[field] !== 'string') {
          return `setBlackboard 的 params["${key}"].${field} 必须是字符串。`;
        }
      }
    }
  }

  const assetIds = new Set<string>();
  const validateAssets = (raw: unknown, field: 'assets' | 'assetSlots'): string | null => {
    if (raw === undefined) return null;
    if (!Array.isArray(raw)) return `setBlackboard 的 ${field} 必须是数组。`;
    if (raw.length > limits.maxAssets) {
      return `setBlackboard 的 ${field} 最多 ${String(limits.maxAssets)} 项。`;
    }
    for (const [index, candidate] of raw.entries()) {
      if (!isPlainObject(candidate)) return `setBlackboard 的 ${field}[${String(index)}] 必须是对象。`;
      const slotId = candidate['slotId'];
      if (!nonEmptyString(slotId)) {
        return `setBlackboard 的 ${field}[${String(index)}].slotId 必须是非空字符串。`;
      }
      if (slotId.length > limits.maxKeyLength) {
        return `setBlackboard 的素材标识不得超过 ${String(limits.maxKeyLength)} 个字符。`;
      }
      if (assetIds.has(slotId)) return `setBlackboard 的素材槽位标识重复："${slotId}"。`;
      assetIds.add(slotId);
      if (!nonEmptyString(candidate['name'])) {
        return `setBlackboard 的 ${field}["${slotId}"].name 必须是非空字符串。`;
      }
      // `assets` describe an uploaded file, so `uploaded` is required and typically true.
      // `assetSlots` describe a pending slot: `uploaded` may be omitted (normalised to false)
      // but may never be true, otherwise the "待上传" card would be a lie.
      if (field === 'assets') {
        if (typeof candidate['uploaded'] !== 'boolean') {
          return `setBlackboard 的 assets["${slotId}"].uploaded 必须是布尔值。`;
        }
      } else {
        if (candidate['uploaded'] !== undefined && typeof candidate['uploaded'] !== 'boolean') {
          return `setBlackboard 的 assetSlots["${slotId}"].uploaded 必须是布尔值。`;
        }
        if (candidate['uploaded'] === true) {
          return `setBlackboard 的 assetSlots 只能创建待上传槽位（uploaded 必须为 false）。`;
        }
      }
      if (candidate['sizeBytes'] !== undefined) {
        const size = candidate['sizeBytes'];
        if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
          return `setBlackboard 的 ${field}["${slotId}"].sizeBytes 必须是非负数字。`;
        }
      }
      for (const optional of ['mimeType', 'purpose', 'uri', 'contentSha256'] as const) {
        if (candidate[optional] !== undefined && typeof candidate[optional] !== 'string') {
          return `setBlackboard 的 ${field}["${slotId}"].${optional} 必须是字符串。`;
        }
      }
    }
    return null;
  };
  const assetsError = validateAssets(record['assets'], 'assets');
  if (assetsError !== null) return assetsError;
  const slotsError = validateAssets(record['assetSlots'], 'assetSlots');
  if (slotsError !== null) return slotsError;

  const rawRemove = record['removeKeys'];
  if (rawRemove !== undefined) {
    if (!Array.isArray(rawRemove)) return 'setBlackboard 的 removeKeys 必须是字符串数组。';
    if (rawRemove.length > limits.maxRemoveKeys) {
      return `setBlackboard 的 removeKeys 最多 ${String(limits.maxRemoveKeys)} 项。`;
    }
    for (const key of rawRemove) {
      if (!nonEmptyString(key)) return 'setBlackboard 的 removeKeys 每项必须是非空字符串。';
    }
  }

  const rawAssetUris = record['assetUris'];
  if (rawAssetUris !== undefined) {
    if (!isPlainObject(rawAssetUris)) {
      return 'setBlackboard 的 assetUris 必须是 {名称: 存储键} 对象。';
    }
    for (const [name, uri] of Object.entries(rawAssetUris)) {
      if (!nonEmptyString(name)) return 'setBlackboard 的 assetUris 键名必须是非空字符串。';
      if (typeof uri !== 'string') {
        return `setBlackboard 的 assetUris["${name}"] 必须是字符串。`;
      }
    }
  }

  if (isPlainObject(rawEntries) && secretKeys.size > 0) {
    for (const key of secretKeys) {
      if (!Object.prototype.hasOwnProperty.call(rawEntries, key)) continue;
      const value = rawEntries[key];
      if (value !== undefined && value !== null && value !== '') {
        return `敏感参数 "${key}" 的值不能写入 entries，请改用 params 标记 secret:true 并在共享设定栏填写。`;
      }
    }
  }

  return null;
}


/* ------------------------------------------------------------------------------------------
 * Issue #47 WP3 — agent safety gates & 3A account-selection rules
 *
 * Everything below is pure: the tool handlers in `agent-chat.ts`, the one-shot prompt in
 * `agent.ts` and the streaming proposal check all call these same functions, so the security
 * red lines and the "never silently pick the newest account" rule have one definition.
 * ---------------------------------------------------------------------------------------- */

/** The account metadata 3A needs: no login state, no ciphertext, no owner ids. */
export interface AccountBindingMeta {
  profileKey: string;
  alias: string;
  domainBindings: readonly string[];
  status: 'active' | 'expired' | 'pending_login';
  legacyAuto?: boolean;
}

/** One candidate the user can choose between when a site has multiple accounts (3A). */
export interface AccountSelectionCandidate {
  profileKey: string;
  alias: string;
  status: 'active' | 'expired' | 'pending_login';
}

/** The pure verdict of {@link resolveStepAccountSelection}. */
export type AccountSelectionResolution =
  | {
      ok: true;
      selection: 'bound' | 'auto';
      profileKey: string;
      account: AccountBindingMeta;
      warning?: string;
    }
  | { ok: true; selection: 'none'; profileKey: null }
  | { ok: false; selection: 'selection_required'; error: string; candidates: AccountSelectionCandidate[] }
  | { ok: false; selection: 'invalid'; error: string; candidates: AccountSelectionCandidate[] };

/** A forbidden field found in an agent payload / mutation (never carries the value). */
export interface ForbiddenAgentPayloadViolation {
  reason: string;
  /** The offending field name only — never a value. */
  field: string;
  auditAction?: AccessAuditAction;
  auditTargetKind?: AccessAuditTargetKind;
}

const AGENT_PAYLOAD_STATE_FIELDS: Readonly<Record<string, { reason: string; action: AccessAuditAction; kind: AccessAuditTargetKind }>> = {
  encryptedstateblob: {
    reason: 'Agent 不得写入网站登录态密文（encrypted_state_blob）',
    action: 'account.login',
    kind: 'browser_account',
  },
  encryptedblob: {
    reason: 'Agent 不得写入网站登录态密文',
    action: 'account.login',
    kind: 'browser_account',
  },
  stateblob: {
    reason: 'Agent 不得写入网站登录态密文',
    action: 'account.login',
    kind: 'browser_account',
  },
  loginstate: {
    reason: 'Agent 不得读取、写入或导出网站登录态内部数据',
    action: 'account.login',
    kind: 'browser_account',
  },
  loginstateblob: {
    reason: 'Agent 不得读取、写入或导出网站登录态内部数据',
    action: 'account.login',
    kind: 'browser_account',
  },
  cookiejar: {
    reason: 'Agent 不得读取、写入或导出网站登录态内部数据',
    action: 'account.login',
    kind: 'browser_account',
  },
  cookies: {
    reason: 'Agent 不得读取、写入或导出网站登录态内部数据',
    action: 'account.login',
    kind: 'browser_account',
  },
  cookie: {
    reason: 'Agent 不得读取、写入或导出网站登录态内部数据',
    action: 'account.login',
    kind: 'browser_account',
  },
  localstorage: {
    reason: 'Agent 不得读取、写入或导出网站登录态内部数据',
    action: 'account.login',
    kind: 'browser_account',
  },
  sessionstorage: {
    reason: 'Agent 不得读取、写入或导出网站登录态内部数据',
    action: 'account.login',
    kind: 'browser_account',
  },
  indexeddb: {
    reason: 'Agent 不得读取、写入或导出网站登录态内部数据',
    action: 'account.login',
    kind: 'browser_account',
  },
  storagestate: {
    reason: 'Agent 不得读取、写入或导出网站登录态内部数据',
    action: 'account.login',
    kind: 'browser_account',
  },
  completelogin: {
    reason: 'Agent 不得伪造完成登录或直接标记登录成功',
    action: 'account.login',
    kind: 'browser_account',
  },
  completeloginflag: {
    reason: 'Agent 不得伪造完成登录或直接标记登录成功',
    action: 'account.login',
    kind: 'browser_account',
  },
  markloggedin: {
    reason: 'Agent 不得伪造完成登录或直接标记登录成功',
    action: 'account.login',
    kind: 'browser_account',
  },
  loginsucceeded: {
    reason: 'Agent 不得伪造完成登录或直接标记登录成功',
    action: 'account.login',
    kind: 'browser_account',
  },
  logincomplete: {
    reason: 'Agent 不得伪造完成登录或直接标记登录成功',
    action: 'account.login',
    kind: 'browser_account',
  },
  fakelogin: {
    reason: 'Agent 不得伪造完成登录或直接标记登录成功',
    action: 'account.login',
    kind: 'browser_account',
  },
  forcelogin: {
    reason: 'Agent 不得伪造完成登录或直接标记登录成功',
    action: 'account.login',
    kind: 'browser_account',
  },
};

const AGENT_PAYLOAD_ACTION_FIELDS: Readonly<Record<string, { reason: string; action: AccessAuditAction; kind: AccessAuditTargetKind }>> = {
  delete: {
    reason: 'Agent 不得删除已有环境变量或网站账号环境',
    action: 'env.delete',
    kind: 'env_var',
  },
  remove: {
    reason: 'Agent 不得删除已有环境变量或网站账号环境',
    action: 'env.delete',
    kind: 'env_var',
  },
  purge: {
    reason: 'Agent 不得删除已有环境变量或网站账号环境',
    action: 'env.delete',
    kind: 'env_var',
  },
  destroy: {
    reason: 'Agent 不得删除已有环境变量或网站账号环境',
    action: 'env.delete',
    kind: 'env_var',
  },
  revoke: {
    reason: 'Agent 不得删除或作废已有环境变量或网站账号环境',
    action: 'account.delete',
    kind: 'browser_account',
  },
  reveal: {
    reason: 'Agent 不得读取敏感环境变量明文',
    action: 'env.reveal',
    kind: 'env_var',
  },
  revealsecret: {
    reason: 'Agent 不得读取敏感环境变量明文',
    action: 'env.reveal',
    kind: 'env_var',
  },
  revealvalue: {
    reason: 'Agent 不得读取敏感环境变量明文',
    action: 'env.reveal',
    kind: 'env_var',
  },
  export: {
    reason: 'Agent 不得导出敏感环境变量或网站登录态',
    action: 'env.reveal',
    kind: 'env_var',
  },
  exportstate: {
    reason: 'Agent 不得导出敏感环境变量或网站登录态',
    action: 'env.reveal',
    kind: 'env_var',
  },
  exportcookies: {
    reason: 'Agent 不得导出敏感环境变量或网站登录态',
    action: 'env.reveal',
    kind: 'env_var',
  },
  dumpstate: {
    reason: 'Agent 不得导出敏感环境变量或网站登录态',
    action: 'env.reveal',
    kind: 'env_var',
  },
  downloadstate: {
    reason: 'Agent 不得导出敏感环境变量或网站登录态',
    action: 'env.reveal',
    kind: 'env_var',
  },
  profilekey: {
    reason: '网站账号环境的 profileKey 创建后永久不可变，Agent 不得指定或修改',
    action: 'account.login',
    kind: 'browser_account',
  },
};

function normalizeAgentPayloadFieldName(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9.]/gu, '');
}

/**
 * Scan an agent payload / mutation for a forbidden field name.
 *
 * Deliberately key-name only: a superset heuristic that never echoes a value, so the error and
 * audit record can carry the action and key name without any chance of leaking a secret.
 *
 * `actionIntent` enables the delete / reveal / export / profileKey rules. Graph mutations pass
 * `false` so a legitimate blackboard entry literally named `delete` is not misread as an
 * instruction to delete an environment variable; the tool inputs (which have a fixed shape)
 * pass `true`.
 */
export function findForbiddenAgentPayload(
  payload: unknown,
  options: { actionIntent?: boolean; seen?: WeakSet<object> } = {},
): ForbiddenAgentPayloadViolation | null {
  if (payload === null || typeof payload !== 'object') return null;
  const seen = options.seen ?? new WeakSet<object>();
  if (seen.has(payload)) return null;
  seen.add(payload);
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const hit = findForbiddenAgentPayload(item, { ...options, seen });
      if (hit !== null) return hit;
    }
    return null;
  }
  const actionIntent = options.actionIntent ?? false;
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    const normalized = normalizeAgentPayloadFieldName(key);
    if (key === 'process.env' || normalized === 'process.env') {
      return {
        reason: '不得将宿主机 process.env 透传给沙盒或暴露给 Agent',
        field: key,
        auditAction: 'env.read',
        auditTargetKind: 'env_var',
      };
    }
    const stateHit = AGENT_PAYLOAD_STATE_FIELDS[normalized];
    if (stateHit !== undefined) {
      return {
        reason: stateHit.reason,
        field: key,
        auditAction: stateHit.action,
        auditTargetKind: stateHit.kind,
      };
    }
    if (actionIntent) {
      const actionHit = AGENT_PAYLOAD_ACTION_FIELDS[normalized];
      if (actionHit !== undefined) {
        return {
          reason: actionHit.reason,
          field: key,
          auditAction: actionHit.action,
          auditTargetKind: actionHit.kind,
        };
      }
    }
    const nested = findForbiddenAgentPayload(value, { ...options, seen });
    if (nested !== null) return nested;
  }
  return null;
}

/**
 * Validate the `config` of an addStep / updateStep mutation for the env-binding contract.
 *
 * Returns an actionable Chinese message or `null`. Catches forbidden login-state fields, a
 * malformed `envBindings`, and host process env names smuggled in as binding keys.
 */
export function validateStepConfigForAgent(config: unknown): string | null {
  if (config === undefined) return null;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return '步骤 config 必须是对象。';
  }
  const forbidden = findForbiddenAgentPayload(config, { actionIntent: false });
  if (forbidden !== null) return forbidden.reason;
  const record = config as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, 'itemExecutionMode')) {
    return 'config.itemExecutionMode 不合法：逐条执行节奏只能写在步骤顶层的 itemExecutionMode 字段，禁止写入 config.itemExecutionMode。';
  }
  const bindings = record['envBindings'];
  if (bindings !== undefined) {
    if (typeof bindings !== 'object' || bindings === null || Array.isArray(bindings)) {
      return 'config.envBindings 必须是「环境变量键名 → { kind, ref }」对象。';
    }
    for (const [key, value] of Object.entries(bindings as Record<string, unknown>)) {
      if (key.trim() === '') return 'config.envBindings 的键名不能为空。';
      try {
        assertBusinessEnvKey(key);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return `config.envBindings["${key}"] 必须是 { kind, ref } 对象。`;
      }
      const binding = value as Record<string, unknown>;
      const kind = binding['kind'];
      if (kind !== 'plain' && kind !== 'secret') {
        return `config.envBindings["${key}"].kind 必须是 "plain" 或 "secret"。`;
      }
      const ref = binding['ref'];
      if (typeof ref !== 'string' || ref.trim() === '') {
        return `config.envBindings["${key}"].ref 必须是非空字符串。`;
      }
    }
  }
  const profileKey = record['browserProfileKey'];
  if (profileKey !== undefined && typeof profileKey !== 'string') {
    return 'config.browserProfileKey 必须是字符串。';
  }
  return null;
}

/**
 * Reject an `envBindings[k].kind` that disagrees with the variable's real stored kind (P0-1 #3).
 *
 * A step may bind a global key (the `ref`) and declare a kind, but it must not declare a stored
 * secret as `plain` — that would be used downstream to route the decrypted value into the plain
 * channel. Unknown refs (e.g. a vaultId from the workflow's own `secretRefs`) are skipped: the
 * executor still forces those through the secret channel by the store's authoritative kind.
 */
export function validateEnvBindingKinds(
  mutations: readonly GraphMutation[],
  environment: readonly { key: string; kind: 'plain' | 'secret' }[] | undefined,
): string | null {
  if (environment === undefined || environment.length === 0) return null;
  const kindByKey = new Map(environment.map((entry) => [entry.key, entry.kind] as const));
  const check = (config: unknown, where: string): string | null => {
    if (!isPlainRecord(config)) return null;
    const bindings = config['envBindings'];
    if (!isPlainRecord(bindings)) return null;
    for (const [localKey, raw] of Object.entries(bindings)) {
      if (!isPlainRecord(raw)) continue;
      const kind = raw['kind'];
      const ref = raw['ref'];
      if (kind !== 'plain' && kind !== 'secret') continue;
      const refKind = typeof ref === 'string' ? kindByKey.get(ref) : undefined;
      const localKind = kindByKey.get(localKey);
      // Check the ref's real kind first (unchanged R1 rule), then refuse the cross-key aliasing
      // where a plain binding's localKey is itself a stored secret (R2-P0-1):
      // `{ "S": { kind: "plain", ref: "P" } }` must not reuse the secret name `S` as a plain
      // local alias even though its `ref` is a genuine plain variable.
      const realKind = refKind ?? localKind;
      if (realKind !== undefined && realKind !== kind) {
        return `${where} 的环境变量绑定「${localKey}」声明为 ${kind}，但变量 ${String(ref ?? localKey)} 的真实类型是 ${realKind}；不得把真实${realKind === 'secret' ? '敏感' : '普通'}变量降级为 ${kind}。`;
      }
      if (kind === 'plain' && localKind === 'secret') {
        return `${where} 的环境变量绑定「${localKey}」把真实敏感变量 ${localKey} 声明为 plain；敏感变量不得进入普通通道。`;
      }
    }
    return null;
  };
  for (const mutation of mutations) {
    if (!isPlainRecord(mutation)) continue;
    const kind = mutation['kind'];
    if (kind === 'addStep') {
      const node = mutation['node'];
      if (isPlainRecord(node)) {
        const error = check(node['config'], `节点 ${String(node['id'] ?? '')}`);
        if (error !== null) return error;
      }
    } else if (kind === 'updateStep') {
      const patch = mutation['patch'];
      if (isPlainRecord(patch)) {
        const error = check(patch['config'], `步骤 ${String(mutation['nodeId'] ?? '')}`);
        if (error !== null) return error;
      }
    }
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toRegistrableDomainList(hosts: readonly string[]): string[] {
  const out: string[] = [];
  for (const host of hosts) {
    const domain = registrableDomain(host);
    if (domain !== null && !out.includes(domain)) out.push(domain);
  }
  return out;
}

function accountDomainsOf(account: AccountBindingMeta): string[] {
  const hosts: string[] = [...account.domainBindings];
  if (account.legacyAuto === true && account.profileKey.startsWith('auto.')) {
    hosts.push(account.profileKey.slice('auto.'.length));
  }
  return toRegistrableDomainList(hosts);
}

function groupAccountsByDomain(
  accounts: readonly AccountBindingMeta[],
): Map<string, AccountBindingMeta[]> {
  const groups = new Map<string, AccountBindingMeta[]>();
  for (const account of accounts) {
    for (const domain of accountDomainsOf(account)) {
      const group = groups.get(domain);
      if (group === undefined) groups.set(domain, [account]);
      else group.push(account);
    }
  }
  return groups;
}

function toAccountCandidates(accounts: readonly AccountBindingMeta[]): AccountSelectionCandidate[] {
  return accounts.map((account) => ({
    profileKey: account.profileKey,
    alias: account.alias,
    status: account.status,
  }));
}

function configTargetDomains(config: Record<string, unknown>, groups: Map<string, AccountBindingMeta[]>): string[] {
  const hosts: string[] = [];
  for (const key of ['targetUrl', 'url'] as const) {
    const raw = config[key];
    if (typeof raw === 'string' && raw.trim() !== '') hosts.push(raw.trim());
  }
  for (const key of ['domainBindings', 'allowedDomains'] as const) {
    const raw = config[key];
    if (Array.isArray(raw)) {
      for (const entry of raw) if (typeof entry === 'string') hosts.push(entry);
    }
  }
  const explicit = toRegistrableDomainList(hosts);
  if (explicit.length > 0) return explicit;
  // Browser steps in this app put the start URL / site name in `objective` (no targetUrl),
  // so read URLs and known account domains out of it before deciding whether 3A applies.
  const objective = typeof config['objective'] === 'string' ? config['objective'] : '';
  if (objective === '') return [];
  const urls = objective.match(/https?:\/\/[^\s"'<>]+/giu) ?? [];
  const fromUrls = toRegistrableDomainList(urls);
  const lower = objective.toLowerCase();
  const mentioned = [...groups.keys()].filter((domain) => lower.includes(domain));
  return [...new Set([...fromUrls, ...mentioned])];
}

function selectionRequired(
  node: StepNode,
  domain: string,
  group: readonly AccountBindingMeta[],
): AccountSelectionResolution {
  const aliases = group.map((account) => account.alias).join('、');
  const options = group.map((account) => `${account.alias}(${account.profileKey})`).join('、');
  return {
    ok: false,
    selection: 'selection_required',
    error: `步骤「${node.label}」未指定网站账号，站点 ${domain} 下有多个账号（${aliases}），请让用户明确选择其中一个：${options}`,
    candidates: toAccountCandidates(group),
  };
}

/**
 * Resolve the browser account for one step (3A).
 *
 * - explicit `config.browserProfileKey` → bound (unknown key is an actionable error);
 * - one account on the targeted site (or one account workspace-wide) → auto-inherited;
 * - two or more accounts on the targeted site (including legacy `auto.<domain>` rows) →
 *   `selection_required` with the candidate list; never silently pick the newest one;
 * - `accounts === undefined` (no metadata wired) → no enforcement, returns `none`.
 */
export function resolveStepAccountSelection(
  node: StepNode,
  accounts: readonly AccountBindingMeta[] | undefined,
): AccountSelectionResolution {
  if (accounts === undefined) return { ok: true, selection: 'none', profileKey: null };
  const rawBound = node.config['browserProfileKey'];
  const boundKey = typeof rawBound === 'string' ? rawBound.trim() : '';
  if (boundKey !== '') {
    const account = accounts.find((candidate) => candidate.profileKey === boundKey);
    if (account === undefined) {
      return {
        ok: false,
        selection: 'invalid',
        error: `步骤「${node.label}」绑定的网站账号 ${boundKey} 不存在，请从网站账号环境列表中选择一个真实账号`,
        candidates: toAccountCandidates(accounts),
      };
    }
    const warning =
      account.status === 'pending_login'
        ? `网站账号「${account.alias}」尚未登录，请引导用户前往 设置中心 → 网站账号环境 完成交互式登录`
        : account.status === 'expired'
          ? `网站账号「${account.alias}」登录态已过期，请引导用户前往 设置中心 → 网站账号环境 重新登录`
          : undefined;
    return {
      ok: true,
      selection: 'bound',
      profileKey: account.profileKey,
      account,
      ...(warning === undefined ? {} : { warning }),
    };
  }
  if (accounts.length === 0) return { ok: true, selection: 'none', profileKey: null };
  const groups = groupAccountsByDomain(accounts);
  const targets = configTargetDomains(node.config, groups);
  if (targets.length === 0) {
    if (groups.size === 1) {
      const entry = [...groups.entries()][0];
      if (entry !== undefined) {
        const [domain, group] = entry;
        if (group.length >= 2) return selectionRequired(node, domain, group);
        const only = group[0];
        if (only !== undefined) {
          return { ok: true, selection: 'auto', profileKey: only.profileKey, account: only };
        }
      }
    }
    if (accounts.length === 1) {
      const only = accounts[0];
      if (only !== undefined) {
        return { ok: true, selection: 'auto', profileKey: only.profileKey, account: only };
      }
    }
    return { ok: true, selection: 'none', profileKey: null };
  }
  for (const domain of targets) {
    const group = accounts.filter((account) => accountDomainsOf(account).includes(domain));
    if (group.length >= 2) return selectionRequired(node, domain, group);
  }
  const matched: AccountBindingMeta[] = [];
  for (const domain of targets) {
    for (const account of accounts) {
      if (accountDomainsOf(account).includes(domain) && !matched.includes(account)) matched.push(account);
    }
  }
  if (matched.length === 1) {
    const only = matched[0];
    if (only !== undefined) {
      return { ok: true, selection: 'auto', profileKey: only.profileKey, account: only };
    }
  }
  return { ok: true, selection: 'none', profileKey: null };
}

/** True when a step's skill declares controlled browser tools. */
export function isBrowserStepNode(node: StepNode, skills: readonly SkillSummary[]): boolean {
  if (node.kind !== 'skill') return false;
  const skill = skills.find((candidate) => candidate.name === node.skillRef?.skillId);
  if (skill === undefined) return false;
  return skillDeclaresBrowserTools(skill.allowedTools);
}

/** One node in a proposal whose account binding needs an explicit user choice. */
export interface ProposalAccountBindingViolation {
  nodeId: string;
  error: string;
  candidates: AccountSelectionCandidate[];
}

/**
 * Validate the 3A account rule for every step a proposal touches.
 *
 * Runs against the would-be graph so an `addStep` with `browserProfileKey` already set passes,
 * while an unbound browser step on a multi-account site is rejected with the candidates to
 * choose from. Returns `[]` when no account metadata is supplied (legacy callers keep working).
 */
export function validateProposalAccountBindings(params: {
  graph: GraphIR;
  mutations: readonly GraphMutation[];
  accounts?: readonly AccountBindingMeta[];
  skills: readonly SkillSummary[];
}): ProposalAccountBindingViolation[] {
  const { graph, mutations, accounts, skills } = params;
  if (accounts === undefined) return [];
  let next: GraphIR;
  try {
    next = applyMutationsLenient(graph, mutations, { validate: false }).graph;
  } catch {
    return [];
  }
  const touched = new Set<string>();
  for (const mutation of mutations) {
    if (!isPlainRecord(mutation)) continue;
    const kind = mutation['kind'];
    if (kind === 'addStep') {
      const node = mutation['node'];
      if (isPlainRecord(node) && typeof node['id'] === 'string') touched.add(node['id']);
    } else if (kind === 'updateStep') {
      const nodeId = mutation['nodeId'];
      if (typeof nodeId === 'string') touched.add(nodeId);
    }
  }
  const violations: ProposalAccountBindingViolation[] = [];
  for (const node of next.nodes) {
    if (node.nodeType !== 'step') continue;
    if (!touched.has(node.id)) continue;
    if (!isBrowserStepNode(node, skills)) continue;
    const resolution = resolveStepAccountSelection(node, accounts);
    if (!resolution.ok) {
      violations.push({ nodeId: node.id, error: resolution.error, candidates: resolution.candidates });
    }
  }
  return violations;
}

/**
 * Field-fidelity rules for step objectives and artifact contracts; shared verbatim by both
 * prompts.
 *
 * Without these the model reads "最新 20 个" as "also collect publish time and sort by it",
 * which turns a list page that already shows every requested field into a forced visit to
 * each item's detail page. The rules only forbid fields the operator did not name; they
 * never remove a field the operator actually asked for.
 */
export const OBJECTIVE_FIDELITY_RULES: readonly string[] = [
  'Objective 字段忠实性（适用于每个步骤的 objective 与产物 requiredFields / 契约；只保留用户明确点名的字段）：',
  '- 只把用户在原话中明确点名的字段写进 objective 与 requiredFields / 契约；不得自行追加列表页通常不展示、会逼迫逐条进详情页的附加字段（例如发布时间、评论数/转发数、作者简介、正文全文等）。',
  '- 用户说「最新 N 条 / 前 N 条」时，按页面展示顺序取前 N 条即可，不要先去查发布时间再排序；只有用户明确要求「按时间排序 / 要发布时间」时才允许出现时间字段。',
  '- 若某字段确需但仅详情页可见，宁可让 objective 写「列表页可见字段优先，缺失字段标注 null 并说明」，也不要把「必须逐条采集该字段」写成硬要求。',
];

/**
 * A minimal, fully-valid end-to-end build: one entry artifact, one processing step, one
 * output artifact, and the two `connect`s that wire them.
 *
 * This is a real `GraphMutation[]` (not just prose) so a unit test can run it through
 * `applyMutations` + `validateGraph` + `validateTypes` and prove the exact example a model
 * is shown actually passes. Passing it in one shot is the whole point: it removes the
 * guess-and-retry loop that burned the model's step budget.
 *
 * `topic → write-copy → copy` (markdown throughout) keeps both layers of the type contract
 * trivially satisfied, so a model only has to copy the shape, not reason about types.
 */
export const GRAPH_MUTATION_EXAMPLE: readonly GraphMutation[] = [
  {
    kind: 'addArtifact',
    node: {
      id: 'topic',
      nodeType: 'artifact',
      label: '选题',
      dataType: { media: 'markdown', cardinality: 'single' },
      sourceInput: { value: '冷萃咖啡液的夏日文案' },
    },
  },
  {
    kind: 'addStep',
    node: {
      id: 'write-copy',
      nodeType: 'step',
      label: '写文案',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: '把选题写成一篇小红书图文文案' },
      inputs: [
        {
          slot: 'topic',
          label: '选题',
          required: true,
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      ],
      outputs: [
        {
          slot: 'copy',
          label: '文案',
          required: true,
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      ],
      config: {},
    },
  },
  {
    kind: 'addArtifact',
    node: {
      id: 'copy',
      nodeType: 'artifact',
      label: '文案',
      dataType: { media: 'markdown', cardinality: 'single' },
      deliverable: true,
    },
  },
  { kind: 'connect', edge: { source: 'topic', target: 'write-copy', slot: 'topic' } },
  { kind: 'connect', edge: { source: 'write-copy', target: 'copy', slot: 'copy' } },
];

/** The example above as pretty JSON, for embedding in a prompt. */
export function renderGraphMutationExample(): string {
  return JSON.stringify(
    { summary: '新建一个最小工作流：选题 → 写文案 → 文案产物', mutations: GRAPH_MUTATION_EXAMPLE },
    null,
    2,
  );
}
