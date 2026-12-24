import {
  SKILL_EVOLVE_TOOL_NAME,
  SKILL_SCRIPT_MAX_BYTES,
  SKILL_VARIANT_MAX_BYTES,
  type SkillProcessSummary,
  type SkillRunOutcome,
  type SkillRunSignals,
  type SkillVariantPackage,
} from '@secondloop/core';
import { SKILL_CREATOR_METHODOLOGY } from './skill-creator-rules.js';
import { ensureRunSkillScriptAllowed } from './skill-allowed-tools.js';

/**
 * Issue #42 WP5: prompt construction + structured-output parsing/validation for the background
 * Skill evolution engine.
 *
 * The prompt is the evolution-side application of the shared authoring methodology: read the
 * current package, read the desensitised process evidence, and produce one complete candidate
 * package. The parser is deliberately strict — a reply with a missing field or an invalid
 * script map is a repairable parse failure, never an applied candidate.
 */

export interface SkillEvolutionPromptInsights {
  /** Desensitised container-level process summary recorded by WP4. */
  summary: SkillProcessSummary;
  signals?: SkillRunSignals;
  outcome?: SkillRunOutcome;
  triggerReason?: string | null;
}

/**
 * Desensitised long-term aggregates of the previous stable version (Issue #109 L2).
 *
 * Only stable, aggregated figures — success rate, mean duration and mean token usage — ever
 * cross this boundary. One-time business values (a user's concrete input, an artifact body, a
 * temporary file name, a secret) must never be derived into this shape: they belong only to
 * the in-memory gate-2 comparison list.
 */
export interface SkillEvolveBaselineStats {
  successRate: number;
  sampleCount?: number;
  meanDurationMs?: number | null;
  meanPromptTokens?: number | null;
  meanCompletionTokens?: number | null;
  meanModelCalls?: number | null;
}

/** One recent failure-attribution cluster: a closed-set category and how many samples hit it. */
export interface SkillEvolveFailureCluster {
  category: string;
  count: number;
}

export interface BuildSkillEvolvePromptInput {
  /** The node's current draft-private package. */
  previousVariant: SkillVariantPackage;
  /** The recorded run evidence to generalise from. */
  insights: SkillEvolutionPromptInsights;
  /**
   * Desensitised long-term statistics of the previous stable version (Issue #109 L2).
   *
   * Injected so the reflection reads "this version succeeds X% of the time, p50 duration D,
   * mean tokens T" instead of only the single run's evidence. Aggregates only; never a
   * one-time value.
   */
  baselineStats?: SkillEvolveBaselineStats;
  /** Recent failure-attribution clusters (`{category, count}`) from the stable version. */
  failureClusters?: readonly SkillEvolveFailureCluster[];
  /** Gate failures / parse errors from the previous auto-fix round, fed back verbatim. */
  feedback?: readonly string[];
  /**
   * The one-line summary of the version this candidate is merging into (Issue #52 stage B).
   *
   * Set when the absorb queue drains after another evolution for the same node already landed:
   * `previousVariant` is then that newest version, and this note tells the model to fold the
   * new evidence in on top of it instead of re-deriving the earlier fix or reverting it.
   */
  mergeWith?: string;
}

function renderScripts(scripts: Record<string, string>): string {
  const entries = Object.entries(scripts).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '（当前没有脚本）';
  return entries
    .map(([name, source]) =>
      [`### \`${name}\``, '', '```javascript', source, '```'].join('\n'),
    )
    .join('\n\n');
}

function renderInsights(insights: SkillEvolutionPromptInsights): string {
  const payload: Record<string, unknown> = { summary: insights.summary };
  if (insights.outcome !== undefined) payload['outcome'] = insights.outcome;
  if (insights.triggerReason !== undefined) payload['triggerReason'] = insights.triggerReason;
  if (insights.signals !== undefined) payload['signals'] = insights.signals;
  return JSON.stringify(payload, null, 2);
}

/**
 * Render the desensitised long-term baseline + failure clusters (Issue #109 L2).
 *
 * Both inputs are already aggregate-only (rates, means, category counts). Nothing here can
 * carry a one-time value: the caller builds them from the A1 rolling-stats reader, which
 * never stores raw payloads. When neither is supplied we say so explicitly so the model does
 * not treat an empty block as "no failures".
 */
function renderBaseline(input: BuildSkillEvolvePromptInput): string {
  const clusters = input.failureClusters ?? [];
  if (input.baselineStats === undefined && clusters.length === 0) {
    return '（暂无历史成绩与失败簇统计）';
  }
  const payload: Record<string, unknown> = {};
  if (input.baselineStats !== undefined) {
    const s = input.baselineStats;
    payload['baselineStats'] = {
      successRate: s.successRate,
      sampleCount: s.sampleCount ?? null,
      meanDurationMs: s.meanDurationMs ?? null,
      meanPromptTokens: s.meanPromptTokens ?? null,
      meanCompletionTokens: s.meanCompletionTokens ?? null,
      meanModelCalls: s.meanModelCalls ?? null,
    };
  }
  const sortedClusters = [...clusters]
    .filter((cluster) => cluster.count > 0)
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
  payload['failureClusters'] = sortedClusters.map((cluster) => ({
    category: cluster.category,
    count: cluster.count,
  }));
  return JSON.stringify(payload, null, 2);
}

/**
 * Build the single user-turn prompt for one evolution candidate.
 *
 * Includes the shared `SKILL_CREATOR_METHODOLOGY`, the full current `SKILL.md`, every current
 * script (name + source), the desensitised process summary, and the locked JSON reply shape.
 * One-time business values are deliberately never passed here — they only ever live in memory
 * as the gate-2 comparison list in the engine.
 */
export function buildSkillEvolvePrompt(input: BuildSkillEvolvePromptInput): string {
  const scripts = input.previousVariant.scripts ?? {};
  const lines: string[] = [
    '你在维护一个 SecondLoop Skill 的草稿私有变体（SKILL.md + scripts/）。请根据最近一次运行的脱敏过程摘要，产出一个完整的改进候选包。',
    '',
    '## Skill 编写方法论',
    '',
    SKILL_CREATOR_METHODOLOGY,
    '',
    '## 当前 Skill 规范（SKILL.md）',
    '',
    '```markdown',
    input.previousVariant.skillMarkdown,
    '```',
    '',
    '## 当前脚本（scripts/）',
    '',
    renderScripts(scripts),
    '',
    '## 本次运行的过程摘要（脱敏）',
    '',
    '```json',
    renderInsights(input.insights),
    '```',
    '',
    '## 上一稳定版长期成绩与近期失败簇（脱敏聚合，仅用于判断改动方向）',
    '',
    '```json',
    renderBaseline(input),
    '```',
    '',
    '注意：以上成绩为历史聚合口径（成功率/耗时/token 与失败类别计数），只用于判断本次应在何处做最小改动；严禁把其中的具体运行数据、账号、链接或产物内容当作一次性值写进规范或脚本。',
    '',
    '## 输出要求',
    '',
    '1. 返回一个完整候选包，而不是局部补丁；`scripts` 是该变体的权威全集：要删除某个脚本，就不包含该键。',
    '2. 用 `candidateKind` 声明本次改动类型：`prompt`（只改说明，`scripts` 保持原样）、`script`（只改脚本，`skillMarkdown` 可省略，将沿用上一版正文）、`both`（同时改写两者）。只沉淀脚本时不要重写已跑通的规程正文；只提炼说明时不要顺带改脚本。',
    '3. `skillMarkdown` 必须是完整的 `SKILL.md` 全文（保留合法 `---` frontmatter 与 name/description 等字段）；但 `candidateKind` 为 `script` 时可省略或留空，系统会沿用上一版正文。',
    `4. 若脚本非空且 frontmatter 已声明非空的 \`allowedTools\` 白名单，该白名单必须包含 \`${SKILL_EVOLVE_TOOL_NAME}\`（\`allowedTools\` 缺失或留空表示不限制工具，不要窄化为仅该工具），并在规范正文中写明每个脚本的用途与调用方式。`,
    '5. 可执行脚本仅支持 Node 22 可运行的 `.js` / `.mjs` / `.cjs`（不接受 `.sh` 等非 Node 可执行脚本）；让脚本打印结果而不是进度日志，输入形状不符时以非零退出码输出一行原因。',
    `6. 预算：单个脚本不超过 ${String(SKILL_SCRIPT_MAX_BYTES)} 字节，脚本总计不超过 ${String(SKILL_VARIANT_MAX_BYTES)} 字节。规范正文也有硬预算：SKILL.md 不得超过约 32KiB（soft 24KiB / hard 32KiB），且单次修订相对上一版的净增不得超过约 20%；超出会被安检门拦截，请精简重写而不是堆叠新段。`,
    '7. 从具体反馈泛化出一类规则，禁止把本次运行的一次性数据、账号、链接、临时文件名或密钥写进规范或脚本；同时持续瘦身：删除已不需要的规则、重复段落和过时脚本。',
    '8. 在现有规范上做**最小必要修订**：只动解决本次问题所需的部分，优先删除冗余与重复，不要堆叠冗长说明、重复规则或罗列脚本已有的步骤。规范保持精炼、按需展开；在篇幅预算内精炼表达，保护 frontmatter 契约字段（name/role/inputs/outputs/executionTier/configSchema）与带 `<!-- stable -->` 标记的核心前置条件/完成判据段，绝不删除或改写这些稳定段。',
    '9. 技能文件路径一律用绝对 `/workspace/...` 形式：读输入用 `/workspace/input/...`，写产物与清单用 `/workspace/output/...`，不要在规范里教模型猜测相对路径。',
    '10. 调用 `run_skill_script` 时，`script` 参数只能是脚本文件名或相对 `scripts/` 的路径（如 `build_report.mjs`、`lib/util.mjs`），**禁止写绝对路径**（如 `/workspace/skill/scripts/build_report.mjs`，工具会直接拒绝）；输入数据通过 `stdin` / `args` 传入，或由脚本自行读写 `/workspace/input/...`、`/workspace/output/...` 文件，脚本产物统一写到 `/workspace/output/...`。',
    '11. 把易错、重复的确定性工作放进脚本，而不是写在规范里让模型手动执行：数值换算、去重、排序、输出结构校验、三件套/清单生成等优先由脚本一次完成；规范只写“何时调用哪个脚本、输入输出契约”，避免在规范里重复脚本步骤（那会拖长规范并增加提取/解析失败）。同时优先让 Agent 用结构化方式一次性取回数据，减少易错的多轮采集。',
    '12. 控制输出体积：规范与脚本都要简洁，能用一句说清的不写三段；`summary` 用一句话中文说明改动原因，格式类似「因上次遇到 XX，补充规范/新增脚本 YY」。',
    '',
    '只输出一个 JSON 对象，不要输出额外解释或 Markdown 代码围栏，结构如下：',
    '',
    '```json',
    '{',
    '  "summary": "因上次遇到 XX，补充规范/新增脚本 YY",',
    '  "candidateKind": "both",',
    '  "skillMarkdown": "完整的 SKILL.md 全文（含 frontmatter；candidateKind=script 时可省略）",',
    '  "scripts": {',
    '    "example.mjs": "完整的 Node 22 脚本源码"',
    '  }',
    '}',
    '```',
    '',
    '若判断本次问题纯属一次性外部噪音，或当前规范与脚本无需修改，请直接输出（不要改动 `skillMarkdown`/`scripts`）：',
    '',
    '```json',
    '{',
    '  "noChange": true,',
    '  "summary": "无需修改的原因"',
    '}',
    '```',
  ];

  if (input.mergeWith !== undefined && input.mergeWith !== '') {
    lines.push(
      '',
      '## 增量合并（本节点刚落地过一版）',
      '',
      `当前 Skill 规范已经是本节点上一个进化版本（${input.mergeWith}）。请在它之上做增量合并：保留上一版已修复的内容，只补上本次经验暴露的新边界；若本次问题已被上一版覆盖，输出 noChange。`,
    );
  }

  if (input.feedback !== undefined && input.feedback.length > 0) {
    lines.push(
      '',
      '## 上一轮候选未通过（请修正后重新输出完整 JSON）',
      '',
      ...input.feedback.map((entry) => `- ${entry}`),
    );
  }

  return lines.join('\n');
}

export class SkillEvolveOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillEvolveOutputError';
  }
}

export interface ParsedSkillEvolveOutput {
  summary: string;
  skillMarkdown: string;
  scripts: Record<string, string>;
  /** Which part of the package the candidate intends to change (Issue #109 L2). */
  candidateKind?: 'prompt' | 'script' | 'both';
  /** Model-declared "no change needed" short-circuit (Issue #42 P1-4). */
  noChange?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripCodeFence(raw: string): string {
  let text = raw.trim();
  // Drop a leading ```json fence line and a trailing ``` fence, even when the model adds
  // prose around the block. This is deliberately looser than a full-block match so a reply
  // like "好的，候选如下：\n```json\n{...}\n```\n请查收" still unwraps.
  text = text.replace(/^```(?:json|JSON)?[ \t]*\r?\n?/u, '');
  text = text.replace(/\r?\n?```[ \t]*$/u, '');
  return text.trim();
}

/**
 * Return the first brace-balanced `{...}` substring, respecting JSON string quoting so a
 * brace inside a script string does not end the object early. Returns undefined when the
 * braces never balance (a truncated reply), which is a genuine failure for the retry path.
 */
function extractBalancedObject(raw: string): string | undefined {
  const start = raw.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return raw.slice(start, index + 1);
    }
  }
  return undefined;
}

/**
 * Repair the two most common ways JSON carrying script source goes invalid:
 * - a literal newline / tab / other control character inside a string (the model "pretty
 *   prints" its script rather than escaping it), and
 * - a trailing comma before a closing brace/bracket.
 *
 * It only touches the bytes it can fix unambiguously; an unescaped quote, a genuinely
 * truncated object or any other corruption is left alone so `JSON.parse` still fails and the
 * engine's existing retry handles it. Validation strictness is unchanged.
 */
function repairJsonLiterals(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index]!;
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += `\\u${code.toString(16).padStart(4, '0')}`;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let lookahead = index + 1;
      while (lookahead < input.length && /\s/u.test(input[lookahead]!)) lookahead += 1;
      if (input[lookahead] === '}' || input[lookahead] === ']') continue;
    }
    out += ch;
  }
  return out;
}

function parseJsonObject(raw: string): unknown {
  const candidates: string[] = [];
  const add = (value: string | undefined): void => {
    if (value !== undefined && value !== '' && !candidates.includes(value)) candidates.push(value);
  };
  const fenced = stripCodeFence(raw);
  add(fenced);
  add(extractBalancedObject(fenced));
  add(extractBalancedObject(raw));
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) add(raw.slice(first, last + 1));

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch (error) {
      lastError = error;
    }
    const repaired = repairJsonLiterals(candidate);
    if (repaired !== candidate) {
      try {
        return JSON.parse(repaired) as unknown;
      } catch (error) {
        lastError = error;
      }
    }
  }
  throw new SkillEvolveOutputError(
    `模型输出不是合法 JSON：${lastError instanceof Error ? lastError.message : '解析失败'}`,
  );
}

/**
 * Parse and structurally validate the evolution model's JSON reply.
 *
 * Accepts either bare JSON or a single fenced JSON block (some models still wrap it despite
 * the instruction), and requires all three fields: a non-empty `summary`, a non-empty
 * `skillMarkdown`, and a `scripts` object whose values are all strings.
 *
 * Issue #109 L2 — candidate/script decoupling:
 * - `candidateKind: 'script'` may omit or leave `skillMarkdown` empty; the previous variant's
 *   markdown is backfilled so a script-only change never rewrites the proven SKILL.md body.
 * - `candidateKind: 'prompt'` never touches scripts: the previous variant's scripts are
 *   backfilled, so a doc-only edit cannot silently drop a companion script.
 * - `'both'` (and an absent kind, for backward compatibility) takes both fields as given.
 *
 * The `previousVariant` argument is required only to backfill; when omitted those decoupled
 * kinds fall back to the strict behaviour.
 */
export function parseSkillEvolveOutput(
  raw: string,
  previousVariant?: SkillVariantPackage,
): ParsedSkillEvolveOutput {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new SkillEvolveOutputError('模型输出为空');
  }
  const parsed = parseJsonObject(raw);
  if (!isPlainRecord(parsed)) {
    throw new SkillEvolveOutputError('模型输出必须是 JSON 对象');
  }

  const rawNoChange = parsed['noChange'];
  if (rawNoChange !== undefined && typeof rawNoChange !== 'boolean') {
    throw new SkillEvolveOutputError('noChange 必须是布尔值');
  }
  if (rawNoChange === true) {
    const rawSummary = parsed['summary'];
    const summary =
      typeof rawSummary === 'string' && rawSummary.trim() !== ''
        ? rawSummary.replace(/\s+/gu, ' ').trim()
        : '无需修改';
    return { summary, skillMarkdown: '', scripts: {}, noChange: true };
  }

  const rawKind = parsed['candidateKind'];
  let candidateKind: 'prompt' | 'script' | 'both' = 'both';
  if (rawKind !== undefined) {
    if (rawKind !== 'prompt' && rawKind !== 'script' && rawKind !== 'both') {
      throw new SkillEvolveOutputError('candidateKind 必须是 prompt/script/both 之一');
    }
    candidateKind = rawKind;
  }

  const summary = parsed['summary'];
  if (typeof summary !== 'string' || summary.trim() === '') {
    throw new SkillEvolveOutputError('缺少非空字符串字段 summary');
  }

  const rawMarkdown = parsed['skillMarkdown'];
  const markdownGiven = typeof rawMarkdown === 'string' && rawMarkdown.trim() !== '';
  let skillMarkdown: string;
  if (markdownGiven) {
    skillMarkdown = rawMarkdown as string;
  } else if (candidateKind === 'script') {
    if (previousVariant === undefined) {
      throw new SkillEvolveOutputError(
        'script 候选缺少 skillMarkdown 且无法回填（缺少 previousVariant）',
      );
    }
    skillMarkdown = previousVariant.skillMarkdown;
  } else {
    throw new SkillEvolveOutputError('缺少非空字符串字段 skillMarkdown');
  }

  let scripts: Record<string, string>;
  if (candidateKind === 'prompt') {
    // A prompt-only candidate must not change scripts; backfill the previous set verbatim. Mirror
    // the `script` branch and throw when there is nothing to backfill from, rather than silently
    // emptying the script set (P2-5).
    if (previousVariant === undefined) {
      throw new SkillEvolveOutputError(
        'prompt 候选缺少 previousVariant，无法锁定原有脚本（请提供基线变体）',
      );
    }
    scripts = { ...(previousVariant.scripts ?? {}) };
  } else {
    const rawScripts = parsed['scripts'];
    if (!isPlainRecord(rawScripts)) {
      throw new SkillEvolveOutputError('缺少对象字段 scripts');
    }
    scripts = {};
    for (const [name, source] of Object.entries(rawScripts)) {
      if (name.trim() === '') {
        throw new SkillEvolveOutputError('scripts 的文件名不能为空');
      }
      if (typeof source !== 'string') {
        throw new SkillEvolveOutputError(`scripts["${name}"] 的源码必须是字符串`);
      }
      scripts[name] = source;
    }
  }

  const normalisedSummary = summary.replace(/\s+/gu, ' ').trim();
  return {
    summary: normalisedSummary,
    skillMarkdown,
    scripts,
    // Only surface the kind when the model declared it, so callers that never set it keep the
    // exact v1 shape (and absent means "both").
    ...(rawKind === undefined ? {} : { candidateKind }),
  };
}

export type NormalizeProposedVariantResult =
  | { ok: true; variant: SkillVariantPackage }
  | { ok: false; errors: string[] };

/**
 * Normalise and pre-flight a candidate package before the safety gates:
 * - reject a script over the per-file 128 KiB budget or scripts over the 512 KiB package budget;
 * - when scripts are present, ensure `SKILL.md` frontmatter declares `run_skill_script` in
 *   `allowedTools` (the runtime auto-grants it, but the rendered declaration should be honest).
 */
export function normalizeProposedSkillVariant(
  input: SkillVariantPackage,
): NormalizeProposedVariantResult {
  const errors: string[] = [];
  const scripts: Record<string, string> = {};
  let totalBytes = Buffer.byteLength(input.skillMarkdown, 'utf8');
  for (const [name, source] of Object.entries(input.scripts ?? {})) {
    if (name.trim() === '') {
      errors.push('脚本文件名不能为空');
      continue;
    }
    if (typeof source !== 'string') {
      errors.push(`脚本 ${name} 的源码必须是字符串`);
      continue;
    }
    const bytes = Buffer.byteLength(source, 'utf8');
    if (bytes > SKILL_SCRIPT_MAX_BYTES) {
      errors.push(
        `脚本 ${name} 超过单文件字节上限（${String(bytes)} > ${String(SKILL_SCRIPT_MAX_BYTES)}）`,
      );
    }
    totalBytes += bytes;
    scripts[name] = source;
  }
  if (totalBytes > SKILL_VARIANT_MAX_BYTES) {
    errors.push(
      `变体包总字节数超过上限（${String(totalBytes)} > ${String(SKILL_VARIANT_MAX_BYTES)}）`,
    );
  }
  if (errors.length > 0) return { ok: false, errors };

  const skillMarkdown = ensureRunSkillScriptAllowed(
    input.skillMarkdown,
    Object.keys(scripts).length > 0,
  );

  return { ok: true, variant: { skillMarkdown, scripts } };
}
