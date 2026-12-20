/**
 * Turn a natural-language workflow instruction into a workflow name that reads whole.
 *
 * The old `instruction.slice(0, 24)` cut mid-word, so a title ended with "…抓取最新2". We
 * instead keep the whole instruction when it is short, otherwise take the longest complete
 * clause prefix that fits in 36 characters, and only fall back to a graceful truncation when
 * a single clause is longer than the budget.
 */
const MAX_NAME_CHARS = 36;
const FALLBACK_NAME = '未命名工作流';
const CHINESE_CLAUSE_BREAKS = new Set(Array.from('，。；、！？'));
const ENGLISH_CLAUSE_BREAKS = new Set(Array.from(',;!?'));
/** Punctuation that ends a clause but not a sentence; removed from a clause prefix tail. */
const NON_SENTENCE_END = new Set(Array.from('，；、,;：:'));
/** Every punctuation mark this heuristic treats as glue rather than content. */
const PUNCTUATION = new Set(
  Array.from('，。；,.;!?！？：:、（）()【】[]《》〈〉「」『』“”‘’—'),
);
const WORD_CHAR = /[A-Za-z0-9_]/u;

export function deriveWorkflowName(instruction: string): string {
  const normalized = instruction.trim().replace(/\s+/gu, ' ');
  if (!hasContent(normalized)) return FALLBACK_NAME;

  const chars = Array.from(normalized);
  if (chars.length <= MAX_NAME_CHARS) return normalized;

  for (let index = MAX_NAME_CHARS - 1; index >= 0; index -= 1) {
    if (!isClauseBreak(chars, index)) continue;
    const prefix = stripTrailingNonSentence(chars.slice(0, index + 1).join(''));
    if (hasContent(prefix)) return prefix;
  }

  let cut = MAX_NAME_CHARS;
  // Do not split an English word across the cut.
  if (
    cut < chars.length &&
    WORD_CHAR.test(chars[cut] ?? '') &&
    WORD_CHAR.test(chars[cut - 1] ?? '')
  ) {
    while (cut > 0 && WORD_CHAR.test(chars[cut - 1] ?? '')) cut -= 1;
    // A single unbroken token longer than the budget has no word boundary to fall back
    // to; hard-cut it at the code-point limit rather than renaming the workflow "unnamed".
    if (cut <= 0) return `${chars.slice(0, MAX_NAME_CHARS).join('')}…`;
  }
  while (
    cut > 0 &&
    (/\s/u.test(chars[cut - 1] ?? '') || PUNCTUATION.has(chars[cut - 1] ?? ''))
  ) {
    cut -= 1;
  }
  if (cut <= 0) return FALLBACK_NAME;
  return `${chars.slice(0, cut).join('').trim()}…`;
}

/**
 * Whether `chars[index]` ends a clause.
 *
 * A `.` is ambiguous: it ends a sentence only when followed by whitespace or the end of the
 * string. Inside `github.com`, `v2.0` or `3.5` it is part of the token, not a clause break.
 */
function isClauseBreak(chars: readonly string[], index: number): boolean {
  const char = chars[index] ?? '';
  if (CHINESE_CLAUSE_BREAKS.has(char) || ENGLISH_CLAUSE_BREAKS.has(char)) return true;
  if (char !== '.') return false;
  const next = chars[index + 1];
  return next === undefined || /\s/u.test(next);
}

function stripTrailingNonSentence(text: string): string {
  const chars = Array.from(text.trim());
  while (chars.length > 0) {
    const last = chars[chars.length - 1] ?? '';
    if (!/\s/u.test(last) && !NON_SENTENCE_END.has(last)) break;
    chars.pop();
  }
  return chars.join('');
}

function hasContent(text: string): boolean {
  return Array.from(text).some(
    (char) => !/\s/u.test(char) && !PUNCTUATION.has(char),
  );
}
