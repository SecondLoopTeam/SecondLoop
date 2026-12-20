import type { GraphMutation, GraphMutationKind as CoreGraphMutationKind } from '@secondloop/core';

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
  '- {"kind":"setBlackboard","entries"?:{...},"assetUris"?:{...}}',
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
