import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MediaKind, PortSpec, SkillRole, StepNode } from '@secondloop/core';
import { LEGACY_BROWSER_CONFIG_KEYS } from '@secondloop/core';
import { formatSkillFieldKey } from '@secondloop/skill-runner';

/**
 * Writing a public skill package from a draft-private edit.
 *
 * This is the one place `skills/` is written, and it only runs on an explicit "publish"
 * act. Everything else in the workbench is copy-on-write: editing a node's instructions
 * forks a variant that lives inside the draft, so two graphs using the same public skill
 * can never corrupt each other.
 *
 * The body is *not* rewritten from scratch. A published package keeps the operator's
 * edited prose and gets a regenerated frontmatter, because the frontmatter is the machine
 * contract (tier, ports, config schema) and the prose is the operator's work.
 */

export interface WriteSkillPackageParams {
  skillsRoot: string;
  targetSkillId: string;
  node: StepNode;
}

export async function writeSkillPackageFromNode(params: WriteSkillPackageParams): Promise<void> {
  const { skillsRoot, targetSkillId, node } = params;

  const variant = node.skillRef?.variant;
  const body = variant === undefined ? lightStepBody(node) : stripFrontmatter(variant.skillMarkdown);
  if (body.trim() === '') {
    throw new Error(`step ${node.id} has no instructions to publish`);
  }

  const frontmatter = renderFrontmatter({
    name: targetSkillId,
    description: firstSentence(body),
    role: 'business',
    executionTier: node.executionTier,
    inputs: variant?.inputs ?? node.inputs,
    outputs: variant?.outputs ?? node.outputs,
    configSchema: configSchemaOf(node),
  });

  const directory = join(skillsRoot, targetSkillId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'SKILL.md'), `${frontmatter}\n${body}\n`, 'utf8');
}

/**
 * The instructions a light step publishes.
 *
 * A prompt step has prose to keep. A transform step has none — its behaviour is the op —
 * so the body explains the operation in the terms a skill author would use, which is what
 * makes the exported package reviewable rather than an empty file with a config block.
 */
function lightStepBody(node: StepNode): string {
  const spec = node.lightSpec;
  if (spec === undefined) return '';
  if (spec.mode === 'inline_prompt') return spec.prompt ?? '';

  const config = spec.transformConfig ?? {};
  const lines = [
    '# Role',
    '',
    `This node performs the deterministic \`${spec.transformOp ?? 'unknown'}\` data action.`,
    'It runs in-process and makes no model call.',
    '',
    '# Configuration',
    '',
  ];
  for (const [key, value] of Object.entries(config)) {
    lines.push(`- \`${key}\`: ${JSON.stringify(value)}`);
  }
  return lines.join('\n');
}

/** Strip a leading YAML block so a re-published body does not accumulate frontmatter. */
function stripFrontmatter(markdown: string): string {
  const trimmed = markdown.trim();
  if (!trimmed.startsWith('---')) return trimmed;
  const end = trimmed.indexOf('\n---', 3);
  if (end < 0) return trimmed;
  return trimmed.slice(end + 4).trim();
}

function firstSentence(body: string): string {
  const prose = body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && !line.startsWith('-'))
    .join(' ');
  const stop = prose.indexOf('. ');
  const sentence = stop < 0 ? prose : prose.slice(0, stop + 1);
  return sentence === '' ? 'Published from the workbench' : sentence.slice(0, 200);
}

interface FrontmatterInput {
  name: string;
  description: string;
  role: SkillRole;
  executionTier: StepNode['executionTier'];
  inputs: PortSpec[];
  outputs: PortSpec[];
  configSchema: Array<{ key: string; label: string; type: string; required: boolean; default?: unknown }>;
}

/**
 * Render the YAML subset `skill-manifest.ts` parses.
 *
 * Hand-written rather than serialised by a library for the same reason the parser is
 * hand-written: the format is deliberately a small subset, and a full YAML emitter would
 * happily produce constructs the parser rejects.
 */
function renderFrontmatter(input: FrontmatterInput): string {
  const lines = [
    '---',
    `name: ${input.name}`,
    `description: ${JSON.stringify(input.description)}`,
    `role: ${input.role}`,
    `executionTier: ${input.executionTier}`,
  ];

  lines.push(...renderPorts('inputs', input.inputs));
  lines.push(...renderPorts('outputs', input.outputs));

  if (input.configSchema.length > 0) {
    lines.push('configSchema:');
    for (const field of input.configSchema) {
      lines.push(`  - key: ${field.key}`);
      lines.push(`    label: ${JSON.stringify(field.label)}`);
      lines.push(`    type: ${field.type}`);
      lines.push(`    required: ${field.required ? 'true' : 'false'}`);
      if (field.default !== undefined) {
        lines.push(`    default: ${JSON.stringify(field.default)}`);
      }
    }
  }

  lines.push('---');
  return lines.join('\n');
}

function renderPorts(label: 'inputs' | 'outputs', ports: readonly PortSpec[]): string[] {
  if (ports.length === 0) return [`${label}: []`];
  const lines = [`${label}:`];
  for (const port of ports) {
    lines.push(`  - slot: ${port.slot}`);
    lines.push(`    label: ${JSON.stringify(port.label)}`);
    lines.push(`    required: ${port.required ? 'true' : 'false'}`);
    lines.push('    dataType:');
    lines.push(`      media: ${port.dataType.media}`);
    lines.push(`      cardinality: ${port.dataType.cardinality}`);
    if (port.dataType.semanticTag !== undefined) {
      lines.push(`      semanticTag: ${port.dataType.semanticTag}`);
    }
    if (port.dataType.requiredFields !== undefined) {
      lines.push('      requiredFields:');
      for (const [field, kind] of Object.entries(port.dataType.requiredFields)) {
        lines.push(`        ${formatSkillFieldKey(field)}: ${kind}`);
      }
    }
    const constraints = port.dataType.mediaConstraints;
    if (constraints !== undefined) {
      lines.push('      mediaConstraints:');
      if (constraints.aspectRatio !== undefined) {
        lines.push(`        aspectRatio: ${JSON.stringify(constraints.aspectRatio)}`);
      }
      if (constraints.mimeTypes !== undefined) {
        lines.push(`        mimeTypes: [${constraints.mimeTypes.join(', ')}]`);
      }
    }
  }
  return lines;
}

/**
 * The config fields a published skill declares.
 *
 * The node's own overrides are the only evidence of which keys this workflow actually
 * uses, so they become the declared schema. A skill published from a node with no
 * overrides declares none rather than inventing a form the operator never filled in.
 */
function configSchemaOf(node: StepNode): FrontmatterInput['configSchema'] {
  // Never resurrect the pre-Issue-#30 browser keys as a published skill's declared schema.
  const legacy = new Set<string>(LEGACY_BROWSER_CONFIG_KEYS);
  return Object.entries(node.config)
    .filter(([key]) => !legacy.has(key))
    .map(([key, value]) => ({
      key,
      label: key,
      type: inferFieldKind(value),
      required: false,
      default: value,
    }));
}

function inferFieldKind(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object':
      return value === null ? 'string' : 'object';
    default:
      return 'string';
  }
}

/** The media kinds a published package may declare, for validation messages. */
export const PUBLISHABLE_MEDIA: readonly MediaKind[] = [
  'markdown',
  'text',
  'json',
  'image',
  'audio',
  'video',
  'bundle',
];
