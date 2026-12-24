/**
 * Issue #95 WP0: 内置标准交互卡片（Interaction Cards）的核心契约。
 *
 * 这是「建流/改流对话」与「步骤失败按报错调技能」两条链路共用的、实现无关的纯类型 + 纯函数
 * 契约。它只依赖相对路径，绝不 import React / DOM / DB / Node builtin / 外部包（由
 * `scripts/check-core-purity.mjs` 强制），因此同一套校验器可以被：
 * - selfhost 控制平面（HTTP 路由 / runner）直接调用；
 * - 前端卡片组件在渲染前二次校验；
 * - 二期 `skill-runner` 容器（已打包 core）在容器内出卡时直接调用；
 * - 未来商业云版（#94）替换渲染器与存储实现复用。
 *
 * 设计要点（详见 Issue #95 Technical Spec §2）：
 * 1. 统一信封 `InteractionCardBaseV1` + 版本槽位 `INTERACTION_CARD_VERSION`；未知 version /
 *    未知 kind 一律降级纯文本，不猜测。
 * 2. 5 类卡片各自 strict（内层未知键判 recoverable，弱模型可自修重试）；所有硬上限集中在
 *    本文件的导出常量，服务端/前端/测试共用单一真源。
 * 3. 禁用内容在落库前一律拒绝：HTML/脚本标签片段（`<script`/`<img`/`<iframe`）与控制字符
 *    按子串/字符检测；`javascript:`/`data:`/`vbscript:` 只在字段值（trim 后）以该 scheme
 *    开头时视为危险 URL，不再对纯文本正文子串一刀切（例如技能 Diff 摘录里「不要使用
 *    javascript: / data: 链接」是安全文案）。本契约当前没有任何 URL/href 字段，所有
 *    字段前端都用 React 文本节点渲染，绝不 `dangerouslySetInnerHTML`、绝不解析 Markdown/HTML。
 * 4. `validateInteractionCard` / `validateInteractionAnswer` / `summarizeInteractionAnswer` /
 *    `parseInteractionCardCandidate` 全部为确定性纯函数，零 IO、无时钟、无随机。
 */

export const INTERACTION_CARD_VERSION = 1 as const;

/** UTF-8 JSON 序列化后的最大字节数（含全部字段）。 */
export const INTERACTION_CARD_MAX_BYTES = 32 * 1024;
/** 对象/数组最大嵌套层数。 */
export const INTERACTION_CARD_MAX_DEPTH = 6;
/** 选项 / 字段 id 的最大字符数（且仅允许 `[A-Za-z0-9_-]`）。 */
export const INTERACTION_CARD_MAX_ID_CHARS = 32;
/** `single_choice` 2..5 / `multi_choice` 2..8 / `select` 字段 2..8，这里取全局上限 8。 */
export const INTERACTION_CARD_MAX_OPTIONS = 8;
/** `mini_form` 1..5。 */
export const INTERACTION_CARD_MAX_FIELDS = 5;
/** `other` / `note` 自由补充文本的最大长度。 */
export const INTERACTION_CARD_MAX_TEXT = 500;
/** `skill_diff_confirm` 差异文件数量上限。 */
export const INTERACTION_CARD_MAX_DIFF_FILES = 12;
/** `skill_diff_confirm` 每文件 before/after 摘要字符上限。 */
export const INTERACTION_CARD_MAX_EXCERPT = 4000;

export type InteractionCardKind =
  | 'single_choice'
  | 'multi_choice'
  | 'confirm'
  | 'mini_form'
  | 'skill_diff_confirm';

export type InteractionCardScope = 'chat' | 'step_edit';

/** `agent_interaction_cards.status` 的闭集状态机取值（见 Spec §3.2）。 */
export type InteractionCardStatus =
  | 'pending'
  | 'submitting'
  | 'answered'
  | 'applied'
  | 'skipped'
  | 'superseded'
  | 'expired';

/** 统一信封；V1 仅 `version=1`。未知 version / 未知 kind 一律降级纯文本，不渲染。 */
export interface InteractionCardBaseV1 {
  version: 1;
  kind: InteractionCardKind;
  /** trim 后 1..80 字符（按 code point 计）。 */
  title: string;
  /** ≤ 500 字符。 */
  description?: string;
  /**
   * 预留前向扩展槽：仅允许平铺 JSON 标量（string/number/boolean），序列化 ≤ 2 KiB；
   * 渲染器忽略未知键（为 A2UI / 二期留口）。
   */
  extensions?: Record<string, string | number | boolean>;
}

export interface ChoiceOption {
  /** 1..32 字符，仅 `[A-Za-z0-9_-]`；同一卡内唯一。 */
  id: string;
  /** 1..40 字符。 */
  label: string;
  /** ≤ 120 字符。 */
  description?: string;
  recommended?: boolean;
}

/** （1）单选方案卡：2..5 个选项，`recommended` 至多 1 个。 */
export interface SingleChoiceCardV1 extends InteractionCardBaseV1 {
  kind: 'single_choice';
  options: ChoiceOption[];
  /** 默认 false；true 时展示「其他（自由输入补充说明）」。 */
  allowOther?: boolean;
  /** ≤ 80 字符。 */
  otherPlaceholder?: string;
}

/** （2）多选配置卡：2..8 个选项。 */
export interface MultiChoiceCardV1 extends InteractionCardBaseV1 {
  kind: 'multi_choice';
  options: ChoiceOption[];
  /** 默认 0，须 0 <= min <= max <= options.length。 */
  minSelect?: number;
  /** 默认 options.length。 */
  maxSelect?: number;
  allowOther?: boolean;
}

/** （3）确认拦截卡。 */
export interface ConfirmCardV1 extends InteractionCardBaseV1 {
  kind: 'confirm';
  /** ≤ 24 字符，默认「确认」。 */
  confirmLabel?: string;
  /** ≤ 24 字符，默认「取消」。 */
  cancelLabel?: string;
  /** 默认 default。 */
  tone?: 'default' | 'danger';
}

export type MiniFormFieldType = 'short_text' | 'long_text' | 'switch' | 'select';

export interface MiniFormField {
  /** 1..32 字符，仅 `[A-Za-z0-9_-]`；字段内唯一。 */
  id: string;
  /** 1..40 字符。 */
  label: string;
  type: MiniFormFieldType;
  required?: boolean;
  /** ≤ 80 字符。 */
  placeholder?: string;
  /** ≤ 80 字符。 */
  helpText?: string;
  minLength?: number;
  maxLength?: number;
  /** 仅 `select`：2..8 项。 */
  options?: Array<{ value: string; label: string }>;
  defaultValue?: string | boolean;
}

/** （4）迷你参数表单卡：1..5 个字段。 */
export interface MiniFormCardV1 extends InteractionCardBaseV1 {
  kind: 'mini_form';
  fields: MiniFormField[];
  /** ≤ 24 字符。 */
  submitLabel?: string;
}

export type SkillDiffAction = 'apply_and_rerun' | 'apply_only' | 'discuss' | 'skip';

export interface SkillDiffFile {
  /** `'SKILL.md'` 或 `'scripts/<安全文件名>'`（禁 `..` / 绝对路径 / 空字节）。 */
  path: string;
  change: 'added' | 'modified' | 'removed';
  /** ≤ 4000 字符/项，仅纯文本，禁 HTML/URL。 */
  beforeExcerpt?: string;
  afterExcerpt?: string;
  byteDelta?: number;
}

/** （5）技能改动对比确认卡。 */
export interface SkillDiffConfirmCardV1 extends InteractionCardBaseV1 {
  kind: 'skill_diff_confirm';
  /** 目标步骤 id（服务端填充校验，模型不可伪造）。 */
  nodeId: string;
  /** ≤ 80 字符。 */
  stepLabel: string;
  /** 一句话修改理由 ≤ 300 字符。 */
  reason: string;
  /** 1..12 项关键差异摘要。 */
  diff: { files: SkillDiffFile[] };
  /** 白名单子集，至少含 apply_and_rerun/apply_only/discuss；`skip` 始终可用。 */
  actions: SkillDiffAction[];
  defaultAction?: SkillDiffAction;
}

export type InteractionCardV1 =
  | SingleChoiceCardV1
  | MultiChoiceCardV1
  | ConfirmCardV1
  | MiniFormCardV1
  | SkillDiffConfirmCardV1;

/** 规范化作答（落 `agent_interaction_cards.response`）。 */
export type InteractionAnswerV1 =
  | { kind: 'single_choice'; optionId?: string; other?: string }
  | { kind: 'multi_choice'; optionIds: string[]; other?: string }
  | { kind: 'confirm'; action: 'confirm' | 'cancel' }
  | { kind: 'mini_form'; values: Record<string, string | boolean> }
  | {
      kind: 'skill_diff_confirm';
      action: SkillDiffAction;
      note?: string;
    };

export interface InteractionIssue {
  /** 出错字段的 JSON 路径（如 `options[2].label`），供弱模型修正定位。 */
  path: string;
  code: string;
  /** 中文人话（绝不回传原始 JSON 解析异常 / 堆栈 / 路径）。 */
  message: string;
}

export type InteractionCardValidation =
  | { ok: true; card: InteractionCardV1 }
  | { ok: false; recoverable: boolean; issues: InteractionIssue[] };

export type InteractionAnswerValidation =
  | { ok: true; answer: InteractionAnswerV1; summary: string }
  | { ok: false; issues: InteractionIssue[] };

/** `parseInteractionCardCandidate` 解析失败时返回的固定中文提示（绝不泄露原始错误）。 */
export const INTERACTION_CARD_PARSE_ERROR =
  '无法解析交互卡片内容，请按约定的 JSON 结构重新生成（不要输出解释文字或代码围栏之外的内容）。';

// ---------------------------------------------------------------------------
// 纯校验基础设施
// ---------------------------------------------------------------------------

const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u000D\u000E-\u001F\u007F]/;
/** HTML / script fragments are unsafe anywhere in a text value (defense in depth). */
const FORBIDDEN_HTML_TOKENS = ['<script', '<img', '<iframe'];
/**
 * A value that *starts* with a dangerous scheme could be consumed as a URL by a future
 * URL/href field or a careless consumer, so it is still rejected. Mid-sentence mentions in
 * plain prose (e.g. a SKILL.md diff excerpt) are text, not URLs, and must stay allowed.
 * This contract declares no URL/href fields at all; every payload field renders as a React
 * text node (never `dangerouslySetInnerHTML`). If a URL field is ever added, validate its
 * scheme here too.
 */
const DANGEROUS_LEADING_SCHEME = /^(?:javascript|data|vbscript):/i;
const SAFE_ID = /^[A-Za-z0-9_-]{1,32}$/;

interface Ctx {
  issues: InteractionIssue[];
  /** 出现不可恢复的问题（超限 / 未知 kind·version / 禁用内容）时置 true。 */
  hard: boolean;
}

function newCtx(): Ctx {
  return { issues: [], hard: false };
}

function addIssue(ctx: Ctx, path: string, code: string, message: string, hard = false): void {
  ctx.issues.push({ path, code, message });
  if (hard) ctx.hard = true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 命中禁用内容（HTML 片段 / 起始危险 scheme / 控制字符）时返回命中的 token，否则 null。 */
function findForbidden(value: string): string | null {
  const lower = value.toLowerCase();
  for (const token of FORBIDDEN_HTML_TOKENS) {
    if (lower.includes(token)) return token;
  }
  const trimmed = value.trim();
  if (DANGEROUS_LEADING_SCHEME.test(trimmed)) {
    return trimmed.slice(0, trimmed.indexOf(':') + 1).toLowerCase();
  }
  if (CONTROL_CHARS.test(value)) return 'control-char';
  return null;
}

function codePointLength(value: string): number {
  return [...value].length;
}

function jsonDepth(value: unknown): number {
  if (Array.isArray(value)) {
    let child = 0;
    for (const item of value) child = Math.max(child, jsonDepth(item));
    return child + 1;
  }
  if (isPlainObject(value)) {
    let child = 0;
    for (const item of Object.values(value)) child = Math.max(child, jsonDepth(item));
    return child + 1;
  }
  return 0;
}

function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** 拒绝对象里未声明的键（弱模型可自修：recoverable）。 */
function rejectUnknownKeys(
  ctx: Ctx,
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      addIssue(ctx, `${path}${path === '' ? '' : '.'}${key}`, 'unknown_key', `不允许的字段「${key}」。`);
    }
  }
}

interface TextOptions {
  min?: number;
  max: number;
  optional?: boolean;
}

/**
 * 校验并规范化一个文本字段：必需/可选、trim 后长度、禁用内容。
 * 返回 trim 后的字符串；字段缺失且允许可选时返回 undefined；不合法时返回 undefined 并记账。
 */
function checkText(ctx: Ctx, value: unknown, path: string, opts: TextOptions): string | undefined {
  if (value === undefined) {
    if (opts.optional === true) return undefined;
    addIssue(ctx, path, 'missing', '缺少必填文本字段。');
    return undefined;
  }
  if (typeof value !== 'string') {
    addIssue(ctx, path, 'bad_type', '该字段必须是文本。');
    return undefined;
  }
  const trimmed = value.trim();
  const len = codePointLength(trimmed);
  // P2-3: an explicitly empty optional string is equivalent to "not provided" (a weak model may
  // emit "" for a label/description it has nothing to say about). Only required fields reject it.
  if (opts.optional === true && len === 0) return undefined;
  const min = opts.min ?? 1;
  if (len < min) {
    addIssue(ctx, path, 'out_of_range', `文本长度不足（至少 ${min} 个字符）。`);
    return undefined;
  }
  if (len > opts.max) {
    addIssue(ctx, path, 'out_of_range', `文本过长（最多 ${opts.max} 个字符，当前 ${len}）。`, true);
    return undefined;
  }
  const forbidden = findForbidden(trimmed);
  if (forbidden !== null) {
    addIssue(ctx, path, 'forbidden_content', '文本包含不允许的内容（如 HTML/脚本/链接或控制字符）。', true);
    return undefined;
  }
  return trimmed;
}

function checkOptionalBoolean(ctx: Ctx, value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    addIssue(ctx, path, 'bad_type', '该字段必须是布尔值。');
    return undefined;
  }
  return value;
}

function checkOptionalInt(
  ctx: Ctx,
  value: unknown,
  path: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    addIssue(ctx, path, 'bad_type', '该字段必须是整数。');
    return undefined;
  }
  if (value < min || value > max) {
    addIssue(ctx, path, 'out_of_range', `数值超出允许范围（${min}..${max}）。`);
    return undefined;
  }
  return value;
}

function checkId(ctx: Ctx, value: unknown, path: string): string | undefined {
  if (typeof value !== 'string') {
    addIssue(ctx, path, 'bad_type', 'id 必须是文本。');
    return undefined;
  }
  if (!SAFE_ID.test(value)) {
    addIssue(ctx, path, 'bad_id', `id 只能包含字母、数字、下划线和连字符，且不超过 ${INTERACTION_CARD_MAX_ID_CHARS} 个字符。`);
    return undefined;
  }
  return value;
}

// ---------------------------------------------------------------------------
// 各类内部结构校验
// ---------------------------------------------------------------------------

function validateOptions(
  ctx: Ctx,
  raw: unknown,
  path: string,
  minOptions: number,
  maxOptions: number,
  atMostOneRecommended: boolean,
): ChoiceOption[] | undefined {
  if (!Array.isArray(raw)) {
    addIssue(ctx, path, 'bad_type', '选项必须是数组。');
    return undefined;
  }
  if (raw.length < minOptions) {
    addIssue(ctx, path, 'out_of_range', `选项至少 ${minOptions} 个。`);
    return undefined;
  }
  if (raw.length > maxOptions) {
    addIssue(ctx, path, 'out_of_range', `选项最多 ${maxOptions} 个。`, true);
    return undefined;
  }
  const options: ChoiceOption[] = [];
  const seen = new Set<string>();
  let recommendedCount = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    const entryPath = `${path}[${i}]`;
    if (!isPlainObject(entry)) {
      addIssue(ctx, entryPath, 'bad_type', '每个选项必须是对象。');
      continue;
    }
    rejectUnknownKeys(ctx, entry, ['id', 'label', 'description', 'recommended'], entryPath);
    const id = checkId(ctx, entry['id'], `${entryPath}.id`);
    if (id !== undefined) {
      if (seen.has(id)) addIssue(ctx, `${entryPath}.id`, 'duplicate_id', '选项 id 必须唯一。');
      seen.add(id);
    }
    const label = checkText(ctx, entry['label'], `${entryPath}.label`, { max: 40 });
    const description = checkText(ctx, entry['description'], `${entryPath}.description`, {
      max: 120,
      optional: true,
    });
    const recommended = checkOptionalBoolean(ctx, entry['recommended'], `${entryPath}.recommended`);
    if (recommended === true) recommendedCount += 1;
    if (id !== undefined && label !== undefined) {
      options.push({
        id,
        label,
        ...(description !== undefined ? { description } : {}),
        ...(recommended !== undefined ? { recommended } : {}),
      });
    }
  }
  if (atMostOneRecommended && recommendedCount > 1) {
    addIssue(ctx, path, 'out_of_range', '推荐选项至多 1 个。');
  }
  return options;
}

function validateMiniFormFields(ctx: Ctx, raw: unknown, path: string): MiniFormField[] | undefined {
  if (!Array.isArray(raw)) {
    addIssue(ctx, path, 'bad_type', '字段必须是数组。');
    return undefined;
  }
  if (raw.length < 1) {
    addIssue(ctx, path, 'out_of_range', '至少需要 1 个字段。');
    return undefined;
  }
  if (raw.length > INTERACTION_CARD_MAX_FIELDS) {
    addIssue(ctx, path, 'out_of_range', `字段最多 ${INTERACTION_CARD_MAX_FIELDS} 个。`, true);
    return undefined;
  }
  const fields: MiniFormField[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    const entryPath = `${path}[${i}]`;
    if (!isPlainObject(entry)) {
      addIssue(ctx, entryPath, 'bad_type', '每个字段必须是对象。');
      continue;
    }
    rejectUnknownKeys(
      ctx,
      entry,
      ['id', 'label', 'type', 'required', 'placeholder', 'helpText', 'minLength', 'maxLength', 'options', 'defaultValue'],
      entryPath,
    );
    const id = checkId(ctx, entry['id'], `${entryPath}.id`);
    if (id !== undefined) {
      if (seen.has(id)) addIssue(ctx, `${entryPath}.id`, 'duplicate_id', '字段 id 必须唯一。');
      seen.add(id);
    }
    const label = checkText(ctx, entry['label'], `${entryPath}.label`, { max: 40 });
    const type = entry['type'];
    if (type !== 'short_text' && type !== 'long_text' && type !== 'switch' && type !== 'select') {
      addIssue(ctx, `${entryPath}.type`, 'out_of_range', '字段类型必须是 short_text / long_text / switch / select 之一。');
      continue;
    }
    const required = checkOptionalBoolean(ctx, entry['required'], `${entryPath}.required`);
    const placeholder = checkText(ctx, entry['placeholder'], `${entryPath}.placeholder`, {
      max: 80,
      optional: true,
    });
    const helpText = checkText(ctx, entry['helpText'], `${entryPath}.helpText`, { max: 80, optional: true });

    const textCap = type === 'long_text' ? 2000 : 200;
    let minLength: number | undefined;
    let maxLength: number | undefined;
    if (type === 'short_text' || type === 'long_text') {
      minLength = checkOptionalInt(ctx, entry['minLength'], `${entryPath}.minLength`, 0, textCap);
      maxLength = checkOptionalInt(ctx, entry['maxLength'], `${entryPath}.maxLength`, 0, textCap);
      if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
        addIssue(ctx, entryPath, 'out_of_range', 'minLength 不能大于 maxLength。');
      }
    }

    let selectOptions: Array<{ value: string; label: string }> | undefined;
    if (type === 'select') {
      const rawOptions = entry['options'];
      if (!Array.isArray(rawOptions)) {
        addIssue(ctx, `${entryPath}.options`, 'missing', 'select 字段必须提供 2..8 个选项。');
      } else if (rawOptions.length < 2 || rawOptions.length > INTERACTION_CARD_MAX_OPTIONS) {
        addIssue(ctx, `${entryPath}.options`, 'out_of_range', 'select 字段选项须为 2..8 个。');
      } else {
        selectOptions = [];
        const values = new Set<string>();
        for (let j = 0; j < rawOptions.length; j += 1) {
          const opt = rawOptions[j];
          const optPath = `${entryPath}.options[${j}]`;
          if (!isPlainObject(opt)) {
            addIssue(ctx, optPath, 'bad_type', '选项必须是对象。');
            continue;
          }
          rejectUnknownKeys(ctx, opt, ['value', 'label'], optPath);
          const value = checkText(ctx, opt['value'], `${optPath}.value`, { max: 120 });
          const label = checkText(ctx, opt['label'], `${optPath}.label`, { max: 40 });
          if (value !== undefined) {
            if (values.has(value)) addIssue(ctx, `${optPath}.value`, 'duplicate_id', '选项 value 必须唯一。');
            values.add(value);
          }
          if (value !== undefined && label !== undefined) selectOptions.push({ value, label });
        }
      }
    } else if (entry['options'] !== undefined) {
      addIssue(ctx, `${entryPath}.options`, 'unknown_key', '只有 select 字段才允许 options。');
    }

    let defaultValue: string | boolean | undefined;
    if (entry['defaultValue'] !== undefined) {
      const dv = entry['defaultValue'];
      if (type === 'switch') {
        if (typeof dv !== 'boolean') {
          addIssue(ctx, `${entryPath}.defaultValue`, 'bad_type', 'switch 字段的默认值必须是布尔值。');
        } else {
          defaultValue = dv;
        }
      } else if (typeof dv !== 'string') {
        addIssue(ctx, `${entryPath}.defaultValue`, 'bad_type', '文本字段的默认值必须是文本。');
      } else {
        defaultValue = dv;
      }
    }

    if (id !== undefined && label !== undefined) {
      fields.push({
        id,
        label,
        type,
        ...(required !== undefined ? { required } : {}),
        ...(placeholder !== undefined ? { placeholder } : {}),
        ...(helpText !== undefined ? { helpText } : {}),
        ...(minLength !== undefined ? { minLength } : {}),
        ...(maxLength !== undefined ? { maxLength } : {}),
        ...(selectOptions !== undefined ? { options: selectOptions } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      });
    }
  }
  return fields;
}

/** `SKILL.md` 或 `scripts/<安全文件名>`；禁 `..`、绝对路径、空字节、目录穿越。 */
export function isSafeSkillDiffPath(path: string): boolean {
  if (path === 'SKILL.md') return true;
  if (!path.startsWith('scripts/')) return false;
  const fileName = path.slice('scripts/'.length);
  if (fileName === '' || fileName.includes('/') || fileName.includes('\\')) return false;
  if (fileName === '.' || fileName === '..') return false;
  if (fileName.includes('\u0000')) return false;
  return true;
}

function validateSkillDiffFiles(ctx: Ctx, raw: unknown, path: string): SkillDiffFile[] | undefined {
  if (!Array.isArray(raw)) {
    addIssue(ctx, path, 'bad_type', '差异文件必须是数组。');
    return undefined;
  }
  if (raw.length < 1) {
    addIssue(ctx, path, 'out_of_range', '至少需要 1 个差异文件。');
    return undefined;
  }
  if (raw.length > INTERACTION_CARD_MAX_DIFF_FILES) {
    addIssue(ctx, path, 'out_of_range', `差异文件最多 ${INTERACTION_CARD_MAX_DIFF_FILES} 个。`, true);
    return undefined;
  }
  const files: SkillDiffFile[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    const entryPath = `${path}[${i}]`;
    if (!isPlainObject(entry)) {
      addIssue(ctx, entryPath, 'bad_type', '每个差异文件必须是对象。');
      continue;
    }
    rejectUnknownKeys(ctx, entry, ['path', 'change', 'beforeExcerpt', 'afterExcerpt', 'byteDelta'], entryPath);
    const filePath = entry['path'];
    if (typeof filePath !== 'string' || !isSafeSkillDiffPath(filePath)) {
      addIssue(ctx, `${entryPath}.path`, 'bad_id', '文件路径只能是 SKILL.md 或 scripts/ 下的安全文件名。');
      continue;
    }
    const change = entry['change'];
    if (change !== 'added' && change !== 'modified' && change !== 'removed') {
      addIssue(ctx, `${entryPath}.change`, 'out_of_range', '变更类型必须是 added / modified / removed 之一。');
      continue;
    }
    const beforeExcerpt = checkText(ctx, entry['beforeExcerpt'], `${entryPath}.beforeExcerpt`, {
      max: INTERACTION_CARD_MAX_EXCERPT,
      optional: true,
      min: 0,
    });
    const afterExcerpt = checkText(ctx, entry['afterExcerpt'], `${entryPath}.afterExcerpt`, {
      max: INTERACTION_CARD_MAX_EXCERPT,
      optional: true,
      min: 0,
    });
    let byteDelta: number | undefined;
    if (entry['byteDelta'] !== undefined) {
      if (typeof entry['byteDelta'] !== 'number' || !Number.isFinite(entry['byteDelta'])) {
        addIssue(ctx, `${entryPath}.byteDelta`, 'bad_type', '字节增量必须是数字。');
      } else {
        byteDelta = entry['byteDelta'];
      }
    }
    files.push({
      path: filePath,
      change,
      ...(beforeExcerpt !== undefined ? { beforeExcerpt } : {}),
      ...(afterExcerpt !== undefined ? { afterExcerpt } : {}),
      ...(byteDelta !== undefined ? { byteDelta } : {}),
    });
  }
  return files;
}

function validateExtensions(ctx: Ctx, raw: unknown, path: string): Record<string, string | number | boolean> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    addIssue(ctx, path, 'bad_type', 'extensions 必须是对象。');
    return undefined;
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      if (findForbidden(value) !== null) {
        addIssue(ctx, `${path}.${key}`, 'forbidden_content', 'extensions 值包含不允许的内容。', true);
        continue;
      }
      out[key] = value;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else {
      addIssue(ctx, `${path}.${key}`, 'bad_type', 'extensions 只允许平铺的字符串/数字/布尔值。');
    }
  }
  if (jsonByteLength(out) > 2 * 1024) {
    addIssue(ctx, path, 'too_large', 'extensions 序列化后不能超过 2 KiB。', true);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 公开校验器
// ---------------------------------------------------------------------------

const BASE_KEYS = ['version', 'kind', 'title', 'description', 'extensions'] as const;

/** 1) 规范化 + 全量校验；未知 kind/version、超限、禁用内容一律不可恢复。 */
export function validateInteractionCard(raw: unknown): InteractionCardValidation {
  const ctx = newCtx();
  if (!isPlainObject(raw)) {
    addIssue(ctx, '', 'not_object', '卡片必须是一个对象。');
    return { ok: false, recoverable: true, issues: ctx.issues };
  }
  // P2-1: a missing version must NOT be silently coerced to V1 — unknown/absent version both
  // degrade to plain text (Spec §2.5 rule 4).
  if (raw['version'] !== INTERACTION_CARD_VERSION) {
    addIssue(ctx, 'version', 'unknown_version', '未知或缺失的卡片版本，已降级为纯文本。', true);
    return { ok: false, recoverable: false, issues: ctx.issues };
  }
  const kind = raw['kind'];
  const kindAllowed: InteractionCardKind[] = [
    'single_choice',
    'multi_choice',
    'confirm',
    'mini_form',
    'skill_diff_confirm',
  ];
  if (typeof kind !== 'string' || !kindAllowed.includes(kind as InteractionCardKind)) {
    addIssue(ctx, 'kind', 'unknown_kind', '未知的卡片类型，已降级为纯文本。', true);
    return { ok: false, recoverable: false, issues: ctx.issues };
  }
  const cardKind = kind as InteractionCardKind;

  // 硬上限：字节与深度在解析后的原始对象上测量。
  if (jsonByteLength(raw) > INTERACTION_CARD_MAX_BYTES) {
    addIssue(ctx, '', 'too_large', `卡片序列化后超过 ${INTERACTION_CARD_MAX_BYTES} 字节上限。`, true);
  }
  if (jsonDepth(raw) > INTERACTION_CARD_MAX_DEPTH) {
    addIssue(ctx, '', 'too_deep', `卡片嵌套超过 ${INTERACTION_CARD_MAX_DEPTH} 层上限。`, true);
  }

  const title = checkText(ctx, raw['title'], 'title', { max: 80 });
  const description = checkText(ctx, raw['description'], 'description', { max: 500, optional: true });
  const extensions = validateExtensions(ctx, raw['extensions'], 'extensions');

  const base = {
    version: INTERACTION_CARD_VERSION,
    kind: cardKind,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
  };

  let card: InteractionCardV1 | undefined;

  switch (cardKind) {
    case 'single_choice': {
      rejectUnknownKeys(ctx, raw, [...BASE_KEYS, 'options', 'allowOther', 'otherPlaceholder'], '');
      const options = validateOptions(ctx, raw['options'], 'options', 2, 5, true);
      const allowOther = checkOptionalBoolean(ctx, raw['allowOther'], 'allowOther');
      const otherPlaceholder = checkText(ctx, raw['otherPlaceholder'], 'otherPlaceholder', {
        max: 80,
        optional: true,
      });
      if (title !== undefined && options !== undefined) {
        card = {
          ...base,
          kind: 'single_choice',
          title,
          options,
          ...(allowOther !== undefined ? { allowOther } : {}),
          ...(otherPlaceholder !== undefined ? { otherPlaceholder } : {}),
        };
      }
      break;
    }
    case 'multi_choice': {
      rejectUnknownKeys(ctx, raw, [...BASE_KEYS, 'options', 'minSelect', 'maxSelect', 'allowOther'], '');
      const options = validateOptions(ctx, raw['options'], 'options', 2, INTERACTION_CARD_MAX_OPTIONS, false);
      const optionCount = Array.isArray(raw['options']) ? raw['options'].length : 0;
      const minSelect = checkOptionalInt(ctx, raw['minSelect'], 'minSelect', 0, optionCount);
      const maxSelect = checkOptionalInt(ctx, raw['maxSelect'], 'maxSelect', 0, optionCount);
      const effectiveMin = minSelect ?? 0;
      const effectiveMax = maxSelect ?? optionCount;
      if (effectiveMin > effectiveMax) {
        addIssue(ctx, 'minSelect', 'out_of_range', 'minSelect 不能大于 maxSelect。');
      }
      const allowOther = checkOptionalBoolean(ctx, raw['allowOther'], 'allowOther');
      if (title !== undefined && options !== undefined) {
        card = {
          ...base,
          kind: 'multi_choice',
          title,
          options,
          ...(minSelect !== undefined ? { minSelect } : {}),
          ...(maxSelect !== undefined ? { maxSelect } : {}),
          ...(allowOther !== undefined ? { allowOther } : {}),
        };
      }
      break;
    }
    case 'confirm': {
      rejectUnknownKeys(ctx, raw, [...BASE_KEYS, 'confirmLabel', 'cancelLabel', 'tone'], '');
      const confirmLabel = checkText(ctx, raw['confirmLabel'], 'confirmLabel', { max: 24, optional: true });
      const cancelLabel = checkText(ctx, raw['cancelLabel'], 'cancelLabel', { max: 24, optional: true });
      const tone = raw['tone'];
      if (tone !== undefined && tone !== 'default' && tone !== 'danger') {
        addIssue(ctx, 'tone', 'out_of_range', 'tone 只能是 default 或 danger。');
      }
      if (title !== undefined) {
        card = {
          ...base,
          kind: 'confirm',
          title,
          ...(confirmLabel !== undefined ? { confirmLabel } : {}),
          ...(cancelLabel !== undefined ? { cancelLabel } : {}),
          ...(tone === 'default' || tone === 'danger' ? { tone } : {}),
        };
      }
      break;
    }
    case 'mini_form': {
      rejectUnknownKeys(ctx, raw, [...BASE_KEYS, 'fields', 'submitLabel'], '');
      const fields = validateMiniFormFields(ctx, raw['fields'], 'fields');
      const submitLabel = checkText(ctx, raw['submitLabel'], 'submitLabel', { max: 24, optional: true });
      if (title !== undefined && fields !== undefined) {
        card = {
          ...base,
          kind: 'mini_form',
          title,
          fields,
          ...(submitLabel !== undefined ? { submitLabel } : {}),
        };
      }
      break;
    }
    case 'skill_diff_confirm': {
      rejectUnknownKeys(ctx, raw, [...BASE_KEYS, 'nodeId', 'stepLabel', 'reason', 'diff', 'actions', 'defaultAction'], '');
      const nodeId = checkText(ctx, raw['nodeId'], 'nodeId', { max: 128 });
      const stepLabel = checkText(ctx, raw['stepLabel'], 'stepLabel', { max: 80 });
      const reason = checkText(ctx, raw['reason'], 'reason', { max: 300 });
      const diffRaw = raw['diff'];
      let files: SkillDiffFile[] | undefined;
      if (!isPlainObject(diffRaw)) {
        addIssue(ctx, 'diff', 'bad_type', 'diff 必须是对象。');
      } else {
        rejectUnknownKeys(ctx, diffRaw, ['files'], 'diff');
        files = validateSkillDiffFiles(ctx, diffRaw['files'], 'diff.files');
      }
      const actionsRaw = raw['actions'];
      let actions: SkillDiffAction[] | undefined;
      if (!Array.isArray(actionsRaw) || actionsRaw.length === 0) {
        addIssue(ctx, 'actions', 'bad_type', 'actions 必须是非空数组。');
      } else {
        const permitted: SkillDiffAction[] = ['apply_and_rerun', 'apply_only', 'discuss', 'skip'];
        actions = [];
        for (let i = 0; i < actionsRaw.length; i += 1) {
          const action = actionsRaw[i];
          if (typeof action !== 'string' || !permitted.includes(action as SkillDiffAction)) {
            addIssue(ctx, `actions[${i}]`, 'bad_action', '未知的动作。');
            continue;
          }
          if (!actions.includes(action as SkillDiffAction)) actions.push(action as SkillDiffAction);
        }
        for (const required of ['apply_and_rerun', 'apply_only', 'discuss'] as const) {
          if (!actions.includes(required)) {
            addIssue(ctx, 'actions', 'missing', `actions 至少需包含 ${required}。`);
          }
        }
      }
      let defaultAction: SkillDiffAction | undefined;
      if (raw['defaultAction'] !== undefined) {
        const permitted: SkillDiffAction[] = ['apply_and_rerun', 'apply_only', 'discuss', 'skip'];
        if (typeof raw['defaultAction'] !== 'string' || !permitted.includes(raw['defaultAction'] as SkillDiffAction)) {
          addIssue(ctx, 'defaultAction', 'bad_action', '未知的默认动作。');
        } else {
          defaultAction = raw['defaultAction'] as SkillDiffAction;
        }
      }
      if (
        title !== undefined &&
        nodeId !== undefined &&
        stepLabel !== undefined &&
        reason !== undefined &&
        files !== undefined &&
        actions !== undefined
      ) {
        card = {
          ...base,
          kind: 'skill_diff_confirm',
          title,
          nodeId,
          stepLabel,
          reason,
          diff: { files },
          actions,
          ...(defaultAction !== undefined ? { defaultAction } : {}),
        };
      }
      break;
    }
  }

  if (ctx.issues.length > 0 || card === undefined) {
    return { ok: false, recoverable: !ctx.hard, issues: ctx.issues };
  }
  return { ok: true, card };
}

function invalidAnswer(ctx: Ctx): { ok: false; issues: InteractionIssue[] } {
  return { ok: false, issues: ctx.issues };
}

/** 2) 作答校验；`card` 必须是已通过 `validateInteractionCard` 的卡。 */
export function validateInteractionAnswer(
  card: InteractionCardV1,
  raw: unknown,
): InteractionAnswerValidation {
  const ctx = newCtx();
  if (!isPlainObject(raw)) {
    addIssue(ctx, '', 'not_object', '作答必须是一个对象。');
    return invalidAnswer(ctx);
  }
  const answerKind = raw['kind'];
  if (answerKind !== card.kind) {
    addIssue(ctx, 'kind', 'bad_type', '作答类型与卡片类型不一致。');
    return invalidAnswer(ctx);
  }

  let answer: InteractionAnswerV1 | undefined;

  switch (card.kind) {
    case 'single_choice': {
      rejectUnknownKeys(ctx, raw, ['kind', 'optionId', 'other'], '');
      const optionId = raw['optionId'];
      let optionValid = false;
      if (optionId !== undefined) {
        if (typeof optionId !== 'string') {
          addIssue(ctx, 'optionId', 'bad_type', 'optionId 必须是文本。');
        } else if (!card.options.some((option) => option.id === optionId)) {
          addIssue(ctx, 'optionId', 'out_of_range', '所选选项不存在。');
        } else {
          optionValid = true;
        }
      }
      let other: string | undefined;
      if (raw['other'] !== undefined) {
        if (card.allowOther !== true) {
          addIssue(ctx, 'other', 'unknown_key', '该卡片不允许自由补充。');
        } else {
          other = checkText(ctx, raw['other'], 'other', { max: INTERACTION_CARD_MAX_TEXT });
        }
      }
      if (!optionValid && other === undefined) {
        addIssue(ctx, '', 'missing', '请至少选择一个选项或补充说明。');
      }
      if (ctx.issues.length === 0) {
        answer = {
          kind: 'single_choice',
          ...(optionValid && typeof optionId === 'string' ? { optionId } : {}),
          ...(other !== undefined ? { other } : {}),
        };
      }
      break;
    }
    case 'multi_choice': {
      rejectUnknownKeys(ctx, raw, ['kind', 'optionIds', 'other'], '');
      const optionIdsRaw = raw['optionIds'];
      let optionIds: string[] = [];
      if (!Array.isArray(optionIdsRaw)) {
        addIssue(ctx, 'optionIds', 'bad_type', 'optionIds 必须是数组。');
      } else {
        const seen = new Set<string>();
        for (let i = 0; i < optionIdsRaw.length; i += 1) {
          const id = optionIdsRaw[i];
          if (typeof id !== 'string' || !card.options.some((option) => option.id === id)) {
            addIssue(ctx, `optionIds[${i}]`, 'out_of_range', '所选选项不存在。');
            continue;
          }
          if (!seen.has(id)) {
            seen.add(id);
            optionIds.push(id);
          }
        }
        const effectiveMin = card.minSelect ?? 0;
        const effectiveMax = card.maxSelect ?? card.options.length;
        if (optionIds.length < effectiveMin || optionIds.length > effectiveMax) {
          addIssue(ctx, 'optionIds', 'out_of_range', `选择数量需在 ${effectiveMin}..${effectiveMax} 之间。`);
        }
      }
      let other: string | undefined;
      if (raw['other'] !== undefined) {
        if (card.allowOther !== true) {
          addIssue(ctx, 'other', 'unknown_key', '该卡片不允许自由补充。');
        } else {
          other = checkText(ctx, raw['other'], 'other', { max: INTERACTION_CARD_MAX_TEXT });
        }
      }
      if (ctx.issues.length === 0) {
        answer = { kind: 'multi_choice', optionIds, ...(other !== undefined ? { other } : {}) };
      }
      break;
    }
    case 'confirm': {
      rejectUnknownKeys(ctx, raw, ['kind', 'action'], '');
      const action = raw['action'];
      if (action !== 'confirm' && action !== 'cancel') {
        addIssue(ctx, 'action', 'bad_action', 'action 只能是 confirm 或 cancel。');
      } else {
        answer = { kind: 'confirm', action };
      }
      break;
    }
    case 'mini_form': {
      rejectUnknownKeys(ctx, raw, ['kind', 'values'], '');
      const valuesRaw = raw['values'];
      if (!isPlainObject(valuesRaw)) {
        addIssue(ctx, 'values', 'bad_type', 'values 必须是对象。');
        break;
      }
      const allowedIds = new Set(card.fields.map((field) => field.id));
      for (const key of Object.keys(valuesRaw)) {
        if (!allowedIds.has(key)) {
          addIssue(ctx, `values.${key}`, 'unknown_key', '提交了卡片中不存在的字段。');
        }
      }
      const values: Record<string, string | boolean> = {};
      for (const field of card.fields) {
        const value = valuesRaw[field.id];
        const fieldPath = `values.${field.id}`;
        if (value === undefined) {
          if (field.required === true) addIssue(ctx, fieldPath, 'missing', '必填字段未填写。');
          continue;
        }
        if (field.type === 'switch') {
          if (typeof value !== 'boolean') {
            addIssue(ctx, fieldPath, 'bad_type', '开关字段必须是布尔值。');
          } else {
            values[field.id] = value;
          }
          continue;
        }
        if (typeof value !== 'string') {
          addIssue(ctx, fieldPath, 'bad_type', '该字段必须是文本。');
          continue;
        }
        if (field.type === 'select') {
          const allowed = field.options ?? [];
          if (!allowed.some((option) => option.value === value)) {
            addIssue(ctx, fieldPath, 'out_of_range', '所选值不在允许的选项内。');
          } else {
            values[field.id] = value;
          }
          continue;
        }
        const cap = field.maxLength ?? (field.type === 'long_text' ? 2000 : 200);
        if (codePointLength(value) > cap) {
          addIssue(ctx, fieldPath, 'out_of_range', `文本超过该字段上限（${cap} 字符）。`, true);
        } else if (findForbidden(value) !== null) {
          addIssue(ctx, fieldPath, 'forbidden_content', '文本包含不允许的内容。', true);
        } else {
          values[field.id] = value;
        }
      }
      if (ctx.issues.length === 0) {
        answer = { kind: 'mini_form', values };
      }
      break;
    }
    case 'skill_diff_confirm': {
      rejectUnknownKeys(ctx, raw, ['kind', 'action', 'note'], '');
      const action = raw['action'];
      const permitted = new Set<string>([...card.actions, 'skip']);
      if (typeof action !== 'string' || !permitted.has(action)) {
        addIssue(ctx, 'action', 'bad_action', '该动作不在卡片允许的动作内。');
      }
      let note: string | undefined;
      if (raw['note'] !== undefined) {
        note = checkText(ctx, raw['note'], 'note', { max: INTERACTION_CARD_MAX_TEXT, optional: true });
      }
      if (ctx.issues.length === 0 && typeof action === 'string') {
        answer = {
          kind: 'skill_diff_confirm',
          action: action as SkillDiffAction,
          ...(note !== undefined ? { note } : {}),
        };
      }
      break;
    }
  }

  if (ctx.issues.length > 0 || answer === undefined) {
    return invalidAnswer(ctx);
  }
  return { ok: true, answer, summary: summarizeInteractionAnswer(card, answer) };
}

function truncateSummary(text: string): string {
  const chars = [...text];
  if (chars.length <= 200) return text;
  return `${chars.slice(0, 199).join('')}…`;
}

/** 3) 纯函数生成确定性中文摘要（≤200 字符，用于归档态与续跑注入文本）。 */
export function summarizeInteractionAnswer(card: InteractionCardV1, answer: InteractionAnswerV1): string {
  let summary = '';
  switch (answer.kind) {
    case 'single_choice': {
      const singleCard = card as SingleChoiceCardV1;
      const label =
        answer.optionId !== undefined ? singleCard.options.find((o) => o.id === answer.optionId)?.label : undefined;
      const parts: string[] = [];
      if (label !== undefined) parts.push(`已选择：${label}`);
      if (answer.other !== undefined) parts.push(`补充：${answer.other}`);
      summary = parts.join('；');
      break;
    }
    case 'multi_choice': {
      const multiCard = card as MultiChoiceCardV1;
      const labels = answer.optionIds
        .map((id) => multiCard.options.find((option) => option.id === id)?.label)
        .filter((label): label is string => label !== undefined);
      const parts: string[] = [];
      if (labels.length > 0) parts.push(`已选择：${labels.join('、')}`);
      if (answer.other !== undefined) parts.push(`补充：${answer.other}`);
      summary = parts.join('；');
      break;
    }
    case 'confirm':
      summary = answer.action === 'confirm' ? '已确认' : '已取消';
      break;
    case 'mini_form': {
      const formCard = card as MiniFormCardV1;
      const parts: string[] = [];
      for (const field of formCard.fields) {
        const value = answer.values[field.id];
        if (value === undefined) continue;
        let rendered: string;
        if (typeof value === 'boolean') rendered = value ? '是' : '否';
        else if (field.type === 'select') rendered = field.options?.find((o) => o.value === value)?.label ?? value;
        else rendered = value;
        parts.push(`${field.label}=${rendered}`);
      }
      summary = parts.length > 0 ? `已填写：${parts.join('；')}` : '已提交表单';
      break;
    }
    case 'skill_diff_confirm': {
      const actionLabel: Record<SkillDiffAction, string> = {
        apply_and_rerun: '已选择：应用修改并单步重跑',
        apply_only: '已选择：仅应用修改',
        discuss: '已选择：继续讨论',
        skip: '已跳过',
      };
      summary = actionLabel[answer.action];
      if (answer.note !== undefined) summary = `${summary}；备注：${answer.note}`;
      break;
    }
  }
  return truncateSummary(summary);
}

/** 4) 供模型工具调用与测试的容错 JSON 解析：剥 code fence、截首尾空白；失败回固定中文提示。 */
export function parseInteractionCardCandidate(textOrObject: unknown): unknown {
  if (isPlainObject(textOrObject) || Array.isArray(textOrObject)) {
    return textOrObject;
  }
  if (typeof textOrObject !== 'string') {
    return INTERACTION_CARD_PARSE_ERROR;
  }
  let text = textOrObject.trim();
  const fenceMatch = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/.exec(text);
  if (fenceMatch !== null && fenceMatch[1] !== undefined) {
    text = fenceMatch[1].trim();
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return INTERACTION_CARD_PARSE_ERROR;
  }
}
