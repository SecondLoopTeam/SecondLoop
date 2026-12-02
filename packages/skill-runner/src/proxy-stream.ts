import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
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

interface ProxyChunk {
  delta?: string;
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
            messages: context.messages satisfies Message[],
          }),
        });

        if (!response.ok || response.body === null) {
          throw new Error(`LLM proxy responded ${response.status}`);
        }

        stream.push({ type: 'start', partial: message });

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
            if (chunk.usage !== undefined) {
              message.usage.input = chunk.usage.promptTokens ?? message.usage.input;
              message.usage.output = chunk.usage.completionTokens ?? message.usage.output;
            }
          }
        }

        stream.push({ type: 'done', reason: 'stop', message });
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
