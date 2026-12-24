import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { formatSkillFieldKey, parseSkillManifest } from '@secondloop/skill-runner';
import type { PortSpec, ProvenanceSkill, SkillSummary } from '@secondloop/core';
import { skillRole } from '@secondloop/core';

/**
 * The palette's skill list, read from `SKILL.md` rather than a separate registry.
 *
 * A skill package is the single source of truth for its own name, description, tool
 * allow-list and port/config contract; keeping a parallel JSON index would drift the
 * moment someone edits a `SKILL.md` and forgets the index.
 */
export interface SkillCatalog {
  skills: SkillSummary[];
  provenanceSkills: ProvenanceSkill[];
}

/**
 * Read and parse every skill package under `skillsRoot` exactly once.
 *
 * `listSkills` (palette summaries) and `listProvenanceSkills` (role + full markdown for the
 * deterministic provenance gate) used to scan the same directory twice per request; one
 * scan feeds both views while both legacy signatures stay intact.
 */
export async function listSkillCatalog(skillsRoot: string): Promise<SkillCatalog> {
  let entries: string[];
  try {
    entries = await readdir(skillsRoot);
  } catch {
    // A fresh checkout may not have any skills yet; an empty palette is correct then.
    return { skills: [], provenanceSkills: [] };
  }

  const skills: SkillSummary[] = [];
  const provenanceSkills: ProvenanceSkill[] = [];
  for (const entry of entries.sort()) {
    if (entry.startsWith('.')) continue;
    try {
      const dir = join(skillsRoot, entry);
      const filePath = join(dir, 'SKILL.md');
      const raw = await readFile(filePath, 'utf8');
      const manifest = parseSkillManifest(raw, filePath);
      const { frontmatter } = manifest;
      skills.push({
        uri: `skill://${entry}`,
        name: frontmatter.name,
        description: frontmatter.description,
        role: frontmatter.role,
        allowedTools: frontmatter.allowedTools,
        executionTier: frontmatter.executionTier,
        inputs: frontmatter.inputs,
        outputs: frontmatter.outputs,
        configSchema: frontmatter.configSchema,
      });
      provenanceSkills.push({
        name: frontmatter.name,
        role: frontmatter.role,
        executionTier: frontmatter.executionTier,
        skillMarkdown: raw,
      });
    } catch {
      // A directory that is not a skill package is skipped, not fatal: `skills/` is also
      // where contributors drop scratch work.
    }
  }
  return { skills, provenanceSkills };
}

/** The palette's skill summaries, parsed from each `SKILL.md`. */
export async function listSkills(skillsRoot: string): Promise<SkillSummary[]> {
  return (await listSkillCatalog(skillsRoot)).skills;
}

/**
 * The provenance gate's view of the palette: each skill's role plus its full `SKILL.md`
 * text (frontmatter included), so a base plate can be deterministically forked into a
 * draft-private variant without core ever touching the filesystem (Issue #51).
 *
 * Uses the same directory skip policy as {@link listSkills}: a directory that is not a
 * skill package (or whose `SKILL.md` cannot be read) is skipped, not fatal.
 */
export async function listProvenanceSkills(skillsRoot: string): Promise<ProvenanceSkill[]> {
  return (await listSkillCatalog(skillsRoot)).provenanceSkills;
}

/**
 * Fallback provenance view for callers that only have summaries (no markdown available).
 *
 * Renders a minimal-but-valid `SKILL.md` from the summary's real contract instead of an
 * `allowedTools: []` placeholder: a base skill derived through this fallback must keep its
 * browser tool allow-list, execution tier and config schema (Issue #51 F1-B5).
 */
export function provenanceSkillsFromSummaries(
  skills: readonly SkillSummary[],
): ProvenanceSkill[] {
  return skills.map((skill) => ({
    name: skill.name,
    role: skillRole(skill),
    executionTier: skill.executionTier,
    skillMarkdown: renderSummarySkillMarkdown(skill),
  }));
}

function renderSummarySkillMarkdown(skill: SkillSummary): string {
  const lines = [
    '---',
    `name: ${renderScalar(skill.name)}`,
    `description: ${JSON.stringify(skill.description)}`,
    `role: ${skillRole(skill)}`,
    `executionTier: ${skill.executionTier}`,
    ...renderStringList('allowedTools', skill.allowedTools),
    ...renderPorts('inputs', skill.inputs),
    ...renderPorts('outputs', skill.outputs),
    ...renderConfigSchema(skill.configSchema),
    '---',
    '',
    `# ${skill.name}`,
    '',
  ];
  return lines.join('\n');
}

function renderScalar(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/u.test(value) ? value : JSON.stringify(value);
}

function renderStringList(key: string, values: readonly string[]): string[] {
  if (values.length === 0) return [`${key}: []`];
  return [`${key}:`, ...values.map((value) => `  - ${renderScalar(value)}`)];
}

function renderPorts(label: 'inputs' | 'outputs', ports: readonly PortSpec[]): string[] {
  if (ports.length === 0) return [`${label}: []`];
  const lines = [`${label}:`];
  for (const port of ports) {
    lines.push(`  - slot: ${renderScalar(port.slot)}`);
    lines.push(`    label: ${JSON.stringify(port.label)}`);
    lines.push(`    required: ${port.required ? 'true' : 'false'}`);
    lines.push('    dataType:');
    lines.push(`      media: ${port.dataType.media}`);
    lines.push(`      cardinality: ${port.dataType.cardinality}`);
    if (port.dataType.semanticTag !== undefined) {
      lines.push(`      semanticTag: ${renderScalar(port.dataType.semanticTag)}`);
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
        lines.push(`        mimeTypes: [${constraints.mimeTypes.map(renderScalar).join(', ')}]`);
      }
    }
  }
  return lines;
}

function renderConfigSchema(fields: SkillSummary['configSchema']): string[] {
  if (fields.length === 0) return ['configSchema: []'];
  const lines = ['configSchema:'];
  for (const field of fields) {
    lines.push(`  - key: ${renderScalar(field.key)}`);
    lines.push(`    label: ${JSON.stringify(field.label)}`);
    lines.push(`    type: ${field.type}`);
    lines.push(`    required: ${field.required ? 'true' : 'false'}`);
    if (field.default !== undefined) {
      lines.push(`    default: ${JSON.stringify(field.default)}`);
    }
    if (field.description !== undefined) {
      lines.push(`    description: ${JSON.stringify(field.description)}`);
    }
  }
  return lines;
}
