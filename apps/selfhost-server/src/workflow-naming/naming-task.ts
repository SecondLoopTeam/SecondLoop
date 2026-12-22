import type { CredentialResolver } from '@secondloop/adapters-selfhost';
import type { SourceAttachment } from '@secondloop/core';
import { buildNamingPrompt, type NamingPromptAttachment } from './prompt.js';
import { latchKey, resolveNamingReasoning } from './reasoning.js';
import { cleanNamingOutput } from './clean.js';

/**
 * The async naming call for workflow creation (Issue #41 WP1).
 *
 * Names a workflow with one cheap OpenAI-compatible `/chat/completions` call issued directly
 * against the operator's resolved agent endpoint — not through the llm gateway, whose model is
 * frozen at boot. The naming result is opportunistic: the caller races it against drafting, so
 * every failure path (no credential, non-OpenAI protocol, abort, non-2xx, empty body)
 * resolves to `null` instead of throwing into the build.
 *
 * The reasoning knob is decided purely by {@link resolveNamingReasoning}; the operator's
 * `advancedParams.reasoningEffort` is deliberately NOT inherited (it belongs to the main build
 * call, not to a one-shot title). No `max_tokens`/`max_completion_tokens` cap is sent: the
 * provider/model decides, same as every other agent flow. A relay that rejects the field with a 400/422 is handled by
 * stripping `reasoning_effort` once and, on success, latching that endpoint+model in-process so
 * every later naming call to it stops sending the field.
 */

/** The narrow slice of {@link Dependencies} the naming call needs. */
export interface NamingTaskDeps {
  credentialResolver?: Pick<CredentialResolver, 'resolve'>;
}

/**
 * A 400/422 body is only treated as "this relay rejects the reasoning field" when it names one
 * of the reasoning-ish terms. Kept narrow on purpose: a genuine bad-request about an unrelated
 * field must not be retried as if it were the reasoning knob.
 */
const REASONING_REJECTION = /reasoning[\s_-]?effort|\breasoning\b|\bthinking\b/iu;

/**
 * In-process negative latch: an endpoint+model pair that already rejected `reasoning_effort`
 * once, keyed by {@link latchKey}. Process-scoped because a restart is exactly when the operator
 * may have fixed the relay; persistence would keep suppressing the field forever.
 */
const reasoningRejected = new Set<string>();

/** Only names and a summary travel to the model; never an attachment's bytes. */
function toPromptAttachments(
  attachments: readonly SourceAttachment[],
): NamingPromptAttachment[] {
  const out: NamingPromptAttachment[] = [];
  for (const attachment of attachments) {
    if (typeof attachment !== 'object' || attachment === null) continue;
    const name = typeof attachment.name === 'string' ? attachment.name : undefined;
    const mimeType = typeof attachment.mimeType === 'string' ? attachment.mimeType : undefined;
    out.push({
      ...(name === undefined ? {} : { name }),
      ...(mimeType === undefined ? {} : { mimeType }),
    });
  }
  return out;
}

function parseContent(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const message = (choices[0] as { message?: unknown } | undefined)?.message;
  if (typeof message !== 'object' || message === null) return null;
  const content = (message as { content?: unknown }).content;
  if (typeof content !== 'string') return null;
  const cleaned = cleanNamingOutput(content);
  return cleaned === '' ? null : cleaned;
}

/**
 * Ask the configured agent model for a short workflow title.
 *
 * @returns the cleaned title, or `null` when naming is unavailable or produced nothing usable.
 * Never throws: the caller's create path must never be taken down by a title.
 */
export async function runNamingTask(
  deps: NamingTaskDeps,
  instruction: string,
  attachments: readonly SourceAttachment[],
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const cred = await deps.credentialResolver?.resolve('agent');
    if (cred == null) return null;
    // This repo implements only the OpenAI-compatible wire. Another protocol is silently
    // skipped rather than guessed at.
    if (cred.protocol !== 'openai') return null;

    const plan = resolveNamingReasoning(cred.protocol, cred.model);
    const key = latchKey(cred.baseUrl, cred.model);
    const { system, user } = buildNamingPrompt(instruction, toPromptAttachments(attachments));

    const endpoint = `${cred.baseUrl.replace(/\/+$/u, '')}/chat/completions`;
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];

    // No artificial timeout of its own: naming is bounded only by the build job's abort
    // signal (operator stop), same as every other agent flow.
    const send = async (includeReasoning: boolean): Promise<Response> => {
      const reasoningPart =
        includeReasoning && plan.mode !== 'omit' && !reasoningRejected.has(key)
          ? { reasoning_effort: plan.reasoningEffort }
          : {};
      return await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cred.apiKey}`,
        },
        body: JSON.stringify({
          model: cred.model,
          stream: false,
          messages,
          ...reasoningPart,
        }),
        signal,
      });
    };

    const includeReasoning = plan.mode !== 'omit' && !reasoningRejected.has(key);
    let response = await send(includeReasoning);

    if (!response.ok && (response.status === 400 || response.status === 422) && includeReasoning) {
      const detail = await response.text().catch(() => '');
      if (REASONING_REJECTION.test(detail)) {
        // Retry without the field; only a success proves the field was the culprit.
        response = await send(false);
        if (response.ok) reasoningRejected.add(key);
      }
    }

    if (!response.ok) return null;

    const payload: unknown = await response.json().catch(() => null);
    return parseContent(payload);
  } catch {
    // Abort, timeout, transport, JSON — all mean "no name", never a build failure.
    return null;
  }
}
