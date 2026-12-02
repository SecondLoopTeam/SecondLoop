import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe } from 'vitest';
import { describeSandboxPortContract } from '@secondloop/adapter-tests';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';
import { probeDocker, sandboxImage } from './support/docker.js';

/**
 * The sandbox suite is the only one that needs a container runtime, so it declares its skip
 * condition instead of failing on a machine without OrbStack.
 *
 * `unknownJobBehavior: 'noop'` matches the adapter: Docker's kill/stop on a gone container
 * is a no-op, and the adapter surfaces that as a resolved promise.
 *
 * A reachable Docker with a missing image is *not* a skip. It is a one-command setup
 * mistake, and treating it as "no runtime here" would let a broken sandbox go green.
 */

const probe = await probeDocker();
const skipReason = probe.available ? '' : `sandbox contract suite skipped: ${probe.reason}`;

if (!probe.available) {
  // Printed rather than swallowed: a silent skip reads as "passing" in CI output.
  console.warn(skipReason);
} else if (probe.imageReady !== true) {
  console.warn(
    `sandbox image ${sandboxImage()} is not present; the suite will fail rather than skip. ` +
      'Build it with: pnpm -F @secondloop/sandbox-image run bundle && ' +
      `docker build -f apps/sandbox-image/Dockerfile -t ${sandboxImage()} .`,
  );
}

let workdirRoot = '';
let sandbox: SelfhostSandbox;

beforeAll(async () => {
  if (!probe.available || probe.engine === undefined) return;
  workdirRoot = await mkdtemp(join(tmpdir(), 'secondloop-workdirs-'));
  sandbox = createSelfhostSandbox({
    docker: probe.engine,
    workdirRoot,
    image: sandboxImage(),
    limits: { memoryMb: 512, cpus: 1, pidsLimit: 128 },
    publicBaseUrl: 'http://127.0.0.1:9',
    modelRef: 'fixture/fast-model',
    pollIntervalMs: 200,
  });
});

afterAll(async () => {
  if (sandbox !== undefined) await sandbox.cleanup();
  if (workdirRoot !== '') await rm(workdirRoot, { recursive: true, force: true });
});

describe.skipIf(!probe.available)(`selfhost docker sandbox (${skipReason || 'docker reachable'})`, () => {
  describeSandboxPortContract(
    'selfhost docker sandbox',
    () => {
      if (sandbox === undefined) throw new Error('sandbox fixture missing despite Docker being available');
      return sandbox;
    },
    {
      unknownJobBehavior: 'noop',
      cleanup: async () => {
        await sandbox?.cleanup();
      },
    },
  );
});
