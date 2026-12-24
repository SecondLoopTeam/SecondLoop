import { sanitizeAuthWallEvidence, type AuthWallEvidence } from '@secondloop/core';

/**
 * Issue #112 UI: whitelist-only Chinese formatter for the sanitised auth-wall evidence.
 *
 * It never calls `JSON.stringify` on the evidence object and never reads raw page text, input
 * values, URLs or arbitrary keys. Only closed enums / scalar ratios from the contract are mapped
 * to fixed Chinese labels, so even a hand-edited payload cannot leak sensitive content into
 * the login drawer.
 */

export interface AuthWallEvidenceRow {
  key: string;
  label: string;
  value: string;
  alert?: boolean;
}

export interface AuthWallEvidenceView {
  rows: AuthWallEvidenceRow[];
  alert: boolean;
}

const KIND_ZH: Record<string, string> = {
  login_wall: '整页登录墙',
  login_modal: '登录浮层',
  captcha: '验证码/人机验证',
  qr: '扫码登录',
  slider: '滑动验证',
};

const CONFIDENCE_ZH: Record<string, string> = {
  high: '高置信',
  medium: '中置信',
  low: '低置信',
};

const DETECTOR_ZH: Record<string, string> = {
  rules: '规则判定',
  'rules+lazy': '规则判定（动作受阻后复核）',
  'rules+vision': '规则 + 视觉复核',
};

const TRIGGER_ZH: Record<string, string> = {
  obscured_action: '点击目标被遮挡',
  obscured: '点击目标被遮挡',
  repeated_action_failure: '同一页面连续动作失败',
  extract_empty: '页面抽取为空',
  auth_copy: '出现「请先登录」等受限文案',
  obscured_snapshot: '页面可交互元素大面积被遮挡',
  obscured_interactive: '可交互元素被遮挡',
  action_failure: '动作失败',
  deferred: '延迟观察',
  lazy: '动作受阻诊断',
};

const DISMISS_OUTCOME_ZH: Record<string, string> = {
  dismissed: '已安全关闭',
  still_present: '关闭后仍存在',
  blocked: '已阻止关闭',
  unchanged: '关闭后无变化',
  failed: '关闭失败',
  timeout: '复核超时',
  skipped: '未执行关闭',
  unknown: '关闭结果未知',
  not_attempted: '未尝试关闭',
};

const DISMISS_REASON_ZH: Record<string, string> = {
  unsafe_real_wall: '真实登录墙，禁止自动关闭',
  no_same_layer_control: '未找到同层安全关闭控件',
  no_control: '未找到可安全点击的同层关闭控件',
  not_allowed: '安全门禁拒绝自动关闭',
  same_layer_failed: '关闭控件不在同一浮层',
  already_attempted: '本会话已尝试关闭，未重复点击',
  click_failed: '自动关闭点击失败',
  snapshot_failed: '关闭后复核快照失败',
  still_present: '关闭后遮挡仍存在',
  reappeared: '关闭后再次出现',
  changed_kind: '关闭后变为其他拦截类型',
  settle_timeout: '关闭后轮询复核超时',
  covered: '遮挡比例仍高',
  hidden: '浮层未可见',
  multiple_candidates: '存在多个候选浮层',
  confidence_low: '置信度不足',
  uncapped: '自动关闭次数已达上限',
  capped: '自动关闭次数已达上限',
  unsupported: '暂不支持自动关闭',
  other: '自动关闭未生效',
};

const DISMISS_ALERT_REASONS = new Set([
  'unsafe_real_wall',
  'no_same_layer_control',
  'same_layer_failed',
  'click_failed',
  'snapshot_failed',
  'still_present',
  'reappeared',
  'changed_kind',
  'settle_timeout',
  'no_control',
  'not_allowed',
  'capped',
  'uncapped',
  'multiple_candidates',
  'confidence_low',
]);

const CLICK_MODE_ZH: Record<string, string> = {
  selector: '按控件点击',
  coordinate: '按坐标点击',
  keyboard: '键盘触发',
  js: '脚本点击',
  auto: '自动选择',
  none: '未点击',
};

const VISION_STATE_ZH: Record<string, string> = {
  skipped: '已跳过',
  requested: '复核中',
  done: '已完成',
  error: '复核失败',
  unsupported: '模型不支持识图',
  budget: '已超出复核预算',
};

const VISION_VERDICT_ZH: Record<string, string> = {
  wall: '确有阻断',
  auth_wall: '确有阻断',
  login_wall: '确有阻断',
  yes: '确有阻断',
  no_wall: '未见阻断',
  no_auth_wall: '未见阻断',
  no: '未见阻断',
  uncertain: '无法确定',
};

const VISION_ERROR_ZH: Record<string, string> = {
  timeout: '超时',
  model_error: '模型调用失败',
  parse_error: '回答格式无效',
  unsupported: '不支持图片输入',
  budget: '已超出预算',
  other: '其他错误',
};

const VISION_BLOCKING_VERDICTS = new Set(['wall', 'auth_wall', 'login_wall', 'yes']);

const SENSITIVE_TOKEN_RE =
  /(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|apikey|cookie|authorization|auth|bearer|session(?:id)?|otp|credential|e-?mail|phone|mobile|密码|密钥|令牌|验证码|凭证)/i;

/** Strict hex fingerprint; anything else (prose, URL, forged token) is dropped. */
function safeHashToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!/^[a-fA-F0-9]{16,128}$/.test(trimmed)) return undefined;
  if (SENSITIVE_TOKEN_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Contract-style model id whitelist, repeated defensively at the UI boundary. */
function safeModelId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length < 2 || trimmed.length > 64) return undefined;
  const prose = new Set([
    'please',
    'the',
    'this',
    'that',
    'your',
    'you',
    'to',
    'in',
    'on',
    'of',
    'for',
    'with',
    'from',
    'and',
    'or',
    'is',
    'are',
    'be',
    'my',
    'me',
    'log',
    'sign',
    'account',
    'private',
    'page',
  ]);
  if (/[._:-]/.test(trimmed)) {
    if (!/^[a-z0-9]+(?:[._:-][a-z0-9]+)+$/.test(trimmed)) return undefined;
    if (trimmed.split(/[._:-]/).some((segment) => prose.has(segment))) return undefined;
  } else if (!/^[a-z]{1,3}\d{1,3}$/.test(trimmed)) {
    return undefined;
  }
  if (SENSITIVE_TOKEN_RE.test(trimmed)) return undefined;
  return trimmed;
}

function percent(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const clamped = Math.max(0, Math.min(1, value));
  return `${Math.round(clamped * 100)}%`;
}

function enumLabel(map: Record<string, string>, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return map[value.trim()] ?? undefined;
}

export function formatAuthWallKind(kind: unknown): string | undefined {
  return enumLabel(KIND_ZH, kind);
}

export function formatAuthWallEvidence(
  evidence: AuthWallEvidence | null | undefined,
): AuthWallEvidenceView | null {
  if (evidence === null || evidence === undefined || typeof evidence !== 'object') return null;
  // P1-5: never trust a hand-edited payload; run the core whitelist sanitizer first so dirty
  // modelId/screenshotHash/prose/credentials are dropped before any DOM mapping.
  const sanitized = sanitizeAuthWallEvidence(evidence as unknown);
  if (sanitized === undefined) return null;
  const rows: AuthWallEvidenceRow[] = [];
  let alert = false;

  const kind = enumLabel(KIND_ZH, sanitized.kind) ?? '未知拦截';
  const confidence = enumLabel(CONFIDENCE_ZH, sanitized.confidence);
  rows.push({
    key: 'kind',
    label: '拦截类型',
    value: confidence === undefined ? kind : `${kind}（${confidence}）`,
  });

  const detector = enumLabel(DETECTOR_ZH, sanitized.detector) ?? '规则判定';
  rows.push({ key: 'detector', label: '判定来源', value: detector });

  const candidate = sanitized.candidate;
  if (candidate !== undefined && candidate !== null && typeof candidate === 'object') {
    const coverageParts: string[] = [];
    const viewport = percent(candidate.viewportRatio);
    if (viewport !== undefined) coverageParts.push(`占视口 ${viewport}`);
    const covered = percent(candidate.coveredRatio);
    if (covered !== undefined) coverageParts.push(`被遮挡 ${covered}`);
    const controls: string[] = [];
    if (candidate.hasVisiblePassword === true) controls.push('密码输入');
    if (candidate.hasVisibleQr === true) controls.push('扫码');
    if (candidate.hasVisibleSso === true) controls.push('单点登录');
    if (candidate.hasVisibleAuthControl === true) controls.push('可见认证控件');
    if (coverageParts.length > 0 || controls.length > 0) {
      const controlText =
        controls.length === 0
          ? candidate.hasVisibleAuthControl === false
            ? '未见认证控件'
            : undefined
          : controls.join('、');
      rows.push({
        key: 'coverage',
        label: '遮挡覆盖',
        value: [coverageParts.join('，'), controlText].filter(Boolean).join('；'),
      });
    }
  }

  const lazy = sanitized.lazy;
  if (lazy !== undefined && lazy !== null && typeof lazy === 'object') {
    const triggerParts: string[] = [];
    if (Array.isArray(lazy.triggers)) {
      for (const trigger of lazy.triggers) {
        const label = enumLabel(TRIGGER_ZH, trigger);
        if (label !== undefined && !triggerParts.includes(label)) triggerParts.push(label);
      }
    }
    if (typeof lazy.actionFailures === 'number' && Number.isFinite(lazy.actionFailures)) {
      triggerParts.push(`连续失败 ${Math.max(0, Math.round(lazy.actionFailures))} 次`);
    }
    if (lazy.extractEmpty === true && !triggerParts.some((part) => part.includes('抽取为空'))) {
      triggerParts.push('页面抽取为空');
    }
    if (
      lazy.authCopyMatched === true &&
      !triggerParts.some((part) => part.includes('受限文案'))
    ) {
      triggerParts.push('出现登录受限文案');
    }
    const ratio = percent(lazy.obscuredInteractiveRatio);
    if (ratio !== undefined) triggerParts.push(`可交互遮挡 ${ratio}`);
    if (triggerParts.length === 0 && lazy.deferred === true) {
      triggerParts.push('非强墙延迟观察');
    }
    if (triggerParts.length > 0) {
      rows.push({
        key: 'lazy',
        label: '受阻触发',
        value: triggerParts.slice(0, 4).join('；'),
      });
    }
  }

  const dismiss = sanitized.dismiss;
  if (dismiss !== undefined && dismiss !== null && typeof dismiss === 'object') {
    const outcome = enumLabel(DISMISS_OUTCOME_ZH, dismiss.outcome) ?? '状态未知';
    const reason = enumLabel(DISMISS_REASON_ZH, dismiss.reasonCode);
    const mode = enumLabel(CLICK_MODE_ZH, dismiss.clickMode);
    const parts = [outcome];
    if (reason !== undefined) parts.push(reason);
    if (mode !== undefined && dismiss.clicked === true) parts.push(mode);
    if (typeof dismiss.attempts === 'number' && dismiss.attempts > 0) {
      parts.push(`尝试 ${Math.min(9, Math.round(dismiss.attempts))} 次`);
    }
    const reasonCode = typeof dismiss.reasonCode === 'string' ? dismiss.reasonCode : undefined;
    const rowAlert = reasonCode !== undefined && DISMISS_ALERT_REASONS.has(reasonCode);
    if (rowAlert) alert = true;
    rows.push({
      key: 'dismiss',
      label: '安全关闭',
      value: parts.join('；'),
      ...(rowAlert ? { alert: true } : {}),
    });
  }

  const vision = sanitized.vision;
  if (vision !== undefined && vision !== null && typeof vision === 'object') {
    const state = enumLabel(VISION_STATE_ZH, vision.state) ?? '状态未知';
    const verdict = enumLabel(VISION_VERDICT_ZH, vision.verdict);
    const parts = [state];
    if (verdict !== undefined) parts.push(`判定：${verdict}`);
    if (typeof vision.confidence === 'number' && Number.isFinite(vision.confidence)) {
      const confidenceLabel =
        vision.confidence >= 0.85 ? '高' : vision.confidence >= 0.45 ? '中' : '低';
      parts.push(`置信度：${confidenceLabel}`);
    }
    const modelId = safeModelId(vision.modelId);
    if (modelId !== undefined) parts.push(`模型 ${modelId}`);
    const hash = safeHashToken(vision.screenshotHash);
    if (hash !== undefined) parts.push(`截图指纹 ${hash}`);
    const error = enumLabel(VISION_ERROR_ZH, vision.errorKind);
    if (error !== undefined) parts.push(`原因：${error}`);
    const verdictKey = typeof vision.verdict === 'string' ? vision.verdict.trim() : '';
    const rowAlert = VISION_BLOCKING_VERDICTS.has(verdictKey) && vision.state === 'done';
    if (rowAlert) alert = true;
    rows.push({
      key: 'vision',
      label: '视觉复核',
      value: parts.join('；'),
      ...(rowAlert ? { alert: true } : {}),
    });
  }

  return { rows: rows.slice(0, 6), alert };
}

export function formatAuthWallEvidenceRows(
  evidence: AuthWallEvidence | null | undefined,
): AuthWallEvidenceRow[] | null {
  return formatAuthWallEvidence(evidence)?.rows ?? null;
}
