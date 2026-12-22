import type { GraphIR, SkillSummary, WorkflowTemplate } from '@secondloop/core';
import {
  isStepNode,
  requiredRolesForGraph,
  skillDeclaresBrowserTools,
} from '@secondloop/core';

/**
 * The starter templates an empty workspace can be created from.
 *
 * A template is not a hand-written graph. It is a *chain of skills that already exist in
 * `skills/`*, wired by the ports those skills declare for themselves: a skill that outputs a
 * note-shaped json and a skill that takes one on its `note` input are edge-compatible because
 * their contracts say so, not because this file invents a scenario. If a skill is renamed or
 * its ports change, `buildTemplateGraph` fails loudly instead of shipping a template whose
 * middle node has nothing to read.
 *
 * That is the plan's rule: templates are "以 skills/ 现有 Skill 组合为底座，不硬编码新场景".
 * The only per-template data here is the id, the label, and the order of skill ids.
 *
 * Issue #42 removed the five built-in content skills (note writer, cover maker, image card
 * maker, brief writer and web researcher), so no shipped combination survives and `SPECS` is
 * deliberately empty: `listTemplates` then returns `[]` and the empty workbench hides the
 * template section instead of offering a card that cannot be built. The machinery stays so a
 * future combination of real skills can be declared here without reviving this file's shape.
 */

interface TemplateSpec {
  id: string;
  name: string;
  description: string;
  /** Skill directory names, in pipeline order. */
  skills: string[];
}

/** No shipped combination survives Issue #42; see the file comment. */
const SPECS: readonly TemplateSpec[] = [];

function entryArtifact(id: string): GraphIR['nodes'][number] {
  return {
    id,
    nodeType: 'artifact',
    label: '入口素材',
    dataType: { media: 'markdown', cardinality: 'single' },
    sourceInput: { value: '' },
  };
}

/** The template list, without graphs — cheap enough to return on every empty-workspace paint. */
export function listTemplates(skills: readonly SkillSummary[]): WorkflowTemplate[] {
  const available = new Set(skills.map((skill) => skill.name));
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  return SPECS.filter((spec) => spec.skills.every((id) => available.has(id))).map((spec) => {
    const graph = buildTemplateGraph(spec.id, `template-${spec.id}`, skills);
    const browser = graph.nodes.some((node) => {
      if (!isStepNode(node) || node.kind !== 'skill') return false;
      const skillId = node.skillRef?.skillId;
      const skill = skillId === undefined ? undefined : byName.get(skillId);
      return skill !== undefined && skillDeclaresBrowserTools(skill.allowedTools);
    });
    return {
      id: spec.id,
      name: spec.name,
      description: spec.description,
      skills: [...spec.skills],
      stepCount: graph.nodes.filter(isStepNode).length,
      artifactCount: graph.nodes.filter((node) => node.nodeType === 'artifact').length,
      requirements: {
        // Advisory display metadata only: the run gate resolves each step's models through
        // `loadRunModelCatalog` + `resolveRunModels`, not this graph-level role summary.
        roles: requiredRolesForGraph(graph, skills),
        browser,
        skills: [...spec.skills],
      },
    };
  });
}

/**
 * Turn one template into a concrete graph.
 *
 * `graphId` is supplied rather than generated here so the row written by the workflow route
 * and the graph body agree; a mismatch would make the draft unreachable under its own id.
 *
 * The first skill gets an entry artifact on its first declared input; each later skill is
 * fed from the previous skill's first output. That is a chain, not a general graph solver —
 * these templates are all linear, and a linear chain is what an empty-workspace
 * starter should be. A skill declaring no inputs simply starts the chain without an entry
 * artifact in front of it.
 */
export function buildTemplateGraph(
  templateId: string,
  graphId: string,
  skills: readonly SkillSummary[],
): GraphIR {
  const spec = SPECS.find((candidate) => candidate.id === templateId);
  if (spec === undefined) throw new Error(`unknown template: ${templateId}`);

  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  const nodes: GraphIR['nodes'] = [];
  const edges: GraphIR['edges'] = [];

  // The graph is strictly bipartite (artifact ↔ step). A step's output becomes an artifact
  // node, and the next step reads that artifact on its first input slot — a step never
  // edges directly to a step. `previousArtifact` is the upstream artifact the next step
  // consumes, or null when the next step's skill declares no inputs.
  let previousArtifact: { nodeId: string } | null = null;

  for (const skillName of spec.skills) {
    const skill = byName.get(skillName);
    if (skill === undefined) throw new Error(`template references missing skill: ${skillName}`);

    const stepId = `step-${skillName}`;
    // A skill that declares no inputs still needs a start: the validator refuses a step with
    // no ports and no incoming edge, and a chain that begins with one cannot be run. Give it
    // the same optional `upstream` port the starter graph gives a no-input skill, so an entry
    // artifact can feed it. The port is optional, so a skill that ignores it is unaffected.
    const declaredInputs =
      skill.inputs.length > 0
        ? skill.inputs
        : [
            {
              slot: 'upstream',
              label: 'Upstream',
              required: false,
              dataType: { media: 'markdown' as const, cardinality: 'single' as const },
            },
          ];
    const firstInput = declaredInputs[0];

    // A skill whose first input exists needs something feeding it. If nothing upstream
    // produced that type, an operator-supplied entry artifact starts the chain.
    if (firstInput !== undefined && previousArtifact === null) {
      const entryId = 'entry';
      nodes.push(entryArtifact(entryId));
      edges.push({
        id: `e-${entryId}-${stepId}-${firstInput.slot}`,
        source: entryId,
        target: stepId,
        slot: firstInput.slot,
        kind: 'data',
        direction: 'artifact_to_step',
      });
    } else if (firstInput !== undefined && previousArtifact !== null) {
      edges.push({
        id: `e-${previousArtifact.nodeId}-${stepId}-${firstInput.slot}`,
        source: previousArtifact.nodeId,
        target: stepId,
        slot: firstInput.slot,
        kind: 'data',
        direction: 'artifact_to_step',
      });
    }

    nodes.push({
      id: stepId,
      nodeType: 'step',
      label: skill.description.split('.')[0]?.slice(0, 40) ?? skill.name,
      kind: 'skill',
      executionTier: skill.executionTier,
      skillRef: { skillId: skill.name, skillVersion: '1.0.0' },
      inputs: declaredInputs,
      outputs: skill.outputs,
      config: {},
      budget: {},
    });

    // Each declared output becomes a deliverable artifact, and the first one is what the
    // next step (if any) will read.
    let firstOutArtifact: { nodeId: string } | null = null;
    for (const output of skill.outputs) {
      const artifactId = `${skillName}-${output.slot}`;
      nodes.push({
        id: artifactId,
        nodeType: 'artifact',
        label: output.label,
        dataType: output.dataType,
        deliverable: true,
      });
      edges.push({
        id: `e-${stepId}-${artifactId}-${output.slot}`,
        source: stepId,
        target: artifactId,
        slot: output.slot,
        kind: 'data',
        direction: 'step_to_artifact',
      });
      if (firstOutArtifact === null) firstOutArtifact = { nodeId: artifactId };
    }
    previousArtifact = firstOutArtifact;
  }

  return {
    graphId,
    version: 1,
    blackboardSchemaVersion: 1,
    nodes,
    edges,
  };
}

/** Positions for a template graph: the same left-to-right axis the starter uses. */
export function templatePositions(graph: GraphIR): Record<string, { x: number; y: number }> {
  const positions: Record<string, { x: number; y: number }> = {};
  let column = 0;
  for (const node of graph.nodes) {
    positions[node.id] = { x: column * 380, y: node.nodeType === 'step' ? 96 : 120 };
    column += 1;
  }
  return positions;
}
