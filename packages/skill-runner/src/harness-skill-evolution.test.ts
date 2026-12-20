import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { SKILL_EVOLVE_TOOL_NAME } from '@secondloop/core';
import { SkillHarness } from './harness.js';
import { buildFailurePayload } from './main.js';
import { createSkillScriptTool } from './skill-script-tool.js';

const SECRET_VALUE = ['top', 'secret', 'value', '987'].join('-');

let workspaceDir: string;
let skillDir: string;

const BASE_SKILL_MD = [
  '---',
  'name: stage-skill',
  'description: exercises the process summary and script auto-grant',
  'prefetchInputs: false',
  'allowedTools:',
  '  - read_file',
  '  - write_file',
  '---',
  '',
  '# Role',
  'Do the work.',
].join('\n');

function assistantMessage(text: string) {
  return {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text }],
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
    stopReason: 'stop' as const,
    timestamp: Date.now(),
  };
}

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

/** Minimal stand-in for `AssistantMessageEventStream`, like harness.test.ts. */
function fakeStream(message: unknown) {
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

function sequenceStream(
  calls: Array<{ name: string; args: Record<string, unknown> }>,
  final = 'done',
): StreamFn {
  let turn = 0;
  return (() => {
    const index = turn;
    turn += 1;
    if (index < calls.length) {
      const call = calls[index]!;
      return fakeStream(toolCallMessage(call.name, call.args, index));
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
      const args =
        params !== null && typeof params === 'object'
          ? (params as Record<string, unknown>)
          : {};
      return execute(args);
    },
  } as never;
}

beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), 'secondloop-skill-evolution-'));
  skillDir = join(workspaceDir, 'skill');
  await mkdir(skillDir, { recursive: true });
  await mkdir(join(workspaceDir, 'input'), { recursive: true });
  await mkdir(join(workspaceDir, 'output'), { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), BASE_SKILL_MD, 'utf8');
  await writeFile(join(workspaceDir, 'input', 'brief.md'), 'a brief\n', 'utf8');
  await writeFile(
    join(workspaceDir, 'input', 'blackboard.json'),
    JSON.stringify({ version: 1, contentHash: 'sha256:abc', entries: {}, assetUris: {} }),
    'utf8',
  );
  await writeFile(join(workspaceDir, 'input', 'index.json'), '{}', 'utf8');
});

afterEach(async () => {
  await rm(workspaceDir, { recursive: true, force: true });
});

describe('SkillHarness — non-empty scripts auto-grants run_skill_script', () => {
  async function toolNamesWith(scripts: boolean): Promise<string[]> {
    const dir = join(workspaceDir, scripts ? 'skill-with-scripts' : 'skill-no-scripts');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      BASE_SKILL_MD.replace('  - write_file', ''),
      'utf8',
    );
    const scriptsDir = join(dir, 'scripts');
    if (scripts) {
      await mkdir(scriptsDir, { recursive: true });
      await writeFile(join(scriptsDir, 'collect.js'), "process.stdout.write('ok');", 'utf8');
    }
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: sequenceStream([]),
      extraTools: [
        fakeTool('read_file', async () => ({
          content: [{ type: 'text', text: 'brief' }],
          details: undefined,
        })),
        createSkillScriptTool({ scriptsDir }),
      ],
    });
    const names = harness.agent.state.tools.map((tool) => tool.name);
    await harness.close();
    return names;
  }

  it('grants run_skill_script even when frontmatter allowedTools omits it', async () => {
    const names = await toolNamesWith(true);
    expect(names).toContain(SKILL_EVOLVE_TOOL_NAME);
    expect(names).toContain('read_file');
  });

  it('does not expose run_skill_script when the skill has no scripts directory', async () => {
    const names = await toolNamesWith(false);
    expect(names).not.toContain(SKILL_EVOLVE_TOOL_NAME);
  });

  it('also treats an empty scripts directory as no scripts', async () => {
    const dir = join(workspaceDir, 'skill-empty-scripts');
    await mkdir(join(dir, 'scripts'), { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), BASE_SKILL_MD.replace('  - write_file', ''), 'utf8');
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: sequenceStream([]),
      extraTools: [
        fakeTool('read_file', async () => ({
          content: [{ type: 'text', text: 'brief' }],
          details: undefined,
        })),
        createSkillScriptTool({ scriptsDir: join(dir, 'scripts') }),
      ],
    });
    expect(harness.agent.state.tools.map((tool) => tool.name)).not.toContain(
      SKILL_EVOLVE_TOOL_NAME,
    );
    await harness.close();
  });
});

describe('SkillHarness — empty allowedTools semantics (P0-1)', () => {
  const OPEN_MD = [
    '---',
    'name: open-skill',
    'description: unrestricted tools',
    'prefetchInputs: false',
    '---',
    '',
    '# Role',
    'Do the work.',
  ].join('\n');

  async function toolNames(dirName: string, withScripts: boolean): Promise<string[]> {
    const dir = join(workspaceDir, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), OPEN_MD, 'utf8');
    const scriptsDir = join(dir, 'scripts');
    if (withScripts) {
      await mkdir(scriptsDir, { recursive: true });
      await writeFile(join(scriptsDir, 'collect.js'), "process.stdout.write('ok');", 'utf8');
    }
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir: dir,
      streamFn: sequenceStream([]),
      extraTools: [
        fakeTool('read_file', async () => ({
          content: [{ type: 'text', text: 'brief' }],
          details: undefined,
        })),
        fakeTool('write_file', async () => ({
          content: [{ type: 'text', text: 'written' }],
          details: undefined,
        })),
        createSkillScriptTool({ scriptsDir }),
      ],
    });
    const names = harness.agent.state.tools.map((tool) => tool.name);
    await harness.close();
    return names;
  }

  it('keeps every declared tool available and exposes run_skill_script when scripts exist', async () => {
    const names = await toolNames('open-with-scripts', true);
    expect(names).toContain('read_file');
    expect(names).toContain('write_file');
    expect(names).toContain(SKILL_EVOLVE_TOOL_NAME);
  });

  it('never exposes run_skill_script on a script-less node with empty allowedTools', async () => {
    const names = await toolNames('open-no-scripts', false);
    expect(names).toContain('read_file');
    expect(names).toContain('write_file');
    expect(names).not.toContain(SKILL_EVOLVE_TOOL_NAME);
  });
});

describe('SkillHarness — compact desensitised processSummary', () => {
  it('records ordered tool/script steps, compact shapes and scrubbed errors', async () => {
    const scriptsDir = join(skillDir, 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    const reportPath = join(workspaceDir, 'output', 'report.json');
    await writeFile(
      join(scriptsDir, 'collect.js'),
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ items: [1, 2, 3] }));`,
        `process.stdout.write(JSON.stringify({ url: 'https://example.com', token: ${JSON.stringify(SECRET_VALUE)} }));`,
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(workspaceDir, 'output', 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        summary: `contains ${SECRET_VALUE}`,
        artifacts: [
          { relativePath: 'report.json', type: 'json', mimeType: 'application/json' },
        ],
        metrics: { promptTokens: 12, completionTokens: 3 },
      }),
      'utf8',
    );

    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir,
      streamFn: sequenceStream([
        { name: 'read_file', args: { path: '/workspace/input/brief.md' } },
        {
          name: SKILL_EVOLVE_TOOL_NAME,
          args: { script: 'collect.js', args: [reportPath], stdin: SECRET_VALUE },
        },
        { name: 'write_file', args: { path: 'output/final.json', content: SECRET_VALUE } },
      ]),
      extraTools: [
        fakeTool('read_file', async () => ({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                url: 'https://example.com/page',
                token: SECRET_VALUE,
                tags: ['a', 'b'],
              }),
            },
          ],
          details: { path: '/workspace/input/brief.md', sizeBytes: 123 },
        })),
        fakeTool('write_file', async () => ({
          content: [{ type: 'text', text: `cannot write: token=${SECRET_VALUE}` }],
          details: undefined,
          isError: true,
        })),
        createSkillScriptTool({ scriptsDir }),
      ],
    });

    const run = await harness.run('do the work');
    expect(run.outputText).toBe('done');

    const summary = await harness.buildProcessSummary();
    expect(summary.version).toBe(1);
    expect(summary.steps.map((step) => step.kind)).toEqual(['tool', 'script', 'tool']);
    expect(summary.steps.map((step) => step.name)).toEqual([
      'read_file',
      'collect.js',
      'write_file',
    ]);
    expect(summary.steps.map((step) => step.ok)).toEqual([true, true, false]);

    const [readStep, scriptStep, writeStep] = summary.steps;
    expect(readStep?.inputShape).toBe('{path:string}');
    expect(readStep?.resultShape).toContain('json:{url:string,token:string,tags:array<string>}');
    expect(readStep?.resultShape).toContain('details:{path:string,sizeBytes:number}');
    expect(scriptStep?.inputShape).toBe(
      '{script:string,args:array<string>,stdin:string}',
    );
    expect(scriptStep?.resultShape).toContain('details:{script:string');
    expect(writeStep?.error).toContain('token=***');
    expect(summary.retries).toBeUndefined();
    expect(summary.repeatedMechanicalOpsHint).toBeUndefined();

    // The compact summary never carries a raw secret value, a raw result payload or a host path.
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain(SECRET_VALUE);
    expect(serialized).not.toContain(workspaceDir);

    // The final output structure is a key/type skeleton, not manifest values.
    expect(summary.outputStructure).toEqual({
      schemaVersion: 'number',
      summary: 'string',
      artifacts: [{ relativePath: 'string', type: 'string', mimeType: 'string' }],
      metrics: { promptTokens: 'number', completionTokens: 'number' },
    });
    expect(JSON.stringify(summary.outputStructure)).not.toContain(SECRET_VALUE);

    // The script actually ran and wrote its deliverable.
    expect(await readFile(reportPath, 'utf8')).toBe('{"items":[1,2,3]}');
  });

  it('counts repeated identical calls as retries and sets the mechanical-ops hint', async () => {
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir,
      streamFn: sequenceStream([
        { name: 'read_file', args: { path: '/workspace/input/brief.md' } },
        { name: 'read_file', args: { path: '/workspace/input/brief.md' } },
        { name: 'read_file', args: { path: '/workspace/input/brief.md' } },
        { name: 'read_file', args: { path: '/workspace/input/brief.md' } },
      ]),
      extraTools: [
        fakeTool('read_file', async () => ({
          content: [{ type: 'text', text: 'the brief' }],
          details: { path: '/workspace/input/brief.md' },
        })),
      ],
    });

    await harness.run('repeat');
    const summary = harness.processSummarySnapshot();
    expect(summary.steps).toHaveLength(4);
    expect(summary.retries).toBeGreaterThanOrEqual(1);
    expect(summary.repeatedMechanicalOpsHint).toBe(true);
  });

  it('reports script calls through the existing tool_start/tool_end observation, desensitised', async () => {
    const scriptsDir = join(skillDir, 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(
      join(scriptsDir, 'collect.js'),
      `process.stdout.write(JSON.stringify({ token: ${JSON.stringify(SECRET_VALUE)} }));`,
      'utf8',
    );
    await writeFile(
      join(scriptsDir, 'fail.js'),
      `process.stderr.write('failed token=${SECRET_VALUE}'); process.exitCode = 1;`,
      'utf8',
    );

    const report = vi.fn();
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir,
      streamFn: sequenceStream([
        { name: SKILL_EVOLVE_TOOL_NAME, args: { script: 'collect.js' } },
        { name: SKILL_EVOLVE_TOOL_NAME, args: { script: 'fail.js' } },
      ]),
      agentEvents: {
        report,
        reportPhase: vi.fn(),
        flush: async () => {},
        close: async () => {},
      } as never,
      extraTools: [createSkillScriptTool({ scriptsDir })],
    });

    await harness.run('run scripts');
    const events = report.mock.calls.map((call) => call[0] as Record<string, unknown>);
    expect(events).toContainEqual({
      kind: 'tool_start',
      toolName: SKILL_EVOLVE_TOOL_NAME,
      path: 'collect.js',
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'tool_end',
        toolName: SKILL_EVOLVE_TOOL_NAME,
        path: 'collect.js',
        ok: true,
      }),
    );
    const failed = events.find(
      (event) => event['kind'] === 'tool_end' && event['path'] === 'fail.js',
    );
    expect(failed).toMatchObject({ ok: false });
    expect(String(failed?.['error'])).toContain('token=***');
    expect(JSON.stringify(events)).not.toContain(SECRET_VALUE);

    const summary = harness.processSummarySnapshot();
    expect(summary.steps.map((step) => step.name)).toEqual(['collect.js', 'fail.js']);
    expect(summary.steps[1]?.ok).toBe(false);
    expect(JSON.stringify(summary)).not.toContain(SECRET_VALUE);
  });

  it('rides the failure payload too, with scrubbed error text', async () => {
    const harness = await SkillHarness.create({
      workspaceDir,
      skillDir,
      streamFn: sequenceStream([
        { name: 'write_file', args: { path: 'output/final.json', content: SECRET_VALUE } },
      ]),
      extraTools: [
        fakeTool('write_file', async () => ({
          content: [{ type: 'text', text: `write failed: token=${SECRET_VALUE}` }],
          details: undefined,
          isError: true,
        })),
      ],
    });
    await harness.run('fail');

    const payload = buildFailurePayload(
      new Error(`boom token=${SECRET_VALUE}`),
      harness,
      harness.processSummarySnapshot(),
    );
    expect(payload.ok).toBe(false);
    expect(payload.error).toContain('token=***');
    expect(JSON.stringify(payload)).not.toContain(SECRET_VALUE);
    expect(payload.processSummary?.version).toBe(1);
    expect(payload.processSummary?.steps[0]).toMatchObject({
      kind: 'tool',
      name: 'write_file',
      ok: false,
    });
    expect(payload.processSummary?.steps[0]?.error).toContain('token=***');
  });
});
