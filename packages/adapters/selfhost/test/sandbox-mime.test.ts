import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import { guessMimeType } from '../src/sandbox.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';
import { createLocalStorage, type LocalStorage } from '../src/storage.js';

/**
 * Issue #176: a `.pdf` artifact the sandbox collects must land with its real MIME type so the
 * storage stream can serve it inline instead of forcing a download. `.zip` gets its true type
 * too (it remains a forced attachment). The `.meta` sidecar is what the download path reads,
 * so the assertion is on the bytes actually written next to the object.
 */
interface FakeDocker extends DockerEngine {
  specs: ContainerSpec[];
}

function fakeDocker(artifact: { path: string; content: string }): FakeDocker {
  const specs: ContainerSpec[] = [];
  return {
    specs,
    async createContainer(_name: string, spec: ContainerSpec) {
      specs.push(spec);
      await mkdir(join(spec.workspaceDir, 'output'), { recursive: true });
      await writeFile(join(spec.workspaceDir, 'output', artifact.path), artifact.content);
      return 'fake-container';
    },
    async startContainer() {},
    async killContainer() {},
    async removeContainer() {},
    async inspectState() {
      return { running: false, exitCode: 0 };
    },
    async logs() {
      return JSON.stringify({ ok: true, artifacts: [{ relativePath: artifact.path, type: 'bundle' }] });
    },
  } as unknown as FakeDocker;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('sandbox artifact MIME typing (Issue #176)', () => {
  let workdirRoot: string;
  let storageRoot: string;
  let storage: LocalStorage;
  let sandbox: SelfhostSandbox | undefined;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-mime-work-'));
    storageRoot = await mkdtemp(join(tmpdir(), 'sl-mime-store-'));
    storage = createLocalStorage({
      storageRoot,
      publicBaseUrl: 'http://control.test',
      signingSecret: 'test-signing-secret',
      defaultTtlSec: 900,
    });
    // A 204 callback is enough; the stored artifact is what this suite asserts.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
  });

  afterEach(async () => {
    if (sandbox !== undefined) await sandbox.cleanup().catch(() => {});
    sandbox = undefined;
    vi.unstubAllGlobals();
    await rm(workdirRoot, { recursive: true, force: true });
    await rm(storageRoot, { recursive: true, force: true });
  });

  it('maps .pdf and .zip extensions to their real MIME types', () => {
    expect(guessMimeType('report.pdf')).toBe('application/pdf');
    expect(guessMimeType('REPORT.PDF')).toBe('application/pdf');
    expect(guessMimeType('bundle.zip')).toBe('application/zip');
    expect(guessMimeType('note.md')).toBe('text/markdown');
  });

  it('writes application/pdf into the .meta sidecar for a collected .pdf artifact', async () => {
    const docker = fakeDocker({ path: 'report.pdf', content: '%PDF-1.7\nbody\n' });
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'sl-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 10,
      storage,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-mime',
      nodeId: 'node-mime',
      attempt: 1,
      skillUri: 'skill://nonexistent',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    } as never);

    const metaPath = join(
      storageRoot,
      'artifacts',
      'run-mime',
      'node-mime',
      '1',
      'report.pdf.meta',
    );
    await waitFor(async () => {
      const info = await stat(metaPath).catch(() => null);
      return info !== null && info.isFile();
    });
    expect((await readFile(metaPath, 'utf8')).trim()).toBe('application/pdf');

    // The bytes themselves are stored byte-for-byte beside the sidecar.
    const body = await readFile(
      join(storageRoot, 'artifacts', 'run-mime', 'node-mime', '1', 'report.pdf'),
      'utf8',
    );
    expect(body.startsWith('%PDF-')).toBe(true);
  });
});
