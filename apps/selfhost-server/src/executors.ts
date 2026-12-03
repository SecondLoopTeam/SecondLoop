import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { loadSkillManifest, renderSystemMessage } from '@secondloop/skill-runner';
import type { ArtifactEnvelope, ArtifactType, NodeBudget } from '@secondloop/core';
import type { NodeExecutionContext, NodeOutcome } from '@secondloop/core';
import type { Dependencies } from './deps.js';

/**
 * The two execution tiers.
 *
 * `fast` runs in-process against the model gateway: no container, no filesystem, no
 * callback. It exists for nodes whose whole job is one model turn (pick a variant,
 * summarise, classify), where paying container startup would dominate the runtime.
 *
 * `agentic` dispatches a sandbox job and waits for the signed callback. The wait is the
 * caller's problem — the durable layer turns it into a `step.waitForEvent` — so this
 * module only starts the job and reports that it started.
 */

// Image generation is the slowest node the golden flow runs: one call takes 30-90s in the
// common case and has been observed near 6 minutes when the provider queues it, on top of
// the turns that write the manifest. 180s could not contain that, so a well-behaved image
// node was reported as a timeout. The wall clock is not the only guard — steps and tokens
// are capped too — so a generous timeout does not buy a runaway run.
export const DEFAULT_BUDGET: NodeBudget = { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 };

function budgetFor(context: NodeExecutionContext): NodeBudget {
  return context.planned.node.budget ?? DEFAULT_BUDGET;
}

/**
 * Loads the node's SKILL.md and returns its body as a system message.
 *
 * A fast node used to be told only its skill's *name* (`Skill: brief-writer@1`), which the
 * model cannot act on — it wrote whatever the name suggested. The skill body is the
 * instruction set, so a node that declares one must actually receive it. A node pointing at
 * a skill that is not on disk keeps the old name-only behaviour rather than failing, because
 * `skills/` is optional for a bare graph.
 */
async function loadSkillSystemMessage(
  deps: Dependencies,
  skillId: string,
): Promise<string | null> {
  const manifest = await loadSkillManifest(join(deps.config.skillsRoot, skillId)).catch(() => null);
  if (manifest === null) return null;
  const body = renderSystemMessage(manifest);
  return body === '' ? null : body;
}

/** Builds the message the fast tier sends: blackboard, upstream summaries, steer. */
function buildMessages(context: NodeExecutionContext, skillBody: string | null): unknown[] {
  const node = context.planned.node;
  const lines: string[] = [`Node: ${node.id}`];
  if (skillBody === null) lines.unshift(`Skill: ${node.skillId}@${node.skillVersion}`);

  const blackboardEntries = Object.entries(context.blackboard.entries);
  if (blackboardEntries.length > 0) {
    lines.push('Blackboard:');
    for (const [key, value] of blackboardEntries) {
      lines.push(`- ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
    }
  }

  if (context.planned.upstreamArtifacts.length > 0) {
    lines.push('Upstream artifacts:');
    for (const artifact of context.planned.upstreamArtifacts) {
      lines.push(`- ${artifact.nodeId} (${artifact.type}): ${artifact.summary}`);
    }
  }

  const config = node.config as Record<string, unknown>;
  const instruction = config['instruction'];
  if (typeof instruction === 'string' && instruction !== '') {
    lines.push(`Instruction: ${instruction}`);
  }

  if (context.revisionInstructions.length > 0) {
    lines.push('Operator corrections (apply all of them):');
    for (const steer of context.revisionInstructions) lines.push(`- ${steer}`);
  }

  return [{ role: 'user', content: lines.join('\n') }];
}

/**
 * Persist a fast node's output.
 *
 * The bytes must land in storage even though the producing node ran in-process: a
 * downstream sandbox node receives its inputs as downloadable URLs, and an in-memory
 * artifact would make it fail with "object not found" only once the *next* node starts.
 */
/**
 * Decides the artifact type and extension for a fast node's raw output.
 *
 * A model asked for JSON frequently wraps it in a ```json fence. The fence is stripped
 * rather than stored, because the downstream node reads this file expecting JSON and a
 * fenced body fails to parse.
 */
function classifyFastOutput(
  skillId: string,
  raw: string,
): { text: string; type: ArtifactType; extension: string } {
  const text = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/u.exec(text);
  const body = fenced?.[1] === undefined ? text : fenced[1].trim();
  const looksJson = body.startsWith('{') || body.startsWith('[');
  if (looksJson) {
    try {
      JSON.parse(body);
      return { text: body, type: 'json', extension: 'json' };
    } catch {
      // Not JSON after all; fall through and keep it as prose.
    }
  }
  return { text: body, type: 'markdown', extension: 'md' };
}

async function persistFastArtifact(
  deps: Dependencies,
  context: NodeExecutionContext,
  params: { text: string; type: ArtifactType; extension: string },
): Promise<ArtifactEnvelope> {
  const body = Buffer.from(params.text, 'utf8');
  const digest = createHash('sha256').update(body).digest('hex');
  // The key carries the input hash: re-running the same node with different inputs must
  // not overwrite the earlier bytes, or a downstream node that planned against the old
  // envelope downloads the new file and trips its declared-size check.
  const key = `runs/${context.runId}/${context.planned.node.id}-${context.planned.inputHash.slice(0, 12)}.${params.extension}`;
  // `putObject` takes an ArrayBuffer, not a Buffer view: passing the Buffer would send
  // whatever the view happens to point at rather than the bytes written.
  const bytes = new Uint8Array(body).buffer;
  const storageUri = await deps.storage.putObject(key, bytes, 'text/markdown');

  return {
    artifactId: `artifact-${context.runId}-${context.planned.node.id}-${digest.slice(0, 12)}`,
    runId: context.runId,
    nodeId: context.planned.node.id,
    attempt: 1,
    inputHash: context.planned.inputHash,
    type: params.type,
    // The summary is what downstream prompts and result cards read, so it must stand on
    // its own: a truncated first line beats an opaque storage key.
    summary: params.text.slice(0, 400),
    storageUri,
    sizeBytes: body.byteLength,
  };
}

export async function executeFastNode(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<NodeOutcome> {
  const node = context.planned.node;
  const modelRef =
    typeof (node.config as Record<string, unknown>)['model'] === 'string'
      ? ((node.config as Record<string, unknown>)['model'] as string)
      : deps.config.llm.defaultModel;

  try {
    const skillBody = await loadSkillSystemMessage(deps, node.skillId);
    const messages = buildMessages(context, skillBody);
    const result = await deps.llmGateway.invokeFastNode({
      actorId: deps.config.actorId,
      modelRef,
      messages: skillBody === null ? messages : [{ role: 'system', content: skillBody }, ...messages],
      budget: budgetFor(context),
      onDelta: async () => {},
    });

    // A fast node's deliverable is whatever its skill writes. Only the generic writer
    // produces prose; a structured skill (a note, a plan) emits JSON, and recording it as
    // markdown would hand the next node a file whose declared type contradicts its body.
    const output = classifyFastOutput(node.skillId, result.outputText);
    return {
      status: 'succeeded',
      artifact: await persistFastArtifact(deps, context, output),
      usage: result.usage,
    };
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Start a sandbox job. Returns the job id so the caller can memoize it; the artifact
 * itself arrives later over the callback and is read back from `sandbox_results`.
 */
export async function startSandboxNode(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<{ jobId: string; sandboxSessionId?: string }> {
  const node = context.planned.node;
  const attempt = 1;
  const budget = budgetFor(context);

  const llmProxyToken = await deps.llmGateway.issueSandboxProxyToken({
    actorId: deps.config.actorId,
    runId: context.runId,
    nodeId: node.id,
    attempt,
    budget,
  });

  const dispatched = await deps.sandbox.dispatchSkillJob({
    runId: context.runId,
    nodeId: node.id,
    attempt,
    skillUri: `skill://${node.skillId}`,
    inputIndex: context.planned.upstreamArtifacts,
    blackboardSnapshot: context.blackboard,
    budget,
    llmProxyToken,
    callbackUrl: `${deps.config.publicBaseUrl}/api/internal/sandbox-callback`,
    // Derived, not random: a replayed dispatch of the same attempt must present the same
    // secret, or the callback from the first container would fail verification.
    callbackSecret: `${deps.config.signingSecret}:${context.runId}:${node.id}:${attempt}`,
    lifecycleMode: 'ephemeral',
  });

  await deps.repository.recordActiveJob(context.runId, node.id, attempt, dispatched.jobId);

  return {
    jobId: dispatched.jobId,
    ...(dispatched.sandboxSessionId === undefined
      ? {}
      : { sandboxSessionId: dispatched.sandboxSessionId }),
  };
}
