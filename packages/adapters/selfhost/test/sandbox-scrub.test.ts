import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';

/**
 * Issue #33 P0-1 / P0-2 / P0-4 regression: a controlled secret's plaintext must never persist
 * in the container log or a stored text artifact, the secret files must be cleaned up on a
 * failed start, and two equal-length Chinese secret keys must not collapse into one file.
 */

const SECRET = 'S3CR3T-VALUE-LONG-ENOUGH';

interface FakeDocker extends DockerEngine {
  specs: ContainerSpec[];
}

function fakeDocker(opts: {
  exitCode?: number;
  running?: boolean;
  logs?: string;
  artifact?: { path: string; content: string };
  failStart?: boolean;
  failCreate?: boolean;
}): FakeDocker {
  const specs: ContainerSpec[] = [];
  return {
    specs,
    async createContainer(_name: string, spec: ContainerSpec) {
      specs.push(spec);
      if (opts.failCreate === true) throw new Error('docker daemon unavailable');
      await mkdir(join(spec.workspaceDir, 'output'), { recursive: true });
      if (opts.artifact !== undefined) {
        await writeFile(join(spec.workspaceDir, 'output', opts.artifact.path), opts.artifact.content);
      }
      return 'fake-container';
    },
    async startContainer() {
      if (opts.failStart === true) throw new Error('container runtime refused to start');
    },
    async killContainer() {},
    async removeContainer() {},
    async inspectState() {
      if (opts.running === true) return { running: true, exitCode: null };
      return { running: false, exitCode: opts.exitCode ?? 0 };
    },
    async logs() {
      return opts.logs ?? '{"ok":false,"error":"boom"}';
    },
  } as unknown as FakeDocker;
}

interface CapturedStorage {
  objects: Map<string, Uint8Array>;
  getDownloadUrl(key: string): Promise<string>;
}

function storageStub(): CapturedStorage {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async getDownloadUrl(key: string) {
      return `http://dl.test/${key}`;
    },
    async putObject(key: string, body: ArrayBuffer) {
      objects.set(key, new Uint8Array(body));
      return `sl://local/${key}`;
    },
  } as unknown as CapturedStorage;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Resolve true only when `path` is genuinely absent. `fs.stat` rejects with ENOENT for a
 * missing path, but with other codes (EACCES, EIO, ENOTDIR, …) when something is actually
 * wrong. Treating those as "deleted" would let a secret that is still on disk slip past the
 * guard, so only ENOENT returns true; every other error is rethrown.
 */
async function statMissing(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return true;
    throw error;
  }
}

describe('sandbox secret persistence guards (Issue #33 P0/P1)', () => {
  let workdirRoot: string;
  let sandbox: SelfhostSandbox | undefined;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-scrub-'));
    // A 204 callback is enough; the run path is what we assert, not delivery.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
  });

  afterEach(async () => {
    if (sandbox !== undefined) await sandbox.cleanup().catch(() => {});
    sandbox = undefined;
    vi.unstubAllGlobals();
    await rm(workdirRoot, { recursive: true, force: true });
  });

  function dispatchParams(extra: Record<string, unknown>): Record<string, unknown> {
    return {
      runId: 'run-scrub',
      nodeId: 'node-scrub',
      attempt: 1,
      skillUri: 'skill://nonexistent',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
      ...extra,
    };
  }

  it('writes the scrubbed logs to container.log and scrubs a text artifact before storage', async () => {
    const docker = fakeDocker({
      exitCode: 0,
      logs: JSON.stringify({
        ok: true,
        artifacts: [{ relativePath: 'note.md', type: 'markdown' }],
      }) + `\nleaked ${SECRET}`,
      artifact: { path: 'note.md', content: `# Note\napi=${SECRET}\n` },
    });
    const storage = storageStub();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 10,
      storage: storage as never,
    });

    await sandbox.dispatchSkillJob(
      dispatchParams({ secretParams: { apiKey: SECRET } }) as never,
    );

    const workspaceDir = docker.specs[0]!.workspaceDir;
    await waitFor(async () => {
      try {
        await stat(join(workspaceDir, 'container.log'));
        return storage.objects.size > 0;
      } catch {
        return false;
      }
    });

    const containerLog = await readFile(join(workspaceDir, 'container.log'), 'utf8');
    expect(containerLog).not.toContain(SECRET);
    expect(containerLog).toContain('***');

    const stored = [...storage.objects.values()][0]!;
    const storedText = Buffer.from(stored).toString('utf8');
    expect(storedText).not.toContain(SECRET);
    expect(storedText).toContain('***');

    // The controlled secret files are erased once the container is gone. `finish()` writes
    // container.log and stores artifacts before its `finally` drops `input/secrets`, so wait
    // for the postcondition instead of asserting on the same tick that wrote the log. Only a
    // genuine absence (ENOENT) counts: any other stat failure must surface, never pass as a
    // successful deletion.
    const secretsDir = join(workspaceDir, 'input', 'secrets');
    await waitFor(() => statMissing(secretsDir));
    await expect(stat(secretsDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('treats only ENOENT as gone; a non-ENOENT stat error is rethrown, never mistaken for deletion', async () => {
    // Absent path: ENOENT -> gone.
    expect(await statMissing(join(workdirRoot, 'definitely-absent'))).toBe(true);

    // A path beneath a regular file fails with ENOTDIR (not ENOENT). If the wait loop treated
    // that as "gone", a broken or permission-denied stat could mask a secret still on disk,
    // so it must reject instead of resolving.
    const filePath = join(workdirRoot, 'not-a-dir');
    await writeFile(filePath, 'x');
    await expect(statMissing(join(filePath, 'child'))).rejects.toMatchObject({ code: 'ENOTDIR' });

    // A still-present directory is reported as present (the wait loop keeps polling).
    const presentDir = join(workdirRoot, 'still-here');
    await mkdir(presentDir);
    expect(await statMissing(presentDir)).toBe(false);
  });

  it('scrubs host paths from persisted container logs while keeping /workspace readable', async () => {
    const docker = fakeDocker({
      exitCode: 0,
      logs:
        '{"ok":false,"error":"boom"}\n' +
        'at /Volumes/Host/project/workdirs/run-1/output/manifest.json: bad\n' +
        'at file:///tmp/host-run/output/manifest.json\n' +
        'kept /workspace/output/manifest.json and https://example.com/x.json\n',
    });
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 10,
    });

    await sandbox.dispatchSkillJob(dispatchParams({}) as never);
    const workspaceDir = docker.specs[0]!.workspaceDir;
    await waitFor(async () => {
      try {
        await stat(join(workspaceDir, 'container.log'));
        return true;
      } catch {
        return false;
      }
    });
    const containerLog = await readFile(join(workspaceDir, 'container.log'), 'utf8');
    expect(containerLog).not.toMatch(/\/Volumes|\/tmp\/host-run/);
    expect(containerLog).toContain('<本机路径>');
    expect(containerLog).toContain('file:///<本机路径>');
    expect(containerLog).toContain('/workspace/output/manifest.json');
    expect(containerLog).toContain('https://example.com/x.json');
  });

  it('gives two equal-length Chinese secret keys distinct files and env vars', async () => {
    const docker = fakeDocker({ running: true, logs: '{"ok":false}' });
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 10,
    });

    await sandbox.dispatchSkillJob(
      dispatchParams({ secretParams: { 后台密码: 'v1', 接口密钥: 'v2' } }) as never,
    );

    const spec = docker.specs[0]!;
    const secretEnvKeys = Object.keys(spec.env).filter((key) => key.startsWith('SECRET_PARAM_'));
    expect(secretEnvKeys).toHaveLength(2);
    expect(new Set(secretEnvKeys).size).toBe(2);

    const files = await readdir(join(spec.workspaceDir, 'input', 'secrets'));
    expect(files).toHaveLength(2);
    expect(new Set(files).size).toBe(2);
  });

  it('removes the secret files when the container fails to start', async () => {
    const docker = fakeDocker({ failStart: true });
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 10,
    });

    await expect(
      sandbox.dispatchSkillJob(dispatchParams({ secretParams: { apiKey: SECRET } }) as never),
    ).rejects.toThrow('refused to start');

    const workspaceDir = docker.specs[0]!.workspaceDir;
    // The whole workspace is gone, so the plaintext secret file cannot survive.
    await expect(stat(workspaceDir)).rejects.toThrow();
  });

  it('removes the secret files when container creation fails', async () => {
    const docker = fakeDocker({ failCreate: true });
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 10,
    });

    await expect(
      sandbox.dispatchSkillJob(dispatchParams({ secretParams: { apiKey: SECRET } }) as never),
    ).rejects.toThrow('docker daemon unavailable');

    // prepareWorkspace already wrote `input/secrets`, so a failed create must clean it too.
    const workspaceDir = docker.specs[0]!.workspaceDir;
    await expect(stat(workspaceDir)).rejects.toThrow();
  });
});
