import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * SKILL.md frontmatter parsing.
 *
 * `@earendil-works/pi-agent-core` does not parse SKILL.md, so this layer is ours. The
 * frontmatter is a deliberately small YAML subset (plain/quoted scalars, flow sequences,
 * block sequences, comments). Anything outside that subset is rejected with a file/line
 * diagnostic instead of degrading to an empty value: a Skill whose `allowedTools` were
 * silently dropped is a security-relevant misread, not a formatting nit.
 */

import { SkillManifestError } from './skill-manifest-error.js';
import { parseFlowSequence, parseScalar, stripInlineComment } from './skill-manifest-scalars.js';
export { SkillManifestError } from './skill-manifest-error.js';

export const SKILL_FILE_NAME = 'SKILL.md';

export interface SkillFrontmatter {
  name: string;
  description: string;
  /** Opt-in prefetch of upstream artifacts regardless of size. Defaults to false. */
  prefetchInputs: boolean;
  /** Declared tool allow-list. Empty when the key is absent. */
  allowedTools: string[];
}

export interface SkillManifest {
  filePath: string;
  frontmatter: SkillFrontmatter;
  /** Everything after the closing `---`, headings intact. */
  body: string;
  /** 1-based line number the body starts on. */
  bodyStartLine: number;
}


interface SourceLine {
  readonly text: string;
  readonly line: number;
}

interface SequenceItem {
  readonly value: string;
  readonly line: number;
}

/**
 * One frontmatter entry. `sequence` is non-null for block sequences; otherwise `scalar`
 * holds the raw value text (possibly the empty string for `key:` with no value).
 */
interface FrontmatterEntry {
  readonly key: string;
  readonly line: number;
  readonly scalar: string | null;
  readonly sequence: readonly SequenceItem[] | null;
}

const DELIMITER = '---';
const KEY_PATTERN = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/;

export function parseSkillManifest(raw: string, filePath: string): SkillManifest {
  const lines = raw.split(/\r?\n/);
  const first = lines[0];
  if (first === undefined || first.trim() !== DELIMITER) {
    throw new SkillManifestError(
      'missing YAML frontmatter: the file must start with a "---" line',
      filePath,
      1,
    );
  }

  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const text = lines[index];
    if (text !== undefined && text.trim() === DELIMITER) {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex === -1) {
    throw new SkillManifestError(
      'unterminated YAML frontmatter: no closing "---" line',
      filePath,
      1,
    );
  }

  const frontmatterLines: SourceLine[] = [];
  for (let index = 1; index < closingIndex; index += 1) {
    frontmatterLines.push({ text: lines[index] ?? '', line: index + 1 });
  }

  return {
    filePath,
    frontmatter: buildFrontmatter(parseEntries(frontmatterLines, filePath), filePath),
    body: lines.slice(closingIndex + 1).join('\n'),
    bodyStartLine: closingIndex + 2,
  };
}

/** Read `<skillDir>/SKILL.md` and parse it. */
export async function loadSkillManifest(skillDir: string): Promise<SkillManifest> {
  const filePath = join(skillDir, SKILL_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    throw new SkillManifestError(`cannot read skill manifest: ${describeError(error)}`, filePath);
  }
  return parseSkillManifest(raw, filePath);
}

/** The SKILL.md body, ready to be injected as a system message. */
export function renderSystemMessage(manifest: SkillManifest): string {
  return manifest.body.trim();
}

function parseEntries(lines: readonly SourceLine[], filePath: string): FrontmatterEntry[] {
  const entries: FrontmatterEntry[] = [];
  const seen = new Set<string>();
  let index = 0;

  while (index < lines.length) {
    const current = lines[index];
    if (current === undefined) break;
    const trimmed = current.text.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      index += 1;
      continue;
    }

    const match = KEY_PATTERN.exec(current.text);
    if (match === null) {
      throw new SkillManifestError(
        `invalid frontmatter line ${JSON.stringify(trimmed)}: expected "key: value"`,
        filePath,
        current.line,
      );
    }
    const key = match[1] ?? '';
    if (seen.has(key)) {
      throw new SkillManifestError(
        `duplicate frontmatter key ${JSON.stringify(key)}`,
        filePath,
        current.line,
      );
    }
    seen.add(key);

    const rawValue = stripInlineComment(match[2] ?? '').trim();
    index += 1;

    if (rawValue !== '') {
      entries.push({
        key,
        line: current.line,
        scalar: parseScalar(rawValue, filePath, current.line),
        sequence: null,
      });
      continue;
    }

    const sequence: SequenceItem[] = [];
    let cursor = index;
    while (cursor < lines.length) {
      const candidate = lines[cursor];
      if (candidate === undefined) break;
      const candidateText = candidate.text.trim();
      if (candidateText === '' || candidateText.startsWith('#')) {
        // Only swallow blank/comment lines when another item of this sequence follows.
        const nextItem = findNextSequenceItemIndex(lines, cursor);
        if (nextItem === -1) break;
        cursor = nextItem;
        continue;
      }
      const item = parseSequenceItem(candidateText);
      if (item === null) break;
      sequence.push({ value: parseScalar(item, filePath, candidate.line), line: candidate.line });
      cursor += 1;
    }
    index = cursor;

    entries.push({
      key,
      line: current.line,
      scalar: sequence.length === 0 ? '' : null,
      sequence: sequence.length === 0 ? null : sequence,
    });
  }

  return entries;
}

function findNextSequenceItemIndex(lines: readonly SourceLine[], from: number): number {
  for (let index = from; index < lines.length; index += 1) {
    const candidate = lines[index];
    if (candidate === undefined) return -1;
    const trimmed = candidate.text.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    return parseSequenceItem(trimmed) === null ? -1 : index;
  }
  return -1;
}

function parseSequenceItem(trimmed: string): string | null {
  const match = /^-(?:\s+(.*))?$/.exec(trimmed);
  return match === null ? null : (match[1] ?? '');
}

function buildFrontmatter(
  entries: readonly FrontmatterEntry[],
  filePath: string,
): SkillFrontmatter {
  return {
    name: readRequiredScalar(entries, 'name', filePath),
    description: readRequiredScalar(entries, 'description', filePath),
    prefetchInputs: readOptionalBoolean(entries, 'prefetchInputs', filePath),
    allowedTools: readOptionalStringArray(entries, 'allowedTools', filePath),
  };
}

function findEntry(
  entries: readonly FrontmatterEntry[],
  key: string,
): FrontmatterEntry | undefined {
  return entries.find((candidate) => candidate.key === key);
}

function readRequiredScalar(
  entries: readonly FrontmatterEntry[],
  key: string,
  filePath: string,
): string {
  const entry = findEntry(entries, key);
  if (entry === undefined) {
    throw new SkillManifestError(
      `missing required frontmatter key ${JSON.stringify(key)}`,
      filePath,
      1,
    );
  }
  if (entry.sequence !== null) {
    throw new SkillManifestError(
      `frontmatter key ${JSON.stringify(key)} must be a scalar, not a sequence`,
      filePath,
      entry.line,
    );
  }
  const value = (entry.scalar ?? '').trim();
  if (value === '') {
    throw new SkillManifestError(
      `frontmatter key ${JSON.stringify(key)} must not be empty`,
      filePath,
      entry.line,
    );
  }
  return value;
}

function readOptionalBoolean(
  entries: readonly FrontmatterEntry[],
  key: string,
  filePath: string,
): boolean {
  const entry = findEntry(entries, key);
  if (entry === undefined) return false;
  if (entry.sequence !== null) {
    throw new SkillManifestError(
      `frontmatter key ${JSON.stringify(key)} must be "true" or "false", not a sequence`,
      filePath,
      entry.line,
    );
  }
  const value = (entry.scalar ?? '').trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new SkillManifestError(
    `frontmatter key ${JSON.stringify(key)} must be "true" or "false", got ${JSON.stringify(value)}`,
    filePath,
    entry.line,
  );
}

function readOptionalStringArray(
  entries: readonly FrontmatterEntry[],
  key: string,
  filePath: string,
): string[] {
  const entry = findEntry(entries, key);
  if (entry === undefined) return [];

  if (entry.sequence !== null) {
    return entry.sequence.map((item) => {
      const value = item.value.trim();
      if (value === '') {
        throw new SkillManifestError(
          `frontmatter key ${JSON.stringify(key)} has an empty list item`,
          filePath,
          item.line,
        );
      }
      return value;
    });
  }

  const value = (entry.scalar ?? '').trim();
  if (value === '') return [];
  if (value.startsWith('[')) return parseFlowSequence(value, filePath, entry.line);
  throw new SkillManifestError(
    `frontmatter key ${JSON.stringify(key)} must be a block sequence or flow sequence`,
    filePath,
    entry.line,
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
