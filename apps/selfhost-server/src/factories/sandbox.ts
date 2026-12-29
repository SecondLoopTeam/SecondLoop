import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { ArtifactEnvelope } from '@secondloop/core';
import {
  createLocalProcessSandbox,
  createLocalSkillSelfTest,
  getSharedProcessRegistry,
  type LocalStorage,
  type SelfhostSandbox,
} from '@secondloop/adapters-selfhost';
import { parseSkillManifest } from '@secondloop/skill-runner';
import type { ServerConfig } from '../config.js';

/**
 * Sandbox factory. `config.modules.sandbox.adapter` defaults to `local-process`: the local
 * process sandbox plus its local skill self-test runner.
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
  const adapter = config.modules?.sandbox?.adapter ?? 'local-process';
  if (adapter !== 'local-process') {
    throw new Error(
      `sandbox adapter ${JSON.stringify(adapter)} is not supported (supported: local-process)`,
    );
  }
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
};
