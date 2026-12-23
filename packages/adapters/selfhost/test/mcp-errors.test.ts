import { describe, expect, it } from 'vitest';
import { McpClientError, describeMcpFailureForOperator } from '../src/index.js';

/**
 * Issue #89 R1: network failures become pure-Chinese, actionable lines. No raw English message,
 * stack or host detail may leak into the user-facing reason.
 */
describe('describeMcpFailureForOperator — network error mapping', () => {
  it('maps ECONNREFUSED (including a nested cause) to the actionable refusal line', () => {
    const nested = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
      code: 'ECONNREFUSED',
    });
    const error = new Error('fetch failed');
    (error as Error & { cause?: unknown }).cause = nested;
    expect(describeMcpFailureForOperator(error)).toBe('连接被拒绝，请检查目标服务是否已启动');
    expect(
      describeMcpFailureForOperator(new McpClientError('connect ECONNREFUSED 127.0.0.1:9', 'mcp_network_error', 502)),
    ).toBe('连接被拒绝，请检查目标服务是否已启动');
  });

  it('maps ENOTFOUND / EAI_AGAIN to the DNS line', () => {
    expect(
      describeMcpFailureForOperator(
        Object.assign(new Error('getaddrinfo ENOTFOUND mcp.example.com'), { code: 'ENOTFOUND' }),
      ),
    ).toBe('域名无法解析，请检查服务器地址');
    expect(
      describeMcpFailureForOperator(
        Object.assign(new Error('temporary failure'), { code: 'EAI_AGAIN' }),
      ),
    ).toBe('域名无法解析，请检查服务器地址');
  });

  it('maps ETIMEDOUT / TimeoutError / AbortError to the timeout line', () => {
    expect(
      describeMcpFailureForOperator(
        Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' }),
      ),
    ).toBe('连接超时，请检查网络或服务器状态');
    const timeout = new Error('The operation was aborted');
    timeout.name = 'TimeoutError';
    expect(describeMcpFailureForOperator(timeout)).toBe('连接超时，请检查网络或服务器状态');
    expect(
      describeMcpFailureForOperator(new McpClientError('MCP 调用超时（3 秒未响应）', 'mcp_timeout', 504)),
    ).toBe('连接超时，请检查网络或服务器状态');
  });

  it('maps fetch failed to the network line', () => {
    expect(describeMcpFailureForOperator(new TypeError('fetch failed'))).toBe(
      '网络请求失败，请检查服务器地址与网络',
    );
  });

  it('maps an unknown error to a generic Chinese line without echoing raw English text', () => {
    const result = describeMcpFailureForOperator(
      new Error('TypeError: boom at /srv/app/index.js:42:7'),
    );
    expect(result).toBe('无法连接到 MCP 服务器，请检查服务器地址、启动命令或网络后重试');
    expect(result).not.toContain('TypeError');
    expect(result).not.toContain('boom');
    expect(result).not.toContain('index.js');
  });

  it('keeps already-Chinese actionable errors (command missing / auth) intact', () => {
    expect(
      describeMcpFailureForOperator(
        new McpClientError('未找到本地命令「npx」：请先安装 Node.js（含 npx）。', 'mcp_command_not_found', 400),
      ),
    ).toContain('未找到本地命令');
    expect(
      describeMcpFailureForOperator(
        new McpClientError('MCP 服务器鉴权失败（HTTP 401）：请检查 API Key。', 'mcp_auth_failed', 401),
      ),
    ).toContain('鉴权失败');
  });
});
