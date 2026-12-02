import { SkillManifestError } from './skill-manifest-error.js';

/**
 * The scalar grammar of SKILL.md frontmatter: flow sequences, quoted strings, inline
 * comments. Split out from the entry parser so the two grammars stay independently
 * readable — a bug in quoting should not require reading the key/sequence machinery.
 */

export function parseFlowSequence(text: string, filePath: string, line: number): string[] {
  if (!text.endsWith(']')) {
    throw new SkillManifestError(
      `unterminated flow sequence ${JSON.stringify(text)}`,
      filePath,
      line,
    );
  }
  const inner = text.slice(1, -1);
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index] ?? '';
    if (quote !== null) {
      current += char;
      if (char === '\\' && quote === '"') {
        const escaped = inner[index + 1];
        if (escaped !== undefined) {
          current += escaped;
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
  parts.push(current);

  const values: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const value = parseScalar(trimmed, filePath, line).trim();
    if (value === '') {
      throw new SkillManifestError(
        `flow sequence contains an empty item: ${JSON.stringify(text)}`,
        filePath,
        line,
      );
    }
    values.push(value);
  }
  return values;
}

export function parseScalar(text: string, filePath: string, line: number): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('"')) return parseDoubleQuoted(trimmed, filePath, line);
  if (trimmed.startsWith("'")) return parseSingleQuoted(trimmed, filePath, line);
  return trimmed;
}

function parseDoubleQuoted(text: string, filePath: string, line: number): string {
  let result = '';
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (char === '\\') {
      const escaped = text[index + 1];
      if (escaped === undefined) break;
      result += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
      index += 1;
      continue;
    }
    if (char === '"') {
      assertNothingAfterQuote(text.slice(index + 1), filePath, line);
      return result;
    }
    result += char;
  }
  throw new SkillManifestError('unterminated double-quoted string', filePath, line);
}

function parseSingleQuoted(text: string, filePath: string, line: number): string {
  let result = '';
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (char === "'") {
      if (text[index + 1] === "'") {
        result += "'";
        index += 1;
        continue;
      }
      assertNothingAfterQuote(text.slice(index + 1), filePath, line);
      return result;
    }
    result += char;
  }
  throw new SkillManifestError('unterminated single-quoted string', filePath, line);
}

function assertNothingAfterQuote(rest: string, filePath: string, line: number): void {
  const trailing = rest.trim();
  if (trailing !== '') {
    throw new SkillManifestError(
      `unexpected content after quoted string: ${JSON.stringify(trailing)}`,
      filePath,
      line,
    );
  }
}

/** Cut a trailing `# comment`, leaving `#` inside quotes alone. */
export function stripInlineComment(text: string): string {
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
