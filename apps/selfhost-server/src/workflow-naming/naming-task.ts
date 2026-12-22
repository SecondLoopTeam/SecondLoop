import type {
  ModelCapabilities,
  ModelTarget,
  ReasoningEffort,
  SourceAttachment,
} from '@secondloop/core';
import { lowestTier } from '@secondloop/core';
import {
  createModelTransport,
  type ModelTransport,
  type TransportSecret,
} from '@secondloop/adapters-selfhost';
import { buildNamingPrompt, type NamingPromptAttachment } from './prompt.js';
import { resolveNamingReasoning } from './reasoning.js';
import { cleanNamingOutput } from './clean.js';

/**
 * The async naming call for workflow creation (Issue #41 WP1, reworked for Issue #62 / 4B).
 *
 * Names a workflow with one cheap turn on the workspace's default language model, run at its
 * **lowest** reasoning tier through the same three-protocol transport as every other call. The
 * naming result is opportunistic: the caller races it against drafting, so every failure path
 * (no model configured, abort, upstream error, empty body) resolves to `null` instead of throwing
 * into the build.
 *
 * The operator's reasoning tier is deliberately NOT inherited: auto-naming is a one-shot title,
 * not the main build. No `max_tokens` cap is sent either — the provider/model decides, same as
 * every other agent flow.
 *
 * A model with capability metadata uses {@link lowestTier} (`off` for a non-reasoning model,
 * its real floor for a model that cannot stop thinking). A model without metadata — the
 * environment fallback, a hand-added relay model — falls back to the family heuristic in
 * `reasoning.ts`, and a relay that rejects the resulting reasoning parameter is handled by the
 * transport's own strip-retry + process-level latch.
 */

/** The narrow slice of {@link Dependencies} the naming call needs. */
export interface NamingTaskDeps {
  /** The provider/model centre's runtime port (`Dependencies.catalog`). */
  catalog?: {
    resolve(ref: string | 'default:llm' | 'default:image'): Promise<ModelTarget | null>;
    resolveSecret(ref: string | 'default:llm' | 'default:image'): Promise<TransportSecret | null>;
  };
  /** Injected for tests; defaults to a transport over the global fetch. */
  transport?: ModelTransport;
}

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

/**
 * The tier a naming call asks for.
 *
 * A model with real capability metadata answers this question itself; a model without it (the
 * env fallback, an unknown relay model) reuses the family heuristic, expressed as a one-tier
 * capability block so the policy — not this file — still decides the wire value.
 */
export function namingReasoningFor(target: ModelTarget): {
  capabilities: ModelCapabilities;
  reasoningEffort: ReasoningEffort;
} {
  const reasoning = target.capabilities.reasoning;
  if (reasoning.supported && reasoning.tiers.length > 0) {
    return {
      capabilities: target.capabilities,
      reasoningEffort: lowestTier(target.capabilities),
    };
  }
  const plan = resolveNamingReasoning(target.protocol, target.modelKey);
  if (plan.mode === 'omit') {
    return { capabilities: target.capabilities, reasoningEffort: 'default' };
  }
  if (plan.reasoningEffort === 'none') {
    // `off` maps to "send nothing" on the protocols this repo speaks; for a relay that rejects
    // the parameter the transport strips it and latches the pair.
    return {
      capabilities: {
        ...target.capabilities,
        reasoning: { supported: true, tiers: ['off', 'low', 'medium', 'high'] },
      },
      reasoningEffort: 'off',
    };
  }
  return {
    capabilities: {
      ...target.capabilities,
      reasoning: {
        supported: true,
        tiers: ['low', 'medium', 'high'],
        ...(plan.reasoningEffort === 'minimal' ? { floorNote: 'gpt-5-minimal' } : {}),
      },
    },
    reasoningEffort: 'low',
  };
}

/**
 * Ask the workspace's default language model for a short workflow title.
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
    const target = await deps.catalog?.resolve('default:llm').catch(() => null);
    if (target === null || target === undefined) return null;
    const secret = await deps.catalog?.resolveSecret(target.modelId).catch(() => null);
    if (secret === null || secret === undefined) return null;

    const { system, user } = buildNamingPrompt(instruction, toPromptAttachments(attachments));
    const { capabilities, reasoningEffort } = namingReasoningFor(target);
    // The plan is computed against the tier the policy will apply; only its *request* differs
    // from the model's defaults, everything else (temperature, tools) stays off.
    const planningTarget: ModelTarget = { ...target, capabilities };
    const transport = deps.transport ?? createModelTransport();

    const pieces: string[] = [];
    for await (const frame of transport.stream(planningTarget, secret, {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      reasoningEffort,
      // A title must never inherit the operator's sampling temperature either.
      omitTemperature: true,
      signal,
    })) {
      if (frame.type === 'text') pieces.push(frame.delta);
    }

    const cleaned = cleanNamingOutput(pieces.join(''));
    return cleaned === '' ? null : cleaned;
  } catch {
    // Abort, timeout, transport, JSON — all mean "no name", never a build failure.
    return null;
  }
}