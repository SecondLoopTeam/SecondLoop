/**
 * MCP (Model Context Protocol) client ports and wire/persistence types (Issue #89, WP0).
 *
 * This module is the frozen contract basin shared by every later WP: the selfhost storage /
 * runtime adapter (WP1), the deterministic MCP step executor and preflight (WP2), the settings
 * centre (WP3) and the canvas / progressive-disclosure agent (WP4). WP0 only *declares* the
 * shapes — there is no IO here, no Node builtin and no external SDK import, so `packages/core`
 * stays runnable on workerd and this module passes `scripts/check-core-purity.mjs`.
 *
 * Three locked decisions are encoded here verbatim:
 *
 * 1. The only transport vocabulary is {@link McpTransportKind}: a remote URL probes Streamable
 *    HTTP first and falls back to legacy SSE; a local command is `stdio`.
 * 2. A deterministic MCP step stores its binding on the *top-level* `StepNode.mcp` field
 *    (`McpStepBinding` in `contracts/graph.ts`), never in `config.mcp` / `effectiveConfig`.
 * 3. Every sensitive value is a {@link CredentialRef} *pointer* (env name, vault id or a
 *    transient literal that the importer immediately moves into the vault) — never a plaintext
 *    that could reach a draft, a run snapshot, a log or an API response.
 */

/** How an MCP server is reached. Remote URLs auto-negotiate streamable HTTP → SSE. */
export type McpTransportKind = 'stdio' | 'streamable_http' | 'sse';

/** Where one MCP server connection lives (workspace-scoped by default). */
export type McpServerScope = 'workspace' | 'personal' | 'team';

/**
 * A *reference* to one sensitive value. This is the only way a credential enters a server
 * config: the plaintext is resolved at call time in the trusted control plane and never
 * persisted alongside the reference.
 *
 * - `env` — the operator already has `{{env:KEY}}` in the settings centre; store only the key.
 * - `vault` — an encrypted `SecretVaultPort` entry (`mcp.<uuid>` namespace); store its id.
 * - `literal` — a transient plaintext supplied by JSON import; the importer MUST convert it to
 *   a `vault` ref before it is persisted (never written to `mcp_servers.config`).
 */
export type CredentialRef =
  | { kind: 'env'; key: string }
  | { kind: 'vault'; vaultId: string }
  | { kind: 'literal'; value: string };

/**
 * The non-sensitive transport config of a local command (`stdio`) server.
 *
 * `command`/`args`/`cwd` are all the operator typed; nothing here is a secret. Actual env vars
 * injected into the child are declared as `credentialRefs` (`env:NAME` slots) so the plaintext
 * never lands in `config jsonb`.
 */
export interface McpStdioServerConfig {
  transport: 'stdio';
  command: string;
  args?: string[];
  cwd?: string;
  /** Per-call timeout in seconds; the adapter applies a default (30s) when omitted. */
  timeoutSec?: number;
  enabled: boolean;
}

/**
 * The non-sensitive transport config of a remote (`streamable_http` / `sse`) server.
 *
 * `headersRefs` maps a request header name to a credential pointer (`header:<Name>` slots in
 * `mcp_server_credentials` also carry the resolved ref). `oauthConnectionId` names the OAuth
 * connection whose access/refresh tokens live encrypted in the vault.
 */
export interface McpHttpServerConfig {
  transport: 'streamable_http' | 'sse';
  url: string;
  headersRefs?: Record<string, CredentialRef>;
  oauthConnectionId?: string;
  timeoutSec?: number;
  enabled: boolean;
}

/** The non-sensitive connection detail persisted under `mcp_servers.config`. */
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

/**
 * One credential slot of a server — the wire shape of a `mcp_server_credentials` row.
 *
 * `slot` mirrors the SQL slot vocabulary; `kind === 'vault'` carries a `vaultId` pointer into
 * {@link SecretVaultPort}, while `kind === 'env'` reads the process env var named by the slot.
 * Only metadata is stored; there is deliberately no `value` field.
 */
export type McpCredentialSlotKey =
  | `env:${string}`
  | `header:${string}`
  | 'oauth:access'
  | 'oauth:refresh'
  | 'oauth:client_secret';

export interface McpCredentialSlot {
  slot: McpCredentialSlotKey;
  kind: 'vault' | 'env';
  /**
   * For an `env:<TARGET>` slot backed by the workspace env store: the SOURCE env key to read.
   * Absent means same-name (`TARGET`); when present it may differ (`GITHUB_TOKEN` ← `GITHUB_PAT`).
   * Only the target name is ever injected into the child process.
   */
  envKey?: string;
  /** Pointer into `shared_secret_vault` (shaped `mcp.<uuid>`); present when `kind === 'vault'`. */
  vaultId?: string;
  /** CAS token echoed for the UI; matches the vault row version when `kind === 'vault'`. */
  version?: number;
  updatedAt?: string;
}

/**
 * One fully-read MCP server (the management / runtime view). `version` is the CAS token bumped
 * on every successful `put`, and is folded into `runs.mcp_snapshot` (`configVersion`) so drift
 * can be reasoned about without re-reading the live config.
 */
export interface McpServerRecord {
  id: string;
  workspaceId: string;
  scope: McpServerScope;
  name: string;
  description?: string;
  config: McpServerConfig;
  /** Only pointers — never a plaintext (see {@link McpCredentialSlot}). */
  credentialRefs: McpCredentialSlot[];
  enabled: boolean;
  version: number;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * A compact tool line used by the L2 progressive-disclosure surface: name + one-line
 * description + risk hints, and deliberately **no** parameter schema.
 */
export interface McpToolSummary {
  name: string;
  title?: string;
  description?: string;
  /** From the MCP tool annotation `readOnlyHint`; drives the `只读` risk label. */
  readOnlyHint?: boolean;
  /** Derived from annotations (`destructiveHint` / not read-only); drives `可能修改数据`. */
  dangerousHint?: boolean;
}

/** A tool's full schemas, loaded at L3 only for the 1–3 tools about to be orchestrated. */
export interface McpToolSchema {
  name: string;
  /** JSON Schema for the tool arguments. Opaque JSON so the shape can grow without a migration. */
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** Raw MCP annotations (e.g. `readOnlyHint`, `destructiveHint`, `title`). */
  annotations?: Record<string, unknown>;
}

/** One MCP tool call requested by a deterministic step (or, later, an agentic step). */
export interface McpInvocationRequest {
  serverId: string;
  toolName: string;
  /** Already-interpolated arguments (`{{param:key}}` / `{{asset:name}}` / `{{env:KEY}}`). */
  arguments: Record<string, unknown>;
  workspaceId: string;
  runId?: string;
  nodeId?: string;
  /** Per-item identity (Issue #52 stage B); absent for the whole-step case. */
  itemKey?: string;
  attempt?: number;
}

/**
 * The result of one MCP tool call. `content` is the protocol's content-block array (opaque to
 * core — the gateway maps it into an `ArtifactEnvelope`); `isError` mirrors the MCP tool result
 * flag; `structured` carries `structuredContent` when the server emits it.
 */
export interface McpInvocationResult {
  content: Array<Record<string, unknown>>;
  isError: boolean;
  structured?: Record<string, unknown>;
}

/**
 * What an {@link McpExecutionAdapter} can actually do in this deployment. Selfhost returns
 * `{ transports: ['stdio','streamable_http','sse'], isolation: 'in-process-trusted' }`; the
 * commercial cloud (#90) swaps in `'tenant-gateway'` / `'isolated-sandbox'`.
 */
export interface McpRuntimeCapabilities {
  transports: McpTransportKind[];
  maxServers?: number;
  isolation: 'in-process-trusted' | 'tenant-gateway' | 'isolated-sandbox';
  perTenantQuota?: boolean;
}

/** A minimal JSON-RPC message shape a transport carries (opaque envelopes). */
export interface McpJsonRpcMessage {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Transport-agnostic connection interface.
 *
 * Deliberately declares only the *connection shape* (send/receive a JSON-RPC message, then
 * close) and carries no Node import — the stdio/http implementations live in the selfhost
 * adapter (WP1) so `packages/core` never depends on `child_process` or `undici`.
 */
export interface McpTransport {
  readonly kind: McpTransportKind;
  /** Establish the underlying connection / negotiation. Idempotent. */
  connect(): Promise<void>;
  /** Send one JSON-RPC message and await the matching response. */
  request(message: McpJsonRpcMessage): Promise<McpJsonRpcMessage>;
  /** Tear the connection down; safe to call twice. */
  close(): Promise<void>;
}

/**
 * A connected MCP client bound to one server. `listTools`/`callTool` are the runtime surface;
 * `close` releases the connection (and, for `stdio`, the child process group — WP1).
 */
export interface McpClientPort {
  listTools(): Promise<McpToolSummary[]>;
  callTool(request: McpInvocationRequest): Promise<McpInvocationResult>;
  close(): Promise<void>;
}

/**
 * The execution adapter: what the runtime asks to *reach* an MCP server. `capabilities()` is
 * synchronous so a preflight/feature-detect can read it without a round trip.
 */
export interface McpExecutionAdapter {
  capabilities(): McpRuntimeCapabilities;
  /** Open a client for a server (resolving credential pointers in the trusted layer). */
  connect(server: McpServerRecord): Promise<McpClientPort>;
  /** One-shot call: connect (or reuse), invoke, keep the connection warm. */
  call(request: McpInvocationRequest): Promise<McpInvocationResult>;
  /** Close one server's connection, or all of them when `serverId` is omitted. */
  close(serverId?: string): Promise<void>;
}

/** One workflow that references a server — what a 409 delete/disable guard lists. */
export interface McpServerReference {
  graphId: string;
  graphName?: string;
}

/** Optional filter for {@link McpServerStorePort.list}. */
export interface McpServerListFilter {
  scope?: McpServerScope;
  enabledOnly?: boolean;
  /** Free-text name/description filter for the settings list. */
  query?: string;
}

/**
 * A partial update to a server. `put` applies it under a version CAS: when `expectedVersion`
 * does not match the stored `version` the store rejects rather than clobbering a newer edit.
 */
export interface McpServerPatch {
  name?: string;
  description?: string | null;
  scope?: McpServerScope;
  config?: McpServerConfig;
  credentialRefs?: McpCredentialSlot[];
  enabled?: boolean;
}

/**
 * Persistence port for MCP servers (CRUD + version CAS + reference counting).
 *
 * The storage adapter (WP1) implements this over `mcp_servers` / `mcp_server_credentials`;
 * `countReferences` scans `StepNode.mcp.serverId` across live workflows + drafts to drive the
 * 409 delete/disable guard (the same shape as the model delete guard).
 */
export interface McpServerStorePort {
  list(workspaceId: string, filter?: McpServerListFilter): Promise<McpServerRecord[]>;
  describe(workspaceId: string, serverId: string): Promise<McpServerRecord | null>;
  /** Create (absent) or patch (present) under an optional `expectedVersion` CAS. */
  put(
    workspaceId: string,
    serverId: string,
    patch: McpServerPatch,
    expectedVersion?: number,
  ): Promise<McpServerRecord>;
  remove(workspaceId: string, serverId: string): Promise<void>;
  /** Workflows / drafts that bind this server; non-empty ⇒ delete/disable must be guarded. */
  countReferences(workspaceId: string, serverId: string): Promise<McpServerReference[]>;
}

/**
 * Read-only catalogue port: the L1/L2 directory the build agent and settings UI consume, plus
 * the cached `mcp_tools` refresh hook and the L3 schema loader.
 */
export interface McpCatalogPort {
  /** Enabled servers with a tool count and status summary (L1). No tool schemas. */
  listServers(workspaceId: string): Promise<McpServerRecord[]>;
  /** Tool summaries for one server (L2). No parameter schemas. */
  listTools(workspaceId: string, serverId: string): Promise<McpToolSummary[]>;
  /** Re-probe and refresh the `mcp_tools` cache; returns the fresh tool summaries. */
  refresh(workspaceId: string, serverId: string): Promise<McpToolSummary[]>;
  /** Full schema for one tool (L3). `null` when the tool no longer exists. */
  getToolSchema(
    workspaceId: string,
    serverId: string,
    toolName: string,
  ): Promise<McpToolSchema | null>;
}

/**
 * OAuth connection store (Issue #89 §3): PKCE + discovery + auto-refresh. Tokens are encrypted
 * in the vault; this port only tracks the connection status the UI renders.
 */
export type McpOAuthStatus = 'authorized' | 'needs-auth' | 'expired';

export interface McpOAuthConnection {
  connectionId: string;
  workspaceId: string;
  serverId: string;
  status: McpOAuthStatus;
  /** Vault pointer for the whole encrypted token bundle (`mcp.<uuid>`); never a plaintext. */
  tokenVaultId?: string;
  expiresAt?: string;
  updatedAt?: string;
}

export interface McpOAuthStorePort {
  describe(workspaceId: string, connectionId: string): Promise<McpOAuthConnection | null>;
  save(connection: McpOAuthConnection): Promise<void>;
  /** Mark a connection stale (refresh failed / user revoked) so preflight can block the run. */
  markStatus(workspaceId: string, connectionId: string, status: McpOAuthStatus): Promise<void>;
  remove(workspaceId: string, connectionId: string): Promise<void>;
}

/**
 * Forward-compatibility surface for phase-2 agentic dynamic tool composition and the cloud
 * multi-tenant gateway (Issue #90). Declared now so the `mcp__<server>__<tool>` namespace and
 * the gateway seam exist, but this cycle only wires a minimal in-process implementation.
 */
export interface McpGatewayPort {
  capabilities(): McpRuntimeCapabilities;
  /** Enabled servers this caller scope may reach (already intersected with the operator's
   *  per-tool/per-server switches and the token's server allowlist). No tool schemas. */
  listServers(scope: McpGatewayScope): Promise<McpServerRecord[]>;
  /** L2 directory search across the scope's servers: tool summaries only, no schemas. */
  searchTools(
    scope: McpGatewayScope,
    query: string,
    opts?: McpGatewaySearchOptions,
  ): Promise<McpToolSummary[]>;
  /** Tool summaries for one reachable server (L2). */
  listTools(scope: McpGatewayScope, serverId: string): Promise<McpToolSummary[]>;
  /** Full schema for one tool (L3); `null` when it no longer exists or is out of scope. */
  getToolSchema(
    scope: McpGatewayScope,
    serverId: string,
    toolName: string,
  ): Promise<McpToolSchema | null>;
  /** Invoke a tool with already-resolved arguments, under the caller's scope and abort signal. */
  invoke(
    request: McpInvocationRequest,
    opts?: McpGatewayInvokeOptions,
  ): Promise<McpInvocationResult>;
  /** Resolve a namespaced tool id back to `{ serverId, toolName }`. Pure, no scope. */
  resolveNamespace(namespaced: string): { serverId: string; toolName: string } | null;
}

/**
 * A mount scope carried into the gateway: which servers (and which of their tools) one caller
 * token is allowed to reach. Resolved server-side from {@link McpGatewayTokenClaims} and further
 * intersected with the operator's settings and the per-step `allowedTools` (Issue #93).
 */
export interface McpGatewayScope {
  workspaceId: string;
  actorId?: string;
  runId?: string;
  nodeId?: string;
  /** 1-based attempt of the job (Issue #52 stage B); absent for a whole-step job. */
  attempt?: number;
  /** Per-item identity (Issue #52 stage B); absent for the whole-step case. */
  itemKey?: string;
  /** The server allowlist this scope may reach; absent/empty means no server at all. */
  servers?: ReadonlyArray<{ serverId: string; allowedTools?: string[] }>;
}

/** Optional filters for {@link McpGatewayPort.searchTools}. */
export interface McpGatewaySearchOptions {
  /** Optional maximum result cap. */
  limit?: number;
  /** Only tools annotated read-only (MCP `readOnlyHint`). */
  readOnlyOnly?: boolean;
}

/** Options for {@link McpGatewayPort.invoke}: an optional abort signal and caller scope. */
export interface McpGatewayInvokeOptions {
  signal?: AbortSignal;
  scope?: McpGatewayScope;
}

/**
 * The HMAC-signed token claims the sandbox presents to `POST /api/mcp/gateway` (Issue #93).
 *
 * Signed under an independent purpose subkey (`mcp-gateway`, never shared with `browser-mcp` or
 * `sandbox-proxy-token`). `servers` is the step's frozen mount allowlist — the gateway
 * fail-closes to `claims.servers ∩ per-tool enabled ∩ server enabled ∩ allowedTools ∩
 * !isSkillForbiddenToolName`. Carries no credential, only ids and an expiry.
 */
export interface McpGatewayTokenClaims {
  version: 1;
  actorId: string;
  workspaceId: string;
  runId: string;
  nodeId: string;
  /** 1-based attempt of the job (Issue #52 stage B); required to isolate per-item tokens. */
  attempt: number;
  /** Per-item identity (Issue #52 stage B); absent for a whole-step job. */
  itemKey?: string;
  /** The server mount allowlist frozen for this step. */
  servers: Array<{ serverId: string; allowedTools?: string[] }>;
  /** Unix seconds. */
  expiresAtSec: number;
}

/* ------------------------------------------------------------------ snapshots & drift */

/**
 * One server frozen into a run's `mcp_snapshot`. Never carries a credential — only the config
 * version, a hash of the tool list and per-tool schema/required-param hashes, so drift can be
 * classified without re-reading live config at run time.
 */
export interface RunMcpSnapshotServer {
  serverId: string;
  name: string;
  transport: McpTransportKind;
  configVersion: number;
  /**
   * Hash of the server's frozen tool list. For a deterministic `kind:'mcp'` step this is
   * always written; for a `kind:'skill'` dynamic mount (Issue #93) only the server-level mount
   * is frozen, so a `toolListHash` change there does NOT block a run. Optional only so a
   * server-level mount that has no meaningful tool list can omit it — every existing writer
   * still supplies it.
   */
  toolListHash?: string;
  /**
   * Per-tool schema facts. Empty for a server-level dynamic mount (per-tool schemas are
   * deliberately not frozen there); populated for a deterministic `kind:'mcp'` step.
   */
  tools: Array<{ name: string; schemaHash: string; requiredParamsHash: string }>;
}

/** The frozen MCP snapshot written to `runs.mcp_snapshot` at trigger and inherited on rerun. */
export interface RunMcpSnapshotV1 {
  version: 1;
  servers: RunMcpSnapshotServer[];
}

/**
 * The 3A drift classification for one referenced MCP step:
 *
 * - `compatible` — silent pass (unrelated tool added, optional param added, description tweak).
 * - `broken` — block with an "AI re-adapt this step" action (tool removed/disabled, required or
 *   already-mapped param removed or type-incompatibly changed).
 * - `unavailable` — a non-drift availability failure (server disabled/deleted, OAuth expired,
 *   missing env var, unreachable).
 */
export type McpDriftKind = 'compatible' | 'broken' | 'unavailable';

/** One drift finding produced by `evaluateMcpPreflight` (WP2). */
export interface McpDriftFinding {
  serverId: string;
  serverName?: string;
  nodeId?: string;
  toolName?: string;
  kind: McpDriftKind;
  /** Human-readable Chinese reason shown in the preflight dialog. */
  reason: string;
  /** For a `broken` finding: the step whose binding needs re-adapting. */
  adaptNodeId?: string;
}
