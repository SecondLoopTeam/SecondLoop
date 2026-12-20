import { truncateToCellWidth } from './width.js';

/**
 * Clean the raw text returned by the naming model (Issue #41).
 *
 * Thinking models may emit embedded think XML blocks, sometimes unclosed, and even with
 * thinking off a model often wraps its answer in quotes, adds a numbering/label prefix or a
 * trailing punctuation mark. The order below is deliberate: think-block stripping runs before
 * everything else so punctuation inside a think block cannot mask the real title's cleaning.
 */
const CLOSED_THINK = /<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?\s*>/giu;
const SELF_CLOSING_THINK = /<think(?:ing)?\b[^>]*\/\s*>/giu;
const OPEN_THINK = /<think(?:ing)?\b[^>]*>/iu;
const CLOSE_THINK = /<\/think(?:ing)?\s*>/giu;

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
  ['〈', '〉'],
  ['【', '】'],
  ['｢', '｣'],
];

const NUMBER_PREFIXES: readonly RegExp[] = [
  /^\d+\s*(?:[.．](?!\d)|[、)）:：])\s*/u,
  /^[（(]\s*\d+\s*[)）]\s*/u,
  /^[一二三四五六七八九十百零〇]+\s*[、.．:：)）]\s*/u,
  /^[（(]\s*[一二三四五六七八九十百零〇]+\s*[)）]\s*/u,
  /^第[一二三四五六七八九十百零〇\d]+\s*[章节条部分]\s*[、.．:：]?\s*/u,
];

const LABEL_PREFIX =
  /^(?:工作流名称|工作流标题|工作流名|工作流|标题名称|标题名|标题|名称|名字|题目|主题|workflow\s*title|workflow\s*name|title|name)\s*[:：]\s*/iu;

const TRAILING_PUNCTUATION = /[.。!！?？;；,，、:：…]+$/u;

function stripThinkBlocks(text: string): string {
  let out = text.replace(SELF_CLOSING_THINK, '').replace(CLOSED_THINK, '');
  // An unclosed opening tag means the model ran out of budget mid-thought: everything from
  // that tag to the end is thinking, never the title.
  const unclosed = OPEN_THINK.exec(out);
  if (unclosed !== null) out = out.slice(0, unclosed.index);
  return out.replace(CLOSE_THINK, '');
}

function stripOuterQuotes(text: string): string {
  let out = text.trim();
  for (let round = 0; round < 6; round += 1) {
    let changed = false;
    for (const [open, close] of QUOTE_PAIRS) {
      if (
        out.length >= open.length + close.length &&
        out.startsWith(open) &&
        out.endsWith(close)
      ) {
        out = out.slice(open.length, out.length - close.length).trim();
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return out;
}

function stripPrefixes(text: string): string {
  let out = text.trim();
  for (let round = 0; round < 6; round += 1) {
    const before = out;
    for (const pattern of NUMBER_PREFIXES) {
      const next = out.replace(pattern, '');
      if (next !== out) {
        out = next;
        break;
      }
    }
    out = out.replace(LABEL_PREFIX, '').trim();
    if (out === before) break;
  }
  return out;
}

export function cleanNamingOutput(raw: string): string {
  if (raw === '') return '';

  // 1. Strip embedded (or unclosed) think blocks first.
  let out = stripThinkBlocks(raw);
  // 2. Trim surrounding whitespace.
  out = out.trim();
  // 3. Strip wrapping quotes / book-title marks.
  out = stripOuterQuotes(out);
  // 4. Strip numbering and label prefixes.
  out = stripPrefixes(out);
  // 5. Strip trailing punctuation.
  out = out.replace(TRAILING_PUNCTUATION, '').trim();
  // A punctuation mark outside a quote wrapper (`“标题”。`) can expose the quote only now.
  out = stripOuterQuotes(out);
  // 6. Truncate to 28 visual cells without splitting graphemes.
  out = truncateToCellWidth(out, 28).trim();
  // 7. Empty result means the caller must fall back.
  return out;
}
