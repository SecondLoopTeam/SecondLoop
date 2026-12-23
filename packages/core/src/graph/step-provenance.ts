import type {
  ExecutionTier,
  GraphMutation,
  GraphNode,
  McpStepBinding,
  PortSpec,
  SkillRole,
  SkillVariantOverride,
  StepNode,
} from '../contracts/index.js';
import { skillRole } from '../contracts/index.js';
import { isStepNode } from './topology.js';

/**
 * Deterministic step provenance gate (Issue #51, WP1).
 *
 * The workbench's three-way routing rule is a hard contract, not a prompt hint:
 *
 * - `business` public steps may be used as-is (public) or forked into a draft-private
 *   variant (customized);
 * - `base` capability plates (such as `browser-agent`) must always land as a draft-private
 *   variant — a base step without one is deterministically forked here, and a model-authored
 *   variant is repaired to preserve the base skill's contract;
 * - `meta` skills (`skill-creator`) are rejected unless the operator explicitly asked for
 *   skill-package authoring.
 *
 * Everything here is pure: no filesystem, no clock, no randomness. A batch either returns a
 * new mutation list (with any auto-derived forks inserted right after the step that needed
 * them) or throws a {@link ProvenanceError} carrying a Chinese repair reason.
 */

export interface ProvenanceSkill {
  name: string;
  role: SkillRole;
  /** Full `SKILL.md` text (frontmatter included). Core never reads it from disk. */
  skillMarkdown?: string;
  /**
   * The skill's declared execution tier. Optional: when omitted it is parsed from the
   * `SKILL.md` frontmatter, and when neither is available a base plate defaults to agentic.
   */
  executionTier?: ExecutionTier;
}

export interface StepProvenanceGraph {
  readonly nodes: readonly GraphNode[];
}

export interface EnforceStepProvenanceContext {
  skills: readonly ProvenanceSkill[];
  allowMeta: boolean;
  /** Existing graph, read only for nodes referenced by `updateStep`/`forkSkillVariant`. */
  graph?: StepProvenanceGraph;
}

export interface DerivedStepVariant {
  nodeId: string;
  baseSkillId: string;
}

export interface EnforceStepProvenanceResult {
  mutations: GraphMutation[];
  derived: DerivedStepVariant[];
}

/** A structured provenance rejection that feeds the existing bounded repair loop. */
export class ProvenanceError extends Error {
  readonly nodeId: string;
  readonly reason: string;

  constructor(nodeId: string, reason: string, hint = '') {
    super(`步骤 "${nodeId}" ${reason}${hint === '' ? '' : `。${hint}`}`);
    this.name = 'ProvenanceError';
    this.nodeId = nodeId;
    this.reason = reason;
  }
}

type UpdateStepMutation = Extract<GraphMutation, { kind: 'updateStep' }>;

interface StepState {
  id: string;
  kind: 'skill' | 'light' | 'mcp';
  label: string;
  description?: string;
  skillId?: string;
  skillVersion?: string;
  variant?: SkillVariantOverride;
  /** Issue #89: deterministic MCP binding (only when `kind === 'mcp'`). */
  mcp?: McpStepBinding;
  inputs: PortSpec[];
  outputs: PortSpec[];
  executionTier: ExecutionTier;
  config: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function asPorts(value: unknown): PortSpec[] {
  return Array.isArray(value) ? (value as PortSpec[]) : [];
}

/**
 * Enforce the provenance contract over one mutation batch.
 *
 * Mutations are processed in order against a lightweight step-state table seeded from
 * `ctx.graph`; only nodes touched by this batch are validated or rewritten. Running the
 * function over its own output is a no-op (an existing later `forkSkillVariant` suppresses
 * automatic derivation, and contract repair is idempotent).
 */
export function enforceStepProvenance(
  mutations: readonly GraphMutation[],
  ctx: EnforceStepProvenanceContext,
): EnforceStepProvenanceResult {
  const skillMap = new Map<string, ProvenanceSkill>();
  for (const skill of ctx.skills) {
    if (!skillMap.has(skill.name)) skillMap.set(skill.name, skill);
  }
  const availability = availabilityHint(ctx.skills);

  const states = new Map<string, StepState>();
  if (ctx.graph !== undefined) {
    for (const node of ctx.graph.nodes) {
      if (isStepNode(node)) states.set(node.id, stateFromNode(node));
    }
  }

  const out: GraphMutation[] = [];
  const derived: DerivedStepVariant[] = [];

  const lookupSkill = (nodeId: string, skillId: string): ProvenanceSkill => {
    const skill = skillMap.get(skillId);
    if (skill === undefined) {
      throw new ProvenanceError(
        nodeId,
        `引用了不存在的技能 "${skillId}"（可能已被删除或 ID 有误）`,
        availability,
      );
    }
    if (skillRole(skill) === 'meta' && !ctx.allowMeta) {
      throw new ProvenanceError(
        nodeId,
        `绑定了系统元技能 "${skillId}"；系统元技能默认屏蔽，普通工作流步骤不得使用（仅当用户明确要求创建或编辑技能包时才允许）`,
        availability,
      );
    }
    return skill;
  };

  for (let index = 0; index < mutations.length; index += 1) {
    const mutation = mutations[index];
    if (mutation === undefined) continue;

    switch (mutation.kind) {
      case 'addStep': {
        const rawNode = (mutation as unknown as { node?: unknown }).node;
        if (!isRecord(rawNode)) {
          throw new ProvenanceError(
            `addStep#${index}`,
            '缺少 node 对象（addStep 必须包含 node）',
            availability,
          );
        }
        if (rawNode['nodeType'] !== 'step') {
          out.push(mutation);
          break;
        }
        if (!nonEmptyString(rawNode['id'])) {
          throw new ProvenanceError(
            `addStep#${index}`,
            '缺少有效的 node.id（必须是非空字符串）',
            availability,
          );
        }
        const nodeId = rawNode['id'];
        const node = rawNode as unknown as StepNode;
        const nextState = stateFromNode(node, nodeId);
        states.set(nodeId, nextState);

        if (rawNode['kind'] === 'light') {
          out.push({ kind: 'addStep', node: normalizedStepNode(node, nextState) });
          break;
        }
        if (rawNode['kind'] === 'mcp') {
          const binding = rawNode['mcp'];
          if (
            !isRecord(binding) ||
            !nonEmptyString(binding['serverId']) ||
            !nonEmptyString(binding['toolName'])
          ) {
            throw new ProvenanceError(
              nodeId,
              `kind='mcp' 但缺少 mcp.serverId / mcp.toolName`,
              availability,
            );
          }
          nextState.kind = 'mcp';
          nextState.mcp = binding as unknown as McpStepBinding;
          out.push({ kind: 'addStep', node: normalizedStepNode(node, nextState) });
          break;
        }
        if (rawNode['kind'] !== 'skill') {
          throw new ProvenanceError(
            nodeId,
            'node.kind 必须是 "skill"、"light" 或 "mcp"',
            availability,
          );
        }

        const rawSkillRef = rawNode['skillRef'];
        if (!isRecord(rawSkillRef) || !nonEmptyString(rawSkillRef['skillId'])) {
          throw new ProvenanceError(
            nodeId,
            `kind='skill' 但缺少 skillRef.skillId`,
            availability,
          );
        }
        const skillId = rawSkillRef['skillId'];
        const skillVersion = nonEmptyString(rawSkillRef['skillVersion'])
          ? rawSkillRef['skillVersion']
          : '1.0.0';
        nextState.skillId = skillId;
        nextState.skillVersion = skillVersion;
        const skill = lookupSkill(nodeId, skillId);

        if (nextState.variant !== undefined) {
          const normalized = normalizeVariant({
            nodeId,
            skillId,
            skillVersion,
            variant: nextState.variant,
            inputs: nextState.inputs,
            outputs: nextState.outputs,
            availability,
          });
          nextState.variant = applyVariantContract(nodeId, skill, normalized);
        }

        const role = skillRole(skill);
        if (role === 'base') {
          nextState.executionTier = baseExecutionTier(skill);
        }

        const normalizedMutation: GraphMutation = {
          kind: 'addStep',
          node: normalizedStepNode(node, nextState),
        };

        if (role === 'base') {
          if (nextState.variant !== undefined) {
            out.push(normalizedMutation);
            break;
          }
          if (hasLaterFork(mutations, index, nodeId)) {
            out.push(normalizedMutation);
            break;
          }
          const { mutation: forkMutation, variant } = buildForkMutation(nextState, skill);
          nextState.variant = variant;
          states.set(nodeId, nextState);
          out.push(normalizedMutation);
          out.push(forkMutation);
          derived.push({ nodeId, baseSkillId: variant.baseSkillId });
          break;
        }

        out.push(normalizedMutation);
        break;
      }

      case 'updateStep': {
        const rawMutation = mutation as unknown as { nodeId?: unknown; patch?: unknown };
        if (!nonEmptyString(rawMutation.nodeId)) {
          throw new ProvenanceError(
            `updateStep#${index}`,
            '缺少有效的 nodeId',
            availability,
          );
        }
        const nodeId = rawMutation.nodeId;
        if (!isRecord(rawMutation.patch)) {
          throw new ProvenanceError(nodeId, 'updateStep 缺少 patch 对象', availability);
        }
        const patch = rawMutation.patch as UpdateStepMutation['patch'];
        const existing = states.get(nodeId);
        const makesLight = patch.lightPrompt !== undefined || patch.transformOp !== undefined;

        if (existing === undefined && patch.skillId === undefined && !makesLight) {
          // Nothing identifies the skill to validate or derive from; leave the mutation
          // for `applyMutations` to report if the node really does not exist.
          out.push(mutation);
          break;
        }

        const nextState = existing !== undefined ? { ...existing } : defaultStateForUpdate(mutation, nodeId);
        let outPatch: UpdateStepMutation['patch'] = patch;
        let outPatchChanged = false;

        if (patch.label !== undefined) {
          if (typeof patch.label !== 'string') {
            throw new ProvenanceError(nodeId, 'patch.label 必须是字符串', availability);
          }
          nextState.label = patch.label;
        }
        if (patch.config !== undefined) {
          if (!isRecord(patch.config)) {
            throw new ProvenanceError(nodeId, 'patch.config 必须是对象', availability);
          }
          nextState.config = patch.config;
        }
        if (patch.inputs !== undefined) nextState.inputs = asPorts(patch.inputs);
        if (patch.outputs !== undefined) nextState.outputs = asPorts(patch.outputs);
        if (
          patch.executionTier !== undefined &&
          patch.executionTier !== 'fast' &&
          patch.executionTier !== 'agentic'
        ) {
          throw new ProvenanceError(
            nodeId,
            'patch.executionTier 必须是 fast 或 agentic',
            availability,
          );
        }
        if (patch.executionTier !== undefined) nextState.executionTier = patch.executionTier;

        let variantFromPatch: SkillVariantOverride | undefined;
        if (patch.skillId !== undefined) {
          if (typeof patch.skillId !== 'string' || patch.skillId.trim() === '') {
            throw new ProvenanceError(nodeId, 'patch.skillId 必须是非空字符串', availability);
          }
          nextState.kind = 'skill';
          nextState.skillId = patch.skillId;
          nextState.skillVersion = nonEmptyString(patch.skillVersion) ? patch.skillVersion : '1.0.0';
          nextState.variant = undefined;
        } else if (patch.variant !== undefined) {
          if (patch.variant === null) {
            nextState.variant = undefined;
          } else {
            variantFromPatch = patch.variant;
            nextState.variant = patch.variant;
          }
        }
        if (makesLight) {
          nextState.kind = 'light';
          nextState.executionTier = 'fast';
          nextState.skillId = undefined;
          nextState.skillVersion = undefined;
          nextState.variant = undefined;
          variantFromPatch = undefined;
        }

        if (nextState.kind === 'light') {
          states.set(nodeId, nextState);
          out.push(mutation);
          break;
        }

        const skillId = nextState.skillId;
        if (skillId === undefined) {
          out.push(mutation);
          break;
        }
        const skill = lookupSkill(nodeId, skillId);
        const role = skillRole(skill);

        if (variantFromPatch !== undefined) {
          const normalized = normalizeVariant({
            nodeId,
            skillId,
            skillVersion: nextState.skillVersion ?? '1.0.0',
            variant: variantFromPatch,
            inputs: nextState.inputs,
            outputs: nextState.outputs,
            availability,
          });
          const contracted = applyVariantContract(nodeId, skill, normalized);
          nextState.variant = contracted;
          if (!variantsEqual(variantFromPatch, contracted)) {
            outPatch = { ...outPatch, variant: contracted };
            outPatchChanged = true;
          }
        }

        if (role === 'base') {
          const tier = baseExecutionTier(skill);
          if (nextState.executionTier !== tier) {
            nextState.executionTier = tier;
            outPatch = { ...outPatch, executionTier: tier };
            outPatchChanged = true;
          }
        }

        const outMutation: GraphMutation = outPatchChanged
          ? { ...mutation, patch: outPatch }
          : mutation;

        if (role === 'base') {
          if (nextState.variant !== undefined) {
            states.set(nodeId, nextState);
            out.push(outMutation);
            break;
          }
          if (hasLaterFork(mutations, index, nodeId)) {
            states.set(nodeId, nextState);
            out.push(outMutation);
            break;
          }
          const { mutation: forkMutation, variant } = buildForkMutation(nextState, skill);
          nextState.variant = variant;
          states.set(nodeId, nextState);
          out.push(outMutation);
          out.push(forkMutation);
          derived.push({ nodeId, baseSkillId: variant.baseSkillId });
          break;
        }

        states.set(nodeId, nextState);
        out.push(outMutation);
        break;
      }

      case 'forkSkillVariant': {
        const rawMutation = mutation as unknown as { nodeId?: unknown; skillMarkdown?: unknown };
        if (!nonEmptyString(rawMutation.nodeId)) {
          throw new ProvenanceError(
            `forkSkillVariant#${index}`,
            '缺少有效的 nodeId',
            availability,
          );
        }
        const nodeId = rawMutation.nodeId;
        if (!nonEmptyString(rawMutation.skillMarkdown)) {
          throw new ProvenanceError(
            nodeId,
            '的 forkSkillVariant 缺少非空 skillMarkdown（必须是完整的 SKILL.md 文本）',
            availability,
          );
        }
        const existing = states.get(nodeId);
        if (existing === undefined || existing.kind !== 'skill' || existing.skillId === undefined) {
          out.push(mutation);
          break;
        }
        const skill = lookupSkill(nodeId, existing.skillId);
        let markdown = rawMutation.skillMarkdown;
        if (skillRole(skill) === 'base' || skill.skillMarkdown !== undefined) {
          const baseMarkdown =
            skillRole(skill) === 'base' ? baseMarkdownFor(skill) : (skill.skillMarkdown as string);
          markdown = ensureVariantPreservesBaseContract(baseMarkdown, markdown);
        }
        const outMutation: GraphMutation =
          markdown !== mutation.skillMarkdown ? { ...mutation, skillMarkdown: markdown } : mutation;
        const previousVariant = existing.variant;
        const scripts =
          mutation.scripts !== undefined
            ? mutation.scripts
            : previousVariant?.scripts !== undefined
              ? previousVariant.scripts
              : undefined;
        const variant: SkillVariantOverride = {
          baseSkillId: existing.skillId,
          baseSkillVersion: existing.skillVersion ?? '1.0.0',
          variantId: `${nodeId}-variant`,
          skillMarkdown: markdown,
          ...(scripts === undefined ? {} : { scripts }),
          inputs: Array.isArray(mutation.inputs)
            ? mutation.inputs
            : previousVariant?.inputs ?? existing.inputs,
          outputs: Array.isArray(mutation.outputs)
            ? mutation.outputs
            : previousVariant?.outputs ?? existing.outputs,
        };
        states.set(nodeId, { ...existing, variant });
        out.push(outMutation);
        break;
      }

      case 'removeNode': {
        states.delete(mutation.nodeId);
        out.push(mutation);
        break;
      }

      case 'promoteVariantToSkill':
      case 'exportLightToSkill': {
        const existing = states.get(mutation.nodeId);
        if (existing !== undefined) {
          states.set(mutation.nodeId, {
            ...existing,
            kind: 'skill',
            skillId: mutation.targetSkillId,
            skillVersion: '1.0.0',
            variant: undefined,
          });
        }
        out.push(mutation);
        break;
      }

      default:
        out.push(mutation);
        break;
    }
  }

  return { mutations: out, derived };
}

function stateFromNode(node: StepNode, fallbackId = 'unknown'): StepState {
  const raw = node as unknown as Record<string, unknown>;
  const id = nonEmptyString(raw['id']) ? raw['id'] : fallbackId;
  const rawSkillRef = isRecord(raw['skillRef']) ? raw['skillRef'] : undefined;
  const skillId =
    rawSkillRef !== undefined && nonEmptyString(rawSkillRef['skillId'])
      ? rawSkillRef['skillId']
      : undefined;
  const skillVersion =
    rawSkillRef !== undefined && nonEmptyString(rawSkillRef['skillVersion'])
      ? rawSkillRef['skillVersion']
      : undefined;
  const variant =
    rawSkillRef !== undefined && isRecord(rawSkillRef['variant'])
      ? (rawSkillRef['variant'] as unknown as SkillVariantOverride)
      : undefined;
  const description = raw['description'];
  const label = typeof raw['label'] === 'string' ? raw['label'] : id;
  const config = isRecord(raw['config']) ? raw['config'] : {};
  const rawKind = raw['kind'];
  const kind: StepState['kind'] =
    rawKind === 'light' ? 'light' : rawKind === 'mcp' ? 'mcp' : 'skill';
  const mcp = isRecord(raw['mcp']) ? (raw['mcp'] as unknown as McpStepBinding) : undefined;
  const rawTier = raw['executionTier'];
  const executionTier: ExecutionTier =
    rawTier === 'fast' || rawTier === 'agentic'
      ? rawTier
      : kind === 'light' || kind === 'mcp'
        ? 'fast'
        : 'agentic';
  return {
    id,
    kind,
    label,
    ...(typeof description === 'string' ? { description } : {}),
    ...(skillId === undefined ? {} : { skillId }),
    ...(skillVersion === undefined ? {} : { skillVersion }),
    ...(variant === undefined ? {} : { variant }),
    ...(mcp === undefined ? {} : { mcp }),
    inputs: asPorts(raw['inputs']),
    outputs: asPorts(raw['outputs']),
    executionTier,
    config,
  };
}

function normalizedStepNode(node: StepNode, state: StepState): StepNode {
  const raw = node as unknown as Record<string, unknown>;
  if (state.kind === 'light') {
    return {
      ...node,
      id: state.id,
      label: state.label,
      kind: 'light',
      executionTier: state.executionTier,
      inputs: state.inputs,
      outputs: state.outputs,
      config: state.config,
    };
  }
  if (state.kind === 'mcp') {
    const binding =
      state.mcp ?? (isRecord(raw['mcp']) ? (raw['mcp'] as unknown as McpStepBinding) : undefined);
    return {
      ...node,
      id: state.id,
      label: state.label,
      kind: 'mcp',
      executionTier: state.executionTier,
      ...(binding === undefined ? {} : { mcp: binding }),
      inputs: state.inputs,
      outputs: state.outputs,
      config: state.config,
    };
  }
  const rawSkillRef = isRecord(raw['skillRef']) ? raw['skillRef'] : undefined;
  const skillId =
    rawSkillRef !== undefined && nonEmptyString(rawSkillRef['skillId'])
      ? rawSkillRef['skillId']
      : (state.skillId ?? '');
  const skillVersion =
    rawSkillRef !== undefined && nonEmptyString(rawSkillRef['skillVersion'])
      ? rawSkillRef['skillVersion']
      : (state.skillVersion ?? '1.0.0');
  return {
    ...node,
    id: state.id,
    label: state.label,
    kind: 'skill',
    executionTier: state.executionTier,
    skillRef: {
      skillId,
      skillVersion,
      ...(state.variant === undefined ? {} : { variant: state.variant }),
    },
    inputs: state.inputs,
    outputs: state.outputs,
    config: state.config,
  };
}

function defaultStateForUpdate(mutation: UpdateStepMutation, nodeId: string): StepState {
  const patch = mutation.patch;
  const makesLight = patch.lightPrompt !== undefined || patch.transformOp !== undefined;
  return {
    id: nodeId,
    kind: makesLight ? 'light' : 'skill',
    label: typeof patch.label === 'string' ? patch.label : nodeId,
    ...(typeof patch.skillId === 'string' && patch.skillId !== '' ? { skillId: patch.skillId } : {}),
    skillVersion:
      typeof patch.skillVersion === 'string' && patch.skillVersion !== ''
        ? patch.skillVersion
        : patch.skillId === undefined
          ? undefined
          : '1.0.0',
    inputs: asPorts(patch.inputs),
    outputs: asPorts(patch.outputs),
    executionTier: makesLight
      ? 'fast'
      : patch.executionTier === 'fast'
        ? 'fast'
        : 'agentic',
    config: isRecord(patch.config) ? patch.config : {},
  };
}

function hasLaterFork(
  mutations: readonly GraphMutation[],
  index: number,
  nodeId: string,
): boolean {
  for (let cursor = index + 1; cursor < mutations.length; cursor += 1) {
    const mutation = mutations[cursor];
    if (mutation?.kind === 'forkSkillVariant' && mutation.nodeId === nodeId) return true;
  }
  return false;
}

function baseMarkdownFor(skill: ProvenanceSkill): string {
  return skill.skillMarkdown ?? minimalBaseMarkdown(skill.name);
}

function minimalBaseMarkdown(name: string): string {
  return [
    '---',
    `name: ${name}`,
    `description: ${name}`,
    'role: base',
    'executionTier: agentic',
    'allowedTools: []',
    'inputs: []',
    'outputs: []',
    'configSchema: []',
    '---',
    '',
    `# ${name}`,
    '',
  ].join('\n');
}

function taskInstructionFor(state: StepState): string {
  const objective = state.config['objective'];
  if (typeof objective === 'string' && objective.trim() !== '') return objective.trim();
  if (typeof state.description === 'string' && state.description.trim() !== '') {
    return state.description.trim();
  }
  const label = typeof state.label === 'string' ? state.label.trim() : '';
  return label === '' ? state.id : label;
}

function buildDerivedSkillMarkdown(skill: ProvenanceSkill, instruction: string): string {
  const base = baseMarkdownFor(skill);
  const separator = base.endsWith('\n\n') ? '' : base.endsWith('\n') ? '\n' : '\n\n';
  return `${base}${separator}## 本工作流任务指令\n\n${instruction}\n`;
}

function buildForkMutation(
  state: StepState,
  skill: ProvenanceSkill,
): { mutation: Extract<GraphMutation, { kind: 'forkSkillVariant' }>; variant: SkillVariantOverride } {
  const baseSkillId = state.skillId ?? skill.name;
  const baseSkillVersion = state.skillVersion ?? '1.0.0';
  const rawMarkdown = buildDerivedSkillMarkdown(skill, taskInstructionFor(state));
  const skillMarkdown = ensureVariantPreservesBaseContract(baseMarkdownFor(skill), rawMarkdown);
  return {
    mutation: {
      kind: 'forkSkillVariant',
      nodeId: state.id,
      skillMarkdown,
      inputs: state.inputs,
      outputs: state.outputs,
    },
    variant: {
      baseSkillId,
      baseSkillVersion,
      variantId: `${state.id}-variant`,
      skillMarkdown,
      inputs: state.inputs,
      outputs: state.outputs,
    },
  };
}

function availabilityHint(skills: readonly ProvenanceSkill[]): string {
  const business = skills
    .filter((skill) => skillRole(skill) === 'business')
    .map((skill) => skill.name);
  const base = skills
    .filter((skill) => skillRole(skill) === 'base')
    .map((skill) => skill.name);
  const parts: string[] = [
    business.length > 0
      ? `可用业务公共步骤：${business.join('、')}`
      : '当前暂无已发布的业务公共步骤',
  ];
  if (base.length > 0) parts.push(`通用能力底板：${base.join('、')}（须派生为本图定制步骤）`);
  parts.push('无匹配时请改用轻量步骤（kind=light）');
  return parts.join('；');
}

/* ---------- variant normalization & contract preservation ---------- */

function normalizeVariant(params: {
  nodeId: string;
  skillId: string;
  skillVersion: string;
  variant: unknown;
  inputs: PortSpec[];
  outputs: PortSpec[];
  availability: string;
}): SkillVariantOverride {
  const { nodeId, skillId, skillVersion, variant, availability } = params;
  if (!isRecord(variant)) {
    throw new ProvenanceError(nodeId, '的定制变体 variant 必须是对象', availability);
  }
  if (!nonEmptyString(variant['skillMarkdown'])) {
    throw new ProvenanceError(
      nodeId,
      '的定制变体缺少非空 skillMarkdown（必须是完整的 SKILL.md 文本）',
      availability,
    );
  }
  const baseSkillId = variant['baseSkillId'];
  if (!nonEmptyString(baseSkillId)) {
    throw new ProvenanceError(nodeId, '的定制变体缺少 baseSkillId', availability);
  }
  if (baseSkillId !== skillId) {
    throw new ProvenanceError(
      nodeId,
      `的定制变体 baseSkillId "${baseSkillId}" 与步骤绑定的技能 "${skillId}" 不一致（variant 必须基于步骤当前绑定的技能）`,
      availability,
    );
  }
  const baseSkillVersion = nonEmptyString(variant['baseSkillVersion'])
    ? variant['baseSkillVersion']
    : skillVersion;
  const variantId = nonEmptyString(variant['variantId'])
    ? variant['variantId']
    : `${nodeId}-variant`;
  const scripts = isRecord(variant['scripts'])
    ? (variant['scripts'] as Record<string, string>)
    : undefined;
  return {
    baseSkillId: skillId,
    baseSkillVersion,
    variantId,
    skillMarkdown: variant['skillMarkdown'],
    ...(scripts === undefined ? {} : { scripts }),
    inputs: Array.isArray(variant['inputs']) ? (variant['inputs'] as PortSpec[]) : params.inputs,
    outputs: Array.isArray(variant['outputs']) ? (variant['outputs'] as PortSpec[]) : params.outputs,
  };
}

function variantsEqual(a: SkillVariantOverride, b: SkillVariantOverride): boolean {
  return (
    a.baseSkillId === b.baseSkillId &&
    a.baseSkillVersion === b.baseSkillVersion &&
    a.variantId === b.variantId &&
    a.skillMarkdown === b.skillMarkdown &&
    JSON.stringify(a.scripts ?? {}) === JSON.stringify(b.scripts ?? {}) &&
    JSON.stringify(a.inputs) === JSON.stringify(b.inputs) &&
    JSON.stringify(a.outputs) === JSON.stringify(b.outputs)
  );
}

function applyVariantContract(
  nodeId: string,
  skill: ProvenanceSkill,
  variant: SkillVariantOverride,
): SkillVariantOverride {
  const baseMarkdown =
    skillRole(skill) === 'base' ? baseMarkdownFor(skill) : skill.skillMarkdown;
  if (baseMarkdown === undefined) return variant;
  const normalized = ensureVariantPreservesBaseContract(baseMarkdown, variant.skillMarkdown);
  if (normalized === variant.skillMarkdown) return variant;
  void nodeId;
  return { ...variant, skillMarkdown: normalized };
}

function frontmatterScalar(markdown: string | undefined, key: string): string | undefined {
  if (typeof markdown !== 'string') return undefined;
  const split = splitFrontmatter(markdown);
  if (split === null) return undefined;
  const parsed = parseFrontmatterEntries(split.innerLines);
  const entry = parsed.entries.find((candidate) => candidate.key === key);
  if (entry === undefined) return undefined;
  const raw = entryScalarRaw(entry);
  if (raw === '') return undefined;
  const parsedValue = parseScalarText(raw);
  return parsedValue === null ? undefined : parsedValue;
}

function executionTierOfSkill(skill: ProvenanceSkill): ExecutionTier | undefined {
  if (skill.executionTier === 'fast' || skill.executionTier === 'agentic') {
    return skill.executionTier;
  }
  const parsed = frontmatterScalar(skill.skillMarkdown, 'executionTier');
  if (parsed === 'fast' || parsed === 'agentic') return parsed;
  return undefined;
}

function baseExecutionTier(skill: ProvenanceSkill): ExecutionTier {
  return executionTierOfSkill(skill) ?? 'agentic';
}

const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/;
const CONTRACT_KEYS = [
  'name',
  'description',
  'allowedTools',
  'executionTier',
  'configSchema',
] as const;
const CONFIG_FIELD_KEYS = ['key', 'label', 'type', 'required', 'default', 'description'] as const;
const FIELD_KINDS = ['string', 'number', 'boolean', 'array', 'object'] as const;

interface FrontmatterSplit {
  readonly innerLines: readonly string[];
  readonly body: string;
}

function splitFrontmatter(markdown: string): FrontmatterSplit | null {
  const lines = markdown.split(/\r?\n/);
  if ((lines[0] ?? '').trim() !== '---') return null;
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? '').trim() === '---') {
      closing = index;
      break;
    }
  }
  if (closing === -1) return null;
  return {
    innerLines: lines.slice(1, closing),
    body: lines.slice(closing + 1).join('\n'),
  };
}

interface FrontmatterEntry {
  key: string;
  lines: string[];
  hasInlineScalar: boolean;
}

interface ParsedFrontmatter {
  entries: FrontmatterEntry[];
  preamble: string[];
  valid: boolean;
}

function parseFrontmatterEntries(innerLines: readonly string[]): ParsedFrontmatter {
  const entries: FrontmatterEntry[] = [];
  const preamble: string[] = [];
  const seen = new Set<string>();
  let current: FrontmatterEntry | null = null;
  let valid = true;

  for (const line of innerLines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      if (current === null) preamble.push(line);
      else current.lines.push(line);
      continue;
    }
    const match = KEY_LINE.exec(line);
    if (match !== null) {
      const key = match[1] ?? '';
      if (seen.has(key)) valid = false;
      seen.add(key);
      const rawValue = stripInlineComment(match[2] ?? '').trim();
      current = { key, lines: [line], hasInlineScalar: rawValue !== '' };
      entries.push(current);
      continue;
    }
    if (current === null) {
      valid = false;
      continue;
    }
    if (current.hasInlineScalar) {
      valid = false;
      current.lines.push(line);
      continue;
    }
    const isBlockLine = /^\s/.test(line) || /^-(?:\s|$)/.test(trimmed);
    if (!isBlockLine) valid = false;
    current.lines.push(line);
  }

  return { entries, preamble, valid };
}

function entryScalarRaw(entry: FrontmatterEntry): string {
  return linesScalarRaw(entry.lines);
}

function linesScalarRaw(lines: readonly string[]): string {
  const firstLine = lines[0] ?? '';
  const match = KEY_LINE.exec(firstLine);
  return stripInlineComment(match?.[2] ?? '').trim();
}

function extractBaseBlocks(innerLines: readonly string[]): Map<string, string[]> {
  const blocks = new Map<string, string[]>();
  for (const entry of parseFrontmatterEntries(innerLines).entries) {
    if (blocks.has(entry.key)) continue;
    const lines = [...entry.lines];
    while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop();
    blocks.set(entry.key, lines);
  }
  return blocks;
}

function parseScalarText(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed.startsWith('"')) {
    let result = '';
    for (let index = 1; index < trimmed.length; index += 1) {
      const char = trimmed[index] ?? '';
      if (char === '\\') {
        const escaped = trimmed[index + 1];
        if (escaped === undefined) return null;
        result += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
        index += 1;
        continue;
      }
      if (char === '"') {
        if (trimmed.slice(index + 1).trim() !== '') return null;
        return result;
      }
      result += char;
    }
    return null;
  }
  if (trimmed.startsWith("'")) {
    let result = '';
    for (let index = 1; index < trimmed.length; index += 1) {
      const char = trimmed[index] ?? '';
      if (char === "'") {
        if (trimmed[index + 1] === "'") {
          result += "'";
          index += 1;
          continue;
        }
        if (trimmed.slice(index + 1).trim() !== '') return null;
        return result;
      }
      result += char;
    }
    return null;
  }
  return trimmed;
}

function isNullishScalar(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed === '' ||
    /^\[\s*\]$/u.test(trimmed) ||
    trimmed === 'null' ||
    trimmed === '~'
  );
}

function splitFlowItems(inner: string): string[] | null {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index] ?? '';
    if (quote !== null) {
      current += char;
      if (quote === '"' && char === '\\') {
        const next = inner[index + 1];
        if (next !== undefined) {
          current += next;
          index += 1;
        }
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (quote !== null) return null;
  parts.push(current);
  return parts;
}

function parseStringSequenceLines(lines: readonly string[]): string[] | null {
  const raw = linesScalarRaw(lines);
  if (raw !== '') {
    if (!raw.startsWith('[') || !raw.endsWith(']')) return null;
    const inner = raw.slice(1, -1).trim();
    if (inner === '') return [];
    const parts = splitFlowItems(inner);
    if (parts === null) return null;
    const items: string[] = [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed === '') continue;
      const value = parseScalarText(trimmed);
      if (value === null || value.trim() === '') return null;
      items.push(value.trim());
    }
    return items;
  }
  const items: string[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const match = /^-(?:\s+(.*))?$/u.exec(trimmed);
    if (match === null) return null;
    const rest = stripInlineComment(match[1] ?? '').trim();
    if (rest === '') return null;
    const value = parseScalarText(rest);
    if (value === null || value.trim() === '') return null;
    items.push(value.trim());
  }
  return items;
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function renderScalar(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/u.test(value) ? value : JSON.stringify(value);
}

function renderStringSequence(key: string, items: readonly string[]): string[] {
  if (items.length === 0) return [`${key}: []`];
  return [`${key}:`, ...items.map((item) => `  - ${renderScalar(item)}`)];
}

interface ParsedConfigField {
  key: string;
  lines: string[];
}

function parseConfigSchemaLines(lines: readonly string[]): ParsedConfigField[] | null {
  const raw = linesScalarRaw(lines);
  if (raw !== '') {
    return /^\[\s*\]$/u.test(raw) ? [] : null;
  }
  const block = lines.slice(1);
  const items: string[][] = [];
  let current: string[] | null = null;
  let itemIndent: number | null = null;
  for (const line of block) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      if (current !== null) current.push(line);
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const isItem = /^-(?:\s|$)/u.test(trimmed);
    if (isItem) {
      if (itemIndent === null) itemIndent = indent;
      if (indent === itemIndent) {
        if (current !== null) items.push(current);
        current = [line];
        continue;
      }
      return null;
    }
    if (current === null) return null;
    if (indent <= (itemIndent ?? indent)) return null;
    current.push(line);
  }
  if (current !== null) items.push(current);
  const parsed: ParsedConfigField[] = [];
  for (const item of items) {
    const field = parseConfigFieldItem(item);
    if (field === null) continue;
    parsed.push(field);
  }
  return parsed;
}

function parseConfigFieldItem(lines: readonly string[]): ParsedConfigField | null {
  const first = lines[0] ?? '';
  const trimmedFirst = first.trim();
  const match = /^-\s+(.*)$/u.exec(trimmedFirst);
  if (match === null) return null;
  const itemIndent = first.length - first.trimStart().length;
  const mappingLines: string[] = [match[1] ?? ''];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= itemIndent) return null;
    if (/^-(?:\s|$)/u.test(trimmed)) return null;
    mappingLines.push(trimmed);
  }
  const values = new Map<string, string>();
  for (const line of mappingLines) {
    const fieldMatch = KEY_LINE.exec(line);
    if (fieldMatch === null) return null;
    const key = fieldMatch[1] ?? '';
    if (values.has(key)) return null;
    if (!(CONFIG_FIELD_KEYS as readonly string[]).includes(key)) return null;
    const value = stripInlineComment(fieldMatch[2] ?? '').trim();
    if (value === '') return null;
    values.set(key, value);
  }
  const keyRaw = values.get('key');
  const labelRaw = values.get('label');
  const typeRaw = values.get('type');
  const requiredRaw = values.get('required');
  if (keyRaw === undefined || labelRaw === undefined || typeRaw === undefined || requiredRaw === undefined) {
    return null;
  }
  const key = parseScalarText(keyRaw);
  const label = parseScalarText(labelRaw);
  const type = parseScalarText(typeRaw);
  const required = parseScalarText(requiredRaw);
  if (key === null || key.trim() === '') return null;
  if (label === null || label.trim() === '') return null;
  if (type === null || !(FIELD_KINDS as readonly string[]).includes(type.trim())) return null;
  if (required === null || (required.trim() !== 'true' && required.trim() !== 'false')) return null;
  const fieldType = type.trim();

  let defaultLine: string | undefined;
  const defaultRaw = values.get('default');
  if (defaultRaw !== undefined) {
    const parsedDefault = parseScalarText(defaultRaw);
    if (parsedDefault === null) return null;
    switch (fieldType) {
      case 'string':
        defaultLine = `    default: ${JSON.stringify(parsedDefault)}`;
        break;
      case 'number': {
        const trimmed = parsedDefault.trim();
        if (trimmed === '' || !Number.isFinite(Number(trimmed))) return null;
        defaultLine = `    default: ${String(Number(trimmed))}`;
        break;
      }
      case 'boolean': {
        const trimmed = parsedDefault.trim();
        if (trimmed !== 'true' && trimmed !== 'false') return null;
        defaultLine = `    default: ${trimmed}`;
        break;
      }
      case 'array': {
        try {
          const parsed = JSON.parse(defaultRaw) as unknown;
          if (!Array.isArray(parsed)) return null;
          defaultLine = `    default: ${JSON.stringify(parsed)}`;
        } catch {
          return null;
        }
        break;
      }
      case 'object': {
        try {
          const parsed = JSON.parse(defaultRaw) as unknown;
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
          defaultLine = `    default: ${JSON.stringify(parsed)}`;
        } catch {
          return null;
        }
        break;
      }
    }
  }

  let descriptionLine: string | undefined;
  const descriptionRaw = values.get('description');
  if (descriptionRaw !== undefined) {
    const description = parseScalarText(descriptionRaw);
    if (description === null) return null;
    descriptionLine = `    description: ${JSON.stringify(description)}`;
  }

  const canonical = [
    `  - key: ${renderScalar(key.trim())}`,
    `    label: ${JSON.stringify(label)}`,
    `    type: ${fieldType}`,
    `    required: ${required.trim()}`,
    ...(defaultLine === undefined ? [] : [defaultLine]),
    ...(descriptionLine === undefined ? [] : [descriptionLine]),
  ];
  return { key: key.trim(), lines: canonical };
}

/**
 * Ensure a base-skill variant keeps the base skill's contract.
 *
 * A model-authored variant may be plain Markdown (no frontmatter at all), or carry a
 * partial frontmatter that forgot `allowedTools` / `executionTier` / `configSchema` (or the
 * required `name` / `description`). Missing pieces are deterministically backfilled from
 * the base `SKILL.md` frontmatter; the variant's own body and other keys are preserved.
 *
 * Contract keys are repaired rather than merely backfilled:
 * - `allowedTools` is the union of the base list and the variant's valid list (an empty,
 *   nullish, scalar or malformed value falls back to the full base list);
 * - `executionTier` always keeps the base declaration;
 * - `configSchema` is merged by `key`, restoring missing base fields (e.g. `objective`)
 *   while keeping the variant's valid additions.
 *
 * Unparseable frontmatter falls back to prepending the complete base frontmatter so the
 * original variant text survives verbatim as the body and the result stays parseable by
 * `parseSkillManifest`.
 */
export function ensureVariantPreservesBaseContract(
  baseSkillMarkdown: string,
  variantMarkdown: string,
): string {
  const baseSplit = splitFrontmatter(baseSkillMarkdown);
  if (baseSplit === null) return variantMarkdown;
  const baseFrontmatter = ['---', ...baseSplit.innerLines, '---'].join('\n');
  const baseBlocks = extractBaseBlocks(baseSplit.innerLines);

  const variantSplit = splitFrontmatter(variantMarkdown);
  if (variantSplit === null) {
    return `${baseFrontmatter}\n\n${variantMarkdown}`;
  }
  const parsed = parseFrontmatterEntries(variantSplit.innerLines);
  if (!parsed.valid) {
    return `${baseFrontmatter}\n\n${variantMarkdown}`;
  }

  const entries = parsed.entries.map((entry) => ({ ...entry, lines: [...entry.lines] }));
  const byKey = new Map<string, FrontmatterEntry>();
  for (const entry of entries) {
    if (!byKey.has(entry.key)) byKey.set(entry.key, entry);
  }

  let changed = false;
  const appended: string[] = [];
  for (const key of CONTRACT_KEYS) {
    const baseBlock = baseBlocks.get(key);
    if (baseBlock === undefined) continue;
    const existing = byKey.get(key);

    if (key === 'name' || key === 'description') {
      if (existing === undefined) {
        appended.push(...baseBlock);
        changed = true;
        continue;
      }
      const raw = entryScalarRaw(existing);
      const hasBlockLines = existing.lines
        .slice(1)
        .some((line) => line.trim() !== '' && !line.trim().startsWith('#'));
      const parsedValue = raw === '' ? null : parseScalarText(raw);
      if (
        raw === '' ||
        hasBlockLines ||
        parsedValue === null ||
        parsedValue.trim() === '' ||
        isNullishScalar(raw)
      ) {
        existing.lines = [...baseBlock];
        changed = true;
      }
      continue;
    }

    if (key === 'allowedTools') {
      const baseTools = parseStringSequenceLines(baseBlock) ?? [];
      if (existing === undefined) {
        appended.push(...baseBlock);
        changed = true;
        continue;
      }
      const variantTools = parseStringSequenceLines(existing.lines);
      const merged =
        variantTools === null || variantTools.length === 0
          ? baseTools
          : baseTools.length === 0
            ? dedupe(variantTools)
            : dedupe([...baseTools, ...variantTools]);
      const rendered = renderStringSequence('allowedTools', merged);
      if (existing.lines.join('\n') !== rendered.join('\n')) {
        existing.lines = rendered;
        changed = true;
      }
      continue;
    }

    if (key === 'executionTier') {
      const baseTier = parseScalarText(linesScalarRaw(baseBlock));
      if (baseTier !== 'fast' && baseTier !== 'agentic') continue;
      const rendered = [`executionTier: ${baseTier}`];
      if (existing === undefined) {
        appended.push(...rendered);
        changed = true;
        continue;
      }
      if (existing.lines.join('\n') !== rendered.join('\n')) {
        existing.lines = rendered;
        changed = true;
      }
      continue;
    }

    if (key === 'configSchema') {
      const baseFields = parseConfigSchemaLines(baseBlock);
      if (existing === undefined) {
        appended.push(...baseBlock);
        changed = true;
        continue;
      }
      const variantFields = parseConfigSchemaLines(existing.lines);
      let rendered: string[];
      if (variantFields === null || variantFields.length === 0) {
        rendered =
          baseFields === null
            ? [...baseBlock]
            : baseFields.length === 0
              ? ['configSchema: []']
              : ['configSchema:', ...baseFields.flatMap((field) => field.lines)];
      } else {
        const seenKeys = new Set(variantFields.map((field) => field.key));
        const mergedFields = [
          ...variantFields,
          ...(baseFields ?? []).filter((field) => !seenKeys.has(field.key)),
        ];
        rendered =
          mergedFields.length === 0
            ? ['configSchema: []']
            : ['configSchema:', ...mergedFields.flatMap((field) => field.lines)];
      }
      if (existing.lines.join('\n') !== rendered.join('\n')) {
        existing.lines = rendered;
        changed = true;
      }
      continue;
    }
  }
  if (!changed) return variantMarkdown;

  const inner = [...parsed.preamble, ...entries.flatMap((entry) => entry.lines), ...appended];
  const frontmatter = ['---', ...inner, '---'].join('\n');
  return `${frontmatter}\n${variantSplit.body}`;
}

function stripInlineComment(text: string): string {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (quote !== null) {
      if (char === '\\' && quote === '"') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#') {
      const previous = index === 0 ? ' ' : (text[index - 1] ?? '');
      if (/\s/.test(previous)) return text.slice(0, index);
    }
  }
  return text;
}
