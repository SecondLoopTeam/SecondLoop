import type {
  AgentMutateResponse,
  AgentScope,
  ArtifactNode,
  BlackboardSnapshot,
  BrowserProfileSummary,
  DataTypeSpec,
  GraphIR,
  GraphMutation,
  LightTransformOp,
  MediaKind,
  SkillSummary,
  StepNode,
} from '@secondloop/core';
import {
  applyMutations,
  applyMutationsLenient,
  artifactNodes,
  buildSharedContextForAgent,
  consumersOf,
  isArtifactNode,
  isStepNode,
  normalizeBlackboard,
  producerOf,
  secretParamKeys,
  skillDeclaresBrowserTools,
  stepNodes,
  validateGraph,
  validateTypes,
  MutationError,
} from '@secondloop/core';
import type { ServerConfig } from './config.js';
import { SKILL_AUTHORING_RULES } from './skill-authoring.js';
import {
  GRAPH_MUTATION_HARD_RULES,
  GRAPH_MUTATION_SHAPES,
  NODE_SCOPED_MUTATION_KINDS,
  SET_BLACKBOARD_USAGE,
  OBJECTIVE_FIDELITY_RULES,
  renderGraphMutationExample,
  validateSetBlackboardShape,
} from './graph-mutation-contract.js';
import type { LlmGatewayPort } from '@secondloop/core';

/**
 * The workbench's built-in agent.
 *
 * It is a *proposer*, not an editor: every response is a list of mutations the client
 * previews and then posts to `/mutations`. That separation is what makes an instruction
 * reviewable, cancellable, and undoable — an agent that wrote the graph directly would
 * have no moment at which the operator could say no.
 *
 * It never edits a neighbouring node's definition. Changing a downstream step's type to
 * match a changed upstream artifact is exactly the "silent cascade" the plan forbids, so
 * the agent reports a conflict and offers the operator the three explicit repairs instead.
 */

export interface ProposeParams {
  llmGateway: LlmGatewayPort;
  config: ServerConfig;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  skills: readonly SkillSummary[];
  scope: AgentScope;
  instruction: string;
  /**
   * The operator's real website-account connections, so the model can bind a browser step to
   * one instead of inventing a key. Absent in callers that build no browser context.
   */
  browserProfiles?: readonly BrowserProfileSummary[];
}

export async function proposeMutations(params: ProposeParams): Promise<AgentMutateResponse> {
  if (params.scope.kind === 'node' && params.scope.mode === 'runtime') {
    // Runtime steering is not a graph edit at all. Saying so explicitly is the whole point
    // of separating the two scopes: an operator who meant "fix this run" must never end up
    // with a changed template, and vice versa.
    return {
      mutations: [],
      summary: 'This is a runtime correction, so it steers the running node instead of the draft.',
      conflicts: [],
      steering: {
        runId: params.scope.runId,
        nodeId: params.scope.nodeId,
        instruction: params.instruction,
      },
    };
  }

  const context = describeScope(params);
  let repair: string | undefined;
  let lastSummary = 'Proposed change';
  let lastNonEmpty: GraphMutation[] | null = null;
  // Historical repeat detection, not an attempt ceiling (Issue #30 rework P2-3): a model
  // that repeats any earlier failure or any earlier proposal — including an A↔B oscillation
  // where each turn differs from the one before — has made no progress and exits. Distinct
  // failures keep looping.
  const seenFailures = new Set<string>();
  const seenMutationHashes = new Set<string>();

  // No fixed turn ceiling (Issue #30). The loop exits when the proposal passes validation,
  // returns nothing usable, or repeats a failure/proposal seen on any earlier turn (an
  // anti-idle exit, not an arbitrary attempt count). On failure the exact validator message
  // is fed back into the next turn's instruction, which is the one-shot analogue of the
  // chat panel's `propose_workflow_changes` tool loop.
  for (;;) {
    const prompt = buildPrompt(params, context, repair);

    const reply = await params.llmGateway.invokeFastNode({
      actorId: params.config.actorId,
      // Empty on purpose: the gateway resolves the agent role at call time, so a model saved
      // in the settings dialog reaches the graph-editing conversation instead of the value
      // the process happened to boot with.
      modelRef: '',
      messages: [{ role: 'user', content: prompt }],
      // Only the single-request output cap remains; the request timeout is the gateway's
      // own independent constant (Issue #30).
      budget: { maxTokens: 4096 },
      onDelta: async () => {},
    });

    // An upstream that streams no deltas is not a successful proposal. Without this the
    // caller applies an empty batch and the operator gets a workflow whose canvas is blank,
    // with nothing to explain why — which is exactly what "generate from one sentence"
    // looked like before the empty case was distinguished from the "no change" case. An
    // empty reply is an upstream failure, not a repairable proposal, so it aborts the loop.
    if (reply.outputText.trim() === '') {
      throw new Error('模型没有返回任何内容，请重试或换一个模型。');
    }

    const parsed = parseAgentReply(reply.outputText);
    lastSummary = parsed.summary;
    const mutations = sanitizeMutations(
      parsed.mutations,
      params.graph,
      params.scope,
      secretParamKeys(normalizeBlackboard(params.blackboard)),
    );

    if (mutations.length === 0) {
      // Valid JSON but nothing survived sanitising: the model answered "no change", used a
      // shape/ids the mutation layer drops, or returned an empty batch. This is not a
      // *repairable* proposal (there is nothing to validate and feed back), and the one-shot
      // drawer's `agentMutate` relies on a single model turn here — so return empty straight
      // away and let the caller keep its established "没有生成有效工作流" 400.
      return { mutations: [], summary: parsed.summary, conflicts: [] };
    }

    const check = checkProposal(params.graph, params.scope, mutations);
    if (check.ok) {
      return {
        mutations,
        summary: parsed.summary,
        conflicts: collectConflicts(params.graph, mutations, params.scope),
      };
    }
    const mutationHash = JSON.stringify(mutations);
    const repeated = seenFailures.has(check.reason) || seenMutationHashes.has(mutationHash);
    seenFailures.add(check.reason);
    seenMutationHashes.add(mutationHash);
    lastNonEmpty = mutations;
    if (repeated) break;
    repair = check.reason;
  }

  // Every turn produced a structurally valid but unusable graph. Return the last proposal so
  // the route's own `applyMutationsLenient` gate renders its established clear-Chinese 4xx
  // ("方案无法应用") and logs the exact rejection — rather than throwing a raw MutationError.
  // The repair loop's job was to raise the chance the model *converges*; the fallback is
  // unchanged from before this fix.
  if (lastNonEmpty !== null) {
    return {
      mutations: lastNonEmpty,
      summary: lastSummary,
      conflicts: collectConflicts(params.graph, lastNonEmpty, params.scope),
    };
  }

  // Nothing but empty replies: preserve the previous "no mutations" result so the route's
  // existing 400 ("模型没有生成有效工作流") still fires.
  return { mutations: [], summary: lastSummary, conflicts: [] };
}

interface ProposalCheck {
  ok: boolean;
  reason: string;
}

/**
 * Validate a proposal exactly the way the route will apply it.
 *
 * `applyMutationsLenient({ validate: false })` first, so wrong-node-kind mutations (a
 * `setApproval` hung on a step) are skipped rather than failing the whole batch — matching
 * the route. Then the two checks the route's final `applyMutationsLenient` relies on:
 * `validateGraph` for topology (entry artifact / orphan step / cycles) and `validateTypes`
 * for incompatible ports inside the editable scope. Anything that fails becomes the repair
 * instruction for the next turn.
 */
function checkProposal(graph: GraphIR, scope: AgentScope, mutations: readonly GraphMutation[]): ProposalCheck {
  let next: GraphIR;
  try {
    next = applyMutationsLenient(graph, mutations, { validate: false }).graph;
  } catch (error) {
    if (error instanceof MutationError) return { ok: false, reason: error.message };
    throw error;
  }

  // Only *newly introduced* problems count. A node-scoped edit on a draft that already had an
  // unrelated diagnostic must not be rejected for something the proposal never touched, so
  // the input graph's own problems are subtracted before deciding whether to repair.
  const before = new Set(problemMessages(graph, scope));
  const introduced = problemMessages(next, scope).filter((message) => !before.has(message));

  if (introduced.length > 0) return { ok: false, reason: introduced.join('；') };
  return { ok: true, reason: '' };
}

/** Topology + in-scope type-incompatibility messages for one graph. */
function problemMessages(graph: GraphIR, scope: AgentScope): string[] {
  const scopeIds =
    scope.kind === 'node' ? new Set([scope.nodeId]) : new Set(graph.nodes.map((node) => node.id));
  const issues = validateGraph(graph).map((issue) => issue.message);
  const incompatible = validateTypes(graph)
    .filter((diagnostic) => {
      if (diagnostic.state !== 'incompatible') return false;
      const edge = graph.edges.find((candidate) => candidate.id === diagnostic.edgeId);
      if (edge === undefined) return false;
      return scopeIds.has(edge.source) && scopeIds.has(edge.target);
    })
    .map((diagnostic) => diagnostic.message);
  return [...issues, ...incompatible];
}

interface ScopeContext {
  /** The nodes the agent may touch. A node-scoped edit sees only that node. */
  editableNodeIds: string[];
  neighbours: Array<{ nodeId: string; summary: string }>;
}

function describeScope(params: ProposeParams): ScopeContext {
  if (params.scope.kind === 'node') {
    // Hoisted: the narrowing does not survive into the callbacks below.
    const scopedNodeId = params.scope.nodeId;
    const node = params.graph.nodes.find((candidate) => candidate.id === scopedNodeId);
    const neighbours: ScopeContext['neighbours'] = [];
    if (node !== undefined && isStepNode(node)) {
      for (const consumer of consumersOf(params.graph, neighbourArtifactOf(params.graph, node))) {
        neighbours.push({ nodeId: consumer.id, summary: describeNode(consumer) });
      }
    }
    if (node !== undefined && isArtifactNode(node)) {
      const producer = producerOf(params.graph, node.id);
      if (producer !== undefined) {
        neighbours.push({ nodeId: producer.id, summary: describeNode(producer) });
      }
      for (const consumer of consumersOf(params.graph, node.id)) {
        neighbours.push({ nodeId: consumer.id, summary: describeNode(consumer) });
      }
    }
    return {
      editableNodeIds: [scopedNodeId],
      // Neighbours are described, never editable: the agent may *report* that they would
      // break, and the operator decides whether to widen the scope.
      neighbours,
    };
  }
  return {
    editableNodeIds: params.graph.nodes.map((node) => node.id),
    neighbours: [],
  };
}

function neighbourArtifactOf(graph: GraphIR, step: StepNode): string {
  return graph.edges.find((edge) => edge.source === step.id && edge.direction === 'step_to_artifact')
    ?.target ?? '';
}

export function describeNode(node: StepNode | ArtifactNode): string {
  if (isArtifactNode(node)) {
    const { media, cardinality, semanticTag, requiredFields } = node.dataType;
    const parts = [`artifact "${node.id}" (${node.label})`, `${media}/${cardinality}`];
    if (semanticTag !== undefined) parts.push(`tag=${semanticTag}`);
    if (requiredFields !== undefined) parts.push(`fields=${Object.keys(requiredFields).join(',')}`);
    if (node.requiresApproval === true) parts.push('requires approval');
    if (node.deliverable === true) parts.push('deliverable');
    return parts.join(' | ');
  }

  const source =
    node.kind === 'light'
      ? `light:${node.lightSpec?.mode ?? 'unknown'}${
          node.lightSpec?.transformOp === undefined ? '' : `/${node.lightSpec.transformOp}`
        }`
      : node.skillRef?.variant === undefined
        ? `skill:${node.skillRef?.skillId ?? '?'}@${node.skillRef?.skillVersion ?? '?'}`
        : `variant of ${node.skillRef.variant.baseSkillId}`;
  const ins = node.inputs.map((port) => `${port.slot}:${port.dataType.media}`).join(',');
  const outs = node.outputs.map((port) => `${port.slot}:${port.dataType.media}`).join(',');
  return `step "${node.id}" (${node.label}) | ${source} | tier=${node.executionTier} | in=[${ins}] out=[${outs}]`;
}

/**
 * A zero-sensitive projection of a website-account connection, for the model's context.
 *
 * Deliberately not the whole {@link BrowserProfileSummary}: id, owner, state version and any
 * login material stay out of the prompt. Only what a person would recognise (name, key, site,
 * allowlisted domains, status) travels, which is exactly what the model needs to match a
 * request like "用我的抖音测试号抓数据" to a real profileKey.
 */
export interface AccountConnectionSummary {
  profileKey: string;
  displayName: string;
  host: string;
  allowedDomains: string[];
  status: string;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** Project stored browser profiles into the safe summary the prompt and tools may show. */
export function summarizeBrowserProfiles(
  profiles: readonly BrowserProfileSummary[],
): AccountConnectionSummary[] {
  return profiles.map((profile) => ({
    profileKey: profile.profileKey,
    displayName: profile.displayName,
    host: hostOf(profile.startUrl),
    allowedDomains: [...profile.allowedDomains],
    status: profile.status,
  }));
}

/**
 * The "可用账号连接" block shared by the one-shot and streaming agents, so both tell the model
 * the same thing: browser steps need no pre-bound account by default (login state is matched
 * and reused by site domain at run time), and only an explicit operator request binds a real
 * active profileKey.
 */
export function describeAccountConnections(
  connections: readonly AccountConnectionSummary[],
): string {
  const rules =
    '浏览器步骤绑定规则：默认不绑账号（browserProfileKey 留空），登录态会在运行时按网站主域自动记忆与复用；仅当操作者明确要求使用某个已登录的网站会话（状态为 active）时，才在 addStep 的 node.config.browserProfileKey 或 updateStep 的 patch.config.browserProfileKey 上绑定该真实 profileKey，一个步骤只绑定一个；绝不绑定 pending_login、expired、revoked 等未登录或已失效的账号。浏览器步骤只需在 node.config.objective 写清目标（可含起始网址/站点名；需求没有给出网址时不要编造固定网址，写站点名让浏览器步骤自行搜索）；不要再填 targetUrl、maxPages、scope。浏览器类任务优先推荐 `browser-agent` 技能，兼容使用 `web-researcher`。';
  if (connections.length === 0) {
    return [
      '可用账号连接：（暂无）',
      '不要凭空编造 profileKey，也不要给步骤绑定不存在的账号。',
      rules,
    ].join('\n');
  }
  const lines = connections.map(
    (connection) =>
      `- profileKey=${connection.profileKey} | 名称=${connection.displayName} | 站点=${
        connection.host === '' ? '(未知)' : connection.host
      } | 允许域名=${connection.allowedDomains.join(',')} | 状态=${connection.status}`,
  );
  return [
    '可用账号连接（真实存在，默认无需绑定，仅作操作者明确指定时参考）：',
    ...lines,
    rules,
  ].join('\n');
}

/** One config field as the prompt shows it: key, type, required/default and description. */
export function describeConfigField(field: SkillSummary['configSchema'][number]): string {
  const parts = [`${field.key}:${field.type}`];
  if (field.required) parts.push('required');
  if (field.default !== undefined) parts.push(`default=${JSON.stringify(field.default)}`);
  if (field.description !== undefined && field.description !== '') {
    parts.push(`(${field.description})`);
  }
  return parts.join(' ');
}

function buildPrompt(params: ProposeParams, context: ScopeContext, repair?: string): string {
  const scopeLine =
    params.scope.kind === 'node'
      ? `Scope: ONE node only ("${params.scope.nodeId}"). You may change this node's label, its data type, its config, its ports, or its instructions. You may NOT modify any other node.`
      : 'Scope: the whole graph. You may add, remove, or rewire nodes and edges.';

  const palette = params.skills
    .map(
      (skill) =>
        `- ${skill.name} (${skill.executionTier}) in=[${skill.inputs
          .map((port) => `${port.slot}:${port.dataType.media}/${port.dataType.cardinality}`)
          .join(',')}] out=[${skill.outputs
          .map((port) => `${port.slot}:${port.dataType.media}/${port.dataType.cardinality}`)
          .join(',')}] config=[${skill.configSchema.map(describeConfigField).join(',')}]${
          skillDeclaresBrowserTools(skill.allowedTools) ? ' browser' : ''
        }`,
    )
    .join('\n');

  const nodes = params.graph.nodes.map((node) => `- ${describeNode(node)}`).join('\n');
  const edges = params.graph.edges
    .map((edge) => `- ${edge.id}: ${edge.source} -> ${edge.target} slot=${edge.slot} kind=${edge.kind}`)
    .join('\n');
  const shared = buildSharedContextForAgent(params.blackboard);

  const neighbours =
    context.neighbours.length === 0
      ? ''
      : `\nNeighbouring nodes (READ ONLY — you may report that they would break, but must not edit them):\n${context.neighbours
          .map((entry) => `- ${entry.summary}`)
          .join('\n')}`;

  return [
    'You are editing a typed bipartite workflow graph.',
    '',
    scopeLine,
    '',
    'Nodes:',
    nodes === '' ? '(none)' : nodes,
    '',
    'Edges:',
    edges === '' ? '(none)' : edges,
    '',
    'Shared settings (cross-step params & assets; sensitive params show only key + filled state, never plaintext):',
    shared.summary,
    '',
    shared.usageGuide,
    'Proactively plan shared settings:',
    '- If the request carries a value reused across steps (brand name, tone, banned words, target account/URL, unified language/output rules), extract it into a setBlackboard param: put a value the user actually gave into `entries`; otherwise register it in `params` only and leave `entries` empty (secret:false). For passwords/keys/tokens mark `secret:true` and DO NOT write a value — leave it for the operator to fill in the shared-settings rail.',
    '- If the request needs a reusable reference file (reference image, brand logo, style guide, template doc), reuse an existing shared asset, or create a pending slot via setBlackboard `assetSlots` (uploaded:false, with a clear name/purpose).',
    '- In the relevant steps\' prompt/config, reference shared settings with {{param:key}} / {{asset:name}} instead of hardcoding them.',
    '- Never ask the user for a password, key or token in plaintext and never write a sensitive value into `entries`.',
    ...SET_BLACKBOARD_USAGE,
    '',
    describeAccountConnections(summarizeBrowserProfiles(params.browserProfiles ?? [])),
    neighbours,
    '',
    'Available skills:',
    palette === '' ? '(none)' : palette,
    '',
    'Reply with ONE JSON object and nothing else, in this exact shape:',
    '{',
    '  "summary": "one sentence in the operator\'s language describing what you changed",',
    '  "mutations": [ ... ]',
    '}',
    '',
    'Mutation shapes you may use:',
    ...GRAPH_MUTATION_SHAPES,
    '',
    'Hard rules:',
    ...GRAPH_MUTATION_HARD_RULES,
    '',
    ...OBJECTIVE_FIDELITY_RULES,
    '',
    'Well-formedness rules (the resulting graph is validated; a violation rejects the whole proposal):',
    '- The graph must contain at least one ENTRY artifact: an artifact node that no edge feeds (normally with a sourceInput) and that feeds a downstream step. Without one the graph cannot start running.',
    '- Every step must declare at least one input port AND be connected from an upstream artifact into that input port. A step with `inputs: []` and no incoming edge is an orphan the validator rejects.',
    '- A skill whose palette entry shows `in=[]` declares no input ports of its own. If you place such a skill in the pipeline you MUST add an input port to that step (dataType matching the upstream artifact) and connect an upstream artifact into it — do not leave `inputs: []`.',
    '- Wire each link as: entry artifact → step (artifact→step, slot = the step input port) → output artifact (step→artifact, slot = the step output port).',
    '- Browser steps: do NOT write a "no login" / "must not log in" prohibition into a step\'s `objective` unless the operator explicitly demands it. At runtime a login wall pauses the step for a human to log in and then continues; baking in that prohibition only deadlocks the step at the wall.',
    '',
    'Minimal end-to-end example — a complete, valid proposal; copy this shape (adapt skill/config as needed):',
    renderGraphMutationExample(),
    '',
    ...(repair === undefined
      ? []
      : [
          'The previous proposal was REJECTED by the validator for this exact reason:',
          repair,
          'Fix that specific problem and return a COMPLETE replacement mutations array (not a diff, not only the changed nodes). Do not repeat the same mistake.',
          '',
        ]),
    SKILL_AUTHORING_RULES,
    '',
    `Instruction: ${params.instruction}`,
  ].join('\n');
}

interface ParsedReply {
  summary: string;
  mutations: GraphMutation[];
}

/**
 * Parse the model's reply.
 *
 * A reply that is not JSON yields no mutations and says so, rather than being repaired
 * into something plausible: a half-understood edit applied silently is worse than a
 * refusal the operator can retry.
 */
function parseAgentReply(raw: string): ParsedReply {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/u.exec(trimmed);
  const body = fenced?.[1] === undefined ? trimmed : fenced[1].trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return { summary: 'The agent did not return a usable change.', mutations: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return { summary: 'The agent returned malformed JSON, so nothing was proposed.', mutations: [] };
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return { summary: 'The agent returned no change.', mutations: [] };
  }
  const record = parsed as Record<string, unknown>;
  const summary = typeof record['summary'] === 'string' ? record['summary'] : 'Proposed change';
  const rawMutations = Array.isArray(record['mutations']) ? record['mutations'] : [];
  return { summary, mutations: rawMutations as GraphMutation[] };
}

/**
 * Drop anything the mutation layer would reject outright, and anything out of scope.
 *
 * Scope filtering happens here rather than in the prompt alone: a model that ignores its
 * instructions must not be able to widen its own authority.
 *
 * Exported so the streaming chat endpoint reuses this exact filter instead of writing a
 * second definition of "which proposals are in scope".
 */
export function sanitizeMutations(
  mutations: readonly GraphMutation[],
  graph: GraphIR,
  scope?: AgentScope,
  secretKeys?: Iterable<string>,
): GraphMutation[] {
  const allowed = new Set(graph.nodes.map((node) => node.id));
  const result: GraphMutation[] = [];

  for (const mutation of mutations) {
    if (typeof mutation !== 'object' || mutation === null) continue;
    const kind = (mutation as { kind?: unknown }).kind;
    if (typeof kind !== 'string') continue;

    // A node-scoped edit uses an explicit allow-list: only single-node change verbs that
    // name exactly this node survive. Graph-level verbs — add/remove nodes, rewire, edit
    // the blackboard — are rejected regardless of their fields. Checked before the
    // add-node branch below so a node edit can never widen `allowed` or the draft itself.
    if (scope !== undefined && scope.kind === 'node') {
      if (!NODE_SCOPED_MUTATION_KINDS.has(kind)) continue;
      const target = (mutation as { nodeId?: unknown }).nodeId;
      if (typeof target !== 'string' || target !== scope.nodeId) continue;
    }

    // A proposal may build its own context: on a blank canvas the nodes and the edges
    // between them all arrive in one list, and a `connect` names ids that only the
    // preceding `addArtifact`/`addStep` in *this* proposal created. Checking every edge
    // against the graph as it stands before the proposal therefore dropped all of them —
    // "generate a workflow from one sentence" produced nodes with no connections.
    if (kind === 'addArtifact' || kind === 'addStep') {
      const added = (mutation as { node?: { id?: unknown } }).node?.id;
      if (typeof added === 'string') allowed.add(added);
    }

    if (kind === 'removeNode' || kind === 'updateArtifactType' || kind === 'updateStep') {
      const nodeId = (mutation as { nodeId?: unknown }).nodeId;
      if (typeof nodeId !== 'string' || !allowed.has(nodeId)) continue;
    }
    if (kind === 'connect') {
      const edge = (mutation as { edge?: { source?: unknown; target?: unknown } }).edge;
      if (
        edge === undefined ||
        typeof edge.source !== 'string' ||
        typeof edge.target !== 'string' ||
        !allowed.has(edge.source) ||
        !allowed.has(edge.target)
      ) {
        continue;
      }
    }
    // `setBlackboard` carries shared-settings state that lives outside the graph, so it has
    // its own field-level contract. A malformed payload is dropped here rather than persisted;
    // this is the one-shot analogue of the streaming `validateMutationStructure` check.
    if (kind === 'setBlackboard') {
      if (
        validateSetBlackboardShape(mutation as Record<string, unknown>, { secretKeys }) !== null
      ) {
        continue;
      }
    }
    result.push(mutation);
  }

  return result;
}

/**
 * Report what the proposal would break in the *rest* of the graph.
 *
 * This is the agent's answer to "does fixing this node break its neighbour?". It computes
 * the resulting graph, then names every incompatible connection the proposal would create,
 * so the operator can choose to widen the scope instead of discovering the damage at run
 * time.
 *
 * Exported alongside `sanitizeMutations` so the streaming chat tool previews the same
 * conflicts the one-shot agent reports.
 */
export function collectConflicts(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
  scope: AgentScope,
): string[] {
  if (mutations.length === 0) return [];

  let next: GraphIR;
  try {
    // Previewed with the same primitive the client will apply, so a conflict reported here
    // is a conflict the apply will actually produce.
    next = applyMutations(graph, mutations).graph;
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }

  const scopeIds =
    scope.kind === 'node' ? new Set([scope.nodeId]) : new Set(next.nodes.map((node) => node.id));

  const conflicts: string[] = [];
  for (const diagnostic of validateTypes(next)) {
    if (diagnostic.state !== 'incompatible') continue;
    const edge = next.edges.find((candidate) => candidate.id === diagnostic.edgeId);
    if (edge === undefined) continue;
    // A conflict *inside* the edited scope is the edit's own problem, which the normal
    // type diagnostics already show. Only damage outside the scope is a conflict.
    if (scopeIds.has(edge.source) && scopeIds.has(edge.target)) continue;
    conflicts.push(diagnostic.message);
  }
  return conflicts;
}

/** Media kinds an artifact or port can carry; used by the prompt builder's palette. */
export const MEDIA_KINDS: readonly MediaKind[] = [
  'markdown',
  'text',
  'json',
  'image',
  'audio',
  'video',
  'bundle',
];

/** The transform ops a light step may name, for the prompt builder. */
export const TRANSFORM_OPS: readonly LightTransformOp[] = [
  'extract_fields',
  'merge_inputs',
  'format_transform',
];

/** Exported for the routes' palette response, so the drawer and the prompt agree. */
export function describeDataType(dataType: DataTypeSpec): string {
  const parts = [`${dataType.media}/${dataType.cardinality}`];
  if (dataType.semanticTag !== undefined) parts.push(`tag=${dataType.semanticTag}`);
  if (dataType.requiredFields !== undefined) {
    parts.push(`fields=${Object.keys(dataType.requiredFields).join(',')}`);
  }
  return parts.join(' ');
}

/** Every artifact with an explicit human checkpoint, for the canvas' approval badges. */
export function approvalArtifacts(graph: GraphIR): ArtifactNode[] {
  return artifactNodes(graph).filter((node) => node.requiresApproval === true);
}

/** Every step that consumes a given artifact, for the linking panel. */
export function consumingSteps(graph: GraphIR, artifactId: string): StepNode[] {
  return consumersOf(graph, artifactId);
}

/** Every step in the graph, for callers that only need the executable half. */
export function allSteps(graph: GraphIR): StepNode[] {
  return stepNodes(graph);
}
