import { parseSkillManifest } from '@secondloop/skill-runner';
import { SKILL_EVOLVE_TOOL_NAME } from '@secondloop/core';

/**
 * Ensure a candidate/variant `SKILL.md` explicitly lists `run_skill_script` when it carries
 * companion scripts, **without** narrowing an unrestricted frontmatter.
 *
 * Semantics shared by the dispatch path (`executors.ts`) and the evolution normaliser
 * (`skill-evolve-prompt.ts`):
 * - `hasScripts === false` → returned unchanged;
 * - missing/empty `allowedTools` means "no restriction, allow every tool" in the container
 *   harness, so adding `run_skill_script` there would narrow the tool set to that one tool;
 * - a non-empty whitelist that already lists `run_skill_script` → returned unchanged;
 * - a non-empty whitelist that omits it → `run_skill_script` is appended.
 *
 * A body with invalid frontmatter is returned untouched so the manifest error can surface as
 * itself instead of being hidden behind a YAML rewrite.
 */
export function ensureRunSkillScriptAllowed(markdown: string, hasScripts: boolean): string {
  if (!hasScripts) return markdown;
  let allowedTools: readonly string[];
  try {
    allowedTools = parseSkillManifest(markdown, 'SKILL.md').frontmatter.allowedTools;
  } catch {
    return markdown;
  }
  if (allowedTools.length === 0) return markdown;
  if (allowedTools.includes(SKILL_EVOLVE_TOOL_NAME)) return markdown;

  const lines = markdown.split(/\r?\n/u);
  if ((lines[0] ?? '').trim() !== '---') return markdown;
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? '').trim() === '---') {
      closing = index;
      break;
    }
  }
  if (closing < 0) return markdown;

  const block = [
    'allowedTools:',
    ...[...allowedTools, SKILL_EVOLVE_TOOL_NAME].map(
      (value) => `  - ${yamlSequenceScalar(value)}`,
    ),
  ];
  let start = -1;
  for (let index = 1; index < closing; index += 1) {
    if (/^allowedTools\s*:/u.test(lines[index] ?? '')) {
      start = index;
      break;
    }
  }
  if (start >= 0) {
    // Mirror the manifest parser's block reading: indented lines / sequence items belong to
    // the key; trailing blank/comment lines are left for what follows.
    let cursor = start + 1;
    let end = cursor;
    while (cursor < closing) {
      const text = lines[cursor] ?? '';
      const trimmed = text.trim();
      if (trimmed === '' || trimmed.startsWith('#')) {
        cursor += 1;
        continue;
      }
      if (/^\s/u.test(text) || /^-(?:\s|$)/u.test(trimmed)) {
        cursor += 1;
        end = cursor;
        continue;
      }
      break;
    }
    lines.splice(start, end - start, ...block);
  } else {
    lines.splice(closing, 0, ...block);
  }
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  return lines.join(eol);
}

/** Render one frontmatter sequence scalar safely for the small SKILL.md YAML subset. */
function yamlSequenceScalar(value: string): string {
  return /^[A-Za-z0-9_.-]+$/u.test(value) ? value : JSON.stringify(value);
}
