import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sharedAssetFileName } from '@secondloop/core';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';

/**
 * Issue #33 WP3 sandbox workspace wiring: uploaded shared assets get a signed-URL index that
 * the harness pulls to `input/shared/<file>`, and an explicitly referenced sensitive parameter
 * is delivered only through the controlled channel (`SECRET_PARAM_<KEY>` env + `input/secrets`),
 * never into `prompt.txt` or `blackboard.json`.
 */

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

function storageStub(): { getDownloadUrl: (key: string) => Promise<string> } {
  return { getDownloadUrl: async (key: string) => `http://dl.test/${key}` };
}

describe('dispatchSkillJob shared settings + secret channel', () => {
  let workdirRoot: string;
  let skillsRoot: string;
  let sandbox: SelfhostSandbox;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-shared-'));
    skillsRoot = join(workdirRoot, 'skills');
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(skillsRoot, 'demo-skill'), { recursive: true });
    await writeFile(
      join(skillsRoot, 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: demo\n---\n\n# Role\n',
      'utf8',
    );
  });

  afterEach(async () => {
    await sandbox?.cleanup();
    await rm(workdirRoot, { recursive: true, force: true });
  });

  function workspaceDir(docker: { created: string[] }): string {
    return join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');
  }

  it('writes a signed-URL shared-asset index and mounts a readable path in the prompt', async () => {
    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
      storage: storageStub() as never,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      upstream: [],
      blackboardSnapshot: {
        version: 2,
        contentHash: 'hash',
        entries: {},
        assetUris: {},
        params: [],
        secretRefs: {},
        assets: [
          {
            slotId: 'logo',
            name: 'Logo.png',
            mimeType: 'image/png',
            sizeBytes: 100,
            purpose: '品牌 Logo',
            uploaded: true,
            uri: 'sl://local/shared/logo.png',
          },
        ],
      },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    const dir = workspaceDir(docker);
    const sharedIndex = JSON.parse(await readFile(join(dir, 'input', 'shared-index.json'), 'utf8'));
    expect(sharedIndex['logo']).toMatchObject({
      name: 'Logo.png',
      downloadUrl: 'http://dl.test/shared/logo.png',
    });

    const prompt = await readFile(join(dir, 'prompt.txt'), 'utf8');
    // Issue #33 P1-3: the shared parameter/asset sections are rendered once, by the container's
    // `renderInputContext` from `blackboard.json` + `shared-index.json`. The sandbox prompt must
    // not duplicate them, and the internal sl:// key never reaches the prompt either way.
    expect(prompt).not.toContain('## 共享素材');
    expect(prompt).not.toContain('sl://local');
  });

  it('delivers an explicitly referenced secret only via env + input/secrets, never prompt/blackboard', async () => {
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

    const params = {
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      upstream: [],
      blackboardSnapshot: {
        version: 2,
        contentHash: 'hash',
        entries: {},
        assetUris: {},
        params: [{ key: 'apiKey', secret: true }],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
        assets: [],
      },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral' as const,
      // WP3-only controlled channel (delivered by the executor).
      secretParams: { apiKey: 'MY_API_KEY_VALUE' },
    };
    await sandbox.dispatchSkillJob(params as never);

    const dir = workspaceDir(docker);
    const prompt = await readFile(join(dir, 'prompt.txt'), 'utf8');
    const blackboard = await readFile(join(dir, 'input', 'blackboard.json'), 'utf8');

    // No plaintext in the prompt or the blackboard snapshot.
    expect(prompt).not.toContain('MY_API_KEY_VALUE');
    expect(blackboard).not.toContain('MY_API_KEY_VALUE');
    // The shared-settings sections are single-sourced in the container renderer, so the
    // sandbox prompt carries no second copy.
    expect(prompt).not.toContain('## 敏感参数');

    // Delivered through both channels, only for the referenced key.
    const spec = docker.specs[0];
    expect(spec?.env['SECRET_PARAM_APIKEY']).toBe('MY_API_KEY_VALUE');
    expect(await readFile(join(dir, 'input', 'secrets', 'apiKey'), 'utf8')).toBe('MY_API_KEY_VALUE');
  });

  it('interpolates config refs: non-secret value, secret hint, uploaded asset path, pending placeholder', async () => {
    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
      storage: storageStub() as never,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      upstream: [],
      effectiveConfig: {
        topic: '{{param:brand}}',
        credential: '{{param:apiKey}}',
        logo: '{{asset:品牌 Logo.png}}',
        pending: '{{asset:待上传.png}}',
      },
      blackboardSnapshot: {
        version: 2,
        contentHash: 'hash',
        entries: { brand: '科技极客' },
        assetUris: {},
        params: [
          { key: 'brand', secret: false },
          { key: 'apiKey', secret: true },
        ],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
        assets: [
          {
            slotId: 'logo',
            name: '品牌 Logo.png',
            uploaded: true,
            uri: 'sl://local/shared/logo.png',
            mimeType: 'image/png',
          },
          { slotId: 'pending', name: '待上传.png', uploaded: false },
        ],
      },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
      secretParams: { apiKey: 'MY_API_KEY_VALUE' },
    } as never);

    const dir = workspaceDir(docker);
    const prompt = await readFile(join(dir, 'prompt.txt'), 'utf8');
    expect(prompt).toContain('topic: 科技极客');
    expect(prompt).not.toContain('{{param:apiKey}}');
    expect(prompt).toContain('敏感参数 apiKey');
    expect(prompt).toContain('SECRET_PARAM_APIKEY');
    expect(prompt).not.toContain('MY_API_KEY_VALUE');
    expect(prompt).toContain(`/workspace/input/shared/${sharedAssetFileName('品牌 Logo.png')}`);
    expect(prompt).not.toContain('{{asset:品牌 Logo.png}}');
    // A pending slot was never uploaded, so the placeholder stays literal.
    expect(prompt).toContain('{{asset:待上传.png}}');
    expect(prompt).not.toContain(sharedAssetFileName('待上传.png'));
  });

  it('writes no secret channel at all when nothing is explicitly referenced', async () => {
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
        version: 2,
        contentHash: 'hash',
        entries: {},
        assetUris: {},
        params: [{ key: 'apiKey', secret: true }],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
        assets: [],
      },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    const spec = docker.specs[0];
    expect(Object.keys(spec?.env ?? {}).some((key) => key.startsWith('SECRET_PARAM_'))).toBe(false);
    const dir = workspaceDir(docker);
    await expect(stat(join(dir, 'input', 'secrets'))).rejects.toThrow();
    // An ordinary job writes no shared index either.
    await expect(stat(join(dir, 'input', 'shared-index.json'))).rejects.toThrow();
  });
});
