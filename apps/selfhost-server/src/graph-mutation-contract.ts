import type {
  GraphMutation,
  GraphMutationKind as CoreGraphMutationKind,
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
  '- {"kind":"addStep","node":{"id","nodeType":"step","label","kind":"skill","executionTier","skillRef":{"skillId","skillVersion"},"inputs":[],"outputs":[],"config":{},"budget":{"maxTokens":8192}}}',
  '- {"kind":"addStep","node":{"id","nodeType":"step","label","kind":"light","executionTier":"fast","lightSpec":{"mode":"inline_prompt","prompt":"..."},"inputs":[],"outputs":[],"config":{},"budget":{"maxTokens":8192}}}',
  '- {"kind":"connect","edge":{"source","target","slot","kind"?}}',
  '- {"kind":"updateStep","nodeId":"...","patch":{"label"?,"skillId"?,"config"?,"inputs"?,"outputs"?,"lightPrompt"?}}',
  '- {"kind":"updateArtifactType","nodeId":"...","dataType":{"media","cardinality"}}',
  '- {"kind":"setApproval","nodeId":"...","requiresApproval":true,"deliverable":false}',
  '- {"kind":"setSourceInput","nodeId":"...","value":...}',
  '- {"kind":"setBlackboard","entries"?:{key:value},"params"?:[{key,label?,type?,description?,secret}],"assets"?:[{slotId,name,mimeType?,sizeBytes?,purpose?,uploaded,uri?,contentSha256?}],"assetSlots"?:[{slotId,name,purpose?,uploaded:false}],"assetUris"?:{name:uri},"removeKeys"?:[key]}',
  '- {"kind":"disconnect","edgeId":"..."}',
  '- {"kind":"removeNode","nodeId":"..."}',
  '- {"kind":"forkSkillVariant","nodeId":"...","skillMarkdown":"...","inputs"?:[...],"outputs"?:[...]}',
  '- {"kind":"promoteVariantToSkill","nodeId":"...","targetSkillId":"..."}',
  '- {"kind":"exportLightToSkill","nodeId":"...","targetSkillId":"..."}',
];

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
  '- Do not invent a skill id that is not in the available skills list.',
  '- `connect.edge.source` / `target` are existing node ids, or ids you add earlier in the SAME mutation list.',
  '- Every step must declare at least one output port; a step that produces nothing fails validation.',
];

/**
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
      budget: {
        maxTokens: 8192,
      },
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
