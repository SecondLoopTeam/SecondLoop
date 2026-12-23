import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  anthropicMaxTokens,
  type ModelCapabilities,
  type ModelTarget,
  type ProviderProtocol,
  type ReasoningEffort,
} from '@secondloop/core';

/**
 * The three-protocol `ModelTransport` contract (Issue #62, Ticket 1A).
 *
 * Every case runs against a real `node:http` upstream, never a stubbed `fetch`: the contract is
 * *which bytes go on the wire* (path, auth header, `max_tokens`, `thinking`, `thinkingConfig`,
 * `inlineData`), and a stub would only prove the implementation matches strings this test
 * already invented. The adapter supplies a transport factory; this file owns the mock protocols.
 */

/** Structural mirror of the adapter's transport so this package never depends on the adapter. */
export interface ModelTransportContractFixture {
  stream(
    target: ModelTarget,
    secret: { apiKey: string; baseUrl?: string },
    req: {
      messages: unknown[];
      tools?: unknown[];
      temperature?: number;
      reasoningEffort?: ReasoningEffort;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): AsyncIterable<
    | { type: 'text'; delta: string }
    | { type: 'reasoning'; delta: string }
    | {
        type: 'toolCalls';
        parts: { index: number; id?: string; name?: string; argumentsDelta?: string }[];
      }
    | { type: 'finish'; reason: string | null }
    | { type: 'usage'; promptTokens?: number; completionTokens?: number }
  >;
  generateImage(
    target: ModelTarget,
    secret: { apiKey: string; baseUrl?: string },
    req: { prompt: string; size?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ b64: string; mimeType: string }>;
  listModels(
    target: Pick<ModelTarget, 'protocol'>,
    secret: { apiKey: string; baseUrl?: string },
    baseUrl: string,
  ): Promise<
    | {
        modelKey: string;
        displayName?: string;
        inputTokenLimit?: number;
        outputTokenLimit?: number;
      }[]
    | undefined
  >;
  /** Process-level parameter latches must be resettable between cases. */
  clearLatches?: () => void;
}

export interface ModelTransportContractOptions {
  /** Skip the image cases for an implementation that has no image capability. */
  skipImage?: boolean;
}

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  apiKeyHeader: string | undefined;
  googleKeyHeader: string | undefined;
  anthropicVersion: string | undefined;
  body: Record<string, unknown>;
}

interface MockReply {
  status?: number;
  /** SSE frames; an object is JSON-encoded, a string is written verbatim. */
  sse?: unknown[];
  json?: unknown;
  text?: string;
}

interface MockUpstream {
  root: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

async function startUpstream(
  respond: (request: RecordedRequest) => MockReply,
): Promise<MockUpstream> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      if (raw !== '') {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        authorization:
          typeof req.headers.authorization === 'string'
            ? req.headers.authorization
            : undefined,
        apiKeyHeader:
          typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
        googleKeyHeader:
          typeof req.headers['x-goog-api-key'] === 'string'
            ? req.headers['x-goog-api-key']
            : undefined,
        anthropicVersion:
          typeof req.headers['anthropic-version'] === 'string'
            ? req.headers['anthropic-version']
            : undefined,
        body,
      };
      requests.push(recorded);
      const reply = respond(recorded);
      if (reply.sse !== undefined) {
        res.writeHead(reply.status ?? 200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        for (const frame of reply.sse) {
          res.write(
            `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`,
          );
        }
        res.end();
        return;
      }
      if (reply.json !== undefined) {
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.json));
        return;
      }
      res.writeHead(reply.status ?? 200, { 'content-type': 'text/plain' });
      res.end(reply.text ?? '');
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    root: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function baseUrlFor(protocol: ProviderProtocol, root: string): string {
  if (protocol === 'openai') return `${root}/v1`;
  if (protocol === 'anthropic') return `${root}/v1`;
  return `${root}/v1beta`;
}

function capabilitiesFor(reasoning: {
  supported: boolean;
  tiers: Exclude<ReasoningEffort, 'default'>[];
}): ModelCapabilities {
  return {
    vision: 'unknown',
    toolCall: true,
    reasoning,
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
  };
}

function makeTarget(params: {
  protocol: ProviderProtocol;
  kind: 'llm' | 'image';
  modelKey: string;
  reasoning?: { supported: boolean; tiers: Exclude<ReasoningEffort, 'default'>[] };
  defaults?: { reasoningEffort?: ReasoningEffort; temperature?: number };
}): ModelTarget {
  return {
    modelId: `${params.protocol}:${params.modelKey}`,
    providerId: `provider-${params.protocol}`,
    providerName: `${params.protocol} channel`,
    modelKey: params.modelKey,
    displayName: params.modelKey,
    kind: params.kind,
    protocol: params.protocol,
    capabilities: capabilitiesFor(
      params.reasoning ?? { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
    ),
    defaults: params.defaults ?? {},
    enabled: true,
  };
}

const REASONING_TIERS: Exclude<ReasoningEffort, 'default'>[] = ['none', 'low', 'medium', 'high'];

const OPENAI_SSE = [
  { choices: [{ delta: { content: 'Hello' } }] },
  { choices: [{ delta: { reasoning_content: '想' } }] },
  { choices: [{ delta: { content: ' world' } }] },
  {
    choices: [{ delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 7 },
  },
  '[DONE]',
];

/** Frames a real Anthropic stream sends for one thinking block and one text block. */
function anthropicSse(text = '答案', thinking = '先想'): unknown[] {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 9, output_tokens: 1 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking },
    },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 6 },
    },
    { type: 'message_stop' },
  ];
}

function geminiSse(parts: unknown[], finishReason = 'STOP'): unknown[] {
  return [
    {
      candidates: [{ content: { parts }, finishReason }],
      usageMetadata: {
        promptTokenCount: 8,
        candidatesTokenCount: 5,
        totalTokenCount: 13,
      },
    },
  ];
}

function anthropicToolSse(): unknown[] {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 4, output_tokens: 1 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'open_file', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"path":' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '"a.txt"}' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 4 },
    },
    { type: 'message_stop' },
  ];
}

async function collect(
  stream: AsyncIterable<{ type: string; [key: string]: unknown }>,
): Promise<Array<{ type: string; [key: string]: unknown }>> {
  const frames: Array<{ type: string; [key: string]: unknown }> = [];
  for await (const frame of stream) frames.push(frame);
  return frames;
}

export function describeModelTransportContract(
  name: string,
  factory: () => ModelTransportContractFixture,
  options: ModelTransportContractOptions = {},
): void {
  describe(`ModelTransport contract (${name})`, () => {
    // Each case starts from a clean latch set: a rejection latched by an earlier case must not
    // silently change the next case's request.
    function transport(): ModelTransportContractFixture {
      const instance = factory();
      instance.clearLatches?.();
      return instance;
    }

    it('streams OpenAI-compatible text, reasoning, usage and finish without max_tokens', async () => {
      const upstream = await startUpstream(() => ({ sse: OPENAI_SSE }));
      try {
        const target = makeTarget({
          protocol: 'openai',
          kind: 'llm',
          modelKey: 'fixture/chat-model',
        });
        const frames = await collect(
          transport().stream(
            target,
            { apiKey: 'sk-openai', baseUrl: baseUrlFor('openai', upstream.root) },
            { messages: [{ role: 'user', content: 'hi' }] },
          ),
        );

        const request = upstream.requests[0];
        expect(request?.path).toBe('/v1/chat/completions');
        expect(request?.authorization).toBe('Bearer sk-openai');
        expect(request?.body['model']).toBe('fixture/chat-model');
        expect(request?.body['stream']).toBe(true);
        expect(request?.body['stream_options']).toEqual({ include_usage: true });
        // No artificial output cap ever travels to an OpenAI-compatible relay.
        expect(request?.body['max_tokens']).toBeUndefined();

        expect(frames.filter((frame) => frame.type === 'text')).toEqual([
          { type: 'text', delta: 'Hello' },
          { type: 'text', delta: ' world' },
        ]);
        expect(frames.filter((frame) => frame.type === 'reasoning')).toEqual([
          { type: 'reasoning', delta: '想' },
        ]);
        expect(frames.filter((frame) => frame.type === 'finish')).toEqual([
          { type: 'finish', reason: 'stop' },
        ]);
        const usage = frames.find((frame) => frame.type === 'usage');
        expect(usage?.['promptTokens']).toBe(11);
        expect(usage?.['completionTokens']).toBe(7);
      } finally {
        await upstream.close();
      }
    });

    it('normalises a legacy `thinking` delta and a usage-only trailing chunk', async () => {
      const upstream = await startUpstream(() => ({
        sse: [
          { choices: [{ delta: { thinking: '思考' } }] },
          { choices: [{ delta: { content: '答案' } }] },
          // No `choices`: the SDK's chunk schema requires the array, so the wire hop must add it.
          { usage: { prompt_tokens: 4, completion_tokens: 2 } },
          '[DONE]',
        ],
      }));
      try {
        const frames = await collect(
          transport().stream(
            makeTarget({ protocol: 'openai', kind: 'llm', modelKey: 'relay/thinking' }),
            { apiKey: 'k', baseUrl: baseUrlFor('openai', upstream.root) },
            { messages: [{ role: 'user', content: 'hi' }] },
          ),
        );
        // `thinking` is renamed to `reasoning_content` before the SDK sees it.
        expect(frames.filter((frame) => frame.type === 'reasoning')).toEqual([
          { type: 'reasoning', delta: '思考' },
        ]);
        expect(frames.filter((frame) => frame.type === 'text')).toEqual([
          { type: 'text', delta: '答案' },
        ]);
        const usage = frames.find((frame) => frame.type === 'usage');
        expect(usage?.['promptTokens']).toBe(4);
        expect(usage?.['completionTokens']).toBe(2);
        // The whole stream had no finish_reason, so one was injected before [DONE].
        expect(frames.find((frame) => frame.type === 'finish')?.['reason']).toBe('stop');
      } finally {
        await upstream.close();
      }
    });

    it('injects a finish reason when the stream omits one entirely', async () => {
      const upstream = await startUpstream(() => ({
        sse: [{ choices: [{ delta: { content: 'only text' } }] }, '[DONE]'],
      }));
      try {
        const frames = await collect(
          transport().stream(
            makeTarget({ protocol: 'openai', kind: 'llm', modelKey: 'relay/no-finish' }),
            { apiKey: 'k', baseUrl: baseUrlFor('openai', upstream.root) },
            { messages: [{ role: 'user', content: 'hi' }] },
          ),
        );
        expect(frames.filter((frame) => frame.type === 'text')).toEqual([
          { type: 'text', delta: 'only text' },
        ]);
        expect(frames.find((frame) => frame.type === 'finish')?.['reason']).toBe('stop');
      } finally {
        await upstream.close();
      }
    });

    it('relays OpenAI-compatible tool-call fragments with their provider index', async () => {
      const upstream = await startUpstream(() => ({
        sse: [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_1', function: { name: 'open_file', arguments: '{"pa' } },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              { delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] } },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ],
      }));
      try {
        const target = makeTarget({ protocol: 'openai', kind: 'llm', modelKey: 'fixture/tools' });
        const frames = await collect(
          transport().stream(
            target,
            { apiKey: 'k', baseUrl: baseUrlFor('openai', upstream.root) },
            {
              messages: [{ role: 'user', content: 'read a file' }],
              tools: [
                {
                  type: 'function',
                  function: {
                    name: 'open_file',
                    description: 'read a file',
                    parameters: { type: 'object', properties: { path: { type: 'string' } } },
                  },
                },
              ],
            },
          ),
        );
        const fragments = frames
          .filter((frame) => frame.type === 'toolCalls')
          .flatMap((frame) => frame['parts'] as Array<Record<string, unknown>>);
        expect(fragments[0]).toMatchObject({ index: 0, id: 'call_1', name: 'open_file' });
        const args = fragments.map((fragment) => fragment['argumentsDelta'] ?? '').join('');
        expect(args).toBe('{"path":"a"}');
        expect(frames.find((frame) => frame.type === 'finish')?.['reason']).toBe('tool_calls');
        // The declarations reached the wire in OpenAI function shape.
        const sentTools = upstream.requests[0]?.body['tools'] as unknown[];
        expect(Array.isArray(sentTools)).toBe(true);
      } finally {
        await upstream.close();
      }
    });

    it('strips a rejected reasoning parameter, retries once, and latches the pair', async () => {
      let calls = 0;
      const upstream = await startUpstream((request) => {
        calls += 1;
        const hasReasoning = 'reasoning_effort' in request.body;
        if (calls === 1 && hasReasoning) {
          return {
            status: 400,
            json: {
              error: {
                message: 'unknown field reasoning_effort is not supported by this relay',
              },
            },
          };
        }
        return { sse: OPENAI_SSE };
      });
      try {
        const instance = transport();
        const target = makeTarget({ protocol: 'openai', kind: 'llm', modelKey: 'relay/picky' });
        const secret = { apiKey: 'k', baseUrl: baseUrlFor('openai', upstream.root) };

        const first = await collect(
          instance.stream(target, secret, {
            messages: [{ role: 'user', content: 'hi' }],
            reasoningEffort: 'high',
          }),
        );
        expect(first.some((frame) => frame.type === 'text')).toBe(true);
        expect(upstream.requests).toHaveLength(2);
        expect(upstream.requests[0]?.body['reasoning_effort']).toBe('high');
        expect(upstream.requests[1]?.body['reasoning_effort']).toBeUndefined();

        // A second call on the same (provider, model) pair must not send the field again.
        await collect(
          instance.stream(target, secret, {
            messages: [{ role: 'user', content: 'again' }],
            reasoningEffort: 'high',
          }),
        );
        expect(upstream.requests).toHaveLength(3);
        expect(upstream.requests[2]?.body['reasoning_effort']).toBeUndefined();
      } finally {
        await upstream.close();
      }
    });

    it('does not strip tool declarations on a tools 400 (no silent degradation)', async () => {
      let calls = 0;
      const upstream = await startUpstream(() => {
        calls += 1;
        return {
          status: 400,
          json: { error: { message: 'tools are not supported by this model' } },
        };
      });
      try {
        await expect(
          collect(
            transport().stream(
              makeTarget({ protocol: 'openai', kind: 'llm', modelKey: 'relay/no-tools' }),
              { apiKey: 'k', baseUrl: baseUrlFor('openai', upstream.root) },
              {
                messages: [{ role: 'user', content: 'hi' }],
                tools: [
                  {
                    type: 'function',
                    function: { name: 'open_file', parameters: { type: 'object', properties: {} } },
                  },
                ],
              },
            ),
          ),
        ).rejects.toBeDefined();
        // A tools 400 is a real failure, not a parameter to silently drop: one attempt only.
        expect(calls).toBe(1);
      } finally {
        await upstream.close();
      }
    });

    it('never degrades a 400 that is not about reasoning', async () => {
      let calls = 0;
      const upstream = await startUpstream(() => {
        calls += 1;
        return {
          status: 400,
          json: { error: { message: 'context length exceeded for model' } },
        };
      });
      try {
        await expect(
          collect(
            transport().stream(
              makeTarget({ protocol: 'openai', kind: 'llm', modelKey: 'relay/strict' }),
              { apiKey: 'k', baseUrl: baseUrlFor('openai', upstream.root) },
              {
                messages: [{ role: 'user', content: 'hi' }],
                reasoningEffort: 'high',
              },
            ),
          ),
        ).rejects.toBeDefined();
        // One attempt only: an unrelated bad request is not retried.
        expect(calls).toBe(1);
      } finally {
        await upstream.close();
      }
    });

    it('speaks Anthropic: high thinking sends max_tokens 24576 and no temperature', async () => {
      const upstream = await startUpstream(() => ({ sse: anthropicSse() }));
      try {
        const target = makeTarget({
          protocol: 'anthropic',
          kind: 'llm',
          modelKey: 'claude-sonnet-4-5',
          defaults: { temperature: 0.3 },
        });
        const frames = await collect(
          transport().stream(
            target,
            { apiKey: 'sk-ant', baseUrl: baseUrlFor('anthropic', upstream.root) },
            { messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'high' },
          ),
        );

        const request = upstream.requests[0];
        expect(request?.path).toBe('/v1/messages');
        expect(request?.apiKeyHeader).toBe('sk-ant');
        // The Anthropic wire requires the version header; the SDK sets it automatically.
        expect(request?.anthropicVersion).toBe('2023-06-01');
        // The frozen pure function is the authority for the floor; assert against it, not a copy.
        expect(request?.body['max_tokens']).toBe(24576);
        expect(request?.body['max_tokens']).toBe(anthropicMaxTokens(16384));
        expect(request?.body['thinking']).toEqual({ type: 'enabled', budget_tokens: 16384 });
        // Thinking and temperature are mutually exclusive on this protocol.
        expect(request?.body['temperature']).toBeUndefined();

        expect(frames.filter((frame) => frame.type === 'reasoning')).toEqual([
          { type: 'reasoning', delta: '先想' },
        ]);
        expect(frames.filter((frame) => frame.type === 'text')).toEqual([
          { type: 'text', delta: '答案' },
        ]);
        expect(frames.find((frame) => frame.type === 'finish')?.['reason']).toBe('stop');
      } finally {
        await upstream.close();
      }
    });

    it('speaks Anthropic: the medium tier sends max_tokens 12288', async () => {
      const upstream = await startUpstream(() => ({ sse: anthropicSse() }));
      try {
        await collect(
          transport().stream(
            makeTarget({ protocol: 'anthropic', kind: 'llm', modelKey: 'claude-sonnet-4-5' }),
            { apiKey: 'sk-ant', baseUrl: baseUrlFor('anthropic', upstream.root) },
            { messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'medium' },
          ),
        );
        const body = upstream.requests[0]?.body;
        expect(body?.['thinking']).toEqual({ type: 'enabled', budget_tokens: 4096 });
        expect(body?.['max_tokens']).toBe(anthropicMaxTokens(4096));
        expect(body?.['max_tokens']).toBe(12288);
      } finally {
        await upstream.close();
      }
    });

    it('speaks Anthropic: the low tier keeps max_tokens above its 1024 budget', async () => {
      const upstream = await startUpstream(() => ({ sse: anthropicSse() }));
      try {
        await collect(
          transport().stream(
            makeTarget({ protocol: 'anthropic', kind: 'llm', modelKey: 'claude-sonnet-4-5' }),
            { apiKey: 'sk-ant', baseUrl: baseUrlFor('anthropic', upstream.root) },
            { messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'low' },
          ),
        );
        const body = upstream.requests[0]?.body;
        expect(body?.['thinking']).toEqual({ type: 'enabled', budget_tokens: 1024 });
        expect(body?.['max_tokens']).toBe(anthropicMaxTokens(1024));
        expect(body?.['max_tokens']).toBe(9216);
        expect(body?.['max_tokens']).toBeGreaterThan(1024);
      } finally {
        await upstream.close();
      }
    });

    it('speaks Anthropic: reasoning off omits thinking and keeps temperature', async () => {
      const upstream = await startUpstream(() => ({ sse: anthropicSse() }));
      try {
        await collect(
          transport().stream(
            makeTarget({
              protocol: 'anthropic',
              kind: 'llm',
              modelKey: 'claude-sonnet-4-5',
              reasoning: { supported: false, tiers: [] },
            }),
            { apiKey: 'sk-ant', baseUrl: baseUrlFor('anthropic', upstream.root) },
            {
              messages: [{ role: 'user', content: 'hi' }],
              temperature: 0.2,
            },
          ),
        );
        const body = upstream.requests[0]?.body;
        expect(body?.['thinking']).toBeUndefined();
        expect(body?.['temperature']).toBe(0.2);
        expect(body?.['max_tokens']).toBe(anthropicMaxTokens(0));
      } finally {
        await upstream.close();
      }
    });

    it('speaks Anthropic tool use for a non-streaming-shaped tool call', async () => {
      const upstream = await startUpstream(() => ({ sse: anthropicToolSse() }));
      try {
        const frames = await collect(
          transport().stream(
            makeTarget({ protocol: 'anthropic', kind: 'llm', modelKey: 'claude-sonnet-4-5' }),
            { apiKey: 'sk-ant', baseUrl: baseUrlFor('anthropic', upstream.root) },
            {
              messages: [{ role: 'user', content: 'open a file' }],
              tools: [
                {
                  type: 'function',
                  function: {
                    name: 'open_file',
                    parameters: { type: 'object', properties: { path: { type: 'string' } } },
                  },
                },
              ],
            },
          ),
        );
        const fragments = frames
          .filter((frame) => frame.type === 'toolCalls')
          .flatMap((frame) => frame['parts'] as Array<Record<string, unknown>>);
        expect(fragments[0]).toMatchObject({ name: 'open_file' });
        const args = fragments.map((fragment) => fragment['argumentsDelta'] ?? '').join('');
        expect(args).toBe('{"path":"a.txt"}');
        const sentTools = upstream.requests[0]?.body['tools'] as Array<Record<string, unknown>>;
        expect(sentTools?.[0]).toMatchObject({ name: 'open_file' });
      } finally {
        await upstream.close();
      }
    });

    it('speaks Gemini streaming with thinkingConfig and inline image input', async () => {
      const upstream = await startUpstream(() => ({
        sse: geminiSse([{ text: '看', thought: true }, { text: '红色' }]),
      }));
      try {
        const target = makeTarget({
          protocol: 'gemini',
          kind: 'llm',
          modelKey: 'gemini-2.5-flash',
        });
        const frames = await collect(
          transport().stream(
            target,
            { apiKey: 'gm-key', baseUrl: baseUrlFor('gemini', upstream.root) },
            {
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: '这是什么颜色？' },
                    {
                      type: 'image_url',
                      image_url: {
                        url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
                      },
                    },
                  ],
                },
              ],
              reasoningEffort: 'medium',
            },
          ),
        );

        const request = upstream.requests[0];
        expect(request?.path).toContain('/v1beta/models/gemini-2.5-flash:streamGenerateContent');
        expect(request?.path).toContain('alt=sse');
        expect(request?.googleKeyHeader).toBe('gm-key');
        const generationConfig = request?.body['generationConfig'] as Record<string, unknown>;
        expect(generationConfig['thinkingConfig']).toEqual({ thinkingBudget: 4096 });
        // The image arrived as Gemini inline data, not as an OpenAI image_url block.
        const contents = request?.body['contents'] as Array<{
          parts?: Array<Record<string, unknown>>;
        }>;
        const parts = contents?.[0]?.parts ?? [];
        expect(parts.some((part) => 'inlineData' in part)).toBe(true);
        expect(JSON.stringify(parts)).toContain('image/png');

        expect(frames.filter((frame) => frame.type === 'reasoning')).toEqual([
          { type: 'reasoning', delta: '看' },
        ]);
        expect(frames.filter((frame) => frame.type === 'text')).toEqual([
          { type: 'text', delta: '红色' },
        ]);
        expect(frames.find((frame) => frame.type === 'finish')?.['reason']).toBe('stop');
      } finally {
        await upstream.close();
      }
    });

    it('normalises an unversioned Gemini preset base URL to /v1beta', async () => {
      const upstream = await startUpstream(() => ({
        sse: geminiSse([{ text: 'ok' }]),
      }));
      try {
        const frames = await collect(
          transport().stream(
            makeTarget({ protocol: 'gemini', kind: 'llm', modelKey: 'gemini-2.5-flash' }),
            // The official preset is `https://generativelanguage.googleapis.com` with no
            // `/v1beta`; the request must still land on the versioned path.
            { apiKey: 'gm-key', baseUrl: upstream.root },
            { messages: [{ role: 'user', content: 'hi' }] },
          ),
        );
        expect(upstream.requests[0]?.path).toContain(
          '/v1beta/models/gemini-2.5-flash:streamGenerateContent',
        );
        expect(frames.some((frame) => frame.type === 'text')).toBe(true);
      } finally {
        await upstream.close();
      }
    });

    it('speaks Gemini tool calls from functionCall parts', async () => {
      const upstream = await startUpstream(() => ({
        sse: geminiSse([
          { functionCall: { name: 'open_file', args: { path: 'a.txt' } } },
        ]),
      }));
      try {
        const frames = await collect(
          transport().stream(
            makeTarget({ protocol: 'gemini', kind: 'llm', modelKey: 'gemini-2.5-flash' }),
            { apiKey: 'gm-key', baseUrl: baseUrlFor('gemini', upstream.root) },
            {
              messages: [
                { role: 'system', content: '你是一个助手' },
                { role: 'user', content: 'open a file' },
              ],
              tools: [
                {
                  type: 'function',
                  function: {
                    name: 'open_file',
                    parameters: { type: 'object', properties: { path: { type: 'string' } } },
                  },
                },
              ],
            },
          ),
        );
        const fragments = frames
          .filter((frame) => frame.type === 'toolCalls')
          .flatMap((frame) => frame['parts'] as Array<Record<string, unknown>>);
        expect(fragments.some((fragment) => fragment['name'] === 'open_file')).toBe(true);
        const args = fragments.map((fragment) => fragment['argumentsDelta'] ?? '').join('');
        expect(args).toBe('{"path":"a.txt"}');
        // The declarations reached the wire in Gemini's `functionDeclarations` shape, and the
        // system turn became `systemInstruction`, not a `contents` message.
        const body = upstream.requests[0]?.body;
        const tools = body?.['tools'] as Array<Record<string, unknown>> | undefined;
        expect(Array.isArray(tools)).toBe(true);
        expect(tools?.[0]).toHaveProperty('functionDeclarations');
        expect(JSON.stringify(tools?.[0]?.['functionDeclarations'])).toContain('open_file');
        expect(JSON.stringify(body?.['systemInstruction'])).toContain('你是一个助手');
      } finally {
        await upstream.close();
      }
    });

    it('replays an assistant tool call and its result on a second turn', async () => {
      const upstream = await startUpstream(() => ({ sse: OPENAI_SSE }));
      try {
        await collect(
          transport().stream(
            makeTarget({ protocol: 'openai', kind: 'llm', modelKey: 'fixture/replay' }),
            { apiKey: 'k', baseUrl: baseUrlFor('openai', upstream.root) },
            {
              messages: [
                { role: 'user', content: 'read a.txt' },
                {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'open_file', arguments: '{"path":"a.txt"}' },
                    },
                  ],
                },
                { role: 'tool', tool_call_id: 'call_1', content: 'file body' },
                { role: 'user', content: 'summarise' },
              ],
            },
          ),
        );
        const messages = upstream.requests[0]?.body['messages'] as Array<Record<string, unknown>>;
        // The assistant tool call and the tool result reached the wire in OpenAI shape.
        const assistant = messages.find((message) => message['role'] === 'assistant');
        expect(JSON.stringify(assistant?.['tool_calls'])).toContain('open_file');
        const toolMessage = messages.find((message) => message['role'] === 'tool');
        expect(toolMessage?.['tool_call_id']).toBe('call_1');
        expect(JSON.stringify(toolMessage?.['content'])).toContain('file body');
      } finally {
        await upstream.close();
      }
    });

    it('lists models per protocol with the right path and auth', async () => {
      const openaiMock = await startUpstream(() => ({
        json: { object: 'list', data: [{ id: 'gpt-4o-mini' }] },
      }));
      const anthropicMock = await startUpstream(() => ({
        json: {
          data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }],
        },
      }));
      const geminiMock = await startUpstream(() => ({
        json: {
          models: [
            {
              name: 'models/gemini-2.5-flash',
              displayName: 'Gemini 2.5 Flash',
              inputTokenLimit: 1048576,
              outputTokenLimit: 65536,
            },
          ],
        },
      }));
      try {
        const instance = transport();
        const openai = await instance.listModels(
          { protocol: 'openai' },
          { apiKey: 'sk-o' },
          baseUrlFor('openai', openaiMock.root),
        );
        expect(openai?.map((model) => model.modelKey)).toEqual(['gpt-4o-mini']);
        expect(openaiMock.requests[0]?.path).toBe('/v1/models');
        expect(openaiMock.requests[0]?.authorization).toBe('Bearer sk-o');

        const anthropic = await instance.listModels(
          { protocol: 'anthropic' },
          { apiKey: 'sk-a' },
          baseUrlFor('anthropic', anthropicMock.root),
        );
        expect(anthropic?.[0]).toMatchObject({
          modelKey: 'claude-sonnet-4-5',
          displayName: 'Claude Sonnet 4.5',
        });
        expect(anthropicMock.requests[0]?.path).toBe('/v1/models');
        expect(anthropicMock.requests[0]?.apiKeyHeader).toBe('sk-a');

        const gemini = await instance.listModels(
          { protocol: 'gemini' },
          { apiKey: 'gm' },
          baseUrlFor('gemini', geminiMock.root),
        );
        // The `models/` prefix is stripped: a model key is what a request names, not a path.
        expect(gemini?.[0]).toMatchObject({
          modelKey: 'gemini-2.5-flash',
          inputTokenLimit: 1048576,
          outputTokenLimit: 65536,
        });
        expect(geminiMock.requests[0]?.path).toBe('/v1beta/models');
        expect(geminiMock.requests[0]?.googleKeyHeader).toBe('gm');
      } finally {
        await openaiMock.close();
        await anthropicMock.close();
        await geminiMock.close();
      }
    });

    if (options.skipImage !== true) {
      it('generates an OpenAI-compatible image through images/generations', async () => {
        const png = Buffer.from('fake-png-bytes').toString('base64');
        const upstream = await startUpstream(() => ({ json: { data: [{ b64_json: png }] } }));
        try {
          const result = await transport().generateImage(
            makeTarget({ protocol: 'openai', kind: 'image', modelKey: 'fixture/image-model' }),
            { apiKey: 'sk-img', baseUrl: baseUrlFor('openai', upstream.root) },
            { prompt: 'a calm lake', size: '1024x1024' },
          );
          const request = upstream.requests[0];
          expect(request?.path).toBe('/v1/images/generations');
          expect(request?.authorization).toBe('Bearer sk-img');
          expect(request?.body['model']).toBe('fixture/image-model');
          expect(request?.body['prompt']).toBe('a calm lake');
          expect(request?.body['n']).toBe(1);
          expect(request?.body['size']).toBe('1024x1024');
          expect(request?.body['response_format']).toBe('b64_json');
          expect(result.b64).toBe(png);
        } finally {
          await upstream.close();
        }
      });

      it('generates a Gemini image and maps size to an aspect ratio', async () => {
        const png = Buffer.from('gemini-png').toString('base64');
        const upstream = await startUpstream(() => ({
          json: {
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'image/png', data: png } }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 0, totalTokenCount: 3 },
          },
        }));
        try {
          const result = await transport().generateImage(
            makeTarget({
              protocol: 'gemini',
              kind: 'image',
              modelKey: 'gemini-2.5-flash-image',
            }),
            { apiKey: 'gm-img', baseUrl: baseUrlFor('gemini', upstream.root) },
            { prompt: 'a calm lake', size: '1344x768' },
          );
          const request = upstream.requests[0];
          expect(request?.path).toContain(
            '/v1beta/models/gemini-2.5-flash-image:generateContent',
          );
          expect(JSON.stringify(request?.body)).toContain('"aspectRatio":"16:9"');
          expect(result.b64).toBe(png);
          expect(result.mimeType).toContain('image/');
        } finally {
          await upstream.close();
        }
      });

      it('refuses Anthropic image generation with a Chinese kind_unsupported error', async () => {
        const target = makeTarget({
          protocol: 'anthropic',
          kind: 'image',
          modelKey: 'claude-image',
        });
        await expect(
          transport().generateImage(
            target,
            { apiKey: 'sk-ant', baseUrl: 'http://127.0.0.1:1/v1' },
            { prompt: 'a calm lake' },
          ),
        ).rejects.toMatchObject({ code: 'kind_unsupported' });
      });
    }
  });
}