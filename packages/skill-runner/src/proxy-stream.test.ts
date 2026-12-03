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
