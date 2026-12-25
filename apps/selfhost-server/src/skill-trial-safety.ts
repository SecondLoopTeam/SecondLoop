import {
  SKILL_EVOLVE_TOOL_NAME,
  type SkillVariantPackage,
  type StepNode,
} from '@secondloop/core';
import { parseSkillManifest } from '@secondloop/skill-runner';
import {
  buildSkillVariantOverride,
  detectOutputContractChanges,
} from './skill-evolve-guard.js';

/**
 * Issue #110 A3: fail-closed safety boundary for controlled Skill version trials.
 *
 * A controlled trial (`shadow` or `nextN`) may only run a candidate that cannot reach the
 * network, spawn processes, touch browser/MCP capabilities or move the step's output data
 * contract. Every check is a pure function of the step node and candidate package: zero
 * side effects, no database access, and any unverifiable input answers `eligible: false`
 * with human-readable Chinese reasons.
 */

/** Tools a trial candidate is always allowed to call (sandbox-local read/write helpers). */
export const TRIAL_SAFE_LOCAL_TOOLS = [
  'read_file',
  'write_file',
  'copy_file',
  'check_control',
] as const;

const SAFE_LOCAL_TOOL_SET = new Set<string>(TRIAL_SAFE_LOCAL_TOOLS);
const SCRIPT_TOOL = SKILL_EVOLVE_TOOL_NAME;

/** Explicit deny-list names (anything not in the safe set is denied anyway, this gives clearer reasons). */
const NAMED_DANGEROUS_TOOLS = new Set([
  'request_human_login',
  'request_sensitive_action',
  'generate_image',
]);

interface ScriptForbiddenPattern {
  readonly label: string;
  readonly pattern: RegExp;
}

/**
 * Static primitives that let a Node companion script escape the local sandbox: outbound
 * network clients, process spawning, module/system eval and host reachability modules.
 */
export const TRIAL_SCRIPT_FORBIDDEN_PATTERNS: readonly ScriptForbiddenPattern[] = [
  { label: 'fetch', pattern: /\bfetch\b/u },
  { label: 'http://', pattern: /http:\/\//iu },
  { label: 'https://', pattern: /https:\/\//iu },
  { label: 'ws://', pattern: /ws:\/\//iu },
  { label: 'wss://', pattern: /wss:\/\//iu },
  {
    label: '危险内置模块',
    pattern:
      /['"`](?:node:)?(?:http|https|http2|net|tls|dgram|dns(?:\/promises)?|vm|worker_threads|child_process|undici)['"`]/u,
  },
  { label: 'exec(', pattern: /\bexec\s*\(/u },
  { label: 'execFile(', pattern: /\b(?:execFile|execSync|execFileSync|spawnSync)\s*\(/u },
  { label: 'spawn(', pattern: /\bspawn\s*\(/u },
  { label: 'process.binding', pattern: /process\.(?:binding|dlopen)\b/u },
  { label: 'WebSocket', pattern: /\bWebSocket\b/u },
  { label: 'curl', pattern: /\bcurl\b/iu },
  { label: 'wget', pattern: /\bwget\b/iu },
  { label: 'eval(', pattern: /\beval\s*\(/u },
  { label: 'Function(', pattern: /\bFunction\s*\(/u },
  { label: 'import(', pattern: /\bimport\s*\(/u },
];

export interface TrialSafetyResult {
  eligible: boolean;
  reasons: string[];
}

function buildOverrideOrNull(
  node: StepNode,
  variant: SkillVariantPackage,
) {
  if (node.skillRef === undefined) return null;
  return buildSkillVariantOverride(node, variant);
}

function parseDeclaredOutputs(markdown: string): ReturnType<typeof parseSkillManifest>['frontmatter']['outputs'] {
  const parsed = parseSkillManifest(markdown, 'candidate/SKILL.md');
  return parsed.frontmatter.outputs;
}

/**
 * Evaluate whether `variant` may run as a controlled trial against `node`.
 *
 * Rejects (fail-closed): non-skill steps, MCP mounts/tools, browser profile bindings,
 * browser/human/sensitive/image/unknown tools, missing or empty `allowedTools`, scripts
 * containing outbound network/process/eval primitives, and any change to the output port
 * contract compared with the live step / baseline markdown.
 */
export function evaluateTrialSafety(
  node: StepNode,
  variant: SkillVariantPackage,
): TrialSafetyResult {
  const reasons: string[] = [];

  if (node.kind !== 'skill') {
    reasons.push(`仅允许 kind='skill' 的步骤受控试跑（当前为 ${String(node.kind)}）`);
  }
  if (node.skillRef === undefined) {
    reasons.push('步骤没有 skillRef 绑定，无法生成候选覆盖包，禁止受控试跑');
  }

  const rawNode = node as unknown as Record<string, unknown>;
  if (rawNode['mcp'] !== undefined && rawNode['mcp'] !== null) {
    reasons.push('步骤绑定了确定性 mcp 调用，禁止受控试跑');
  }
  if (Array.isArray(node.mcpServers) && node.mcpServers.length > 0) {
    reasons.push('步骤挂载了 mcpServers 外部 MCP 服务，禁止受控试跑');
  }

  const config = node.config ?? {};
  const browserProfileKey =
    typeof config['browserProfileKey'] === 'string'
      ? config['browserProfileKey'].trim()
      : typeof rawNode['browserProfileKey'] === 'string'
        ? (rawNode['browserProfileKey'] as string).trim()
        : '';
  if (browserProfileKey !== '') {
    reasons.push(`步骤绑定了浏览器账号 browserProfileKey=${browserProfileKey}，禁止受控试跑`);
  }

  // Scripts are scanned unconditionally: a candidate script that can reach the network or
  // spawn a process is unsafe even when `run_skill_script` was not explicitly allow-listed.
  const scripts = variant.scripts ?? {};
  let scriptsSafe = true;
  for (const [name, source] of Object.entries(scripts)) {
    if (typeof source !== 'string') {
      scriptsSafe = false;
      reasons.push(`脚本 ${name} 内容不是字符串，无法完成静态安全扫描`);
      continue;
    }
    for (const { label, pattern } of TRIAL_SCRIPT_FORBIDDEN_PATTERNS) {
      if (pattern.test(source)) {
        scriptsSafe = false;
        reasons.push(`脚本 ${name} 命中禁止原语 ${label}，超出本地沙箱边界`);
      }
    }
  }

  let manifest: ReturnType<typeof parseSkillManifest> | null = null;
  try {
    manifest = parseSkillManifest(variant.skillMarkdown, 'candidate/SKILL.md');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    reasons.push(`候选 SKILL.md frontmatter 解析失败：${message}`);
  }

  if (manifest !== null) {
    const allowedTools = manifest.frontmatter.allowedTools;
    if (allowedTools.length === 0) {
      reasons.push('allowedTools 为空（不受限工具集），不能通过受控试跑白名单');
    }
    for (const tool of allowedTools) {
      if (SAFE_LOCAL_TOOL_SET.has(tool)) continue;
      if (tool === SCRIPT_TOOL) {
        if (!scriptsSafe) {
          reasons.push(`工具 ${tool} 依赖的脚本未通过静态安全扫描`);
        }
        continue;
      }
      if (tool.startsWith('browser_')) {
        reasons.push(`工具 ${tool} 属于浏览器能力，禁止受控试跑`);
        continue;
      }
      if (tool.startsWith('mcp__')) {
        reasons.push(`工具 ${tool} 属于外部 MCP 工具，禁止受控试跑`);
        continue;
      }
      if (NAMED_DANGEROUS_TOOLS.has(tool)) {
        reasons.push(`工具 ${tool} 超出受控试跑安全边界`);
        continue;
      }
      reasons.push(`未知工具 ${tool} 不在受控试跑白名单内`);
    }
  }

  // Output contract: compare both the concrete variant override ports and any outputs a
  // candidate declares in SKILL.md frontmatter against the step/baseline declaration.
  const runtimeOutputs = node.outputs;
  const baselineVariant = node.skillRef?.variant;
  let baselineDeclared: ReturnType<typeof parseSkillManifest>['frontmatter']['outputs'] | undefined;
  if (baselineVariant !== undefined) {
    try {
      const declared = parseDeclaredOutputs(baselineVariant.skillMarkdown);
      if (declared.length > 0) baselineDeclared = declared;
    } catch {
      baselineDeclared = undefined;
    }
  }
  const override = buildOverrideOrNull(node, variant);
  const fallbackOutputs = override?.outputs ?? node.outputs;
  const proposedDeclared =
    manifest !== null && manifest.frontmatter.outputs.length > 0
      ? manifest.frontmatter.outputs
      : undefined;
  const contractChanges = [
    ...detectOutputContractChanges(runtimeOutputs, fallbackOutputs),
    ...detectOutputContractChanges(
      baselineDeclared ?? runtimeOutputs,
      proposedDeclared ?? fallbackOutputs,
    ),
  ];
  if (contractChanges.length > 0) {
    const detail = contractChanges
      .map((change) => `${change.slot}.${change.field}：${change.before || '无'} → ${change.after || '无'}`)
      .join('；');
    reasons.push(`候选改变了输出端口契约：${detail}`);
  }

  return { eligible: reasons.length === 0, reasons };
}
