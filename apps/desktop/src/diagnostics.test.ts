import { describe, expect, it } from 'vitest';
import type { DesktopSystemInfo } from '@secondloop/core';
import { buildDiagnosticsText, redactDiagnosticsText } from './diagnostics.js';

const userDataDir = '/Users/alice/Library/Application Support/SecondLoop';

function systemInfo(): DesktopSystemInfo {
  return {
    platform: 'darwin',
    arch: 'arm64',
    osLabel: 'macOS Apple Silicon',
    appVersion: '0.1.0',
    electronVersion: '39.8.10',
    nodeVersion: '22.22.1',
    userDataDir,
    controlPlaneUrl: 'http://127.0.0.1:51234',
    isPackaged: false,
  };
}

describe('diagnostics sanitization', () => {
  it('redacts bearer tokens, secret assignments, JSON keys and user paths', () => {
    const input = [
      'Authorization: Bearer tok_secret_123',
      'SECRET=super-secret-value',
      'api_key: sk-live-123',
      '{"token":"json-token","apiKey":"json-key"}',
      'https://user:pass@example.com/path',
      `/Users/alice/Library/Application Support/SecondLoop/logs/desktop.log`,
      '/home/bob/project/file',
      'C:\\Users\\carol\\AppData\\Roaming\\SecondLoop',
    ].join('\n');
    const redacted = redactDiagnosticsText(input, { userDataDir });
    expect(redacted).not.toContain('tok_secret_123');
    expect(redacted).not.toContain('super-secret-value');
    expect(redacted).not.toContain('sk-live-123');
    expect(redacted).not.toContain('json-token');
    expect(redacted).not.toContain('json-key');
    expect(redacted).not.toContain('/Users/alice');
    expect(redacted).not.toContain('/home/bob');
    expect(redacted).not.toContain('carol');
    expect(redacted).not.toContain('user:pass@');
    expect(redacted).toContain('Bearer [redacted]');
    expect(redacted).toContain('<userData>/logs/desktop.log');
    expect(redacted).toContain('<user>');
  });
});

describe('buildDiagnosticsText', () => {
  it('summarises sanitized system info, startup state, recent logs and extra text', () => {
    const text = buildDiagnosticsText({
      systemInfo: systemInfo(),
      startup: {
        phase: 'ready',
        ready: true,
        port: 51234,
        host: '127.0.0.1',
        controlPlaneUrl: 'http://127.0.0.1:51234',
        error: 'probe failed at /Users/alice/Library/Application Support/SecondLoop/db',
        updatedAt: '2025-01-01T00:00:00.000Z',
      },
      recentLogs: [
        '2025-01-01 [info] old line',
        `2025-01-01 [warn] GET /api with Authorization: Bearer secret-log-token`,
        `2025-01-01 [error] open ${userDataDir}/secret.key`,
      ],
      maxLogLines: 2,
      extraText: 'user note: SECRET=extra-secret /Users/alice/file.txt',
      generatedAt: '2025-01-02T03:04:05.000Z',
    });

    expect(text).toContain('SecondLoop 桌面诊断信息');
    expect(text).toContain('生成时间: 2025-01-02T03:04:05.000Z');
    expect(text).toContain('应用版本: 0.1.0');
    expect(text).toContain('Electron: 39.8.10');
    expect(text).toContain('Node: 22.22.1');
    expect(text).toContain('系统: macOS Apple Silicon (darwin/arm64)');
    expect(text).toContain('运行形态: 开发态');
    expect(text).toContain('用户数据目录: <userData>');
    expect(text).toContain('phase: ready');
    expect(text).toContain('ready: true');
    expect(text).toContain('port: 51234');
    expect(text).toContain('附加信息:');
    expect(text).toContain('user note: SECRET=[redacted]');
    expect(text).not.toContain('old line'); // capped to newest 2 lines
    expect(text).not.toContain('secret-log-token');
    expect(text).not.toContain('extra-secret');
    expect(text).not.toContain(userDataDir);
    expect(text).not.toContain('/Users/alice');
    expect(text).toContain('[redacted]');
  });

  it('handles missing startup/log/extra info without throwing', () => {
    const text = buildDiagnosticsText({ systemInfo: systemInfo() });
    expect(text).toContain('phase: unknown');
    expect(text).toContain('最近日志（0 条）');
    expect(text).toContain('（无）');
    expect(text).not.toContain(userDataDir);
  });
});
