import { mkdir } from 'node:fs/promises';
import {
  createDatabase,
  createDockerEngine,
  createInngestClient,
  createLocalStorage,
  createSelfhostAuth,
  createSelfhostDurableRunner,
  createCredentialResolver,
  createSelfhostEventBus,
  createSelfhostLlmGateway,
  createSelfhostRepository,
  createSelfhostSandbox,
  createSelfhostBrowserProfileStore,
  createSelfhostBrowserProvider,
  createBrowserMcpGateway,
  storageUriFor,
  type BrowserMcpGateway,
  type LocalStorage,
  type SandboxProxyTokenClaims,
  type SelfhostBrowserProfileStore,
  type SelfhostBrowserProvider,
  type SelfhostSandbox,
} from '@secondloop/adapters-selfhost';
import {
  createWorkbenchStore,
  createWorkflowStore,
  type RepositoryDb,
  type WorkbenchStore,
  type WorkflowStore,
} from '@secondloop/db';
import type {
  ArtifactEnvelope,
  EventBusPort,
  GraphIR,
  LlmGatewayPort,
  RepositoryPort,
} from '@secondloop/core';
import { eq } from 'drizzle-orm';
import { artifacts, runs } from '@secondloop/db/schema';
import type { ServerConfig } from './config.js';
import { listSkills } from './skills.js';
import { writeSkillPackageFromNode } from './skill-package.js';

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
  /**
   * The workflow registry.
   *
   * Needed wherever a request names no `graphId`: "the newest workflow" is a row in this
   * table, not something derivable from the draft rows alone.
   */
  workflows: WorkflowStore;
  eventBus: EventBusPort;
  repository: RepositoryPort;
  /** Writes the artifact row a cache lookup reads; without it nothing is ever cached. */
  recordArtifact: (artifact: ArtifactEnvelope) => Promise<void>;
  storage: LocalStorage;
  sandbox: SelfhostSandbox;
  llmGateway: LlmGatewayPort;
  /** Encrypted browser login-state store. Absent only in unit tests that build deps by hand. */
  browserProfileStore?: SelfhostBrowserProfileStore;
  /** Browser session runtime. Absent only in unit tests that build deps by hand. */
  browserProvider?: SelfhostBrowserProvider;
  /** Zero-key Browser MCP gateway. Absent only in unit tests that build deps by hand. */
  browserGateway?: BrowserMcpGateway;
  inngest: ReturnType<typeof createInngestClient>;
  durableRunner: ReturnType<typeof createSelfhostDurableRunner>;
  auth: ReturnType<typeof createSelfhostAuth>;
  /** Verify the job token a sandbox presents; null on any defect. */
  verifyProxyToken: (token: string) => SandboxProxyTokenClaims | null;
  /** Take and clear the steering instructions queued for one node. */
  drainSteering: (runId: string, nodeId: string) => string[];
  /** Queue an instruction for the container to pick up on its next poll. */
  queueSteering: (runId: string, nodeId: string, instruction: string) => void;
  /**
   * Skill-declared config defaults, keyed by skill id.
   *
   * The planner folds these under each step's overrides to compute its `inputHash`, so a
   * skill that changes its default must invalidate the steps that relied on it. Parsing
   * `SKILL.md` is Node-only, which is why the map is supplied rather than imported by
   * `packages/core`.
   */
  skillConfigDefaults: () => Promise<Map<string, Record<string, unknown>>>;
  /** One artifact row by id, for the card preview. */
  artifactById: (artifactId: string) => Promise<ArtifactEnvelope | null>;
  /**
   * Write a public skill package from a draft-private variant or a light step.
   *
   * This is the only place `skills/` is ever written, and it happens on an explicit
   * "publish" act — never as a side effect of editing a node.
   */
  writeSkillPackage: (nodeId: string, targetSkillId: string, graph: GraphIR) => Promise<void>;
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

  // The dialog writes to `provider_credentials`; the gateway has to read it per call or a
  // saved key would never be the one that runs. Resolution is lazy so the boot path does
  // not require a database round-trip, and a role with nothing configured falls back to
  // the environment values the gateway was built with.
  const credentialResolver = createCredentialResolver({
    db,
    workspaceId: config.workspaceId,
    signingSecret: config.signingSecret,
    env: {
      baseUrl: config.llm.baseUrl,
      apiKey: config.llm.apiKey,
      model: config.llm.defaultModel,
      imageModel: config.imageModel,
    },
  });

  const llmGateway = createSelfhostLlmGateway({
    llm: {
      ...config.llm,
      imageModel: config.imageModel,
    },
    resolveCredentials: async () => {
      const [agent, fastText, image] = await Promise.all([
        credentialResolver.resolve('agent'),
        credentialResolver.resolve('fast_text'),
        credentialResolver.resolve('image'),
      ]);
      if (agent === null) return null;
      return {
        baseUrl: agent.baseUrl,
        apiKey: agent.apiKey,
        defaultModel: agent.model,
        // The agent role's folded advanced block travels with every agent call; a sandbox
        // step reaches the same model through the proxy, so the block belongs here rather
        // than at each call site.
        advancedParams: agent.advancedParams,
        // The image channel may legitimately have its own endpoint and key; when it does
        // not, it inherits the agent's, which is the same rule the dialog shows.
        imageModel: image?.model ?? config.imageModel,
        ...(image === null
          ? {}
          : { imageBaseUrl: image.baseUrl, imageApiKey: image.apiKey }),
        // Fast-text is optional: when unconfigured its fields stay absent and the gateway
        // falls back to the agent role, which is exactly what the dialog promises.
        ...(fastText === null
          ? {}
          : {
              fastTextBaseUrl: fastText.baseUrl,
              fastTextApiKey: fastText.apiKey,
              fastTextModel: fastText.model,
              fastTextAdvancedParams: fastText.advancedParams,
            }),
      };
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
    // Left empty on purpose: the sandbox names no model, so the proxy resolves the agent
    // role at call time. Pinning `config.llm.defaultModel` here is what made a model saved
    // in the settings dialog invisible to every agentic step until the process restarted.
    imageModelRef: config.imageModel,
    storage,
    skillsRoot: config.skillsRoot,
    resolveArtifactDownloadUrl: async (artifact) =>
      storage.getDownloadUrl(artifact.storageUri.slice('sl://local/'.length)),
  });

  // --- Browser Use: encrypted login-state store, session runtime and the zero-key gateway ---
  const browserProfileStore = createSelfhostBrowserProfileStore({
    db,
    signingSecret: config.signingSecret,
  });
  const browserProvider = createSelfhostBrowserProvider({
    docker: createDockerEngine({ socketPath: config.dockerSocketPath }),
    image: config.browserImage,
    signingSecret: config.signingSecret,
    maxConcurrency: config.browserMaxConcurrency,
    ...(config.browserNetwork === '' ? {} : { network: config.browserNetwork }),
    db,
  });
  // Reap browser containers a previous crash left behind (they carry the browser-session
  // label). Best effort: a missing image or an unreachable daemon must not block boot.
  await browserProvider.reapOrphans().catch(() => 0);
  const browserGateway = createBrowserMcpGateway({
    provider: browserProvider,
    signingSecret: config.signingSecret,
    profileStore: browserProfileStore,
    // Keep the gateway's wait window in step with the value the canvas is told about, so the
    // drawer's countdown reaches zero exactly when the container is released.
    humanLoginWaitMs: config.browserHumanLoginWaitSec * 1000,
    onCheckpointWaiting: async (checkpoint) => {
      // Publish a real canvas `checkpoint_waiting` event so the top-bar badge and the step
      // card learn about the login wall without polling. The event is kept per-run in the
      // log, which is what makes the pending aggregation and a refreshed page consistent.
      // Published against the *step* node (not its artifact) so the step card is the one that
      // shows "需要登录验证" — the artifact does not exist yet on a login wall.
      try {
        const runRows = await db
          .select({ graphSnapshot: runs.graphSnapshot })
          .from(runs)
          .where(eq(runs.id, checkpoint.runId))
          .limit(1);
        const graph = runRows[0]?.graphSnapshot as GraphIR | undefined;
        const stepNodeId = checkpoint.nodeId;
        const stepExists = graph?.nodes.some((node) => node.id === stepNodeId) ?? false;
        if (!stepExists) return;

        let loginUrl: string | undefined;
        let profileDisplayName: string | undefined;
        if (checkpoint.profileKey !== undefined) {
          const profile = await browserProfileStore
            .getProfile(config.workspaceId, config.actorId, checkpoint.profileKey)
            .catch(() => null);
          loginUrl = profile?.startUrl;
          profileDisplayName = profile?.displayName;
        }

        // The step's label is what the login drawer's heading shows; the step node always
        // exists because this handler bails above when it does not.
        const stepNode = graph?.nodes.find((node) => node.id === stepNodeId);
        const stepLabel = stepNode?.label;

        // The wait window and its deadline. A suspended re-publish happens *after* the window
        // elapsed, so its deadline is not meaningful; only the initial (path A) publish
        // carries a live countdown.
        const waitTimeoutSec = config.browserHumanLoginWaitSec;
        const deadlineAt = new Date(Date.now() + waitTimeoutSec * 1000).toISOString();

        // The interpreter owns its own in-run seq counter and is suspended inside the sandbox
        // wait while this fires, so publish at max+1 the same way the abort routes do; the
        // resumed run-function replay reads a fresh max before it emits again.
        const priorEvents = await eventBus.replayAfterSeq(checkpoint.runId, 0);
        const seq = priorEvents.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
        await eventBus.publish(checkpoint.runId, {
          runId: checkpoint.runId,
          nodeId: stepNodeId,
          attempt: checkpoint.attempt,
          seq,
          ts: Date.now(),
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: 'browser_login',
            browserSessionId: checkpoint.browserSessionId,
            ...(checkpoint.profileKey === undefined ? {} : { profileKey: checkpoint.profileKey }),
            reason: checkpoint.reason,
            ...(checkpoint.currentUrl === undefined ? {} : { currentUrl: checkpoint.currentUrl }),
            ...(loginUrl === undefined ? {} : { loginUrl }),
            ...(stepLabel === undefined ? {} : { stepLabel }),
            ...(profileDisplayName === undefined ? {} : { profileDisplayName }),
            ...(checkpoint.suspended === true
              ? { suspended: true }
              : { waitTimeoutSec, deadlineAt }),
          },
        });
      } catch (error) {
        // A checkpoint publish must never break the tool call; a missed badge is recoverable
        // by reopening the run, a thrown login tool is not.
        console.error('[browser] failed to publish checkpoint_waiting', error);
      }
    },
    onToolEvent: async (event) => {
      // Surface every browser tool call in the operator's execution log while the step runs.
      // The interpreter is suspended inside the sandbox wait while its browser tools call
      // back here, so append at max+1 exactly like the checkpoint publisher and the abort
      // routes do; the resumed run-function reads a fresh max before it emits again, and
      // `(runId, seq)` is the primary key, so a replayed publish is a no-op.
      try {
        const priorEvents = await eventBus.replayAfterSeq(event.runId, 0);
        const seq = priorEvents.reduce((max, existing) => Math.max(max, existing.seq), 0) + 1;
        await eventBus.publish(event.runId, {
          runId: event.runId,
          nodeId: event.nodeId,
          attempt: event.attempt,
          seq,
          ts: Date.now(),
          kind: event.phase === 'start' ? 'tool_start' : 'tool_end',
          payload: {
            toolName: event.tool,
            detail: event.detail,
            ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
            ...(event.phase === 'end' && event.ok === false ? { status: 'failed' } : {}),
          },
        });
      } catch (error) {
        // Observability must never break the tool call it observes.
        console.error('[browser] failed to publish tool event', error);
      }
    },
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
  const workflows = createWorkflowStore(db);

  // Steering lives in memory on purpose: an instruction that outlived the container it
  // was aimed at has no one to reach, and persisting it would only resurrect it on the
  // next run of the same node.
  const steering = new Map<string, string[]>();
  const steeringKey = (runId: string, nodeId: string): string => `${runId}:${nodeId}`;

  return {
    artifactById: async (artifactId: string) => {
      const rows = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.id, artifactId))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        artifactId: row.id,
        runId: row.runId,
        nodeId: row.nodeId,
        attempt: row.attempt,
        inputHash: row.inputHash,
        type: row.type as ArtifactEnvelope['type'],
        summary: row.summary,
        storageUri: row.storageUri,
        sizeBytes: row.sizeBytes,
        origin: row.origin as ArtifactEnvelope['origin'],
        ...(row.manifestUri === null ? {} : { manifestUri: row.manifestUri }),
        ...(row.previewMeta === null ? {} : { previewMeta: row.previewMeta as Record<string, unknown> }),
      };
    },
    writeSkillPackage: async (nodeId: string, targetSkillId: string, graph: GraphIR) => {
      const node = graph.nodes.find((candidate) => candidate.id === nodeId);
      if (node === undefined || node.nodeType !== 'step') {
        throw new Error(`node ${nodeId} is not a step`);
      }
      await writeSkillPackageFromNode({
        skillsRoot: config.skillsRoot,
        targetSkillId,
        node,
      });
    },
    skillConfigDefaults: async () => {
      const summaries = await listSkills(config.skillsRoot);
      const defaults = new Map<string, Record<string, unknown>>();
      for (const summary of summaries) {
        const declared: Record<string, unknown> = {};
        for (const field of summary.configSchema) {
          if (field.default !== undefined) declared[field.key] = field.default;
        }
        defaults.set(summary.name, declared);
      }
      return defaults;
    },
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
    workflows,
    eventBus,
    repository,
    recordArtifact: (artifact: ArtifactEnvelope) =>
      seed.seedArtifact(config.workspaceId, artifact),
    storage,
    sandbox,
    llmGateway,
    browserProfileStore,
    browserProvider,
    browserGateway,
    inngest,
    durableRunner,
    auth,
    close: async () => {
      await browserGateway.cleanup().catch(() => undefined);
      await browserProvider.dispose().catch(() => undefined);
      await sandbox.cleanup();
      await database.close();
    },
  };
}
