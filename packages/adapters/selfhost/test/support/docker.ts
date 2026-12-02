import { existsSync } from 'node:fs';
import { createDockerEngine, type DockerEngine } from '../../src/docker.js';

/**
 * Docker availability probe for the sandbox contract suite.
 *
 * The suite is the only one that needs a container runtime, so it skips with a stated
 * reason instead of failing: a developer running `pnpm test` on a machine without OrbStack
 * should still see the other seven suites go green.
 *
 * A missing *image* is deliberately not a skip. Docker being up but the image absent is a
 * one-command setup mistake, and skipping there would turn a broken sandbox into a green
 * run — the exact failure mode this suite exists to catch.
 */

const SOCKET_CANDIDATES = [
  process.env.SECONDLOOP_DOCKER_SOCKET,
  // OrbStack's socket. Checked before /var/run because on macOS only OrbStack's path exists.
  '/Users/logictan/.orbstack/run/docker.sock',
  '/var/run/docker.sock',
];

export interface DockerProbe {
  available: boolean;
  reason: string;
  engine?: DockerEngine;
  /** True when the sandbox image is present locally; only meaningful if `available`. */
  imageReady?: boolean;
}

export async function probeDocker(): Promise<DockerProbe> {
  // Filter by existence, not by non-emptiness: the first *configured* candidate is
  // usually /var/run/docker.sock, which does not exist on macOS.
  const existing = SOCKET_CANDIDATES.filter(
    (candidate): candidate is string => typeof candidate === 'string' && candidate !== '',
  ).filter((candidate) => existsSync(candidate));

  if (existing.length === 0) {
    return {
      available: false,
      reason: `no Docker socket at ${SOCKET_CANDIDATES.filter(Boolean).join(', ')}`,
    };
  }

  for (const path of existing) {
    const engine = createDockerEngine({ socketPath: path, requestTimeoutMs: 5_000 });
    if (await engine.ping()) {
      const imageReady = await engine.imageExists(sandboxImage()).catch(() => false);
      return { available: true, reason: `Docker reachable at ${path}`, engine, imageReady };
    }
  }

  return {
    available: false,
    reason: `Docker socket(s) ${existing.join(', ')} did not answer /_ping`,
  };
}

/**
 * Image tag built by `apps/sandbox-image`. The Dockerfile documents
 * `docker build -f apps/sandbox-image/Dockerfile -t secondloop-sandbox:<tag> .`, so the
 * default must match that name rather than an invented `secondloop/sandbox-base`.
 */
export function sandboxImage(): string {
  return process.env.SECONDLOOP_SANDBOX_IMAGE ?? 'secondloop-sandbox:dev';
}
