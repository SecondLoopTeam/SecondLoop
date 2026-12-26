import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { McpClient, Tool as McpToolDefinition } from '@earendil-works/pi-mcp';
import { SkillHarness, diagnoseRunFailure, summarizeCollectedOutput } from './harness.js';
import { ProgressTracker } from './step-progress.js';
import { buildFailurePayload } from './main.js';
import type { McpServerConnection } from './mcp-tools.js';
import { SkillManifestError } from './skill-manifest.js';
import type { ControlPoller } from './control-poll.js';
import type { StallReport, StepControlCommand } from '@secondloop/core';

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

  it('resolves non-sensitive params in the SKILL.md body, never the frontmatter or a secret (Issue #145)', async () => {
    await writeFile(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: account-writer',
        'description: uses {{param:accountRef}}',
        'prefetchInputs: false',
        'allowedTools:',
        '  - read_file',
        '---',
        '',
        '# Role',
        '',
        '账号：{{param:accountRef}}',
        '密钥：{{param:apiKey}}',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(workspaceDir, 'input', 'blackboard.json'),
      JSON.stringify({
        version: 2,
        contentHash: 'h',
        entries: { accountRef: 'MS4wLjABAAAA' },
        assetUris: {},
        params: [
          { key: 'accountRef', secret: false },
          { key: 'apiKey', secret: true },
        ],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
        assets: [],
      }),
      'utf8',
    );

    const harness = await SkillHarness.create({ workspaceDir, streamFn: fakeStreamFn() });

    expect(harness.systemMessage).toContain('账号：MS4wLjABAAAA');
    expect(harness.systemMessage).not.toContain('{{param:accountRef}}');
    // A secret placeholder is never expanded into the prompt.
    expect(harness.systemMessage).toContain('密钥：{{param:apiKey}}');
    expect(harness.systemMessage).not.toContain('MY_API_KEY_VALUE');
    // The frontmatter is parsed before the body and is never interpolated.
    expect(harness.skillManifest.frontmatter.description).toBe('uses {{param:accountRef}}');
  });

  it('keeps fenced code examples literal while resolving prose, including inline backticks (Issue #145)', async () => {
    await writeFile(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: fence-test',
        'description: uses {{param:accountRef}}',
        'prefetchInputs: false',
        'allowedTools:',
        '  - read_file',
        '---',
        '',
        '# Role',
        '',
        '打开 `{{param:accountRef}}` 主页。',
        '',
        '```ts',
        'const id = "{{param:accountRef}}";',
        '```',
        '',
        '~~~bash',
        'echo "{{param:accountRef}}"',
        '~~~',
        '',
        '密钥：{{param:apiKey}}',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(workspaceDir, 'input', 'blackboard.json'),
      JSON.stringify({
        version: 2,
        contentHash: 'h',
        entries: { accountRef: 'MS4wLjABAAAA' },
        assetUris: {},
        params: [
          { key: 'accountRef', secret: false },
          { key: 'apiKey', secret: true },
        ],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
        assets: [],
      }),
      'utf8',
    );

    const harness = await SkillHarness.create({ workspaceDir, streamFn: fakeStreamFn() });

    // Prose outside a fence is resolved, including a token wrapped in inline single backticks.
    expect(harness.systemMessage).toContain('打开 `MS4wLjABAAAA` 主页。');
    // Both fenced examples (```` ``` ```` and `~~~`) are preserved byte-for-byte.
    expect(harness.systemMessage).toContain('const id = "{{param:accountRef}}";');
    expect(harness.systemMessage).toContain('echo "{{param:accountRef}}"');
    const leftover = harness.systemMessage.match(/\{\{param:accountRef\}\}/gu) ?? [];
    expect(leftover).toHaveLength(2);
    // A secret placeholder in prose stays literal and never leaks its plaintext.
    expect(harness.systemMessage).toContain('密钥：{{param:apiKey}}');
    expect(harness.systemMessage).not.toContain('MY_API_KEY_VALUE');
    // Frontmatter is never part of the body and is never interpolated.
    expect(harness.skillManifest.frontmatter.description).toBe('uses {{param:accountRef}}');
  });

  it('handles fence edge cases: indented, nested-backtick, CRLF and unclosed fences (Issue #145)', async () => {
    // CRLF line endings on disk, an indented ``` fence, a 4-backtick fence wrapping a 3-backtick
    // example line, and a final unclosed ~~~ fence.
    await writeFile(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: fence-edge',
        'description: uses {{param:accountRef}}',
        'prefetchInputs: false',
        'allowedTools:',
        '  - read_file',
        '---',
        '',
        '# Role',
        '',
        '正文：{{param:accountRef}} 与内联 `{{param:accountRef}}`。',
        '',
        '  ```ts',
        '  const a = "{{param:accountRef}}";',
        '  ```',
        '',
        '````md',
        '示例包含 ``` 三反引号',
        '{{param:accountRef}}',
        '````',
        '',
        '~~~',
        '未闭合 fence：',
        '{{param:accountRef}}',
        '',
      ].join('\r\n'),
      'utf8',
    );
    await writeFile(
      join(workspaceDir, 'input', 'blackboard.json'),
      JSON.stringify({
        version: 2,
        contentHash: 'h',
        entries: { accountRef: 'MS4wLjABAAAA' },
        assetUris: {},
        params: [{ key: 'accountRef', secret: false }],
        secretRefs: {},
        assets: [],
      }),
      'utf8',
    );

    const harness = await SkillHarness.create({ workspaceDir, streamFn: fakeStreamFn() });

    // Prose (plain + inline single backticks) is still resolved over CRLF input.
    expect(harness.systemMessage).toContain('正文：MS4wLjABAAAA 与内联 `MS4wLjABAAAA`。');
    // The indented fence and the 4-backtick fence (which contains a 3-backtick example) stay
    // literal, and the unclosed ~~~ fence keeps its tail literal too: three tokens survive.
    expect(harness.systemMessage).toContain('const a = "{{param:accountRef}}";');
    expect(harness.systemMessage).toContain('示例包含 ``` 三反引号');
    const leftover = harness.systemMessage.match(/\{\{param:accountRef\}\}/gu) ?? [];
    expect(leftover).toHaveLength(3);
    expect(harness.skillManifest.frontmatter.description).toBe('uses {{param:accountRef}}');
  });

  it('appends each contributing MCP server instructions to the leading system message', async () => {
    const client = {
      callTool: async () => ({ content: [] }),
      close: async () => {},
      instructions: '  Always call browser_snapshot before clicking.  ',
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

    // SKILL.md first, then the MCP instructions; both on the single leading system message's
    // `content` (proxy-stream only renders content, never `sections`).
    expect(harness.systemMessage.indexOf('# Role')).toBeLessThan(
      harness.systemMessage.indexOf('Always call browser_snapshot before clicking.'),
    );
    expect(harness.systemMessage).not.toContain('  Always call');
    expect(harness.agent.state.systemPrompt).toBe(harness.systemMessage);
    const first = harness.agent.state.messages[0];
    expect(first?.role).toBe('system');
    expect(typeof first?.content === 'string' ? first.content : '').toContain(
      'Always call browser_snapshot before clicking.',
    );
    expect(harness.agent.state.messages.filter((message) => message.role === 'system')).toHaveLength(
      1,
    );

    await harness.close();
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

  it.each([
    ['empty allowedTools', SKILL_MD.replace('allowedTools:\n  - read_file\n', '')],
    [
      'non-empty allowedTools',
      SKILL_MD.replace(
        'allowedTools:\n  - read_file\n',
        'allowedTools:\n  - read_file\n  - write_file\n',
      ),
    ],
  ])('exposes all four MCP gateway meta-tools with %s (Issue #93 P0-1)', async (_label, skill) => {
    await writeFile(join(skillDir, 'SKILL.md'), skill, 'utf8');
    const metaToolNames = [
      'list_mcp_servers',
      'search_mcp_tools',
      'get_mcp_tool_schema',
      'call_mcp_tool',
    ];
    const connection: McpServerConnection = {
      server: 'mcp',
      client: { callTool: async () => ({ content: [] }), close: async () => {} } as unknown as McpClient,
      tools: [
        ...metaToolNames.map((name) => ({ name, inputSchema: {} })),
        // The gateway exemption must not bypass the forbidden admin-tool guard.
        { name: 'list_environment_variables', inputSchema: {} },
      ] as McpToolDefinition[],
    };

    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn(),
      mcpConnections: [connection],
    });

    const expected = metaToolNames.map((name) => `mcp__mcp__${name}`);
    expect(harness.agent.state.tools.map((tool) => tool.name)).toEqual(expected);
    expect(harness.mcpContributed).toEqual({ mcp: expected });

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

  it('still reports the usage and cost measured before a failed run', async () => {
    // Error-path self-证 (Issue #23 WP1): a run that fails to write a manifest must still
    // report what it consumed. `measureMetrics()` is what `main.ts` writes onto the error
    // JSON, so it must read the assistant messages even without a valid output manifest.
    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fakeStreamFn('I could not write the manifest'),
    });
    await harness.run('write something');

    const metrics = harness.measureMetrics();
    expect(metrics.promptTokens).toBe(1_200);
    expect(metrics.completionTokens).toBe(300);
    expect(metrics.estimatedCostUsdMicros).toBe(7_000);
    expect(metrics.stepsUsed).toBe(1);

    const payload = buildFailurePayload(new Error('cannot read output manifest'), harness);
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe('cannot read output manifest');
    expect(payload.metrics.promptTokens).toBe(1_200);
    expect(payload.metrics.completionTokens).toBe(300);
    expect(payload.diagnosis?.assistantText).toBe('I could not write the manifest');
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

  it('only inspects messages from sinceIndex onward (no cross-round toolError)', () => {
    const oldToolErr = {
      role: 'toolResult' as const,
      toolCallId: 'c1',
      toolName: 'read_file',
      content: [{ type: 'text' as const, text: 'ENOENT: no such file or directory' }],
      isError: true,
      timestamp: 1,
    };
    const recovered = {
      role: 'toolResult' as const,
      toolCallId: 'c2',
      toolName: 'write_file',
      content: [{ type: 'text' as const, text: 'Wrote manifest' }],
      isError: false,
      timestamp: 2,
    };
    const reply = assistantMessage('Fixed the manifest.');
    const messages = [
      oldToolErr as unknown as AgentMessage,
      recovered as unknown as AgentMessage,
      reply as unknown as AgentMessage,
    ];

    expect(diagnoseRunFailure(messages)).toEqual({
      toolError: 'ENOENT: no such file or directory',
      assistantText: 'Fixed the manifest.',
    });
    expect(diagnoseRunFailure(messages, 2)).toEqual({
      assistantText: 'Fixed the manifest.',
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
 * No fixed step ceiling (Issue #23 WP1).
 *
 * A legitimately long browsing task can make far more than 45 tool calls. The old harness
 * aborted at a fixed count; now it must keep going until the model itself stops, because
 * cost is bounded by cumulative tokens and the active wall-clock instead.
 */
describe('no fixed step ceiling', () => {
  function longToolStreamFn(turns: number): { fn: StreamFn; calls: () => number } {
    let calls = 0;
    const fn = (() => {
      calls += 1;
      if (calls <= turns) {
        const message = {
          role: 'assistant' as const,
          content: [
            {
              type: 'toolCall' as const,
              id: `call-${String(calls)}`,
              name: 'read_file',
              arguments: { path: `/workspace/input/page-${String(calls)}.json` },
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
      }
      return fakeStream(assistantMessage('done after many calls'));
    }) as unknown as StreamFn;
    return { fn, calls: () => calls };
  }

  const dummyTool = {
    name: 'read_file',
    label: 'Read',
    description: 'returns ok',
    parameters: { type: 'object', properties: {} },
    // A changing result each call: this test pins the *step-count* ceiling (Issue #23 WP1),
    // not the no-progress guard, so it must look like genuine forward work — a constant
    // result would (correctly) trip the Issue #23 WP2 result-state guard instead.
    execute: async (_id: string, params: unknown) => {
      const path =
        params !== null && typeof params === 'object'
          ? String((params as { path?: unknown }).path ?? '')
          : '';
      return { content: [{ type: 'text' as const, text: `read ${path}` }], details: undefined };
    },
  };

  it('runs past 45 tool calls without a step-limit error', async () => {
    const { fn, calls } = longToolStreamFn(60);
    const harness = await SkillHarness.create({
      workspaceDir,
      streamFn: fn,
      extraTools: [dummyTool as never],
    });

    const result = await harness.run('a long browsing task');

    expect(result.outputText).toBe('done after many calls');
    expect(calls()).toBeGreaterThan(45);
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

/**
 * Browser-first safeguards (Issue #23 WP0).
 *
 * These lock the behaviour that stops a browser-skill step from silently spinning on local
 * file tools: a missing browser toolset fails fast, a bare `browser_*` name is still guarded
 * as a browser tool, and a step that opens with three local calls is nudged once toward the
 * browser before it can burn the whole step budget.
 */
describe('browser-first safeguards', () => {
  function toolCallMessage(name: string, args: Record<string, unknown>, id: string) {
    return {
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id, name, arguments: args }],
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
  }

  function fakeTool(name: string) {
    return {
      name,
      label: name,
      description: 'returns ok',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }], details: undefined }),
    } as never;
  }

  async function writeBrowserSkill(
    dirName: string,
    allowedTools: readonly string[],
  ): Promise<string> {
    const dir = join(workspaceDir, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      [
        '---',
        'name: browser-skill',
        'description: uses the controlled browser',
        'prefetchInputs: false',
        `allowedTools:`,
        ...allowedTools.map((tool) => `  - ${tool}`),
        '---',
        '',
        '# Role',
        'Browse.',
      ].join('\n'),
      'utf8',
    );
    return dir;
  }

  it('fails fast when a browser step has no browser tool at all', async () => {
    const dir = await writeBrowserSkill('bf-missing', ['read_file', 'browser_goto']);
    await expect(
      SkillHarness.create({
        workspaceDir,
        skillDir: dir,
        streamFn: fakeStreamFn(),
        extraTools: [fakeTool('read_file')],
      }),
    ).rejects.toThrow(/浏览器工具未装载，已中止以避免空转/u);
  });

  it('does not fail a non-browser step that simply has no browser tools', async () => {
    // The default SKILL.md allows only read_file; it must still construct normally.
    const harness = await SkillHarness.create({ workspaceDir, streamFn: fakeStreamFn() });
    expect(harness.agent.state.tools.some((tool) => tool.name.startsWith('browser_'))).toBe(false);
  });

  it('guards a bare browser tool name as a browser tool (anti-idle still applies)', async () => {
    const dir = await writeBrowserSkill('bf-bare', ['browser_goto']);
    let calls = 0;
    const streamFn = (() => {
      calls += 1;
      return fakeStream(toolCallMessage('browser_goto', {}, `c-${String(calls)}`) as never);
    }) as unknown as StreamFn;

    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      extraTools: [fakeTool('browser_goto')],
    });
    await expect(harness.run('go')).rejects.toThrow(/页面没有进展/u);
  });

  it('injects one browser-first steer when the first three calls are all non-browser', async () => {
    const dir = await writeBrowserSkill('bf-steer', ['read_file', 'browser_goto']);
    let calls = 0;
    // StreamFn is (model, context, options): read the transcript from the second argument.
    const streamFn = ((_model: unknown, _context: { messages: AgentMessage[] }) => {
      calls += 1;
      if (calls <= 3) {
        return fakeStream(
          toolCallMessage('read_file', { path: '/workspace/input/x' }, `c-${String(calls)}`) as never,
        );
      }
      if (calls === 4) {
        return fakeStream(toolCallMessage('browser_goto', { url: 'https://example.com' }, 'c-4') as never);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      extraTools: [fakeTool('read_file'), fakeTool('browser_goto')],
    });
    const result = await harness.run('go');

    expect(result.outputText).toBe('done');
    // The steer was injected after the third local call and now sits in the transcript, and it
    // says what the step must do — so the model is pulled back to the browser.
    const steered = harness.agent.state.messages.some(
      (message) =>
        message.role === 'user' &&
        typeof message.content === 'string' &&
        message.content.includes('本步骤必须用浏览器工具打开目标页'),
    );
    expect(steered).toBe(true);
  });

  it('does not steer a step that starts with a browser tool', async () => {
    const dir = await writeBrowserSkill('bf-ok', ['read_file', 'browser_goto']);
    let calls = 0;
    const streamFn = ((_model: unknown, _context: { messages: AgentMessage[] }) => {
      calls += 1;
      if (calls === 1) {
        return fakeStream(toolCallMessage('browser_goto', { url: 'https://example.com' }, 'c-1') as never);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      extraTools: [fakeTool('read_file'), fakeTool('browser_goto')],
    });
    await harness.run('go');

    const steered = harness.agent.state.messages.some(
      (message) =>
        message.role === 'user' &&
        typeof message.content === 'string' &&
        message.content.includes('本步骤必须用浏览器工具打开目标页'),
    );
    expect(steered).toBe(false);
  });
});

/**
 * Full-tool result-state no-progress guard (Issue #23 WP2).
 *
 * The old guard only watched the browser and only compared call signatures. These pin the
 * new behaviour: every tool is judged on its *result*, a legitimate long scroll that keeps
 * producing new rows is never killed, and a genuine loop (identical results / identical
 * errors) trips the guard.
 */
describe('result-state no-progress guard (all tools)', () => {
  function toolCallMessage(name: string, args: Record<string, unknown>, id: string) {
    return {
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id, name, arguments: args }],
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
  }

  /** A stream that issues one tool call for `tools` turns, then returns a final message. */
  function loopThenFinal(
    name: string,
    argsFor: (index: number) => Record<string, unknown>,
    tools: number,
    final = 'done',
  ): StreamFn {
    let calls = 0;
    return (() => {
      calls += 1;
      if (calls <= tools) {
        return fakeStream(
          toolCallMessage(name, argsFor(calls - 1), `c-${String(calls)}`) as never,
        );
      }
      return fakeStream(assistantMessage(final));
    }) as unknown as StreamFn;
  }

  function fakeTool(
    name: string,
    execute: (args: Record<string, unknown>) => Promise<{
      content: Array<{ type: 'text'; text: string }>;
      details?: unknown;
      isError?: boolean;
    }>,
  ) {
    return {
      name,
      label: name,
      description: 'fake',
      parameters: { type: 'object', properties: {} },
      execute: async (_id: string, params: unknown) => {
        const args = params !== null && typeof params === 'object' ? (params as Record<string, unknown>) : {};
        return execute(args);
      },
    } as never;
  }

  async function writeSkill(dirName: string, allowedTools: readonly string[]): Promise<string> {
    const dir = join(workspaceDir, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      [
        '---',
        'name: guard-skill',
        'description: exercises the guard',
        'prefetchInputs: false',
        'allowedTools:',
        ...allowedTools.map((tool) => `  - ${tool}`),
        '---',
        '',
        '# Role',
        'work.',
      ].join('\n'),
      'utf8',
    );
    return dir;
  }

  it('trips on a non-browser tool that keeps returning identical content', async () => {
    const dir = await writeSkill('guard-read', ['read_file']);
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: loopThenFinal('read_file', () => ({ path: '/workspace/input/x' }), 100),
      extraTools: [
        fakeTool('read_file', async () => ({
          content: [{ type: 'text', text: 'same bytes every time' }],
        })),
      ],
    });
    await expect(harness.run('loop')).rejects.toThrow(/页面没有进展/u);
  });

  it('trips on the same error repeated five times', async () => {
    const dir = await writeSkill('guard-err', ['read_file']);
    let n = 0;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: loopThenFinal('read_file', () => ({ path: '/workspace/input/x' }), 100),
      extraTools: [
        fakeTool('read_file', async () => {
          n += 1;
          return {
            content: [{ type: 'text', text: `cannot read x at 2025-01-01T00:00:0${String(n)}Z` }],
            isError: true,
          };
        }),
      ],
    });
    await expect(harness.run('loop')).rejects.toThrow(/相同的工具错误/u);
  });

  it('does not false-kill a legitimate long scroll (20 and 50 growing scrolls)', async () => {
    for (const total of [20, 50]) {
      const dir = await writeSkill(`guard-scroll-${String(total)}`, ['browser_scroll']);
      let call = 0;
      const growingScroll = fakeTool('browser_scroll', async () => {
        // The page keeps growing: scroll position, content height and visible item advance
        // every call, exactly like grabbing 20/50 items off an infinite list.
        call += 1;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                url: 'https://example.com/list',
                scrollY: call * 800,
                scrollHeight: 4000 + call * 800,
                viewportHeight: 800,
                contentChanged: true,
                visibleSummary: `item-${String(call)}`,
              }),
            },
          ],
        };
      });
      const harness = await SkillHarness.create({
        workspaceDir,
        skillDir: dir,
        streamFn: loopThenFinal('browser_scroll', () => ({ direction: 'down' }), total),
        extraTools: [growingScroll],
      });
      const result = await harness.run('scroll a growing list');
      expect(result.outputText).toBe('done');
    }
  });

  it('does not false-kill a virtual/selector list whose visible window changes at fixed geometry (P1-4)', async () => {
    const dir = await writeSkill('guard-scroll-virtual', ['browser_scroll']);
    let call = 0;
    const virtualScroll = fakeTool('browser_scroll', async () => {
      call += 1;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              url: 'https://example.com/list',
              // Geometry repeats (pinned container), but the visible window actually advances.
              scrollY: 800,
              scrollHeight: 1200,
              viewportHeight: 400,
              contentChanged: true,
              visibleSummary: `virtual-row-${String(call)}`,
            }),
          },
        ],
      };
    });
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: loopThenFinal('browser_scroll', () => ({ direction: 'down', selector: '#list' }), 20),
      extraTools: [virtualScroll],
    });
    const result = await harness.run('scroll virtual list');
    expect(result.outputText).toBe('done');
  });

  it('treats growing structured snapshot cards as progress even when the rest repeats', async () => {
    const dir = await writeSkill('guard-cards-snapshot', ['browser_snapshot']);
    let call = 0;
    const snapshotTool = fakeTool('browser_snapshot', async () => {
      call += 1;
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              url: 'https://example.com/list',
              title: 'list',
              mode: 'structured',
              elements: [{ ref: 'e1', role: 'link', name: 'fixed' }],
              visibleText: 'fixed visible text',
              cards: Array.from({ length: 1 + call }, (_v, k) => ({
                title: `card-${String(k)}`,
                href: `https://example.com/item/${String(k)}`,
                text: `row-${String(k)}`,
                metrics: [{ label: null, labelSource: 'none', value: String(100 + k), paired: false }],
              })),
            }),
          },
        ],
      };
    });
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: loopThenFinal('browser_snapshot', () => ({ mode: 'structured' }), 8),
      progressLimits: {
        errRepeat: 5,
        noProgress: 3,
        scrollNoProgress: 8,
        stallWindowSteps: 100,
        stallWindowMs: 45_000,
      },
      extraTools: [snapshotTool],
    });
    const result = await harness.run('read a growing list');
    expect(result.outputText).toBe('done');
  });

  it('treats growing extract cards past the 4000-char prefix as progress', async () => {
    const dir = await writeSkill('guard-cards-extract', ['browser_extract']);
    const padding = 'x'.repeat(5_000);
    let call = 0;
    const extractTool = fakeTool('browser_extract', async () => {
      call += 1;
      const cards = [
        {
          title: 'first',
          href: 'https://example.com/1',
          text: padding,
          metrics: [{ label: null, labelSource: 'none', value: '1', paired: false }],
        },
        ...Array.from({ length: call }, (_v, k) => ({
          title: `extra-${String(k)}`,
          href: `https://example.com/extra/${String(k)}`,
          text: 'row',
          metrics: [{ label: null, labelSource: 'none', value: String(100 + k), paired: false }],
        })),
      ];
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              url: 'https://example.com/list',
              mode: 'cards',
              content: JSON.stringify(cards),
              truncated: false,
            }),
          },
        ],
      };
    });
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: loopThenFinal('browser_extract', () => ({ mode: 'cards' }), 8),
      progressLimits: {
        errRepeat: 5,
        noProgress: 3,
        scrollNoProgress: 8,
        stallWindowSteps: 100,
        stallWindowMs: 45_000,
      },
      extraTools: [extractTool],
    });
    const result = await harness.run('extract a growing list');
    expect(result.outputText).toBe('done');
  });
});

/**
 * `stalled` soft-pause (Issue #23 WP2): when the guard trips and a control channel exists,
 * the harness reports the stall and blocks for a decision instead of killing the step.
 */
describe('stalled soft-pause decisions (harness side)', () => {
  function toolCallMessage(name: string, args: Record<string, unknown>, id: string) {
    return {
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id, name, arguments: args }],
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
  }

  function loopThenFinal(name: string, tools: number, final = 'done'): StreamFn {
    let calls = 0;
    return (() => {
      calls += 1;
      if (calls <= tools) return fakeStream(toolCallMessage(name, {}, `c-${String(calls)}`) as never);
      return fakeStream(assistantMessage(final));
    }) as unknown as StreamFn;
  }

  const constantRead = () =>
    ({
      name: 'read_file',
      label: 'Read',
      description: 'fake',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text' as const, text: 'same every time' }], details: undefined }),
    }) as never;

  async function writeReadSkill(dirName: string): Promise<string> {
    const dir = join(workspaceDir, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      ['---', 'name: read-skill', 'description: d', 'prefetchInputs: false', 'allowedTools:', '  - read_file', '---', '', '# Role', 'work.'].join('\n'),
      'utf8',
    );
    return dir;
  }

  /** A controller that stays silent until a stall is reported, then serves one decision. */
  function stallControl(decision: StepControlCommand[]): ControlPoller & { reports: StallReport[] } {
    const reports: StallReport[] = [];
    let reported = false;
    let served = false;
    return {
      reports,
      async reportStall(report) {
        reports.push(report);
        reported = true;
      },
      async pollCommands() {
        if (!reported || served) return [];
        served = true;
        return decision;
      },
    };
  }

  it('reports the stall and resumes in place on a hint, injecting it and clearing the streak', async () => {
    const dir = await writeReadSkill('stall-hint');
    const control = stallControl([{ id: 'hint-1', kind: 'hint', instruction: '换一个数据源试试' }]);
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: loopThenFinal('read_file', 6),
      extraTools: [constantRead()],
      control,
      sleep: async () => {},
      controlPollIntervalMs: 1,
    });

    const result = await harness.run('loop');
    expect(result.outputText).toBe('done');
    // The stall was reported with a Chinese reason and the recent actions.
    expect(control.reports).toHaveLength(1);
    expect(control.reports[0]?.stallReason).toContain('没有进展');
    expect(control.reports[0]?.recentActions.length).toBeGreaterThan(0);
    // The hint reached the model as a user steer.
    const steered = harness.agent.state.messages.some(
      (message) =>
        message.role === 'user' &&
        typeof message.content === 'string' &&
        message.content.includes('换一个数据源试试'),
    );
    expect(steered).toBe(true);
  });

  it('stops the run when the operator chooses stop', async () => {
    const dir = await writeReadSkill('stall-stop');
    const control = stallControl([{ id: 'stop-1', kind: 'stop', reason: '用户已停止' }]);
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: loopThenFinal('read_file', 100),
      extraTools: [constantRead()],
      control,
      sleep: async () => {},
      controlPollIntervalMs: 1,
    });

    await expect(harness.run('loop')).rejects.toThrow(/用户已停止/u);
    expect(control.reports).toHaveLength(1);
  });

  it('waits indefinitely for a decision even when the old unattended timeout env is tiny', async () => {
    const previous = process.env['SECONDLOOP_STALL_UNATTENDED_TIMEOUT_MS'];
    process.env['SECONDLOOP_STALL_UNATTENDED_TIMEOUT_MS'] = '1';
    try {
      const dir = await writeReadSkill('stall-infinite');
      let reported = false;
      let polls = 0;
      const control: ControlPoller = {
        async reportStall() {
          reported = true;
        },
        async pollCommands() {
          if (!reported) return [];
          polls += 1;
          // Well past the old 1 ms local timeout; only an unbounded wait reaches the hint.
          return polls >= 25 ? [{ id: 'hint-infinite', kind: 'hint', instruction: '继续' }] : [];
        },
      };
      const harness = await SkillHarness.create({
        workspaceDir,
        skillDir: dir,
        streamFn: loopThenFinal('read_file', 6),
        extraTools: [constantRead()],
        control,
        sleep: async () => {},
        controlPollIntervalMs: 1,
      });

      const result = await harness.run('loop');
      expect(result.outputText).toBe('done');
      expect(polls).toBe(25);
    } finally {
      if (previous === undefined) delete process.env['SECONDLOOP_STALL_UNATTENDED_TIMEOUT_MS'];
      else process.env['SECONDLOOP_STALL_UNATTENDED_TIMEOUT_MS'] = previous;
    }
  });
});

/**
 * The step-internal control boundary (Issue #23 WP2) — the generic pause/resume/stop/hint
 * seam WP4's takeover reuses. A `pause` parks the loop before the tool executes; `stop`
 * blocks and terminates; `steer`/`hint` are injected.
 */
describe('step-internal control boundary', () => {
  function toolCallMessage(name: string, id: string) {
    return {
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id, name, arguments: {} }],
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
  }

  async function writeReadSkill(dirName: string): Promise<string> {
    const dir = join(workspaceDir, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      ['---', 'name: control-skill', 'description: d', 'prefetchInputs: false', 'allowedTools:', '  - read_file', '---', '', '# Role', 'work.'].join('\n'),
      'utf8',
    );
    return dir;
  }

  /** A controller that returns command batches in order, one batch per poll. */
  function scriptedControl(
    batches: StepControlCommand[][],
    events: string[],
  ): ControlPoller {
    let index = 0;
    return {
      async reportStall() {
        events.push('report');
      },
      async pollCommands() {
        events.push('poll');
        const batch = batches[Math.min(index, batches.length - 1)] ?? [];
        index += 1;
        return batch;
      },
    };
  }

  function readTool(events: string[]) {
    return {
      name: 'read_file',
      label: 'Read',
      description: 'fake',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        events.push('exec');
        return { content: [{ type: 'text' as const, text: 'ok' }], details: undefined };
      },
    } as never;
  }

  function oneCallThenFinal(name: string): StreamFn {
    let calls = 0;
    return (() => {
      calls += 1;
      if (calls === 1) return fakeStream(toolCallMessage(name, 'c-1') as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
  }

  it('parks a tool call on pause until resume, then executes it', async () => {
    const dir = await writeReadSkill('ctl-pause');
    const events: string[] = [];
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: oneCallThenFinal('read_file'),
      extraTools: [readTool(events)],
      control: scriptedControl([[{ id: 'p', kind: 'pause' }], [{ id: 'r', kind: 'resume' }]], events),
      sleep: async () => {},
      controlPollIntervalMs: 1,
    });

    const result = await harness.run('go');
    expect(result.outputText).toBe('done');
    // The tool ran, and it ran only after the resume poll — never while paused.
    expect(events).toContain('exec');
    expect(events.indexOf('exec')).toBeGreaterThan(events.indexOf('poll'));
    expect(events.filter((e) => e === 'exec')).toHaveLength(1);
  });

  it('blocks the tool and stops the run on a boundary stop', async () => {
    const dir = await writeReadSkill('ctl-stop');
    const events: string[] = [];
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: oneCallThenFinal('read_file'),
      extraTools: [readTool(events)],
      control: scriptedControl([[{ id: 's', kind: 'stop', reason: '用户已停止' }]], events),
      sleep: async () => {},
      controlPollIntervalMs: 1,
    });

    await expect(harness.run('go')).rejects.toThrow(/用户已停止/u);
    expect(events).not.toContain('exec');
  });

  it('treats a hint as a resume so a queued [pause, hint] pair never deadlocks', async () => {
    const dir = await writeReadSkill('ctl-pause-hint');
    const events: string[] = [];
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: oneCallThenFinal('read_file'),
      extraTools: [readTool(events)],
      control: scriptedControl([[{ id: 'p', kind: 'pause' }, { id: 'h', kind: 'hint', instruction: '继续' }], []], events),
      sleep: async () => {},
      controlPollIntervalMs: 1,
    });

    const result = await harness.run('go');
    expect(result.outputText).toBe('done');
    expect(events).toContain('exec');
  });

  it('reports a harness-first pause and waits without the 10-minute kill during takeover', async () => {
    const dir = await writeReadSkill('ctl-pause-receipt');
    const events: string[] = [];
    let pauseReported = 0;
    let pollsAfterPause = 0;
    const control: ControlPoller = {
      async reportStall() {
        events.push('reportStall');
      },
      async reportPaused() {
        pauseReported += 1;
        events.push('reportPaused');
        return { mode: 'operator_takeover' };
      },
      async pollCommands() {
        events.push('poll');
        if (pauseReported === 0) return [{ id: 'p', kind: 'pause' }];
        pollsAfterPause += 1;
        // Far past the old 10-minute local timeout: only an unbounded wait reaches it.
        return pollsAfterPause >= 20
          ? [{ id: 'h', kind: 'hint', instruction: '交回 AI 继续' }]
          : [];
      },
    };
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: oneCallThenFinal('read_file'),
      extraTools: [readTool(events)],
      control,
      sleep: async () => {},
      controlPollIntervalMs: 1,
    });

    const result = await harness.run('go');
    expect(result.outputText).toBe('done');
    expect(pauseReported).toBe(1);
    expect(events).toContain('reportPaused');
    expect(events).toContain('exec');
  });

  it('injects a boundary steer into the next model turn while still running the tool', async () => {
    const dir = await writeReadSkill('ctl-steer');
    const events: string[] = [];
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: oneCallThenFinal('read_file'),
      extraTools: [readTool(events)],
      control: scriptedControl([[{ id: 'st', kind: 'steer', instruction: '顺便抓一下价格' }]], events),
      sleep: async () => {},
      controlPollIntervalMs: 1,
    });

    const result = await harness.run('go');
    expect(result.outputText).toBe('done');
    expect(events).toContain('exec');
    const steered = harness.agent.state.messages.some(
      (message) =>
        message.role === 'user' &&
        typeof message.content === 'string' &&
        message.content.includes('顺便抓一下价格'),
    );
    expect(steered).toBe(true);
  });
});

/**
 * Non-browser tool events (Issue #23 WP5).
 *
 * The file tools and `check_control` never pass through the browser gateway, so without the
 * harness reporting them the execution log is silent for any plain step. The reporter is
 * fire-and-forget and must carry *only* what is safe to show: the bare tool name, the
 * workspace-relative path, and whether it succeeded — never file contents and never a host
 * absolute path. Browser tools must not be reported here, or the operator sees every action
 * twice (the gateway already publishes them).
 */
describe('SkillHarness — non-browser agent events', () => {
  function toolCallMessage(name: string, args: Record<string, unknown>, index: number) {
    return {
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id: `call-${String(index)}`, name, arguments: args }],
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
  }

  const SEQUENCE: Array<{ name: string; args: Record<string, unknown> }> = [
    { name: 'read_file', args: { path: '/workspace/input/brief.json' } },
    { name: 'browser_goto', args: { url: 'https://example.com' } },
    { name: 'write_file', args: { path: 'output/result.md' } },
    { name: 'copy_file', args: { from: 'output/result.md', to: 'output/final.md' } },
    { name: 'check_control', args: {} },
  ];

  function sequenceStream(): StreamFn {
    let turn = 0;
    return (() => {
      const index = turn;
      turn += 1;
      if (index < SEQUENCE.length) {
        const step = SEQUENCE[index]!;
        return fakeStream(toolCallMessage(step.name, step.args, index) as never);
      }
      return fakeStream(assistantMessage('all done'));
    }) as unknown as StreamFn;
  }

  function tool(name: string, execute: () => Promise<unknown>) {
    return {
      name,
      label: name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute,
    };
  }

  async function makeHarness(reporter: {
    report: ReturnType<typeof vi.fn>;
    reportPhase: ReturnType<typeof vi.fn>;
    flush: () => Promise<void>;
    close: () => Promise<void>;
  }): Promise<SkillHarness> {
    const dir = join(workspaceDir, 'agent-event-skill');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      [
        '---',
        'name: agent-event-skill',
        'description: uses local tools and the browser',
        'prefetchInputs: true',
        'allowedTools:',
        '  - read_file',
        '  - write_file',
        '  - copy_file',
        '  - check_control',
        '  - browser_goto',
        '---',
        '',
        '# Role',
        'Do the work.',
      ].join('\n'),
      'utf8',
    );
    return SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: sequenceStream(),
      agentEvents: reporter as never,
      extraTools: [
        tool('read_file', async () => ({
          content: [{ type: 'text' as const, text: 'TOP-SECRET-FILE-CONTENT' }],
          details: undefined,
        })),
        tool('write_file', async () => ({
          content: [{ type: 'text' as const, text: `cannot write ${workspaceDir}/output/result.md: EACCES` }],
          details: undefined,
          isError: true,
        })),
        tool('copy_file', async () => ({
          content: [{ type: 'text' as const, text: 'copied' }],
          details: undefined,
        })),
        tool('check_control', async () => ({
          content: [{ type: 'text' as const, text: 'No new instructions.' }],
          details: undefined,
        })),
        tool('browser_goto', async () => ({
          content: [{ type: 'text' as const, text: '{"url":"https://example.com"}' }],
          details: undefined,
        })),
      ] as never,
    });
  }

  function reporter() {
    return {
      report: vi.fn(),
      reportPhase: vi.fn(),
      flush: async () => {},
      close: async () => {},
    };
  }

  it('reports start/end for non-browser tools only, with a relative path and no content', async () => {
    const rep = reporter();
    const harness = await makeHarness(rep);
    await harness.run('do it');

    const events = rep.report.mock.calls.map((call) => call[0] as Record<string, unknown>);

    // read_file: start + end, relative path, and the tool's returned content never leaks.
    expect(events).toContainEqual({ kind: 'tool_start', toolName: 'read_file', path: 'input/brief.json' });
    const readEnd = events.find(
      (event) => event['kind'] === 'tool_end' && event['toolName'] === 'read_file',
    );
    expect(readEnd).toMatchObject({ kind: 'tool_end', toolName: 'read_file', path: 'input/brief.json', ok: true });
    expect((readEnd as Record<string, unknown>)['error']).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain('TOP-SECRET-FILE-CONTENT');

    // copy_file reports its destination relative path.
    expect(events).toContainEqual({ kind: 'tool_start', toolName: 'copy_file', path: 'output/final.md' });

    // Browser tools are the gateway's job; the harness must not report them again.
    expect(events.some((event) => String(event['toolName'] ?? '').includes('browser'))).toBe(false);
  });

  it('reports a failed tool end with a bounded error that carries no host absolute path', async () => {
    const rep = reporter();
    const harness = await makeHarness(rep);
    await harness.run('do it');

    const events = rep.report.mock.calls.map((call) => call[0] as Record<string, unknown>);
    const writeEnd = events.find(
      (event) => event['kind'] === 'tool_end' && event['toolName'] === 'write_file',
    );
    expect(writeEnd).toMatchObject({ kind: 'tool_end', toolName: 'write_file', path: 'output/result.md', ok: false });
    const error = String((writeEnd as Record<string, unknown>)['error'] ?? '');
    expect(error).not.toContain(workspaceDir);
    expect(error.length).toBeLessThanOrEqual(240);
  });
});

/**
 * Sliding-window same-page stall through the harness (Issue #25 Cap3).
 *
 * The result-state streak guards key on `toolName + fingerprint`, so alternating tools and
 * changing selectors keep them at 0/1. This pins that the harness now feeds the tracker a
 * *result-state* observation per call, so a blocked page that keeps returning the same
 * nothing still trips the window while a genuinely advancing scroll never does.
 */
describe('same-page sliding-window stall (harness side)', () => {
  function toolCallMessage(name: string, args: Record<string, unknown>, id: string) {
    return {
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id, name, arguments: args }],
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
  }

  async function writeBrowserSkill(dirName: string, allowedTools: readonly string[]): Promise<string> {
    const dir = join(workspaceDir, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      [
        '---',
        'name: same-page-skill',
        'description: exercises the sliding window',
        'prefetchInputs: false',
        'allowedTools:',
        ...allowedTools.map((tool) => `  - ${tool}`),
        '---',
        '',
        '# Role',
        'browse.',
      ].join('\n'),
      'utf8',
    );
    return dir;
  }

  it('trips when wait/screenshot/click(different selectors)/extract spin on a blocked page', async () => {
    const dir = await writeBrowserSkill('same-page-blocked', [
      'browser_wait',
      'browser_screenshot',
      'browser_click',
      'browser_extract',
    ]);
    const pageUrl = 'https://www.douyin.com/user/blocked';
    const tools = ['browser_wait', 'browser_screenshot', 'browser_click', 'browser_extract'];
    let turn = 0;
    let clickSeq = 0;
    const streamFn = (() => {
      const i = turn;
      turn += 1;
      if (i < 40) {
        const name = tools[i % tools.length]!;
        return fakeStream(
          toolCallMessage(name, name === 'browser_click' ? { selector: `.close-${String(i)}` } : {}, `c-${String(i)}`) as never,
        );
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    const okJson = (extra: Record<string, unknown>) => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ url: pageUrl, title: 'blocked', ...extra }) }],
      details: undefined,
    });
    const tool = (
      name: string,
      execute: () => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean; details?: unknown }>,
    ) =>
      ({
        name,
        label: name,
        description: name,
        parameters: { type: 'object', properties: {} },
        execute,
      }) as never;

    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      extraTools: [
        tool('browser_wait', async () => okJson({ ok: true, waitedMs: 100 })),
        tool('browser_screenshot', async () => okJson({})),
        tool('browser_extract', async () => okJson({ content: '请登录', truncated: false })),
        tool('browser_click', async () => {
          // Every click uses a different selector but the same failure category.
          clickSeq += 1;
          return {
            content: [{ type: 'text', text: `等待 10 秒未找到元素 [data-sl-ref="e${String(clickSeq)}"]` }],
            isError: true,
          };
        }),
      ],
    });

    await expect(harness.run('browse a blocked page')).rejects.toThrow(/停留在同一页面/u);
  });

  it('does not trip a long growing scroll even interleaved with snapshots', async () => {
    const dir = await writeBrowserSkill('same-page-scroll', ['browser_scroll', 'browser_snapshot']);
    let turn = 0;
    const streamFn = (() => {
      const i = turn;
      turn += 1;
      if (i < 24) {
        const name = i % 3 === 0 ? 'browser_snapshot' : 'browser_scroll';
        return fakeStream(toolCallMessage(name, {}, `c-${String(i)}`) as never);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    let scrollCall = 0;
    let elementCount = 10;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      progressLimits: {
        errRepeat: 5,
        noProgress: 6,
        scrollNoProgress: 8,
        stallWindowSteps: 10,
        stallWindowMs: 45_000,
      },
      extraTools: [
        {
          name: 'browser_scroll',
          label: 'Scroll',
          description: 'scroll',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            scrollCall += 1;
            elementCount += 3;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify({
                    url: 'https://example.com/list',
                    title: 'list',
                    scrollY: scrollCall * 800,
                    scrollHeight: 4000 + scrollCall * 800,
                    viewportHeight: 800,
                    contentChanged: true,
                    visibleSummary: `rows-${String(scrollCall)}`,
                  }),
                },
              ],
              details: undefined,
            };
          },
        },
        {
          name: 'browser_snapshot',
          label: 'Snapshot',
          description: 'snapshot',
          parameters: { type: 'object', properties: {} },
          execute: async () => ({
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({
                  url: 'https://example.com/list',
                  title: 'list',
                  elements: Array.from({ length: elementCount }, (_v, k) => ({
                    ref: `e${String(k)}`,
                    role: 'link',
                    name: `row-${String(k)}`,
                  })),
                }),
              },
            ],
            details: undefined,
          }),
        },
      ] as never,
    });

    const result = await harness.run('scroll a growing list');
    expect(result.outputText).toBe('done');
  });

  // P1#2 (b) 人工暂停: a browser tool that comes back from a human login/takeover hand-back
  // (`status: 'resumed'`) must reset the window, so the wall clock the person spent waiting is
  // not charged as a same-page stall.
  it('does not count a human resume against the window (P1#2 误杀)', async () => {
    const dir = await writeBrowserSkill('same-page-resume', ['browser_snapshot', 'browser_click']);
    const pageUrl = 'https://www.douyin.com/user/blocked';
    const plan = ['browser_snapshot', 'browser_snapshot', 'browser_click', 'browser_snapshot', 'browser_snapshot'];
    let turn = 0;
    const streamFn = (() => {
      const i = turn;
      turn += 1;
      if (i < plan.length) return fakeStream(toolCallMessage(plan[i]!, {}, `c-${String(i)}`) as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    const snapshotResult = {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            url: pageUrl,
            title: 'blocked',
            elements: Array.from({ length: 5 }, (_v, k) => ({ ref: `e${String(k)}`, role: 'link', name: `row-${String(k)}` })),
          }),
        },
      ],
      details: undefined,
    };
    const mkTool = (name: string, execute: () => Promise<unknown>) =>
      ({ name, label: name, description: name, parameters: { type: 'object', properties: {} }, execute }) as never;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      progressLimits: { errRepeat: 5, noProgress: 6, scrollNoProgress: 8, stallWindowSteps: 4, stallWindowMs: 45_000 },
      extraTools: [
        mkTool('browser_snapshot', async () => snapshotResult),
        mkTool('browser_click', async () => ({
          content: [{ type: 'text' as const, text: JSON.stringify({ status: 'resumed', message: '人工登录完成，浏览器会话已原位恢复。' }) }],
          details: undefined,
        })),
      ] as never,
    });
    const result = await harness.run('wait for human login');
    expect(result.outputText).toBe('done');
  });

  // Control: the same loop without the human-resume signal still trips under the same reduced
  // window, proving the reset above is what keeps the wait from being read as a stall.
  it('a same-page loop without a resume still trips under the reduced window (control)', async () => {
    const dir = await writeBrowserSkill('same-page-resume-control', ['browser_snapshot', 'browser_click']);
    const pageUrl = 'https://www.douyin.com/user/blocked';
    const plan = [
      'browser_snapshot',
      'browser_snapshot',
      'browser_click',
      'browser_snapshot',
      'browser_snapshot',
      'browser_snapshot',
      'browser_snapshot',
    ];
    let turn = 0;
    const streamFn = (() => {
      const i = turn;
      turn += 1;
      if (i < plan.length) return fakeStream(toolCallMessage(plan[i]!, {}, `c-${String(i)}`) as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    const snapshotResult = {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            url: pageUrl,
            title: 'blocked',
            elements: Array.from({ length: 5 }, (_v, k) => ({ ref: `e${String(k)}`, role: 'link', name: `row-${String(k)}` })),
          }),
        },
      ],
      details: undefined,
    };
    const mkTool = (name: string, execute: () => Promise<unknown>) =>
      ({ name, label: name, description: name, parameters: { type: 'object', properties: {} }, execute }) as never;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      progressLimits: { errRepeat: 5, noProgress: 6, scrollNoProgress: 8, stallWindowSteps: 4, stallWindowMs: 45_000 },
      extraTools: [
        mkTool('browser_snapshot', async () => snapshotResult),
        mkTool('browser_click', async () => ({
          content: [{ type: 'text' as const, text: JSON.stringify({ url: pageUrl, title: 'blocked' }) }],
          details: undefined,
        })),
      ] as never,
    });
    await expect(harness.run('loop without a human resume')).rejects.toThrow(/停留在同一页面/u);
  });

  function parallelToolCallMessage(
    name: string,
    count: number,
    idPrefix: string,
  ) {
    return {
      role: 'assistant' as const,
      content: Array.from({ length: count }, (_v, i) => ({
        type: 'toolCall' as const,
        id: `${idPrefix}-${String(i)}`,
        name,
        arguments: {},
      })),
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
  }

  function mixedToolCallMessage(
    calls: ReadonlyArray<{ name: string; id: string; args?: Record<string, unknown> }>,
  ) {
    return {
      role: 'assistant' as const,
      content: calls.map((call) => ({
        type: 'toolCall' as const,
        id: call.id,
        name: call.name,
        arguments: call.args ?? {},
      })),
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
  }

  const extractCard = (card: number) => ({
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          url: 'https://www.douyin.com/user/abc',
          title: 'user',
          content: JSON.stringify([
            {
              title: `card-${String(card)}`,
              href: `https://www.douyin.com/video/${String(card)}`,
              metrics: [{ label: 'likes', value: String(card) }],
            },
          ]),
        }),
      },
    ],
    details: undefined,
  });

  const extractTool = (execute: (id: string) => Promise<unknown>) =>
    ({
      name: 'browser_extract',
      label: 'Extract',
      description: 'extract',
      parameters: { type: 'object', properties: {} },
      execute,
    }) as never;

  it('single turn parallel N>10 same-result calls share one resume decision', async () => {
    const dir = await writeBrowserSkill('parallel-single-flight', ['browser_extract']);
    const N = 13;
    let streamCalls = 0;
    const streamFn = (() => {
      streamCalls += 1;
      if (streamCalls === 1) {
        return fakeStream(parallelToolCallMessage('browser_extract', N, 'par') as never);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    const reports: StallReport[] = [];
    let reported = false;
    let served = false;
    let executed = 0;
    const control: ControlPoller = {
      async reportStall(report) {
        reports.push(report);
        reported = true;
      },
      async pollCommands() {
        if (!reported || served) return [];
        served = true;
        return [{ id: 'resume-once', kind: 'resume' }];
      },
    };
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      control,
      sleep: async () => {},
      controlPollIntervalMs: 1,
      extraTools: [
        extractTool(async () => {
          executed += 1;
          return extractCard(1);
        }),
      ],
    });

    const result = await harness.run('extract in parallel');
    expect(result.outputText).toBe('done');
    expect(executed).toBe(N);
    expect(reports).toHaveLength(1);
    expect(served).toBe(true);
  });

  it('parallel batch stop ends the run without another LLM request and ignores late same-batch calls', async () => {
    const dir = await writeBrowserSkill('parallel-stop-late', ['browser_extract']);
    const N = 13;
    let streamCalls = 0;
    const streamFn = (() => {
      streamCalls += 1;
      if (streamCalls === 1) {
        return fakeStream(parallelToolCallMessage('browser_extract', N, 'stop') as never);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    const reports: StallReport[] = [];
    let reported = false;
    const control: ControlPoller = {
      async reportStall(report) {
        reports.push(report);
        reported = true;
      },
      async pollCommands() {
        if (!reported) return [];
        return [{ id: 'stop-once', kind: 'stop', reason: '用户已停止' }];
      },
    };
    let executed = 0;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      control,
      sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2))),
      controlPollIntervalMs: 1,
      extraTools: [
        extractTool(async (id) => {
          executed += 1;
          const index = Number(id.slice(id.lastIndexOf('-') + 1));
          // The last seven calls finish well after the operator's stop decision.
          if (index >= 6) await new Promise((resolve) => setTimeout(resolve, 60));
          return extractCard(1);
        }),
      ],
    });

    await expect(harness.run('extract in parallel then stop')).rejects.toThrow(/用户已停止/u);
    expect(executed).toBe(N);
    expect(reports).toHaveLength(1);
    // finishTurn must end the run instead of firing one more LLM request.
    expect(streamCalls).toBe(1);
  });

  it('parallel batch hint after a simulated >45s wait resets the window and does not false-trip', async () => {
    const dir = await writeBrowserSkill('parallel-hint-wait', ['browser_extract']);
    const N = 13;
    let streamCalls = 0;
    const streamFn = (() => {
      streamCalls += 1;
      if (streamCalls === 1) {
        return fakeStream(parallelToolCallMessage('browser_extract', N, 'hint') as never);
      }
      if (streamCalls <= 6) {
        return fakeStream(toolCallMessage('browser_extract', {}, `after-${String(streamCalls)}`) as never);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    const reports: StallReport[] = [];
    let reported = false;
    let releaseHint = false;
    let hintServed = false;
    let signalReported: (() => void) | undefined;
    const reportedPromise = new Promise<void>((resolve) => {
      signalReported = resolve;
    });
    const control: ControlPoller = {
      async reportStall(report) {
        reports.push(report);
        reported = true;
        signalReported?.();
      },
      async pollCommands() {
        if (!reported || !releaseHint || hintServed) return [];
        hintServed = true;
        return [{ id: 'hint-after-wait', kind: 'hint', instruction: '继续' }];
      },
    };

    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const resetSpy = vi.spyOn(ProgressTracker.prototype, 'reset');
    try {
      const harness = await SkillHarness.create({
        workspaceDir,
        skillDir: dir,
        streamFn,
        control,
        sleep: async () => new Promise((resolve) => setTimeout(resolve, 1)),
        controlPollIntervalMs: 1,
        extraTools: [extractTool(async () => extractCard(1))],
      });

      const runPromise = harness.run('stall, wait, then hint');
      await reportedPromise;
      await new Promise((resolve) => setTimeout(resolve, 10));
      const resetsBeforeDecision = resetSpy.mock.calls.length;

      // The operator waits >45 s before clicking continue.
      fakeNow += 60_000;
      releaseHint = true;

      const result = await runPromise;
      expect(result.outputText).toBe('done');
      expect(reports).toHaveLength(1);
      expect(hintServed).toBe(true);
      // P1-3: a reset must happen after the decision, not only at the trip moment.
      expect(resetSpy.mock.calls.length).toBeGreaterThan(resetsBeforeDecision);
    } finally {
      resetSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('single turn parallel extracts with different content count as progress and do not false-trip', async () => {
    const dir = await writeBrowserSkill('parallel-different-content', ['browser_extract']);
    const N = 12;
    let turn = 0;
    const streamFn = (() => {
      turn += 1;
      if (turn === 1) {
        return fakeStream(parallelToolCallMessage('browser_extract', N, 'diff') as never);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    let seq = 0;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      extraTools: [
        extractTool(async () => {
          seq += 1;
          return extractCard(seq);
        }),
      ],
    });

    const result = await harness.run('extract cards in parallel');
    expect(result.outputText).toBe('done');
    expect(seq).toBe(N);
  });

  it('same-page repeated identical content across turns still trips the stalled guard', async () => {
    const dir = await writeBrowserSkill('same-content-turns', ['browser_extract']);
    const turns = 8;
    let turn = 0;
    const streamFn = (() => {
      turn += 1;
      if (turn <= turns) {
        return fakeStream(toolCallMessage('browser_extract', {}, `same-${String(turn)}`) as never);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    const reports: StallReport[] = [];
    let reported = false;
    let served = false;
    const control: ControlPoller = {
      async reportStall(report) {
        reports.push(report);
        reported = true;
      },
      async pollCommands() {
        if (!reported || served) return [];
        served = true;
        return [{ id: 'resume-identical', kind: 'resume' }];
      },
    };
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      control,
      sleep: async () => {},
      controlPollIntervalMs: 1,
      extraTools: [extractTool(async () => extractCard(1))],
    });

    const result = await harness.run('repeat identical extracts');
    expect(result.outputText).toBe('done');
    expect(reports).toHaveLength(1);
    expect(reports[0]?.stallReason).toMatch(/没有变化/u);
  });

  it('normalizes Chinese countdown text in snapshot element names and axSummary', async () => {
    const dir = await writeBrowserSkill('countdown-snapshot', ['browser_snapshot']);
    const url = 'https://www.douyin.com/user/blocked';
    let turn = 0;
    const streamFn = (() => {
      turn += 1;
      if (turn <= 20) return fakeStream(toolCallMessage('browser_snapshot', {}, `cd-snap-${String(turn)}`) as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    let tick = 0;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      progressLimits: {
        errRepeat: 5,
        noProgress: 6,
        scrollNoProgress: 8,
        stallWindowSteps: 4,
        stallWindowMs: 45_000,
      },
      extraTools: [
        {
          name: 'browser_snapshot',
          label: 'Snapshot',
          description: 'snapshot',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            tick += 1;
            return {
              content: [
                {
                  type: 'text' as const,
                  // ref rotates every snapshot and both name/axSummary carry a Chinese countdown.
                  text: JSON.stringify({
                    url,
                    title: 'blocked',
                    elements: [
                      {
                        ref: `e${String(tick)}`,
                        role: 'button',
                        name: `剩余 ${String(60 - tick)}秒后重新获取`,
                      },
                    ],
                    axSummary: `验证码倒计时：${String(60 - tick)} 秒`,
                  }),
                },
              ],
              details: undefined,
            };
          },
        },
      ] as never,
    });
    await expect(harness.run('wait on a countdown page')).rejects.toThrow(/停留在同一页面/u);
  });

  it('normalizes Chinese countdown text in extract content', async () => {
    const dir = await writeBrowserSkill('countdown-extract', ['browser_extract']);
    const url = 'https://www.douyin.com/user/blocked';
    let turn = 0;
    const streamFn = (() => {
      turn += 1;
      if (turn <= 20) return fakeStream(toolCallMessage('browser_extract', {}, `cd-ext-${String(turn)}`) as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    let tick = 0;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      progressLimits: {
        errRepeat: 5,
        noProgress: 6,
        scrollNoProgress: 8,
        stallWindowSteps: 4,
        stallWindowMs: 45_000,
      },
      extraTools: [
        extractTool(async () => {
          tick += 1;
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({
                  url,
                  title: 'blocked',
                  content: `剩余 ${String(60 - tick)} 秒后可重新获取`,
                }),
              },
            ],
            details: undefined,
          };
        }),
      ],
    });
    await expect(harness.run('wait on an extract countdown page')).rejects.toThrow(/停留在同一页面/u);
  });

  // 该用例写 32MB 夹具并做 13 路并发指纹读，CI 负载下实测 4.5–5.8s，默认 5s 过紧属测试稳定性缺陷，仅放宽超时上限，不改任何断言与业务语义。
  it('re-checks guard state after its awaits so late siblings cannot trip again after stop', { timeout: 30000 }, async () => {
    const dir = await writeBrowserSkill('toctou-stop', ['browser_extract', 'write_file']);
    const bigPath = join(workspaceDir, 'toctou-big.bin');
    // A large file makes the write_file fingerprint's readFile genuinely outlive the stop
    // decision, so sibling hooks are still inside afterToolCall when guard.stalled flips.
    await writeFile(bigPath, Buffer.alloc(32 * 1024 * 1024, 'x'));

    const calls: Array<{ name: string; id: string }> = [];
    for (let i = 0; i < 6; i += 1) calls.push({ name: 'browser_extract', id: `fast-${String(i)}` });
    for (let i = 0; i < 7; i += 1) calls.push({ name: 'write_file', id: `slow-${String(i)}` });

    let streamCalls = 0;
    const streamFn = (() => {
      streamCalls += 1;
      if (streamCalls === 1) return fakeStream(mixedToolCallMessage(calls) as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    const reports: StallReport[] = [];
    let reported = false;
    const control: ControlPoller = {
      async reportStall(report) {
        reports.push(report);
        reported = true;
      },
      async pollCommands() {
        if (!reported) return [];
        return [{ id: 'stop-recheck', kind: 'stop', reason: '用户已停止' }];
      },
    };
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      control,
      sleep: async () => new Promise((resolve) => setTimeout(resolve, 1)),
      controlPollIntervalMs: 1,
      extraTools: [
        extractTool(async () => extractCard(1)),
        {
          name: 'write_file',
          label: 'Write',
          description: 'write',
          parameters: { type: 'object', properties: {} },
          execute: async () => ({
            content: [{ type: 'text' as const, text: 'Wrote output/x' }],
            details: { path: bigPath },
          }),
        },
      ] as never,
    });

    await expect(harness.run('stop while sibling IO is in flight')).rejects.toThrow(/用户已停止/u);
    expect(reports).toHaveLength(1);
    expect(streamCalls).toBe(1);
  });

  const tightWindow = {
    errRepeat: 5,
    noProgress: 6,
    scrollNoProgress: 8,
    stallWindowSteps: 4,
    stallWindowMs: 45_000,
  };

  it('browser_wait with changing waitedMs still trips same_page_stall', async () => {
    const dir = await writeBrowserSkill('wait-jitter', ['browser_wait']);
    const url = 'https://www.douyin.com/user/blocked';
    let turn = 0;
    const streamFn = (() => {
      turn += 1;
      if (turn <= 20) return fakeStream(toolCallMessage('browser_wait', {}, `wait-${String(turn)}`) as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    let waited = 0;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      progressLimits: tightWindow,
      extraTools: [
        {
          name: 'browser_wait',
          label: 'Wait',
          description: 'wait',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            waited += 3;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify({ url, title: 'blocked', ok: true, waitedMs: waited }),
                },
              ],
              details: undefined,
            };
          },
        },
      ] as never,
    });
    await expect(harness.run('wait on a blocked page')).rejects.toThrow(/停留在同一页面/u);
  });

  it('browser_scroll oscillating between two positions still trips same_page_stall', async () => {
    const dir = await writeBrowserSkill('scroll-oscillate', ['browser_scroll']);
    const url = 'https://www.douyin.com/user/blocked';
    let turn = 0;
    const streamFn = (() => {
      turn += 1;
      if (turn <= 20) return fakeStream(toolCallMessage('browser_scroll', {}, `scroll-${String(turn)}`) as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    let n = 0;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      progressLimits: tightWindow,
      extraTools: [
        {
          name: 'browser_scroll',
          label: 'Scroll',
          description: 'scroll',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            n += 1;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify({
                    url,
                    title: 'blocked',
                    scrollY: n % 2 === 0 ? 800 : 0,
                    scrollHeight: 1600,
                    viewportHeight: 800,
                    contentChanged: false,
                    visibleSummary: 'same',
                  }),
                },
              ],
              details: undefined,
            };
          },
        },
      ] as never,
    });
    await expect(harness.run('scroll up and down the same page')).rejects.toThrow(/停留在同一页面/u);
  });

  it('alternating duplicate-capture hints do not reset the window', async () => {
    const dir = await writeBrowserSkill('duplicate-hints', ['browser_extract']);
    const url = 'https://www.douyin.com/user/blocked';
    let turn = 0;
    const streamFn = (() => {
      turn += 1;
      if (turn <= 20) return fakeStream(toolCallMessage('browser_extract', { url }, `dup-${String(turn)}`) as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    let n = 0;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      progressLimits: tightWindow,
      extraTools: [
        extractTool(async () => {
          n += 1;
          if (n % 2 === 0) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: '[页面未变化] 与上次相同参数的 browser_extract 结果完全一致，请直接复用前文已有数据推进下一步，不要重复提取。',
                },
              ],
              details: undefined,
            };
          }
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({ url, title: 'blocked', content: JSON.stringify([{ title: 'same', href: '/v/1' }]) }),
              },
            ],
            details: undefined,
          };
        }),
      ],
    });
    await expect(harness.run('extract then repeat hint')).rejects.toThrow(/停留在同一页面/u);
  });

  it('truncated outputs with changing mcp-output paths do not reset the window', async () => {
    const dir = await writeBrowserSkill('truncated-output', ['browser_extract']);
    const url = 'https://www.douyin.com/user/blocked';
    let turn = 0;
    const streamFn = (() => {
      turn += 1;
      if (turn <= 20) return fakeStream(toolCallMessage('browser_extract', { url }, `trunc-${String(turn)}`) as never);
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;
    let n = 0;
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      progressLimits: tightWindow,
      extraTools: [
        extractTool(async () => {
          n += 1;
          const body = 'x'.repeat(21_000);
          return {
            content: [
              {
                type: 'text' as const,
                text: `${body}
[Full output: /workspace/mcp-output/mcp-output-${String(Date.now())}-${String(n)}.txt (read it with offset/limit)]`,
              },
            ],
            details: undefined,
          };
        }),
      ],
    });
    await expect(harness.run('read a huge unchanged page')).rejects.toThrow(/停留在同一页面/u);
  });
});

/**
 * Context folding through the harness (Issue #30 §1.1.4): `transformContext` shrinks old
 * large tool outputs in the model request, while `agent.state.messages` keeps every original
 * so metrics and failure diagnosis are unchanged.
 */
describe('context folding (harness side)', () => {
  it('folds old outputs only in the model request and keeps state.messages and metrics intact', async () => {
    const dir = join(workspaceDir, 'fold-skill');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      [
        '---',
        'name: fold-skill',
        'description: exercises request-time folding',
        'prefetchInputs: false',
        'allowedTools:',
        '  - browser_snapshot',
        '---',
        '',
        '# Role',
        'browse.',
      ].join('\n'),
      'utf8',
    );

    const padding = 'v'.repeat(3_000);
    const requestToolTexts: string[][] = [];
    let requests = 0;
    const streamFn = ((_model: unknown, context: { messages: Array<{ role: string; content?: unknown }> }) => {
      requestToolTexts.push(
        context.messages
          .filter((message) => message.role === 'toolResult')
          .map((message) => JSON.stringify(message.content)),
      );
      requests += 1;
      if (requests <= 8) {
        const message = {
          role: 'assistant' as const,
          content: [
            {
              type: 'toolCall' as const,
              id: `fold-call-${String(requests)}`,
              name: 'browser_snapshot',
              arguments: {},
            },
          ],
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
          stopReason: 'toolUse' as const,
          timestamp: Date.now(),
        };
        return fakeStream(message as unknown as ReturnType<typeof assistantMessage>);
      }
      return fakeStream(assistantMessage('done'));
    }) as unknown as StreamFn;

    let calls = 0;
    const snapshotTool = {
      name: 'browser_snapshot',
      label: 'Snapshot',
      description: 'fake',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        calls += 1;
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                url: 'https://example.com/list',
                title: 'list',
                visibleText: `page-${String(calls)}-${padding}`,
                elements: [{ ref: 'e1', role: 'link', name: `row-${String(calls)}` }],
              }),
            },
          ],
          details: undefined,
        };
      },
    } as never;

    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn,
      extraTools: [snapshotTool],
    });
    const result = await harness.run('browse a long list');
    expect(result.outputText).toBe('done');

    // state.messages keeps every raw output (metrics/diagnosis/guard read this).
    const stateToolResults = harness.agent.state.messages.filter(
      (message) => message.role === 'toolResult',
    );
    expect(stateToolResults).toHaveLength(8);
    for (const message of stateToolResults) {
      if (message.role !== 'toolResult') continue;
      expect(JSON.stringify(message.content)).toContain(padding);
    }
    const metrics = harness.measureMetrics();
    expect(metrics.stepsUsed).toBe(9);
    expect(metrics.promptTokens).toBe(9 * 1_200);

    // The final model request sees only the most recent 2 tool results raw; the other 6 older
    // results are folded (Issue #32 WP-C tightened keepRecentToolResults to 2).
    const lastRequest = requestToolTexts.at(-1) ?? [];
    expect(lastRequest).toHaveLength(8);
    const folded = lastRequest.filter((text) => text.includes('[secondloop:folded]'));
    expect(folded).toHaveLength(6);
    expect(lastRequest.at(-1)).toContain(padding);

    // Folded originals were saved once each under mcp-output/folded-* despite 9 projections.
    const saved = await readdir(join(workspaceDir, 'mcp-output'));
    expect(saved.filter((name) => name.startsWith('folded-'))).toHaveLength(6);
  });
});

/**
 * MCP gateway progress (Issue #93): read-only discovery calls must not false-kill a run,
 * while new `call_mcp_tool` results are real progress that keeps a browser stall window
 * from firing during long MCP work.
 */
describe('MCP gateway progress (Issue #93)', () => {
  function toolCallStep(name: string, args: Record<string, unknown> = {}) {
    return { kind: 'tool' as const, name, args };
  }

  function scriptedSteps(steps: Array<{ kind: 'tool'; name: string; args: Record<string, unknown> } | { kind: 'text'; text: string }>): StreamFn {
    let turn = 0;
    return (() => {
      const index = turn;
      turn += 1;
      const step = steps[index] ?? { kind: 'text' as const, text: 'done' };
      if (step.kind === 'text') return fakeStream(assistantMessage(step.text));
      const message = {
        role: 'assistant' as const,
        content: [
          {
            type: 'toolCall' as const,
            id: `mcp-call-${String(index)}`,
            name: step.name,
            arguments: step.args,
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
  }

  async function writeSkill(dirName: string, allowedTools: readonly string[]): Promise<string> {
    const dir = join(workspaceDir, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      [
        '---',
        `name: ${dirName}`,
        'description: uses MCP gateway progress',
        'prefetchInputs: false',
        'allowedTools:',
        ...allowedTools.map((tool) => `  - ${tool}`),
        '---',
        '',
        '# Role',
        'work.',
      ].join('\n'),
      'utf8',
    );
    return dir;
  }

  it('does not false-kill repeated read-only MCP meta calls', async () => {
    const dir = await writeSkill('mcp-meta', ['mcp__mcp__list_mcp_servers']);
    let calls = 0;
    const connection: McpServerConnection = {
      server: 'mcp',
      client: {
        callTool: async () => {
          calls += 1;
          return { content: [{ type: 'text', text: '{"servers":[]}' }] };
        },
        close: async () => {},
      } as unknown as McpClient,
      tools: [
        { name: 'list_mcp_servers', inputSchema: { type: 'object', properties: {} } },
      ] as McpToolDefinition[],
    };
    const steps = [
      ...Array.from({ length: 12 }, () => toolCallStep('mcp__mcp__list_mcp_servers')),
      { kind: 'text' as const, text: 'done' },
    ];
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: scriptedSteps(steps),
      mcpConnections: [connection],
    });
    const result = await harness.run('discover MCP servers');
    expect(result.outputText).toBe('done');
    expect(calls).toBe(12);
    await harness.close();
  });

  it('treats new call_mcp_tool results as progress during a long MCP sequence', async () => {
    const dir = await writeSkill('mcp-call', [
      'browser_snapshot',
      'browser_wait',
      'mcp__mcp__call_mcp_tool',
    ]);
    let mcpCalls = 0;
    const connection: McpServerConnection = {
      server: 'mcp',
      client: {
        callTool: async () => {
          mcpCalls += 1;
          return { content: [{ type: 'text', text: `mcp-result-${String(mcpCalls)}` }] };
        },
        close: async () => {},
      } as unknown as McpClient,
      tools: [
        { name: 'call_mcp_tool', inputSchema: { type: 'object', properties: {} } },
      ] as McpToolDefinition[],
    };
    const fixedSnapshot = {
      name: 'browser_snapshot',
      label: 'Snapshot',
      description: 'fake',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              url: 'https://example.com/x',
              title: 'same',
              elements: [{ ref: 'e1', role: 'link', name: 'fixed' }],
              visibleText: 'fixed',
            }),
          },
        ],
        details: undefined,
      }),
    } as never;
    const fixedWait = {
      name: 'browser_wait',
      label: 'Wait',
      description: 'fake',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ url: 'https://example.com/x', title: 'same', ok: true }),
          },
        ],
        details: undefined,
      }),
    } as never;
    const steps = [
      toolCallStep('browser_snapshot'),
      ...Array.from({ length: 3 }, () => toolCallStep('browser_wait')),
      ...Array.from({ length: 12 }, () => toolCallStep('mcp__mcp__call_mcp_tool')),
      ...Array.from({ length: 3 }, () => toolCallStep('browser_wait')),
      { kind: 'text' as const, text: 'done' },
    ];
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: scriptedSteps(steps),
      mcpConnections: [connection],
      extraTools: [fixedSnapshot, fixedWait],
      progressLimits: {
        errRepeat: 5,
        noProgress: 100,
        scrollNoProgress: 8,
        stallWindowSteps: 4,
        stallWindowMs: 45_000,
      },
    });
    const result = await harness.run('browse and call MCP tools');
    expect(result.outputText).toBe('done');
    expect(mcpCalls).toBe(12);
    await harness.close();
  });
});
