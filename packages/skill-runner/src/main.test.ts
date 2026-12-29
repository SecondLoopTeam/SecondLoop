import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  DEFAULT_BROWSER_MCP_TIMEOUT_MS,
  HOST_PATH_PLACEHOLDER,
  RunFailureError,
  buildFailurePayload,
  buildOutputManifestRetryPrompt,
  collectOutputWithManifestRetry,
  deriveAgentEventUrl,
  isAbortControlLine,
  isEntrypoint,
  scrubHostPaths,
} from './main.js';
import { SkillHarness, diagnoseRunFailure } from './harness.js';
import { createFileTools } from './file-tools.js';
import {
  OUTPUT_MANIFEST_CONTRACT,
  validateOutputManifest,
} from './output-manifest.js';

function assistantTextMessage(text: string) {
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

function assistantToolCallMessage(name: string, args: Record<string, unknown>, index: number) {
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

type ScriptStep =
  | { toolCall: { name: string; args: Record<string, unknown> } }
  | { text: string };

function scriptedStream(steps: ScriptStep[]): StreamFn {
  let turn = 0;
  return (() => {
    const index = turn;
    turn += 1;
    const step = steps[index] ?? { text: 'done' };
    if ('toolCall' in step) {
      return fakeStream(assistantToolCallMessage(step.toolCall.name, step.toolCall.args, index));
    }
    return fakeStream(assistantTextMessage(step.text));
  }) as unknown as StreamFn;
}

/**
 * The event endpoint is derived from the control URL so a deployment that already wired
 * `SECONDLOOP_CONTROL_URL` gains the reporter without a new variable. A wrong derivation
 * would silently post events to a 404 and the execution log would stay empty, so the mapping
 * is pinned here.
 */
describe('deriveAgentEventUrl', () => {
  it('maps the control sibling path to the agent-event sibling', () => {
    expect(deriveAgentEventUrl('http://control.test/api/internal/control')).toBe(
      'http://control.test/api/internal/agent-event',
    );
  });

  it('ignores a query string on the control URL', () => {
    expect(deriveAgentEventUrl('http://control.test/api/internal/control?x=1')).toBe(
      'http://control.test/api/internal/agent-event',
    );
  });

  it('returns empty when there is no control URL (reporting disabled)', () => {
    expect(deriveAgentEventUrl('')).toBe('');
  });

  it('leaves a non-control URL untouched', () => {
    expect(deriveAgentEventUrl('http://control.test/api/internal/stall')).toBe(
      'http://control.test/api/internal/stall',
    );
  });
});

describe('output manifest retry prompt', () => {
  it('lists the complete legal type enum explicitly', () => {
    const prompt = buildOutputManifestRetryPrompt('artifacts[0]: type must be one of ...');
    expect(prompt).toContain('markdown, text, json, image, audio, video, bundle');
    expect(prompt).toContain('schemaVersion: 1');
    expect(prompt).toContain('relativePath, type, mimeType');
  });

  it('spells out summary: string and includes a complete valid JSON example', () => {
    const prompt = buildOutputManifestRetryPrompt('summary must be a string');
    expect(prompt).toContain('summary: string');
    expect(prompt).toContain('纯文本，不要写对象');
    const exampleStart = prompt.indexOf('{');
    const exampleEnd = prompt.lastIndexOf('}');
    expect(exampleStart).toBeGreaterThanOrEqual(0);
    const example = JSON.parse(prompt.slice(exampleStart, exampleEnd + 1)) as Record<
      string,
      unknown
    >;
    expect(example).toMatchObject({
      schemaVersion: 1,
      summary: expect.any(String),
      artifacts: [
        {
          relativePath: expect.any(String),
          type: expect.any(String),
          mimeType: expect.any(String),
        },
      ],
    });
  });
});

describe('output manifest contract drift guard', () => {
  it('names every key/type/enum the validator rejects in the retry prompt', async () => {
    const prompt = buildOutputManifestRetryPrompt('schemaVersion must be 1');
    const manifestPath = '/workspace/output/manifest.json';
    const outputDir = '/tmp/unused-contract-output';
    const invalidEnvelopes: Array<{ raw: string; key: string; promptText: string }> = [
      {
        raw: JSON.stringify({ schemaVersion: 2, summary: 'ok', artifacts: [] }),
        key: 'schemaVersion',
        promptText: 'schemaVersion: 1',
      },
      {
        raw: JSON.stringify({ schemaVersion: 1, summary: { bad: true }, artifacts: [] }),
        key: 'summary',
        promptText: 'summary: string',
      },
      {
        raw: JSON.stringify({ schemaVersion: 1, summary: 'ok', artifacts: {} }),
        key: 'artifacts',
        promptText: 'artifacts: array',
      },
      {
        raw: JSON.stringify({
          schemaVersion: 1,
          summary: 'ok',
          artifacts: [{ relativePath: '', type: 'markdown', mimeType: 'text/markdown' }],
        }),
        key: 'relativePath',
        promptText: 'relativePath: string',
      },
      {
        raw: JSON.stringify({
          schemaVersion: 1,
          summary: 'ok',
          artifacts: [{ relativePath: 'a.md', type: 'executable', mimeType: 'text/markdown' }],
        }),
        key: 'type',
        promptText: 'type must be one of',
      },
      {
        raw: JSON.stringify({
          schemaVersion: 1,
          summary: 'ok',
          artifacts: [{ relativePath: 'a.md', type: 'markdown', mimeType: '' }],
        }),
        key: 'mimeType',
        promptText: 'mimeType: string',
      },
    ];

    for (const item of invalidEnvelopes) {
      await expect(
        validateOutputManifest(item.raw, outputDir, manifestPath),
      ).rejects.toThrowError(new RegExp(item.key));
      expect(prompt).toContain(item.promptText);
    }
    for (const value of OUTPUT_MANIFEST_CONTRACT.artifacts.items['type']?.enum ?? []) {
      expect(prompt).toContain(value);
    }
  });
});

describe('failure payload path scrubbing', () => {
  it('maps the workspace to /workspace and other host paths to <本机路径>', () => {
    const workspaceDir = '/tmp/host-workspace-123';
    expect(
      scrubHostPaths(`${workspaceDir}/output/manifest.json: summary must be a string`, workspaceDir),
    ).toBe('/workspace/output/manifest.json: summary must be a string');
    expect(
      scrubHostPaths(
        'failed at /Volumes/LogicExt/Git/SecondLoop/.worktrees/x/workdirs/run-1/output/manifest.json',
        workspaceDir,
      ),
    ).toBe(`failed at ${HOST_PATH_PLACEHOLDER}`);
    expect(
      scrubHostPaths(
        'left alone: /workspace/input/index.json, input/rel.txt, http://host:3000/api/x',
        workspaceDir,
      ),
    ).toBe('left alone: /workspace/input/index.json, input/rel.txt, http://host:3000/api/x');
  });

  it('scrubs file:/// host URLs without touching https:// or /workspace paths', () => {
    const workspaceDir = '/tmp/host-workspace-123';
    expect(scrubHostPaths('open file:///tmp/sl-probe/foo.json failed', workspaceDir)).toBe(
      `open file:///${HOST_PATH_PLACEHOLDER} failed`,
    );
    expect(
      scrubHostPaths(
        'at file:///Volumes/LogicExt/Git/SecondLoop/.worktrees/x/workdirs/run-1/output/manifest.json',
        workspaceDir,
      ),
    ).toBe(`at file:///${HOST_PATH_PLACEHOLDER}`);
    expect(
      scrubHostPaths(
        "Error: ENOENT: no such file or directory, open 'file:///tmp/sl-probe/foo.json'",
        workspaceDir,
      ),
    ).toBe(`Error: ENOENT: no such file or directory, open 'file:///${HOST_PATH_PLACEHOLDER}'`);
    expect(scrubHostPaths('https://example.com/report.json', workspaceDir)).toBe(
      'https://example.com/report.json',
    );
    expect(scrubHostPaths('file:///workspace/input/index.json', workspaceDir)).toBe(
      'file:///workspace/input/index.json',
    );
    expect(scrubHostPaths('/workspace/output/manifest.json', workspaceDir)).toBe(
      '/workspace/output/manifest.json',
    );
    expect(
      scrubHostPaths('file:///tmp/host-workspace-123/output/manifest.json', workspaceDir),
    ).toBe('file:///workspace/output/manifest.json');
  });
});

describe('cross-platform host path scrubbing (Issue #182)', () => {
  it('scrubs Windows drive and UNC paths', () => {
    const workspaceDir = 'C:\\Users\\dev\\workdirs\\run-1';
    expect(
      scrubHostPaths('failed at D:\\secret\\file.txt please', workspaceDir, 'win32'),
    ).toBe(`failed at ${HOST_PATH_PLACEHOLDER} please`);
    expect(
      scrubHostPaths('extended \\\\?\\C:\\secret\\file.txt here', workspaceDir, 'win32'),
    ).toBe(`extended ${HOST_PATH_PLACEHOLDER} here`);
    expect(
      scrubHostPaths('unc \\\\server\\share\\file.txt here', workspaceDir, 'win32'),
    ).toBe(`unc ${HOST_PATH_PLACEHOLDER} here`);
  });

  it('maps the Windows workspace case-insensitively and in either slash direction', () => {
    const out = scrubHostPaths(
      'open c:\\users\\dev\\WORKDIRS\\run-1\\output\\manifest.json',
      'C:\\Users\\Dev\\workdirs\\run-1',
      'win32',
    );
    expect(out).toContain('/workspace');
    expect(out).not.toContain('users');
  });

  it('normalises the Windows tail after replacing the workspace prefix', () => {
    expect(
      scrubHostPaths(
        'open C:\\Users\\RUNNER~1\\ws\\output\\manifest.json failed',
        'C:\\Users\\RUNNER~1\\ws',
        'win32',
      ),
    ).toBe('open /workspace/output/manifest.json failed');
  });

  it('fully scrubs extended, forward-slash and space-containing Windows paths (Issue #182 R2)', () => {
    const workspaceDir = 'C:\\Users\\dev\\workdirs\\run-1';
    const cases = [
      'extended \\\\?\\C:\\Users\\Alice Smith\\secret.txt',
      'forward //?/C:/Users/Alice Smith/secret.txt',
      'drive C:/Users/Alice Smith/file.txt',
      'quoted "C:\\Users\\Alice Smith\\secret.txt"',
      'extended-linecol \\\\?\\C:\\Users\\Alice\\file.ts:12:4',
      'forward-linecol //?/C:/Users/Alice/file.ts:12:4',
    ];
    for (const raw of cases) {
      const out = scrubHostPaths(raw, workspaceDir, 'win32');
      expect(out).not.toContain('Alice');
      expect(out).not.toContain('Smith');
      expect(out).not.toContain('secret.txt');
      expect(out).not.toContain('12:4');
      expect(out).toContain(HOST_PATH_PLACEHOLDER);
    }
  });
});

describe('entrypoint detection through a symlink (Issue #182)', () => {
  it('matches when argv is a symlink to the module and is case-insensitive on Windows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sl-entrypoint-'));
    try {
      const real = join(dir, 'harness.js');
      await writeFile(real, '// entrypoint', 'utf8');
      const link = join(dir, 'link.js');
      await symlink(real, link);

      await expect(isEntrypoint(pathToFileURL(real).href, link)).resolves.toBe(true);
      await expect(isEntrypoint(pathToFileURL(real).href, real, 'win32')).resolves.toBe(true);
      await expect(isEntrypoint(pathToFileURL(real).href, join(dir, 'other.js'))).resolves.toBe(
        false,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('stdin abort control line (Issue #182)', () => {
  it('accepts only a JSON {type:"abort"} line', () => {
    expect(isAbortControlLine('{"type":"abort"}')).toBe(true);
    expect(isAbortControlLine('  {"type":"abort"}\n')).toBe(true);
    expect(isAbortControlLine('{"type":"other"}')).toBe(false);
    expect(isAbortControlLine('not json')).toBe(false);
    expect(isAbortControlLine('')).toBe(false);
  });
});

describe('collectOutputWithManifestRetry — retry-round diagnosis', () => {
  let workspaceDir: string;
  let skillDir: string;

  async function prepareWorkspace(prefix: string): Promise<void> {
    workspaceDir = await mkdtemp(join(tmpdir(), prefix));
    skillDir = join(workspaceDir, 'skill');
    await mkdir(skillDir, { recursive: true });
    await mkdir(join(workspaceDir, 'input'), { recursive: true });
    await mkdir(join(workspaceDir, 'output'), { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: manifest-retry',
        'description: exercises retry diagnosis',
        'prefetchInputs: false',
        'allowedTools:',
        '  - read_file',
        '  - write_file',
        '---',
        '',
        '# Role',
        'Write the manifest.',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(workspaceDir, 'input', 'blackboard.json'),
      JSON.stringify({ version: 1, contentHash: 'sha256:abc', entries: {}, assetUris: {} }),
      'utf8',
    );
    await writeFile(join(workspaceDir, 'input', 'index.json'), '{}', 'utf8');
  }

  async function createHarness(steps: ScriptStep[]): Promise<SkillHarness> {
    const tools = createFileTools({
      workspaceDir,
      outputDir: join(workspaceDir, 'output'),
    });
    const writeTool = tools.find((tool) => tool.name === 'write_file');
    const readTool = {
      name: 'read_file',
      label: 'Read file',
      description: 'fake read_file that reports ENOENT',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({
        content: [
          {
            type: 'text',
            text: `ENOENT: no such file or directory, open '${workspaceDir}/input/upstream/account/account.txt'`,
          },
        ],
        details: undefined,
        isError: true,
      }),
    } as never;
    return SkillHarness.create({
      workspaceDir,
      skillDir,
      streamFn: scriptedStream(steps),
      extraTools: [readTool, ...(writeTool === undefined ? [] : [writeTool])],
    });
  }

  it('keeps the round-1 ENOENT out of the main sentence and only in details', async () => {
    await prepareWorkspace('skill-runner-main-');
    try {
      const harness = await createHarness([
        {
          toolCall: {
            name: 'read_file',
            args: { path: '/workspace/input/upstream/account/account.txt' },
          },
        },
        {
          toolCall: {
            name: 'write_file',
            args: {
              path: 'manifest.json',
              content: JSON.stringify({ schemaVersion: 2, summary: 'ok', artifacts: [] }),
            },
          },
        },
        { text: 'done round 1' },
        {
          toolCall: {
            name: 'write_file',
            args: {
              path: 'manifest.json',
              content: JSON.stringify({ schemaVersion: 1, summary: { run: 1 }, artifacts: [] }),
            },
          },
        },
        { text: 'done retry' },
      ]);

      const run = await harness.run('do the work');
      const initialDiagnosis = diagnoseRunFailure(run.messages);
      expect(initialDiagnosis.toolError).toContain('ENOENT');

      let failure: unknown;
      try {
        await collectOutputWithManifestRetry(harness, run, initialDiagnosis);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(RunFailureError);

      const payload = buildFailurePayload(failure, harness, harness.processSummarySnapshot());
      expect(payload.error).toBe('结果清单的 summary 必须是纯文本字符串，当前写成了对象');
      expect(payload.error).not.toContain('ENOENT');
      expect(payload.error).not.toContain('summary must be a string');
      expect(payload.error).not.toMatch(/\/Volumes|\/tmp\/|workdirs\//);

      expect(payload.details).toContain('ENOENT');
      expect(payload.details).toContain('summary must be a string');
      expect(payload.details).toContain('/workspace/output/manifest.json');
      // The retry round had no new tool error, so the recovered round-1 ENOENT stays in
      // `details` only and is not reported as the final `cause` (F1c P2-3).
      expect(payload.cause).toBeUndefined();
      expect(payload.diagnosis?.toolError).toBeUndefined();

      expect(payload.details).not.toContain(workspaceDir);
      expect(JSON.stringify(payload)).not.toContain(workspaceDir);
      expect(JSON.stringify(payload)).not.toMatch(/\/Volumes|\/tmp\/|workdirs\//);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('reports a missing manifest as the Chinese main sentence and keeps the tool error as cause', async () => {
    await prepareWorkspace('skill-runner-main-missing-');
    try {
      const harness = await createHarness([
        {
          toolCall: {
            name: 'read_file',
            args: { path: '/workspace/input/upstream/account/account.txt' },
          },
        },
        { text: 'could not write the manifest' },
      ]);
      const run = await harness.run('do the work');
      const initialDiagnosis = diagnoseRunFailure(run.messages);
      expect(initialDiagnosis.toolError).toContain('ENOENT');

      let failure: unknown;
      try {
        await collectOutputWithManifestRetry(harness, run, initialDiagnosis);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(RunFailureError);
      const payload = buildFailurePayload(failure, harness);
      expect(payload.error).toBe('没有找到 /workspace/output/manifest.json，本次步骤没有产出结果清单');
      expect(payload.error).not.toContain('ENOENT');
      expect(payload.error).not.toMatch(/\/Volumes|\/tmp\/|workdirs\//);
      expect(payload.cause).toContain('ENOENT');
      expect(payload.details).toContain('cannot read output manifest');
      expect(payload.details).toContain('ENOENT');
      expect(payload.details).toContain('/workspace/output/manifest.json');
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it('scrubs host paths from a plain failure payload and its diagnosis', async () => {
    workspaceDir = await mkdtemp(join(tmpdir(), 'skill-runner-main-path-'));
    skillDir = join(workspaceDir, 'skill');
    try {
      await mkdir(skillDir, { recursive: true });
      await mkdir(join(workspaceDir, 'input'), { recursive: true });
      await mkdir(join(workspaceDir, 'output'), { recursive: true });
      await writeFile(
        join(skillDir, 'SKILL.md'),
        [
          '---',
          'name: path-scrub',
          'description: exercises host path scrubbing',
          'prefetchInputs: false',
          '---',
          '',
          '# Role',
          'Report.',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(workspaceDir, 'input', 'blackboard.json'),
        JSON.stringify({ version: 1, contentHash: 'sha256:abc', entries: {}, assetUris: {} }),
        'utf8',
      );
      await writeFile(join(workspaceDir, 'input', 'index.json'), '{}', 'utf8');

      const harness = await SkillHarness.create({
        workspaceDir,
        skillDir,
        streamFn: scriptedStream([
          {
            text: 'stopped after reading /Volumes/Secret/workdirs/foo, /tmp/other/x and file:///tmp/other/bundle.js',
          },
        ]),
      });
      await harness.run('do the work');
      const payload = buildFailurePayload(
        new Error(
          `boom at /Volumes/Secret/workdirs/foo and /tmp/other/x (file:///tmp/other/bundle.js) (${workspaceDir}/output/manifest.json)`,
        ),
        harness,
      );
      expect(payload.error).toContain(HOST_PATH_PLACEHOLDER);
      expect(payload.error).toContain(`file:///${HOST_PATH_PLACEHOLDER}`);
      expect(payload.error).not.toMatch(/\/Volumes|\/tmp\/|workdirs\//);
      expect(payload.details).not.toMatch(/\/Volumes|\/tmp\/|workdirs\//);
      expect(payload.diagnosis?.assistantText).toContain(HOST_PATH_PLACEHOLDER);
      expect(payload.diagnosis?.assistantText).toContain(`file:///${HOST_PATH_PLACEHOLDER}`);
      expect(JSON.stringify(payload)).not.toMatch(/\/Volumes|\/tmp\/|workdirs\//);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe('browser MCP call timeout default (P0-3)', () => {
  it('covers the 30-minute takeover idle window plus margin instead of 6 minutes', () => {
    expect(DEFAULT_BROWSER_MCP_TIMEOUT_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);
    expect(DEFAULT_BROWSER_MCP_TIMEOUT_MS).toBeGreaterThan(360_000);
  });
});

describe('standalone dist/harness.js (Issue #182)', () => {
  it('loads under process.execPath from a directory with no node_modules', async () => {
    const { existsSync } = await import('node:fs');
    const { spawn } = await import('node:child_process');
    const artifact = fileURLToPath(new URL('../dist/harness.js', import.meta.url));
    if (!existsSync(artifact)) {
      // `test` may run before `build`; the build step is what proves generation.
      return;
    }
    const emptyCwd = await mkdtemp(join(tmpdir(), 'sl-dist-load-'));
    try {
      const result = await new Promise<{ output: string }>((resolvePromise) => {
        const child = spawn(process.execPath, [artifact], {
          cwd: emptyCwd,
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: process.env['HOME'] ?? '',
            ...(process.env['SystemRoot'] === undefined
              ? {}
              : { SystemRoot: process.env['SystemRoot'] }),
            SECONDLOOP_WORKSPACE_DIR: join(emptyCwd, 'missing-workspace'),
            SECONDLOOP_STDIN_CONTROL: '0',
          },
        });
        let output = '';
        child.stdout.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.stderr.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.on('close', () => resolvePromise({ output }));
      });
      // A missing dependency would print ERR_MODULE_NOT_FOUND / "Cannot find module"; the
      // real self-contained bundle instead reaches main() and prints its failure payload.
      expect(result.output).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/u);
      expect(result.output).toContain('"ok":false');
      // The startup failure is scrubbed: the workspace dir must not leak as a host path.
      expect(result.output).not.toContain(emptyCwd);
    } finally {
      await rm(emptyCwd, { recursive: true, force: true });
    }
  });
});
