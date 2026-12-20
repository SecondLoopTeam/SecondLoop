import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeDispatchSkillJobParams } from '@secondloop/adapter-tests';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import {
  SANDBOX_SIGNATURE_HEADER,
  createSelfhostSandbox,
  type SandboxJobCallbackBody,
  type SelfhostSandbox,
} from '../src/sandbox.js';
import { probeDocker, sandboxImage, type DockerProbe } from './support/docker.js';

/**
 * The callback leg, end to end.
 *
 * The port contract only proves that dispatch/steer/abort/kill resolve; it says
 * nothing about whether the result ever reaches the control plane. That gap is
 * exactly where a signature bug hides — the receiver would reject every delivery
 * and the run would simply sit at `Running`.
 *
 * So this suite stands up a real HTTP receiver, dispatches a real container, and
 * verifies the HMAC over the *raw bytes* rather than over a re-serialized object:
 * re-serializing is the mistake that makes a signature pass in a unit test and
 * fail against a real client.
 */

const CALLBACK_SECRET = ['callback', 'signing', 'secret', 'for', 'the', 'callback', 'test'].join('-');

/**
 * Probed at module load, matching `sandbox.contract.test.ts`: the skip decision has
 * to exist before `describe` runs, so it cannot wait for `beforeAll`.
 */
const probe: DockerProbe = await probeDocker();
if (!probe.available) {
  // Printed rather than swallowed: a silent skip reads as "passing" in CI output.
  console.warn(`sandbox callback suite skipped: ${probe.reason}`);
}

let sandbox: SelfhostSandbox | null = null;
let workdirRoot = '';
let receiver: Server | null = null;
let receiverUrl = '';

interface ReceivedCallback {
  body: string;
  signature: string | null;
  parsed: SandboxJobCallbackBody;
}

/** Callbacks arrive in arrival order; the first one for a runId wins. */
const received: ReceivedCallback[] = [];

function waitForCallback(runId: string, timeoutMs: number): Promise<ReceivedCallback> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<ReceivedCallback>((resolve, reject) => {
    const poll = (): void => {
      const hit = received.find((entry) => entry.parsed.runId === runId);
      if (hit !== undefined) {
        resolve(hit);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`no callback for ${runId} within ${timeoutMs}ms`));
        return;
      }
      setTimeout(poll, 25);
    };
    poll();
  });
}

beforeAll(async () => {
  if (!probe.available || !probe.imageReady || probe.engine === undefined) return;

  receiver = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({
        body,
        signature: request.headers[SANDBOX_SIGNATURE_HEADER]?.toString() ?? null,
        parsed: JSON.parse(body) as SandboxJobCallbackBody,
      });
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => receiver?.listen(0, '127.0.0.1', resolve));
  const address = receiver.address() as AddressInfo;
  receiverUrl = `http://127.0.0.1:${String(address.port)}/sandbox/callback`;

  workdirRoot = await mkdtemp(join(tmpdir(), 'secondloop-callback-'));
  sandbox = createSelfhostSandbox({
    docker: probe.engine,
    workdirRoot,
    image: sandboxImage(),
    limits: { memoryMb: 256, cpus: 0.5, pidsLimit: 128 },
    // The container reaches the host receiver through this origin. Nothing in the
    // callback path actually resolves it — the harness fails before any model call —
    // but it must be a URL the harness accepts.
    publicBaseUrl: 'http://host.docker.internal:9',
    modelRef: 'fixture/model',
    pollIntervalMs: 50,
  });
});

afterAll(async () => {
  await sandbox?.cleanup().catch(() => {});
  if (workdirRoot !== '') await rm(workdirRoot, { recursive: true, force: true });
  await new Promise<void>((resolve) => {
    if (receiver === null) {
      resolve();
      return;
    }
    receiver.close(() => resolve());
  });
});

const skipReason = !probe.available
  ? probe.reason
  : probe.imageReady !== true
    ? `sandbox image ${sandboxImage()} is not built`
    : '';

describe.skipIf(!probe.available)(`sandbox callback over real HTTP (${skipReason || 'docker reachable'})`, () => {
  it('POSTs a signed result for a job that fails inside the container', async () => {
    // A job with no SKILL.md and an unreachable proxy fails fast, but it still walks
    // the whole reporting path: exit status, log parse, artifact collection, callback.
    // That is what makes it the cheapest honest exercise of the callback leg.
    const runId = `run-callback-${Date.now().toString(36)}`;
    const { jobId } = await sandbox!.dispatchSkillJob(
      makeDispatchSkillJobParams({
        runId,
        nodeId: 'node-callback',
        attempt: 1,
        skillUri: 'skill://nonexistent-skill-for-callback-test',
        callbackUrl: receiverUrl,
        callbackSecret: CALLBACK_SECRET,
        budget: { maxTokens: 1 },
      }),
    );
    expect(jobId.length).toBeGreaterThan(0);

    const callback = await waitForCallback(runId, 60_000);

    // The delivery is signed, and the signature covers the exact bytes sent.
    expect(callback.signature).not.toBeNull();
    expect(callback.signature).toMatch(/^sha256=[0-9a-f]{64}$/u);
    expect(sandbox!.verifyCallback(CALLBACK_SECRET, callback.body, callback.signature)).toBe(true);

    // The envelope identifies the attempt the control plane will resume.
    expect(callback.parsed.nodeId).toBe('node-callback');
    expect(callback.parsed.attempt).toBe(1);
    expect(callback.parsed.idempotencyKey).toBe(`sandbox-result:${jobId}`);
    // A container that could not run the skill reports failure rather than success.
    expect(callback.parsed.status).toBe('failed');
    expect(callback.parsed.artifacts).toEqual([]);
    // The usage block is present and numeric even for a job that produced nothing: the
    // receiver writes it straight into the row, so a missing block would be an undefined
    // column rather than a zero.
    expect(callback.parsed.usage).toMatchObject({
      promptTokens: expect.any(Number),
      completionTokens: expect.any(Number),
      sandboxSeconds: expect.any(Number),
      modelCalls: expect.any(Number),
    });
  }, 90_000);

  it('rejects the same body under a different secret', async () => {
    const runId = `run-callback-forge-${Date.now().toString(36)}`;
    await sandbox!.dispatchSkillJob(
      makeDispatchSkillJobParams({
        runId,
        nodeId: 'node-forge',
        attempt: 1,
        skillUri: 'skill://nonexistent-skill-for-callback-test',
        callbackUrl: receiverUrl,
        callbackSecret: CALLBACK_SECRET,
        budget: { maxTokens: 1 },
      }),
    );

    const callback = await waitForCallback(runId, 60_000);

    expect(sandbox!.verifyCallback('a-different-secret', callback.body, callback.signature)).toBe(
      false,
    );
    // A body that was tampered with after signing must also fail.
    expect(
      sandbox!.verifyCallback(CALLBACK_SECRET, `${callback.body} `, callback.signature),
    ).toBe(false);
    // A missing header is not a valid signature.
    expect(sandbox!.verifyCallback(CALLBACK_SECRET, callback.body, null)).toBe(false);
  }, 90_000);
});

/**
 * The abort read path, without a real container: the SIGTERM flush is simulated by the
 * fake engine returning the synthetic output the harness would have printed.
 */
function abortDocker(logs: string, stopDelayMs = 0) {
  const state = {
    stopped: [] as Array<{ id: string; graceSec: number }>,
    killed: [] as string[],
    logsCalls: 0,
    removed: [] as string[],
    containerLogAtRemove: null as string | null,
    specs: [] as ContainerSpec[],
  };
  const removedSnapshot = async (spec: ContainerSpec | undefined): Promise<void> => {
    if (spec === undefined) return;
    state.containerLogAtRemove = await readFile(join(spec.workspaceDir, 'container.log'), 'utf8').catch(
      () => null,
    );
  };
  const docker = {
    async createContainer(_name: string, spec: ContainerSpec) {
      state.specs.push(spec);
      return 'fake-container';
    },
    async startContainer() {},
    async stopContainer(id: string, graceSec: number) {
      state.stopped.push({ id, graceSec });
      if (stopDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, stopDelayMs));
    },
    async killContainer(id: string) {
      state.killed.push(id);
    },
    async removeContainer(id: string) {
      state.removed.push(id);
      await removedSnapshot(state.specs[0]);
      return true;
    },
    async inspectState() {
      return { running: true, exitCode: null };
    },
    async logs() {
      state.logsCalls += 1;
      return logs;
    },
  } as unknown as DockerEngine;
  return { docker, state };
}

describe('abortAndReadUsage', () => {
  async function setup(logs: string, stopDelayMs = 0) {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'secondloop-abort-usage-'));
    const { docker, state } = abortDocker(logs, stopDelayMs);
    const owner = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'fixture/model',
      pollIntervalMs: 60_000,
    });
    const { jobId } = await owner.dispatchSkillJob(
      makeDispatchSkillJobParams({
        runId: `run-abort-${Date.now().toString(36)}`,
        nodeId: 'node-abort',
        attempt: 1,
        skillUri: 'skill://nonexistent-skill-for-abort-test',
        callbackUrl: 'http://127.0.0.1:9/callback',
        callbackSecret: CALLBACK_SECRET,
        budget: { maxTokens: 1 },
      }),
    );
    return {
      owner,
      jobId,
      state,
      workspaceDir: state.specs[0]?.workspaceDir ?? '',
      workdirRoot,
      async done() {
        await owner.cleanup().catch(() => {});
        await rm(workdirRoot, { recursive: true, force: true });
      },
    };
  }

  it('reads the SIGTERM-flushed metrics, writes container.log and keeps it for diagnosis', async () => {
    const logs = [
      'harness noise',
      JSON.stringify({
        ok: false,
        error: 'aborted',
        metrics: {
          promptTokens: 2_228_101,
          completionTokens: 44_425,
          sandboxSeconds: 697,
          modelCalls: 58,
          durationMs: 696_958,
        },
      }),
    ].join('\n');
    const fixture = await setup(logs);
    try {
      const usage = await fixture.owner.abortAndReadUsage(fixture.jobId);

      expect(usage).toMatchObject({
        promptTokens: 2_228_101,
        completionTokens: 44_425,
        sandboxSeconds: 697,
        modelCalls: 58,
        durationMs: 696_958,
      });
      expect(fixture.state.stopped).toEqual([{ id: 'fake-container', graceSec: 5 }]);
      expect(fixture.state.logsCalls).toBe(1);
      expect(fixture.state.removed).toEqual(['fake-container']);
      expect(fixture.state.containerLogAtRemove).toBe(logs);
      // P2-5: the workspace is not removed, so the flushed log survives like `finish()`.
      expect((await stat(fixture.workspaceDir)).isDirectory()).toBe(true);
      await expect(readFile(join(fixture.workspaceDir, 'container.log'), 'utf8')).resolves.toBe(
        logs,
      );
      await expect(fixture.owner.abortAndReadUsage(fixture.jobId)).resolves.toBeUndefined();
    } finally {
      await fixture.done();
    }
  });

  it('returns undefined when the container output carried no metrics but still cleans up', async () => {
    const logs = '{"ok":false,"error":"container died"}';
    const fixture = await setup(logs);
    try {
      await expect(fixture.owner.abortAndReadUsage(fixture.jobId)).resolves.toBeUndefined();
      expect(fixture.state.removed).toEqual(['fake-container']);
      expect((await stat(fixture.workspaceDir)).isDirectory()).toBe(true);
    } finally {
      await fixture.done();
    }
  });

  it('coalesces concurrent aborts and never lets killJob race the SIGTERM flush', async () => {
    const logs = JSON.stringify({
      ok: false,
      error: 'aborted',
      metrics: { promptTokens: 10, completionTokens: 2, sandboxSeconds: 3, modelCalls: 1, durationMs: 4 },
    });
    const fixture = await setup(logs, 25);
    try {
      const [first, second, killed] = await Promise.all([
        fixture.owner.abortAndReadUsage(fixture.jobId),
        fixture.owner.abortAndReadUsage(fixture.jobId),
        fixture.owner.killJob(fixture.jobId),
      ]);

      expect(first).toMatchObject({ promptTokens: 10, modelCalls: 1, durationMs: 4 });
      expect(second).toEqual(first);
      expect(killed).toBeUndefined();
      // One SIGTERM, one log read, one removal, and the concurrent kill never SIGKILLs.
      expect(fixture.state.stopped).toHaveLength(1);
      expect(fixture.state.logsCalls).toBe(1);
      expect(fixture.state.removed).toEqual(['fake-container']);
      expect(fixture.state.killed).toEqual([]);
    } finally {
      await fixture.done();
    }
  });

  it('is a no-op for an unknown job id', async () => {
    const fixture = await setup('{"ok":false}');
    try {
      await expect(fixture.owner.abortAndReadUsage('job-missing')).resolves.toBeUndefined();
      expect(fixture.state.stopped).toEqual([]);
      expect(fixture.state.logsCalls).toBe(0);
      expect(fixture.state.removed).toEqual([]);
    } finally {
      await fixture.done();
    }
  });
});

describe('abortAndReadUsage — secret file cleanup (P0-3)', () => {
  it('removes input/secrets on the abort path instead of leaving plaintext on disk', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'secondloop-abort-secret-'));
    const { docker, state } = abortDocker('');
    const owner = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'fixture/model',
      pollIntervalMs: 60_000,
    });
    try {
      const params = makeDispatchSkillJobParams({
        runId: `run-abort-secret-${Date.now().toString(36)}`,
        nodeId: 'node-abort-secret',
        attempt: 1,
        skillUri: 'skill://nonexistent-skill-for-abort-test',
        callbackUrl: 'http://127.0.0.1:9/callback',
        callbackSecret: CALLBACK_SECRET,
        budget: { maxTokens: 1 },
      });
      (params as unknown as { secretParams?: Record<string, string> }).secretParams = {
        apiKey: 'plaintext-secret-value',
      };
      const { jobId } = await owner.dispatchSkillJob(params);
      const workspaceDir = state.specs[0]?.workspaceDir ?? '';
      const secretsDir = join(workspaceDir, 'input', 'secrets');
      // The controlled secret file exists before the abort.
      await expect(stat(secretsDir)).resolves.toBeTruthy();

      await owner.abortAndReadUsage(jobId);

      // ...and is gone afterwards, even though the workspace itself is kept for diagnosis.
      await expect(stat(secretsDir)).rejects.toThrow();
      await expect(stat(workspaceDir)).resolves.toBeTruthy();
    } finally {
      await owner.cleanup().catch(() => {});
      await rm(workdirRoot, { recursive: true, force: true });
    }
  });
});
