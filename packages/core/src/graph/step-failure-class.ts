/**
 * Issue #95 WP0: 步骤失败的「归因分类」单一真源（纯函数）。
 *
 * 该分类器把一次失败尝试的证据（报错原文 / 容器日志尾部 / 沙箱状态 / run insight 的
 * signals）归为三类，供：
 * - `GET /runs/:runId` 运行视图派生每个失败步骤节点的 `failureClass`（只读，不写库）；
 * - 步骤失败「按本次报错 AI 诊断并修复」入口先分流——`external` 直接提示外部故障 + 重试，
 *   绝不进入会改技能草稿的诊断/修复链路；
 * - 二期与轨道 1 的失败归因共用同一判断口径（`externalNoise` 单源）。
 *
 * 纯逻辑：无时钟、无 IO、无模型、无 Node builtin / 外部包（core-purity 强制），因此表驱动
 * 单测可复现每一类真实报错样本。
 */

import type { SkillRunSignals } from '../contracts/skill-evolution.js';
import type { SandboxResultStatus } from '../contracts/graph.js';

export type StepFailureClass = 'skill' | 'external' | 'unknown';

export interface StepFailureEvidence {
  /** 本次尝试的最终结局（与 `SkillRunOutcome` 对齐）。 */
  outcome: 'failed' | 'timed_out' | 'aborted' | 'succeeded' | 'stalled_resumed' | 'takeover_resumed';
  /** `node_failed` payload.error / `RunNodeView.error` 的报错原文。 */
  errorText?: string;
  /** `sandbox_results.logs` 的尾部。 */
  logsTail?: string;
  /** `sandbox_results.status`。 */
  sandboxStatus?: SandboxResultStatus;
  /** `skill_run_insights.signals`（轨道 1 合并后的失败归因 / 外部噪声）。 */
  signals?: Partial<SkillRunSignals>;
}

/**
 * 内部/技能侧失败的特征（技能规范 frontmatter 解析失败、脚本语法/运行时错误、选择器/工具参数
 * 错误、输出字段契约不符）。命中即判 `skill`——这些正是「按报错调技能」应当处理的失败。
 */
const SKILL_MARKERS: readonly RegExp[] = [
  /frontmatter/i,
  /unexpected indentation/i,
  /unexpected content after quoted string/i,
  /yaml (?:parse|syntax)/i,
  /skill\.md[^\n]*(?:解析|parse|invalid|invalid)/i,
  /skill-manifest/i,
  /manifest[^\n]*(?:parse|invalid)/i,
  /script[^\n]*(?:error|fail|timeout|syntax)/i,
  /脚本[^\n]*(?:错误|失败|超时|语法)/i,
  /node --check/i,
  /syntaxerror|referenceerror|typeerror|unexpected token|unexpected end of input/i,
  /selector|选择器/i,
  /tool[^\n]*argument|参数[^\n]*(?:错误|非法|无效)/i,
  /output[^\n]*(?:field|schema|format)|输出[^\n]*(?:字段|格式)/i,
  /requiredfields|required fields/i,
];

/**
 * 外部/平台侧失败的特征（网络、限流、鉴权墙、模型不可用、容器内存不足/崩溃、镜像/结果缺失、
 * 被信号杀死、回调异常）。命中即判 `external`——这些不应改写技能草稿，只提示重试。
 */
const EXTERNAL_MARKERS: readonly RegExp[] = [
  /\bnetwork\b|ネット|网络|连接|dns|enotfound|econnrefused|econnreset|etimedout|socket hang up/i,
  // P1-2: require transport context before "timeout", so a bare "超时" (e.g. 工具调用超时) is not
  // misclassified as external. Container/runtime timeouts are covered by `sandboxStatus`.
  /(?:request|connection|read|network|api|http|接口|网络|连接|服务|请求)[^\n]{0,12}(?:time(?:d)?[ -]?out|超时)|请求超时|响应超时/i,
  // P1-2: require HTTP/status-code context before a 4xx/5xx token. A bare "500"/"401" in a
  // count/label must NOT match, otherwise a real skill error ("提取到 500 条记录，输出不符合契约")
  // would hide the diagnosis entrance.
  /(?:status(?:\s*code)?|http|返回|响应|响应码|状态码|server error|返回码)[^\n]{0,12}(?:4\d{2}|5\d{2})/i,
  /login wall|auth wall|登录墙|验证码|captcha|未登录|登录失败/i,
  /model not found|模型不可用|model unavailable|api[ _-]?key|apikey|quota|配额|rate limit|too many requests/i,
  /context length|上下文超长|maximum context|context window/i,
  /oom|out of memory|oom_killed|oomkilled|memory limit|内存不足|超出内存/i,
  /target crashed|container crashed|容器崩溃|进程崩溃/i,
  /no result json|missing result|结果(?:缺失|为空)|image not found|pull access denied|failed to pull|镜像[^\n]*(?:失败|缺失)|拉取[^\n]*失败/i,
  /sigkill|sigterm|exit (?:code|status) 137|killed by signal/i,
  /callback[^\n]*(?:error|exception|fail)|回调[^\n]*(?:异常|失败)/i,
];

function haystack(evidence: StepFailureEvidence): string {
  return `${evidence.errorText ?? ''}\n${evidence.logsTail ?? ''}`;
}

function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * 对一次失败尝试做确定性归因。
 *
 * 判定顺序（避免两套口径打架）：
 * 1. 显式技能侧特征（尤其 `SKILL.md` frontmatter 解析失败）→ `skill`：这些字面量是确定性的。
 * 2. 显式外部侧特征 → `external`。
 * 3. 轨道 1 记录的 `signals.externalNoise`（且没有内部脚本/工具错误）→ `external`。
 * 4. 轨道 1 记录的脚本错误/致命工具错误 → `skill`。
 * 5. 沙箱状态 `timed_out` 且无技能侧特征 → `external`（容器/网络超时）。
 * 6. 其余 → `unknown`（UI 允许进入诊断，服务端仍以本分类器为准）。
 */
export function classifyStepFailure(evidence: StepFailureEvidence): StepFailureClass {
  const text = haystack(evidence);
  const signals = evidence.signals;

  if (matchesAny(SKILL_MARKERS, text)) return 'skill';
  if (matchesAny(EXTERNAL_MARKERS, text)) return 'external';

  if (signals !== undefined) {
    if (signals.externalNoise === true && signals.hasScriptErrorOrTimeout !== true && signals.fatalToolError !== true) {
      return 'external';
    }
    if (signals.hasScriptErrorOrTimeout === true || signals.fatalToolError === true) {
      return 'skill';
    }
  }

  if (evidence.sandboxStatus === 'timed_out') return 'external';

  return 'unknown';
}
