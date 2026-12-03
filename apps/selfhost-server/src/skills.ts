import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { loadSkillManifest } from '@secondloop/skill-runner';
import type { SkillSummary } from '@secondloop/core';

/**
 * The palette's skill list, read from `SKILL.md` rather than a separate registry.
 *
 * A skill package is the single source of truth for its own name, description, tool
 * allow-list and port/config contract; keeping a parallel JSON index would drift the
 * moment someone edits a `SKILL.md` and forgets the index.
 */
export async function listSkills(skillsRoot: string): Promise<SkillSummary[]> {
  let entries: string[];
  try {
    entries = await readdir(skillsRoot);
  } catch {
    // A fresh checkout may not have any skills yet; an empty palette is correct then.
    return [];
  }

  const summaries: SkillSummary[] = [];
  for (const entry of entries.sort()) {
    if (entry.startsWith('.')) continue;
    try {
      const manifest = await loadSkillManifest(join(skillsRoot, entry));
      const { frontmatter } = manifest;
      summaries.push({
        uri: `skill://${entry}`,
        name: frontmatter.name,
        description: frontmatter.description,
        allowedTools: frontmatter.allowedTools,
        executionTier: frontmatter.executionTier,
        inputs: frontmatter.inputs,
        outputs: frontmatter.outputs,
        configSchema: frontmatter.configSchema,
      });
    } catch {
      // A directory that is not a skill package is skipped, not fatal: `skills/` is also
      // where contributors drop scratch work.
    }
  }
  return summaries;
}
