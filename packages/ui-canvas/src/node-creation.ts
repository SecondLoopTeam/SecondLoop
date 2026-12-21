import type {
  ArtifactNode,
  DataTypeSpec,
  GraphMutation,
  MediaKind,
  StepNode,
  TypeMatchState,
} from '@secondloop/core';
import { DEFAULT_STEP_BUDGET } from '@secondloop/core';
import { compareEdgeTypes, elementFanoutFor } from './edge-types.js';
import type { SkillOption } from './skill-variant.js';

/**
 * The "drag off a card to build the opposite node" gesture, as pure functions.
 *
 * A bipartite graph has exactly two legal successors for any card: an artifact is only ever
 * followed by a step, and a step only ever by an artifact. So the drag chooses the *kind*
 * of the new node for the operator — there is nothing to decide there — and all this module
 * has to answer is which skill (or which media) to build it from, and what pair of mutations
 * lands it without leaving a half-wired card behind.
 *
 * The mutation builders deliberately carry no position: where a card sits is `positions`,
 * which lives beside the graph rather than inside it. The shell records the drop point
 * separately, so a create gesture can never smuggle layout into the orchestration contract.
 */

/** The media kinds a new artifact may be, in the order the design lists them. */
export const MEDIA_OPTIONS: MediaKind[] = [
  'markdown',
  'text',
  'json',
  'image',
  'audio',
  'video',
  'bundle',
];

/** The media name as the design prints it: a format, in plain words. */
export const MEDIA_LABEL: Record<MediaKind, string> = {
  markdown: 'Markdown',
  text: '文本',
  json: 'JSON',
  image: '图片',
  audio: '音频',
  video: '视频',
  bundle: '文件包',
};

/** Which side of the bipartite pair a drag builds. */
export type NodeCreationDirection = 'artifact_to_step' | 'step_to_artifact';

/**
 * Which card a drag off `nodeType` builds. Artifact→step, step→artifact, and nothing else —
 * a drag off any other node kind builds nothing (null), which keeps the gesture from inventing
 * a third role the bipartite contract has no room for.
 */
export function directionFromSourceNodeType(
  nodeType: string,
): NodeCreationDirection | null {
  if (nodeType === 'artifact') return 'artifact_to_step';
  if (nodeType === 'step') return 'step_to_artifact';
  return null;
}

/** What the operator picked in the popover: a skill for the step, a media for the artifact. */
export type NodeCreationChoice =
  | { kind: 'skill'; skill: SkillOption }
  | { kind: 'artifact'; media: MediaKind };

/** A skill candidate paired with how well it receives the upstream artifact. */
export interface RankedSkill {
  skill: SkillOption;
  state: TypeMatchState;
}

const SEVERITY: Record<TypeMatchState, number> = { incompatible: 0, warning: 1, valid: 2 };

/**
 * Order skills so the ones that can actually read the upstream artifact come first.
 *
 * A skill with no input ports cannot be the downstream of an artifact at all — there is no
 * slot for the edge to bind — so it is dropped rather than ranked last: offering it would
 * promise a connection the graph validator then rejects. A skill with no output port is
 * dropped for the same reason on the other side of the pair.
 *
 * A skill is judged by its *best* input port, matching how the existing drop pre-check
 * (`checkConnection`) scores a connection: the artifact binds to the port that satisfies it,
 * and one usable port is enough.
 */
export function rankSkillsForArtifact(
  upstream: DataTypeSpec | null,
  skills: readonly SkillOption[],
): RankedSkill[] {
  return skills
    .filter((skill) => skill.inputs.length > 0 && skill.outputs.length > 0)
    .map((skill) => ({
      skill,
      state: upstream === null ? 'valid' : bestInputState(upstream, skill),
    }))
    .sort(
      (a, b) =>
        SEVERITY[b.state] - SEVERITY[a.state] || a.skill.name.localeCompare(b.skill.name),
    );
}

function bestInputState(upstream: DataTypeSpec, skill: SkillOption): TypeMatchState {
  let best: TypeMatchState = 'incompatible';
  for (const port of skill.inputs) {
    // A list upstream feeding a single port is a per-item (element) connection, so it is
    // judged against the element type — the same rule the drop pre-check and core use.
    const fanout = elementFanoutFor(upstream, port.dataType, true);
    const { state } = compareEdgeTypes(upstream, port.dataType, fanout);
    if (SEVERITY[state] > SEVERITY[best]) best = state;
  }
  return best;
}

/** Search the skill picker by name or description; an empty query keeps everything. */
export function filterSkills(
  skills: readonly SkillOption[],
  query: string,
): SkillOption[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...skills];
  return skills.filter(
    (skill) =>
      skill.name.toLowerCase().includes(needle) ||
      (skill.description ?? '').toLowerCase().includes(needle),
  );
}

/**
 * The skill picker's three sections, split by how well each skill receives the upstream
 * artifact. The split reuses `rankSkillsForArtifact`, so the "no input/output port" filter
 * and the best-port comparison are the same ones the drop pre-check already applies — the
 * picker cannot promise a section the graph validator would then refuse.
 */
export interface SkillGroups {
  /** `valid` — the artifact fits a port outright (green 「完全匹配」). */
  compatible: RankedSkill[];
  /** `warning` — a port is close but fields need a tweak (amber 「需微调字段」). */
  needsTweak: RankedSkill[];
  /** `incompatible` — no port can receive it (folded 「其他技能 (N)」). */
  others: RankedSkill[];
}

export function groupSkillsForArtifact(
  upstream: DataTypeSpec | null,
  skills: readonly SkillOption[],
): SkillGroups {
  const groups: SkillGroups = { compatible: [], needsTweak: [], others: [] };
  for (const entry of rankSkillsForArtifact(upstream, skills)) {
    if (entry.state === 'valid') groups.compatible.push(entry);
    else if (entry.state === 'warning') groups.needsTweak.push(entry);
    else groups.others.push(entry);
  }
  return groups;
}

/**
 * The media the artifact picker offers, with the upstream step's own output media lifted to
 * the front.
 *
 * A step already declares what it produces, so the common next artifact is that same media;
 * surfacing it first turns the picker's default answer into a one-click choice instead of a
 * scan of seven equally-weighted buttons. The rest keep the design's order.
 */
export function orderMediaForStep(stepOutputMedia: MediaKind | null): MediaKind[] {
  if (stepOutputMedia === null) return [...MEDIA_OPTIONS];
  return [stepOutputMedia, ...MEDIA_OPTIONS.filter((media) => media !== stepOutputMedia)];
}

/** The card's top-left, placed so the drop point lands near its centre. */
export function dropNodePosition(
  point: { x: number; y: number },
  size: { width: number; height: number },
): { x: number; y: number } {
  return {
    x: Math.round(point.x - size.width / 2),
    y: Math.round(point.y - size.height / 2),
  };
}

/**
 * The card sizes the centring uses, which mirror the width set on each card component.
 *
 * Re-exported from `node-size` rather than declared here: the drop gesture, the layout and
 * the overlap pass must agree on one number per card kind, and a second copy of it is a
 * card that lands half off its own drop point.
 */
export { ARTIFACT_NODE_SIZE, STEP_NODE_SIZE } from './node-size.js';

/**
 * Build the step + edge a drag off an artifact produces.
 *
 * The add comes first and the edge second because the server validates the batch in order:
 * a `connect` that names a node introduced later in the same batch would have nothing to
 * attach to yet.
 *
 * The slot is the skill's first input port. Picking the first rather than the best-matching
 * port is intentional: the operator already chose the skill, and the picker sorted compatible
 * skills first, so the first port is the one that skill presents for this upstream.
 *
 * When the upstream is a list and that first port is a single, the connection is genuinely
 * per-item, so it carries `fanout: 'element'` — otherwise the server would store a `whole`
 * edge that fails the strict cardinality check on the next render.
 */
export function buildStepFromSkill(
  skill: SkillOption,
  params: { stepId: string; artifactNodeId: string; artifactType: DataTypeSpec },
): GraphMutation[] {
  const firstInput = skill.inputs[0]!;
  const fanout = elementFanoutFor(params.artifactType, firstInput.dataType, true);
  const node: StepNode = {
    id: params.stepId,
    nodeType: 'step',
    label: skill.name,
    kind: 'skill',
    executionTier: skill.executionTier,
    skillRef: { skillId: skill.skillId, skillVersion: '1.0.0' },
    inputs: skill.inputs,
    outputs: skill.outputs,
    config: {},
    budget: { ...DEFAULT_STEP_BUDGET },
  };
  return [
    { kind: 'addStep', node },
    {
      kind: 'connect',
      edge: {
        source: params.artifactNodeId,
        target: params.stepId,
        slot: firstInput.slot,
        ...(fanout === 'element' ? { fanout: 'element' as const } : {}),
      },
    },
  ];
}

/**
 * Build the artifact + edge a drag off a step produces.
 *
 * The slot is the step's first output port; a step always declares at least one, because the
 * graph validator refuses one that produces nothing.
 */
export function buildArtifactFromStep(
  step: StepNode,
  media: MediaKind,
  artifactId: string,
): GraphMutation[] {
  const firstOutput = step.outputs[0]!;
  const node: ArtifactNode = {
    id: artifactId,
    nodeType: 'artifact',
    label: MEDIA_LABEL[media],
    dataType: { media, cardinality: 'single' },
  };
  return [
    { kind: 'addArtifact', node },
    {
      kind: 'connect',
      edge: { source: step.id, target: artifactId, slot: firstOutput.slot },
    },
  ];
}
