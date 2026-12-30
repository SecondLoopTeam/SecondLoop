import type { DesktopSystemInfo } from '@secondloop/core';

export interface DiagnosticsStartupStateLike {
  phase?: string;
  ready?: boolean;
  port?: number;
  host?: string;
  controlPlaneUrl?: string;
  dataDir?: string;
  error?: string;
  updatedAt?: string;
}

export interface BuildDiagnosticsInput {
  systemInfo: DesktopSystemInfo;
  startup?: DiagnosticsStartupStateLike | null;
  recentLogs?: readonly string[];
  extraText?: string;
  /** Limits included log lines (default 50, newest kept). */
  maxLogLines?: number;
  generatedAt?: string;
}

export interface RedactDiagnosticsOptions {
  userDataDir?: string;
  /** Replaces user home prefixes (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`). */
  homeDir?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function replaceAllLiteral(input: string, needle: string, replacement: string): string {
  if (needle === '') return input;
  return input.split(needle).join(replacement);
}

/**
 * Redact secrets and absolute user paths from free-form diagnostic text.
 * Deliberately conservative: tokens/credentials and user-home paths never leave the machine.
 */
export function redactDiagnosticsText(
  input: string,
  options: RedactDiagnosticsOptions = {},
): string {
  let text = input;

  if (options.userDataDir !== undefined && options.userDataDir.trim() !== '') {
    const dir = options.userDataDir;
    text = replaceAllLiteral(text, dir, '<userData>');
    text = replaceAllLiteral(text, dir.replace(/\\/gu, '/'), '<userData>');
    text = replaceAllLiteral(text, dir.replace(/\//gu, '\\'), '<userData>');
  }
  if (options.homeDir !== undefined && options.homeDir.trim() !== '') {
    text = replaceAllLiteral(text, options.homeDir, '<home>');
    text = replaceAllLiteral(text, options.homeDir.replace(/\\/gu, '/'), '<home>');
    text = replaceAllLiteral(text, options.homeDir.replace(/\//gu, '\\'), '<home>');
  }

  // Authorization headers (keep the scheme, redact the credential).
  text = text.replace(/(\bauthorization\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/giu, '$1Bearer [redacted]');
  // Standalone bearer tokens.
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/giu, '$1[redacted]');
  // key=value / key: value secrets.
  text = text.replace(
    /\b(token|secret|password|passwd|api[_-]?key|cookie|credential|signingSecret)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
    '$1$2[redacted]',
  );
  // JSON-ish secret fields.
  text = text.replace(
    /("(?:token|secret|password|apiKey|api_key|authorization|cookie|credential)"\s*:\s*)"[^"]*"/giu,
    '$1"[redacted]"',
  );
  // User home prefixes in absolute paths.
  text = text.replace(/(\/Users\/)[^/\s"'<>]+/gu, '$1<user>');
  text = text.replace(/(\/home\/)[^/\s"'<>]+/gu, '$1<user>');
  text = text.replace(/([A-Za-z]:\\Users\\)[^\\\s"'<>]+/gu, '$1<user>');
  // URL credentials (https://user:pass@host).
  text = text.replace(/(https?:\/\/)[^/\s@:]+:[^/\s@]+@/giu, '$1[redacted]@');

  return text;
}

function sanitizeLine(
  value: string,
  options: RedactDiagnosticsOptions,
  maxLength = 2000,
): string {
  const trimmed = value.replace(/\r?\n/gu, ' ').trim();
  const redacted = redactDiagnosticsText(trimmed, options);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted;
}

/** Build the plain-text diagnostics payload copied to the clipboard. */
export function buildDiagnosticsText(input: BuildDiagnosticsInput): string {
  const { systemInfo } = input;
  const redactOptions: RedactDiagnosticsOptions = {
    userDataDir: systemInfo.userDataDir,
  };
  const maxLogs = Math.max(0, Math.min(input.maxLogLines ?? 50, 500));
  const logs = (input.recentLogs ?? []).slice(-maxLogs);
  const startup = input.startup ?? null;
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  const lines: string[] = [
    'SecondLoop 桌面诊断信息',
    `生成时间: ${generatedAt}`,
    '',
    `应用版本: ${systemInfo.appVersion}`,
    `Electron: ${systemInfo.electronVersion}`,
    `Node: ${systemInfo.nodeVersion}`,
    `系统: ${systemInfo.osLabel} (${systemInfo.platform}/${systemInfo.arch})`,
    `运行形态: ${systemInfo.isPackaged ? '安装包' : '开发态'}`,
    '用户数据目录: <userData>',
    `控制平面地址: ${sanitizeLine(systemInfo.controlPlaneUrl || '（尚未就绪）', redactOptions)}`,
    '',
    '启动状态:',
    `  phase: ${startup?.phase ?? 'unknown'}`,
    `  ready: ${String(startup?.ready ?? false)}`,
  ];

  if (startup?.port !== undefined) lines.push(`  port: ${String(startup.port)}`);
  if (startup?.host !== undefined) lines.push(`  host: ${startup.host}`);
  if (startup?.controlPlaneUrl !== undefined) {
    lines.push(`  url: ${sanitizeLine(startup.controlPlaneUrl, redactOptions)}`);
  }
  if (startup?.updatedAt !== undefined) lines.push(`  updatedAt: ${startup.updatedAt}`);
  if (startup?.error !== undefined && startup.error.trim() !== '') {
    lines.push(`  error: ${sanitizeLine(startup.error, redactOptions, 4000)}`);
  }

  lines.push('', `最近日志（${String(logs.length)} 条）:`);
  if (logs.length === 0) {
    lines.push('  （无）');
  } else {
    for (const entry of logs) lines.push(`  ${sanitizeLine(entry, redactOptions)}`);
  }

  const extra = input.extraText?.trim();
  if (extra !== undefined && extra !== '') {
    lines.push('', '附加信息:');
    for (const extraLine of extra.split(/\r?\n/u).slice(0, 200)) {
      lines.push(`  ${sanitizeLine(extraLine, redactOptions)}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}
