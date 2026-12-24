import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Message, Tool, ToolCall } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { AgentPhase } from './agent-event-reporter.js';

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
  /**
   * Coarse phase notifications for the canvas (Issue #23 WP5). Fired at transitions only —
   * `analyzing` when a request starts, `generating` on the first text delta, `tool_call` when
   * a tool call appears — never per token. A throwing callback is swallowed: observing a run
   * must never break it.
   */
  onPhase?: (phase: AgentPhase) => void;
  /**
   * The model's vision capability as resolved on the control plane (Issue #25 Cap1).
   *
   * `false` means the model is known text-only, so every request skips image blocks up
   * front (`SECONDLOOP_SUPPORTS_VISION` carries this into the container; the option is for
   * tests). `true`/`unknown` keep sending images and rely on the runtime rejection latch.
   */
  supportsVision?: 'true' | 'false' | 'unknown';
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

/** Chinese guidance shown to the agent after the upstream model rejects images. */
export const VISION_UNSUPPORTED_NOTICE =
  '当前模型不支持看图，请改用增强结构化快照（browser_snapshot）继续任务。';

/**
 * The model's resolved vision verdict: an explicit option (tests), else the env the sandbox
 * injected (`SECONDLOOP_SUPPORTS_VISION`), else `unknown`. An empty env value is `unknown`.
 */
function resolveSupportsVision(
  value: 'true' | 'false' | 'unknown' | undefined,
): 'true' | 'false' | 'unknown' {
  if (value === 'true' || value === 'false') return value;
  const raw = typeof process !== 'undefined' ? process.env.SECONDLOOP_SUPPORTS_VISION : undefined;
  return raw === 'true' || raw === 'false' ? raw : 'unknown';
}

export function createProxyStreamFn(options: ProxyStreamOptions): StreamFn {
  // One-way latch: once the upstream rejects a request carrying images, every later turn
  // strips them up front instead of colliding with the same 400/422 again and again. A
  // model already known to be text-only starts latched, so its very first request carries no
  // image and no pointless rejection round-trip is ever made.
  let visionUnsupported = resolveSupportsVision(options.supportsVision) === 'false';

  return (model, context) => {
    const stream = createAssistantMessageEventStream();

    void (async () => {
      const message = emptyAssistantMessage(model.provider, model.id);

      const toolsPayload = (() => {
        // Tool declarations travel on the transcript's system messages as ordered deltas,
        // not on the context. Replay every system message the same way `pi-ai`'s
        // `getCurrentTools` does: removals first, then additions (a re-add overwrites in
        // place). Without this the model has no schema to call into and prints its call
        // syntax as text, so the run ends with no manifest written.
        const declared = new Map<string, Tool>();
        for (const transcriptMessage of context.messages) {
          if (transcriptMessage.role !== 'system') continue;
          for (const removed of transcriptMessage.toolsRemoved ?? []) {
            declared.delete(removed.name);
          }
          for (const added of transcriptMessage.toolsAdded ?? []) {
            declared.set(added.name, added);
          }
        }
        const tools = [...declared.values()];
        return tools.length === 0
          ? {}
          : {
              tools: tools.map((tool) => ({
                type: 'function',
                function: {
                  name: tool.name,
                  description: tool.description ?? '',
                  parameters: tool.parameters ?? { type: 'object', properties: {} },
                },
              })),
            };
      })();

      /** Fire a coarse phase transition; a throwing observer is swallowed. */
      const emitPhase = (phase: AgentPhase): void => {
        try {
          options.onPhase?.(phase);
        } catch {
          // Observing a run must never change it.
        }
      };

      /**
       * Send one request. Returns `{ kind: 'vision_error' }` when the upstream rejected
       * the images before producing any content, so the caller can retry stripped.
       */
      const runAttempt = async (includeImages: boolean): Promise<
        { kind: 'done' } | { kind: 'vision_error'; detail: string }
      > => {
        const converted = toOpenAiMessages(context.messages, { includeImages });
        const requestMessages = visionUnsupported
          ? withVisionFallbackNotice(converted.messages)
          : converted.messages;

        emitPhase('analyzing');
        const response = await fetch(options.proxyUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${options.token}`,
          },
          body: JSON.stringify({
            modelRef: options.modelRef,
            messages: requestMessages,
            ...toolsPayload,
          }),
        });

        if (!response.ok || response.body === null) {
          const detail = await response.text().catch(() => '');
          // Only an explicit image/vision-unsupported error on a 400/422 triggers the
          // downgrade. An unrelated 400/422 (context length, bad params) must surface as a
          // real error, and a 401/403/429/5xx gateway failure must never strip images
          // permanently just because its body happens to contain "image" and "unsupported".
          const statusAllowsVisionRejection = response.status === 400 || response.status === 422;
          if (
            includeImages &&
            converted.hasImages &&
            statusAllowsVisionRejection &&
            isVisionUnsupportedErrorText(detail)
          ) {
            return { kind: 'vision_error', detail: detail || `HTTP ${String(response.status)}` };
          }
          throw new Error(
            `LLM proxy responded ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 512)}`}`,
          );
        }

        // `start` is delayed until the first non-error frame: a vision rejection arrives as
        // an SSE error frame on an HTTP 200 response, and emitting `start` first would leave
        // a half-open assistant turn that a clean retry cannot replace.
        let started = false;
        const pushStart = (): void => {
          if (started) return;
          started = true;
          stream.push({ type: 'start', partial: message });
        };

        // Fragments are keyed by the provider's tool-call index, not by arrival order:
        // parallel calls interleave, and one call's arguments can span several frames.
        const toolSlots = new Map<number, { id: string; name: string; argumentsText: string }>();
        let sawToolCalls = false;
        let generationPhaseSent = false;
        let toolCallPhaseSent = false;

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
            if (chunk.error !== undefined) {
              if (
                includeImages &&
                converted.hasImages &&
                !started &&
                isVisionUnsupportedErrorText(chunk.error)
              ) {
                await reader.cancel().catch(() => undefined);
                return { kind: 'vision_error', detail: chunk.error };
              }
              throw new Error(chunk.error);
            }
            pushStart();
            if (chunk.delta !== undefined) {
              if (!generationPhaseSent) {
                generationPhaseSent = true;
                emitPhase('generating');
              }
              message.content = [{ type: 'text', text: `${textOf(message)}${chunk.delta}` }];
              stream.push({
                type: 'text_delta',
                contentIndex: 0,
                delta: chunk.delta,
                partial: message,
              });
            }
            if (chunk.toolCalls !== undefined) {
              if (!toolCallPhaseSent) {
                toolCallPhaseSent = true;
                emitPhase('tool_call');
              }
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

        pushStart();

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
        return { kind: 'done' };
      };

      try {
        let outcome = await runAttempt(!visionUnsupported);
        if (outcome.kind === 'vision_error') {
          // One retry with every image stripped. The latch makes this a one-time event for
          // the whole job: later turns never send an image_url again. This is also the one
          // moment a *real* downgrade is confirmed, so the execution record is told about it
          // (Issue #25 Cap1) — a silent downgrade is exactly what the bug report was about.
          visionUnsupported = true;
          emitPhase('vision_downgraded');
          outcome = await runAttempt(false);
          if (outcome.kind === 'vision_error') {
            throw new Error(`LLM proxy rejected images even after stripping: ${outcome.detail}`);
          }
        }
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
interface OpenAiTextPart {
  type: 'text';
  text: string;
}

interface OpenAiImageUrlPart {
  type: 'image_url';
  image_url: { url: string };
}

type OpenAiContentPart = OpenAiTextPart | OpenAiImageUrlPart;

interface ConvertMessagesOptions {
  /** When false, every image block is dropped and its text keeps a Chinese notice. */
  includeImages: boolean;
}

function toOpenAiMessages(
  messages: Message[],
  options: ConvertMessagesOptions,
): { messages: unknown[]; hasImages: boolean } {
  const out: unknown[] = [];
  let hasImages = false;
  let index = 0;

  while (index < messages.length) {
    const message = messages[index];
    if (message === undefined) break;

    if (message.role === 'system') {
      const text = typeof message.content === 'string' ? message.content : textOfMessage(message.content);
      out.push({ role: 'system', content: text });
      index += 1;
      continue;
    }
    if (message.role === 'user') {
      const converted = convertUserContent(message.content, options.includeImages);
      if (converted.hasImage) hasImages = true;
      out.push({ role: 'user', content: converted.content });
      index += 1;
      continue;
    }
    if (message.role === 'assistant') {
      const text = textOfMessage(message.content);
      const calls = message.content.filter((part) => part.type === 'toolCall');
      if (calls.length === 0) {
        out.push({ role: 'assistant', content: text });
        index += 1;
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
      index += 1;
      continue;
    }

    // Consecutive tool results belong to one assistant tool-call batch: all `role: "tool"`
    // messages must come first, and the attached images follow as one `role: "user"` message
    // (the shape pi-ai's openai-completions adapter emits). Inserting a user message between
    // tool results would break providers that require the batch to be contiguous.
    const imageParts: OpenAiImageUrlPart[] = [];
    let cursor = index;
    for (
      ;
      cursor < messages.length && messages[cursor]?.role === 'toolResult';
      cursor += 1
    ) {
      const toolResult = messages[cursor];
      if (toolResult === undefined || toolResult.role !== 'toolResult') continue;
      const text = textOfMessage(toolResult.content);
      const toolImages = imagePartsOf(toolResult.content);
      if (toolImages.length > 0) hasImages = true;
      let content = text;
      if (toolImages.length > 0) {
        if (options.includeImages) {
          if (content.trim() === '') content = '(see attached image)';
          imageParts.push(...toolImages);
        } else {
          content = appendNotice(content, VISION_UNSUPPORTED_NOTICE);
        }
      }
      // Tool results are replayed one message per call; the API pairs them by tool_call_id.
      out.push({
        role: 'tool',
        tool_call_id: toolResult.toolCallId,
        content,
      });
    }
    // An unrecognised role makes the inner loop consume nothing; advance anyway so a
    // malformed transcript can never spin forever.
    if (cursor === index) {
      index += 1;
      continue;
    }
    index = cursor;
    if (imageParts.length > 0) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Attached image(s) from tool result:' },
          ...imageParts,
        ],
      });
    }
  }
  return { messages: out, hasImages };
}

function convertUserContent(
  content: unknown,
  includeImages: boolean,
): { content: string | OpenAiContentPart[]; hasImage: boolean } {
  if (typeof content === 'string') return { content, hasImage: false };
  if (!Array.isArray(content)) return { content: '', hasImage: false };

  const text = textOfMessage(content);
  const imageParts: OpenAiImageUrlPart[] = [];
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue;
    if ((part as { type?: unknown }).type === 'image') {
      const image = part as { data?: unknown; mimeType?: unknown };
      if (typeof image.data === 'string' && typeof image.mimeType === 'string') {
        imageParts.push(imageUrlPart(image.mimeType, image.data));
      }
    }
  }
  if (imageParts.length === 0) return { content: text, hasImage: false };
  if (!includeImages) {
    return { content: appendNotice(text, VISION_UNSUPPORTED_NOTICE), hasImage: true };
  }
  const parts: OpenAiContentPart[] = [];
  if (text !== '') parts.push({ type: 'text', text });
  parts.push(...imageParts);
  return { content: parts, hasImage: true };
}

function imagePartsOf(content: unknown): OpenAiImageUrlPart[] {
  if (!Array.isArray(content)) return [];
  const parts: OpenAiImageUrlPart[] = [];
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue;
    if ((part as { type?: unknown }).type !== 'image') continue;
    const image = part as { data?: unknown; mimeType?: unknown };
    if (typeof image.data !== 'string' || typeof image.mimeType !== 'string') continue;
    parts.push(imageUrlPart(image.mimeType, image.data));
  }
  return parts;
}

function imageUrlPart(mimeType: string, data: string): OpenAiImageUrlPart {
  return {
    type: 'image_url',
    image_url: { url: `data:${mimeType};base64,${data}` },
  };
}

function appendNotice(text: string, notice: string): string {
  const trimmed = text.trimEnd();
  return trimmed === '' ? `[系统提示] ${notice}` : `${trimmed}\n\n[系统提示] ${notice}`;
}

/**
 * Add the fallback guidance to the system prompt of a degraded request. It is derived on
 * each request from the original transcript, so it never accumulates across turns.
 */
function withVisionFallbackNotice(messages: unknown[]): unknown[] {
  const notice = `当前模型不支持看图：图像输入已自动降级，${VISION_UNSUPPORTED_NOTICE}`;
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue;
    const record = message as { role?: unknown; content?: unknown };
    if (record.role === 'system' && typeof record.content === 'string') {
      record.content = `${record.content}\n\n[系统提示] ${notice}`;
      return messages;
    }
  }
  return [{ role: 'system', content: `[系统提示] ${notice}` }, ...messages];
}

/**
 * Whether an upstream error says the model cannot accept image input.
 *
 * Deliberately narrow, and kept in lockstep with `visionUnsupportedBody` in the control
 * plane's settings-routes: every pattern names an explicit capability rejection. An image
 * that was merely too large, malformed or unreadable (`Invalid image: exceeds 5MB`,
 * `Invalid image format/data`, a download error) is bad input, not "no vision", and must
 * never lock a multimodal model into plain-text mode.
 */
export function isVisionUnsupportedErrorText(text: string): boolean {
  const lower = text.toLowerCase();
  const mentionsImage = /(?:image|vision|multimodal|modality|图片|图像|视觉|看图)/u.test(lower);
  const textOnly = /text[\s_-]?only/u.test(lower);
  if (!mentionsImage && !textOnly) return false;
  const unsupported =
    /(?:unsupported|not\s+support(?:s|ed)?|doesn't\s+support|invalid[^\n]{0,25}content[\s_-]*type|unknown\s+variant[^\n]{0,80}image|only[^\n]{0,20}text|不支持(?:图片|图像|视觉|多模态)|无法识别(?:图片|图像))/u.test(
      lower,
    );
  return unsupported || textOnly;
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
