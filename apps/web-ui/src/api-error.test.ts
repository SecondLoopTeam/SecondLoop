import { describe, expect, it } from 'vitest';
import { mcpPreflightFailureItems, parseFailure } from './api.js';

/**
 * The control plane now returns `{ error, message }` for failures (e.g. the agent endpoint's
 * 500), but the UI must keep showing the stable `error` code when no readable `message` is
 * present — the undo/redo 409s branch on `nothing_to_undo` / `nothing_to_redo`.
 */
describe('parseFailure', () => {
  it('prefers the human-readable message of a 500 body', async () => {
    const response = new Response(
      JSON.stringify({ error: 'agent_failed', message: '模型没有返回任何内容，请重试。' }),
      { status: 500 },
    );
    const error = await parseFailure(response);
    expect(error.status).toBe(500);
    expect(error.message).toBe('模型没有返回任何内容，请重试。');
  });

  it('keeps the stable error code when the body has no message', async () => {
    const response = new Response(JSON.stringify({ error: 'nothing_to_undo' }), { status: 409 });
    expect((await parseFailure(response)).message).toBe('nothing_to_undo');
  });

  it('falls back to a Chinese status message for a non-JSON body, never English statusText', async () => {
    const response = new Response('boom', { status: 502, statusText: 'Bad Gateway' });
    const message = (await parseFailure(response)).message;
    expect(message).toBe('服务暂时不可用，请稍后重试');
    // The English `statusText` must not reach the operator.
    expect(message).not.toContain('Bad Gateway');
  });

  it('maps a non-JSON 500 to the same Chinese service message', async () => {
    const response = new Response('<html>crash</html>', {
      status: 500,
      statusText: 'Internal Server Error',
    });
    const message = (await parseFailure(response)).message;
    expect(message).toBe('服务暂时不可用，请稍后重试');
    expect(message).not.toContain('Internal Server Error');
  });

  it('maps other statuses without a body to a generic Chinese retry line', async () => {
    const response = new Response('nope', { status: 400, statusText: 'Bad Request' });
    expect((await parseFailure(response)).message).toBe('请求失败，请重试');
  });

  it.each([503, 504])(
    'maps a non-JSON %i to the Chinese service-unavailable message',
    async (status) => {
      const response = new Response('down', { status, statusText: 'Service Unavailable' });
      expect((await parseFailure(response)).message).toBe('服务暂时不可用，请稍后重试');
    },
  );

  it('maps a non-JSON 429 to the Chinese too-many-requests message', async () => {
    const response = new Response('slow down', {
      status: 429,
      statusText: 'Too Many Requests',
    });
    expect((await parseFailure(response)).message).toBe('请求过于频繁，请稍后再试');
  });
});

describe('mcpPreflightFailureItems', () => {
  it('parses a 409 mcp_preflight_failed details.items list', async () => {
    const error = await parseFailure(
      new Response(
        JSON.stringify({
          code: 'mcp_preflight_failed',
          message: '运行前 MCP 体检未通过',
          details: {
            items: [
              {
                id: 'block:mcp:s-mcp:server-unreachable',
                severity: 'block',
                category: 'mcp',
                title: 'MCP 服务器不可达',
                message: '步骤「检索」不可达：连接超时',
                action: { kind: 'open-mcp', serverId: 'srv-1' },
              },
            ],
          },
        }),
        { status: 409 },
      ),
    );
    const items = mcpPreflightFailureItems(error);
    expect(items).toHaveLength(1);
    expect(items?.[0]).toMatchObject({
      id: 'block:mcp:s-mcp:server-unreachable',
      category: 'mcp',
      action: { kind: 'open-mcp', serverId: 'srv-1' },
    });
  });

  it('returns null for model_preflight_failed and non-409 failures', async () => {
    const model = await parseFailure(
      new Response(
        JSON.stringify({ code: 'model_preflight_failed', message: '模型未通过', details: { steps: [] } }),
        { status: 409 },
      ),
    );
    expect(mcpPreflightFailureItems(model)).toBeNull();
    const other = await parseFailure(
      new Response(JSON.stringify({ code: 'mcp_preflight_failed' }), { status: 500 }),
    );
    expect(mcpPreflightFailureItems(other)).toBeNull();
  });
});