import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { McpClient, Tool as McpToolDefinition } from '@earendil-works/pi-mcp';
import { SkillHarness, diagnoseRunFailure, summarizeCollectedOutput } from './harness.js';
import type { McpServerConnection } from './mcp-tools.js';
import { SkillManifestError } from './skill-manifest.js';

/**
 * Smoke test for the `pi-agent-core` integration.
 *
 * `Agent` only requires a `streamFn`, so it can be constructed and driven without any
 * network call. The fake below returns one fixed assistant message and is duck-typed to
 * the parts of `AssistantMessageEventStream` the agent loop actually consumes (async
 * iteration plus `result()`); importing pi-ai's real stream class would make it a direct
 * dependency for test-only reasons.
 */

const SKILL_MD = [
  '---',
  'name: storyboard-writer',
  'description: Turns a brief into a shot list',
  'prefetchInputs: true',
  'allowedTools:',
  '  - read_file',
  '---',
  '',
  '# Role',
  '',
  'You turn a creative brief into a numbered shot list.',
  '',
  '## Steps',
  '',
  '1. Read /workspace/input/index.json',
  '',
].join('\n');

const BLACKBOARD = {
  version: 1,
  contentHash: 'sha256:abc',
  entries: {},
  assetUris: {},
};

let workspaceDir: string;
let skillDir: string;

beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), 'skill-runner-harness-'));
  skillDir = join(workspaceDir, 'skill');
  await mkdir(skillDir, { recursive: true });
  await mkdir(join(workspaceDir, 'input'), { recursive: true });
  await mkdir(join(workspaceDir, 'output'), { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), SKILL_MD, 'utf8');
  await writeFile(
    join(workspaceDir, 'input', 'blackboard.json'),
    JSON.stringify(BLACKBOARD),
    'utf8',
  );
  await writeFile(join(workspaceDir, 'input', 'index.json'), '{}', 'utf8');
});

afterEach(async () => {
  await rm(workspaceDir, { recursive: true, force: true });
});

function assistantMessage(text: string) {
  return {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text }],
    api: 'faux',
    provider: 'faux',
    model: 'faux-1',
    usage: {
      input: 1_200,
      output: 300,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1_500,
      cost: { input: 0.005, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.007 },
    },
    stopReason: 'stop' as const,
    timestamp: Date.now(),
  };
}

/** Minimal stand-in for `AssistantMessageEventStream`, built on async iteration. */
function fakeStream(message: ReturnType<typeof assistantMessage>) {
  const events = [
    { type: 'start' as const, partial: message },
    { type: 'done' as const, reason: 'stop' as const, message },
  ];
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
    },
    async result() {
      return message;
    },
  };
}

function fakeStreamFn(text = '1. Wide shot of a lighthouse at dusk.'): StreamFn {
  const fn = () => fakeStream(assistantMessage(text));
  return fn as unknown as StreamFn;
}

describe('SkillHarness.create', () => {
  it('accepts a text entry in /workspace/input/index.json without rejecting it', async () => {
    // Entry materials can be media `text`; the sandbox input manifest must accept it just
    // like markdown. This drives the same path the container's harness runs at boot.
    await writeFile(
      join(skillDir, 'SKILL.md'),
      SKILL_MD.replace('prefetchInputs: true', 'prefetchInputs: false'),
      'utf8',
    );
    await writeFile(
      join(workspaceDir, 'input', 'index.json'),
      JSON.stringify({
        target: {
          artifactId: 'target',
          runId: 'run-1',
          nodeId: 'node-1',
          attempt: 0,
          inputHash: 'sha256:deadbeef',
          type: 'text',
          summary: 'a douyin user target',
          storageUri: 's3://bucket/target.txt',
          sizeBytes: 64 * 1024 * 1024,
          downloadUrl: 'http://127.0.0.1:1/none',
        },
      }),
      'utf8',
    );

    const harness = await SkillHarness.create({ workspaceDir, streamFn: fakeStreamFn() });

    // Over the 10 MiB default threshold, so it is deferred (no download) but accepted.
    expect(harness.input.deferred).toHaveLength(1);
    expect(harness.input.deferred[0]?.inputSlot).toBe('target');
  });

  it('injects the SKILL.md body as the leading system message', async () => {
    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn(),
    });

    expect(harness.systemMessage).toContain('# Role');
    expect(harness.systemMessage).toContain('## Steps');
    expect(harness.systemMessage).not.toContain('name: storyboard-writer');
    expect(harness.agent.state.systemPrompt).toBe(harness.systemMessage);

    const first = harness.agent.state.messages[0];
    expect(first?.role).toBe('system');
    expect(harness.skillManifest.frontmatter.allowedTools).toEqual(['read_file']);
    expect(harness.skillManifest.frontmatter.prefetchInputs).toBe(true);
  });

  it('gives the agent only the MCP tools the SKILL.md allow-list names', async () => {
    const client = { callTool: async () => ({ content: [] }), close: async () => {} };
    const connection: McpServerConnection = {
      server: 'files',
      client: client as unknown as McpClient,
      tools: [{ name: 'read_file', inputSchema: {} }, { name: 'delete_file', inputSchema: {} }] as
        McpToolDefinition[],
    };

    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn(),
      mcpConnections: [connection],
    });

    // SKILL.md allows only `read_file`, so `delete_file` must be absent from the agent
    // itself — not merely missing from the prompt.
    expect(harness.agent.state.tools.map((tool) => tool.name)).toEqual([
      'mcp__files__read_file',
    ]);
    expect(harness.mcpContributed).toEqual({ files: ['mcp__files__read_file'] });

    await harness.close();
  });

  it('prepares /workspace/input before the agent can be prompted', async () => {
    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn(),
    });

    expect(harness.input.blackboard.contentHash).toBe('sha256:abc');
    expect(harness.input.index).toEqual({});
    expect(harness.input.prefetched).toEqual([]);
    expect(harness.input.deferred).toEqual([]);
  });

  it('honours a skillDir override', async () => {
    const custom = join(workspaceDir, 'custom-skill');
    await mkdir(custom, { recursive: true });
    await writeFile(
      join(custom, 'SKILL.md'),
      '---\nname: custom\ndescription: d\n---\n\n# Custom role\n',
      'utf8',
    );

    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: custom,
      streamFn: fakeStreamFn(),
    });

    expect(harness.systemMessage).toBe('# Custom role');
  });

  it('fails with the SKILL.md path when the manifest is invalid', async () => {
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: a\n---\n\n# no description\n', 'utf8');

    await expect(
      SkillHarness.create({ workspaceDir, streamFn: fakeStreamFn() }),
    ).rejects.toThrowError(SkillManifestError);
    await expect(
      SkillHarness.create({ workspaceDir, streamFn: fakeStreamFn() }),
    ).rejects.toThrowError(/SKILL\.md:1: missing required frontmatter key "description"/);
  });
});

describe('SkillHarness.run', () => {
  it('runs one prompt through pi-agent-core without any real request', async () => {
    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn('1. Wide shot\n2. Close-up'),
    });

    const result = await harness.run('Write a two-shot storyboard.');

    expect(result.outputText).toBe('1. Wide shot\n2. Close-up');
    const roles = harness.agent.state.messages.map((message) => message.role);
    expect(roles[0]).toBe('system');
    expect(roles).toContain('user');
    expect(roles[roles.length - 1]).toBe('assistant');
  });

  it('exposes steer() as the soft-correction path without throwing while idle', async () => {
    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn(),
    });

    harness.steer('Make shot 2 a close-up.');

    expect(harness.agent.hasQueuedMessages()).toBe(true);
    const queued = harness.agent.peekQueuedMessages();
    expect(queued).toHaveLength(1);
    const queuedMessage = queued[0] as { role: string; content: string };
    expect(queuedMessage.content).toBe('Make shot 2 a close-up.');
  });
});

describe('SkillHarness.collectOutput', () => {
  it('validates the output manifest and returns the collectable inventory', async () => {
    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn(),
    });
    await writeFile(join(workspaceDir, 'output', 'story.md'), '# Story\n', 'utf8');
    await writeFile(
      join(workspaceDir, 'output', 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        summary: 'two shots',
        artifacts: [
          { relativePath: 'story.md', type: 'markdown', mimeType: 'text/markdown' },
        ],
        metrics: {
          promptTokens: 1,
          completionTokens: 2,
          sandboxSeconds: 3,
          modelCalls: 1,
          stepsUsed: 1,
          durationMs: 10,
        },
      }),
      'utf8',
    );

    const summary = summarizeCollectedOutput(await harness.collectOutput());

    expect(summary.manifest.summary).toBe('two shots');
    expect(summary.inventory).toEqual([
      {
        relativePath: 'story.md',
        type: 'markdown',
        mimeType: 'text/markdown',
        sizeBytes: 8,
      },
    ]);
  });
});

describe('SkillHarness metrics', () => {
  it('prices the run from the turns the provider already priced', async () => {
    // The design prints "11.6 s · 2,410 tok · $0.018" on a step card. Duration and tokens were
    // measured all along; the cost was sitting on each assistant message's own `cost.total`
    // and was simply never summed, so every real card was silent on the third field.
    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn('done'),
    });
    await harness.run('write something');
    await writeFile(
      join(workspaceDir, 'output', 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        summary: 's',
        artifacts: [{ relativePath: 'story.md', type: 'markdown', mimeType: 'text/markdown' }],
      }),
      'utf8',
    );
    await writeFile(join(workspaceDir, 'output', 'story.md'), '# Story\n', 'utf8');

    const { manifest } = await harness.collectOutput();

    expect(manifest.metrics.promptTokens).toBe(1_200);
    expect(manifest.metrics.completionTokens).toBe(300);
    expect(manifest.metrics.estimatedCostUsdMicros).toBe(7_000);
  });
});

describe('diagnoseRunFailure', () => {
  it('extracts a stream error from a failed assistant turn', () => {
    const failed = {
      ...assistantMessage(''),
      stopReason: 'error' as const,
      errorMessage: 'upstream 554: gateway failure',
    };
    expect(diagnoseRunFailure([failed])).toEqual({
      streamError: 'upstream 554: gateway failure',
    });
  });

  it('extracts the latest tool error and final assistant explanation when manifest is missing', () => {
    const toolErr = {
      role: 'toolResult' as const,
      toolCallId: 'c1',
      toolName: 'generate_image',
      content: [{ type: 'text' as const, text: 'image generation failed with HTTP 554' }],
      isError: true,
      timestamp: 1,
    };
    const reply = assistantMessage('Image generation failed so cover.png was not written.');
    expect(diagnoseRunFailure([toolErr as unknown as AgentMessage, reply])).toEqual({
      toolError: 'image generation failed with HTTP 554',
      assistantText: 'Image generation failed so cover.png was not written.',
    });
  });
});

describe('type surface', () => {
  it('keeps AgentMessage exported through pi-agent-core', () => {
    const message: AgentMessage = {
      role: 'user',
      content: 'hi',
      timestamp: 0,
    };
    expect(message.role).toBe('user');
  });
});

/**
 * The step ceiling: a tool that never satisfies the model must not burn the whole budget.
 *
 * `maxSteps` is enforced in the harness's `beforeToolCall` hook, so the overflow call is
 * blocked *before* it runs and the agent is aborted — the run stops promptly instead of
 * looping until the sandbox wall-clock timeout.
 */
describe('maxSteps enforcement', () => {
  function toolCallStreamFn(): { fn: StreamFn; calls: () => number } {
    let calls = 0;
    const fn = (() => {
      calls += 1;
      const message = {
        role: 'assistant' as const,
        content: [
          {
            type: 'toolCall' as const,
            id: `call-${String(calls)}`,
            name: 'read_file',
            arguments: { path: '/workspace/input/index.json' },
          },
        ],
        api: 'faux',
        provider: 'faux',
        model: 'faux-1',
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse' as const,
        timestamp: Date.now(),
      };
      return fakeStream(message as unknown as ReturnType<typeof assistantMessage>);
    }) as unknown as StreamFn;
    return { fn, calls: () => calls };
  }

  const dummyTool = {
    name: 'read_file',
    label: 'Read',
    description: 'returns ok',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }], details: undefined }),
  };

  it('aborts a runaway tool loop at maxSteps with a readable error', async () => {
    const { fn, calls } = toolCallStreamFn();
    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fn,
      extraTools: [dummyTool as never],
      maxSteps: 2,
    });

    await expect(harness.run('loop forever')).rejects.toThrow(
      /步骤执行超过安全步数上限（2 步），已自动停止以防止死循环/u,
    );
    // Two tool calls were allowed; the third was blocked before it ran, so the model was
    // asked at most three times and the loop did not run away.
    expect(calls()).toBeLessThanOrEqual(3);
  });
});

/**
 * Anti-idle: a browser skill stuck re-issuing the same call without the page changing is
 * stopped before it burns the whole step budget. A real action changes the call signature and
 * resets the streak, so this only fires on a genuine no-progress loop.
 */
describe('browser anti-idle guard', () => {
  // In a real container the browser tools reach the agent as `mcp__browser__<tool>`; use
  // that exact spelling so the guard is exercised on the path production actually takes.
  const SNAPSHOT_TOOL = 'mcp__browser__browser_snapshot';
  const GOTO_TOOL = 'mcp__browser__browser_goto';

  function repeatedToolCall(name: string, args: Record<string, unknown>): StreamFn {
    let calls = 0;
    const fn = (() => {
      calls += 1;
      const message = {
        role: 'assistant' as const,
        content: [{ type: 'toolCall' as const, id: `call-${String(calls)}`, name, arguments: args }],
        api: 'faux',
        provider: 'faux',
        model: 'faux-1',
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse' as const,
        timestamp: Date.now(),
      };
      return fakeStream(message as unknown as ReturnType<typeof assistantMessage>);
    }) as unknown as StreamFn;
    return fn;
  }

  async function makeHarness(params: {
    skillSubdir: string;
    skillName: string;
    allowedTool: string;
    toolName: string;
    streamFn: StreamFn;
  }): Promise<SkillHarness> {
    const dir = join(workspaceDir, params.skillSubdir);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      [
        '---',
        `name: ${params.skillName}`,
        'description: uses the controlled browser',
        'prefetchInputs: true',
        'allowedTools:',
        `  - ${params.allowedTool}`,
        '---',
        '',
        '# Role',
        'Browse.',
      ].join('\n'),
      'utf8',
    );
    return SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: params.streamFn,
      extraTools: [
        {
          name: params.toolName,
          label: 'Browser tool',
          description: 'returns ok',
          parameters: { type: 'object', properties: {} },
          execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }], details: undefined }),
        } as never,
      ],
    });
  }

  it('stops a repeated identical browser call as no-progress', async () => {
    const harness = await makeHarness({
      skillSubdir: 'browser-skill',
      skillName: 'browser-skill',
      allowedTool: SNAPSHOT_TOOL,
      toolName: SNAPSHOT_TOOL,
      streamFn: repeatedToolCall(SNAPSHOT_TOOL, {}),
    });
    await expect(harness.run('loop')).rejects.toThrow(/页面没有进展/u);
  });

  it('does not stop when the browser action keeps changing', async () => {
    let calls = 0;
    const streamFn = (() => {
      calls += 1;
      if (calls <= 3) {
        const message = {
          role: 'assistant' as const,
          content: [
            {
              type: 'toolCall' as const,
              id: `c-${String(calls)}`,
              name: GOTO_TOOL,
              arguments: { url: `https://example.com/p${String(calls)}` },
            },
          ],
          api: 'faux',
          provider: 'faux',
          model: 'faux-1',
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'toolUse' as const,
          timestamp: Date.now(),
        };
        return fakeStream(message as unknown as ReturnType<typeof assistantMessage>);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    const harness = await makeHarness({
      skillSubdir: 'browser-skill-goto',
      skillName: 'browser-skill-goto',
      allowedTool: GOTO_TOOL,
      toolName: GOTO_TOOL,
      streamFn,
    });

    const result = await harness.run('go');
    expect(result.outputText).toBe('done');
  });
});

describe('SkillHarness — oversized MCP output', () => {
  it('saves text past the 20KiB inline limit under mcp-output and exposes fullOutputPath', async () => {
    const longText = `snapshot-start-${'x'.repeat(30_000)}-snapshot-end`;
    const client = {
      callTool: async () => ({ content: [{ type: 'text', text: longText }] }),
      close: async () => {},
    };
    const connection: McpServerConnection = {
      server: 'files',
      client: client as unknown as McpClient,
      tools: [{ name: 'read_file', inputSchema: {} }] as McpToolDefinition[],
    };

    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn(),
      mcpConnections: [connection],
    });
    try {
      const tool = harness.agent.state.tools.find(
        (candidate) => candidate.name === 'mcp__files__read_file',
      );
      expect(tool).toBeDefined();
      const result = await tool?.execute('call-1', {});
      const details = result?.details as { fullOutputPath?: string; isError?: boolean };
      expect(details.isError).toBe(false);
      expect(details.fullOutputPath).toBeDefined();
      const savedPath = details.fullOutputPath ?? '';
      expect(savedPath).toContain(`${join(workspaceDir, 'mcp-output')}`);

      // The inline text is truncated and points at the saved file; the file holds everything.
      const inlineText = (result?.content[0] as { text?: string } | undefined)?.text ?? '';
      expect(inlineText).toContain('truncated');
      expect(inlineText).toContain(savedPath);
      expect(await readFile(savedPath, 'utf8')).toBe(longText);
    } finally {
      await harness.close();
    }
  });
});
