import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { ArtifactEnvelope } from '@secondloop/core';
import {
  createDockerEngine,
  createLocalProcessSandbox,
  createLocalSkillSelfTest,
  createSelfhostSandbox,
  getSharedProcessRegistry,
  type LocalStorage,
  type SelfhostSandbox,
} from '@secondloop/adapters-selfhost';
import { parseSkillManifest } from '@secondloop/skill-runner';
import type { ServerConfig } from '../config.js';

/**
 * Sandbox factory. Picks the backend from `config.modules.sandbox.adapter`:
 * - `local-process` (desktop default): the no-Docker local process sandbox plus its local
 *   skill self-test runner.
 * - `docker` / unset: the existing Docker-backed sandbox, byte-for-byte unchanged.
 *
 * The explicit `docker` branch stays until Issue #187 removes the Docker adapter entirely.
 */
export interface SandboxFactoryContext {
  config: ServerConfig;
  storage: LocalStorage;
  resolveArtifactDownloadUrl: (artifact: ArtifactEnvelope) => Promise<string>;
}

export type SandboxFactory = (context: SandboxFactoryContext) => SelfhostSandbox;

/**
 * Ordered candidate paths for `packages/skill-runner/dist/harness.js` given the directory
 * the factory module lives in (Issue #182 P1-8).
 *
 * The module resolves from two layouts:
 * - source checkout / vitest: `apps/selfhost-server/src/factories/` →
 *   `../../../../packages/skill-runner/dist/harness.js`;
 * - bundled server: `apps/selfhost-server/dist/` →
 *   `../../../packages/skill-runner/dist/harness.js`.
 * Both are probed (plus two defensive variants) and the first that exists wins; the caller
 * throws a readable error listing every checked path when none exists.
 */
export function runnerEntryCandidatesFor(moduleDir: string): string[] {
  return [
    resolve(moduleDir, '../../../packages/skill-runner/dist/harness.js'),
    resolve(moduleDir, '../../../../packages/skill-runner/dist/harness.js'),
    resolve(moduleDir, '../../../skill-runner/dist/harness.js'),
    resolve(moduleDir, '../../../../skill-runner/dist/harness.js'),
  ];
}

/** The directory this module resolves from (source dir under vitest, `dist/` when bundled). */
export const FACTORY_MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export const defaultSandboxFactory: SandboxFactory = ({
  config,
  storage,
  resolveArtifactDownloadUrl,
}) => {
  const adapter = config.modules?.sandbox?.adapter;

  if (adapter === 'local-process') {
    const configured = config.modules?.sandbox?.options?.['runnerEntryPath'];
    const runnerEntryOption =
      typeof configured === 'string' && configured !== ''
        ? { runnerEntryPath: configured }
        : { runnerEntryCandidates: runnerEntryCandidatesFor(FACTORY_MODULE_DIR) };
    const registry = getSharedProcessRegistry(config.workdirRoot);
    return createLocalProcessSandbox({
      workdirRoot: config.workdirRoot,
      ...runnerEntryOption,
      publicBaseUrl: config.publicBaseUrl,
      limits: config.sandboxLimits,
      imageModelRef: config.imageModel,
      storage,
      skillsRoot: config.skillsRoot,
      resolveArtifactDownloadUrl,
      registry,
      skillSelfTest: createLocalSkillSelfTest({
        validateSkillMarkdown: (markdown, filePath) => {
          parseSkillManifest(markdown, filePath);
        },
        workdirRoot: config.workdirRoot,
        registry,
      }),
    });
  }

  // Docker branch (default and explicit) — kept until #187 deletes the Docker sandbox.
  if (adapter !== undefined && adapter !== 'docker') {
    throw new Error(
      `sandbox adapter ${JSON.stringify(adapter)} is not available (supported: docker, local-process)`,
    );
  }
  return createSelfhostSandbox({
    docker: createDockerEngine({ socketPath: config.dockerSocketPath }),
    workdirRoot: config.workdirRoot,
    image: config.sandboxImage,
    limits: config.sandboxLimits,
    ...(config.sandboxNetwork === '' ? {} : { network: config.sandboxNetwork }),
    publicBaseUrl: config.publicBaseUrl,
    // Keep the container's MCP client timeout above a long attended takeover instead of the
    // old 6-minute default (there is no server-side auto-stop timer any more; Issue #30).
    browserMcpTimeoutMs: 2_400_000,
    // Left empty on purpose: the sandbox names no model, so the proxy resolves the agent
    // role at call time. Pinning `config.llm.defaultModel` here is what made a model saved
    // in the settings dialog invisible to every agentic step until the process restarted.
    imageModelRef: config.imageModel,
    storage,
    skillsRoot: config.skillsRoot,
    resolveArtifactDownloadUrl,
  });
};
