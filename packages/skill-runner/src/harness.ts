import { join } from 'node:path';
import { Agent } from '@earendil-works/pi-agent-core';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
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
}

export interface HarnessRunResult {
  /** Concatenated text of the final assistant message. */
  outputText: string;
  messages: AgentMessage[];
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

  private constructor(params: {
    workspaceDir: string;
    skillManifest: SkillManifest;
    systemMessage: string;
    input: WorkspaceInputReport;
    agent: Agent;
    mcpContributed: Record<string, string[]>;
    closeMcp: () => Promise<void>;
  }) {
    this.workspaceDir = params.workspaceDir;
    this.skillManifest = params.skillManifest;
    this.systemMessage = params.systemMessage;
    this.input = params.input;
    this.agent = params.agent;
    this.mcpContributed = params.mcpContributed;
    this.closeMcp = params.closeMcp;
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

    const mcp = toAgentTools(options.mcpConnections ?? [], {
      allowedTools: skillManifest.frontmatter.allowedTools,
    });

    const agent = new Agent({
      streamFn,
      initialState: {
        systemPrompt: systemMessage,
        tools: mcp.tools,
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
    });
  }

  /** Run one prompt to completion and return the final assistant text. */
  async run(prompt: string): Promise<HarnessRunResult> {
    await this.agent.prompt(prompt);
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

  /** Validate `/workspace/output/manifest.json` and return the safely collectable files. */
  async collectOutput(): Promise<ValidatedOutput> {
    return collectOutput({ outputDir: join(this.workspaceDir, OUTPUT_DIR_NAME) });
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
