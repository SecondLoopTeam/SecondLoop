import type {
  GraphMutation,
  PortSpec,
  StepNode,
} from '@secondloop/core';

/**
 * Copy-on-write for public skills.
 *
 * Public `skills/` is read-only while a draft is edited, so a parameter tweak and an
 * instruction rewrite are not the same kind of change and must not produce the same
 * mutation:
 *
 * - A value for an already-declared config key is an *override*: `updateStep` writes it
 *   into `config`, the skill package is untouched, and two drafts sharing the skill stay
 *   independent.
 * - A change to the instructions, the output fields or the ports is a *contract* change:
 *   it forks a draft-private `SkillVariantOverride`, whose body is folded into the step's
 *   `inputHash` so the variant is reproducible and its cache entry is its own.
 *
 * Getting this wrong is silent in both directions — a config edit routed through a fork
 * leaves a pointless variant behind, and a prompt edit routed through `config` appears to
 * work while the step keeps running the public body.
 */

export type StepSource = 'public' | 'variant' | 'light';

export function stepSource(node: StepNode): StepSource {
  if (node.kind === 'light') return 'light';
  if (node.skillRef?.variant !== undefined) return 'variant';
  return 'public';
}

/** The same classification from the read-only fields a canvas card carries. */
export function sourceOf(kind: 'skill' | 'light', hasVariant: boolean): StepSource {
  if (kind === 'light') return 'light';
  return hasVariant ? 'variant' : 'public';
}

/**
 * The single source-of-definition label the step card's head carries.
 *
 * Chinese, and exactly three values, because the design gives the head room for one label
 * and the operator's question is only ever "where does this definition live". The English
 * `skillId` and the execution tier are drawer material, not card material.
 */
export const SOURCE_LABEL: Record<StepSource, string> = {
  public: '公共技能',
  variant: '本图技能',
  light: '轻量步骤',
};

/**
 * The same three sources, in the two characters the card's corner badge has room for.
 *
 * The card answers one question — "where does this definition live" — and the drawer
 * spells it out with `SOURCE_LABEL`. A badge wide enough for four characters pushed the
 * step title out of the head, which is the one thing the card is for.
 */
export const SOURCE_BADGE: Record<StepSource, string> = {
  public: '公共',
  variant: '定制',
  light: '轻量',
};

export interface StepEditDraft {
  label?: string;
  config?: Record<string, unknown>;
  /** Editing the prompt of an inline-prompt light step. */
  lightPrompt?: string;
  /** Editing the derived body of a public skill step: always a fork. */
  skillMarkdown?: string;
  inputs?: PortSpec[];
  outputs?: PortSpec[];
}

export interface StepEditPlan {
  /** `config` means "write the override"; `fork` means "derive a private variant". */
  route: 'config' | 'fork' | 'light' | 'label';
  mutations: GraphMutation[];
  /** Shown above the form: what the operator is about to do to the skill library. */
  note: string;
  /** Config keys the operator tried to set that the skill never declared. */
  undeclaredKeys: string[];
}

function portSignature(ports: readonly PortSpec[]): string {
  return JSON.stringify(
    ports.map((port) => [
      port.slot,
      port.label,
      port.required,
      port.dataType.media,
      port.dataType.cardinality,
      port.dataType.semanticTag ?? '',
      port.dataType.requiredFields ?? {},
      port.dataType.mediaConstraints ?? {},
    ]),
  );
}

export function portsChanged(
  before: readonly PortSpec[],
  after: readonly PortSpec[],
): boolean {
  return portSignature(before) !== portSignature(after);
}

/**
 * Decide what one drawer submission turns into.
 *
 * The split is by *what the change touches*, not by which control the operator used: a
 * port edit made in the config form is still a contract change, and a config key typed into
 * the JSON box is still an override.
 */
export function planStepEdit(params: {
  node: StepNode;
  draft: StepEditDraft;
  /** Keys the bound skill declares, from `SkillSummary.configSchema`. */
  declaredKeys: readonly string[];
}): StepEditPlan {
  const { node, draft, declaredKeys } = params;
  const source = stepSource(node);

  if (source === 'light') {
    const mutations: GraphMutation[] = [];
    if (draft.label !== undefined && draft.label !== node.label) {
      mutations.push({ kind: 'updateStep', nodeId: node.id, patch: { label: draft.label } });
    }
    if (draft.lightPrompt !== undefined && draft.lightPrompt !== (node.lightSpec?.prompt ?? '')) {
      mutations.push({
        kind: 'updateStep',
        nodeId: node.id,
        patch: { lightPrompt: draft.lightPrompt },
      });
    }
    if (draft.inputs !== undefined && portsChanged(node.inputs, draft.inputs)) {
      mutations.push({ kind: 'updateStep', nodeId: node.id, patch: { inputs: draft.inputs } });
    }
    if (draft.outputs !== undefined && portsChanged(node.outputs, draft.outputs)) {
      mutations.push({ kind: 'updateStep', nodeId: node.id, patch: { outputs: draft.outputs } });
    }
    return {
      route: 'light',
      mutations,
      note: 'A light step has no skill package, so this edit only touches the draft.',
      undeclaredKeys: [],
    };
  }

  const undeclaredKeys: string[] = [];
  const configMutations: GraphMutation[] = [];
  const config = draft.config;
  if (config !== undefined) {
    const changed: Record<string, unknown> = { ...node.config };
    for (const [key, value] of Object.entries(config)) {
      if (declaredKeys.length > 0 && !declaredKeys.includes(key)) {
        undeclaredKeys.push(key);
        continue;
      }
      changed[key] = value;
    }
    if (JSON.stringify(changed) !== JSON.stringify(node.config)) {
      configMutations.push({ kind: 'updateStep', nodeId: node.id, patch: { config: changed } });
    }
  }

  const contractChanged =
    draft.skillMarkdown !== undefined ||
    (draft.inputs !== undefined && portsChanged(node.inputs, draft.inputs)) ||
    (draft.outputs !== undefined && portsChanged(node.outputs, draft.outputs));

  if (contractChanged) {
    const variant = node.skillRef?.variant;
    const mutations: GraphMutation[] = [];
    if (configMutations.length > 0) mutations.push(...configMutations);
    mutations.push({
      kind: 'forkSkillVariant',
      nodeId: node.id,
      // The variant body must be complete: a fork that omits the body would hash as an
      // empty document and silently change what the step does.
      skillMarkdown:
        draft.skillMarkdown ??
        variant?.skillMarkdown ??
        `# ${node.label}\n\nDerived from ${node.skillRef?.skillId ?? 'an unknown skill'}.\n`,
      ...(draft.inputs === undefined ? {} : { inputs: draft.inputs }),
      ...(draft.outputs === undefined ? {} : { outputs: draft.outputs }),
    });
    return {
      route: 'fork',
      mutations,
      note:
        source === 'variant'
          ? 'This rewrites this graph\'s private copy. The public skill package is not touched.'
          : 'Changing instructions or ports forks a private copy for this graph. The public skill package is not touched.',
      undeclaredKeys,
    };
  }

  if (configMutations.length > 0) {
    return {
      route: 'config',
      mutations: configMutations,
      note: 'A declared config key is an override on this step; the skill package is not touched.',
      undeclaredKeys,
    };
  }

  if (draft.label !== undefined && draft.label !== node.label) {
    return {
      route: 'label',
      mutations: [{ kind: 'updateStep', nodeId: node.id, patch: { label: draft.label } }],
      note: 'Only the card label changes.',
      undeclaredKeys,
    };
  }

  return { route: 'config', mutations: [], note: 'Nothing changed.', undeclaredKeys };
}

/** `promoteVariantToSkill`, or `exportLightToSkill` for a light step. */
export function planPublish(node: StepNode, targetSkillId: string): GraphMutation {
  const trimmed = targetSkillId.trim();
  if (trimmed === '') throw new Error('a target skill id is required');
  if (node.kind === 'light') {
    return { kind: 'exportLightToSkill', nodeId: node.id, targetSkillId: trimmed };
  }
  return { kind: 'promoteVariantToSkill', nodeId: node.id, targetSkillId: trimmed };
}

/** Whether publishing is even meaningful for this step. */
export function canPublish(node: StepNode): boolean {
  const source = stepSource(node);
  return source === 'variant' || source === 'light';
}

/**
 * The form rows the drawer renders.
 *
 * Declared keys get typed controls; anything else the step's `config` already carries is
 * shown as JSON text, because a value the skill never declared can only have arrived by
 * hand and re-typing it as a string would change its type.
 */
export interface ConfigField {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  required: boolean;
  value: unknown;
  description?: string;
  declared: boolean;
}

/** A skill's declaration, as the palette hands it over. */
export interface SkillOption {
  /** The skill's human-readable summary, which the node-creator picker searches. */
  description?: string;
  skillId: string;
  name: string;
  executionTier: StepNode['executionTier'];
  inputs: PortSpec[];
  outputs: PortSpec[];
  configSchema: ConfigSchemaEntry[];
}

export type ConfigSchemaEntry = {
  key: string;
  label: string;
  type: ConfigField['type'];
  required: boolean;
  default?: unknown;
  description?: string;
};

/**
 * Config keys a dedicated control owns, so they must never fall back to a bare 「技能参数」
 * text field: `browserProfileKey` is chosen by the step drawer's 「网站账号连接」 dropdown.
 */
const RESERVED_CONFIG_KEYS = new Set<string>(['browserProfileKey']);

/**
 * Config keys from pre-Issue-#30 browser graphs. The runtime projects them into `objective`
 * (and drops `maxPages`), so the drawer must neither render them as JSON text fields nor
 * trigger array/object parse errors on their old values.
 */
const LEGACY_CONFIG_KEYS = new Set<string>(['targetUrl', 'maxPages', 'scope']);

export function configFields(
  node: StepNode,
  schema: readonly ConfigSchemaEntry[],
): ConfigField[] {
  const fields: ConfigField[] = schema
    .filter((entry) => !RESERVED_CONFIG_KEYS.has(entry.key) && !LEGACY_CONFIG_KEYS.has(entry.key))
    .map((entry) => ({
      key: entry.key,
      label: entry.label,
      type: entry.type,
      required: entry.required,
      value: node.config[entry.key] ?? entry.default,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      declared: true,
    }));

  const declared = new Set(schema.map((entry) => entry.key));
  for (const [key, value] of Object.entries(node.config)) {
    if (declared.has(key)) continue;
    if (RESERVED_CONFIG_KEYS.has(key)) continue;
    if (LEGACY_CONFIG_KEYS.has(key)) continue;
    fields.push({
      key,
      label: key,
      type: 'object',
      required: false,
      value,
      declared: false,
    });
  }
  return fields;
}

/** Parse a form control's raw string into the declared type, or report why it cannot. */
export function parseConfigValue(
  raw: string,
  type: ConfigField['type'],
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (type === 'string') return { ok: true, value: raw };
  if (type === 'number') {
    if (trimmed === '') return { ok: true, value: undefined };
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? { ok: true, value: parsed } : { ok: false, error: 'not a number' };
  }
  if (type === 'boolean') {
    if (trimmed === 'true') return { ok: true, value: true };
    if (trimmed === 'false') return { ok: true, value: false };
    return { ok: false, error: 'expected true or false' };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false, error: `expected JSON for an ${type} field` };
  }
}
