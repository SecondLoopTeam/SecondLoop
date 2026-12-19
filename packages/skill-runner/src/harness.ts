import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Agent } from '@earendil-works/pi-agent-core';
import type { AgentMessage, AgentTool, StreamFn } from '@earendil-works/pi-agent-core';
import type { McpOutputSaver } from '@earendil-works/pi-mcp';
import type { ArtifactType, OutputManifest } from '@secondloop/core';
import {
  collectOutput,
  type CollectableArtifact,
  type ValidatedOutput,
} from './output-manifest.js';
import {
  loadSkillManifest,
  renderSystemMessage,
  type SkillManifest,
} from './skill-manifest.js';
import { toAgentTools, type McpServerConnection } from './mcp-tools.js';
import {
  DEFAULT_PREFETCH_THRESHOLD_BYTES,
  prepareWorkspaceInput,
  type WorkspaceInputReport,
} from './workspace-input.js';

/**
 * The trusted outer harness that wraps one untrusted Skill process.
 *
 * Week 1 wires four things together: the SKILL.md system message, the `/workspace/input`
 * contract, the MCP tools the Skill is allowed to use, and `/workspace/output/manifest.json`
 * validation. It holds no sandbox control and no callback signing — those arrive with the
 * control-plane adapters.
 */

export const SKILL_DIR_NAME = 'skill';
export const INPUT_DIR_NAME = 'input';
export const OUTPUT_DIR_NAME = 'output';
/** Directory where oversized MCP text results are saved for the model to read back. */
export const MCP_OUTPUT_DIR_NAME = 'mcp-output';

export interface CreateHarnessOptions {
  /** Directory holding `SKILL.md`. Defaults to `<workspaceDir>/skill`. */
  skillDir?: string;
  /** Root that contains `input/` and `output/`. */
  workspaceDir: string;
  /**
   * Stream function handed to `pi-agent-core`. Week 1 has no LLM proxy, so the caller
   * supplies it; tests pass a fake that returns a fixed assistant message.
   */
  streamFn: StreamFn;
  prefetchThresholdBytes?: number;
  /**
   * Connected MCP servers. Their tools are filtered by `SKILL.md`'s `allowedTools`, so a
   * tool the Skill did not grant is absent from the agent rather than merely unmentioned.
   */
  mcpConnections?: readonly McpServerConnection[];
  /**
   * Tools the container provides itself (the image tool, the steering channel). They are
   * filtered by `allowedTools` exactly like MCP tools, so a Skill that did not ask for
   * `generate_image` cannot call it.
   */
  extraTools?: readonly AgentTool[];
  /**
   * Hard ceiling on tool/model loop iterations for one run.
   *
   * A Skill that loops (a tool that never satisfies the model, a retry it cannot break) would
   * otherwise burn the whole wall-clock budget before the sandbox times it out. When the
   * count exceeds this the agent is aborted immediately and `run()` throws a clear error.
   */
  maxSteps?: number;
  /**
   * Where oversized MCP text results are written. Defaults to `<workspaceDir>/mcp-output/`
   * so the model can read the full output back with `read_file` instead of losing the
   * middle of a long snapshot to the 20KiB inline limit.
   */
  saveOutput?: McpOutputSaver;
}

export interface HarnessRunResult {
  /** Concatenated text of the final assistant message. */
  outputText: string;
  messages: AgentMessage[];
}

/** Live loop guard shared between the harness and its `beforeToolCall` hook. */
interface LoopGuard {
  /** Every tool call attempted, including ones the guard blocks. */
  toolCalls: number;
  /** The `maxSteps` ceiling tripped. */
  exceededMaxSteps: boolean;
  /** The ceiling, when the caller set one. */
  maxSteps?: number;
  /** The anti-idle guard tripped. */
  stalled: boolean;
  /** The message the anti-idle guard stopped with. */
  stallReason?: string;
  /** Signature of the last browser tool call (`name` + canonical args). */
  lastBrowserSignature?: string;
  /** How many times that exact browser call has repeated consecutively. */
  browserRepeatStreak: number;
}

/**
 * How many identical consecutive browser calls mean "no progress".
 *
 * A model stuck on a login wall or a broken selector re-issues the same `browser_goto` or
 * `browser_snapshot` with the same arguments; a real action (a click, a fill, a new URL)
 * always changes the signature and resets the streak, so a legitimate sequence never trips it.
 */
const STALL_REPEAT_LIMIT = 5;

/** Canonical JSON so argument key order cannot make the same call look different. */
function canonicalArgs(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(canonicalArgs).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalArgs(record[key])}`)
    .join(',')}}`;
}

/**
 * Whether a tool call is one of the controlled browser tools.
 *
 * MCP tools reach the agent as `mcp__<server>__<tool>` (server `browser`), while a direct
 * extra tool keeps the bare name; both spellings must count so a real container's browser
 * calls are guarded and the bare form in a test is too.
 */
function isBrowserToolName(name: string): boolean {
  return name.startsWith('browser_') || name.startsWith('mcp__browser__');
}

export class SkillHarness {
  readonly skillManifest: SkillManifest;
  readonly systemMessage: string;
  readonly input: WorkspaceInputReport;
  readonly agent: Agent;
  readonly workspaceDir: string;
  /** MCP server name to the tool names it contributed, after `allowedTools` filtering. */
  readonly mcpContributed: Record<string, string[]>;
  private readonly closeMcp: () => Promise<void>;
  /** When this harness was created; the base for `durationMs` and `sandboxSeconds`. */
  private readonly startedAtMs: number = Date.now();
  /** Live counters for the step ceiling and the anti-idle guard, shared with `beforeToolCall`. */
  private readonly guard: LoopGuard;

  private constructor(params: {
    workspaceDir: string;
    skillManifest: SkillManifest;
    systemMessage: string;
    input: WorkspaceInputReport;
    agent: Agent;
    mcpContributed: Record<string, string[]>;
    closeMcp: () => Promise<void>;
    guard: LoopGuard;
  }) {
    this.workspaceDir = params.workspaceDir;
    this.skillManifest = params.skillManifest;
    this.systemMessage = params.systemMessage;
    this.input = params.input;
    this.agent = params.agent;
    this.mcpContributed = params.mcpContributed;
    this.closeMcp = params.closeMcp;
    this.guard = params.guard;
  }

  /**
   * Load `SKILL.md`, prepare `/workspace/input`, and build the Agent whose leading system
   * message is the SKILL.md body. Ordering matters: input preparation can fail on a bad
   * manifest, and that must happen before any model call is possible.
   */
  static async create(options: CreateHarnessOptions): Promise<SkillHarness> {
    const { workspaceDir, streamFn } = options;
    const skillDir = options.skillDir ?? join(workspaceDir, SKILL_DIR_NAME);

    const skillManifest = await loadSkillManifest(skillDir);
    const systemMessage = renderSystemMessage(skillManifest);

    const input = await prepareWorkspaceInput({
      inputDir: join(workspaceDir, INPUT_DIR_NAME),
      manifest: skillManifest,
      prefetchThresholdBytes:
        options.prefetchThresholdBytes ?? DEFAULT_PREFETCH_THRESHOLD_BYTES,
    });

    const saveOutput = options.saveOutput ?? createWorkspaceOutputSaver(workspaceDir);
    const mcp = toAgentTools(options.mcpConnections ?? [], {
      allowedTools: skillManifest.frontmatter.allowedTools,
      saveOutput,
    });

    const allowed = new Set(skillManifest.frontmatter.allowedTools);
    const extras = (options.extraTools ?? []).filter(
      (tool) => allowed.size === 0 || allowed.has(tool.name),
    );

    const guard: LoopGuard = {
      toolCalls: 0,
      exceededMaxSteps: false,
      ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
      stalled: false,
      browserRepeatStreak: 0,
    };

    const agent = new Agent({
      streamFn,
      initialState: {
        systemPrompt: systemMessage,
        tools: [...mcp.tools, ...extras],
      },
      // `beforeToolCall` runs before a tool executes, so `{ block, terminate }` stops the
      // loop *before* doing the blocked work. Two guards share it:
      //  1. `maxSteps` — a hard ceiling on tool calls; at most `maxSteps` actually run.
      //  2. anti-idle — a browser skill stuck re-issuing the same action without the page
      //     changing. A real navigation/click/fill changes the call signature and resets the
      //     streak, so only a genuine no-progress loop trips it.
      beforeToolCall: async (context) => {
        guard.toolCalls += 1;
        if (guard.maxSteps !== undefined && guard.toolCalls > guard.maxSteps) {
          guard.exceededMaxSteps = true;
          // `terminate: true` stops the loop after this batch immediately. We must NOT call
          // `agent.abort()` here: an aborted signal makes the loop replace this blocked
          // result with a plain "Operation aborted" one that lacks `terminate`, which would
          // let the very loop we are stopping keep going.
          return {
            block: true,
            terminate: true,
            reason: `步骤执行超过安全步数上限（${guard.maxSteps} 步），已自动停止以防止死循环`,
          };
        }
        const name = context.toolCall.name;
        if (isBrowserToolName(name)) {
          const signature = `${name}:${canonicalArgs(context.args)}`;
          if (signature === guard.lastBrowserSignature) {
            guard.browserRepeatStreak += 1;
          } else {
            guard.lastBrowserSignature = signature;
            guard.browserRepeatStreak = 1;
          }
          if (guard.browserRepeatStreak > STALL_REPEAT_LIMIT) {
            guard.stalled = true;
            guard.stallReason = `检测到连续 ${String(guard.browserRepeatStreak)} 次相同的浏览器操作且页面没有进展，已自动停止以防止空转`;
            return { block: true, terminate: true, reason: guard.stallReason };
          }
        }
        return undefined;
      },
    });

    return new SkillHarness({
      workspaceDir,
      skillManifest,
      systemMessage,
      input,
      agent,
      mcpContributed: mcp.contributed,
      closeMcp: mcp.close,
      guard,
    });
  }

  /** Run one prompt to completion and return the final assistant text. */
  async run(prompt: string): Promise<HarnessRunResult> {
    await this.agent.prompt(prompt);
    // The step ceiling tripped: the loop was aborted before it could burn the whole budget.
    // Throwing here (not deep in the hook) is what turns it into a readable callback error
    // the operator sees on the card instead of a silent empty artifact or a timeout.
    if (this.guard.exceededMaxSteps) {
      throw new Error(
        `步骤执行超过安全步数上限（${String(this.guard.maxSteps ?? 0)} 步），已自动停止以防止死循环`,
      );
    }
    // The anti-idle guard tripped: the same browser action repeated without progress was
    // stopped instead of burning every remaining step.
    if (this.guard.stalled) {
      throw new Error(
        this.guard.stallReason ??
          '检测到连续重复的浏览器操作且页面没有进展，已自动停止以防止空转',
      );
    }
    return {
      outputText: lastAssistantText(this.agent.state.messages),
      messages: this.agent.state.messages,
    };
  }

  /**
   * Soft steer: `pi-agent-core` injects the message after the current turn's tool calls
   * finish and before the next request, which is the semantics the plan requires.
   */
  steer(instruction: string): void {
    this.agent.steer({ role: 'user', content: instruction, timestamp: Date.now() });
  }

  /** Hard abort: cancels the current run. */
  abort(): void {
    this.agent.abort();
  }

  /**
   * Release every MCP transport. Callers must invoke this in a `finally`: a crashed Skill
   * would otherwise leak the server processes behind these clients.
   */
  async close(): Promise<void> {
    await this.closeMcp();
  }

  /**
   * Validate `/workspace/output/manifest.json` and return the safely collectable files.
   *
   * Metrics are measured here, not read from the manifest: `stepsUsed` and `durationMs`
   * describe what this harness did, and token counts live on the assistant messages. The
   * Skill has no way to know them, so asking it to declare them only makes it guess.
   */
  async collectOutput(): Promise<ValidatedOutput> {
    return collectOutput({
      outputDir: join(this.workspaceDir, OUTPUT_DIR_NAME),
      metrics: this.measureMetrics(),
    });
  }

  private measureMetrics(): OutputManifest['metrics'] {
    const messages = this.agent.state.messages;
    let promptTokens = 0;
    let completionTokens = 0;
    let modelCalls = 0;
    // The provider client already prices each turn; summing its `cost.total` is the only
    // way the card can print the "$0.018" the design shows. Left unsummed, every card was
    // silent on cost even though the numbers were sitting in the message.
    let costUsd = 0;
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      modelCalls += 1;
      promptTokens += message.usage?.input ?? 0;
      completionTokens += message.usage?.output ?? 0;
      costUsd += message.usage?.cost?.total ?? 0;
    }
    const stepsUsed = messages.filter((message) => message.role === 'assistant').length;
    const metrics: OutputManifest['metrics'] = {
      promptTokens,
      completionTokens,
      sandboxSeconds: Math.max(0, Math.round((Date.now() - this.startedAtMs) / 1000)),
      modelCalls: Math.max(1, modelCalls),
      stepsUsed,
      durationMs: Math.max(0, Date.now() - this.startedAtMs),
    };
    // Micros, as the contract names it. Rounded rather than truncated so a fraction of a
    // cent does not silently become free.
    if (costUsd > 0) metrics.estimatedCostUsdMicros = Math.round(costUsd * 1_000_000);
    return metrics;
  }
}

/** The validated manifest and its files, as the control plane will consume them. */
export interface CollectedOutputSummary {
  manifest: OutputManifest;
  artifacts: CollectableArtifact[];
  /** Convenience view for logging: `{ relativePath, type, mimeType, sizeBytes }`. */
  inventory: Array<{
    relativePath: string;
    type: ArtifactType;
    mimeType: string;
    sizeBytes: number;
  }>;
}

export function summarizeCollectedOutput(validated: ValidatedOutput): CollectedOutputSummary {
  return {
    manifest: validated.manifest,
    artifacts: validated.artifacts,
    inventory: validated.artifacts.map((artifact) => ({
      relativePath: artifact.relativePath,
      type: artifact.type,
      mimeType: artifact.mimeType,
      sizeBytes: artifact.sizeBytes,
    })),
  };
}

/**
 * Save oversized MCP output under the workspace so the model can read it back.
 *
 * The filename carries a timestamp and a per-harness counter: two long tool results in the
 * same millisecond must not overwrite each other, and the extension stays inert on disk.
 */
function createWorkspaceOutputSaver(workspaceDir: string): McpOutputSaver {
  const dir = join(workspaceDir, MCP_OUTPUT_DIR_NAME);
  let sequence = 0;
  return async (data, extension) => {
    await mkdir(dir, { recursive: true });
    sequence += 1;
    const safeExtension = /^\.[A-Za-z0-9]{1,8}$/u.test(extension) ? extension : '.txt';
    const filePath = join(
      dir,
      `mcp-output-${String(Date.now())}-${String(sequence)}${safeExtension}`,
    );
    await writeFile(filePath, data);
    return filePath;
  };
}

function lastAssistantText(messages: readonly AgentMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role !== 'assistant') continue;
    const parts: string[] = [];
    for (const block of message.content) {
      if (block.type === 'text') parts.push(block.text);
    }
    return parts.join('');
  }
  return '';
}

/**
 * Extract the real failure reason from an agent transcript when a Skill finishes without
 * producing `/workspace/output/manifest.json`.
 *
 * `pi-agent-core` records a stream/proxy error on the final assistant message rather than
 * throwing from `agent.prompt()`, and a model that hits a tool error (such as an upstream
 * image 554) often explains why it stopped instead of writing a manifest. Without inspecting
 * the transcript, `collectOutput()` hides both behind `ENOENT: output/manifest.json`.
 */
export function diagnoseRunFailure(messages: readonly AgentMessage[]): {
  streamError?: string;
  toolError?: string;
  assistantText?: string;
} {
  let streamError: string | undefined;
  let toolError: string | undefined;
  let assistantText: string | undefined;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (message.role === 'assistant') {
      if (streamError === undefined && message.stopReason === 'error' && message.errorMessage) {
        streamError = message.errorMessage;
      }
      if (assistantText === undefined) {
        const text = message.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map((block) => block.text)
          .join('')
          .trim();
        if (text !== '') assistantText = text;
      }
    } else if (message.role === 'toolResult' && message.isError && toolError === undefined) {
      const text = message.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('')
        .trim();
      if (text !== '') toolError = text;
    }
  }

  return {
    ...(streamError === undefined ? {} : { streamError }),
    ...(toolError === undefined ? {} : { toolError }),
    ...(assistantText === undefined ? {} : { assistantText }),
  };
}
