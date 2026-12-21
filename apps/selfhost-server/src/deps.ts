import { mkdir } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { basename } from 'node:path';
import {
  createDatabase,
  createDockerEngine,
  createInngestClient,
  createLocalStorage,
  createSelfhostAuth,
  createSelfhostDurableRunner,
  createCredentialResolver,
  type CredentialResolver,
  createSelfhostEventBus,
  createSelfhostLlmGateway,
  createSelfhostRepository,
  createSelfhostSandbox,
  DEFAULT_BROWSER_PROFILE_TTL_DAYS,
  createSelfhostBrowserProfileStore,
  createSelfhostLocalAccessGrantStore,
  createSelfhostBrowserProvider,
  createSelfhostSecretVault,
  createBrowserMcpGateway,
  storageUriFor,
  type BrowserMcpGateway,
  type BrowserMcpGatewayOptions,
  type LocalStorage,
  type SandboxProxyTokenClaims,
  type SelfhostBrowserProfileStore,
  type SelfhostLocalAccessGrantStore,
  type SelfhostBrowserProvider,
  type SelfhostSandbox,
  createSelfhostBuildJobStore,
  createSelfhostBuildEventBus,
  createSelfhostAuditStore,
  createSelfhostEnvironmentStore,
  createSelfhostBrowserAccountStore,
  type SelfhostBuildJobStore,
  type SelfhostBuildEventBus,
} from '@secondloop/adapters-selfhost';
import {
  createWorkbenchStore,
  createWorkflowStore,
  type RepositoryDb,
  type WorkbenchStore,
  type WorkflowStore,
} from '@secondloop/db';
import type {
  AccessAuditPort,
  ArtifactEnvelope,
  BrowserAccountEnvironmentPort,
  BrowserCheckpointKind,
  BrowserProfileStorePort,
  CanvasStreamEvent,
  CredentialPort,
  EnvironmentStorePort,
  EventBusPort,
  GraphIR,
  LlmGatewayPort,
  RepositoryPort,
  RuntimeVariantOverride,
  SerializedBrowserState,
  SecretVaultPort,
  StallReport,
} from '@secondloop/core';
import { matchSharedAssetByFileName, normalizeBlackboard, registrableDomain } from '@secondloop/core';
import { and, eq } from 'drizzle-orm';
import { activeJobs, artifacts, runs } from '@secondloop/db/schema';
import type { ServerConfig } from './config.js';
import { listSkills } from './skills.js';
import { writeSkillPackageFromNode } from './skill-package.js';
import { StepControlHub, type StepLocation } from './step-control.js';
import type { AgentEventRateLimits } from './routes.js';
import { createRunMaintenance, type RunMaintenance } from './run-maintenance.js';
import { createRunNodeVariantResolver } from './skill-evolve-runtime.js';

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
  /** Postgres-backed background build-job persistence (Issue #35 2B resume). */
  buildJobs: SelfhostBuildJobStore;
  /** Postgres-backed, sequence-numbered build event log (Issue #35 SSE). */
  buildEvents: SelfhostBuildEventBus;
  /** Issue #52 run-retention sweep + storage usage (local `RetentionPolicyPort` impl). */
  runMaintenance: RunMaintenance;
  /** Issue #52 run-retention policy port; the same object as `runMaintenance.retention`. */
  retention: import('@secondloop/core').RetentionPolicyPort;
  repository: RepositoryPort;
  /** Writes the artifact row a cache lookup reads; without it nothing is ever cached. */
  recordArtifact: (artifact: ArtifactEnvelope) => Promise<void>;
  storage: LocalStorage;
  sandbox: SelfhostSandbox;
  /**
   * The step-internal control hub (Issue #23 WP2): the typed command queue the container
   * polls and the `stalled` checkpoint coordinator. Optional only so hand-built test deps
   * that never touch it stay valid.
   */
  stepControl?: StepControlHub;
  llmGateway: LlmGatewayPort;
  /**
   * The one credential resolver (Issue #25 Cap1).
   *
   * `startSandboxStep` reads the agent model's probed `supportsVision` from here and threads
   * it onto the dispatch so the container can skip images for a known text-only model.
   * Optional so hand-built test deps that never dispatch a sandbox stay valid.
   */
  credentialResolver?: CredentialResolver;
  /** Issue #47 frozen model-credential port; same implementation as `credentialResolver`. */
  credentials?: CredentialPort;
  /**
   * Issue #47 global environment-variable store (WP1 selfhost adapter). Optional only so
   * hand-built test deps that never touch the settings centre stay valid.
   */
  environment?: EnvironmentStorePort;
  /** Issue #47 value-free access audit for env variables and browser accounts. */
  audit?: AccessAuditPort;
  /** Issue #47 named browser-account environment metadata/lifecycle facade. */
  browserAccount?: BrowserAccountEnvironmentPort;
  /** Encrypted browser login-state store. Absent only in unit tests that build deps by hand. */
  browserProfileStore?: SelfhostBrowserProfileStore;
  /**
   * Encrypted shared sensitive-parameter vault (Issue #33). Absent only in hand-built test
   * deps that never touch a secret route.
   */
  secretVault?: SecretVaultPort;
  /** Persisted "allow and remember" grants for local/private origins. */
  browserLocalAccessGrantStore?: SelfhostLocalAccessGrantStore;
  /** Browser session runtime. Absent only in unit tests that build deps by hand. */
  browserProvider?: SelfhostBrowserProvider;
  /** Zero-key Browser MCP gateway. Absent only in unit tests that build deps by hand. */
  browserGateway?: BrowserMcpGateway;
  inngest: ReturnType<typeof createInngestClient>;
  durableRunner: ReturnType<typeof createSelfhostDurableRunner>;
  auth: ReturnType<typeof createSelfhostAuth>;
  /** Verify the job token a sandbox presents; null on any defect or revoked job. */
  verifyProxyToken: (token: string) => Promise<SandboxProxyTokenClaims | null>;
  /**
   * Rate/volume caps for the container's agent-event ingest endpoint (Issue #23 WP5).
   *
   * Optional: production takes the defaults ({@link DEFAULT_AGENT_EVENT_LIMITS}); tests
   * inject tiny caps to exercise the per-run and per-window limits without sending
   * thousands of events.
   */
  agentEventLimits?: AgentEventRateLimits;
  /**
   * The runtime-effective variant of one node in one run, read by the interpreter at the
   * moment an item starts (Issue #52 stage B, strategy B).
   *
   * A queued item inherits the newest applied variant from here; the run's frozen
   * `graphSnapshot` is never rewritten. Optional only so hand-built test deps stay valid — an
   * absent resolver means "always the snapshot's variant", the pre-stage-B behaviour.
   */
  resolveRunNodeVariantOverride?: (
    runId: string,
    nodeId: string,
  ) => Promise<RuntimeVariantOverride | null>;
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

/** Port of a URL string, or undefined when it cannot be parsed. */
function urlPort(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.port !== '') return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return undefined;
  }
}

/**
 * Static infrastructure port defaults, mirroring the browser adapter's own list. Included here
 * so the server-side grant validation rejects the same ports the runtime hard-blocks.
 */
const STATIC_BLOCKED_LOCAL_PORTS: readonly number[] = [
  3000, // control plane API default
  3080, // compose app
  3099, // dev API
  5174, // Vite dev web
  5432, // Postgres default
  55432, // dev Postgres
  8288, // Inngest default
  9222, // Chromium CDP inside the container
  9223, // CDP forwarder inside the container
];

type LocalPortConfig = Partial<
  Pick<ServerConfig, 'port' | 'databaseUrl'> & { inngest?: { baseUrl?: string } }
>;

/**
 * Infrastructure ports that must never be reachable through the browser: the adapter's static
 * defaults, this deployment's own control-plane / Postgres / Inngest ports, and anything the
 * operator appended via `SECONDLOOP_BROWSER_BLOCKED_LOCAL_PORTS`.
 */
export function deploymentBlockedLocalPorts(config: LocalPortConfig | undefined): number[] {
  const ports = new Set<number>(STATIC_BLOCKED_LOCAL_PORTS);
  if (typeof config?.port === 'number' && Number.isInteger(config.port) && config.port > 0) {
    ports.add(config.port);
  }
  const dbPort = urlPort(config?.databaseUrl);
  if (dbPort !== undefined) ports.add(dbPort);
  const inngestPort = urlPort(config?.inngest?.baseUrl);
  if (inngestPort !== undefined) ports.add(inngestPort);
  for (const raw of (process.env.SECONDLOOP_BROWSER_BLOCKED_LOCAL_PORTS ?? '').split(',')) {
    const port = Number(raw.trim());
    if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
  }
  return [...ports].filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
}

/** True for loopback addresses that a browser never needs a host-interface rule for. */
function isLoopbackAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true;
  if (normalized.startsWith('127.')) return true;
  // IPv4-mapped loopback (`::ffff:127.0.0.1`).
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(normalized);
  if (mapped !== null && mapped[1] !== undefined && mapped[1].startsWith('127.')) return true;
  return false;
}

/**
 * Non-loopback IPv4/IPv6 addresses assigned to this host's network interfaces.
 *
 * Passed to the browser runtime as `hostInterfaceIps` so infrastructure ports bound on a
 * host's public NIC address (not just loopback/LAN) are still hard-blocked instead of being
 * classified as public. Exported (with an injectable interface table) for tests.
 */
export function collectHostInterfaceIps(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  const ips = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry === undefined || entry === null) continue;
      if (entry.internal === true) continue;
      const address = entry.address;
      if (typeof address !== 'string' || address === '') continue;
      if (isLoopbackAddress(address)) continue;
      ips.add(address.trim().toLowerCase());
    }
  }
  return [...ips].sort();
}

/**
 * Resolve an active, unexpired site session for a target domain and decrypt its state.
 *
 * A lookup failure is logged and treated as a miss; a decryption failure is logged (message
 * only — never ciphertext or credential material) and rethrown so a corrupt/mismatched row
 * fails loudly instead of silently degrading the run to an anonymous session.
 */
export async function resolveSiteSessionState(
  store: Pick<BrowserProfileStorePort, 'findActiveProfileForSite' | 'loadDecryptedState'>,
  params: { workspaceId: string; actorId: string; registrableDomain: string },
): Promise<{ profileKey: string; state: SerializedBrowserState } | null> {
  const { workspaceId, actorId, registrableDomain: domain } = params;
  let profile;
  try {
    profile = await store.findActiveProfileForSite?.(workspaceId, actorId, domain);
  } catch (error) {
    console.error(
      `[browser] site-session lookup failed for ${domain}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  if (profile === undefined || profile === null) return null;
  let loaded;
  try {
    loaded = await store.loadDecryptedState(workspaceId, actorId, profile.profileKey);
  } catch (error) {
    console.error(
      `[browser] site-session state decryption failed for ${profile.profileKey}: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw error;
  }
  if (loaded === null || loaded.state === null) return null;
  return { profileKey: profile.profileKey, state: loaded.state };
}

/**
 * `auto.<domain>` is the implicit site-session convention, not an explicit binding. Only an
 * explicit binding is published on a checkpoint; an implicit site session is derived from the
 * current page when the human decision arrives.
 */
export function explicitProfileKeyForCheckpoint(key: string | undefined): string | undefined {
  return key !== undefined && /^auto\./u.test(key) ? undefined : key;
}

/** Identity a `checkpoint_resolved` publish needs, captured when the checkpoint was announced. */
export interface CheckpointResolutionContext {
  checkpointId?: string;
  runId: string;
  nodeId: string;
  /** Per-item identity (Issue #52 stage B review P0-4); absent for a whole-step checkpoint. */
  itemKey?: string;
  attempt: number;
  checkpointKind: BrowserCheckpointKind;
}

export interface CheckpointResolutionPublisher {
  /** Remember the run/node/attempt behind a checkpoint id, from `onCheckpointWaiting`. */
  record(checkpoint: CheckpointResolutionContext): void;
  /** The run location behind a checkpoint id, for the sandbox clock's resume call. */
  contextFor(checkpointId: string | undefined): CheckpointResolutionContext | undefined;
  /** Publish `checkpoint_resolved` for a checkpoint id, at most once per id. */
  publish(
    checkpointId: string | undefined,
    checkpointKind: BrowserCheckpointKind,
    decision: string,
  ): Promise<void>;
}

/**
 * Bridge the gateway's `onCheckpointResolved` callback to a canvas `checkpoint_resolved` event.
 *
 * The gateway callback only carries `(checkpointId, kind, decision)`, so the run location is
 * captured from the earlier `onCheckpointWaiting` call. Publishing a checkpoint id more than
 * once is suppressed, which keeps a timeout-then-abort sequence from writing two resolutions.
 */
export function createCheckpointResolutionPublisher(
  eventBus: EventBusPort,
): CheckpointResolutionPublisher {
  const contexts = new Map<string, CheckpointResolutionContext>();
  const published = new Set<string>();
  return {
    record(checkpoint) {
      if (checkpoint.checkpointId === undefined || checkpoint.checkpointId === '') return;
      contexts.set(checkpoint.checkpointId, checkpoint);
    },
    contextFor(checkpointId) {
      if (typeof checkpointId !== 'string' || checkpointId === '') return undefined;
      return contexts.get(checkpointId);
    },
    async publish(checkpointId, checkpointKind, decision) {
      if (typeof checkpointId !== 'string' || checkpointId === '') return;
      if (published.has(checkpointId)) return;
      published.add(checkpointId);
      const context = contexts.get(checkpointId);
      contexts.delete(checkpointId);
      if (context === undefined) return;
      const event = {
        runId: context.runId,
        nodeId: context.nodeId,
        attempt: context.attempt,
        ...(context.itemKey === undefined ? {} : { itemKey: context.itemKey }),
        seq: 0,
        ts: Date.now(),
        kind: 'checkpoint_resolved',
        payload: {
          checkpointId,
          checkpointKind,
          decision,
          nodeId: context.nodeId,
          attempt: context.attempt,
          ...(context.itemKey === undefined ? {} : { itemKey: context.itemKey }),
        },
      } as unknown as CanvasStreamEvent;
      try {
        await eventBus.publish(context.runId, event);
      } catch (error) {
        console.error(
          '[browser] failed to publish checkpoint_resolved',
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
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
  const buildEvents = createSelfhostBuildEventBus({ db });
  const buildJobs = createSelfhostBuildJobStore({ db });
  const { repository, seed } = createSelfhostRepository({ db, workspaceId: config.workspaceId });

  // Issue #52: run retention + storage usage. The port implementation reads/writes
  // `run_retention_settings`; the sweep deletes runs (and their objects/workdirs) through the
  // shared `run-cleanup` cascade. Wired here so the routes and main.ts share one instance.
  const runMaintenance = createRunMaintenance({
    db,
    storage,
    workdirRoot: config.workdirRoot,
    workspaceId: config.workspaceId,
  });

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

  // Job tokens are extended by the seconds a job spent paused for a human, so a long login
  // or operator takeover cannot make the token expire under the resumed step (Issue #23 P0-3).
  let pausedMsByRun: (runId: string, nodeId: string, attempt: number) => number = () => 0;
  // Issue #30 token renewal (rework P1-4): the active-job row in the database is the
  // authoritative check on every gateway request, even inside the initial TTL window. An
  // active job keeps its token valid past `proxyTokenTtlSec`; a finished, failed or aborted
  // job (row cleared) loses it immediately. Only the unit-test fallback relies on TTL.
  const isJobActive = async (claims: {
    runId: string;
    nodeId: string;
    attempt: number;
    itemKey?: string;
  }): Promise<boolean> => {
    // The item is part of the identity (Issue #52 stage B review P0-4). Two items of one node
    // both run attempt 1, so a node-wide `limit(1)` read answered about whichever row came
    // first: a live item's token was rejected 401 while a finished sibling's was still accepted.
    // `active_jobs` is keyed `(run, node, item)`, and a whole-step job's item key is `''`.
    const rows = await db
      .select({ attempt: activeJobs.attempt })
      .from(activeJobs)
      .where(
        and(
          eq(activeJobs.runId, claims.runId),
          eq(activeJobs.nodeId, claims.nodeId),
          eq(activeJobs.itemKey, claims.itemKey ?? ''),
        ),
      )
      .limit(1);
    const row = rows[0];
    return row !== undefined && row.attempt === claims.attempt;
  };
  // The step-control hub and browser gateway reference each other; these closures are only
  // invoked at request/tool time, after wiring completes.
  let stepControlRef: StepControlHub | undefined;
  let browserGatewayRef: BrowserMcpGateway | undefined;
  const resolvePausedGraceMs = (claims: SandboxProxyTokenClaims): number =>
    pausedMsByRun(claims.runId, claims.nodeId, claims.attempt);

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
    // Fallback ceiling only used when no active-job authority is wired in unit tests; in
    // production `isJobActive` decides every request (Issue #30).
    proxyTokenTtlSec: config.proxyTokenTtlSec,
    // Grace the token expiry by the job's accumulated human-pause time.
    pausedGraceMs: resolvePausedGraceMs,
    isJobActive,
  });

  const sandbox = createSelfhostSandbox({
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
    resolveArtifactDownloadUrl: async (artifact) =>
      storage.getDownloadUrl(artifact.storageUri.slice('sl://local/'.length)),
  });
  pausedMsByRun = (runId, nodeId, attempt) => sandbox.pausedMsByRun(runId, nodeId, attempt);
  // --- Browser Use: encrypted login-state store, session runtime and the zero-key gateway ---
  const ttlDaysRaw = Number(process.env.SECONDLOOP_BROWSER_PROFILE_TTL_DAYS);
  const browserProfileTtlDays =
    Number.isFinite(ttlDaysRaw) && ttlDaysRaw > 0 ? ttlDaysRaw : DEFAULT_BROWSER_PROFILE_TTL_DAYS;
  const browserProfileStore = createSelfhostBrowserProfileStore({
    db,
    signingSecret: config.signingSecret,
    defaultTtlDays: browserProfileTtlDays,
  });
  const browserLocalAccessGrantStore = createSelfhostLocalAccessGrantStore({ db });
  // Shared sensitive parameters (Issue #33): a purpose-scoped AES-256-GCM vault over
  // `shared_secret_vault`, independent of the provider-credential and browser-state keys.
  const secretVault = createSelfhostSecretVault({ db, rootSecret: config.signingSecret });
  // Issue #47 WP1: env store, value-free audit and the named-account facade. The env store
  // reuses the shared secret vault for `secret` values (rows keep only `vault_id`), while the
  // account store wraps the existing encrypted profile store/provider (no parallel table).
  const audit = createSelfhostAuditStore({ db });
  const environment = createSelfhostEnvironmentStore({
    db,
    workspaceId: config.workspaceId,
    ownerActorId: config.actorId,
    vault: secretVault,
    audit,
  });
  const checkpointResolutionPublisher = createCheckpointResolutionPublisher(eventBus);
  const hostInterfaceIps = collectHostInterfaceIps();
  const blockedLocalPorts = deploymentBlockedLocalPorts(config);
  const browserProvider = createSelfhostBrowserProvider({
    docker: createDockerEngine({ socketPath: config.dockerSocketPath }),
    image: config.browserImage,
    signingSecret: config.signingSecret,
    maxConcurrency: config.browserMaxConcurrency,
    memoryMb: config.browserLimits.memoryMb,
    cpus: config.browserLimits.cpus,
    pidsLimit: config.browserLimits.pidsLimit,
    shmSizeMb: config.browserLimits.shmSizeMb,
    ...(config.browserNetwork === '' ? {} : { network: config.browserNetwork }),
    db,
    // Self-hosted local mode: loopback/LAN targets pause for an explicit operator grant.
    localNetworkMode: 'selfhost',
    // Infrastructure ports derived from this deployment's config, on top of the adapter's
    // static defaults, so a custom control-plane/DB/Inngest port is hard-blocked too.
    blockedLocalPorts,
    // Issue #33: `browser_file_upload` may only read files under the storage root (the run's
    // uploaded shared assets live there); any other host path is refused by the provider.
    allowedUploadDirs: [config.storageRoot],
    // Host NIC addresses (non-loopback): infrastructure ports on a host's public interface
    // address must be hard-blocked too, not classified as a public website.
    ...(hostInterfaceIps.length === 0 ? {} : { hostInterfaceIps }),
    rememberLocalAccess: async ({ workspaceId, ownerActorId, origin }) => {
      await browserLocalAccessGrantStore.addGrant(workspaceId, ownerActorId, origin);
    },
    hasLocalAccessGrant: async ({ workspaceId, ownerActorId, origin }) => {
      const grants = await browserLocalAccessGrantStore
        .listGrants(workspaceId, ownerActorId)
        .catch(() => []);
      return grants.some((grant) => grant.origin === origin);
    },
    // Issue #26: publish clicks from the provider (AI `browser_click` / `browser_click_at`)
    // as a control-plane-only `browser_pointer` event for Live Watch target highlight. The
    // payload never enters a model-visible tool result, and human takeover input bypasses
    // the provider click methods so it never lights up.
    onPointerEvent: async (payload, context) => {
      if (context === undefined) return;
      try {
        await eventBus.publish(context.runId, {
          runId: context.runId,
          nodeId: context.nodeId,
          attempt: context.attempt,
          seq: 0,
          ts: Date.now(),
          kind: 'browser_pointer',
          payload: { ...payload },
        });
      } catch (error) {
        // Observability must never break the click it observes.
        console.error(
          '[browser] failed to publish browser_pointer',
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  });
  // Reap browser containers a previous crash left behind (they carry the browser-session
  // label). Best effort: a missing image or an unreachable daemon must not block boot.
  await browserProvider.reapOrphans().catch(() => 0);
  const browserAccount = createSelfhostBrowserAccountStore({
    db,
    workspaceId: config.workspaceId,
    ownerActorId: config.actorId,
    profileStore: browserProfileStore,
    provider: browserProvider,
    audit,
  });
  // Issue #26: seed the gateway's vision fallback from the stored agent verdict. Per-step
  // tokens carry the freshly resolved value from `startSandboxStep`, and a settings save
  // refreshes this fallback through `setSupportsVision`.
  const bootSupportsVision = await credentialResolver
    .resolve('agent')
    .then((agent) => agent?.supportsVision ?? 'unknown')
    .catch(() => 'unknown' as const);
  // `isJobActive` is the cross-package renewal option (Issue #30) declared by the gateway.
  const browserGatewayOptions: BrowserMcpGatewayOptions = {
    provider: browserProvider,
    signingSecret: config.signingSecret,
    supportsVision: bootSupportsVision,
    profileStore: browserProfileStore,
    // Issue #52 A-3: persist key screenshots (login wall / final / failure) to the object
    // store so the node drawer can show what the step saw. Without it, capture is a no-op.
    storage,
    // Issue #47 3A: hand the gateway the named-account facade so an unbound browser step on a
    // multi-account site parks an `account_selection` checkpoint instead of silently picking
    // the latest account. Without this the fail-closed runtime gate can never fire.
    browserAccount,
    // Grace the browser MCP token expiry by the job's accumulated human-pause time, so a
    // long takeover does not turn the first post-resume tool call into a 401 storm.
    pausedGraceMs: (claims) => pausedMsByRun(claims.runId, claims.nodeId, claims.attempt),
    // Issue #30 token renewal: an expired token is accepted while its job is active.
    isJobActive,
    // Issue #33: `browser_file_upload` maps a Skill's sandbox shared-asset path back to the
    // host file of this run's uploaded asset, so Playwright can read it client-side and stream
    // it to the remote browser (which shares no mount with the Skill sandbox). Only assets in
    // the run's blackboard are reachable; a path naming no uploaded asset, or a dir outside
    // /workspace/input/shared, is a clear error and never reads an arbitrary host file.
    resolveSharedAssetPaths: async ({ runId, sandboxPaths }) => {
      const runRows = await db
        .select({ blackboardSnapshot: runs.blackboardSnapshot })
        .from(runs)
        // Scope by workspace too: a run id from another tenant must never resolve this
        // workspace's storage paths (defence in depth).
        .where(and(eq(runs.id, runId), eq(runs.workspaceId, config.workspaceId)))
        .limit(1);
      const normalized = normalizeBlackboard(runRows[0]?.blackboardSnapshot);
      const uploaded = normalized.assets.filter(
        (asset) => asset.uploaded && typeof asset.uri === 'string' && asset.uri !== '',
      );
      return sandboxPaths.map((sandboxPath) => {
        if (!sandboxPath.startsWith('/workspace/input/shared/')) {
          throw new Error(
            `browser_file_upload 仅支持上传已挂载的共享素材（/workspace/input/shared/…）：${sandboxPath}`,
          );
        }
        const fileName = basename(sandboxPath);
        // The deterministic naming function (shared with the harness and the image tool) maps
        // the file 1:1 back to its asset by name (then slot id), so a Chinese asset whose old
        // sanitiser collapsed to `___-2.png` no longer mis-matches (Issue #33 P0-4).
        const asset = matchSharedAssetByFileName(uploaded, fileName);
        if (asset === undefined || asset.uri === undefined) {
          throw new Error(
            `未找到共享素材「${fileName}」对应的已上传文件，无法上传；请确认该素材已在本工作流的共享设定中上传。`,
          );
        }
        try {
          return storage.resolveObjectPathFromUri(asset.uri);
        } catch {
          throw new Error(`共享素材「${fileName}」的存储位置无效，无法上传。`);
        }
      });
    },
    // Host NIC addresses for the same hard-block rule on the gateway side (when it
    // classifies navigation targets itself).
    ...(hostInterfaceIps.length === 0 ? {} : { hostInterfaceIps }),
    // Gateway-reported resolutions (non-login timeout/abort) still have to clear the history
    // badge and the canvas wait, so mirror them as a `checkpoint_resolved` event.
    ...{
      onCheckpointResolved: (
        checkpointId: string | undefined,
        checkpointKind: BrowserCheckpointKind,
        decision: string,
      ) => {
        // A timeout/abort ends the human pause on the gateway side without going through the
        // HTTP decision routes, so resume the suspended step clock from the recorded location.
        const context = checkpointResolutionPublisher.contextFor(checkpointId);
        if (context !== undefined) {
          sandbox.resumeJobClockByRun(context.runId, context.nodeId, context.attempt);
        }
        return checkpointResolutionPublisher.publish(checkpointId, checkpointKind, decision);
      },
    },
    // Product-manager boundary 1: a session with no fixed profile looks up an active,
    // unexpired site session for the *target page's* registrable domain right before its
    // first navigation there. Only that domain's state is injected, so A-site credentials
    // never travel to B-site; a miss leaves the session anonymous.
    resolveSiteSession: (params) => resolveSiteSessionState(browserProfileStore, params),
    onCheckpointWaiting: async (checkpoint) => {
      // Publish a real canvas `checkpoint_waiting` event so the top-bar badge and the step
      // card learn about the pause without polling. The event is kept per-run in the log,
      // which is what makes the pending aggregation and a refreshed page consistent. All
      // three checkpoint kinds share this one publish path; the payload carries the common
      // identity/timing fields plus the kind-specific ones the UI needs.
      // Record the run location first, so a later `onCheckpointResolved` can publish its
      // event even though that callback only names the checkpoint id.
      checkpointResolutionPublisher.record({
        ...(checkpoint.checkpointId === undefined
          ? {}
          : { checkpointId: checkpoint.checkpointId }),
        runId: checkpoint.runId,
        nodeId: checkpoint.nodeId,
        ...(checkpoint.itemKey === undefined ? {} : { itemKey: checkpoint.itemKey }),
        attempt: checkpoint.attempt,
        checkpointKind: checkpoint.checkpointKind,
      });
      // Human intervention does not consume the step's active wall-clock. A suspended
      // re-publish means the wait already ended (the container was released), so resume there;
      // otherwise pause from the moment the checkpoint is announced.
      if (checkpoint.suspended === true) {
        sandbox.resumeJobClockByRun(checkpoint.runId, checkpoint.nodeId, checkpoint.attempt);
      } else {
        sandbox.pauseJobClockByRun(checkpoint.runId, checkpoint.nodeId, checkpoint.attempt);
      }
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

        // The step's label is what the drawer's heading shows; the step node always exists
        // because this handler bails above when it does not.
        const stepNode = graph?.nodes.find((node) => node.id === stepNodeId);
        const stepLabel = stepNode?.label;

        // Anonymous / no-profile checkpoints derive the site domain from the current URL so
        // the drawer can show which site is asking for a login.
        let siteDomain = checkpoint.siteDomain;
        if (siteDomain === undefined && checkpoint.currentUrl !== undefined) {
          try {
            siteDomain = registrableDomain(new URL(checkpoint.currentUrl).hostname) ?? undefined;
          } catch {
            siteDomain = undefined;
          }
        }

        // Only an explicit profile binding is published as `profileKey`. An implicit
        // `auto.<domain>` session is derived from the page at decision time, so baking it
        // into the checkpoint would mislabel a cross-site login as belonging to the old site.
        const explicitProfileKey = explicitProfileKeyForCheckpoint(checkpoint.profileKey);

        const kindFields: Record<string, unknown> = {};
        if (checkpoint.checkpointKind === 'browser_login') {
          if (explicitProfileKey !== undefined) {
            const profile = await browserProfileStore
              .getProfile(config.workspaceId, config.actorId, explicitProfileKey)
              .catch(() => null);
            if (profile?.startUrl !== undefined) kindFields['loginUrl'] = profile.startUrl;
            if (profile?.displayName !== undefined) kindFields['profileDisplayName'] = profile.displayName;
          }
          if (checkpoint.hint !== undefined) kindFields['hint'] = checkpoint.hint;
        } else if (checkpoint.checkpointKind === 'local_network_access') {
          kindFields['origin'] = checkpoint.origin;
          kindFields['host'] = checkpoint.host;
          kindFields['port'] = checkpoint.port;
          kindFields['protocol'] = checkpoint.protocol;
        } else if (checkpoint.checkpointKind === 'account_selection') {
          // The picker needs the real candidates (alias / profileKey / status) to let the
          // operator choose which account this step should bind to (Issue #47 3A).
          kindFields['candidates'] = checkpoint.candidates;
        } else {
          kindFields['action'] = checkpoint.action;
          if (checkpoint.targetSite !== undefined) kindFields['targetSite'] = checkpoint.targetSite;
          if (checkpoint.intent !== undefined) kindFields['intent'] = checkpoint.intent;
          if (checkpoint.elementSummary !== undefined) {
            kindFields['elementSummary'] = checkpoint.elementSummary;
          }
        }

        // The interpreter owns its own in-run seq counter and is suspended inside the sandbox
        // wait while this fires, so publish at max+1 the same way the abort routes do; the
        // resumed run-function replay reads a fresh max before it emits again.
        const priorEvents = await eventBus.replayAfterSeq(checkpoint.runId, 0);
        const seq = priorEvents.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
        await eventBus.publish(checkpoint.runId, {
          runId: checkpoint.runId,
          nodeId: stepNodeId,
          attempt: checkpoint.attempt,
          ...(checkpoint.itemKey === undefined ? {} : { itemKey: checkpoint.itemKey }),
          seq,
          ts: Date.now(),
          kind: 'checkpoint_waiting',
          payload: {
            checkpointKind: checkpoint.checkpointKind,
            ...(checkpoint.itemKey === undefined ? {} : { itemKey: checkpoint.itemKey }),
            ...(checkpoint.checkpointId === undefined
              ? {}
              : { checkpointId: checkpoint.checkpointId }),
            browserSessionId: checkpoint.browserSessionId,
            ...(explicitProfileKey === undefined ? {} : { profileKey: explicitProfileKey }),
            reason: checkpoint.reason,
            ...(checkpoint.currentUrl === undefined ? {} : { currentUrl: checkpoint.currentUrl }),
            ...(siteDomain === undefined ? {} : { siteDomain }),
            ...(stepLabel === undefined ? {} : { stepLabel }),
            ...kindFields,
            ...(checkpoint.suspended === true ? { suspended: true } : {}),
          },
        });
      } catch (error) {
        // A checkpoint publish must never break the tool call; a missed badge is recoverable
        // by reopening the run, a thrown login tool is not.
        console.error('[browser] failed to publish checkpoint_waiting', error);
      }
    },
    onToolEvent: async (event) => {
      // The event bus owns seq allocation now (one monotonic counter per run), so this only
      // has to describe the event: re-reading the log for `max(seq)+1` here used to race the
      // interpreter and other writers and lose whichever event lost the `(runId, seq)` race.
      // `seq: 0` is a placeholder the bus overwrites with the seq it assigns.
      try {
        await eventBus.publish(event.runId, {
          runId: event.runId,
          nodeId: event.nodeId,
          attempt: event.attempt,
          seq: 0,
          ts: Date.now(),
          kind: event.phase === 'start' ? 'tool_start' : 'tool_end',
          payload: {
            toolName: event.tool,
            detail: event.detail,
            ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
            ...(event.phase === 'end' && event.ok === false ? { status: 'failed' } : {}),
            // Real-time URL (P1-3): a navigation tool's landed page flows onto the `tool_end`
            // so the run-state updates `browserCurrentUrl` and the Live Watch top bar never
            // freezes on the session's initial `about:blank`.
            ...(event.phase === 'end' && event.currentUrl !== undefined
              ? { currentUrl: event.currentUrl }
              : {}),
          },
        });
      } catch (error) {
        // Observability must never break the tool call it observes.
        console.error('[browser] failed to publish tool event', error);
      }
    },
    // "即建即见" (Issue #23 WP3): announce a brand-new browser session so the canvas can open a
    // read-only Live Watch before any checkpoint. Event bus assigns the seq (event.seq ignored).
    onSessionCreated: async (info) => {
      try {
        await eventBus.publish(info.runId, {
          runId: info.runId,
          nodeId: info.nodeId,
          attempt: info.attempt,
          seq: 0,
          ts: Date.now(),
          kind: 'browser_session_started',
          payload: {
            browserSessionId: info.browserSessionId,
            ...(info.currentUrl === undefined ? {} : { currentUrl: info.currentUrl }),
          },
        });
      } catch (error) {
        // Observability must never break the step that just got its browser.
        console.error('[browser] failed to publish browser_session_started', error);
      }
    },
    // Operator takeover (Issue #23 WP4): the gateway-side gate reached a browser tool
    // boundary. The hub is the single publisher/deduper for the takeover checkpoint (a
    // harness-first freeze already reported through `/internal/control/paused`).
    onOperatorTakeoverWaiting: async (checkpoint) => {
      try {
        await stepControlRef?.beginOperatorTakeover(
          {
            location: {
              runId: checkpoint.runId,
              nodeId: checkpoint.nodeId,
              ...(checkpoint.itemKey === undefined ? {} : { itemKey: checkpoint.itemKey }),
              attempt: checkpoint.attempt,
            },
            browserSessionId: checkpoint.browserSessionId,
            checkpointId: checkpoint.checkpointId,
            reason: checkpoint.reason,
            ...(checkpoint.currentUrl === undefined ? {} : { currentUrl: checkpoint.currentUrl }),
            ...(checkpoint.siteDomain === undefined ? {} : { siteDomain: checkpoint.siteDomain }),
            ...(checkpoint.profileKey === undefined ? {} : { profileKey: checkpoint.profileKey }),
            ...(checkpoint.deadlineAtMs === undefined
              ? {}
              : { deadlineAtMs: checkpoint.deadlineAtMs }),
          },
          { idleTimerManagedByGateway: true },
        );
      } catch (error) {
        console.error('[browser] failed to publish operator_takeover checkpoint', error);
      }
    },
  };
  const browserGateway = createBrowserMcpGateway(browserGatewayOptions);
  browserGatewayRef = browserGateway;

  // --- Step-internal control hub (Issue #23 WP2) ---
  // Publishes the `stalled` checkpoint lifecycle and drives pause/resume/stop of the live
  // job. Kept in memory for the same reason steering is: a command aimed at a container that
  // no longer exists has nobody to reach.
  stepControlRef = new StepControlHub({
    pauseClock: (location) => {
      sandbox.pauseJobClockByRun(location.runId, location.nodeId, location.attempt);
    },
    resumeClock: (location) => {
      sandbox.resumeJobClockByRun(location.runId, location.nodeId, location.attempt);
    },
    // `eventBus.publish` owns seq allocation (its single write chain overwrites `seq`), so
    // there is no need to replay the run log here (P2-4).
    publishCheckpointWaiting: async (params) => {
      await eventBus.publish(params.location.runId, {
        runId: params.location.runId,
        nodeId: params.location.nodeId,
        attempt: params.location.attempt,
        ...(params.location.itemKey === undefined
          ? {}
          : { itemKey: params.location.itemKey }),
        seq: 0,
        ts: Date.now(),
        kind: 'checkpoint_waiting',
        payload: {
          checkpointKind: params.checkpointKind,
          ...(params.location.itemKey === undefined
            ? {}
            : { itemKey: params.location.itemKey }),
          checkpointId: params.checkpointId,
          reason: params.stallReason,
          stallReason: params.stallReason,
          recentActions: params.recentActions,
          ...(params.deadlineAtMs === undefined ? {} : { deadlineAtMs: params.deadlineAtMs }),
          ...(params.currentUrl === undefined ? {} : { currentUrl: params.currentUrl }),
          ...(params.browserSessionId === undefined
            ? {}
            : { browserSessionId: params.browserSessionId }),
          ...(params.siteDomain === undefined ? {} : { siteDomain: params.siteDomain }),
          ...(params.profileKey === undefined ? {} : { profileKey: params.profileKey }),
        },
      });
    },
    publishCheckpointResolved: async (params) => {
      await eventBus.publish(params.location.runId, {
        runId: params.location.runId,
        nodeId: params.location.nodeId,
        attempt: params.location.attempt,
        ...(params.location.itemKey === undefined
          ? {}
          : { itemKey: params.location.itemKey }),
        seq: 0,
        ts: Date.now(),
        kind: 'checkpoint_resolved',
        payload: {
          checkpointId: params.checkpointId,
          checkpointKind: params.checkpointKind,
          decision: params.decision,
          nodeId: params.location.nodeId,
          attempt: params.location.attempt,
          ...(params.location.itemKey === undefined
            ? {}
            : { itemKey: params.location.itemKey }),
        },
      });
    },
    stopStep: async (location: StepLocation, reason: string) => {
      // Issue #52 P1-6a: a stalled/timed-out or operator-stopped step is a failure outcome, so
      // grab the page while the browser session is still alive and persist a `failure` frame
      // before anything below tears the container down. Best-effort; never blocks the stop.
      //
      // Every call below is item-scoped (review P0-4): an element step runs one container per
      // item at the same attempt number, so a node-wide release here killed the containers of
      // sibling items that were still working.
      const itemKey = location.itemKey;
      await browserGateway
        ?.captureStepShots({
          workspaceId: config.workspaceId,
          runId: location.runId,
          nodeId: location.nodeId,
          attempt: location.attempt,
          ...(itemKey === undefined ? {} : { itemKey }),
          status: 'timed_out',
        })
        .catch(() => undefined);
      const jobId = await repository
        .getActiveJobId(location.runId, location.nodeId, itemKey)
        .catch(() => null);
      if (jobId !== null) await sandbox.abortJob(jobId).catch(() => undefined);
      // Stopping a stalled step ends its run attempt: drop the active marker so nothing
      // aims at the dead container again.
      await repository
        .clearActiveJob?.(location.runId, location.nodeId, itemKey)
        .catch(() => undefined);
      await browserGateway
        ?.releaseJobSession(
          config.workspaceId,
          location.runId,
          location.nodeId,
          location.attempt,
          reason.trim() === '' ? 'stalled_timeout' : 'stalled_stop',
          itemKey,
        )
        .catch(() => undefined);
    },
    listBrowserSessions: () => browserGateway.listSessions(),
    setBrowserSessionStatus: async (sessionId, status) => {
      await browserProvider.setSessionStatus(sessionId, status).catch(() => undefined);
    },
  });
  const stepControl = stepControlRef;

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
        ...(row.itemKey === '' ? {} : { itemKey: row.itemKey }),
        ...(row.items === null || row.items === undefined ? {} : { items: row.items }),
        ...(row.partial ? { partial: true } : {}),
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
    buildJobs,
    buildEvents,
    runMaintenance,
    retention: runMaintenance.retention,
    repository,
    // Hot inheritance: one row read per item start, validated against the current draft so a
    // rollback or hand edit makes a queued item fall back to the frozen snapshot.
    resolveRunNodeVariantOverride: createRunNodeVariantResolver({ db, workbench }),
    recordArtifact: (artifact: ArtifactEnvelope) =>
      seed.seedArtifact(config.workspaceId, artifact),
    storage,
    sandbox,
    stepControl,
    llmGateway,
    credentialResolver,
    credentials: credentialResolver,
    environment,
    audit,
    browserAccount,
    browserProfileStore,
    browserLocalAccessGrantStore,
    secretVault,
    browserProvider,
    browserGateway,
    inngest,
    durableRunner,
    auth,
    close: async () => {
      stepControl.dispose();
      await browserGateway.cleanup().catch(() => undefined);
      await browserProvider.dispose().catch(() => undefined);
      await sandbox.cleanup();
      await database.close();
    },
  };
}
