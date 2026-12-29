import type {
  ApprovalPayload,
  ArtifactEnvelope,
  BlackboardSnapshot,
  CanvasStreamEvent,
  GraphIR,
  LifecycleMode,
  NodeBudget,
  ReservationReleaseReason,
  RerunScope,
  RunItemState,
  SandboxResultStatus,
  TrialScope,
  UsageReport,
} from '../contracts/graph.js';
import type { SkillProcessSummary } from '../contracts/skill-evolution.js';
import type { BrowserProfileStorePort, BrowserProviderPort, BrowserRoutePort } from './browser.js';
import type { BuildEventPort, BuildJobPort } from './build-job.js';
import type { EnvironmentStorePort } from './environment.js';
import type { BrowserAccountEnvironmentPort } from './browser-account.js';
import type { CredentialPort } from './credentials.js';
import type { AccessAuditPort } from './audit.js';
import type { ProxyCredentialPort, ProxySettingsPort } from './proxy.js';
import type { ModelCatalogPort, ModelResolutionPort } from './catalog.js';
import type { ProviderProtocol, ReasoningEffort } from '../models/types.js';

export interface TriggerRunParams {
  runId: string;
  graphSnapshot: GraphIR;
  blackboardSnapshot: BlackboardSnapshot;
  startNodeIds?: string[];
  /**
   * How far a re-run reaches.
   *
   * `single` recomputes only the seeded nodes and leaves their dependants stale, which is
   * what an operator comparing two attempts at one step wants. `downstream` continues
   * through them. Absent means `downstream` — the behaviour before the field existed.
   */
  scope?: RerunScope;
  /**
   * The run this one continues, when it is a partial re-run.
   *
   * The new run recomputes `startNodeIds` and nothing else, so everything upstream of them
   * keeps the bytes the base run produced. Frozen on the row for the same reason the start
   * set is: a replay reads the row, and the trigger event is gone by then.
   */
  baseRunId?: string;
  /** 带修改意见重试，注入该步运行期上下文，不改草稿模板。 */
  revisionInstruction?: string;
  /** 人工接力：以人工产物替代某个步骤的产出产物。 */
  humanRelay?: { nodeId: string; artifact: ArtifactEnvelope };
  /** 试跑抽样范围（Issue #52 stage B），冻结在 runs.trial_scope。 */
  trialScope?: TrialScope;
  /** 仅重试失败项：新 Run 的 itemKeys 种子。 */
  itemSeedKeys?: string[];
  /** 冻结的中间列表：artifact 节点 id -> frozenListId 映射，冻结在 runs.frozen_lists。 */
  frozenLists?: Record<string, string>;
  /**
   * 仅对这些步骤 id 绕过其自身结果缓存，强制重新执行；不影响其他步骤的缓存判定。
   * 随事件 payload 透传，不落 runs 列（与 `scope`/`revisionInstruction` 同理）。
   */
  forceExecuteNodeIds?: readonly string[];
  /**
   * Issue #64: the skill-derived steps whose `allowedTools` include `generate_image`.
   *
   * The server computes this once from the skill catalogue and threads it in so
   * `snapshotForTrigger` resolves (and freezes) an image slot for a step that needs one without
   * binding `models.image` — the same input the `POST /api/runs` gate reasons about. Absent on
   * reruns/resumes, which reuse the base run's snapshot verbatim.
   */
  imageStepIds?: readonly string[];
}

export interface SendSandboxResultParams {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Per-item identity (Issue #52 stage B); ''/absent is the whole-step case. */
  itemKey?: string;
  idempotencyKey: string;
  status: SandboxResultStatus;
  artifacts?: ArtifactEnvelope[];
  usage?: UsageReport;
  error?: string;
  /**
   * The container's compact step-level process summary (Issue #42), passed through the
   * callback chain so WP4 can persist it on `sandbox_results.process_summary` and aggregate
   * it into `skill_run_insights`. Absent for callbacks that carry no summary.
   */
  processSummary?: SkillProcessSummary;
  /**
   * The container's already-scrubbed container log for this attempt (Issue #52). Persisted
   * (capped) on `sandbox_results.logs` so a historical run's node drawer/Trace can show what
   * the step actually printed without re-running it. Absent for log-less callbacks.
   */
  logs?: string;
}

export interface DurableRunnerPort {
  triggerRun(params: TriggerRunParams): Promise<void>;
  sendHumanSignal(
    runId: string,
    nodeId: string,
    attempt: number,
    decision: ApprovalPayload,
    /** Per-item checkpoint identity (Issue #52 stage B); absent for whole-step signals. */
    itemKey?: string,
  ): Promise<void>;
  sendSandboxResult(params: SendSandboxResultParams): Promise<void>;
}

/** One upstream artifact, tagged with the input slot it arrives on. */
export interface UpstreamInput {
  slot: string;
  artifact: ArtifactEnvelope;
}

export interface DispatchSkillJobParams {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Per-item identity (Issue #52 stage B); absent for whole-step dispatches. */
  itemKey?: string;
  skillUri: string;
  /**
   * A draft-private variant's SKILL.md body. When present it replaces the file under
   * `skills/<name>`, which is how copy-on-write reaches the sandbox without ever writing
   * to the public skill directory.
   */
  skillMarkdown?: string;
  /**
   * Companion `scripts/` files of the draft-private variant (Issue #42), keyed by file name.
   *
   * The authoritative whole set — never overlaid on the public skill's base directory.
   * WP2 materialises them into the sandbox's `skill/scripts/` directory; when the map is
   * non-empty the runtime also auto-grants `run_skill_script` (`SKILL_EVOLVE_TOOL_NAME`)
   * regardless of the skill's `allowedTools`. Absent for public skills and old drafts so an
   * unchanged dispatch stays byte-for-byte identical.
   */
  scripts?: Record<string, string>;
  /**
   * Upstream artifacts keyed by input slot. The workspace contract is
   * `/workspace/input/upstream/<slot>/`, so the slot — not the artifact id — is what names
   * the prefetch directory.
   */
  upstream: UpstreamInput[];
  blackboardSnapshot: BlackboardSnapshot;
  budget: NodeBudget;
  /** Short-lived job-scoped token replacing any real API key. */
  llmProxyToken: string;
  callbackUrl: string;
  /** Single-use signing key for the HMAC-SHA256 callback. */
  callbackSecret: string;
  lifecycleMode: LifecycleMode;
  sandboxSessionId?: string;
  /**
   * Browser MCP gateway URL, injected only for steps that declare browser capability.
   * Carries no Cookie, storage or CDP endpoint — just the authenticated semantic tool surface.
   */
  browserMcpUrl?: string;
  /**
   * Short-lived, job-scoped `slpx.*` bearer token for the browser gateway. Absent for every
   * non-browser step, which keeps a normal sandbox job byte-for-byte unchanged.
   */
  browserMcpToken?: string;
  /**
   * MCP runtime gateway URL, injected only for skill steps that mount MCP servers
   * (Issue #93). Carries no credential — just the authenticated meta-tool surface.
   */
  mcpGatewayUrl?: string;
  /**
   * Short-lived, job-scoped `slpx.*` bearer token for the MCP gateway (signed under the
   * independent `mcp-gateway` purpose subkey). Absent for every step without mounts, which
   * keeps a normal sandbox job byte-for-byte unchanged.
   */
  mcpGatewayToken?: string;
  /**
   * Operator corrections from "retry with a revision note". Carried onto the dispatch
   * payload so the sandbox tier can apply them the way the fast tier already does; without
   * this field the instruction was silently dropped for `agentic` steps (P1-12). Optional so
   * an unchanged dispatch stays byte-for-byte identical.
   */
  revisionInstructions?: readonly string[];
  /**
   * Effective skill configuration delivered into the sandbox (e.g. `objective`, plus any
   * skill-specific keys; legacy `targetUrl`/`maxPages`/`scope` are projected away before
   * planning). Absent for non-browser steps so an unchanged dispatch stays byte-for-byte
   * identical.
   */
  effectiveConfig?: Record<string, unknown>;
  /**
   * Whether the agent model can read images (Issue #25 Cap1), threaded to the container as
   * `SECONDLOOP_SUPPORTS_VISION`. Omitted means "not yet resolved", injected as the empty
   * string (matching how `SECONDLOOP_MODEL_REF` defaults) so an unchanged dispatch stays
   * byte-for-byte identical. A text-only step can then skip pointless screenshots.
   */
  supportsVision?: 'true' | 'false' | 'unknown';
}

export interface DispatchSkillJobResult {
  jobId: string;
  sandboxSessionId?: string;
}

export interface SandboxPort {
  dispatchSkillJob(params: DispatchSkillJobParams): Promise<DispatchSkillJobResult>;
  /** Soft steer: injects after the current tool batch, effective next turn. */
  steerRunningJob(jobId: string, instruction: string): Promise<void>;
  /** Hard abort: cancels the current execution round. */
  abortJob(jobId: string): Promise<void>;
  /** Forcibly destroys the container or sandbox. */
  killJob(jobId: string): Promise<void>;
  /**
   * Abort a live job and read the usage its container flushed on SIGTERM.
   *
   * Optional so adapters/fakes without container metrics keep satisfying the port; when
   * absent the caller falls back to usage reported on events. Returns undefined when the
   * job is unknown or its output carried no metrics.
   */
  abortAndReadUsage?(jobId: string): Promise<UsageReport | undefined>;
}

export interface EventBusPort {
  publish(runId: string, event: CanvasStreamEvent): Promise<void>;
  replayAfterSeq(runId: string, afterSeq: number): Promise<CanvasStreamEvent[]>;
  subscribe(runId: string, onEvent: (event: CanvasStreamEvent) => void): Promise<() => void>;
}

export interface CreateUploadTargetParams {
  key: string;
  maxBytes: number;
  allowedMimeTypes: string[];
  expiresInSec?: number;
}

export interface CreateUploadTargetResult {
  uploadUrl: string;
  headers?: Record<string, string>;
  storageUri: string;
}

/** One stored object's key and byte size, as returned by {@link StoragePort.listObjects}. */
export interface StorageObjectRef {
  key: string;
  size: number;
}

/**
 * Delete objects either by an explicit key list or by a shared key prefix.
 *
 * Exactly one of `keys` / `prefix` is expected; when both are present every named key plus
 * every key under the prefix is removed. The port returns the number of objects actually
 * removed (an already-absent key contributes nothing).
 */
export interface DeleteObjectsParams {
  keys?: string[];
  prefix?: string;
}

export interface StoragePort {
  createUploadTarget(params: CreateUploadTargetParams): Promise<CreateUploadTargetResult>;
  putObject(key: string, body: ArrayBuffer | ReadableStream, contentType: string): Promise<string>;
  getDownloadUrl(key: string, expiresInSec?: number): Promise<string>;
  deleteObject(key: string): Promise<void>;
  /**
   * List every object whose key starts with `prefix` (pass `ws/<workspaceId>/` to scope a
   * workspace). Used by the retention sweep to enumerate what a run left behind.
   */
  listObjects(prefix: string): Promise<StorageObjectRef[]>;
  /** Delete by explicit keys and/or prefix; returns the number of objects removed. */
  deleteObjects(params: DeleteObjectsParams): Promise<number>;
  /**
   * Read an object's raw bytes.
   *
   * The pre-existing surface was URL-only so a cloud adapter could stay a thin proxy, but an
   * in-process consumer needs the bytes directly. A local adapter reads from disk; a cloud
   * adapter may satisfy this with a signed HTTP GET. Kept on the port so callers such as the
   * retention/usage code do not have to know which deployment they run on.
   */
  readObject(key: string): Promise<Uint8Array>;
}

/**
 * One resolved run-retention policy (Issue #52).
 *
 * `graphId` is `undefined` on the returned object when the policy is the workspace-global
 * default; a concrete value means it is a per-workflow override. `keepLastN` / `keepDays`
 * are `null` when that dimension is unset, and `permanent` pins every run in scope.
 *
 * `autoPruneEnabled` is the master switch for the automatic sweep. It defaults to `false`,
 * so a workspace that has never saved a policy keeps every run, artifact and temp workdir;
 * `runMaintenance.prune` is a no-op until it is `true`.
 */
export interface RetentionPolicy {
  workspaceId: string;
  graphId?: string;
  keepLastN: number | null;
  keepDays: number | null;
  permanent: boolean;
  /** Master opt-in for the boot/hourly sweep. `false` (default) = non-destructive no-op. */
  autoPruneEnabled: boolean;
  workdirSuccessTtlHours: number;
  workdirFailTtlHours: number;
  updatedAt: Date;
}

/** Upsert input for {@link RetentionPolicyPort.setRetention}. Omitted fields are left as-is. */
export interface SetRetentionParams {
  workspaceId: string;
  /** Absent or `''` targets the workspace-global default; a concrete id a per-workflow override. */
  graphId?: string;
  keepLastN?: number | null;
  keepDays?: number | null;
  permanent?: boolean;
  /** Turning this on is what lets the automatic sweep delete anything from this scope. */
  autoPruneEnabled?: boolean;
  workdirSuccessTtlHours?: number;
  workdirFailTtlHours?: number;
}

/** What one {@link RetentionPolicyPort.prune} sweep removed. */
export interface PruneResult {
  runsDeleted: number;
  objectsDeleted: number;
  bytesFreed: number;
}

/** Bytes/count currently held by one workspace, for the settings-centre usage readout. */
export interface RetentionUsage {
  objectCount: number;
  totalBytes: number;
}

/**
 * Run-retention contract (Issue #52 milestone 1 stage A).
 *
 * Freezes the read/write/execute shape that the later cleanup task (stage B) implements and
 * the settings UI consumes. This WP only defines the interface and its types; a minimal stub
 * in the selfhost adapter (or a later WP) supplies the behaviour.
 */
export interface RetentionPolicyPort {
  /** Resolve the effective policy for a workspace, optionally narrowed to one workflow. */
  getRetention(workspaceId: string, graphId?: string): Promise<RetentionPolicy | null>;
  /** Create or update a policy. Must be an idempotent single-statement upsert. */
  setRetention(params: SetRetentionParams): Promise<RetentionPolicy>;
  /** Apply every policy as of `now`, returning what was removed. */
  prune(now: Date): Promise<PruneResult>;
  /** Current storage footprint for a workspace. */
  usage(workspaceId: string): Promise<RetentionUsage>;
}

export interface TransitionNodeStateCasParams {
  runId: string;
  nodeId: string;
  expectedState: string;
  nextState: string;
  patch?: Record<string, unknown>;
}

export interface RunItemRecord {
  runId: string;
  nodeId: string;
  itemKey: string;
  lineageId: string | null;
  attempt: number;
  state: RunItemState;
  variantHash: string | null;
  inputHash: string | null;
  error: string | null;
}

export interface RecordRunItemParams {
  runId: string;
  nodeId: string;
  itemKey: string;
  lineageId?: string | null;
  attempt: number;
  state: RunItemState;
  variantHash?: string | null;
  inputHash?: string | null;
  error?: string | null;
}

export interface RepositoryPort {
  /** Returns false when the CAS lost the race — never throws for a lost race. */
  transitionNodeStateCas(params: TransitionNodeStateCasParams): Promise<boolean>;
  saveRunSnapshot(runId: string, graph: GraphIR, blackboard: BlackboardSnapshot): Promise<void>;
  findCachedArtifactByInputHash(
    workspaceId: string,
    inputHash: string,
  ): Promise<ArtifactEnvelope | null>;
  recordActiveJob(
    runId: string,
    nodeId: string,
    attempt: number,
    jobId: string,
    itemKey?: string,
  ): Promise<void>;
  getActiveJobId(runId: string, nodeId: string, itemKey?: string): Promise<string | null>;
  /**
   * Drop the active-job marker for one node (or one item) of a run.
   *
   * Optional only so existing in-memory/test implementations of the port stay valid; the
   * selfhost repository always provides it, and every terminal/abort path clears through
   * this port rather than reaching into `@secondloop/db` directly.
   */
  clearActiveJob?(runId: string, nodeId: string, itemKey?: string): Promise<void>;
  /**
   * Item-dimension persistence (Issue #52 stage B). Optional so pre-stage-B in-memory
   * doubles keep compiling; the selfhost repository implements both.
   */
  recordRunItem?(params: RecordRunItemParams): Promise<void>;
  listRunItems?(runId: string, nodeId?: string): Promise<RunItemRecord[]>;
}

export interface InvokeFastNodeParams {
  actorId: string;
  modelRef: string;
  messages: unknown[];
  budget: NodeBudget;
  /**
   * Which channel profile this call spends.
   *
   * - `light` is the 4B lightweight channel: it resolves to the workspace's default language
   *   model at its `lowestTier` reasoning effort, with temperature omitted.
   * - `agent` (or absent) resolves to the default language model at the channel's own default
   *   reasoning tier.
   *
   * Priority is: an explicit `modelRef` wins over `profile`; `profile: 'light'` uses the default
   * llm at its lowest tier; `profile: 'agent'`/absent uses the default llm with its channel
   * default tier.
   */
  profile?: 'agent' | 'light';
  /**
   * A per-call reasoning-strength override. When present it wins over the profile/model default.
   * Typed from `models/types.ts` so the gateway and the settings UI share one vocabulary.
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * A per-call temperature override (Issue #63 single-step binding). When present it wins over
   * the model's own default; the `light` profile still omits temperature entirely, because a
   * thinking request and a temperature are mutually exclusive on some protocols.
   */
  temperature?: number;
  /** Issue #64：冻结模型元数据，仅用于 model_unavailable_at_runtime 错误文案与冻结参数。 */
  modelInfo?: {
    stepId?: string;
    stepLabel?: string;
    providerName?: string;
    displayName?: string;
    protocol?: ProviderProtocol;
    slot?: 'llm' | 'image';
  };
  /** Issue #64：冻结快照里 temperature=null 时显式不发送温度，不借用当前模型默认值。 */
  omitTemperature?: boolean;
  /**
   * Which configured role this call spends.
   *
   * @deprecated Ticket 1 transition. Use `profile` instead: `role: 'fast_text'` is exactly
   * equivalent to `profile: 'light'`, and `role: 'agent'` to `profile: 'agent'`. Retained for
   * one version so existing call sites keep compiling; T1-A moves every caller off it.
   *
   * Absent meant `agent`. A fast step used the operator's cheap text model when configured and
   * the agent's otherwise — collapsing the two would send every fast step to the expensive
   * model the dialog was told to keep out of it.
   */
  role?: 'agent' | 'fast_text';
  onDelta: (delta: string) => Promise<void>;
  /**
   * Real reasoning/thinking deltas, when the model streams them.
   *
   * Kept separate from {@link onDelta} so `outputText` only ever accumulates answer content;
   * a model that emits no reasoning simply never calls this (honest fallback to a
   * content-character heartbeat rather than fabricated thinking text).
   */
  onReasoning?: (delta: string) => Promise<void>;
  /**
   * Caller-owned cancellation. The gateway combines this with its own request timeout so a
   * `stop` can actually abort the upstream call instead of only stopping consumption.
   */
  signal?: AbortSignal;
}

export interface InvokeFastNodeResult {
  outputText: string;
  usage: UsageReport;
  /** Reasoning text collected for this call, when the model streams any. */
  reasoningText?: string;
  /**
   * The upstream `finish_reason` from the final stream chunk, when the provider sent one.
   *
   * Callers use `length` to tell a truncated reply apart from a complete one that simply
   * proposed nothing, instead of misreporting truncation as `no_mutations`.
   */
  finishReason?: string;
}

export interface IssueSandboxProxyTokenParams {
  actorId: string;
  runId: string;
  nodeId: string;
  /** Per-item identity of the job (Issue #52 stage B review P0-4). */
  itemKey?: string;
  attempt: number;
  budget: NodeBudget;
  /**
   * Issue #63 single-step bindings, carried **inside the signed claims** so the sandbox can never
   * choose or forge them, and the gateway applies them per request.
   *
   * Every field is optional: absent means "the step follows the default", which is the pre-#63
   * behaviour and keeps an unbound dispatch byte-for-byte identical. No environment variable is
   * involved and none of the legacy circuit-breaker fields change: this is not a new channel, only
   * the identity of the model a step already runs on.
   *
   * - `modelId` — the catalogue `models.id` the step bound; it wins over the global default.
   * - `reasoningEffort` — the step's own thinking tier; absent uses that model's default.
   * - `temperature` — the step's own temperature; absent uses the model's default.
   * - `imageModelId` — the catalogue id of the step's image slot, used by `generate_image`.
   */
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  /** Issue #64：冻结快照里 temperature=null 时显式不发送温度。 */
  omitTemperature?: boolean;
  imageModelId?: string;
  /** Issue #64：冻结快照的公开标签与协议，仅用于运行时不可用错误与冻结参数。 */
  stepLabel?: string;
  providerName?: string;
  displayName?: string;
  protocol?: ProviderProtocol;
  imageProviderName?: string;
  imageDisplayName?: string;
  imageProtocol?: ProviderProtocol;
}

export interface LlmGatewayPort {
  /**
   * Run a one-shot completion. `profile` picks the channel: `light` is the 4B fast channel (the
   * default llm at its lowest reasoning tier, temperature omitted), `agent`/absent uses the
   * default llm at its channel default tier. See {@link InvokeFastNodeParams.profile}.
   */
  invokeFastNode(params: InvokeFastNodeParams): Promise<InvokeFastNodeResult>;
  issueSandboxProxyToken(params: IssueSandboxProxyTokenParams): Promise<string>;
}

export interface RequestIdentity {
  actorId: string;
  workspaceId: string;
  role: string;
}

export interface AuthPort {
  verifyRequest(req: Request): Promise<RequestIdentity | null>;
  assertRunAccess(actorId: string, runId: string): Promise<void>;
}

export interface ReserveQuotaParams {
  userId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  idempotencyKey: string;
  estimatedCredits: number;
}

export interface ReserveQuotaResult {
  ok: boolean;
  reservationId?: string;
}

export interface SettleReservationParams {
  reservationId: string;
  idempotencyKey: string;
  actualUsage: UsageReport;
}

export interface ReleaseReservationParams {
  reservationId: string;
  idempotencyKey: string;
  reason: ReservationReleaseReason;
}

export interface MeteringPort {
  reserveQuota(params: ReserveQuotaParams): Promise<ReserveQuotaResult>;
  settleReservation(params: SettleReservationParams): Promise<void>;
  releaseReservation(params: ReleaseReservationParams): Promise<void>;
}

export interface PlatformAdapters {
  durableRunner: DurableRunnerPort;
  sandbox: SandboxPort;
  eventBus: EventBusPort;
  storage: StoragePort;
  repository: RepositoryPort;
  llmGateway: LlmGatewayPort;
  auth: AuthPort;
  metering: MeteringPort;
  /** Optional: absent on deployments that have not enabled browser automation. */
  browserProvider?: BrowserProviderPort;
  browserProfileStore?: BrowserProfileStorePort;
  /** Optional provider router (Issue #57); defaults to `DEFAULT_SELFHOST_BROWSER_ROUTE`. */
  browserRoute?: BrowserRoutePort;
  /** Optional build-job persistence/event ports (Issue #35); absent until implemented. */
  buildJobs?: BuildJobPort;
  buildEvents?: BuildEventPort;
  /**
   * Issue #47 environment-management ports (selfhost adapter landed in WP1).
   *
   * All optional so existing construction sites keep compiling; a deployment opts in as each
   * adapter is wired. The frozen contracts live in the corresponding port modules.
   */
  environment?: EnvironmentStorePort;
  browserAccount?: BrowserAccountEnvironmentPort;
  /**
   * @deprecated Ticket 1 transition. Superseded by `modelCatalog` + `modelResolution`; retained
   * for one version so the old `/api/settings` shim and its tests keep compiling.
   */
  credentials?: CredentialPort;
  audit?: AccessAuditPort;
  /**
   * Issue #62 provider/model centre ports. Optional so existing construction sites keep
   * compiling; the selfhost adapter wires both in T1-A. The frozen contracts live in
   * `./catalog.ts`.
   */
  modelCatalog?: ModelCatalogPort;
  modelResolution?: ModelResolutionPort;
  /**
   * Issue #57 proxy / anti-bot credential port. Optional so existing construction sites keep
   * compiling; M3/M4 wire the self-hosted implementation.
   */
  proxy?: ProxyCredentialPort;
  /** Issue #57 workspace-level proxy policy (settings top bar). Optional like `proxy`. */
  proxySettings?: ProxySettingsPort;
  /**
   * Issue #52 run-retention policy port. Optional so existing construction sites keep
   * compiling; the cleanup task (stage B) wires the implementation.
   */
  retention?: RetentionPolicyPort;
}

export * from './browser.js';
export * from './secret-vault.js';
export * from './build-job.js';
export * from './step-edit.js';
export * from './interaction-cards.js';
export * from './environment.js';
export * from './browser-account.js';
export * from './credentials.js';
export * from './audit.js';
export * from './proxy.js';
export * from './proxy-rules.js';
export * from './catalog.js';
export * from './mcp.js';
export * from './workflow-runtime.js';
export * from './local-sandbox.js';
export * from './desktop-browser.js';
export * from './desktop-bridge.js';
