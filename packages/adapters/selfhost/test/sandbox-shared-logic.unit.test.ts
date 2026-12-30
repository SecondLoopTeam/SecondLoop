import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeDispatchSkillJobParams } from '@secondloop/adapter-tests';
import {
  SKILL_SCRIPT_MAX_BYTES,
  SKILL_VARIANT_MAX_BYTES,
  secretFileName,
  sharedAssetFileName,
  type BlackboardSnapshot,
  type SkillProcessSummary,
  type StoragePort,
} from '@secondloop/core';
import {
  collectWorkspaceArtifacts,
  composeJobPrompt,
  guessMimeType,
  plainEnvContainerEntries,
  postCallback,
  prepareWorkspace,
  sanitizePlainEnvKey,
  SANDBOX_SIGNATURE_HEADER,
  scrubHostPaths,
  secretParamsOf,
  type SandboxJobCallbackBody,
} from '../src/sandbox-shared.js';
import { scrubProcessSummary } from '../src/process-summary-scrub.js';
import { clearRunSecrets, registerRunSecret } from '../src/secret-registry.js';

const tempDirs: string[] = [];

async function tempDir(prefix = 'sl-shared-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function storageStub(): StoragePort & {
  objects: Map<string, { bytes: Uint8Array; mime?: string }>;
} {
  const objects = new Map<string, { bytes: Uint8Array; mime?: string }>();
  return {
    objects,
    async putObject(key: string, body: ArrayBuffer | ReadableStream, mime?: string) {
      objects.set(key, { bytes: new Uint8Array(body as ArrayBuffer), ...(mime === undefined ? {} : { mime }) });
      return `sl://local/${key}`;
    },
    async getDownloadUrl(key: string) {
      return `http://dl.test/${key}`;
    },
    async createUploadTarget() {
      throw new Error('not used');
    },
    async deleteObject() {},
    async listObjects() {
      return [];
    },
    async deleteObjects() {
      return 0;
    },
    async readObject() {
      return new Uint8Array();
    },
  } as unknown as StoragePort & { objects: Map<string, { bytes: Uint8Array; mime?: string }> };
}

const SECRET_MD = '---\nname: demo-skill\ndescription: demo\n---\n\n# Role\n\nDo the thing.\n';

async function makeSkillsRoot(): Promise<{ root: string; skillsRoot: string }> {
  const root = await tempDir('sl-shared-root-');
  const skillsRoot = join(root, 'skills');
  const skillDir = join(skillsRoot, 'demo-skill');
  await mkdir(join(skillDir, 'references'), { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), SECRET_MD, 'utf8');
  await writeFile(join(skillDir, 'references', 'guide.md'), '# Guide\n', 'utf8');
  return { root, skillsRoot };
}

describe('sandbox plain env and secret channel', () => {
  it('sanitises plain env keys and disambiguates collisions with numeric suffixes', () => {
    expect(sanitizePlainEnvKey('api-key')).toBe('API_KEY');
    expect(sanitizePlainEnvKey('飞书-群名')).toMatch(/^[A-Z0-9_]+$/u);
    const entries = plainEnvContainerEntries({
      'A-B': 'hyphen',
      A_B: 'underscore',
      api_key: 'apitest',
    });
    expect(entries['SECONDLOOP_ENV_A_B']).toBe('hyphen');
    expect(entries['SECONDLOOP_ENV_A_B_2']).toBe('underscore');
    expect(entries['SECONDLOOP_ENV_API_KEY']).toBe('apitest');
    expect(Object.keys(entries)).toHaveLength(3);
  });

  it('delivers explicitly referenced secrets only via env + input/secrets, never prompt/blackboard', async () => {
    const { root, skillsRoot } = await makeSkillsRoot();
    const ws = join(root, 'job-secret');
    const secret = 'explicit-secret-value-9876';
    const params = makeDispatchSkillJobParams({
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n',
      blackboardSnapshot: {
        version: 2,
        contentHash: 'hash',
        entries: { FEISHU_GROUP_NAME: '运营群' },
        assetUris: {},
        params: [{ key: 'apiKey', secret: true }],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
        assets: [],
      } as unknown as BlackboardSnapshot,
      effectiveConfig: { envPlain: '{{env:FEISHU_GROUP_NAME}}', envSecret: '{{env:apiKey}}' },
      upstream: [],
    } as never);
    (params as unknown as { secretParams: Record<string, string> }).secretParams = { apiKey: secret };
    (params as unknown as { plainEnv: Record<string, string> }).plainEnv = {
      FEISHU_GROUP_NAME: '运营群',
    };

    const prompt = composeJobPrompt(params);
    const { secretEnv, plainEnvVars } = await prepareWorkspace(
      ws,
      params,
      { skillsRoot, privatePermissions: true },
      prompt,
    );

    expect(Object.values(secretEnv)).toEqual([secret]);
    expect(Object.keys(secretEnv).filter((key) => key.startsWith('SECRET_PARAM_'))).toHaveLength(1);
    expect(plainEnvVars['SECONDLOOP_ENV_FEISHU_GROUP_NAME']).toBe('运营群');
    expect(await readFile(join(ws, 'input', 'secrets', secretFileName('apiKey')), 'utf8')).toBe(secret);
    if (process.platform !== 'win32') {
      expect((await stat(join(ws, 'input', 'secrets'))).mode & 0o777).toBe(0o700);
      expect((await stat(join(ws, 'input', 'secrets', secretFileName('apiKey')))).mode & 0o777).toBe(0o600);
    }

    const promptFile = await readFile(join(ws, 'prompt.txt'), 'utf8');
    const blackboard = await readFile(join(ws, 'input', 'blackboard.json'), 'utf8');
    const envJson = await readFile(join(ws, 'input', 'env.json'), 'utf8');
    expect(promptFile).not.toContain(secret);
    expect(blackboard).not.toContain(secret);
    expect(envJson).not.toContain(secret);
    expect(JSON.parse(envJson)).toEqual({ FEISHU_GROUP_NAME: '运营群' });
    expect(promptFile).toContain('运营群');
    expect(promptFile).toContain('SECRET_PARAM_APIKEY');
    expect(promptFile).toContain('input/secrets/');
    expect(promptFile).not.toContain('## 敏感参数');
  });

  it('gives two equal-length Chinese secret keys distinct files and env vars', async () => {
    const { root, skillsRoot } = await makeSkillsRoot();
    const ws = join(root, 'job-chinese-secret');
    const params = makeDispatchSkillJobParams({
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n',
      blackboardSnapshot: {
        version: 2,
        contentHash: 'hash',
        entries: {},
        assetUris: {},
        params: [],
        secretRefs: {},
        assets: [],
      } as unknown as BlackboardSnapshot,
      upstream: [],
    } as never);
    (params as unknown as { secretParams: Record<string, string> }).secretParams = {
      后台密码: 'v1',
      接口密钥: 'v2',
    };

    const { secretEnv } = await prepareWorkspace(
      ws,
      params,
      { skillsRoot, privatePermissions: true },
      composeJobPrompt(params),
    );
    const secretKeys = Object.keys(secretEnv);
    expect(secretKeys).toHaveLength(2);
    expect(new Set(secretKeys).size).toBe(2);
    const files = await readdir(join(ws, 'input', 'secrets'));
    expect(files).toHaveLength(2);
    expect(new Set(files).size).toBe(2);
  });

  it('writes no secret channel or shared index when nothing is explicitly referenced', async () => {
    const { root, skillsRoot } = await makeSkillsRoot();
    const ws = join(root, 'job-no-secret');
    const params = makeDispatchSkillJobParams({
      skillUri: 'skill://demo-skill',
      blackboardSnapshot: {
        version: 2,
        contentHash: 'hash',
        entries: {},
        assetUris: {},
        params: [{ key: 'apiKey', secret: true }],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
        assets: [],
      } as unknown as BlackboardSnapshot,
      upstream: [],
    });
    const { secretEnv, plainEnvVars } = await prepareWorkspace(
      ws,
      params,
      { skillsRoot },
      composeJobPrompt(params),
    );
    expect(secretEnv).toEqual({});
    expect(plainEnvVars).toEqual({});
    expect(secretParamsOf(params)).toEqual({});
    await expect(stat(join(ws, 'input', 'secrets'))).rejects.toThrow();
    await expect(stat(join(ws, 'input', 'shared-index.json'))).rejects.toThrow();
  });
});

describe('sandbox workspace preparation and skill safety', () => {
  it('writes blackboard.json and index.json for a skill materialised from disk', async () => {
    const { root, skillsRoot } = await makeSkillsRoot();
    const ws = join(root, 'job-layout');
    const params = makeDispatchSkillJobParams({
      skillUri: 'skill://demo-skill',
      blackboardSnapshot: {
        version: 1,
        contentHash: 'hash',
        entries: { tone: 'warm' },
        assetUris: {},
      } as unknown as BlackboardSnapshot,
      upstream: [],
    });
    await prepareWorkspace(ws, params, { skillsRoot }, composeJobPrompt(params));

    const blackboard = JSON.parse(await readFile(join(ws, 'input', 'blackboard.json'), 'utf8'));
    expect(blackboard).toEqual({
      version: 1,
      contentHash: 'hash',
      entries: { tone: 'warm' },
      assetUris: {},
      params: [{ key: 'tone', secret: false }],
      secretRefs: {},
      assets: [],
    });
    expect(JSON.parse(await readFile(join(ws, 'input', 'index.json'), 'utf8'))).toEqual({});
    expect(await readFile(join(ws, 'skill', 'SKILL.md'), 'utf8')).toContain('demo-skill');
    expect(await readFile(join(ws, 'skill', 'references', 'guide.md'), 'utf8')).toBe('# Guide\n');
    expect(await readFile(join(ws, 'prompt.txt'), 'utf8')).toContain('Run skill skill://demo-skill');
  });

  it('resolves non-sensitive upstream summary params while keeping secret placeholders literal (Issue #145)', async () => {
    const { root, skillsRoot } = await makeSkillsRoot();
    const ws = join(root, 'job-upstream');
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
    const params = makeDispatchSkillJobParams({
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
      } as unknown as BlackboardSnapshot,
    } as never);
    await prepareWorkspace(ws, params, { skillsRoot }, composeJobPrompt(params));
    const index = JSON.parse(await readFile(join(ws, 'input', 'index.json'), 'utf8'));
    expect(index.account.summary).toBe('account=MS4wLjABAAAA');
    expect(index.account.summary).not.toContain('{{param:');
    expect(index.token.summary).toBe('token={{param:apiKey}}');
    expect(index.literal.summary).toBe('plain {{not-a-param}}');
  });

  it('rejects a skill:// path escaping skillsRoot and does not copy references (P1-3)', async () => {
    const { root, skillsRoot } = await makeSkillsRoot();
    const outsideDir = join(root, 'outside');
    await mkdir(join(outsideDir, 'references'), { recursive: true });
    await writeFile(join(outsideDir, 'SKILL.md'), '---\nname: outside\ndescription: leaked\n---\n', 'utf8');
    await writeFile(join(outsideDir, 'references', 'secret.md'), '# host secret\n', 'utf8');

    const wsVariant = join(root, 'job-escape-variant');
    const variantParams = makeDispatchSkillJobParams({
      skillUri: 'skill://../outside',
      skillMarkdown: '---\nname: demo\ndescription: variant\n---\n',
      upstream: [],
    });
    await prepareWorkspace(wsVariant, variantParams, { skillsRoot }, composeJobPrompt(variantParams));
    await expect(stat(join(wsVariant, 'skill', 'references'))).rejects.toThrow();
    await expect(stat(join(wsVariant, 'skill', 'references', 'secret.md'))).rejects.toThrow();

    const wsDisk = join(root, 'job-escape-disk');
    const diskParams = makeDispatchSkillJobParams({ skillUri: 'skill://../outside', upstream: [] });
    await prepareWorkspace(wsDisk, diskParams, { skillsRoot }, composeJobPrompt(diskParams));
    const skill = await readFile(join(wsDisk, 'skill', 'SKILL.md'), 'utf8');
    expect(skill).toContain('missing-skill');
    expect(skill).not.toContain('leaked');
    await expect(stat(join(wsDisk, 'skill', 'references', 'secret.md'))).rejects.toThrow();
  });

  it('copies the base skill references beside a draft variant SKILL.md', async () => {
    const { root, skillsRoot } = await makeSkillsRoot();
    const ws = join(root, 'job-variant-references');
    const params = makeDispatchSkillJobParams({
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n\nEdited body.\n',
      upstream: [],
    });
    await prepareWorkspace(ws, params, { skillsRoot }, composeJobPrompt(params));
    expect(await readFile(join(ws, 'skill', 'SKILL.md'), 'utf8')).toContain('Edited body.');
    expect(await readFile(join(ws, 'skill', 'references', 'guide.md'), 'utf8')).toBe('# Guide\n');
  });

  it('writes variant scripts with 0644/0755 permissions and enforces path + byte budgets', async () => {
    const { root, skillsRoot } = await makeSkillsRoot();
    const ws = join(root, 'job-scripts');
    const params = makeDispatchSkillJobParams({
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n',
      upstream: [],
    });
    (params as unknown as { scripts: Record<string, string> }).scripts = {
      'collect.py': 'print("hi")\n',
      'run.sh': '#!/bin/sh\necho hi\n',
      'tools/deep.js': 'console.log(1);\n',
    };
    await prepareWorkspace(ws, params, { skillsRoot }, composeJobPrompt(params));
    const scriptsDir = join(ws, 'skill', 'scripts');
    expect(await readFile(join(scriptsDir, 'collect.py'), 'utf8')).toBe('print("hi")\n');
    expect(await readFile(join(scriptsDir, 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho hi\n');
    expect(await readFile(join(scriptsDir, 'tools', 'deep.js'), 'utf8')).toBe('console.log(1);\n');
    if (process.platform !== 'win32') {
      expect((await stat(scriptsDir)).mode & 0o777).toBe(0o755);
      expect((await stat(join(scriptsDir, 'tools'))).mode & 0o777).toBe(0o755);
      expect((await stat(join(scriptsDir, 'collect.py'))).mode & 0o777).toBe(0o644);
      expect((await stat(join(scriptsDir, 'tools', 'deep.js'))).mode & 0o777).toBe(0o644);
      expect((await stat(join(scriptsDir, 'run.sh'))).mode & 0o777).toBe(0o755);
    }

    for (const badPath of ['../escape.sh', 'sub/../../escape.sh', '/abs/escape.sh']) {
      const badWs = join(root, `bad-${String(badPath.length)}-${Math.random().toString(36).slice(2, 6)}`);
      const badParams = makeDispatchSkillJobParams({
        skillUri: 'skill://demo-skill',
        skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n',
        upstream: [],
      });
      (badParams as unknown as { scripts: Record<string, string> }).scripts = { [badPath]: 'echo nope' };
      await expect(
        prepareWorkspace(badWs, badParams, { skillsRoot }, composeJobPrompt(badParams)),
      ).rejects.toThrow(/skill script path/u);
    }

    const hugeWs = join(root, 'job-huge');
    const hugeParams = makeDispatchSkillJobParams({
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n',
      upstream: [],
    });
    (hugeParams as unknown as { scripts: Record<string, string> }).scripts = {
      'huge.txt': 'x'.repeat(SKILL_SCRIPT_MAX_BYTES + 1),
    };
    await expect(
      prepareWorkspace(hugeWs, hugeParams, { skillsRoot }, composeJobPrompt(hugeParams)),
    ).rejects.toThrow(/exceeds/u);

    const packageWs = join(root, 'job-package-huge');
    const packageParams = makeDispatchSkillJobParams({
      skillUri: 'skill://demo-skill',
      skillMarkdown: '---\nname: demo-skill\ndescription: variant\n---\n',
      upstream: [],
    });
    const scripts: Record<string, string> = {};
    const count = Math.ceil(SKILL_VARIANT_MAX_BYTES / SKILL_SCRIPT_MAX_BYTES) + 1;
    for (let index = 0; index < count; index += 1) {
      scripts[`part-${String(index)}.txt`] = 'x'.repeat(SKILL_SCRIPT_MAX_BYTES);
    }
    (packageParams as unknown as { scripts: Record<string, string> }).scripts = scripts;
    await expect(
      prepareWorkspace(packageWs, packageParams, { skillsRoot }, composeJobPrompt(packageParams)),
    ).rejects.toThrow(/variant package exceeds/u);
  });
});

describe('composeJobPrompt task goal and shared settings', () => {
  it('interpolates config refs, softens no-login instructions, and appends operator corrections', () => {
    const params = makeDispatchSkillJobParams({
      runId: 'run-prompt',
      nodeId: 'node-prompt',
      skillMarkdown: '---\nname: demo\ndescription: demo\n---\n',
      effectiveConfig: {
        objective: '写一条产品文案，禁止登录后直接发布',
        topic: '{{param:brand}}',
        credential: '{{param:apiKey}}',
        logo: '{{asset:品牌 Logo.png}}',
        pending: '{{asset:待上传.png}}',
        tone: 'warm',
        maxWords: 120,
        browserProfileKey: 'secret-profile',
      },
      revisionInstructions: ['更口语化'],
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
      } as unknown as BlackboardSnapshot,
      upstream: [],
    } as never);
    (params as unknown as { secretParams: Record<string, string> }).secretParams = {
      apiKey: 'MY_API_KEY_VALUE',
    };
    const prompt = composeJobPrompt(params);
    expect(prompt).toContain('## 任务目标');
    expect(prompt.match(/## 任务目标/gu)).toHaveLength(1);
    expect(prompt).toContain('写一条产品文案，禁止登录后直接发布');
    expect(prompt).toContain('补充说明：如遇登录墙');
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
    expect(prompt).toContain('tone: warm');
    expect(prompt).toContain('maxWords: 120');
    expect(prompt).not.toContain('browserProfileKey');
    expect(prompt).not.toContain('secret-profile');
    expect(prompt).toContain('更口语化');
    expect(prompt.indexOf('写一条产品文案')).toBeLessThan(prompt.indexOf('tone: warm'));
  });

  it('writes a signed-URL shared-asset index without duplicating the shared-settings prompt', async () => {
    const { root, skillsRoot } = await makeSkillsRoot();
    const ws = join(root, 'job-shared');
    const storage = storageStub();
    const params = makeDispatchSkillJobParams({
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
      } as unknown as BlackboardSnapshot,
    } as never);
    await prepareWorkspace(
      ws,
      params,
      { skillsRoot, storage },
      'prompt body',
    );
    const sharedIndex = JSON.parse(await readFile(join(ws, 'input', 'shared-index.json'), 'utf8'));
    expect(sharedIndex.logo).toMatchObject({
      name: 'Logo.png',
      downloadUrl: 'http://dl.test/shared/logo.png',
    });
    const prompt = await readFile(join(ws, 'prompt.txt'), 'utf8');
    expect(prompt).not.toContain('## 共享素材');
    expect(prompt).not.toContain('sl://local');
  });
});

describe('artifact collection, path scrubbing and processSummary scrubbing', () => {
  it('scrubs host paths while keeping /workspace and public URLs readable', () => {
    const out = scrubHostPaths(
      'at /Volumes/Host/project/workdirs/run-1/output/manifest.json: bad\n' +
        'at file:///tmp/host-run/output/manifest.json\n' +
        'kept /workspace/output/manifest.json and https://example.com/x.json\n',
      '/Volumes/Host/project/workdirs/run-1',
    );
    expect(out).not.toMatch(/\/Volumes|\/tmp\/host-run/u);
    expect(out).toContain('/workspace/output/manifest.json');
    expect(out).toContain('https://example.com/x.json');
    expect(out).toContain('<本机路径>');
    expect(out).toContain('file:///<本机路径>');
  });

  it('scrubs text artifacts before storage, preserves binary bytes, and enforces per-file gates', async () => {
    const root = await tempDir('sl-artifacts-');
    const ws = join(root, 'job');
    const output = join(ws, 'output');
    await mkdir(output, { recursive: true });
    const secret = 'S3CR3T-VALUE-LONG-ENOUGH';
    await writeFile(join(output, 'report.md'), `# Note\napi=${secret}\n`, 'utf8');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    await writeFile(join(output, 'image.png'), pngBytes);
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'TOP SECRET', 'utf8');
    await symlink(outside, join(output, 'leak.txt'));
    const storage = storageStub();
    const params = makeDispatchSkillJobParams({
      runId: 'run-art',
      nodeId: 'node-art',
      attempt: 2,
      upstream: [],
    });
    const parsed = {
      ok: true,
      artifacts: [
        { relativePath: 'report.md', type: 'markdown' },
        { relativePath: 'image.png', type: 'image' },
        { relativePath: '../escape.txt', type: 'text' },
        { relativePath: 'leak.txt', type: 'text' },
      ],
    };
    const envelopes = await collectWorkspaceArtifacts(
      'job-1',
      ws,
      params,
      parsed,
      (text) => text.split(secret).join('***'),
      storage,
    );
    expect(envelopes).toHaveLength(2);
    const report = [...storage.objects.entries()].find(([key]) => key.endsWith('report.md'));
    expect(report).toBeDefined();
    expect(Buffer.from(report?.[1].bytes ?? []).toString('utf8')).toContain('***');
    expect(Buffer.from(report?.[1].bytes ?? []).toString('utf8')).not.toContain(secret);
    expect(report?.[1].mime).toBe('text/markdown');
    expect(report?.[0]).toBe('artifacts/run-art/node-art/2/report.md');
    expect(envelopes.find((entry) => entry.summary === 'report.md')?.sizeBytes).toBe(
      Buffer.byteLength(`# Note\napi=***\n`, 'utf8'),
    );
    const image = [...storage.objects.entries()].find(([key]) => key.endsWith('image.png'));
    expect(image?.[1].bytes).toEqual(new Uint8Array(pngBytes));
    expect(image?.[1].mime).toBe('image/png');
    expect([...storage.objects.keys()].some((key) => key.includes('escape') || key.includes('leak'))).toBe(false);

    expect(guessMimeType('a.json')).toBe('application/json');
    expect(guessMimeType('a.md')).toBe('text/markdown');
    expect(guessMimeType('a.png')).toBe('image/png');
    expect(guessMimeType('a.jpeg')).toBe('image/jpeg');
    expect(guessMimeType('a.mp4')).toBe('video/mp4');
    expect(guessMimeType('a.wav')).toBe('audio/wav');
    expect(guessMimeType('a.txt')).toBe('text/plain');
    expect(guessMimeType('a.pdf')).toBe('application/pdf');
    expect(guessMimeType('a.zip')).toBe('application/zip');
    expect(guessMimeType('a.bin')).toBe('application/octet-stream');
  });

  it('scrubs registered and per-job secrets recursively from processSummary while keeping type shapes', () => {
    const runId = 'run-summary-scrub-unit';
    const secret = 'vault-secret-value-42';
    registerRunSecret(runId, secret);
    const summary: SkillProcessSummary = {
      version: 1,
      steps: [
        {
          kind: 'tool',
          name: 'read_file',
          ok: false,
          error: `failed with ${secret}`,
          inputShape: '{token:string}',
          resultShape: `{value:${secret}}`,
        },
        {
          kind: 'script',
          name: `tool-${secret}`,
          ok: true,
        },
      ],
      retries: 2,
      outputStructure: { nested: `echoed ${secret}`, count: 3 },
      repeatedMechanicalOpsHint: true,
    };
    try {
      const scrubbed = scrubProcessSummary(runId, summary, ['MY_API_KEY_VALUE']);
      expect(JSON.stringify(scrubbed)).not.toContain(secret);
      expect(JSON.stringify(scrubbed)).not.toContain('MY_API_KEY_VALUE');
      expect(scrubbed.steps[0]?.error).toContain('***');
      expect(scrubbed.steps[0]?.inputShape).toBe('{token:string}');
      expect(scrubbed.steps[0]?.resultShape).toContain('***');
      expect(scrubbed.steps[1]?.name).toContain('***');
      expect(scrubbed.outputStructure).toEqual({ nested: 'echoed ***', count: 3 });
      expect(scrubbed.retries).toBe(2);
      expect(scrubbed.repeatedMechanicalOpsHint).toBe(true);
    } finally {
      clearRunSecrets(runId);
    }
  });
});

describe('postCallback retry and signature contract', () => {
  const params = makeDispatchSkillJobParams({
    callbackUrl: 'http://127.0.0.1:9/callback',
    callbackSecret: '{{SECRET_dummycbsec}}',
  });
  const body: SandboxJobCallbackBody = {
    runId: 'run-cb',
    nodeId: 'node-cb',
    attempt: 1,
    idempotencyKey: 'sandbox-result:job-1',
    status: 'succeeded',
    artifacts: [],
    usage: { promptTokens: 0, completionTokens: 0, sandboxSeconds: 0, modelCalls: 0 },
  };
  const sign = (secret: string, raw: string): string =>
    `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

  it('signs the exact raw body and forwards redirect:error', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    await postCallback(params, body, sign, { redirect: 'error' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:9/callback');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    const raw = String(init.body);
    expect(raw).toBe(JSON.stringify(body));
    expect((init.headers as Record<string, string>)[SANDBOX_SIGNATURE_HEADER]).toBe(
      sign(params.callbackSecret, raw),
    );
  });

  it('retries 5xx and network failures, but never retries or throws on 4xx', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const promise = postCallback(params, body, sign, { redirect: 'error' });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(promise).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const allFail = vi.fn(async () => new Response('down', { status: 500 }));
    vi.stubGlobal('fetch', allFail);
    const failing = postCallback(params, body, sign, { redirect: 'error' });
    const expectation = expect(failing).rejects.toThrow(/HTTP 500/u);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await expectation;
    expect(allFail).toHaveBeenCalledTimes(3);

    const clientError = vi.fn(async () => new Response('bad signature', { status: 403 }));
    vi.stubGlobal('fetch', clientError);
    await expect(postCallback(params, body, sign, { redirect: 'error' })).resolves.toBeUndefined();
    expect(clientError).toHaveBeenCalledTimes(1);
  });
});
