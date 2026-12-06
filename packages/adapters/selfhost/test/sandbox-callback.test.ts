import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeDispatchSkillJobParams } from '@secondloop/adapter-tests';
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
        budget: { maxSteps: 1, maxTokens: 1, timeoutSec: 30 },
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
        budget: { maxSteps: 1, maxTokens: 1, timeoutSec: 30 },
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
