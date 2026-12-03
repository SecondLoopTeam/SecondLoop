import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Message, Tool, ToolCall } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';

/**
 * The sandbox's only model egress: a job-scoped proxy token, never a provider API key.
 *
 * The control plane terminates this SSE stream and forwards to the real provider, so the
 * untrusted Skill process can never observe a BYOK key. The token is bound to
 * run/node/attempt and a token budget on the control-plane side.
 */
export interface ProxyStreamOptions {
  proxyUrl: string;
  token: string;
  modelRef: string;
}

interface ProxyToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
}

interface ProxyChunk {
  delta?: string;
  toolCalls?: ProxyToolCallDelta[];
  finishReason?: string;
  done?: boolean;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
  };
  error?: string;
}

export function createProxyStreamFn(options: ProxyStreamOptions): StreamFn {
  return (model, context) => {
    const stream = createAssistantMessageEventStream();

    void (async () => {
      const message = emptyAssistantMessage(model.provider, model.id);

      try {
        const response = await fetch(options.proxyUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${options.token}`,
          },
          body: JSON.stringify({
            modelRef: options.modelRef,
            messages: toOpenAiMessages(context.messages),
            // Tool declarations travel on the transcript's system messages, not on the
            // context. Without forwarding them the model has no schema to call into and
            // prints its call syntax as text, so the run ends with no manifest written.
            ...(() => {
              const declared: Tool[] = [];
              for (const message of context.messages) {
                if (message.role !== 'system' || message.toolsAdded === undefined) continue;
                declared.push(...message.toolsAdded);
              }
              return declared.length === 0
                ? {}
                : {
                    tools: declared.map((tool) => ({
                      type: 'function',
                      function: {
                        name: tool.name,
                        description: tool.description ?? '',
                        parameters: tool.parameters ?? { type: 'object', properties: {} },
                      },
                    })),
                  };
            })(),
          }),
        });

        if (!response.ok || response.body === null) {
          throw new Error(`LLM proxy responded ${response.status}`);
        }

        stream.push({ type: 'start', partial: message });

        // Fragments are keyed by the provider's tool-call index, not by arrival order:
        // parallel calls interleave, and one call's arguments can span several frames.
        const toolSlots = new Map<number, { id: string; name: string; argumentsText: string }>();
        let sawToolCalls = false;

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          // SSE frames are separated by a blank line; a trailing partial frame stays buffered.
          let separator = buffer.indexOf('\n\n');
          while (separator !== -1) {
            const frame = buffer.slice(0, separator);
            buffer = buffer.slice(separator + 2);
            separator = buffer.indexOf('\n\n');
            const chunk = parseFrame(frame);
            if (chunk === null) continue;
            if (chunk.error !== undefined) throw new Error(chunk.error);
            if (chunk.delta !== undefined) {
              message.content = [{ type: 'text', text: `${textOf(message)}${chunk.delta}` }];
              stream.push({
                type: 'text_delta',
                contentIndex: 0,
                delta: chunk.delta,
                partial: message,
              });
            }
            if (chunk.toolCalls !== undefined) {
              for (const fragment of chunk.toolCalls) {
                sawToolCalls = true;
                const slot = toolSlots.get(fragment.index) ?? {
                  id: '',
                  name: '',
                  argumentsText: '',
                };
                if (fragment.id !== undefined) slot.id = fragment.id;
                if (fragment.name !== undefined) slot.name = fragment.name;
                if (fragment.argumentsDelta !== undefined) {
                  slot.argumentsText += fragment.argumentsDelta;
                }
                toolSlots.set(fragment.index, slot);
              }
            }
            if (chunk.usage !== undefined) {
              message.usage.input = chunk.usage.promptTokens ?? message.usage.input;
              message.usage.output = chunk.usage.completionTokens ?? message.usage.output;
            }
          }
        }

        // Tool calls are assembled from fragments and appended only once complete: the
        // agent loop reads them off the final message, and a half-parsed argument object
        // would fail validation for a call the model actually got right.
        if (toolSlots.size > 0) {
          for (const [index, slot] of [...toolSlots.entries()].sort((a, b) => a[0] - b[0])) {
            const call: ToolCall = {
              type: 'toolCall',
              id: slot.id === '' ? `call_${index}` : slot.id,
              name: slot.name,
              arguments: parseArguments(slot.argumentsText),
            };
            const contentIndex = message.content.length;
            message.content = [...message.content, call];
            stream.push({
              type: 'toolcall_end',
              contentIndex,
              toolCall: call,
              partial: message,
            });
          }
        }

        // The loop reads the final message's `stopReason`, not the event's `reason`; a
        // tool-call turn marked "stop" makes it end the run instead of executing the call.
        if (sawToolCalls) message.stopReason = 'toolUse';
        stream.push({
          type: 'done',
          reason: sawToolCalls ? 'toolUse' : 'stop',
          message,
        });
        stream.end(message);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        const failed: AssistantMessage = {
          ...message,
          stopReason: 'error',
          errorMessage: text,
        };
        stream.push({ type: 'error', reason: 'error', error: failed });
        stream.end(failed);
      }
    })();

    return stream;
  };
}

/**
 * Rewrite the agent's internal transcript into the OpenAI chat shape.
 *
 * The two differ in ways that matter: assistant tool calls are `toolCall` content parts
 * here and a `tool_calls` array there, and tool results are `role: "toolResult"` messages
 * here but `role: "tool"` there. Sending the internal shape straight through makes the
 * provider reject the follow-up turn with "Parse message failed", which aborts the run
 * right after the model's first successful tool call.
 */
function toOpenAiMessages(messages: Message[]): unknown[] {
  const out: unknown[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      const text = typeof message.content === 'string' ? message.content : textOfMessage(message.content);
      out.push({ role: 'system', content: text });
      continue;
    }
    if (message.role === 'user') {
      out.push({ role: 'user', content: textOfMessage(message.content) });
      continue;
    }
    if (message.role === 'assistant') {
      const text = textOfMessage(message.content);
      const calls = message.content.filter((part) => part.type === 'toolCall');
      if (calls.length === 0) {
        out.push({ role: 'assistant', content: text });
        continue;
      }
      out.push({
        role: 'assistant',
        content: text === '' ? null : text,
        tool_calls: calls.map((part) => ({
          id: part.id,
          type: 'function',
          function: { name: part.name, arguments: JSON.stringify(part.arguments ?? {}) },
        })),
      });
      continue;
    }
    // Tool results are replayed one message per call; the API pairs them by tool_call_id.
    out.push({
      role: 'tool',
      tool_call_id: message.toolCallId,
      content: textOfMessage(message.content),
    });
  }
  return out;
}

function textOfMessage(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: 'text'; text: string } =>
      typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text',
    )
    .map((part) => part.text)
    .join('');
}

/** A model that emits malformed arguments still produced a call; surface it as `{}`. */
function parseArguments(text: string): ToolCall['arguments'] {
  if (text.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as ToolCall['arguments'])
      : {};
  } catch {
    return {};
  }
}

function parseFrame(frame: string): ProxyChunk | null {
  const dataLines = frame
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim());
  if (dataLines.length === 0) return null;
  const payload = dataLines.join('\n');
  if (payload === '[DONE]') return { done: true };
  return JSON.parse(payload) as ProxyChunk;
}

function emptyAssistantMessage(provider: string, model: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider,
    model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

function textOf(message: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text') parts.push(block.text);
  }
  return parts.join('');
}
