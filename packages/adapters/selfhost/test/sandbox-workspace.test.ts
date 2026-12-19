import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';

/**
 * The workspace layout a skill is handed.
 *
 * `dispatchSkillJob` writes a fixed set of files before it ever starts a container, and the
 * harness reads them unconditionally. A missing one is not a recoverable condition — the
 * job exits immediately with ENOENT — so the layout is worth pinning here with a fake Docker
 * rather than only in the container-backed contract suite.
 *
 * This started as a real bug: `input/blackboard.json` was written on the draft-variant path
 * but not on the path that materialises a skill from `skills/<id>`, so no published skill
 * could run, while every hand-made draft variant worked.
 */

/** A Docker stand-in that records what was asked and never actually runs a container. */
function fakeDocker(): DockerEngine & { created: string[]; specs: ContainerSpec[] } {
  const created: string[] = [];
  const specs: ContainerSpec[] = [];
  return {
    created,
    specs,
    async createContainer(name: string, spec: ContainerSpec) {
      created.push(name);
      specs.push(spec);
      return `fake-${String(created.length)}`;
    },
    async startContainer() {},
    async killContainer() {},
    async removeContainer() {},
    async inspectContainer() {
      return null;
    },
  } as unknown as DockerEngine & { created: string[]; specs: ContainerSpec[] };
}

describe('dispatchSkillJob workspace layout', () => {
  let workdirRoot: string;
  let skillsRoot: string;
  let sandbox: SelfhostSandbox;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-workdirs-'));
    skillsRoot = join(workdirRoot, 'skills');
  });

  afterEach(async () => {
    await sandbox?.cleanup();
    await rm(workdirRoot, { recursive: true, force: true });
  });

  it('writes blackboard.json and index.json for a skill materialised from disk', async () => {
    // Minimal on-disk skill so `materializeSkill` copies something instead of writing the
    // "missing-skill" stub.
    const skillDir = join(skillsRoot, 'demo-skill');
    await (await import('node:fs/promises')).mkdir(skillDir, { recursive: true });
    await (await import('node:fs/promises')).writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: demo\n---\n\n# Role\n\nDo the thing.\n',
      'utf8',
    );

    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      upstream: [],
      blackboardSnapshot: {
        version: 1,
        contentHash: 'hash',
        entries: { tone: 'warm' },
        assetUris: {},
      },
      budget: { maxSteps: 5, maxTokens: 100, timeoutSec: 60 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    const workspaceDir = join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');

    // The harness reads this unconditionally, so its absence fails every published skill.
    const blackboard = await readFile(join(workspaceDir, 'input', 'blackboard.json'), 'utf8');
    expect(JSON.parse(blackboard)).toEqual({
      version: 1,
      contentHash: 'hash',
      entries: { tone: 'warm' },
      assetUris: {},
    });

    const index = await readFile(join(workspaceDir, 'input', 'index.json'), 'utf8');
    expect(JSON.parse(index)).toEqual({});

    // The skill body itself has to land where the harness looks for it.
    const skill = await readFile(join(workspaceDir, 'skill', 'SKILL.md'), 'utf8');
    expect(skill).toContain('demo-skill');
  });

  it('appends operator revision notes to the job prompt the container receives', async () => {
    // P1-12: the executor already forwards `revisionInstructions`, but the sandbox job used
    // to drop them; the assembled prompt is what the container actually runs. Assert on the
    // env var the harness reads (`SECONDLOOP_SKILL_PROMPT`), which is the job payload.
    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 2,
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: demo\n---\n\n# Role\n',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxSteps: 5, maxTokens: 100, timeoutSec: 60 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
      revisionInstructions: ['把标题写得更口语化', '删掉重复的第二段'],
    });

    const prompt = docker.specs[0]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    // Issue #23 WP1: there is no fixed step ceiling, so no SECONDLOOP_MAX_STEPS is injected.
    expect(docker.specs[0]?.env).not.toHaveProperty('SECONDLOOP_MAX_STEPS');
    expect(prompt).toContain('Operator corrections (apply all of them):');
    expect(prompt).toContain('- 把标题写得更口语化');
    expect(prompt).toContain('- 删掉重复的第二段');

    // The same text lands on disk for the harness that reads `prompt.txt`.
    const workspaceDir = join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');
    const promptFile = await readFile(join(workspaceDir, 'prompt.txt'), 'utf8');
    expect(promptFile).toContain('- 把标题写得更口语化');
  });

  it('carries effectiveConfig into prompt.txt, blackboard.json, input/config.json and mcp-output', async () => {
    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
    });

    const params: Parameters<SelfhostSandbox['dispatchSkillJob']>[0] = {
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://web-researcher',
      skillMarkdown: '---\nname: web-researcher\ndescription: demo\n---\n',
      upstream: [],
      blackboardSnapshot: {
        version: 1,
        contentHash: 'hash',
        entries: { tone: 'warm' },
        assetUris: {},
      },
      budget: { maxSteps: 5, maxTokens: 100, timeoutSec: 60 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
      effectiveConfig: {
        objective: '对比三款咖啡机的价格',
        maxPages: 4,
        scope: ['example.com'],
      },
    };

    await sandbox.dispatchSkillJob(params);

    const prompt = docker.specs[0]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    expect(prompt).toContain('Operator config (effectiveConfig):');
    expect(prompt).toContain('- objective: 对比三款咖啡机的价格');
    expect(prompt).toContain('- maxPages: 4');
    expect(prompt).toContain('- scope: ["example.com"]');

    const workspaceDir = join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');
    expect(await readFile(join(workspaceDir, 'prompt.txt'), 'utf8')).toBe(prompt);

    // The skill can read the same config from the blackboard entries and the input file.
    const blackboard = JSON.parse(
      await readFile(join(workspaceDir, 'input', 'blackboard.json'), 'utf8'),
    ) as { entries: Record<string, unknown> };
    expect(blackboard.entries).toEqual({
      tone: 'warm',
      objective: '对比三款咖啡机的价格',
      maxPages: 4,
      scope: ['example.com'],
    });
    const config = JSON.parse(
      await readFile(join(workspaceDir, 'input', 'config.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(config).toEqual({
      objective: '对比三款咖啡机的价格',
      maxPages: 4,
      scope: ['example.com'],
    });

    // Oversized MCP output is saved here by the harness; it must exist and be writable.
    const mcpOutput = await stat(join(workspaceDir, 'mcp-output'));
    expect(mcpOutput.isDirectory()).toBe(true);
  });

  it('leaves the job prompt free of a corrections section when there are no notes', async () => {
    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: demo\n---\n',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxSteps: 5, maxTokens: 100, timeoutSec: 60 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    const prompt = docker.specs[0]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    expect(prompt).not.toContain('Operator corrections');
  });

  it('injects SECONDLOOP_SUPPORTS_VISION from the dispatch params (empty by default)', async () => {
    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: demo\n---\n',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxSteps: 5, maxTokens: 100, timeoutSec: 60 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
      supportsVision: 'false',
    });

    // Issue #25 Cap1: the model's vision verdict reaches the harness so a text-only step can
    // skip pointless screenshots. Absent params default to the empty string (still present).
    expect(docker.specs[0]?.env['SECONDLOOP_SUPPORTS_VISION']).toBe('false');
  });

  it('softens a scope that forbids logging in, without deleting the operator wording', async () => {
    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: demo\n---\n',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxSteps: 5, maxTokens: 100, timeoutSec: 60 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
      effectiveConfig: { objective: '抓取抖音用户主页公开视频', scope: '只抓公开视频，不登录' },
    });

    const prompt = docker.specs[0]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    // The operator's own words survive verbatim...
    expect(prompt).toContain('- scope: 只抓公开视频，不登录');
    // ...but a human-login escape hatch is appended so the runtime takeover is not blocked.
    expect(prompt).toContain('scope 补充说明');
    expect(prompt).toContain('可请用户人工登录后继续');
  });
});
