import { mkdir } from 'node:fs/promises';
import {
  createDatabase,
  createDockerEngine,
  createInngestClient,
  createLocalStorage,
  createSelfhostAuth,
  createSelfhostDurableRunner,
  createSelfhostEventBus,
  createSelfhostLlmGateway,
  createSelfhostRepository,
  createSelfhostSandbox,
  storageUriFor,
  type LocalStorage,
  type SandboxProxyTokenClaims,
  type SelfhostSandbox,
} from '@secondloop/adapters-selfhost';
import { createWorkbenchStore, type RepositoryDb, type WorkbenchStore } from '@secondloop/db';
import type {
  ArtifactEnvelope,
  EventBusPort,
  LlmGatewayPort,
  RepositoryPort,
} from '@secondloop/core';
import type { ServerConfig } from './config.js';

/**
 * One wiring point, created once at startup.
 *
 * Everything the run function and the HTTP routes need is assembled here so a missing
 * environment variable fails at boot with a named cause, rather than inside a workflow
 * step where it only shows up as a run that never finishes.
 */

export interface Dependencies {
  config: ServerConfig;
  db: RepositoryDb;
  workbench: WorkbenchStore;
  eventBus: EventBusPort;
  repository: RepositoryPort;
  /** Writes the artifact row a cache lookup reads; without it nothing is ever cached. */
  recordArtifact: (artifact: ArtifactEnvelope) => Promise<void>;
  storage: LocalStorage;
  sandbox: SelfhostSandbox;
  llmGateway: LlmGatewayPort;
  inngest: ReturnType<typeof createInngestClient>;
  durableRunner: ReturnType<typeof createSelfhostDurableRunner>;
  auth: ReturnType<typeof createSelfhostAuth>;
  /** Verify the job token a sandbox presents; null on any defect. */
  verifyProxyToken: (token: string) => SandboxProxyTokenClaims | null;
  /** Take and clear the steering instructions queued for one node. */
  drainSteering: (runId: string, nodeId: string) => string[];
  /** Queue an instruction for the container to pick up on its next poll. */
  queueSteering: (runId: string, nodeId: string, instruction: string) => void;
  close: () => Promise<void>;
}

export async function createDependencies(config: ServerConfig): Promise<Dependencies> {
  await mkdir(config.workdirRoot, { recursive: true });
  await mkdir(config.storageRoot, { recursive: true });

  const database = createDatabase(config.databaseUrl);
  const db = database.db;

  const storage = createLocalStorage({
    storageRoot: config.storageRoot,
    publicBaseUrl: config.publicBaseUrl,
    signingSecret: config.signingSecret,
    defaultTtlSec: config.signedUrlTtlSec,
  });

  const eventBus = createSelfhostEventBus({ db });
  const { repository, seed } = createSelfhostRepository({ db, workspaceId: config.workspaceId });

  const llmGateway = createSelfhostLlmGateway({
    llm: {
      ...config.llm,
      imageModel: config.imageModel,
      imageEndpoint: config.imageEndpoint,
    },
    signingSecret: config.signingSecret,
    // Long enough to outlive one sandbox job; the sandbox is torn down at that point
    // anyway, so a shorter TTL would only fail a job that is still legitimately working.
    proxyTokenTtlSec: config.proxyTokenTtlSec,
  });

  const sandbox = createSelfhostSandbox({
    docker: createDockerEngine({ socketPath: config.dockerSocketPath }),
    workdirRoot: config.workdirRoot,
    image: config.sandboxImage,
    limits: config.sandboxLimits,
    ...(config.sandboxNetwork === '' ? {} : { network: config.sandboxNetwork }),
    publicBaseUrl: config.publicBaseUrl,
    modelRef: config.llm.defaultModel,
    imageModelRef: config.imageModel,
    storage,
    skillsRoot: config.skillsRoot,
    resolveArtifactDownloadUrl: async (artifact) =>
      storage.getDownloadUrl(artifact.storageUri.slice('sl://local/'.length)),
  });

  const inngest = createInngestClient(config.inngest);
  const durableRunner = createSelfhostDurableRunner({ db, inngest });

  const auth = createSelfhostAuth({
    db,
    operators: [
      {
        token: config.signingSecret,
        actorId: config.actorId,
        workspaceId: config.workspaceId,
        role: 'operator',
      },
    ],
  });

  const workbench = createWorkbenchStore(db);

  // Steering lives in memory on purpose: an instruction that outlived the container it
  // was aimed at has no one to reach, and persisting it would only resurrect it on the
  // next run of the same node.
  const steering = new Map<string, string[]>();
  const steeringKey = (runId: string, nodeId: string): string => `${runId}:${nodeId}`;

  return {
    verifyProxyToken: (token: string) => llmGateway.verifySandboxProxyToken(token),
    drainSteering: (runId: string, nodeId: string) => {
      const key = steeringKey(runId, nodeId);
      const pending = steering.get(key) ?? [];
      steering.delete(key);
      return pending;
    },
    queueSteering: (runId: string, nodeId: string, instruction: string) => {
      const key = steeringKey(runId, nodeId);
      const pending = steering.get(key);
      if (pending === undefined) steering.set(key, [instruction]);
      else pending.push(instruction);
    },
    config,
    db,
    workbench,
    eventBus,
    repository,
    recordArtifact: (artifact: ArtifactEnvelope) =>
      seed.seedArtifact(config.workspaceId, artifact),
    storage,
    sandbox,
    llmGateway,
    inngest,
    durableRunner,
    auth,
    close: async () => {
      await sandbox.cleanup();
      await database.close();
    },
  };
}
