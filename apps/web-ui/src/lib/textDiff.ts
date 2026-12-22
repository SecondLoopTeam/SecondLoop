/**
 * 纯前端的中文语义差异引擎（对比「AI 原稿」与「我的修改」）。
 *
 * 两个出口，各对应一种审校对象：
 * - `diffText` 面向整段正文：先按行做 LCS 找出改动的行块，再对成对的「删除行 ↔ 新增行」
 *   做 token 级序列 diff，把改动收敛到标点/词一级，而不是整行标红标绿。
 * - `diffJson` 面向结构化 JSON：只比顶层字段。短原语直接比较，长值/数组/对象整体判「已修改」
 *   不做内部字符 diff，深层嵌套只判等。
 *
 * 全部是纯函数：无副作用、不读 DOM、不依赖时间，可单独单测。
 *
 * `del` 表示「AI 原稿里有过、当前没有」——即原稿被删掉的部分（红删除线）；
 * `ins` 表示「当前有、AI 原稿没有」——即我新增/改写出来的部分（绿高亮）。
 */
import type { JsonDiffField, TextDiffSegment } from '@secondloop/ui-canvas';
import { prettyJson } from '@secondloop/ui-canvas';

export type { JsonDiffField, TextDiffSegment };

export interface TextDiffResult {
  /** 文本连续改动块数。 */
  count: number;
  segments: TextDiffSegment[];
  /** 超过字符/行数上限时降级为行块级比较（无行内 token）。 */
  degraded: boolean;
}

export interface JsonDiffResult {
  /** JSON 变更字段数。 */
  count: number;
  fields: JsonDiffField[];
}

/** 单侧超过这个字符数就降级为行块级比较（整块标红/绿，无行内 token）。 */
const MAX_CHARS = 20_000;
/** 单侧超过这个行数同样降级。 */
const MAX_LINES = 2_000;
/** JSON 顶层字段的处理上界。 */
const MAX_JSON_FIELDS = 200;
/**
 * LCS 二维 DP 的矩阵规模硬上限（字符/行格子数）。
 *
 * 一旦剥离公共前后缀后的剩余段 `n * m` 超过它，就不再分配 `O(n·m)` 的 Int32Array，
 * 而是把剩余段整体当成「整段删除 + 整段新增」线性输出——浏览器里 10k×10k 的行级矩阵
 * 单次就能吃掉数百 MB，等于一次 OOM 卡死，宁可退化成整块红绿也不能蹦。
 */
const MAX_MATRIX_CELLS = 1_000_000;

// ---------------------------------------------------------------------------
// 通用序列 LCS
// ---------------------------------------------------------------------------

type EditType = 'equal' | 'del' | 'ins';

interface Run {
  type: EditType;
  items: string[];
}

type PushRun = (type: EditType, item: string) => void;

/** 逐项把剩余段整体输出为「整段删除 + 整段新增」，线性时间与空间，不分配 DP 矩阵。 */
function emitWhole(chunkA: readonly string[], chunkB: readonly string[], push: PushRun): void {
  for (const item of chunkA) push('del', item);
  for (const item of chunkB) push('ins', item);
}

/**
 * LCS 的公共前后缀剥离 + 中间段处理。
 *
 * - `forceLinear` 为真（降级模式）时，中间段永远整段输出，不碰 DP；
 * - 否则中间段 `n * m` 超过 `MAX_MATRIX_CELLS` 时同样退化为整段输出，避免 OOM；
 * - 只有小规模中间段才真正分配二维 DP 做更细的收敛。
 */
function walkSequence(
  a: readonly string[],
  b: readonly string[],
  push: PushRun,
  forceLinear: boolean,
): void {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    push('equal', a[start] as string);
    start++;
  }

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const coreA = a.slice(start, endA);
  const coreB = b.slice(start, endB);
  const n = coreA.length;
  const m = coreB.length;

  if (n > 0 || m > 0) {
    if (forceLinear || n * m > MAX_MATRIX_CELLS) {
      emitWhole(coreA, coreB, push);
    } else {
      const width = m + 1;
      // dp[i * width + j] = coreA[i:] 与 coreB[j:] 的 LCS 长度。
      const dp = new Int32Array((n + 1) * width);
      for (let i = n - 1; i >= 0; i--) {
        const row = i * width;
        const nextRow = (i + 1) * width;
        for (let j = m - 1; j >= 0; j--) {
          if (coreA[i] === coreB[j]) {
            dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
          } else {
            const down = dp[nextRow + j] ?? 0;
            const right = dp[row + j + 1] ?? 0;
            dp[row + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (coreA[i] === coreB[j]) {
          push('equal', coreA[i] as string);
          i++;
          j++;
        } else if ((dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + j + 1] ?? 0)) {
          push('del', coreA[i] as string);
          i++;
        } else {
          push('ins', coreB[j] as string);
          j++;
        }
      }
      while (i < n) {
        push('del', coreA[i] as string);
        i++;
      }
      while (j < m) {
        push('ins', coreB[j] as string);
        j++;
      }
    }
  }

  for (let k = endA; k < a.length; k++) push('equal', a[k] as string);
}

/**
 * 对两段字符串序列求 LCS，返回按顺序合并过的 equal / del / ins 段。
 *
 * 先剥掉公共前后缀，再对中间部分做 DP；这是日常改稿的绝大部分场景——改几句、其余相同——
 * 真正参与 DP 的往往只有很小一段，避免整段 O(n·m)。中间段过大则按 `MAX_MATRIX_CELLS`
 * 线性退化，绝不分配爆炸性的二维矩阵。
 */
function diffSequence(a: readonly string[], b: readonly string[]): Run[] {
  const runs: Run[] = [];
  const push: PushRun = (type, item) => {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.type === type) last.items.push(item);
    else runs.push({ type, items: [item] });
  };
  walkSequence(a, b, push, false);
  return runs;
}

/** 降级专用：剥离前后缀后剩余段整体线性输出，永不进入 DP。 */
function diffSequenceLinear(a: readonly string[], b: readonly string[]): Run[] {
  const runs: Run[] = [];
  const push: PushRun = (type, item) => {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.type === type) last.items.push(item);
    else runs.push({ type, items: [item] });
  };
  walkSequence(a, b, push, true);
  return runs;
}

// ---------------------------------------------------------------------------
// 分词
// ---------------------------------------------------------------------------

/**
 * 中文按标点/空白切分，连续的一整段 CJK 视为一个 token；拉丁词与数字各自成 token；
 * 标点与空白也各成 token。这样「标题：今天很好」会切成 ["标题","：","今天很好"]，改动被
 * 收敛到标点围出的短语上。
 */
const CJK = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff';
const TOKEN_RE = new RegExp(`[${CJK}]+|[A-Za-z0-9]+|\\s+|[^\\s]`, 'gu');

export function tokenize(line: string): string[] {
  const matched = line.match(TOKEN_RE);
  return matched ?? [];
}

/** 对成对的一行做 token 级 diff，返回行内的 equal/del/ins 片段。 */
function diffLineTokens(aiLine: string, curLine: string): TextDiffSegment[] {
  const runs = diffSequence(tokenize(aiLine), tokenize(curLine));
  return runs.map((run) => ({ type: run.type, text: run.items.join('') }));
}

// ---------------------------------------------------------------------------
// 文本 diff
// ---------------------------------------------------------------------------

type Row =
  | { type: 'equal' | 'del' | 'ins'; text: string }
  | { type: 'inline'; segments: TextDiffSegment[] };

interface DiffRows {
  rows: Row[];
  count: number;
  degraded: boolean;
}

/** 把两侧文本折算成「相等行 / 整行删除 / 整行新增 / 成对的行内改动」的行序列。 */
function computeRows(ai: string, current: string): DiffRows {
  const aiLines = ai.split('\n');
  const curLines = current.split('\n');
  const degraded =
    ai.length > MAX_CHARS ||
    current.length > MAX_CHARS ||
    aiLines.length > MAX_LINES ||
    curLines.length > MAX_LINES;

  // 降级时不再走全量 diffSequence：行块级比较没有行内 token 可收敛，
  // 剩余段整段红/绿即可，且必须是线性的（大文件下 O(n·m) 会 OOM）。
  const runs = degraded ? diffSequenceLinear(aiLines, curLines) : diffSequence(aiLines, curLines);
  const rows: Row[] = [];
  let count = 0;

  let index = 0;
  while (index < runs.length) {
    const run = runs[index] as Run;
    if (run.type === 'equal') {
      for (const line of run.items) rows.push({ type: 'equal', text: line });
      index++;
      continue;
    }

    // 收集一段连续的删除/新增（中间没有相等的行）作为一个改动块。
    const delLines: string[] = [];
    const insLines: string[] = [];
    while (index < runs.length && (runs[index] as Run).type !== 'equal') {
      const block = runs[index] as Run;
      if (block.type === 'del') delLines.push(...block.items);
      else insLines.push(...block.items);
      index++;
    }
    count++;

    if (degraded) {
      // 行块级：整块标红/绿，不做行内 token。
      for (const line of delLines) rows.push({ type: 'del', text: line });
      for (const line of insLines) rows.push({ type: 'ins', text: line });
      continue;
    }

    const pairs = Math.max(delLines.length, insLines.length);
    for (let k = 0; k < pairs; k++) {
      const delLine = delLines[k];
      const insLine = insLines[k];
      if (delLine !== undefined && insLine !== undefined) {
        rows.push({ type: 'inline', segments: diffLineTokens(delLine, insLine) });
      } else if (delLine !== undefined) {
        rows.push({ type: 'del', text: delLine });
      } else if (insLine !== undefined) {
        rows.push({ type: 'ins', text: insLine });
      }
    }
  }

  return { rows, count, degraded };
}

export function diffText(ai: string, current: string): TextDiffResult {
  const { rows, count, degraded } = computeRows(ai, current);
  const segments: TextDiffSegment[] = [];
  const append = (type: EditType, text: string): void => {
    if (text === '') return;
    const last = segments[segments.length - 1];
    if (last !== undefined && last.type === type) last.text += text;
    else segments.push({ type, text });
  };

  rows.forEach((row, rowIndex) => {
    const newline = rowIndex === rows.length - 1 ? '' : '\n';
    if (row.type === 'inline') {
      row.segments.forEach((segment, segIndex) => {
        const tail = segIndex === row.segments.length - 1 ? newline : '';
        append(segment.type, segment.text + tail);
      });
    } else {
      append(row.type, row.text + newline);
    }
  });

  return { count, segments, degraded };
}

// ---------------------------------------------------------------------------
// 行号级文本 diff（抽屉 Diff 的文件 Tab / 行号槽用）
// ---------------------------------------------------------------------------

/**
 * One rendered diff line.
 *
 * `oldNumber` is set on context and removed lines, `newNumber` on context and added lines;
 * `oldCursor`/`newCursor` are the counts of consumed lines *before* this row, which is what
 * a hunk header (`@@ -a,b +c,d @@`) needs when a hunk opens on a pure insertion.
 */
export interface TextDiffLine {
  type: 'equal' | 'del' | 'ins';
  text: string;
  /** Token-level spans of a paired changed line; the row still renders as one side. */
  segments?: TextDiffSegment[];
  oldNumber?: number;
  newNumber?: number;
  oldCursor: number;
  newCursor: number;
}

export interface TextDiffLinesResult {
  lines: TextDiffLine[];
  /** 文本连续改动块数（与 `diffText().count` 同口径）。 */
  count: number;
  /** 超过字符/行数上限时降级为行块级比较（无行内 token）。 */
  degraded: boolean;
}

/** 一侧的文本：只保留与 `keep` 类型相符（或相等）的 token。 */
function sideText(segments: readonly TextDiffSegment[], keep: EditType): string {
  let text = '';
  for (const segment of segments) {
    if (segment.type === 'equal' || segment.type === keep) text += segment.text;
  }
  return text;
}

/** 带行号与游标的行级 diff；行内成对的改动被拆成「旧行 + 新行」两行。 */
export function diffTextLines(ai: string, current: string): TextDiffLinesResult {
  const { rows, count, degraded } = computeRows(ai, current);
  const lines: TextDiffLine[] = [];
  let oldNumber = 1;
  let newNumber = 1;

  const push = (
    type: TextDiffLine['type'],
    text: string,
    segments?: TextDiffSegment[],
  ): void => {
    if (type === 'ins') {
      lines.push({
        type,
        text,
        ...(segments === undefined ? {} : { segments }),
        newNumber,
        oldCursor: oldNumber - 1,
        newCursor: newNumber - 1,
      });
      newNumber++;
      return;
    }
    lines.push({
      type,
      text,
      ...(segments === undefined ? {} : { segments }),
      oldNumber,
      ...(type === 'equal' ? { newNumber } : {}),
      oldCursor: oldNumber - 1,
      newCursor: newNumber - 1,
    });
    oldNumber++;
    if (type === 'equal') newNumber++;
  };

  for (const row of rows) {
    if (row.type === 'inline') {
      push('del', sideText(row.segments, 'del'), row.segments);
      push('ins', sideText(row.segments, 'ins'), row.segments);
    } else {
      push(row.type, row.text);
    }
  }

  return { lines, count, degraded };
}

// ---------------------------------------------------------------------------
// JSON diff（顶层字段级）
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => deepEqual(a[key], b[key]));
  }
  return false;
}

/** 把一个字段值渲染成可读文本；长值/嵌套结构整体截断，不做内部字符 diff。 */
function displayValue(value: unknown): string {
  if (value === undefined) return '（无）';
  if (value === null) return '空';
  if (typeof value === 'string') {
    return value.length > 120 ? `${value.slice(0, 120)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const encoded = JSON.stringify(value);
  if (encoded === undefined) return String(value);
  return encoded.length > 120 ? `${encoded.slice(0, 120)}…` : encoded;
}

function compareField(
  key: string,
  aiValue: unknown,
  curValue: unknown,
  hasAi: boolean,
  hasCur: boolean,
): JsonDiffField {
  if (hasAi && hasCur && deepEqual(aiValue, curValue)) {
    return { key, kind: 'equal', aiText: displayValue(aiValue), curText: displayValue(curValue) };
  }
  // 短字符串原语比较到字面即可；长值、数组、对象整体标「已修改」。
  return {
    key,
    kind: 'changed',
    aiText: hasAi ? displayValue(aiValue) : '（无）',
    curText: hasCur ? displayValue(curValue) : '（无）',
  };
}

export function diffJson(ai: unknown, current: unknown): JsonDiffResult {
  const fields: JsonDiffField[] = [];
  let count = 0;

  if (isPlainObject(ai) && isPlainObject(current)) {
    const keys: string[] = [];
    for (const key of Object.keys(ai)) keys.push(key);
    for (const key of Object.keys(current)) {
      if (!keys.includes(key)) keys.push(key);
    }
    for (const key of keys.slice(0, MAX_JSON_FIELDS)) {
      const field = compareField(key, ai[key], current[key], key in ai, key in current);
      fields.push(field);
      if (field.kind === 'changed') count++;
    }
  } else {
    // 根不是对象：整体当作单个字段比较。
    const field = compareField('内容', ai, current, true, true);
    fields.push(field);
    if (field.kind === 'changed') count++;
  }

  return { count, fields };
}

/**
 * JSON 的「格式化后」文本对比。
 *
 * JSON 在磁盘上往往是一整行，行级 LCS 面对单行只剩「整行替换」，读者看不出改了哪个字段；
 * 而 `diffJson` 只比顶层字段，嵌套改动一律整体标「已修改」。这里先把双方各自 `prettyJson`
 * （2 空格），再复用 `diffText` 的逐行 + 行内 token 收敛：嵌套字段的改动会落在自己那一行上，
 * 读者看到的是「哪一行变成了什么」，而不是一整行红绿。
 */
export function diffJsonText(ai: unknown, current: unknown): TextDiffResult {
  return diffText(prettyJson(ai), prettyJson(current));
}

export { MAX_CHARS, MAX_LINES, MAX_JSON_FIELDS, MAX_MATRIX_CELLS };
