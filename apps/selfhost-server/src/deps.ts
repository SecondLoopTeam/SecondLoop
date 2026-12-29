import type { Inngest } from 'inngest';
import { mkdir } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { basename } from 'node:path';
import {
  createDatabaseRuntime,
  createDockerEngine,
  createLocalStorage,
  createSelfhostAuth,
  createSelfhostDurableRunner,
  clearRunSecrets,
  scrubAnyRunText,
  createCredentialResolver,
  createModelTransport,
  createSelfhostModelCatalog,
  type CredentialResolver,
  type SelfhostModelCatalog,
  createSelfhostEventBus,
  createSelfhostLlmGateway,
  createSelfhostRepository,
  DEFAULT_BROWSER_PROFILE_TTL_DAYS,
  createSelfhostBrowserProfileStore,
  createSelfhostLocalAccessGrantStore,
  createSelfhostSecretVault,
  createBrowserMcpGateway,
  resolveBrowserCrashFailThreshold,
  storageUriFor,
  type BrowserMcpGateway,
  type BrowserMcpGatewayOptions,
  type LocalStorage,
  type SandboxProxyTokenClaims,
  type SelfhostBrowserProfileStore,
  type SelfhostBrowserProviderOptions,
  type SelfhostLocalAccessGrantStore,
  type SelfhostBrowserProvider,
  type SelfhostSandbox,
  createSelfhostBuildJobStore,
  createSelfhostBuildEventBus,
  createSelfhostStepEditTaskStore,
  createSelfhostStepEditEventBus,
  type SelfhostStepEditTaskStore,
  type SelfhostStepEditEventBus,
  createSelfhostAuditStore,
  createSelfhostEnvironmentStore,
  createEgressRelay,
  createSelfhostProxyStore,
  createSelfhostEgressDialer,
  formatEgressEventLine,
  createEgressPoolResolver,
  createEgressTunnelManager,
  createTunnelDownloader,
  createProxyCredentialVault,
  type ProxyIdentityChangedEvent,
  type SelfhostProxyStore,
  createSelfhostBrowserAccountStore,
  type SelfhostBuildJobStore,
  type SelfhostBuildEventBus,
  createSelfhostMcpServerStore,
  createSelfhostMcpExecutionAdapter,
  createSelfhostMcpCatalog,
  createSelfhostMcpGateway,
  createSelfhostMcpGatewayPort,
  createSelfhostMcpOAuthStore,
  createMcpOAuthClient,
  RUN_REQUESTED_EVENT,
  type SelfhostMcpServerStore,
  type SelfhostMcpExecutionAdapter,
  type SelfhostMcpCatalog,
  type SelfhostMcpGateway,
  type SelfhostMcpOAuthStore,
  type McpOAuthClient,
} from '@secondloop/adapters-selfhost';
import {
  createWorkbenchStore,
  createWorkflowStore,
  browserSessions,
  createPendingInteractionCard,
  findLiveInteractionCardForConversation,
  getInteractionCard,
  listInteractionCards,
  claimInteractionCardForSubmit,
  settleInteractionCardAnswer,
  markInteractionCardApplied,
  skipInteractionCard,
  revertInteractionCardToPending,
  supersedePendingForConversation,
  expireCardsForTask,
  pruneInteractionCards,
  type RepositoryDb,
  type WorkbenchStore,
  type WorkflowStore,
} from '@secondloop/db';
import type {
  AccessAuditPort,
  ArtifactEnvelope,
  BrowserAccountEnvironmentPort,
  BrowserCheckpoint,
  BrowserCheckpointKind,
  BrowserProfileStorePort,
  CanvasStreamEvent,
  CredentialPort,
  DeviceProfileParams,
  EnvironmentStorePort,
  EventBusPort,
  GraphIR,
  InteractionAnswerV1,
  InteractionCardRecord,
  InteractionCardStore,
  LlmGatewayPort,
  RepositoryPort,
  RuntimeVariantOverride,
  SerializedBrowserState,
  SecretVaultPort,
  SkillVariantApplySummary,
  StallReport,
} from '@secondloop/core';
import {
  matchSharedAssetByFileName,
  normalizeBlackboard,
  registrableDomain,
  sanitizeAuthWallEvidence,
} from '@secondloop/core';
import { and, eq } from 'drizzle-orm';
import {
  activeJobs,
  artifacts,
  proxyNodes,
  runs,
  skillEvolutionAbsorbPool,
} from '@secondloop/db/schema';
import type { ServerConfig } from './config.js';
import { resolveTargetRemoteDns } from './executors.js';
import { createAuthWallAdjudicator } from './auth-wall-adjudicator.js';

/**
 * Derive the `Accept-Language` header from the configured locale (Issue #57 M6B).
 *
 * The language itself comes first (unweighted), its base subtag next at q=0.9, then English.
 * English stays at 0.8 for a Chinese locale so the site prefers Chinese, but at 0.9 otherwise
 * so a non-Chinese operator still gets a readable fallback.
 */
export function acceptLanguageForLocale(locale: string): string {
  const base = locale.split('-')[0] ?? locale;
  const parts = [locale];
  if (base !== locale) parts.push(`${base};q=0.9`);
  if (base !== 'en') parts.push(`en;q=${base === 'zh' ? '0.8' : '0.9'}`);
  return parts.join(',');
}

/**
 * The workspace setting wins for every new session (Issue #57 UX R1 P1-3): `headfulModeAck`
 * true -> real desktop/Xvfb mode, false -> headless; absent falls back to the deployment env.
 */
export function resolveSessionBrowserMode(
  headfulModeAck: boolean | undefined,
  fallback: 'headless' | 'headful',
): 'headless' | 'headful' {
  if (headfulModeAck === true) return 'headful';
  if (headfulModeAck === false) return 'headless';
  return fallback;
}

/**
 * Read the workspace setting at session-creation time (never process-cached), so toggling
 * 「浏览器桌面隐身模式」 applies to the next new session immediately. A settings read failure
 * is fail-safe: keep the deployment default and warn, rather than blocking browser work.
 */
export async function resolveNewSessionBrowserMode(
  proxy: SelfhostProxyStore,
  config: Pick<ServerConfig, 'workspaceId' | 'browserMode'>,
): Promise<'headless' | 'headful'> {
  try {
    const settings = await proxy.getGlobalSettings(config.workspaceId);
    return resolveSessionBrowserMode(settings.headfulModeAck, config.browserMode);
  } catch (error) {
    console.warn(
      `[browser] 读取 headfulModeAck 失败，回退 SECONDLOOP_BROWSER_MODE=${config.browserMode}：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return config.browserMode;
  }
}

/**
 * The single default device profile every session starts from (Issue #57 M6B).
 *
 * Screen is deliberately larger than `DEFAULT_VIEWPORT` (1280x800) so `window.screen` looks
 * like a real desktop while SoM boxes and Live Watch click points stay in viewport coordinates.
 * Only locale/timezone/screen/Accept-Language are defaulted; DPR, colour scheme and platform
 * stay whatever the image provides.
 */
export function resolveDefaultDeviceProfile(
  config: Pick<ServerConfig, 'browserScreen' | 'browserLocale' | 'browserTimezone'>,
): DeviceProfileParams {
  return {
    screen: { width: config.browserScreen.width, height: config.browserScreen.height },
    locale: config.browserLocale,
    timezoneId: config.browserTimezone,
    acceptLanguage: acceptLanguageForLocale(config.browserLocale),
  };
}
import { listSkills } from './skills.js';
import { writeSkillPackageFromNode } from './skill-package.js';
import { StepControlHub, type StepLocation } from './step-control.js';
import type { AgentEventRateLimits } from './routes.js';
import { createRunMaintenance, type RunMaintenance } from './run-maintenance.js';
import { createRunNodeVariantResolver } from './skill-evolve-runtime.js';
import { createStepEditInteractionResponder } from './step-fix-apply.js';
import {
  defaultSchedulerFactory,
  type SchedulerFactory,
  type SchedulerFactoryContext,
  type SchedulerRuntime,
} from './factories/scheduler.js';
import { defaultSandboxFactory, type SandboxFactory } from './factories/sandbox.js';
import { defaultBrowserFactory, type BrowserFactory } from './factories/browser.js';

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
  /** Postgres-backed Agent single-step edit task store (Issue #82). */
  stepEditTasks: SelfhostStepEditTaskStore;
  /** Postgres-backed, sequence-numbered step-edit event log (Issue #82 SSE). */
  stepEditEvents: SelfhostStepEditEventBus;
  /**
   * Issue #95 WP1: Postgres-backed standard interaction-card store. Optional only so hand-built
   * test deps that never exercise cards keep compiling; every card route/tool guards for absence.
   */
  interactionCards?: InteractionCardStore;
  /**
   * Issue #95 WP2 seam: the `scope='step_edit'` respond handler (apply the skill diff via the
   * gate chain + optional single-node rerun). WP1 only routes to it; WP2 implements and wires it
   * during integration. Absent → the respond route answers `step_edit_handler_unavailable`.
   */
  stepEditInteractionResponder?: StepEditInteractionResponder;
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
  /**
   * The provider/model catalogue (Issue #62): both frozen ports plus the credential seam.
   *
   * The agent chat and the auto-naming call resolve their model through this, so a model saved
   * in the settings centre is the one that runs — without a restart.
   */
  catalog?: SelfhostModelCatalog;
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
  /** Issue #57 proxy node/pool/rule/settings store (settings centre + egress relay). */
  proxy?: SelfhostProxyStore;
  /** Persisted "allow and remember" grants for local/private origins. */
  browserLocalAccessGrantStore?: SelfhostLocalAccessGrantStore;
  /** Browser session runtime. Absent only in unit tests that build deps by hand. */
  browserProvider?: SelfhostBrowserProvider;
  /** Zero-key Browser MCP gateway. Absent only in unit tests that build deps by hand. */
  browserGateway?: BrowserMcpGateway;
  /** Issue #89: MCP server store (config/credential pointers + reference counting). */
  mcpServerStore?: SelfhostMcpServerStore;
  /** Issue #89: cached MCP tool catalogue (L1/L2/L3 + refresh). */
  mcpCatalog?: SelfhostMcpCatalog;
  /** Issue #89: MCP execution adapter (stdio/streamable_http/sse + connection cache). */
  mcpExecution?: SelfhostMcpExecutionAdapter;
  /**
   * Issue #93: zero-key MCP runtime gateway behind `POST /api/mcp/gateway`. Authenticates a
   * job-scoped `slpx.*` token and exposes the constant four meta-tools. Absent only in
   * hand-built unit-test deps.
   */
  mcpGateway?: SelfhostMcpGateway;
  /**
   * Issue #89 R1: tunables for the pre-run MCP reachability probe (tests inject tiny values;
   * production takes the defaults 3s timeout / 20s cache TTL).
   */
  mcpPreflightProbeOptions?: {
    timeoutMs?: number;
    cacheTtlMs?: number;
    now?: () => number;
  };
  /** Issue #89: OAuth connection metadata store (tokens live in the vault). */
  mcpOAuthStore?: SelfhostMcpOAuthStore;
  /** Issue #89: OAuth 2.1 PKCE/DCR/refresh client used by the routes + runtime. */
  mcpOAuth?: McpOAuthClient;
  /** Scheduler runtime seam: route mount and lifecycle hooks live here, not in main.ts. */
  scheduler?: SchedulerRuntime;
  /** Legacy Inngest client, present only when the removed Inngest adapter is still injected. */
  inngest?: Inngest;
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

/**
 * Issue #95 WP2 seam: parameters handed to {@link StepEditInteractionResponder}.
 *
 * Both a normal answer AND the universal `{skip:true}` route through this seam for `scope='step_edit'`.
 * For an answer, WP1 has already validated it against the persisted card and CAS-claimed the card
 * (`pending → submitting`); the handler owns every side effect (gate chain, draft write, proposal
 * row, optional rerun) and MUST settle the card to a terminal status itself (`answered` for
 * `discuss`, `applied` for `apply_*`) via `deps.interactionCards`.
 *
 * For a skip, the handler MUST move the bound task out of `awaiting_input`/`ready` as appropriate
 * (方向卡→`stopped`, `skill_diff_confirm`→保持 `ready`) and release the single-active slot; WP1 then
 * sets the card `skipped`. A skip must NOT be settled silently by WP1 — otherwise the task is
 * stranded in `awaiting_input` and keeps occupying the node's single-active slot (review P1-1).
 */
export interface StepEditInteractionRespondParams {
  workspaceId: string;
  /** `'answer'` carries a validated answer; `'skip'` is the universal skip (no answer). */
  action: 'answer' | 'skip';
  cardId: string;
  /** The bound `step_edit_tasks.id` (null only if the row is malformed). */
  taskId: string | null;
  scope: 'step_edit';
  /** Present iff `action==='answer'`; already normalized/validated by the route. */
  answer?: InteractionAnswerV1;
  /** The card row as loaded (status `pending` or `submitting`). */
  card: InteractionCardRecord;
  nowMs: number;
}

/** The narrow outcome of a step-edit respond; the route reloads the card for the authoritative view. */
export interface StepEditInteractionRespondResult {
  status: 'answered' | 'applied' | 'skipped';
  result?: {
    revision?: number;
    proposalId?: string;
    runId?: string;
    rerunError?: { message: string };
    /** Issue #147 P1-4: #146 apply-linkage summary passthrough. */
    applySummary?: SkillVariantApplySummary;
  };
}

export type StepEditInteractionResponder = (
  params: StepEditInteractionRespondParams,
) => Promise<StepEditInteractionRespondResult>;

/**
 * Issue #95 WP1: wrap the raw `packages/db` interaction-card functions into the core
 * {@link InteractionCardStore} port. Clock reads are taken at call time; the CAS helpers pass
 * the caller's `nowMs` straight through so retries and tests stay deterministic.
 */
export function createInteractionCardStore(db: RepositoryDb): InteractionCardStore {
  return {
    createPending: (params) => createPendingInteractionCard(db, params, Date.now()),
    load: (workspaceId, id) => getInteractionCard(db, workspaceId, id),
    findLiveForConversation: (workspaceId, graphId, scope, conversationKey, nodeId) =>
      findLiveInteractionCardForConversation(db, workspaceId, graphId, scope, conversationKey, nodeId),
    list: (query) => listInteractionCards(db, query, Date.now()),
    claimForSubmit: (id, nowMs) => claimInteractionCardForSubmit(db, id, nowMs),
    settleAnswer: (id, patch, nowMs) => settleInteractionCardAnswer(db, id, patch, nowMs),
    markApplied: (id, patch, nowMs) => markInteractionCardApplied(db, id, patch, nowMs),
    skip: (id, nowMs) => skipInteractionCard(db, id, nowMs),
    revertToPending: (id, errorMessage, nowMs) =>
      revertInteractionCardToPending(db, id, errorMessage, nowMs),
    supersedePendingForConversation: (workspaceId, graphId, scope, conversationKey, nowMs) =>
      supersedePendingForConversation(db, workspaceId, graphId, scope, conversationKey, nowMs),
    expireCardsForTask: (taskId, nowMs) => expireCardsForTask(db, taskId, nowMs),
    prune: (nowMs) => pruneInteractionCards(db, nowMs),
  };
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
  1080, // in-container egress SOCKS5 entry (Issue #57 R4 P1-2)
];

type LocalPortConfig = Partial<
  Pick<ServerConfig, 'port' | 'databaseUrl' | 'egressRelayPort'> & {
    inngest?: { baseUrl?: string };
  }
>;

/**
 * Infrastructure ports that must never be reachable through the browser: the adapter's static
 * defaults, this deployment's own control-plane / Postgres / Inngest ports, the egress relay
 * port (Issue #57 R4 P1-2: a page must not re-originate its own CONNECTs against the relay),
 * and anything the operator appended via `SECONDLOOP_BROWSER_BLOCKED_LOCAL_PORTS`.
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
  if (
    typeof config?.egressRelayPort === 'number' &&
    Number.isInteger(config.egressRelayPort) &&
    config.egressRelayPort > 0 &&
    config.egressRelayPort <= 65535
  ) {
    ports.add(config.egressRelayPort);
  }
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
 * Linux interfaces a Docker container reaches the host through when `host.docker.internal`
 * does not exist (native Docker): the default bridge `docker0` or a user-defined `br-*` bridge.
 */
function isDockerBridgeInterface(name: string): boolean {
  return name === 'docker0' || name.startsWith('br-');
}

/**
 * Addresses the control-plane egress relay may listen on (Issue #57 M3a / R4 P1-1).
 *
 * Loopback only on macOS / Windows: OrbStack and Docker Desktop forward
 * `host.docker.internal` to host loopback, and a LAN or public NIC must never expose the
 * relay. On Linux the Docker bridge interface addresses are added too, because the container
 * reaches the host through the bridge gateway instead. Explicit addresses from
 * `SECONDLOOP_EGRESS_RELAY_BIND` are appended, while the wildcard `0.0.0.0` / `::` is always
 * refused. `hostInterfaceIps` stays a separate list for SSRF checks only.
 */
export function egressRelayBindAddresses(params: {
  platform?: NodeJS.Platform;
  interfaces?: ReturnType<typeof networkInterfaces>;
  extra?: readonly string[];
} = {}): string[] {
  const platform = params.platform ?? process.platform;
  const interfaces = params.interfaces ?? networkInterfaces();
  const addresses = new Set<string>(['127.0.0.1']);
  if (platform === 'linux') {
    for (const [name, entries] of Object.entries(interfaces)) {
      if (!isDockerBridgeInterface(name)) continue;
      for (const entry of entries ?? []) {
        if (entry.internal === true) continue;
        const family = String(entry.family);
        if (family !== 'IPv4' && family !== '4') continue;
        const address = entry.address.trim().toLowerCase();
        if (address === '' || isLoopbackAddress(address)) continue;
        addresses.add(address);
      }
    }
  }
  for (const raw of params.extra ?? []) {
    const address = raw.trim().toLowerCase();
    if (address === '') continue;
    if (address === '0.0.0.0' || address === '::' || address === '::0' || address === '*') {
      throw new Error(`SECONDLOOP_EGRESS_RELAY_BIND 不允许绑定通配地址 ${JSON.stringify(raw)}`);
    }
    addresses.add(address);
  }
  return [...addresses];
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

/** A resolved browser profile's display material for a login checkpoint. */
export interface CheckpointProfileInfo {
  startUrl?: string;
  displayName?: string;
}

/**
 * Build the kind-specific fields spread into a `checkpoint_waiting` payload (Issue #107 Wave 0).
 *
 * Pure so tests can drive the exact object the deps callback publishes: the `authWallEvidence`
 * field can ONLY be the sanitized object, and only for the `browser_login` / `challenge` kinds.
 * Every other kind never carries evidence, so an out-of-kind payload cannot smuggle one in.
 */
export function buildCheckpointKindFields(
  checkpoint: BrowserCheckpoint,
  options: { explicitProfileKey?: string; profile?: CheckpointProfileInfo | null } = {},
): Record<string, unknown> {
  const kindFields: Record<string, unknown> = {};
  if (checkpoint.checkpointKind === 'browser_login') {
    if (options.explicitProfileKey !== undefined && options.profile != null) {
      if (options.profile.startUrl !== undefined) kindFields['loginUrl'] = options.profile.startUrl;
      if (options.profile.displayName !== undefined) {
        kindFields['profileDisplayName'] = options.profile.displayName;
      }
    }
    if (checkpoint.hint !== undefined) kindFields['hint'] = checkpoint.hint;
    if (checkpoint.authWallEvidence !== undefined) {
      const evidence = sanitizeAuthWallEvidence(checkpoint.authWallEvidence);
      if (evidence !== undefined) kindFields['authWallEvidence'] = evidence;
    }
  } else if (checkpoint.checkpointKind === 'local_network_access') {
    kindFields['origin'] = checkpoint.origin;
    kindFields['host'] = checkpoint.host;
    kindFields['port'] = checkpoint.port;
    kindFields['protocol'] = checkpoint.protocol;
  } else if (checkpoint.checkpointKind === 'account_selection') {
    kindFields['candidates'] = checkpoint.candidates;
  } else if (checkpoint.checkpointKind === 'challenge') {
    kindFields['challengeKind'] = checkpoint.challengeKind;
    if (checkpoint.hint !== undefined) kindFields['hint'] = checkpoint.hint;
    if (checkpoint.vendor !== undefined) kindFields['vendor'] = checkpoint.vendor;
    if (checkpoint.confidence !== undefined) kindFields['confidence'] = checkpoint.confidence;
    if (checkpoint.frameUrl !== undefined) kindFields['frameUrl'] = checkpoint.frameUrl;
    if (checkpoint.authWallEvidence !== undefined) {
      const evidence = sanitizeAuthWallEvidence(checkpoint.authWallEvidence);
      if (evidence !== undefined) kindFields['authWallEvidence'] = evidence;
    }
  } else {
    kindFields['action'] = checkpoint.action;
    if (checkpoint.targetSite !== undefined) kindFields['targetSite'] = checkpoint.targetSite;
    if (checkpoint.intent !== undefined) kindFields['intent'] = checkpoint.intent;
    if (checkpoint.elementSummary !== undefined) {
      kindFields['elementSummary'] = checkpoint.elementSummary;
    }
  }
  return kindFields;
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

/** One live browser session a sticky-pool identity change has to reach. */
export interface ProxyIdentitySessionTarget {
  sessionId: string;
  workspaceId: string;
  runId: string;
  nodeId: string;
  attempt: number;
}

/**
 * Site domain a sticky-pool subject names, if any (Issue #57 M3b-2 wiring).
 *
 * `device.<domain>` (device trust) and `workspace:<id>:site:<domain>` (site fallback) both
 * name `<domain>`; an account key or the bare `workspace:<id>` fallback names none.
 */
export function proxyIdentitySiteDomain(subjectKey: string): string | undefined {
  const devicePrefix = 'device.';
  if (subjectKey.startsWith(devicePrefix)) {
    const domain = subjectKey.slice(devicePrefix.length).trim().toLowerCase();
    return domain === '' ? undefined : domain;
  }
  const site = /:site:([^:|]+)$/u.exec(subjectKey);
  if (site === null) return undefined;
  const domain = site[1]?.trim().toLowerCase() ?? '';
  return domain === '' ? undefined : domain;
}

/** Only the two profile calls the device-trust hooks need (lets a test supply a fake store). */
export type EgressDeviceTrustProfileStore = Pick<
  BrowserProfileStorePort,
  'getProfile' | 'markStatus'
>;

export interface EgressDeviceTrustHooksOptions {
  workspaceId: string;
  actorId: string;
  profileStore: EgressDeviceTrustProfileStore;
  now?: () => number;
}

export interface EgressDeviceTrustHooks {
  hasDeviceTrust(subjectKey: string): Promise<boolean>;
  invalidateDeviceTrust(subjectKey: string): Promise<void>;
}

/**
 * Device-trust lookup / invalidation for the egress pool resolver (Issue #57 M3b-2 wiring).
 *
 * Only `device.<domain>` subjects own a device-trust row in `browser_profiles`; an account key
 * or the workspace fallback returns false and is never written. Every store call is keyed by
 * `(workspaceId, actorId, profileKey)`, so one workspace can never read or expire another's row.
 */
export function createEgressDeviceTrustHooks(
  options: EgressDeviceTrustHooksOptions,
): EgressDeviceTrustHooks {
  const now = options.now ?? Date.now;
  const deviceTrustDomain = (subjectKey: string): string | undefined => {
    const prefix = 'device.';
    if (!subjectKey.startsWith(prefix)) return undefined;
    const domain = subjectKey.slice(prefix.length).trim();
    return domain === '' ? undefined : domain;
  };
  return {
    async hasDeviceTrust(subjectKey: string): Promise<boolean> {
      if (deviceTrustDomain(subjectKey) === undefined) return false;
      const profile = await options.profileStore.getProfile(
        options.workspaceId,
        options.actorId,
        subjectKey,
      );
      if (profile === null || profile.status !== 'active') return false;
      if (profile.expiresAt !== undefined) {
        const expiresMs = Date.parse(profile.expiresAt);
        if (Number.isFinite(expiresMs) && expiresMs <= now()) return false;
      }
      return true;
    },
    async invalidateDeviceTrust(subjectKey: string): Promise<void> {
      if (deviceTrustDomain(subjectKey) === undefined) return;
      // `expired` is the closed status enum's stale marker (the schema has no `stale` status).
      // The encrypted blob stays for the TTL sweep, while the next navigation stops treating
      // this device as trusted on the new exit IP.
      await options.profileStore.markStatus(
        options.workspaceId,
        options.actorId,
        subjectKey,
        'expired',
      );
    },
  };
}

export interface ProxyIdentityChangeNotifierOptions {
  workspaceId: string;
  publish: EventBusPort['publish'];
  listLiveSessions: () => ProxyIdentitySessionTarget[];
  currentUrl: (sessionId: string) => Promise<string>;
  markChallengeWatch: (sessionId: string) => void;
  warn?: (message: string) => void;
}

/**
 * Build the pool resolver's `onIdentityChanged` callback (Issue #57 M3b-2 wiring).
 *
 * Marks the affected live browser session(s) for aggressive challenge watch and publishes one
 * redacted `proxy_identity_changed` run event per affected run. The payload carries ids, the
 * sticky subject and the reason only — never a credential, a vault pointer or the sticky key.
 */
export function createProxyIdentityChangeNotifier(
  options: ProxyIdentityChangeNotifierOptions,
): (event: ProxyIdentityChangedEvent) => Promise<void> {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  return async (event) => {
    const liveSessions = options
      .listLiveSessions()
      .filter((session) => session.workspaceId === options.workspaceId);
    if (liveSessions.length === 0) {
      warn('[egress-pool] 出口节点已切换，但当前没有活动的浏览器会话可通知');
      return;
    }
    const siteDomain = proxyIdentitySiteDomain(event.subjectKey);
    let targets = liveSessions;
    if (siteDomain !== undefined) {
      const matched: ProxyIdentitySessionTarget[] = [];
      for (const session of liveSessions) {
        const url = await options.currentUrl(session.sessionId).catch(() => '');
        let host = '';
        try {
          host = url === '' ? '' : new URL(url).hostname;
        } catch {
          host = '';
        }
        if (host !== '' && registrableDomain(host) === siteDomain) matched.push(session);
      }
      // A session that has not navigated yet (about:blank) or a workspace-default pool has no
      // URL to match against; switching the exit IP affects those sessions too, so keep every
      // live session of this workspace rather than dropping the notification.
      if (matched.length > 0) targets = matched;
    }
    for (const session of targets) {
      options.markChallengeWatch(session.sessionId);
      await options.publish(session.runId, {
        runId: session.runId,
        nodeId: session.nodeId,
        attempt: session.attempt,
        seq: 0,
        ts: Date.now(),
        kind: 'proxy_identity_changed',
        payload: {
          sessionId: session.sessionId,
          ...(siteDomain === undefined ? {} : { siteDomain }),
          poolId: event.poolId,
          fromNodeId: event.fromNodeId,
          toNodeId: event.toNodeId,
          subjectKey: event.subjectKey,
          reason: event.reason,
        },
      } as CanvasStreamEvent);
    }
  };
}

/**
 * Shape the `browser_session_started` event (Issue #23 WP3 / Issue #158): the envelope and
 * payload both carry `itemKey` so item-fanout runs and replay can attribute the session.
 */
export function browserSessionStartedEvent(info: {
  runId: string;
  nodeId: string;
  attempt: number;
  itemKey?: string;
  browserSessionId: string;
  currentUrl?: string;
}): CanvasStreamEvent {
  return {
    runId: info.runId,
    nodeId: info.nodeId,
    attempt: info.attempt,
    ...(info.itemKey === undefined ? {} : { itemKey: info.itemKey }),
    seq: 0,
    ts: Date.now(),
    kind: 'browser_session_started',
    payload: {
      browserSessionId: info.browserSessionId,
      ...(info.itemKey === undefined ? {} : { itemKey: info.itemKey }),
      ...(info.currentUrl === undefined ? {} : { currentUrl: info.currentUrl }),
    },
  } as CanvasStreamEvent;
}

export interface DependencyFactories {
  scheduler?: SchedulerFactory;
  sandbox?: SandboxFactory;
  browser?: BrowserFactory;
}

export async function createDependencies(
  config: ServerConfig,
  factories: DependencyFactories = {},
): Promise<Dependencies> {
  await mkdir(config.workdirRoot, { recursive: true });
  await mkdir(config.storageRoot, { recursive: true });

  const database = await createDatabaseRuntime(
    config.databaseUrl,
    config.desktop?.migrationsDir === undefined
      ? {}
      : { migrationsDir: config.desktop.migrationsDir },
  );
  const cleanups: Array<{ name: string; cleanup: () => Promise<void> | void }> = [];
  const registerCleanup = (name: string, cleanup: () => Promise<void> | void): void => {
    cleanups.push({ name, cleanup });
  };
  const runCleanups = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (const entry of [...cleanups].reverse()) {
      try {
        await entry.cleanup();
      } catch (error) {
        errors.push(
          new Error(
            `dependency cleanup failed for ${entry.name}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          ),
        );
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `dependency cleanup failed (${errors.length} resource(s))`);
    }
  };
  let closePromise: Promise<void> | undefined;
  registerCleanup('database', () => database.close());

  try {
    if (config.desktop?.autoMigrate === true) {
      await database.migrate();
    }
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
  const stepEditEvents = createSelfhostStepEditEventBus({ db });
  const stepEditTasks = createSelfhostStepEditTaskStore({ db });
  const interactionCards = createInteractionCardStore(db);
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
  let pausedMsByRun: (
    runId: string,
    nodeId: string,
    attempt: number,
    itemKey?: string,
  ) => number = () => 0;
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
    pausedMsByRun(claims.runId, claims.nodeId, claims.attempt, claims.itemKey);

  // Issue #62: the catalogue owns the credential ciphertext and the runtime resolution. The
  // gateway only knows the transport and the frozen ports, so a key saved in the dialog is live
  // on the next call with no restart and no second credential path.
  // One transport instance serves both the catalogue's probes and the gateway's calls; the
  // strip-retry latches live in the module anyway, but sharing it keeps the injected fetch (tests)
  // and the retry policy identical across every path.
  const modelTransport = createModelTransport();
  const catalog = createSelfhostModelCatalog({
    db,
    workspaceId: config.workspaceId,
    signingSecret: config.signingSecret,
    transport: modelTransport,
    env: {
      baseUrl: config.llm.baseUrl,
      apiKey: config.llm.apiKey,
      model: config.llm.defaultModel,
      imageModel: config.imageModel,
    },
  });
  // Issue #112 L3b: the visual adjudicator reuses the shared model transport and the default
  // LLM role (no new ProviderRole). The gateway gates kind/capability/budget.
  // Residual limitation (P1-7): browser MCP tokens carry no per-step model ref and executors.ts
  // is out of scope for this change, so a step-level override cannot be observed here; the
  // adjudicator resolves `default:llm`, and returns `unsupported` without calling the model when
  // that model declares `capabilities.vision === 'false'`.
  const authWallAdjudicator = createAuthWallAdjudicator({
    transport: modelTransport,
    resolveModel: async () => {
      const target = await catalog.resolve('default:llm').catch(() => null);
      if (target === null) return null;
      const secret =
        (await catalog.resolveSecret('default:llm').catch(() => null)) ??
        (await catalog.resolveSecret(target.modelId).catch(() => null));
      if (secret === null) return null;
      return { target, secret };
    },
  });

  const llmGateway = createSelfhostLlmGateway({
    llm: {
      ...config.llm,
      imageModel: config.imageModel,
    },
    resolution: catalog,
    resolveSecret: (ref) => catalog.resolveSecret(ref),
    transport: modelTransport,
    signingSecret: config.signingSecret,
    // Fallback ceiling only used when no active-job authority is wired in unit tests; in
    // production `isJobActive` decides every request (Issue #30).
    proxyTokenTtlSec: config.proxyTokenTtlSec,
    // Grace the token expiry by the job's accumulated human-pause time.
    pausedGraceMs: resolvePausedGraceMs,
    isJobActive,
  });

  const sandbox = (factories.sandbox ?? defaultSandboxFactory)({
    config,
    storage,
    resolveArtifactDownloadUrl: async (artifact) =>
      storage.getDownloadUrl(artifact.storageUri.slice('sl://local/'.length)),
  });
  registerCleanup('sandbox', () => sandbox.cleanup());
  pausedMsByRun = (runId, nodeId, attempt, itemKey) =>
    sandbox.pausedMsByRun(runId, nodeId, attempt, itemKey);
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
  // Issue #57 M4a/M3: proxy node credentials live in the shared vault (`vault_id` pointers
  // only) and are decrypted in memory here, never handed to a container or logged.
  const proxyCredentialVault = createProxyCredentialVault({
    vault: secretVault,
  });
  // Issue #57 M3b-2: optional non-GPL sidecars (xray / hysteria) for vless/vmess/ss2022/
  // hysteria2. Nothing is bundled in the repo or image: the operator may point at their own
  // binary (`config.egressTunnelBin*`) or let the SHA-256-pinned downloader fetch it on first
  // use. Only reachable when a step actually selects such a node.
  const egressTunnelManager = createEgressTunnelManager({
    binDir: config.egressTunnelDir,
    env: {
      SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY: config.egressTunnelBinXray,
      SECONDLOOP_EGRESS_TUNNEL_BIN_HYSTERIA: config.egressTunnelBinHysteria,
    },
    downloadFile: createTunnelDownloader((input, init) => globalThis.fetch(input, init)),
  });
  registerCleanup('egressTunnelManager', () => egressTunnelManager.dispose());
  // Issue #57 M3b-2 wiring: only `device.<domain>` subjects own device-trust rows, and every
  // profile call is scoped by `(workspaceId, actorId, profileKey)`.
  const deviceTrust = createEgressDeviceTrustHooks({
    workspaceId: config.workspaceId,
    actorId: config.actorId,
    profileStore: browserProfileStore,
  });
  // Sticky pool resolution + health/cooldown state (in-process; no background poller). The
  // callbacks below are the only links back into the browser session / run event stream.
  const egressPool = createEgressPoolResolver({
    workspaceId: config.workspaceId,
    rootSecret: config.signingSecret,
    db,
    hasDeviceTrust: deviceTrust.hasDeviceTrust,
    invalidateDeviceTrust: deviceTrust.invalidateDeviceTrust,
    onIdentityChanged: createProxyIdentityChangeNotifier({
      workspaceId: config.workspaceId,
      publish: (runId, event) => eventBus.publish(runId, event),
      listLiveSessions: () => browserGatewayRef?.listSessions() ?? [],
      currentUrl: (sessionId) => browserProvider.currentUrl(sessionId),
      markChallengeWatch: (sessionId) => {
        browserGatewayRef?.markChallengeWatch(sessionId, 'aggressive');
      },
    }),
  });
  /** Resolve one proxy node row (workspace-scoped, enabled only) to its dial config. */
  const resolveProxyNode = async (nodeId: string) => {
    const rows = await db
      .select({
        protocol: proxyNodes.protocol,
        host: proxyNodes.host,
        port: proxyNodes.port,
        remoteDns: proxyNodes.remoteDns,
        vaultId: proxyNodes.vaultId,
      })
      .from(proxyNodes)
      .where(
        and(
          eq(proxyNodes.workspaceId, config.workspaceId),
          eq(proxyNodes.id, nodeId),
          eq(proxyNodes.enabled, true),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (row === undefined) return null;
    const credential =
      row.vaultId === null
        ? null
        : await proxyCredentialVault.read(config.workspaceId, row.vaultId);
    // `remoteDns` travels with the node so a dialer can classify the SSRF tier per dial
    // (Issue #57 R4 P1-8); it is a boolean transparency flag, never a credential.
    return {
      protocol: row.protocol,
      host: row.host,
      port: row.port,
      remoteDns: row.remoteDns,
      credential,
    };
  };
  // Issue #57 M3a: the one protocol-dial seam. Every node/pool dial and every "测速" probe
  // below goes through this single implementation (native six + optional sidecars above).
  const egressDialer = createSelfhostEgressDialer({
    resolveNode: resolveProxyNode,
    resolvePool: (params) => egressPool.resolvePool(params),
    reportDialOutcome: (params) => egressPool.reportDialOutcome(params),
    tunnelManager: egressTunnelManager,
  });
  const proxy = createSelfhostProxyStore({
    db,
    workspaceId: config.workspaceId,
    vault: secretVault,
    // Issue #57 UX R1 P1-3: a new workspace starts at the deployment's intended desktop mode.
    defaultHeadfulModeAck: config.browserMode === 'headful',
    // Issue #158: NULL persisted value follows the validated deployment/env ceiling.
    defaultBrowserMaxConcurrency: config.browserMaxConcurrency,
    // The store's narrow `ProbeDialer` port is adapted field-for-field onto `EgressDialer.testNode`
    // so "测速" and a real CONNECT share one dial path.
    dialer: {
      probe: (request) => {
        // M4a's store types the decrypted material as `credential: ProxyNodeCredential | null`;
        // this seam omits it instead, so normalize rather than widening the dialer's request.
        const { credential, ...rest } = request;
        return egressDialer.testNode({
          ...rest,
          ...(credential === null ? {} : { credential }),
        });
      },
    },
  });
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
  // --- Issue #89 MCP: server store, OAuth store/client, execution adapter and tool catalogue ---
  // The connection adapter reuses the shared vault for credential pointers and the environment
  // store for `{{env:KEY}}` resolution; OAuth tokens are refreshed through the same vault.
  const mcpServerStore = createSelfhostMcpServerStore({ db });
  const mcpOAuthStore = createSelfhostMcpOAuthStore({ db, vault: secretVault });
  const mcpOAuth = createMcpOAuthClient({
    vault: secretVault,
    store: mcpOAuthStore,
    blockedPorts: blockedLocalPorts,
  });
  const mcpExecution = createSelfhostMcpExecutionAdapter({
    store: mcpServerStore,
    vault: secretVault,
    environment,
    resolveAuthorizationHeader: (server) => mcpOAuth.resolveAuthorizationHeader(server),
    onUnauthorized: (server) => mcpOAuth.markNeedsAuth(server),
    blockedPorts: blockedLocalPorts,
  });
  registerCleanup('mcpExecution', () => mcpExecution.close());
  const mcpCatalog = createSelfhostMcpCatalog({
    db,
    store: mcpServerStore,
    execution: mcpExecution,
  });
  // Issue #93: the zero-key MCP runtime gateway. It shares the browser gateway's HMAC base but
  // signs under the independent `mcp-gateway` purpose subkey, so a browser/proxy token never
  // reaches it. `isJobActive` keeps an active job's token live past the TTL and revokes a
  // finished one immediately, matching the browser gateway.
  const mcpGateway = createSelfhostMcpGateway({
    signingSecret: config.signingSecret,
    port: createSelfhostMcpGatewayPort({ catalog: mcpCatalog, execution: mcpExecution }),
    isJobActive,
    // The gateway only inline-truncates oversized results; it never receives a saveOutput
    // saver, so no host path is written into or exposed to the sandbox (Issue #93 P0-4).
    onToolEvent: async (event) => {
      // Redacted single-line telemetry only; a listener failure never changes a tool result.
      try {
        await eventBus.publish(event.runId, {
          runId: event.runId,
          nodeId: event.nodeId,
          attempt: event.attempt,
          ...(event.itemKey === undefined ? {} : { itemKey: event.itemKey }),
          seq: 0,
          ts: Date.now(),
          kind: event.phase === 'start' ? 'mcp_tool_started' : 'mcp_tool_finished',
          payload: {
            toolCallId: event.toolCallId,
            serverName: event.serverName,
            toolName: event.toolName,
            ...(event.readOnlyHint === undefined ? {} : { readOnlyHint: event.readOnlyHint }),
            inputSummary: event.inputSummary,
            ...(event.outputSummary === undefined ? {} : { outputSummary: event.outputSummary }),
            ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
            ...(event.isError === undefined ? {} : { isError: event.isError }),
            ...(event.errorMessage === undefined ? {} : { errorMessage: event.errorMessage }),
          },
        });
      } catch (error) {
        // Observability must never break the tool call it observes.
        console.error('[mcp] failed to publish tool event', error);
      }
      console.log(
        `[mcp] ${event.serverName === '' ? event.toolName : event.serverName} · ${event.toolName} ${event.phase === 'start' ? '开始' : event.isError === true ? '失败' : '成功'}${event.durationMs === undefined ? '' : ` ${String(Math.round(event.durationMs))}ms`}`,
      );
    },
  });
  // Issue #57 M3a: the single egress decision point for proxied browser sessions.
  //
  // Bound to loopback, plus only the Linux Docker bridge addresses native containers reach
  // the host through — never `0.0.0.0` and never a LAN/public NIC (Issue #57 R4 P1-1).
  // `hostInterfaceIps` above stays an SSRF-only list and is never reused as a bind list.
  const egressRelayBind = egressRelayBindAddresses({
    interfaces: networkInterfaces(),
    ...(config.egressRelayBind === undefined ? {} : { extra: config.egressRelayBind }),
  });
  const egressRelay = createEgressRelay({
    port: config.egressRelayPort,
    bindAddresses: egressRelayBind,
    // Issue #57 R4 P0-1: the real protocol dialer must be injected here; without it every
    // node / pool CONNECT fell back to the unimplemented stub and no proxy could dial.
    dialer: egressDialer,
    // Issue #57 R4 P0-2: the relay applies the same lexical SSRF gate as the page guard
    // (infrastructure ports, host NICs, metadata/internal names) to every CONNECT target.
    blockedPorts: blockedLocalPorts,
    hostInterfaceIps,
    onEvent: (event) => {
      // Never a URL body or a credential: host + port + decision + source/tier/remoteDns only.
      console.log(formatEgressEventLine(event));
    },
  });
  registerCleanup('egressRelay', () => egressRelay.close());
  // Issue #158: boot from the workspace's persisted browser ceiling when present, falling back
  // to the deployment env/default on any read failure — a DB hiccup must never block startup.
  let initialBrowserMaxConcurrency = config.browserMaxConcurrency;
  try {
    const settings = await proxy.getGlobalSettings(config.workspaceId);
    const effective = settings.effectiveBrowserMaxConcurrency ?? settings.browserMaxConcurrency;
    if (
      typeof effective === 'number' &&
      Number.isInteger(effective) &&
      effective >= 1 &&
      effective <= 8
    ) {
      initialBrowserMaxConcurrency = effective;
    }
  } catch (error) {
    console.warn(
      '[browser] failed to read browser_max_concurrency; using deployment default',
      error instanceof Error ? error.message : error,
    );
  }
  const publishBrowserQueueEvent = async (
    kind: 'browser_queue_waiting' | 'browser_queue_acquired' | 'browser_queue_abandoned',
    info: {
      runId: string;
      nodeId: string;
      attempt: number;
      itemKey?: string;
      waitingAhead?: number;
    },
  ): Promise<void> => {
    try {
      await eventBus.publish(info.runId, {
        runId: info.runId,
        nodeId: info.nodeId,
        attempt: info.attempt,
        ...(info.itemKey === undefined ? {} : { itemKey: info.itemKey }),
        ...(info.waitingAhead === undefined ? {} : { waitingAhead: info.waitingAhead }),
        seq: 0,
        ts: Date.now(),
        kind,
        // Double-write itemKey + waitingAhead at the top level and inside payload: the event
        // bus replays the envelope `itemKey` but not top-level `waitingAhead` (Issue #158).
        payload: {
          ...(info.itemKey === undefined ? {} : { itemKey: info.itemKey }),
          ...(info.waitingAhead === undefined ? {} : { waitingAhead: info.waitingAhead }),
        },
      });
    } catch (error) {
      // Observability must never break session creation/queueing.
      console.error(`[browser] failed to publish ${kind}`, error);
    }
  };
  const browserProviderOptions: SelfhostBrowserProviderOptions = {
    docker: createDockerEngine({ socketPath: config.dockerSocketPath }),
    image: config.browserImage,
    // Issue #57 M2 + UX R1 P1-3: resolve per new session from the workspace setting
    // (`headfulModeAck`), falling back to SECONDLOOP_BROWSER_MODE when the read fails. The
    // provider writes the result to the container's BROWSER_MODE env; no process cache, so a
    // switch applies to the next session immediately.
    browserMode: () => resolveNewSessionBrowserMode(proxy, config),
    // Issue #57 M6B: the one default device profile. Callers may still override any field per
    // session (the provider shallow-merges, caller wins), but no caller has to remember it.
    deviceProfile: resolveDefaultDeviceProfile(config),
    signingSecret: config.signingSecret,
    maxConcurrency: initialBrowserMaxConcurrency,
    onSessionQueued: (info) => publishBrowserQueueEvent('browser_queue_waiting', info),
    onSessionAcquired: (info) => publishBrowserQueueEvent('browser_queue_acquired', info),
    onSessionAbandoned: (info) => publishBrowserQueueEvent('browser_queue_abandoned', info),
    // Issue #183: publish desktop window lifecycle changes on the run-scoped SSE (skipped for a
    // settings-page session with no run). Minimal, sanitized payload — never cookies/storage/CDP.
    onWindowStateChanged: async (info) => {
      try {
        const location = await runLocationForSession(info.sessionId);
        if (location === null) return;
        await eventBus.publish(location.runId, {
          runId: location.runId,
          nodeId: location.nodeId,
          attempt: location.attempt,
          seq: 0,
          ts: Date.now(),
          kind: 'browser_window_state',
          payload: {
            sessionId: info.sessionId,
            state: info.state,
            available: info.available,
            visible: info.visible,
            ...(info.platform === undefined ? {} : { platform: info.platform }),
            ...(info.reason === undefined ? {} : { reason: info.reason }),
            ...(info.frameStalled === undefined ? {} : { frameStalled: info.frameStalled }),
            ...(info.stalledSinceMs === undefined ? {} : { stalledSinceMs: info.stalledSinceMs }),
          },
        });
      } catch (error) {
        console.error('[browser] failed to publish browser_window_state', error);
      }
    },
    // Issue #183 护栏 4: an OS close/crash releases the session; resolve any hanging human wait.
    onUnexpectedSessionClose: (sessionId, reason) => {
      browserGateway?.abortSessionInterruptions(sessionId, reason);
    },
    // Issue #183 R2 02 / N1: a local session's automatic reopen snapshot ALWAYS lives under the
    // session-private `__session_tmp__:<sessionId>` key, never a bound explicit profile. Routing it
    // there (instead of `saveEncryptedState` on the explicit key) stops a navigation/pause/
    // hand-back/disconnect snapshot from resurrecting a revoked account or rewriting its
    // status/TTL/lastVerifiedAt — explicit accounts are only updated by the authorised
    // complete-login/verify save paths.
    saveLocalSessionSnapshot: async ({ workspaceId, ownerActorId, sessionId, state, expiresAt, expectedGeneration }) => {
      await browserProfileStore.saveSessionSnapshot({
        workspaceId,
        ownerActorId,
        sessionId,
        state,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
      });
    },
    loadLocalSessionSnapshot: async ({ workspaceId, ownerActorId, sessionId }) => {
      // Prefer this session's private snapshot (kept across a disconnect/OS close); when there is
      // none, return null so the normal explicit-profile initialisation still runs.
      return await browserProfileStore
        .loadSessionSnapshot({ workspaceId, ownerActorId, sessionId })
        .catch(() => null);
    },
    deleteLocalSessionSnapshot: async ({ workspaceId, ownerActorId, sessionId }) => {
      await browserProfileStore
        .deleteSessionSnapshot({ workspaceId, ownerActorId, sessionId })
        .catch(() => undefined);
    },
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
    // Issue #57 M3a: a proxied session's container gets the SOCKS5 entry and is registered on
    // the relay with its frozen policy plus the workspace's site rules, so routing stays
    // per-hostname without a PAC file or a Chromium restart.
    egressRelay: {
      relay: egressRelay,
      port: config.egressRelayPort,
      // Issue #57 R4 P1-8 (fail-closed): a failed rules read must abort session creation —
      // swallowing it to `[]` would silently run the step direct and leak the host's egress IP.
      rules: async (workspaceId) => {
        try {
          const rules = await proxy.listRules(workspaceId);
          // Issue #57 R6 follow-up: annotate each rule with whether its route resolves DNS at
          // the proxy, so the relay can stamp `remoteDns`/`tier` from the route a CONNECT hits.
          // Fail-closed: a node/pool read error propagates and aborts session creation.
          return await Promise.all(
            rules.map(async (rule) => ({
              ...rule,
              remoteDns: await resolveTargetRemoteDns(
                proxy,
                workspaceId,
                rule.targetKind,
                rule.targetId,
              ),
            })),
          );
        } catch (error) {
          throw new Error(
            `读取站点代理规则失败，已按 fail-closed 中止浏览器会话创建：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    },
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
  };
  const browserProvider = (factories.browser ?? defaultBrowserFactory)({
    config,
    db,
    options: browserProviderOptions,
  });
  registerCleanup('browserProvider', () => browserProvider.dispose());
  // Reap browser containers a previous crash left behind (they carry the browser-session
  // label). Best effort: a missing image or an unreachable daemon must not block boot.
  await browserProvider.reapOrphans().catch(() => 0);
  // Issue #183 R2 N3: physically drop any `__session_tmp__:` snapshot a previous run left past
  // its TTL (they are internal reopen state, never user accounts). Best effort on boot.
  await browserProfileStore
    .purgeExpiredSessionSnapshots({ workspaceId: config.workspaceId })
    .catch(() => 0);
  const browserAccount = createSelfhostBrowserAccountStore({
    db,
    workspaceId: config.workspaceId,
    ownerActorId: config.actorId,
    profileStore: browserProfileStore,
    provider: browserProvider,
    audit,
  });
  // Issue #26: seed the gateway's vision fallback from the resolved default llm's verdict. Per-step
  // tokens carry the freshly resolved value from `startSandboxStep`, and a settings save
  // refreshes this fallback through `setSupportsVision`. Read from the model catalogue (Issue #62
  // P1-4), the same source the settings centre writes.
  const bootSupportsVision = await catalog
    .resolve('default:llm')
    .then((target) => target?.capabilities.vision ?? 'unknown')
    .catch(() => 'unknown' as const);
  /**
   * The run a live browser session belongs to, for gateway callbacks that only carry a session id
   * (Issue #57 M5 challenge telemetry). `browser_sessions.run_id` is null for a settings-page
   * pre-login session, which has no run to publish a canvas event into.
   */
  async function runLocationForSession(
    sessionId: string,
  ): Promise<{ runId: string; nodeId: string; attempt: number } | null> {
    const rows = await db
      .select({
        runId: browserSessions.runId,
        nodeId: browserSessions.nodeId,
        attempt: browserSessions.attempt,
      })
      .from(browserSessions)
      .where(and(eq(browserSessions.id, sessionId), eq(browserSessions.workspaceId, config.workspaceId)))
      .limit(1);
    const row = rows[0];
    if (row?.runId === null || row?.runId === undefined) return null;
    if (row.nodeId === null || row.nodeId === undefined) return null;
    return { runId: row.runId, nodeId: row.nodeId, attempt: row.attempt ?? 1 };
  }

  // `isJobActive` is the cross-package renewal option (Issue #30) declared by the gateway.
  const browserGatewayOptions: BrowserMcpGatewayOptions = {
    // Issue #57 M5: the freshness bound on a remembered site trust, from the deployment config.
    deviceTrustTtlMs: config.browserDeviceTrustTtlSec * 1000,
    provider: browserProvider,
    signingSecret: config.signingSecret,
    supportsVision: bootSupportsVision,
    profileStore: browserProfileStore,
    // Issue #111: persist the sanitised auth-wall evidence to `browser_sessions.auth_wall_evidence`
    // at the park/dismiss node, via the provider's column writer. Business write only; it does
    // not touch the T0 `onCheckpointWaiting` projection below.
    persistAuthWallEvidence: (sessionId, evidence) =>
      browserProvider.persistAuthWallEvidence(sessionId, evidence),
    // Issue #112 P2-6: clear the shared adjudicator's per-session state when the container ends.
    clearAuthWallAdjudicatorSession: (sessionId) => authWallAdjudicator.clearSession(sessionId),
    // Issue #112 L3b: on-demand visual review of high-ambiguity edge candidates only; failures
    // and unsupported models degrade to rules without throwing.
    adjudicateAuthWall: (request) => authWallAdjudicator.adjudicate(request),
    // Issue #52 A-3: persist key screenshots (login wall / final / failure) to the object
    // store so the node drawer can show what the step saw. Without it, capture is a no-op.
    storage,
    // Issue #47 3A: hand the gateway the named-account facade so an unbound browser step on a
    // multi-account site parks an `account_selection` checkpoint instead of silently picking
    // the latest account. Without this the fail-closed runtime gate can never fire.
    browserAccount,
    // Grace the browser MCP token expiry by the job's accumulated human-pause time, so a
    // long takeover does not turn the first post-resume tool call into a 401 storm.
    pausedGraceMs: (claims) =>
      pausedMsByRun(claims.runId, claims.nodeId, claims.attempt, claims.itemKey),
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
          sandbox.resumeJobClockByRun(
            context.runId,
            context.nodeId,
            context.attempt,
            context.itemKey,
          );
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
        sandbox.resumeJobClockByRun(
          checkpoint.runId,
          checkpoint.nodeId,
          checkpoint.attempt,
          checkpoint.itemKey,
        );
      } else {
        sandbox.pauseJobClockByRun(
          checkpoint.runId,
          checkpoint.nodeId,
          checkpoint.attempt,
          checkpoint.itemKey,
        );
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

        // Only a browser_login checkpoint consults the profile store, and only for an explicit
        // profile binding — exactly the pre-refactor guard, so no extra DB query is issued for
        // any other checkpoint kind.
        let resolvedProfile: CheckpointProfileInfo | null = null;
        if (checkpoint.checkpointKind === 'browser_login' && explicitProfileKey !== undefined) {
          resolvedProfile = await browserProfileStore
            .getProfile(config.workspaceId, config.actorId, explicitProfileKey)
            .catch(() => null);
        }
        // Issue #107 Wave 0: the sanitized-evidence transport lives in one pure helper so the
        // published event payload and its test drive exactly the same object.
        const kindFields = buildCheckpointKindFields(checkpoint, {
          ...(explicitProfileKey === undefined ? {} : { explicitProfileKey }),
          profile: resolvedProfile,
        });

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
        await eventBus.publish(info.runId, browserSessionStartedEvent(info));
      } catch (error) {
        // Observability must never break the step that just got its browser.
        console.error('[browser] failed to publish browser_session_started', error);
      }
    },
    // Issue #57 M5: challenge telemetry. The amber "安全验证接管" bar is driven by
    // `challenge_detected`; the resolution event records how the pause ended (and whether the
    // device trust was saved) so the run log can show it after the fact.
    onChallengeDetected: async (payload) => {
      const location = await runLocationForSession(payload.sessionId).catch(() => null);
      if (location === null) return;
      try {
        await eventBus.publish(location.runId, {
          ...location,
          seq: 0,
          ts: Date.now(),
          kind: 'challenge_detected',
          payload: { ...payload },
        });
      } catch (error) {
        // Observability must never break the pause it describes.
        console.error('[browser] failed to publish challenge_detected', error);
      }
    },
    onChallengeResolution: async (payload) => {
      const location = await runLocationForSession(payload.sessionId).catch(() => null);
      if (location === null) return;
      try {
        await eventBus.publish(location.runId, {
          ...location,
          seq: 0,
          ts: Date.now(),
          kind: 'challenge_resolution',
          payload: { ...payload },
        });
      } catch (error) {
        console.error('[browser] failed to publish challenge_resolution', error);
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
  browserGatewayOptions.crashFailThreshold = resolveBrowserCrashFailThreshold(
    process.env['SECONDLOOP_BROWSER_CRASH_FAIL_THRESHOLD'],
  );
  const browserGateway = createBrowserMcpGateway(browserGatewayOptions);
  browserGatewayRef = browserGateway;
  registerCleanup('browserGateway', () => browserGateway.cleanup());

  // --- Step-internal control hub (Issue #23 WP2) ---
  // Publishes the `stalled` checkpoint lifecycle and drives pause/resume/stop of the live
  // job. Kept in memory for the same reason steering is: a command aimed at a container that
  // no longer exists has nobody to reach.
  stepControlRef = new StepControlHub({
    pauseClock: (location) => {
      sandbox.pauseJobClockByRun(
        location.runId,
        location.nodeId,
        location.attempt,
        location.itemKey,
      );
    },
    resumeClock: (location) => {
      sandbox.resumeJobClockByRun(
        location.runId,
        location.nodeId,
        location.attempt,
        location.itemKey,
      );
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
      // Issue #93 P0-5: a stopped/timed-out step releases only its own stdio children.
      if (typeof mcpExecution.closeStdioForJob === 'function') {
        await mcpExecution
          .closeStdioForJob({
            runId: location.runId,
            nodeId: location.nodeId,
            ...(itemKey === undefined ? {} : { itemKey }),
          })
          .catch(() => undefined);
      }
    },
    listBrowserSessions: () => browserGateway.listSessions(),
    setBrowserSessionStatus: async (sessionId, status) => {
      await browserProvider.setSessionStatus(sessionId, status).catch(() => undefined);
    },
  });
  const stepControl = stepControlRef;
  registerCleanup('stepControl', () => {
    stepControl.dispose();
  });

  const schedulerCleanupRun = async (context: {
    functionId?: string;
    runId: string;
    triggerEvent?: { name?: string; data?: unknown };
  }): Promise<void> => {
    // Background functions (skill evolution, trial deadline) also carry the main business
    // runId in their event. Only the run orchestrator owns that run's secrets/stdio.
    if (
      context.functionId !== 'secondloop-run' &&
      context.triggerEvent?.name !== RUN_REQUESTED_EVENT
    ) {
      return;
    }
    const payload = context.triggerEvent?.data;
    const businessRunId =
      payload !== null &&
      typeof payload === 'object' &&
      typeof (payload as Record<string, unknown>)['runId'] === 'string' &&
      (payload as Record<string, unknown>)['runId'] !== ''
        ? ((payload as Record<string, unknown>)['runId'] as string)
        : context.runId;
    // Cancellation always invokes onTerminalCleanup after onCancel, so registering this only
    // as the terminal hook releases the run once without retaining historical business ids.
    await mcpExecution?.closeStdioForRun?.(businessRunId).catch(() => undefined);
    clearRunSecrets(businessRunId);
  };
  const schedulerOnRecoverStuckState = async (): Promise<void> => {
    await db
      .update(skillEvolutionAbsorbPool)
      .set({ status: 'pending', updatedAt: new Date() })
      .where(eq(skillEvolutionAbsorbPool.status, 'absorbing'));
  };
  const schedulerScrubError = (message: string): string => scrubAnyRunText(message);
  const schedulerContext: SchedulerFactoryContext = {
    db,
    localOptions: {
      onTerminalCleanup: schedulerCleanupRun,
      onRecoverStuckState: schedulerOnRecoverStuckState,
      scrubError: schedulerScrubError,
    },
  };
  const scheduler = (factories.scheduler ?? defaultSchedulerFactory)(config, schedulerContext);
  if (scheduler === null || scheduler === undefined || scheduler.runtime === undefined || scheduler.runtime === null) {
    throw new Error('scheduler factory must return a runtime');
  }
  const schedulerRuntime = scheduler.runtime;
  registerCleanup('scheduler', () => scheduler.stop());
  const durableRunner = createSelfhostDurableRunner({
    db,
    eventSink: schedulerRuntime,
    catalog,
    mcpStore: mcpServerStore,
    mcpCatalog,
  });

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

  const deps: Dependencies = {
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
    stepEditTasks,
    stepEditEvents,
    interactionCards,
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
    catalog,
    credentialResolver,
    credentials: credentialResolver,
    environment,
    proxy,
    audit,
    browserAccount,
    browserProfileStore,
    browserLocalAccessGrantStore,
    secretVault,
    browserProvider,
    browserGateway,
    mcpServerStore,
    mcpCatalog,
    mcpExecution,
    mcpGateway,
    mcpOAuthStore,
    mcpOAuth,
    scheduler,
    durableRunner,
    auth,
    close: () => {
      closePromise ??= runCleanups();
      return closePromise;
    },
  };
  // Issue #95 WP2 seam: the step-edit respond handler needs the assembled object, so bind it
  // after the literal exists (two-phase wiring; a self-reference inside the literal cannot type).
  deps.stepEditInteractionResponder = createStepEditInteractionResponder(deps);
  return deps;
  } catch (error) {
    await runCleanups().catch((cleanupError: unknown) => {
      console.error(
        '[deps] cleanup after initialization failure failed',
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      );
    });
    throw error;
  }
}
