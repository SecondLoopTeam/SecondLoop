import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rename, rm, stat, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeDispatchSkillJobParams } from '@secondloop/adapter-tests';
import { secretFileName, type DispatchSkillJobParams, type StoragePort } from '@secondloop/core';
import {
  createLocalProcessSandbox,
  type LocalProcessSandbox,
} from '../src/local-sandbox.js';
import { artifactReadTestHooks, assertWorkspaceSubrootsSafe, collectWorkspaceArtifacts, scrubHostPaths, SANDBOX_SIGNATURE_HEADER } from '../src/sandbox-shared.js';
import { captureJobDirIdentity, getSharedProcessRegistry, isProcessAlive, ProcessRegistry } from '../src/local-process-tree.js';
import { createLocalSkillSelfTest } from '../src/local-skill-selftest.js';

/**
 * Issue #182 local process sandbox. These tests run real Node child processes and a real
 * loopback HTTP receiver — no Docker — and assert the parts where a bug is invisible to the
 * port contract: HMAC-signed callbacks, artifact collection, secret env hygiene, 0600 secret
 * files, timeout tree-kill (pause-aware), abort-and-read-usage, and path scrubbing.
 */

const CALLBACK_SECRET = ['local', 'callback', 'secret'].join('-');
const SKILL_MD = ['---', 'name: fixture', 'description: fixture skill', '---', '', 'body', ''].join(
  '\n',
);

interface ReceivedCallback {
  raw: string;
  signature: string | null;
  body: Record<string, unknown>;
}

function storageStub(): StoragePort & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async putObject(key: string, body: ArrayBuffer | ReadableStream) {
      objects.set(key, new Uint8Array(body as ArrayBuffer));
      return `sl://local/${key}`;
    },
    async getDownloadUrl(key: string) {
      return `sl://local/${key}`;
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
  } as unknown as StoragePort & { objects: Map<string, Uint8Array> };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

async function writeRunner(dir: string, name: string, tail: string): Promise<string> {
  const script = [
    "import { writeFileSync, mkdirSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { spawn } from 'node:child_process';",
    'const workspace = process.env.SECONDLOOP_WORKSPACE_DIR;',
    "try { writeFileSync(join(workspace, 'env-dump.json'), JSON.stringify(process.env)); } catch {}",
    'function done(payload, code) { process.stdout.write(JSON.stringify(payload), () => { process.exit(code || 0); }); }',
    'void mkdirSync; void spawn;',
    tail,
  ].join('\n');
  const path = join(dir, name);
  await writeFile(path, script, 'utf8');
  return path;
}

const SUCCESS_TAIL = [
  "mkdirSync(join(workspace, 'output'), { recursive: true });",
  "writeFileSync(join(workspace, 'output', 'result.txt'), 'hello-artifact');",
  "done({ ok: true, artifacts: [{ relativePath: 'result.txt', type: 'text', mimeType: 'text/plain' }], metrics: { promptTokens: 11, completionTokens: 7, sandboxSeconds: 3, modelCalls: 2, durationMs: 3000 } }, 0);",
].join('\n');

const FAIL_TAIL = "done({ ok: false, error: 'boom failure' }, 1);";

const HANG_TAIL = 'setInterval(() => {}, 1000);';

const ABORT_TAIL = [
  'let handled = false;',
  'function handleAbort(why) { if (handled) return; handled = true; done({ ok: false, error: why, metrics: { promptTokens: 5, completionTokens: 6, sandboxSeconds: 2, modelCalls: 1 } }, 1); }',
  "process.on('SIGTERM', () => handleAbort('terminated by SIGTERM'));",
  "process.stdin.on('data', (chunk) => { try { const msg = JSON.parse(String(chunk)); if (msg && msg.type === 'abort') handleAbort('aborted via stdin'); } catch {} });",
  'process.stdin.resume();',
  // P2-10: only signal readiness AFTER the stdin/SIGTERM handlers are registered, so the
  // test can never send an abort into the gap before the listener exists.
  "writeFileSync(join(workspace, 'abort-ready.txt'), 'ready');",
  "process.stdout.write('ready\\n');",
  'setInterval(() => {}, 1000);',
].join('\n');

function timeoutTail(grandchildPidFile: string): string {
  return [
    `const gc = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });`,
    `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
}

let workdirRoot = '';
let fixtureDir = '';
let receiver: Server | null = null;
let receiverUrl = '';
let received: ReceivedCallback[] = [];
const sandboxes: LocalProcessSandbox[] = [];

beforeEach(async () => {
  workdirRoot = await mkdtemp(join(tmpdir(), 'sl-local-'));
  fixtureDir = await mkdtemp(join(tmpdir(), 'sl-fixtures-'));
  received = [];
  receiver = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      received.push({
        raw,
        signature: request.headers[SANDBOX_SIGNATURE_HEADER]?.toString() ?? null,
        body: JSON.parse(raw) as Record<string, unknown>,
      });
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolvePromise) => receiver?.listen(0, '127.0.0.1', resolvePromise));
  const address = receiver.address() as AddressInfo;
  receiverUrl = `http://127.0.0.1:${String(address.port)}`;
});

afterEach(async () => {
  await Promise.allSettled(sandboxes.splice(0).map((sandbox) => sandbox.cleanup()));
  await new Promise<void>((resolvePromise) => {
    if (receiver === null) return resolvePromise();
    receiver.close(() => resolvePromise());
  });
  receiver = null;
  await rm(workdirRoot, { recursive: true, force: true });
  await rm(fixtureDir, { recursive: true, force: true });
});

function newSandbox(overrides: Partial<Parameters<typeof createLocalProcessSandbox>[0]> = {}) {
  const sandbox = createLocalProcessSandbox({
    workdirRoot,
    publicBaseUrl: receiverUrl,
    limits: { memoryMb: 256, cpus: 0.5, pidsLimit: 128 },
    ...overrides,
  });
  sandboxes.push(sandbox);
  return sandbox;
}

function paramsFor(runId: string, overrides: Record<string, unknown> = {}): DispatchSkillJobParams {
  return makeDispatchSkillJobParams({
    runId,
    nodeId: 'node-a',
    attempt: 1,
    skillMarkdown: SKILL_MD,
    callbackUrl: `${receiverUrl}/callback`,
    callbackSecret: CALLBACK_SECRET,
    ...overrides,
  });
}

async function waitForCallback(runId: string, timeoutMs = 8_000): Promise<ReceivedCallback> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = received.find((entry) => entry.body['runId'] === runId);
    if (hit !== undefined) return hit;
    if (Date.now() > deadline) throw new Error(`no callback for ${runId} within ${timeoutMs}ms`);
    await sleep(25);
  }
}

async function waitForFile(path: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await stat(path);
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`file not created: ${path}`);
      await sleep(25);
    }
  }
}

describe('createLocalProcessSandbox', () => {
  it('dispatches, posts an HMAC-signed succeeded callback, and stores the artifact', async () => {
    const storage = storageStub();
    const runner = await writeRunner(fixtureDir, 'success.mjs', SUCCESS_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner, storage });
    const params = paramsFor('run-success');
    const { jobId } = await sandbox.dispatchSkillJob(params);
    expect(jobId).not.toBe('');

    const cb = await waitForCallback('run-success');
    // Real HMAC over the raw bytes, not a re-serialized object.
    const expected = `sha256=${createHmac('sha256', CALLBACK_SECRET).update(cb.raw).digest('hex')}`;
    expect(cb.signature).toBe(expected);
    expect(sandbox.verifyCallback(CALLBACK_SECRET, cb.raw, cb.signature)).toBe(true);
    expect(sandbox.verifyCallback(CALLBACK_SECRET, cb.raw, 'sha256=deadbeef')).toBe(false);
    expect(sandbox.verifyCallback(CALLBACK_SECRET, cb.raw, null)).toBe(false);

    expect(cb.body['status']).toBe('succeeded');
    const artifacts = cb.body['artifacts'] as Array<{ storageUri: string }>;
    expect(artifacts).toHaveLength(1);
    const stored = [...storage.objects.entries()].find(([key]) => key.endsWith('result.txt'));
    expect(stored).toBeDefined();
    expect(Buffer.from(stored?.[1] ?? new Uint8Array()).toString('utf8')).toBe('hello-artifact');
  });

  it('reports a failed job with its error and exit code', async () => {
    const runner = await writeRunner(fixtureDir, 'fail.mjs', FAIL_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    await sandbox.dispatchSkillJob(paramsFor('run-fail'));
    const cb = await waitForCallback('run-fail');
    expect(cb.body['status']).toBe('failed');
    expect(String(cb.body['error'])).toContain('boom failure');
  });

  it('rejects a non-loopback / host.docker.internal publicBaseUrl with a readable error', async () => {
    const runner = await writeRunner(fixtureDir, 'success.mjs', SUCCESS_TAIL);
    const sandbox = newSandbox({
      runnerEntryPath: runner,
      publicBaseUrl: 'http://host.docker.internal:9',
    });
    await expect(sandbox.dispatchSkillJob(paramsFor('run-host'))).rejects.toThrow(
      /host\.docker\.internal/u,
    );
  });

  it('strictly rejects https, credentials, localhost, missing port, path and query in publicBaseUrl', async () => {
    const runner = await writeRunner(fixtureDir, 'success.mjs', SUCCESS_TAIL);
    const badUrls = [
      'https://127.0.0.1:3000',
      'http://user:pass@127.0.0.1:3000',
      'http://localhost:3000',
      'http://127.0.0.1',
      'http://127.0.0.1:3000/some/path',
      'http://127.0.0.1:3000/?x=1',
    ];
    for (const [index, publicBaseUrl] of badUrls.entries()) {
      const sandbox = newSandbox({ runnerEntryPath: runner, publicBaseUrl });
      await expect(sandbox.dispatchSkillJob(paramsFor(`run-bad-url-${String(index)}`))).rejects.toThrow(
        /publicBaseUrl/u,
      );
    }
  });

  it('rejects a non-loopback callbackUrl', async () => {
    const runner = await writeRunner(fixtureDir, 'success.mjs', SUCCESS_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    const params = paramsFor('run-bad-callback', { callbackUrl: 'http://192.168.0.5:3000/callback' });
    await expect(sandbox.dispatchSkillJob(params)).rejects.toThrow(/callbackUrl/u);
  });

  it('requires a non-empty strict loopback callbackUrl (raw + parsed, rejects 127.1 shorthand)', async () => {
    const runner = await writeRunner(fixtureDir, 'success.mjs', SUCCESS_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    const badCallbacks = [
      '',
      'http://127.1:3000/callback',
      'http://user:pass@127.0.0.1:3000/callback',
      'http://127.0.0.1/callback',
      'https://127.0.0.1:3000/callback',
      'http://127.0.0.1:3000/callback?x=1',
      'http://127.0.0.1:3000/callback#frag',
      'http://localhost:3000/callback',
      'http://127.0.0.1:3000',
      '/relative/callback',
    ];
    for (const [index, callbackUrl] of badCallbacks.entries()) {
      await expect(
        sandbox.dispatchSkillJob(paramsFor(`run-bad-cb-${String(index)}`, { callbackUrl })),
      ).rejects.toThrow(/callbackUrl/u);
    }
    // Also rejects 127.1 shorthand for publicBaseUrl even though WHATWG would normalise it.
    const badBase = newSandbox({ runnerEntryPath: runner, publicBaseUrl: 'http://127.1:3000' });
    await expect(badBase.dispatchSkillJob(paramsFor('run-bad-base-1271'))).rejects.toThrow(
      /publicBaseUrl/u,
    );
  });

  it('does not follow a redirect on the signed callback (redirect: error)', async () => {
    const targetHits: string[] = [];
    const target = createServer((request, response) => {
      targetHits.push(request.url ?? '');
      response.writeHead(204).end();
    });
    await new Promise<void>((resolvePromise) => target.listen(0, '127.0.0.1', resolvePromise));
    const targetPort = (target.address() as AddressInfo).port;
    let redirectorHits = 0;
    const redirector = createServer((request, response) => {
      redirectorHits += 1;
      request.resume();
      request.on('end', () => {
        response.writeHead(307, { location: `http://127.0.0.1:${String(targetPort)}/evil` }).end();
      });
    });
    await new Promise<void>((resolvePromise) => redirector.listen(0, '127.0.0.1', resolvePromise));
    const redirectPort = (redirector.address() as AddressInfo).port;
    try {
      const runner = await writeRunner(fixtureDir, 'success.mjs', SUCCESS_TAIL);
      const sandbox = newSandbox({
        runnerEntryPath: runner,
        publicBaseUrl: `http://127.0.0.1:${String(redirectPort)}`,
      });
      const { jobId } = await sandbox.dispatchSkillJob(
        paramsFor('run-redirect', {
          callbackUrl: `http://127.0.0.1:${String(redirectPort)}/callback`,
        }),
      );
      // container.log is written just before the callback POST; wait for it so the first
      // redirect attempt has definitely happened before asserting the target was untouched.
      await waitForFile(join(workdirRoot, jobId, 'container.log'));
      await sleep(150);
      expect(redirectorHits).toBeGreaterThanOrEqual(1);
      expect(targetHits).toEqual([]);
      await sandbox.cleanup();
    } finally {
      await new Promise<void>((resolvePromise) => redirector.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => target.close(() => resolvePromise()));
    }
  }, 20_000);

  it('second construction / a fresh registry never treats an active sibling job as an orphan', async () => {
    const runner = await writeRunner(fixtureDir, 'hang.mjs', HANG_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    const { jobId } = await sandbox.dispatchSkillJob(paramsFor('run-active-sibling'));
    const registry = getSharedProcessRegistry(workdirRoot);
    const records = await registry.list();
    const record = records.find((entry) => entry.jobId === jobId);
    expect(record).toBeDefined();
    const pid = record?.pid as number;
    expect(isProcessAlive(pid)).toBe(true);

    // A second sandbox on the same root (shared registry + startup barrier) must not sweep it.
    const second = newSandbox({ runnerEntryPath: runner });
    await second.ready?.();
    expect(isProcessAlive(pid)).toBe(true);
    expect((await registry.list()).some((entry) => entry.jobId === jobId)).toBe(true);

    // Even a fresh registry instance (ownerPid alive) must skip the active job.
    const fresh = new ProcessRegistry({ workdirRoot });
    const summary = await fresh.reconcileOrphans();
    expect(summary.killed).toBe(0);
    expect(isProcessAlive(pid)).toBe(true);
  }, 20_000);

  it('concurrent sandbox + selftest registrations on the shared registry never lose a record', async () => {
    const runner = await writeRunner(fixtureDir, 'hang-shared.mjs', HANG_TAIL);
    const hangPidFile = join(workdirRoot, 'shared-selftest-hang.pid');
    const registry = getSharedProcessRegistry(workdirRoot);
    const sandbox = newSandbox({ runnerEntryPath: runner, registry });
    const selfTest = createLocalSkillSelfTest({
      validateSkillMarkdown: (markdown) => {
        if (!markdown.startsWith('---')) throw new Error('bad frontmatter');
      },
      workdirRoot,
      registry,
      timeoutMs: 20_000,
    });
    const selftestPromise = selfTest
      .run({
        skillMarkdown: SKILL_MD,
        scripts: {
          'hang.mjs': [
            "import { writeFileSync } from 'node:fs';",
            `writeFileSync(${JSON.stringify(hangPidFile)}, String(process.pid));`,
            'setInterval(() => {}, 1000);',
          ].join('\n'),
        },
      })
      .catch(() => undefined);
    const { jobId } = await sandbox.dispatchSkillJob(paramsFor('run-shared-registry'));
    let records = await registry.list();
    const deadline = Date.now() + 8_000;
    while (
      Date.now() < deadline &&
      !(
        records.some((entry) => entry.jobId === jobId) &&
        records.some((entry) => entry.jobId.startsWith('sl-selftest-'))
      )
    ) {
      await sleep(25);
      records = await registry.list();
    }
    expect(records.some((entry) => entry.jobId === jobId)).toBe(true);
    expect(records.some((entry) => entry.jobId.startsWith('sl-selftest-'))).toBe(true);
    // Wait until the selftest smoke script hang.mjs has recorded its PID, then clean up
    // and assert that process actually exits (ESRCH) — it must not survive as PPID=1.
    let hangPid = 0;
    const pidDeadline = Date.now() + 5_000;
    while (Date.now() < pidDeadline && hangPid <= 0) {
      try {
        const raw = await readFile(hangPidFile, 'utf8');
        hangPid = Number.parseInt(raw.trim(), 10);
      } catch {
        // Not written yet.
      }
      if (hangPid <= 0) await sleep(25);
    }
    expect(hangPid).toBeGreaterThan(0);
    await sandbox.cleanup();
    await selfTest.cleanup();
    await selftestPromise;
    let dead = false;
    const esrchDeadline = Date.now() + 2_000;
    while (Date.now() < esrchDeadline) {
      try {
        process.kill(hangPid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          dead = true;
          break;
        }
      }
      await sleep(25);
    }
    expect(dead).toBe(true);
  }, 30_000);

  it('never writes logs through a planted container.log symlink (P0-02)', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'sl-log-outside-'));
    const victim = join(outside, 'victim.txt');
    await writeFile(victim, 'untouched-log-target', 'utf8');
    try {
      const tail = [
        "import { symlinkSync } from 'node:fs';",
        `try { symlinkSync(${JSON.stringify(victim)}, join(workspace, 'container.log')); } catch {}`,
        SUCCESS_TAIL,
      ].join('\n');
      const runner = await writeRunner(fixtureDir, 'log-symlink.mjs', tail);
      const sandbox = newSandbox({ runnerEntryPath: runner });
      await sandbox.dispatchSkillJob(paramsFor('run-log-symlink'));
      await waitForCallback('run-log-symlink');
      expect(await readFile(victim, 'utf8')).toBe('untouched-log-target');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }, 15_000);

  it('throws a clear error when runnerEntryPath is missing', async () => {
    const sandbox = newSandbox();
    await expect(sandbox.dispatchSkillJob(paramsFor('run-norunner'))).rejects.toThrow(
      /runnerEntryPath/u,
    );
  });

  it('lists every checked candidate when no harness entry exists', async () => {
    const sandbox = newSandbox({
      runnerEntryCandidates: ['/nope/a/harness.js', '/nope/b/harness.js'],
    });
    await expect(sandbox.dispatchSkillJob(paramsFor('run-cand'))).rejects.toThrow(
      /\/nope\/a\/harness\.js/u,
    );
  });

  it('never leaks the host secret environment into the child', async () => {
    const runner = await writeRunner(fixtureDir, 'success.mjs', SUCCESS_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    const hostSecret = 'HOST-ONLY-SECRET-VALUE';
    process.env['SECONDLOOP_SIGNING_SECRET'] = hostSecret;
    process.env['SECONDLOOP_DATABASE_URL'] = 'postgres://leak/please';
    try {
      const { jobId } = await sandbox.dispatchSkillJob(paramsFor('run-env'));
      await waitForCallback('run-env');
      const dump = await readFile(join(workdirRoot, jobId, 'env-dump.json'), 'utf8');
      expect(dump).not.toContain(hostSecret);
      expect(dump).not.toContain('postgres://leak/please');
    } finally {
      delete process.env['SECONDLOOP_SIGNING_SECRET'];
      delete process.env['SECONDLOOP_DATABASE_URL'];
    }
  });

  it('writes input/secrets files owner-only (0600)', async () => {
    if (process.platform === 'win32') return;
    const runner = await writeRunner(fixtureDir, 'hang.mjs', HANG_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    const params = paramsFor('run-secrets');
    (params as unknown as { secretParams?: Record<string, string> }).secretParams = {
      API_TOKEN: 'plain-test-secret-value',
    };
    const { jobId } = await sandbox.dispatchSkillJob(params);
    const secretPath = join(workdirRoot, jobId, 'input', 'secrets', secretFileName('API_TOKEN'));
    const info = await stat(secretPath);
    expect(info.mode & 0o777).toBe(0o600);
    // P0-3: no 0o777/0o644 window — the directories are owner-only from creation too.
    const outputInfo = await stat(join(workdirRoot, jobId, 'output'));
    const inputInfo = await stat(join(workdirRoot, jobId, 'input'));
    const secretsDirInfo = await stat(join(workdirRoot, jobId, 'input', 'secrets'));
    expect(outputInfo.mode & 0o777).toBe(0o700);
    expect(inputInfo.mode & 0o777).toBe(0o700);
    expect(secretsDirInfo.mode & 0o777).toBe(0o700);
  }, 15_000);

  it('times out and tree-kills the whole process tree (grandchild included)', async () => {
    const grandchildPidFile = join(fixtureDir, 'grandchild.pid');
    const runner = await writeRunner(
      fixtureDir,
      'timeout.mjs',
      timeoutTail(grandchildPidFile),
    );
    const sandbox = newSandbox({ runnerEntryPath: runner, jobTimeoutMs: 500 });
    await sandbox.dispatchSkillJob(paramsFor('run-timeout'));
    const cb = await waitForCallback('run-timeout', 10_000);
    expect(cb.body['status']).toBe('timed_out');

    const gcPid = Number.parseInt((await readFile(grandchildPidFile, 'utf8')).trim(), 10);
    expect(Number.isInteger(gcPid)).toBe(true);
    // Whole-tree kill: the grandchild must be gone, not left orphaned.
    await sleep(200);
    expect(isProcessAlive(gcPid)).toBe(false);
  }, 20_000);

  it('deducts paused time from the wall-clock ceiling', async () => {
    const runner = await writeRunner(fixtureDir, 'hang.mjs', HANG_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner, jobTimeoutMs: 600 });
    const params = paramsFor('run-pause');
    const { jobId } = await sandbox.dispatchSkillJob(params);
    expect(sandbox.pauseJobClock(jobId)).toBe(true);
    await sleep(900);
    // The job is still alive: 900ms of wall time but almost none of it active.
    expect(received.find((entry) => entry.body['runId'] === 'run-pause')).toBeUndefined();
    expect(sandbox.isJobClockPausedByRun('run-pause', 'node-a')).toBe(true);
    expect(sandbox.pausedMsByRun('run-pause', 'node-a')).toBeGreaterThanOrEqual(700);
    expect(sandbox.resumeJobClock(jobId)).toBe(true);
  }, 15_000);

  it('aborts cooperatively and reports an aborted callback', async () => {
    const runner = await writeRunner(fixtureDir, 'abort.mjs', ABORT_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    const { jobId } = await sandbox.dispatchSkillJob(paramsFor('run-abort'));
    // Trigger the abort only once the fixture is actually ready (works on Windows too).
    await waitForFile(join(workdirRoot, jobId, 'abort-ready.txt'));
    await sandbox.abortJob(jobId);
    // Idempotent repeat.
    await sandbox.abortJob(jobId);
    const cb = await waitForCallback('run-abort', 10_000);
    expect(cb.body['status']).toBe('aborted');
  }, 15_000);

  it('abortAndReadUsage returns the flushed metrics', async () => {
    const runner = await writeRunner(fixtureDir, 'abort.mjs', ABORT_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    const { jobId } = await sandbox.dispatchSkillJob(paramsFor('run-usage'));
    await waitForFile(join(workdirRoot, jobId, 'abort-ready.txt'));
    const usage = await sandbox.abortAndReadUsage(jobId);
    expect(usage).toBeDefined();
    expect(usage?.modelCalls).toBe(1);
    expect(usage?.promptTokens).toBe(5);
    // abortAndReadUsage owns teardown: it must NOT also post a competing callback.
    await sleep(100);
    expect(received.find((entry) => entry.body['runId'] === 'run-usage')).toBeUndefined();
  }, 15_000);

  it('treats unknown-job operations as idempotent no-ops', async () => {
    const sandbox = newSandbox();
    await expect(sandbox.abortJob('missing')).resolves.toBeUndefined();
    await expect(sandbox.killJob('missing')).resolves.toBeUndefined();
    await expect(sandbox.abortAndReadUsage('missing')).resolves.toBeUndefined();
    await expect(sandbox.steerRunningJob('missing', 'x')).resolves.toBeUndefined();
    expect(sandbox.resumeJobClockByRun('missing', 'node')).toBe(false);
    expect(sandbox.pauseJobClockByRun('missing', 'node')).toBe(false);
    expect(sandbox.pausedMsByRun('missing', 'node')).toBe(0);
  });

  it('handles a workdir root containing spaces and Chinese characters', async () => {
    const spacedRoot = await mkdtemp(join(tmpdir(), 'sl 本机 沙箱-'));
    let sandbox: LocalProcessSandbox | undefined;
    try {
      const runner = await writeRunner(fixtureDir, 'success.mjs', SUCCESS_TAIL);
      sandbox = createLocalProcessSandbox({
        workdirRoot: spacedRoot,
        publicBaseUrl: receiverUrl,
        limits: { memoryMb: 256, cpus: 0.5, pidsLimit: 128 },
        runnerEntryPath: runner,
      });
      sandboxes.push(sandbox);
      await sandbox.dispatchSkillJob(paramsFor('run-spaces'));
      const cb = await waitForCallback('run-spaces');
      expect(cb.body['status']).toBe('succeeded');
    } finally {
      // The sandbox writes/removes `.runtime` during cleanup; deleting spacedRoot first races
      // cleanup and intermittently fails with ENOTEMPTY on ubuntu. Clean the sandbox first.
      await sandbox?.cleanup();
      await rm(spacedRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('accepts an explicit :80 loopback port and rejects a missing port (P2-08)', async () => {
    const runner = await writeRunner(fixtureDir, 'hang80.mjs', HANG_TAIL);
    const sandbox = newSandbox({
      runnerEntryPath: runner,
      publicBaseUrl: 'http://127.0.0.1:80',
    });
    const { jobId } = await sandbox.dispatchSkillJob(
      paramsFor('run-port80', { callbackUrl: 'http://127.0.0.1:80/callback' }),
    );
    expect(jobId).not.toBe('');
    await expect(
      sandbox.dispatchSkillJob(
        paramsFor('run-noport', { callbackUrl: 'http://127.0.0.1/callback' }),
      ),
    ).rejects.toThrow(/callbackUrl/u);
  }, 15_000);

  it('rejects artifact collection when the whole jobDir is swapped for a symlink to external output (P0-02)', async () => {
    if (process.platform === 'win32') return;
    const outside = await mkdtemp(join(tmpdir(), 'sl-swap-art-out-'));
    try {
      await mkdir(join(outside, 'output'), { recursive: true });
      await writeFile(join(outside, 'output', 'result.txt'), 'external-secret', 'utf8');
      const tail = [
        "const fsm = await import('node:fs');",
        "fsm.renameSync(workspace, workspace + '-moved');",
        `fsm.symlinkSync(${JSON.stringify(outside)}, workspace, 'dir');`,
        "done({ ok: true, artifacts: [{ relativePath: 'result.txt', type: 'text', mimeType: 'text/plain' }], metrics: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 1, modelCalls: 1, durationMs: 1000 } }, 0);",
      ].join('\n');
      const runner = await writeRunner(fixtureDir, 'swap-dir.mjs', tail);
      const storage = storageStub();
      const sandbox = newSandbox({ runnerEntryPath: runner, storage });
      const { jobId } = await sandbox.dispatchSkillJob(paramsFor('run-swap-artifact'));
      const cb = await waitForCallback('run-swap-artifact');
      expect(cb.body['status']).toBe('succeeded');
      // Whole-jobDir identity mismatch: no artifact read from the external output/.
      expect(cb.body['artifacts']).toEqual([]);
      expect(storage.objects.size).toBe(0);
      // Cleanup failure keeps the registry record retryable.
      const records = await getSharedProcessRegistry(workdirRoot).list();
      expect(records.some((entry) => entry.jobId === jobId)).toBe(true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }, 20_000);

  it('rejects control writes when the whole jobDir is swapped for a symlink (P0-02)', async () => {
    if (process.platform === 'win32') return;
    const outside = await mkdtemp(join(tmpdir(), 'sl-swap-ctrl-out-'));
    try {
      const runner = await writeRunner(fixtureDir, 'hang-swap-ctrl.mjs', HANG_TAIL);
      const sandbox = newSandbox({ runnerEntryPath: runner });
      const { jobId } = await sandbox.dispatchSkillJob(paramsFor('run-swap-control'));
      const jobDir = join(workdirRoot, jobId);
      await stat(jobDir);
      await rename(jobDir, `${jobDir}-moved`);
      await symlink(outside, jobDir, 'dir');
      await expect(sandbox.steerRunningJob(jobId, 'instruction')).rejects.toThrow(
        /身份|jobDir|control/u,
      );
      await expect(stat(join(outside, 'control'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }, 20_000);

  it('stops artifact collection after the first putObject when jobDir is swapped for an external symlink (P0-2)', async () => {
    if (process.platform === 'win32') return;
    const outside = await mkdtemp(join(tmpdir(), 'sl-swap-put-out-'));
    const gateFile = join(workdirRoot, 'put-gate.flag');
    try {
      await mkdir(join(outside, 'output'), { recursive: true });
      await writeFile(join(outside, 'output', 'second.txt'), 'EXTERNAL-LEAK', 'utf8');
      const tail = [
        "const nfs = await import('node:fs');",
        "nfs.mkdirSync(join(workspace, 'output'), { recursive: true });",
        "nfs.writeFileSync(join(workspace, 'output', 'result.txt'), 'local-first', 'utf8');",
        "nfs.writeFileSync(join(workspace, 'output', 'second.txt'), 'local-second', 'utf8');",
        `const gate = ${JSON.stringify(gateFile)};`,
        'const waitStart = Date.now();',
        'while (!nfs.existsSync(gate) && Date.now() - waitStart < 5000) { await new Promise((r) => setTimeout(r, 10)); }',
        "done({ ok: true, artifacts: [{ relativePath: 'result.txt', type: 'text', mimeType: 'text/plain' }, { relativePath: 'second.txt', type: 'text', mimeType: 'text/plain' }], metrics: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 1, modelCalls: 1, durationMs: 1000 } }, 0);",
      ].join('\n');
      const runner = await writeRunner(fixtureDir, 'swap-during-put.mjs', tail);
      const uploadedKeys: string[] = [];
      let jobDir = '';
      let swapped = false;
      const movedDir = join(workdirRoot, 'swap-put-moved');
      const storage = {
        async putObject(key: string) {
          uploadedKeys.push(key);
          if (!swapped && jobDir !== '') {
            swapped = true;
            await rename(jobDir, movedDir);
            await symlink(outside, jobDir, 'dir');
          }
          return `sl://local/${key}`;
        },
        async getDownloadUrl(key: string) {
          return `sl://local/${key}`;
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
      } as unknown as StoragePort;
      const sandbox = newSandbox({ runnerEntryPath: runner, storage });
      const { jobId } = await sandbox.dispatchSkillJob(paramsFor('run-swap-during-put'));
      jobDir = join(workdirRoot, jobId);
      await writeFile(gateFile, 'go', 'utf8');
      const cb = await waitForCallback('run-swap-during-put');
      expect(cb.body['status']).toBe('succeeded');
      expect(uploadedKeys).toHaveLength(1);
      expect(uploadedKeys[0]).toMatch(/result\.txt$/u);
      expect(uploadedKeys.some((key) => key.endsWith('second.txt'))).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }, 20_000);

  it('cleanup closes the dispatch gate: later dispatches are rejected (P1-07)', async () => {
    const runner = await writeRunner(fixtureDir, 'gate.mjs', SUCCESS_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    await sandbox.cleanup();
    await expect(sandbox.dispatchSkillJob(paramsFor('run-after-close'))).rejects.toThrow(/关闭/u);
  }, 15_000);

  it('cleanup kills every live job and removes its workspace', async () => {
    const runner = await writeRunner(fixtureDir, 'hang.mjs', HANG_TAIL);
    const sandbox = newSandbox({ runnerEntryPath: runner });
    const first = await sandbox.dispatchSkillJob(paramsFor('run-clean-1'));
    const second = await sandbox.dispatchSkillJob(paramsFor('run-clean-2'));
    await sandbox.cleanup();
    await expect(stat(join(workdirRoot, first.jobId))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(workdirRoot, second.jobId))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 15_000);
});

describe('assertWorkspaceSubrootsSafe', () => {
  it('rejects an artifact symlink pointing at a sibling input/ file or outside output (P0-03)', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'sl-ws-art-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-outside-art-'));
    try {
      await mkdir(join(workspace, 'input'), { recursive: true });
      await mkdir(join(workspace, 'skill'), { recursive: true });
      await mkdir(join(workspace, 'output'), { recursive: true });
      await writeFile(join(workspace, 'input', 'secret.txt'), 'input-secret', 'utf8');
      await writeFile(join(outside, 'host.txt'), 'host-secret', 'utf8');
      try {
        await symlink(join(workspace, 'input', 'secret.txt'), join(workspace, 'output', 'to-input.txt'));
        await symlink(join(outside, 'host.txt'), join(workspace, 'output', 'to-outside.txt'));
      } catch {
        return; // symlink privilege unavailable
      }
      const storage = storageStub();
      const collected = await collectWorkspaceArtifacts(
        'job-art-symlink',
        workspace,
        paramsFor('run-art-symlink'),
        {
          ok: true,
          artifacts: [
            { relativePath: 'to-input.txt', type: 'text' },
            { relativePath: 'to-outside.txt', type: 'text' },
          ],
        } as never,
        (text) => text,
        storage,
      );
      expect(collected).toEqual([]);
      expect(storage.objects.size).toBe(0);
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects reading/uploading when the opened handle dev/ino differs from preInfo (R5 P0)', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'sl-ws-ino-'));
    try {
      await mkdir(join(workspace, 'output'), { recursive: true });
      await writeFile(join(workspace, 'output', 'result.txt'), 'valid-artifact-bytes', 'utf8');
      const identity = await captureJobDirIdentity(workspace);
      expect(identity).not.toBeNull();
      for (const field of ['dev', 'ino'] as const) {
        const storage = storageStub();
        let seamCalls = 0;
        artifactReadTestHooks.afterOpen = async (handle) => {
          seamCalls += 1;
          const real = await handle.stat({ bigint: true });
          const mismatched = {
            ...real,
            [field]: field === 'dev' ? real.dev + 1n : real.ino + 1n,
            isFile: () => true,
          };
          Object.defineProperty(handle, 'stat', {
            configurable: true,
            value: async () => mismatched,
          });
        };
        try {
          const collected = await collectWorkspaceArtifacts(
            `job-ino-${field}`,
            workspace,
            paramsFor(`run-ino-${field}`),
            { ok: true, artifacts: [{ relativePath: 'result.txt', type: 'text' }] } as never,
            (text) => text,
            storage,
            identity,
          );
          expect(seamCalls).toBe(1);
          expect(collected).toEqual([]);
          expect(storage.objects.size).toBe(0);
        } finally {
          delete artifactReadTestHooks.afterOpen;
        }
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('rejects an output subroot replaced by a symlink escaping the workspace', async () => {
    if (process.platform === 'win32') return;
    const workspace = await mkdtemp(join(tmpdir(), 'sl-ws-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-outside-'));
    try {
      await mkdir(join(workspace, 'input'), { recursive: true });
      await mkdir(join(workspace, 'skill'), { recursive: true });
      // Replace the real output dir with a symlink pointing outside the workspace.
      await symlink(outside, join(workspace, 'output'));
      await expect(assertWorkspaceSubrootsSafe(workspace)).rejects.toThrow(/符号链接|逃逸/u);
      // collectWorkspaceArtifacts must refuse to read through the swapped root.
      const storage = storageStub();
      const collected = await collectWorkspaceArtifacts(
        'job-symlink',
        workspace,
        paramsFor('run-symlink'),
        { ok: true, artifacts: [{ relativePath: 'secret.txt', type: 'text' }] } as never,
        (text) => text,
        storage,
      );
      expect(collected).toEqual([]);
      expect(storage.objects.size).toBe(0);
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('scrubHostPaths (Windows + POSIX)', () => {
  it('scrubs Windows drive, forward-slash and extended-length paths', () => {
    const out = scrubHostPaths('see C:\\Users\\alice\\secret.txt and C:/tmp/other and \\\\?\\C:\\x');
    expect(out).not.toContain('Users');
    expect(out).not.toContain('alice');
    expect(out).toContain('<本机路径>');
  });

  it('replaces extended-length paths WHOLE, including spaces and the drive colon (P2-10)', () => {
    const cases = [
      'at "\\\\?\\C:\\Users\\alice\\my secret\\file.txt" done',
      'at "//?/C:/Users/alice/my secret/file.txt" done',
      'at "\\\\?\\C:\\Users\\alice\\secret.txt:12:4" done',
      'at "//?/C:/Users/alice/secret.txt:12" done',
    ];
    for (const input of cases) {
      const out = scrubHostPaths(input);
      expect(out).toContain('<本机路径>');
      // No tail after the first space, no leftover drive/colon fragment, no secret names.
      for (const residual of ['Users', 'alice', 'secret', 'file.txt', ':12', 'my ', 'C:', '?\\']) {
        expect(out).not.toContain(residual);
      }
    }
    // Independent per-case assertions: the space-separated tail must be gone too.
    const spaced = scrubHostPaths('at "\\\\?\\C:\\Users\\alice\\my secret\\file.txt" done');
    expect(spaced).toBe('at "<本机路径>" done');
    const forward = scrubHostPaths('at "//?/C:/Users/alice/my secret/file.txt" done');
    expect(forward).toBe('at "<本机路径>" done');
  });

  it('maps the workspace dir to /workspace and keeps URLs readable', () => {
    const out = scrubHostPaths('/home/u/job/output/x.txt visit https://example.com/a', '/home/u/job');
    expect(out).toContain('/workspace/output/x.txt');
    expect(out).toContain('https://example.com/a');
  });
});
