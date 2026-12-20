/**
 * Visual cell width and grapheme-safe truncation for workflow names (Issue #41).
 *
 * A workflow name is shown in a narrow cell, so its limit is visual width rather than code
 * units: CJK/fullwidth/emoji take two cells, ASCII takes one. `Intl.Segmenter` yields whole
 * grapheme clusters so a ZWJ emoji, surrogate pair or combining sequence is kept or dropped as
 * one unit — never sliced mid-cluster.
 */
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

const EMOJI_PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const VARIATION_SELECTOR_16 = /\uFE0F/u;
const COMBINING_OR_FORMAT_ONLY = /^[\p{M}\p{Cf}]+$/u;
const COMBINING_MARK = /\p{M}/u;

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals, symbols and punctuation
    (cp >= 0x3040 && cp <= 0x33ff) || // Kana, Bopomofo, CJK compatibility
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK unified ideographs
    (cp >= 0xa000 && cp <= 0xa4cf) || // Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // vertical forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK compatibility forms
    (cp >= 0xff01 && cp <= 0xff60) || // fullwidth forms (halfwidth kana starts at FF61)
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

/** Width of one grapheme cluster in terminal cells. */
function graphemeCellWidth(grapheme: string): number {
  if (grapheme === '') return 0;
  if (VARIATION_SELECTOR_16.test(grapheme) || EMOJI_PICTOGRAPHIC.test(grapheme)) return 2;
  if (COMBINING_OR_FORMAT_ONLY.test(grapheme)) return 0;

  for (const char of grapheme) {
    const cp = char.codePointAt(0);
    if (cp === undefined) continue;
    if (isRegionalIndicator(cp)) return 2;
  }

  for (const char of grapheme) {
    const cp = char.codePointAt(0);
    if (cp === undefined) continue;
    if (COMBINING_MARK.test(char) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
    return isWideCodePoint(cp) ? 2 : 1;
  }
  return 0;
}

/**
 * Truncate to a maximum number of visual cells, stopping before the first grapheme that would
 * exceed the limit. No ellipsis is appended — the result is the clean short title itself.
 */
export function truncateToCellWidth(text: string, maxCells = 28): string {
  const limit = Math.floor(maxCells);
  if (!Number.isFinite(limit) || limit <= 0) return '';

  let cells = 0;
  let out = '';
  for (const { segment } of segmenter.segment(text)) {
    const width = graphemeCellWidth(segment);
    if (cells + width > limit) break;
    out += segment;
    cells += width;
  }
  return out;
}
