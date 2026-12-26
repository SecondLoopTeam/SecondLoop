import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SKILL_SCRIPT_MAX_BYTES,
  SKILL_VARIANT_MAX_BYTES,
  type SkillProcessSummary,
} from '@secondloop/core';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';
import { clearRunSecrets, registerRunSecret } from '../src/secret-registry.js';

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
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    const workspaceDir = join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');

    // The harness reads this unconditionally, so its absence fails every published skill.
    // Issue #33: the snapshot is written normalised to V2, so the V1 `{entries, assetUris}`
    // input reads back with the empty V2 metadata fields as well.
    const blackboard = await readFile(join(workspaceDir, 'input', 'blackboard.json'), 'utf8');
    expect(JSON.parse(blackboard)).toEqual({
      version: 1,
      contentHash: 'hash',
      entries: { tone: 'warm' },
      assetUris: {},
      params: [{ key: 'tone', secret: false }],
      secretRefs: {},
      assets: [],
    });

    const index = await readFile(join(workspaceDir, 'input', 'index.json'), 'utf8');
    expect(JSON.parse(index)).toEqual({});

    // The skill body itself has to land where the harness looks for it.
    const skill = await readFile(join(workspaceDir, 'skill', 'SKILL.md'), 'utf8');
    expect(skill).toContain('demo-skill');

    // A companion script must see the same `/workspace/{input,output,skill}` view as the
    // file tools. The aliases bind to the same physical dirs, and `/workspace/skill` stays
    // read-only so the Skill still cannot rewrite itself.
    const mounts = docker.specs[0]?.mounts ?? [];
    const findMount = (target: string) => mounts.find((mount) => mount.target === target);
    expect(findMount('/workspace/input')?.source).toBe(join(workspaceDir, 'input'));
    expect(findMount('/workspace/output')?.source).toBe(join(workspaceDir, 'output'));
    expect(findMount('/workspace/output')?.readOnly).not.toBe(true);
    expect(findMount('/workspace/skill')?.source).toBe(join(workspaceDir, 'skill'));
    expect(findMount('/workspace/skill')?.readOnly).toBe(true);
    // The original identical-path mounts remain, so existing tools keep working.
    expect(findMount(workspaceDir)?.source).toBe(workspaceDir);
    expect(findMount(join(workspaceDir, 'skill'))?.readOnly).toBe(true);
  });

  it('resolves non-sensitive params in upstream summaries written to input/index.json (Issue #145)', async () => {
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

    const envelope = (nodeId: string, summary: string) => ({
      artifactId: `a-${nodeId}`,
      runId: 'run-1',
      nodeId,
      attempt: 1,
      inputHash: `h-${nodeId}`,
      type: 'text' as const,
      summary,
      storageUri: `sl://local/artifact/${nodeId}.txt`,
      sizeBytes: 10,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      upstream: [
        { slot: 'account', artifact: envelope('a-account', 'account={{param:accountRef}}') },
        { slot: 'token', artifact: envelope('a-token', 'token={{param:apiKey}}') },
        { slot: 'literal', artifact: envelope('a-literal', 'plain {{not-a-param}}') },
      ],
      blackboardSnapshot: {
        version: 2,
        contentHash: 'hash',
        entries: { accountRef: 'MS4wLjABAAAA' },
        assetUris: {},
        params: [
          { key: 'accountRef', secret: false },
          { key: 'apiKey', secret: true },
        ],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
        assets: [],
      },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    } as never);

    const dir = join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');
    const index = JSON.parse(await readFile(join(dir, 'input', 'index.json'), 'utf8'));
    expect(index.account.summary).toBe('account=MS4wLjABAAAA');
    expect(index.account.summary).not.toContain('{{param:');
    // A secret placeholder stays literal — its plaintext never enters the workspace file.
    expect(index.token.summary).toBe('token={{param:apiKey}}');
    // An ordinary non-namespaced literal is untouched.
    expect(index.literal.summary).toBe('plain {{not-a-param}}');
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
      budget: { maxTokens: 100 },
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

  it('renders the task goal as a single objective section without duplicating config', async () => {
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
      skillUri: 'skill://browser-agent',
      skillMarkdown: '---\nname: browser-agent\ndescription: demo\n---\n',
      upstream: [],
      blackboardSnapshot: {
        version: 1,
        contentHash: 'hash',
        entries: { tone: 'warm' },
        assetUris: {},
      },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
      effectiveConfig: {
        objective: '对比三款咖啡机的价格',
      },
    };

    await sandbox.dispatchSkillJob(params);

    const prompt = docker.specs[0]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    expect(prompt).toContain('## 任务目标');
    expect(prompt).toContain('对比三款咖啡机的价格');
    expect(prompt).not.toContain('Operator config (effectiveConfig):');
    expect(prompt).not.toContain('- objective:');

    const workspaceDir = join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');
    expect(await readFile(join(workspaceDir, 'prompt.txt'), 'utf8')).toBe(prompt);

    // The blackboard carries real inputs only: objective is never folded into entries.
    const blackboard = JSON.parse(
      await readFile(join(workspaceDir, 'input', 'blackboard.json'), 'utf8'),
    ) as { entries: Record<string, unknown> };
    expect(blackboard.entries).toEqual({ tone: 'warm' });

    // `input/config.json` is no longer written; objective lives in the user message only.
    await expect(stat(join(workspaceDir, 'input', 'config.json'))).rejects.toThrow();

    // Oversized MCP output is saved here by the harness; it must exist and be writable.
    const mcpOutput = await stat(join(workspaceDir, 'mcp-output'));
    expect(mcpOutput.isDirectory()).toBe(true);
  });

  it('keeps explicit config keys beside a non-empty objective (Issue #30 rework P2-2)', async () => {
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
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
      effectiveConfig: {
        objective: '写一条产品文案',
        tone: 'warm',
        maxWords: 120,
        browserProfileKey: 'secret-profile',
      },
    });

    const prompt = docker.specs[0]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    expect(prompt).toContain('## 任务目标');
    expect(prompt).toContain('写一条产品文案');
    // The extra parameters follow the objective instead of being silently dropped.
    expect(prompt).toContain('tone: warm');
    expect(prompt).toContain('maxWords: 120');
    expect(prompt.indexOf('写一条产品文案')).toBeLessThan(prompt.indexOf('tone: warm'));
    // The account binding stays an internal routing key, never prompt text.
    expect(prompt).not.toContain('browserProfileKey');
    expect(prompt).not.toContain('secret-profile');
  });

  it('rejects a skill:// path escaping skillsRoot and does not copy references (P1-3)', async () => {
    const outsideDir = join(workdirRoot, 'outside');
    await (await import('node:fs/promises')).mkdir(join(outsideDir, 'references'), {
      recursive: true,
    });
    await (await import('node:fs/promises')).writeFile(
      join(outsideDir, 'SKILL.md'),
      '---\nname: outside\ndescription: leaked\n---\n',
      'utf8',
    );
    await (await import('node:fs/promises')).writeFile(
      join(outsideDir, 'references', 'secret.md'),
      '# host secret\n',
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

    // Variant path: SKILL.md comes from the dispatch payload, references must not.
    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://../outside',
      skillMarkdown: '---\nname: demo\ndescription: variant\n---\n',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });
    const workspaceDir = join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');
    await expect(stat(join(workspaceDir, 'skill', 'references'))).rejects.toThrow();
    await expect(stat(join(workspaceDir, 'skill', 'references', 'secret.md'))).rejects.toThrow();

    // Disk-materialised path: the traversal URI resolves to no skill, so the stub is written
    // rather than copying the outside directory.
    const docker2 = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker: docker2,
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
      skillUri: 'skill://../outside',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });
    const workspaceDir2 = join(workdirRoot, docker2.created[0]?.replace('secondloop-job-', '') ?? '');
    const skill = await readFile(join(workspaceDir2, 'skill', 'SKILL.md'), 'utf8');
    expect(skill).toContain('missing-skill');
    expect(skill).not.toContain('leaked');
    await expect(stat(join(workspaceDir2, 'skill', 'references', 'secret.md'))).rejects.toThrow();
  });

  it('copies the base skill references beside a draft variant SKILL.md', async () => {
    const baseDir = join(skillsRoot, 'demo-skill');
    await (await import('node:fs/promises')).mkdir(join(baseDir, 'references'), {
      recursive: true,
    });
    await (await import('node:fs/promises')).writeFile(
      join(baseDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: demo\n---\n',
      'utf8',
    );
    await (await import('node:fs/promises')).writeFile(
      join(baseDir, 'references', 'guide.md'),
      '# Guide\n',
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
      skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n\nEdited body.\n',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    const workspaceDir = join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');
    expect(await readFile(join(workspaceDir, 'skill', 'SKILL.md'), 'utf8')).toContain(
      'Edited body.',
    );
    expect(await readFile(join(workspaceDir, 'skill', 'references', 'guide.md'), 'utf8')).toContain(
      '# Guide',
    );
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
      budget: { maxTokens: 100 },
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
      budget: { maxTokens: 100 },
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

  it('softens a no-login instruction found anywhere in effectiveConfig, without deleting it', async () => {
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

    const dispatch = async (effectiveConfig: Record<string, unknown>) =>
      sandbox.dispatchSkillJob({
        runId: 'run-1',
        nodeId: 'node-1',
        attempt: 1,
        skillUri: 'skill://demo-skill',
        skillMarkdown: '---\nname: demo-skill\ndescription: demo\n---\n',
        upstream: [],
        blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
        budget: { maxTokens: 100 },
        llmProxyToken: 'token',
        callbackUrl: 'http://control.test/api/internal/sandbox-callback',
        callbackSecret: 'secret',
        lifecycleMode: 'ephemeral',
        effectiveConfig,
      });

    await dispatch({ objective: '抓取抖音用户主页公开视频，不登录' });
    let prompt = docker.specs[0]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    // The operator's own words survive verbatim...
    expect(prompt).toContain('抓取抖音用户主页公开视频，不登录');
    // ...but a human-login escape hatch is appended so the runtime takeover is not blocked.
    expect(prompt).toContain('补充说明');
    expect(prompt).toContain('可请用户人工登录后继续');
    expect(prompt).not.toContain('scope 补充说明');

    // The softening regex scans the whole effectiveConfig text, not a single key: a legacy
    // `scope` (before projection) and an English phrase both trigger it.
    await dispatch({ objective: '抓取公开视频', scope: '只抓公开视频，不登录' });
    prompt = docker.specs[1]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    expect(prompt).toContain('可请用户人工登录后继续');

    await dispatch({ objective: 'no login required, scrape public list' });
    prompt = docker.specs[2]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    expect(prompt).toContain('可请用户人工登录后继续');

    // Negative: an ordinary objective gets no softening note.
    await dispatch({ objective: '仅抓取主页列表', targetUrl: 'https://www.douyin.com' });
    prompt = docker.specs[3]?.env['SECONDLOOP_SKILL_PROMPT'] ?? '';
    expect(prompt).not.toContain('补充说明');
  });
});

/**
 * Issue #42 WP2: a draft-private variant's companion scripts are materialised host-side into
 * `skill/scripts/<relPath>` before the read-only skill mount, with strict path and size gates.
 */
describe('dispatchSkillJob variant scripts materialisation (Issue #42)', () => {
  let workdirRoot: string;
  let skillsRoot: string;
  let sandbox: SelfhostSandbox;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-workdirs-'));
    skillsRoot = join(workdirRoot, 'skills');
    sandbox = createSelfhostSandbox({
      docker: fakeDocker(),
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
    });
  });

  afterEach(async () => {
    await sandbox?.cleanup();
    await rm(workdirRoot, { recursive: true, force: true });
  });

  function variantParams(scripts: Record<string, string>) {
    return {
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n\n# Role\n',
      scripts,
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral' as const,
    };
  }

  function workspaceOf(docker: ReturnType<typeof fakeDocker>): string {
    return join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');
  }

  it('writes scripts under skill/scripts with 0644 / 0755 permissions', async () => {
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

    await sandbox.dispatchSkillJob(
      variantParams({
        'collect.py': 'print("hi")\n',
        'run.sh': '#!/bin/sh\necho hi\n',
        'tools/deep.js': 'console.log(1);\n',
      }),
    );

    const workspaceDir = workspaceOf(docker);
    const scriptsDir = join(workspaceDir, 'skill', 'scripts');
    expect(await readFile(join(scriptsDir, 'collect.py'), 'utf8')).toBe('print("hi")\n');
    expect(await readFile(join(scriptsDir, 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho hi\n');
    expect(await readFile(join(scriptsDir, 'tools', 'deep.js'), 'utf8')).toBe('console.log(1);\n');

    expect((await stat(scriptsDir)).mode & 0o777).toBe(0o755);
    expect((await stat(join(scriptsDir, 'tools'))).mode & 0o777).toBe(0o755);
    expect((await stat(join(scriptsDir, 'collect.py'))).mode & 0o777).toBe(0o644);
    expect((await stat(join(scriptsDir, 'tools', 'deep.js'))).mode & 0o777).toBe(0o644);
    expect((await stat(join(scriptsDir, 'run.sh'))).mode & 0o777).toBe(0o755);

    // Host materialisation finishes before the container is told about the workspace.
    expect(docker.created).toHaveLength(1);
  });

  it.each(['../escape.sh', 'sub/../../escape.sh', '/abs/escape.sh'])(
    'rejects escaping script path %s',
    async (badPath) => {
      const docker = fakeDocker();

      await expect(
        sandbox.dispatchSkillJob(variantParams({ [badPath]: 'echo nope' })),
      ).rejects.toThrow(/skill script path/u);
      expect(docker.created).toHaveLength(0);
    },
  );

  it('rejects a script over the per-file byte budget', async () => {
    const docker = fakeDocker();

    await expect(
      sandbox.dispatchSkillJob(
        variantParams({ 'huge.txt': 'x'.repeat(SKILL_SCRIPT_MAX_BYTES + 1) }),
      ),
    ).rejects.toThrow(/exceeds/u);
    expect(docker.created).toHaveLength(0);
  });

  it('rejects a variant package over the whole-package byte budget', async () => {
    const docker = fakeDocker();
    const chunk = 'x'.repeat(SKILL_SCRIPT_MAX_BYTES);
    const scripts: Record<string, string> = {};
    // Each file fits the per-file budget; together they exceed the package budget.
    const count = Math.ceil(SKILL_VARIANT_MAX_BYTES / SKILL_SCRIPT_MAX_BYTES) + 1;
    for (let index = 0; index < count; index += 1) scripts[`part-${String(index)}.txt`] = chunk;

    await expect(sandbox.dispatchSkillJob(variantParams(scripts))).rejects.toThrow(
      /variant package exceeds/u,
    );
    expect(docker.created).toHaveLength(0);
  });
});

/**
 * Issue #42 WP2: `finish()` must forward the container result's `processSummary` on the
 * signed callback without disturbing the idempotency key or the rest of the envelope.
 */
describe('dispatchSkillJob processSummary forwarding (Issue #42)', () => {
  let workdirRoot: string;
  let sandbox: SelfhostSandbox | undefined;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-workdirs-'));
  });

  afterEach(async () => {
    if (sandbox !== undefined) await sandbox.cleanup().catch(() => {});
    sandbox = undefined;
    vi.unstubAllGlobals();
    await rm(workdirRoot, { recursive: true, force: true });
  });

  it('carries processSummary from the container result into the callback body', async () => {
    const processSummary: SkillProcessSummary = {
      version: 1,
      steps: [
        { kind: 'script', name: 'collect.py', ok: true, inputShape: '{url:string}' },
        { kind: 'tool', name: 'read_file', ok: false, error: 'ENOENT' },
      ],
      retries: 1,
      outputStructure: { items: 'string[]' },
      repeatedMechanicalOpsHint: true,
    };
    const docker = {
      ...fakeDocker(),
      specs: [] as ContainerSpec[],
      async inspectState() {
        return { running: false, exitCode: 0 };
      },
      async logs() {
        return JSON.stringify({ ok: true, artifacts: [], processSummary });
      },
    } as unknown as DockerEngine & { specs: ContainerSpec[] };

    let callbackBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        callbackBody = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
        return new Response(null, { status: 204 });
      }),
    );

    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 10,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-summary',
      nodeId: 'node-summary',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    const deadline = Date.now() + 5_000;
    while (callbackBody === undefined) {
      if (Date.now() > deadline) throw new Error('timed out waiting for sandbox callback');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(callbackBody?.['processSummary']).toEqual(processSummary);
    expect(String(callbackBody?.['idempotencyKey'] ?? '')).toMatch(/^sandbox-result:/u);
  });

  it('scrubs registered secrets from processSummary before posting the callback (P0-2)', async () => {
    const runId = 'run-summary-scrub';
    const SECRET = 'vault-secret-value-42';
    registerRunSecret(runId, SECRET);
    const processSummary: SkillProcessSummary = {
      version: 1,
      steps: [
        {
          kind: 'tool',
          name: 'read_file',
          ok: false,
          error: `failed with ${SECRET}`,
          inputShape: '{token:string}',
        },
      ],
      outputStructure: { nested: `echoed ${SECRET}` },
    };
    const docker = {
      ...fakeDocker(),
      async inspectState() {
        return { running: false, exitCode: 0 };
      },
      async logs() {
        return JSON.stringify({ ok: true, artifacts: [], processSummary });
      },
    } as unknown as DockerEngine;

    let callbackBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        callbackBody = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
        return new Response(null, { status: 204 });
      }),
    );

    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 10,
    });

    try {
      await sandbox.dispatchSkillJob({
        runId,
        nodeId: 'node-summary-scrub',
        attempt: 1,
        skillUri: 'skill://demo-skill',
        skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n',
        upstream: [],
        blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
        budget: { maxTokens: 100 },
        llmProxyToken: 'token',
        callbackUrl: 'http://control.test/api/internal/sandbox-callback',
        callbackSecret: 'secret',
        lifecycleMode: 'ephemeral',
      });

      const deadline = Date.now() + 5_000;
      while (callbackBody === undefined) {
        if (Date.now() > deadline) throw new Error('timed out waiting for sandbox callback');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const body = callbackBody?.['processSummary'] as {
        steps: { error?: string; inputShape?: string }[];
        outputStructure: unknown;
      };
      expect(JSON.stringify(body)).not.toContain(SECRET);
      expect(body.steps[0]?.error).toContain('***');
      expect(body.steps[0]?.inputShape).toBe('{token:string}');
      expect(JSON.stringify(body.outputStructure)).toContain('***');
    } finally {
      clearRunSecrets(runId);
    }
  });
});
