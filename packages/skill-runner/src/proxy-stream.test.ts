import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createProxyStreamFn } from './proxy-stream.js';

/**
 * The proxy stream is the sandbox's only model egress, so its two security-relevant
 * properties are asserted here: the job-scoped token is the sole credential sent, and
 * proxy-reported errors surface as stream errors instead of a silently empty answer.
 */

const servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function startProxy(
  handler: (body: string) => { status: number; frames: string[] },
): Promise<{ url: string; received: Array<{ body: string; authorization: string }> }> {
  const received: Array<{ body: string; authorization: string }> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => {
      received.push({ body, authorization: String(req.headers.authorization ?? '') });
      const { status, frames } = handler(body);
      res.writeHead(status, { 'content-type': 'text/event-stream' });
      for (const frame of frames) res.write(frame);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  servers.push({
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  });
  return { url: `http://127.0.0.1:${address.port}/`, received };
}

const context = { messages: [] } as never;
const model = { provider: 'proxy', id: 'test-model' } as never;

function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  return (async () => {
    const events: unknown[] = [];
    for await (const event of stream) events.push(event);
    return events;
  })();
}

describe('createProxyStreamFn', () => {
  it('streams deltas and sends only the job-scoped token', async () => {
    const proxy = await startProxy(() => ({
      status: 200,
      frames: [
        'data: {"delta":"Hello "}\n\n',
        'data: {"delta":"world"}\n\n',
        'data: {"done":true}\n\n',
      ],
    }));

    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'gpt-x',
    });
    const stream = streamFn(model, context) as AsyncIterable<unknown> & {
      result: () => Promise<{ content: Array<{ text?: string }> }>;
    };

    const events = await collect(stream);
    const message = await stream.result();

    const deltas = events
      .filter((event): event is { type: string; delta: string } => {
        return (event as { type: string }).type === 'text_delta';
      })
      .map((event) => event.delta);
    expect(deltas).toEqual(['Hello ', 'world']);
    expect(message.content).toEqual([{ type: 'text', text: 'Hello world' }]);

    expect(proxy.received).toHaveLength(1);
    expect(proxy.received[0]?.authorization).toBe('Bearer job-scoped-token');
    expect(proxy.received[0]?.body).toContain('"modelRef":"gpt-x"');
  });

  it('declares the tools it was given and reassembles fragmented tool calls', async () => {
    const proxy = await startProxy(() => ({
      status: 200,
      frames: [
        `data: ${JSON.stringify({ toolCalls: [{ index: 0, id: 'call_a', name: 'read_file', argumentsDelta: '' }] })}\n\n`,
        `data: ${JSON.stringify({ toolCalls: [{ index: 0, argumentsDelta: '{"path":' }] })}\n\n`,
        `data: ${JSON.stringify({ toolCalls: [{ index: 0, argumentsDelta: '"/workspace/input/index.json"}' }] })}\n\n`,
        'data: {"done":true,"finishReason":"tool_calls"}\n\n',
      ],
    }));

    // Tool declarations travel on system messages; a stream that ignores them leaves the
    // model with no schema and it prints call syntax as text instead of calling.
    const withTools = {
      messages: [
        {
          role: 'system',
          content: 'You are the visual node.',
          toolsAdded: [
            {
              name: 'read_file',
              description: 'Read a file',
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
            },
          ],
        },
        { role: 'user', content: 'go' },
      ],
    } as never;

    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'gpt-x',
    });
    const stream = streamFn(model, withTools) as AsyncIterable<unknown> & {
      result: () => Promise<{ stopReason: string; content: unknown[] }>;
    };

    const events = await collect(stream);
    const message = await stream.result();

    expect(proxy.received[0]?.body).toContain('"name":"read_file"');
    expect(message.stopReason).toBe('toolUse');
    expect(message.content).toEqual([
      {
        type: 'toolCall',
        id: 'call_a',
        name: 'read_file',
        arguments: { path: '/workspace/input/index.json' },
      },
    ]);
    expect(events.some((event) => (event as { type: string }).type === 'toolcall_end')).toBe(true);
  });

  it('surfaces a proxy error as a stream error instead of an empty answer', async () => {
    const proxy = await startProxy(() => ({
      status: 200,
      frames: ['data: {"error":"upstream quota exhausted"}\n\n'],
    }));

    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'gpt-x',
    });
    const stream = streamFn(model, context) as AsyncIterable<unknown> & {
      result: () => Promise<{ stopReason: string; errorMessage?: string }>;
    };

    const events = await collect(stream);
    const message = await stream.result();

    expect(events.some((event) => (event as { type: string }).type === 'error')).toBe(true);
    expect(message.stopReason).toBe('error');
    expect(message.errorMessage).toContain('upstream quota exhausted');
  });

  it('treats a non-2xx proxy response as an error', async () => {
    const proxy = await startProxy(() => ({ status: 502, frames: [] }));

    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'gpt-x',
    });
    const stream = streamFn(model, context) as AsyncIterable<unknown> & {
      result: () => Promise<{ stopReason: string; errorMessage?: string }>;
    };

    await collect(stream);
    const message = await stream.result();

    expect(message.stopReason).toBe('error');
    expect(message.errorMessage).toContain('502');
  });
});

describe('createProxyStreamFn — image blocks and vision fallback', () => {
  const IMAGE_DATA = 'aGVsbG8taW1hZ2U=';

  function imageToolContext() {
    return {
      messages: [
        { role: 'system', content: 'You browse the web.' },
        { role: 'user', content: 'Take a look at this page.' },
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'call_shot',
              name: 'browser_screenshot',
              arguments: {},
            },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'call_shot',
          toolName: 'browser_screenshot',
          content: [
            { type: 'text', text: '{"url":"https://example.com"}' },
            { type: 'image', data: IMAGE_DATA, mimeType: 'image/jpeg' },
          ],
          isError: false,
          timestamp: Date.now(),
        },
      ],
    } as never;
  }

  function parsedBody(body: string): {
    messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
  } {
    return JSON.parse(body) as {
      messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
    };
  }

  it('sends tool result text first and a follow-up user message with image_url data URL', async () => {
    const proxy = await startProxy(() => ({
      status: 200,
      frames: ['data: {"delta":"seen"}\n\n', 'data: {"done":true}\n\n'],
    }));
    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'gpt-x',
    });
    const stream = streamFn(model, imageToolContext()) as AsyncIterable<unknown> & {
      result: () => Promise<{ content: Array<{ text?: string }> }>;
    };

    await collect(stream);
    const message = await stream.result();
    expect(message.content).toEqual([{ type: 'text', text: 'seen' }]);

    const messages = parsedBody(proxy.received[0]?.body ?? '').messages;
    const toolMessage = messages.find((entry) => entry.role === 'tool');
    expect(toolMessage).toEqual({
      role: 'tool',
      tool_call_id: 'call_shot',
      content: '{"url":"https://example.com"}',
    });
    const imageMessage = messages.find(
      (entry) => entry.role === 'user' && Array.isArray(entry.content),
    );
    expect(imageMessage?.content).toEqual([
      { type: 'text', text: 'Attached image(s) from tool result:' },
      {
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${IMAGE_DATA}` },
      },
    ]);
  });

  it('uses the placeholder when a tool result carries only an image', async () => {
    const proxy = await startProxy(() => ({
      status: 200,
      frames: ['data: {"delta":"ok"}\n\n', 'data: {"done":true}\n\n'],
    }));
    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'gpt-x',
    });
    const contextOnlyImage = {
      messages: [
        {
          role: 'toolResult',
          toolCallId: 'call_shot',
          content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/jpeg' }],
          isError: false,
          timestamp: Date.now(),
        },
      ],
    } as never;
    const stream = streamFn(model, contextOnlyImage) as AsyncIterable<unknown> & {
      result: () => Promise<unknown>;
    };
    await collect(stream);
    await stream.result();

    const messages = parsedBody(proxy.received[0]?.body ?? '').messages;
    expect(messages.find((entry) => entry.role === 'tool')?.content).toBe(
      '(see attached image)',
    );
  });

  it('supports image parts on a user message', async () => {
    const proxy = await startProxy(() => ({
      status: 200,
      frames: ['data: {"delta":"ok"}\n\n', 'data: {"done":true}\n\n'],
    }));
    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'gpt-x',
    });
    const userImageContext = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this' },
            { type: 'image', data: IMAGE_DATA, mimeType: 'image/png' },
          ],
        },
      ],
    } as never;
    const stream = streamFn(model, userImageContext) as AsyncIterable<unknown> & {
      result: () => Promise<unknown>;
    };
    await collect(stream);
    await stream.result();

    const messages = parsedBody(proxy.received[0]?.body ?? '').messages;
    expect(messages[0]?.content).toEqual([
      { type: 'text', text: 'Describe this' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${IMAGE_DATA}` } },
    ]);
  });

  it('skips an unknown message role without looping and still converts later messages', async () => {
    const proxy = await startProxy(() => ({
      status: 200,
      frames: ['data: {"delta":"ok"}\n\n', 'data: {"done":true}\n\n'],
    }));
    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'gpt-x',
    });
    const contextWithUnknownRole = {
      messages: [
        { role: 'user', content: 'first question' },
        { role: 'mystery', content: 'should be ignored' },
        { role: 'user', content: 'second question' },
      ],
    } as never;
    const stream = streamFn(model, contextWithUnknownRole) as AsyncIterable<unknown> & {
      result: () => Promise<{ content: Array<{ text?: string }> }>;
    };

    await collect(stream);
    const message = await stream.result();

    expect(message.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(proxy.received).toHaveLength(1);
    const messages = parsedBody(proxy.received[0]?.body ?? '').messages;
    expect(messages).toEqual([
      { role: 'user', content: 'first question' },
      { role: 'user', content: 'second question' },
    ]);
  });

  it('strips every image after a 400, retries once, and never sends images again', async () => {
    const proxy = await startProxy((body) => {
      if (body.includes('image_url')) {
        return { status: 400, frames: ['vision is not supported by this model'] };
      }
      return {
        status: 200,
        frames: ['data: {"delta":"fallback ok"}\n\n', 'data: {"done":true}\n\n'],
      };
    });
    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'text-only-model',
    });
    const context = imageToolContext();
    const first = streamFn(model, context) as AsyncIterable<unknown> & {
      result: () => Promise<{ content: Array<{ text?: string }>; stopReason: string }>;
    };
    await collect(first);
    const firstMessage = await first.result();

    expect(firstMessage.stopReason).toBe('stop');
    expect(firstMessage.content).toEqual([{ type: 'text', text: 'fallback ok' }]);
    expect(proxy.received).toHaveLength(2);
    expect(proxy.received[0]?.body).toContain('image_url');
    expect(proxy.received[1]?.body).not.toContain('image_url');
    // The tool result text survives and the agent is told, in Chinese, to use snapshots.
    const retried = parsedBody(proxy.received[1]?.body ?? '').messages;
    const toolMessage = retried.find((entry) => entry.role === 'tool');
    expect(String(toolMessage?.content)).toContain('{"url":"https://example.com"}');
    expect(String(toolMessage?.content)).toContain('当前模型不支持看图');
    const systemMessage = retried.find((entry) => entry.role === 'system');
    expect(String(systemMessage?.content)).toContain('当前模型不支持看图');

    // A later turn in the same job must strip proactively: no third 400 round-trip.
    const second = streamFn(model, context) as AsyncIterable<unknown> & {
      result: () => Promise<{ content: Array<{ text?: string }> }>;
    };
    await collect(second);
    await second.result();
    expect(proxy.received).toHaveLength(3);
    expect(proxy.received[2]?.body).not.toContain('image_url');
    const later = parsedBody(proxy.received[2]?.body ?? '').messages;
    expect(String(later.find((entry) => entry.role === 'system')?.content)).toContain(
      '当前模型不支持看图',
    );
  });

  it('treats an upstream 400 relayed as an SSE error frame as a vision rejection', async () => {
    const proxy = await startProxy((body) => {
      if (body.includes('image_url')) {
        return {
          status: 200,
          frames: [
            `data: ${JSON.stringify({
              error:
                'upstream 400: {"error":{"message":"Invalid content type image_url"}}',
            })}\n\n`,
          ],
        };
      }
      return {
        status: 200,
        frames: ['data: {"delta":"degraded ok"}\n\n', 'data: {"done":true}\n\n'],
      };
    });
    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'job-scoped-token',
      modelRef: 'text-only-model',
    });
    const stream = streamFn(model, imageToolContext()) as AsyncIterable<unknown> & {
      result: () => Promise<{ content: Array<{ text?: string }>; stopReason: string }>;
    };
    await collect(stream);
    const message = await stream.result();

    expect(message.stopReason).toBe('stop');
    expect(message.content).toEqual([{ type: 'text', text: 'degraded ok' }]);
    expect(proxy.received).toHaveLength(2);
    expect(proxy.received[1]?.body).not.toContain('image_url');
  });
});

/**
 * Coarse model phases (Issue #23 WP5).
 *
 * The canvas shows "正在分析 / 正在生成 / 调用工具" while a step runs. These are transitions,
 * not a token stream: the caller gets `analyzing` once when the request starts, `generating`
 * once when the first delta arrives (however many deltas follow), and `tool_call` once when a
 * tool call is seen. That is what keeps a long generation from becoming a row per token.
 */
describe('createProxyStreamFn — coarse phase reporting', () => {
  it('reports analyzing, generating once, then tool_call', async () => {
    const proxy = await startProxy(() => ({
      status: 200,
      frames: [
        'data: {"delta":"Hello "}\n\n',
        'data: {"delta":"world"}\n\n',
        'data: {"toolCalls":[{"index":0,"id":"c1","name":"read_file","argumentsDelta":"{}"}]}\n\n',
        'data: {"done":true}\n\n',
      ],
    }));
    const phases: string[] = [];
    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'proxy-token',
      modelRef: 'gpt-x',
      onPhase: (phase) => phases.push(phase),
    });
    const stream = streamFn(model, context) as AsyncIterable<unknown>;
    await collect(stream);

    expect(phases).toEqual(['analyzing', 'generating', 'tool_call']);
  });

  it('does not let a throwing phase callback break the stream', async () => {
    const proxy = await startProxy(() => ({
      status: 200,
      frames: ['data: {"delta":"hi"}\n\n', 'data: {"done":true}\n\n'],
    }));
    const streamFn = createProxyStreamFn({
      proxyUrl: proxy.url,
      token: 'proxy-token',
      modelRef: 'gpt-x',
      onPhase: () => {
        throw new Error('observer blew up');
      },
    });
    const stream = streamFn(model, context) as AsyncIterable<unknown> & {
      result: () => Promise<{ stopReason: string }>;
    };
    await collect(stream);
    const message = await stream.result();
    expect(message.stopReason).toBe('stop');
  });
});
