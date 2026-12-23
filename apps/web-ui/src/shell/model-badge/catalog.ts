import type {
  GraphIR,
  ModelDefaultsView,
  ModelView,
  ProviderView,
  SkillSummary,
  StepModelSource,
  StepNode,
} from '@secondloop/core';
import { isStepNode } from '@secondloop/core';
import type { StepModelBadge } from '@secondloop/ui-canvas';
import { formatContext } from '../model-center/labels.js';
import type { ModelCatalog, ModelCatalogEntry, ModelProviderGroup } from './types.js';

/**
 * The pure half of the drawer's model binding UI: catalogue projection, badge composition and
 * the two structural questions the section asks about a step.
 *
 * Kept away from React and from the HTTP client so every rule the UI claims — "a builtin
 * transform has no model", "the image slot only appears for a `generate_image` step", "the
 * badge is absent unless the step is pinned" — is testable without a DOM or a network.
 */

/** Build the catalogue the drawer and the canvas read, from the three model-centre reads. */
export function buildModelCatalog(
  models: readonly ModelView[],
  providers: readonly ProviderView[],
  defaults: ModelDefaultsView,
): ModelCatalog {
  const byId: Record<string, ModelCatalogEntry> = {};
  const byKey: Record<string, ModelCatalogEntry> = {};
  for (const model of models) {
    const entry = toEntry(model);
    byId[entry.modelId] = entry;
    // A wire name is unique per channel, not globally; the first enabled one wins so a
    // legacy pin resolves to a model that can actually run.
    const previous = byKey[entry.modelKey];
    if (previous === undefined || (!previous.enabled && entry.enabled)) {
      byKey[entry.modelKey] = entry;
    }
  }

  const groups = groupEnabledModels(models, providers);

  return {
    byId,
    byKey,
    groups,
    defaults: {
      ...(defaults.llmModelId === undefined ? {} : { llmModelId: defaults.llmModelId }),
      ...(typeof defaults.imageModelId === 'string' ? { imageModelId: defaults.imageModelId } : {}),
    },
  };
}

function toEntry(model: ModelView): ModelCatalogEntry {
  const contextWindow = model.capabilities.contextWindow;
  return {
    modelId: model.id,
    displayName: model.displayName,
    modelKey: model.modelKey,
    providerId: model.providerId,
    providerName: model.providerName,
    kind: model.kind,
    protocol: model.protocol,
    enabled: model.enabled,
    visionState: model.visionState,
    capabilitiesVision: model.capabilities.vision,
    ...(contextWindow === undefined || contextWindow <= 0 ? {} : { contextWindow }),
    ...(model.purposeNote === undefined || model.purposeNote === '' ? {} : { purposeNote: model.purposeNote }),
    inputModalities: model.capabilities.inputModalities ?? [],
  };
}

/**
 * Enabled models by channel.
 *
 * The order is the settings centre's: channels by `sortOrder` (then name, so two unset orders
 * never swap places between renders), models by their own `sortOrder` then display name.
 * Disabled models are dropped here — a select may only offer a model the runtime will call.
 */
function groupEnabledModels(
  models: readonly ModelView[],
  providers: readonly ProviderView[],
): ModelProviderGroup[] {
  const order = new Map<string, number>();
  const names = new Map<string, string>();
  for (const provider of providers) {
    order.set(provider.id, provider.sortOrder);
    names.set(provider.id, provider.name);
  }

  const groups = new Map<string, { providerName: string; entries: ModelView[] }>();
  for (const model of models) {
    if (!model.enabled) continue;
    const existing = groups.get(model.providerId);
    if (existing === undefined) {
      groups.set(model.providerId, {
        providerName: names.get(model.providerId) ?? model.providerName,
        entries: [model],
      });
    } else {
      existing.entries.push(model);
    }
  }

  return [...groups.entries()]
    .sort(([leftId, left], [rightId, right]) => {
      const leftOrder = order.get(leftId) ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = order.get(rightId) ?? Number.MAX_SAFE_INTEGER;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      return left.providerName.localeCompare(right.providerName);
    })
    .map(([providerId, group]) => ({
      providerId,
      providerName: group.providerName,
      models: [...group.entries]
        .sort((left, right) => {
          if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
          return left.displayName.localeCompare(right.displayName);
        })
        .map(toEntry),
    }));
}

/**
 * Whether a model cannot read images.
 *
 * Either verdict counts: the operator-facing `visionState` and the capability block are two
 * records of the same fact, and a probe that wrote only one of them must not turn the hint off.
 * `unknown` is *not* a negative — it is the absence of a verdict, so it never raises the hint.
 */
export function modelLacksVision(entry: ModelCatalogEntry | undefined): boolean {
  if (entry === undefined) return false;
  return entry.visionState === 'false' || entry.capabilitiesVision === 'false';
}

/** `多模态` chip: a model accepts image input, by verdict or by declared modality. */
export function modelAcceptsImages(entry: ModelCatalogEntry): boolean {
  if (entry.visionState === 'false' || entry.capabilitiesVision === 'false') return false;
  return entry.inputModalities.includes('image') || entry.visionState === 'true';
}

/** `200K`-style chip, absent when the context window was never entered or probed. */
export function modelContextLabel(entry: ModelCatalogEntry): string | undefined {
  return formatContext(entry.contextWindow);
}

/** A deterministic data action calls no model at all; the whole section is hidden for it. */
export function stepIsBuiltinTransform(step: StepNode): boolean {
  return step.kind === 'light' && step.lightSpec?.mode === 'builtin_transform';
}

/**
 * A step's `config` as a plain record.
 *
 * `StepNode.config` is typed as a record, but graph jsonb comes from the database and from
 * older drafts: a node whose `config` is missing or is not an object must read as "no
 * config" instead of throwing while the drawer renders — the R2 P0 white screen was exactly
 * `Object.prototype.hasOwnProperty.call(undefined, 'model')` inside the model section.
 */
export function stepConfig(step: StepNode): Record<string, unknown> {
  const config: unknown = step.config;
  return typeof config === 'object' && config !== null ? (config as Record<string, unknown>) : {};
}

const FRONTMATTER_DELIMITER = '---';

/** Cut a YAML comment that is not inside quotes, then trim. */
function stripYamlComment(text: string): string {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#' && (index === 0 || /\s/u.test(text[index - 1] ?? ''))) {
      return text.slice(0, index);
    }
  }
  return text;
}

function unquoteScalar(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * The `allowedTools` a draft-private variant's SKILL.md frontmatter declares.
 *
 * `undefined` means "this variant declares none, or the declaration cannot be read" — the
 * caller then falls back to the base skill's grants, which is what the runtime does when a
 * variant manifest cannot be parsed. The grammar accepted is the two shapes the server's
 * manifest reader accepts for this key: a flow sequence (`allowedTools: [a, b]`) and a block
 * sequence (`allowedTools:` then `- a` lines). Everything else in the frontmatter is ignored
 * — the drawer needs this one list, not a second YAML implementation to keep in step.
 */
export function variantAllowedTools(skillMarkdown: string): readonly string[] | undefined {
  const lines = skillMarkdown.split(/\r?\n/u);
  if (lines[0]?.trim() !== FRONTMATTER_DELIMITER) return undefined;
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === FRONTMATTER_DELIMITER) {
      closing = index;
      break;
    }
  }
  if (closing === -1) return undefined;

  for (let index = 1; index < closing; index += 1) {
    const line = lines[index] ?? '';
    // Only a top-level key: an indented `allowedTools` belongs to some nested mapping.
    if (/^\s/u.test(line)) continue;
    const match = /^allowedTools\s*:(.*)$/u.exec(line);
    if (match === null) continue;
    const rest = stripYamlComment(match[1] ?? '').trim();
    if (rest === '') {
      const items: string[] = [];
      let cursor = index + 1;
      while (cursor < closing) {
        const itemLine = lines[cursor] ?? '';
        const trimmed = itemLine.trim();
        if (trimmed === '' || trimmed.startsWith('#')) {
          cursor += 1;
          continue;
        }
        if (!/^\s/u.test(itemLine) || !trimmed.startsWith('-')) break;
        const item = unquoteScalar(stripYamlComment(trimmed.slice(1)));
        if (item === '') return undefined;
        items.push(item);
        cursor += 1;
      }
      return items;
    }
    if (!rest.startsWith('[') || !rest.endsWith(']')) return undefined;
    const inner = rest.slice(1, -1).trim();
    if (inner === '') return [];
    const items = inner.split(',').map((part) => unquoteScalar(part));
    if (items.some((item) => item === '')) return undefined;
    return items;
  }
  return undefined;
}

/**
 * The tool grants that actually govern this step.
 *
 * A draft-private variant carries its own SKILL.md and may add or drop `generate_image`; judging
 * the step by the public skill's list drew (or hid) a slot that did not match what runs.
 * `undefined` means "unknown": neither the variant nor a loaded skill list says.
 */
export function effectiveAllowedTools(
  step: StepNode,
  skill: SkillSummary | undefined,
): readonly string[] | undefined {
  const markdown = step.skillRef?.variant?.skillMarkdown;
  if (markdown !== undefined) {
    const declared = variantAllowedTools(markdown);
    if (declared !== undefined) return declared;
  }
  return skill?.allowedTools;
}

export type ImageToolState = 'used' | 'unused' | 'unknown';

/** Whether the step may call `generate_image`: yes, no, or its grants are not readable yet. */
export function stepImageToolState(
  step: StepNode,
  skill: SkillSummary | undefined,
): ImageToolState {
  if (step.kind !== 'skill') return 'unused';
  const tools = effectiveAllowedTools(step, skill);
  if (tools === undefined) return 'unknown';
  return tools.includes('generate_image') ? 'used' : 'unused';
}

/**
 * Whether the step reaches the `generate_image` tool, read from the grants that actually apply
 * (the variant's declaration when it has one, else the base skill's `allowedTools`).
 */
export function stepUsesImageTool(step: StepNode, skill: SkillSummary | undefined): boolean {
  return stepImageToolState(step, skill) === 'used';
}

/**
 * Tools that only make sense with a model that can actually see the page.
 *
 * `browser_screenshot` feeds a picture back to the model, and `browser_click_at` clicks at a
 * normalized coordinate the model read off that picture — both are unusable by a text-only
 * model, which is exactly what the amber hint warns about.
 */
const VISION_TOOLS: readonly string[] = ['browser_screenshot', 'browser_click_at'];

/** Whether this step's job depends on the model looking at page screenshots. */
export function stepDependsOnVision(step: StepNode, skill: SkillSummary | undefined): boolean {
  if (step.kind !== 'skill') return false;
  const skillId = step.skillRef?.skillId ?? '';
  // The browser agent's whole loop is screenshot → decide → act, whether or not its tool list
  // spells the screenshot tool out.
  if (skillId === 'browser-agent') return true;
  // Same effective grants as the image slot: a variant that added a vision tool is a step that
  // depends on vision, even when the public skill's list never mentioned it.
  const tools = effectiveAllowedTools(step, skill);
  if (tools === undefined) return false;
  return tools.some(
    (tool) => VISION_TOOLS.includes(tool) || tool.startsWith('mcp__browser'),
  );
}

/** The model a step's language turn will use: its own pin, else the workspace default. */
export function effectiveLlmEntry(
  step: StepNode,
  catalog: ModelCatalog | null,
): ModelCatalogEntry | undefined {
  if (catalog === null) return undefined;
  const pinned = step.models?.llm?.modelId;
  if (pinned !== undefined && pinned !== '') return catalog.byId[pinned];
  const fallback = catalog.defaults.llmModelId;
  return fallback === undefined ? undefined : catalog.byId[fallback];
}

/** The legacy wire name a step still carries, if any. */
export function legacyModelName(step: StepNode): string | undefined {
  const value = stepConfig(step)['model'];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Whether the legacy row applies: a pin-less step whose `config.model` is still set.
 *
 * Only a `fast` step ever read that field, so an agentic step's leftover value is dead jsonb
 * and offering to "switch it to the model library" there would invite a pointless write.
 */
export function legacyModelVisible(step: StepNode): boolean {
  if (step.executionTier !== 'fast') return false;
  const llm = step.models?.llm;
  if (llm?.modelId !== undefined && llm.modelId !== '') return false;
  return legacyModelName(step) !== undefined;
}

/** The source the section header shows: the language slot's own origin, else default. */
export function stepLlmSource(step: StepNode): StepModelSource {
  return step.models?.llm?.source ?? 'default';
}

/**
 * The canvas badge, or `undefined` when nothing is pinned.
 *
 * A badge means "this step does not follow the default", so a slot the runtime would resolve
 * as `default` never produces one — the card stays exactly as quiet as it was before the model
 * centre. A `builtin_transform` step cannot call a model, so it never gets one either.
 */
export function stepModelBadge(
  step: StepNode,
  catalog: ModelCatalog | null,
): StepModelBadge | undefined {
  if (stepIsBuiltinTransform(step)) return undefined;

  const llm = step.models?.llm;
  const image = step.models?.image;
  const llmPinned =
    llm !== undefined && llm.source !== 'default' && llm.modelId !== undefined && llm.modelId !== '';
  const imagePinned =
    image !== undefined &&
    image.source !== 'default' &&
    image.modelId !== undefined &&
    image.modelId !== '';
  if (!llmPinned && !imagePinned) return undefined;

  const nameOf = (modelId: string, fallbackLabel: string): string =>
    catalog?.byId[modelId]?.displayName ?? fallbackLabel;

  const parts: string[] = [];
  if (llmPinned && llm?.modelId !== undefined) parts.push(nameOf(llm.modelId, llm.modelId));
  if (imagePinned && image?.modelId !== undefined) {
    parts.push(llmPinned ? '+生图' : `+生图 · ${nameOf(image.modelId, image.modelId)}`);
  }
  // An image-only pin says nothing about which language model runs; the card names what it
  // can, and `+生图` is that fact.
  const source: StepModelSource = llmPinned
    ? (llm?.source ?? 'user_selected')
    : (image?.source ?? 'user_selected');
  return { label: parts.join(' · '), source };
}

/** Every badge for the canvas, keyed by step node id. A `null` graph/catalogue yields none. */
export function buildStepModelBadges(
  graph: GraphIR | null,
  catalog: ModelCatalog | null,
): Record<string, StepModelBadge> {
  if (graph === null || catalog === null) return {};
  const badges: Record<string, StepModelBadge> = {};
  for (const node of graph.nodes) {
    if (!isStepNode(node)) continue;
    const badge = stepModelBadge(node, catalog);
    if (badge !== undefined) badges[node.id] = badge;
  }
  return badges;
}