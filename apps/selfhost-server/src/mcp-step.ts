/**
 * Deterministic MCP step executor (Issue #89 WP2, section 4).
 *
 * A `kind: 'mcp'` step is a direct, in-process tool call — no model turn and no sandbox
 * container — so it costs zero model tokens. This module owns the one thing a deterministic
 * step adds over a raw adapter call: it interpolates the stored `arguments` with the same
 * `{{param:key}}` / `{{asset:name}}` / `{{env:KEY}}` resolution the fast tier uses (single pass,
 * three-layer env precedence), then maps the `McpInvocationResult` into a standard
 * `ArtifactEnvelope` on the step's declared output port.
 *
 * It reuses the executor's persistence + interpolation helpers rather than duplicating them, so
 * a secret decrypted here is registered for the same run-wide scrubbing every other path uses.
 */
import type {
  ArtifactEnvelope,
  InterpolateWarning,
  McpInvocationResult,
  MediaKind,
  NodeExecutionContext,
  NodeOutcome,
  SharedAssetMeta,
  StepNode,
} from '@secondloop/core';
import {
  normalizeBlackboard,
  scrubKnownSecrets,
  scrubPatterns,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  emitEnvironmentSources,
  emitInterpolationWarnings,
  interpolateFastTemplate,
  persistArtifact,
  resolveExplicitParams,
  resolveStepEnvironment,
} from './executors.js';

/** Scrub a step error/output before it is persisted or logged (known values + patterns). */
function scrub(text: string, knownSecrets: readonly string[]): string {
  return scrubPatterns(scrubKnownSecrets(text, [...knownSecrets]));
}

/** Collect every string leaf inside an arguments object (recursively). */
function collectStringLeaves(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') {
    into.push(value);
    return into;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, into);
    return into;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectStringLeaves(item, into);
    }
  }
  return into;
}

/** Map every string leaf through `fn`, preserving object/array shape. */
function mapStringLeaves(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapStringLeaves(item, fn));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = mapStringLeaves(item, fn);
    }
    return out;
  }
  return value;
}

/** Flatten an MCP content-block array into human-readable text (never a raw credential). */
function contentToText(content: McpInvocationResult['content']): string {
  const parts: string[] = [];
  for (const block of content) {
    const type = block['type'];
    if (type === 'text' && typeof block['text'] === 'string') {
      parts.push(block['text']);
      continue;
    }
    if (type === 'resource') {
      const resource = block['resource'];
      if (resource !== null && typeof resource === 'object') {
        const rec = resource as Record<string, unknown>;
        if (typeof rec['text'] === 'string') parts.push(rec['text']);
        else if (typeof rec['uri'] === 'string') parts.push(rec['uri']);
      }
      continue;
    }
    if (type === 'image' || type === 'audio') {
      const mime = typeof block['mimeType'] === 'string' ? block['mimeType'] : type;
      parts.push(`[${type === 'image' ? '图片' : '音频'}内容：${mime}]`);
      continue;
    }
    if (typeof block['text'] === 'string') {
      parts.push(block['text']);
      continue;
    }
    // Opaque/structured block: keep a compact JSON fallback so nothing is silently dropped.
    try {
      parts.push(JSON.stringify(block));
    } catch {
      // ignore unserialisable blocks
    }
  }
  return parts.join('\n').trim();
}

function looksJson(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

function declaredOutputMedia(step: StepNode): MediaKind | undefined {
  return step.outputs[0]?.dataType.media;
}

/**
 * Map an MCP result to the artifact payload. `structuredContent` (when the server emits it)
 * wins and is persisted as `json`; otherwise the text blocks are concatenated and typed by the
 * declared output port, falling back to a JSON sniff so a downstream `json` consumer still
 * reads a parseable body.
 */
function mapResult(result: McpInvocationResult, declared: MediaKind | undefined): {
  text: string;
  media: MediaKind;
} {
  if (result.structured !== undefined) {
    return { text: JSON.stringify(result.structured, null, 2), media: 'json' };
  }
  const text = contentToText(result.content);
  if (declared === 'json' || declared === 'markdown' || declared === 'text') {
    return { text, media: declared };
  }
  return { text, media: looksJson(text) ? 'json' : 'text' };
}

export async function executeMcpStep(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<NodeOutcome> {
  const step = context.planned.node;
  const binding = step.mcp;
  if (binding === undefined) {
    return { status: 'failed', error: `MCP 步骤「${step.label}」缺少工具绑定，无法执行` };
  }
  const execution = deps.mcpExecution;
  if (execution === undefined) {
    return {
      status: 'failed',
      error: 'MCP 运行时尚未装配，无法执行该 MCP 步骤，请检查部署配置',
    };
  }

  let knownSecrets: string[] = [];
  const warnings: InterpolateWarning[] = [];
  try {
    const normalized = normalizeBlackboard(context.blackboard);
    // Every string leaf of the arguments is a candidate `{{env:KEY}}` reference: it both
    // authorises decrypting a referenced secret and drives the three-layer env resolution.
    const argumentStrings = collectStringLeaves(binding.arguments);
    const environment = await resolveStepEnvironment(deps, context, {
      normalized,
      trustedTexts: argumentStrings,
    });
    await emitEnvironmentSources(context, environment);

    const resolved = await resolveExplicitParams(
      deps,
      context,
      normalized,
      argumentStrings,
      argumentStrings,
    );
    warnings.push(...resolved.warnings);
    knownSecrets = [...resolved.knownSecrets, ...Object.values(environment.secrets)];

    const envValues = new Map<string, string>([
      ...Object.entries(environment.plain),
      ...Object.entries(environment.secrets),
    ]);
    const assetByName = new Map(normalized.assets.map((asset) => [asset.name, asset]));
    const interpolatedArguments = mapStringLeaves(binding.arguments, (text) =>
      interpolateFastTemplate(text, envValues, resolved.values, assetByName, warnings),
    ) as Record<string, unknown>;
    await emitInterpolationWarnings(context, warnings);

    const result = await execution.call({
      serverId: binding.serverId,
      toolName: binding.toolName,
      arguments: interpolatedArguments,
      workspaceId: deps.config.workspaceId,
      runId: context.runId,
      nodeId: context.planned.node.id,
      ...(context.itemKey === undefined || context.itemKey === ''
        ? {}
        : { itemKey: context.itemKey }),
      attempt: context.attempt,
    });

    if (result.isError) {
      const detail = scrub(contentToText(result.content).slice(0, 800), knownSecrets);
      return {
        status: 'failed',
        error: `MCP 工具「${binding.toolName}」返回错误：${detail || '（无错误详情）'}。可修正参数后单步重试`,
      };
    }

    const { text, media } = mapResult(result, declaredOutputMedia(step));
    const artifact: ArtifactEnvelope = await persistArtifact(deps, context, {
      text: scrub(text, knownSecrets),
      media,
    });
    return { status: 'succeeded', artifact };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The adapter already maps timeouts / ENOENT / auth failures to actionable Chinese; passing
    // it through (scrubbed) keeps the run's `node_failed` message operator-readable.
    return { status: 'failed', error: scrub(message, knownSecrets) };
  }
}
