import type { ArtifactEnvelope } from '@secondloop/core';
import {
  createDockerEngine,
  createSelfhostSandbox,
  type LocalStorage,
  type SelfhostSandbox,
} from '@secondloop/adapters-selfhost';
import type { ServerConfig } from '../config.js';

/**
 * Sandbox factory. Default returns the existing Docker-backed sandbox with the same options
 * `createDependencies` used before, so zero behaviour changes. Wave 1 can inject a local
 * process sandbox via `createDependencies(config, { sandbox })`.
 */
export interface SandboxFactoryContext {
  config: ServerConfig;
  storage: LocalStorage;
  resolveArtifactDownloadUrl: (artifact: ArtifactEnvelope) => Promise<string>;
}

export type SandboxFactory = (context: SandboxFactoryContext) => SelfhostSandbox;

export const defaultSandboxFactory: SandboxFactory = ({
  config,
  storage,
  resolveArtifactDownloadUrl,
}) => {
  const adapter = config.modules?.sandbox?.adapter;
  if (adapter !== undefined && adapter !== 'docker') {
    throw new Error(
      `sandbox adapter ${JSON.stringify(adapter)} is not available in Wave 0 (supported: docker)`,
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
