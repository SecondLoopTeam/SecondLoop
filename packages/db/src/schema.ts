import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type {
  ArtifactItem,
  ModelCapabilities,
  ModelKind,
  ProviderProtocol,
  ProxyBindingState,
  ProxyEgressKind,
  ProxyHealth,
  ProxyOnNodeFailure,
  ProxyPoolMode,
  ProxyPoolStrategy,
  ProxyProbeStage,
  ProxyProtocol,
  ProxyRuleScope,
  ReasoningEffort,
  SkillEvolutionAttemptStatus,
  SkillEvolutionProposalStatus,
  SkillProcessSummary,
  SkillProposalOrigin,
  SkillRunOutcome,
  SkillRunSignals,
  SkillSampleFailureCategory,
  SkillVariantOverride,
  SkillVariantPackage,
  SkillVersionEventKind,
  SkillVersionOrigin,
  SkillVersionStatus,
  SkillVersionTrialMode,
  SkillVersionTrialStatus,
  AuthWallEvidence,
  InteractionAnswerV1,
  InteractionCardV1,
  StepEditDiagnosisPlan,
  TrialScope,
  VisionState,
  RunModelSnapshotV1,
  McpCredentialSlot,
  McpServerConfig,
  McpServerScope,
  McpTransportKind,
  RunMcpSnapshotV1,
} from '@secondloop/core';

export const workspaces = pgTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const runs = pgTable(
  'runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    graphVersion: integer('graph_version').notNull(),
    /** Frozen at triggerRun; in-flight runs never see later canvas edits. */
    graphSnapshot: jsonb('graph_snapshot').notNull(),
    blackboardSnapshot: jsonb('blackboard_snapshot').notNull(),
    /**
     * The nodes a partial re-run was seeded at; `null` means the whole graph.
     *
     * Frozen with the snapshot rather than read from the triggering event, because a
     * replay has to reproduce the same start set after the event is gone.
     */
    startNodeIds: jsonb('start_node_ids').$type<string[]>(),
    /**
     * The run whose artifacts this run starts from, when it is a partial re-run.
     *
     * A re-run names one step to recompute; everything upstream of it keeps the bytes the
     * previous run produced. Without this link the new run loaded only its own (empty)
     * artifact set, so the seeded step dispatched with an empty `/workspace/input`.
     */
    baseRunId: text('base_run_id'),
    /**
     * Trial-run scope frozen at trigger time (Issue #52 stage B). Applied when a list fans
     * out into per-element work; null for a formal full run.
     */
    trialScope: jsonb('trial_scope').$type<TrialScope | null>(),
    /**
     * Retry seed (Issue #52 stage B): only these item keys execute fresh, the successful
     * items of `baseRunId` are reused from cache. Null means every item is in scope.
     */
    retryItemKeys: jsonb('retry_item_keys').$type<string[] | null>(),
    /**
     * Frozen intermediate lists (Issue #52 stage B), keyed by artifact node id -> frozen list
     * row id. A run carrying one skips that upstream producer and reuses the frozen list.
     */
    frozenLists: jsonb('frozen_lists').$type<Record<string, string> | null>(),
    /**
     * Frozen per-step model binding snapshot (Issue #64, Ticket 3), shape
     * `RunModelSnapshotV1`. Nullable: runs created before 0022 have none. Never carries an
     * API key or endpoint — only the resolved model metadata and effective thinking params.
     */
    modelSnapshot: jsonb('model_snapshot').$type<RunModelSnapshotV1 | null>(),
    /**
     * Frozen MCP snapshot (Issue #89), shape `RunMcpSnapshotV1`. Nullable: runs with no MCP
     * step, and runs created before 0027, have none. Never carries a plaintext credential —
     * only config versions and per-tool schema/required-param hashes.
     */
    mcpSnapshot: jsonb('mcp_snapshot').$type<RunMcpSnapshotV1 | null>(),
    status: text('status').notNull(),
    /**
     * Operator bookmark (Issue #52 milestone 1). A favourite run is never pruned by the
     * retention sweep regardless of `keep_last_n` / `keep_days`, unless it is explicitly
     * unfavourited. Defaults to false so every existing row keeps its current lifecycle.
     */
    favorite: boolean('favorite').notNull().default(false),
    /**
     * When the run history was locked (Issue #52). A non-null `locked_at` pins the run and
     * everything below it (artifacts, sandbox results, objects) against the retention sweep,
     * so an operator can keep a known-good snapshot indefinitely. `null` = not locked.
     */
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('runs_workspace_idx').on(table.workspaceId),
    // Run history is read one workflow at a time, newest first; without the graph column
    // the workspace index narrows to every run in the workspace and the sort is a scan.
    index('runs_workspace_graph_created_idx').on(
      table.workspaceId,
      table.graphId,
      table.createdAt,
    ),
    // Every re-run reads its parent by this column.
    index('runs_base_run_idx').on(table.baseRunId),
  ],
);

export const nodeExecutions = pgTable(
  'node_executions',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    state: text('state').notNull(),
    attempt: integer('attempt').notNull().default(0),
    /** Extra CAS payload (e.g. last error, usage report). */
    patch: jsonb('patch').notNull().default({}),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.nodeId] }),
    index('node_executions_state_idx').on(table.runId, table.state),
  ],
);

export const artifacts = pgTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    attempt: integer('attempt').notNull(),
    /** Cache lookup key: SHA256 over upstream hashes, execution source, config, blackboard. */
    inputHash: text('input_hash').notNull(),
    /** Layer-1 carrier of the artifact: markdown / text / json / image / audio / video / bundle. */
    type: text('type').notNull(),
    summary: text('summary').notNull(),
    storageUri: text('storage_uri').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    manifestUri: text('manifest_uri'),
    previewMeta: jsonb('preview_meta'),
    /** `manual` marks a human-edited or human-adopted artifact; `run` a step's output. */
    origin: text('origin').notNull().default('run'),
    /** Per-item identity (Issue #52 stage B); `''` is the whole-step / aggregate row. */
    itemKey: text('item_key').notNull().default(''),
    /** Structured per-element rows of a list artifact (Issue #52 stage B). */
    items: jsonb('items').$type<ArtifactItem[] | null>(),
    /** True when the artifact covers only part of its source list (trial / partial failure). */
    partial: boolean('partial').notNull().default(false),
    /**
     * True when this cached row's bytes were rejected (Issue #191 [P0] F01). Rejected rows are
     * kept so `/artifacts/:id/preview` / downloads never 404, but are excluded from cache
     * lookups: a rejected artifact must never be reused cross-run or as a免审 checkpoint.
     * Monotonic: once true it never flips back. A fresh legitimate re-execution of the same
     * hash inserts a brand-new row (new id) instead of reviving this one.
     */
    invalidated: boolean('invalidated').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('artifacts_cache_idx')
      .on(table.workspaceId, table.inputHash)
      // Issue #191 [P0] F01/S1/S2/S7: NOT unique. Artifacts are immutable per id — a valid
      // and an invalidated row (or two valid rows from distinct runs recomputing the same
      // unapproved hash) may coexist for lookup; `seedArtifact` inserts with ON CONFLICT (id)
      // DO NOTHING and `findCachedArtifactByInputHash` deterministically picks the newest
      // valid row, so a recompute never overwrites/destroys another run's artifact identity.
      .where(sql`${table.invalidated} = false`),
    index('artifacts_run_idx').on(table.runId, table.nodeId),
    index('artifacts_run_node_item_idx').on(table.runId, table.nodeId, table.itemKey),
  ],
);

export const activeJobs = pgTable(
  'active_jobs',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    /**
     * Per-item identity (Issue #52 stage B). `''` is the whole-step case, so every existing
     * (run, node) key is preserved unchanged; a real itemKey adds a distinct per-item row.
     */
    itemKey: text('item_key').notNull().default(''),
    attempt: integer('attempt').notNull(),
    jobId: text('job_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.nodeId, table.itemKey] })],
);

export const approvals = pgTable(
  'approvals',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    /** Per-item approval (Issue #52 stage B); `''` keeps every whole-step key unchanged. */
    itemKey: text('item_key').notNull().default(''),
    attempt: integer('attempt').notNull(),
    decision: text('decision').notNull(),
    selectedBranchNodeId: text('selected_branch_node_id'),
    annotations: text('annotations'),
    revisionInstruction: text('revision_instruction'),
    actorId: text('actor_id').notNull(),
    /** Replaying the same key must not produce a second decision. */
    idempotencyKey: text('idempotency_key').notNull(),
    /**
     * Issue #191 [P0] S1/S2: the exact artifact row a `reject` invalidates, bound when the
     * signal is written (scoped to the trusted run's workspace) instead of a broad (node, item,
     * attempt) UPDATE that could hit another workspace's identically-named node. Non-reject
     * decisions and legacy rows carry null.
     */
    artifactId: text('artifact_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.nodeId, table.itemKey, table.attempt] }),
    uniqueIndex('approvals_idempotency_idx').on(table.idempotencyKey),
  ],
);

export const creditAccounts = pgTable('credit_accounts', {
  userId: text('user_id').primaryKey(),
  balance: bigint('balance', { mode: 'number' }).notNull().default(0),
  reserved: bigint('reserved', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const creditReservations = pgTable(
  'credit_reservations',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    attempt: integer('attempt').notNull(),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    /** Unique so a replayed reserve call cannot double-charge. */
    idempotencyKey: text('idempotency_key').notNull(),
    settled: boolean('settled').notNull().default(false),
    releasedReason: text('released_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('credit_reservations_idempotency_idx').on(table.idempotencyKey)],
);

export const canvasEvents = pgTable(
  'canvas_events',
  {
    runId: text('run_id').notNull(),
    seq: integer('seq').notNull(),
    nodeId: text('node_id').notNull(),
    attempt: integer('attempt').notNull(),
    /** Per-item annotation (Issue #52 stage B). Nullable and outside the key: an event may
     * belong to a whole-step node (`null`) or to one item of an element-fanout step. */
    itemKey: text('item_key'),
    ts: bigint('ts', { mode: 'number' }).notNull(),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.seq] })],
);

export const sandboxResults = pgTable(
  'sandbox_results',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    /** Per-item result (Issue #52 stage B); `''` is the whole-step case, old keys unchanged. */
    itemKey: text('item_key').notNull().default(''),
    attempt: integer('attempt').notNull(),
    /** A replayed callback carries the same key and must not apply twice. */
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status').notNull(),
    artifacts: jsonb('artifacts').notNull().default([]),
    usage: jsonb('usage'),
    error: text('error'),
    /**
     * Compact container-level step summary (Issue #42), forwarded from the sandbox
     * callback's `processSummary`. Feeds `skill_run_insights` (WP4). Never plaintext secrets
     * or binary payloads; nullable because pre-#42 rows and summary-less callbacks have none.
     */
    processSummary: jsonb('process_summary').$type<SkillProcessSummary>(),
    /**
     * Desensitised, truncated container log for this attempt (Issue #52). Scrubbed of secrets
     * before it lands here (never plaintext/binary), and capped by the writer. Nullable because
     * pre-#52 rows and log-less callbacks have none. Kept as a column on the existing result
     * row rather than a separate table: a log is strictly 1:1 with (run, node, attempt) and
     * the row already carries that key, so a new table would only add a join and a lifecycle.
     */
    logs: text('logs'),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One delivery per (run, node, item, attempt): a whole-step callback carries itemKey '',
    // so this reduces to the old (run, node, attempt) key for every pre-stage-B row.
    uniqueIndex('sandbox_results_attempt_idx').on(
      table.runId,
      table.nodeId,
      table.itemKey,
      table.attempt,
    ),
    uniqueIndex('sandbox_results_idempotency_idx').on(table.idempotencyKey),
    index('sandbox_results_run_idx').on(table.runId),
  ],
);

/**
 * One row per (run, node, item, attempt): the item-dimension execution state (Issue #52 stage B).
 *
 * A whole-step node writes a single row with `itemKey = ''`; an element-fanout node writes one
 * row per source item. `lineageId` groups the items derived from the same source lineage and is
 * **derived at runtime** — it never appears on the canvas or in a mutation. `state` is a closed
 * per-item lifecycle string; `variantHash`/`inputHash` record what actually ran so a replayed
 * item is reproducible and cache-checkable. No foreign keys, matching the rest of this schema.
 */
export const runItems = pgTable(
  'run_items',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    /** Derived key of the source item; `''` is the whole-step case. */
    itemKey: text('item_key').notNull(),
    /** Derived lineage grouping; null when the item has no source lineage. */
    lineageId: text('lineage_id'),
    attempt: integer('attempt').notNull().default(0),
    state: text('state').notNull(),
    /** Hash of the concrete skill variant that ran, when a variant was used. */
    variantHash: text('variant_hash'),
    /** Per-item input hash (folds itemKey/lineageId so items never share a cache entry). */
    inputHash: text('input_hash'),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.nodeId, table.itemKey, table.attempt] }),
    index('run_items_run_node_idx').on(table.runId, table.nodeId),
    index('run_items_state_idx').on(table.runId, table.state),
  ],
);

/**
 * Persisted per-node auto-release gate (Issue #52 stage B, WP-B3).
 *
 * `GET .../items` derives `autoRelease` from whether the output artifact requires approval;
 * this row is the operator's explicit override. When `enabled` is set for a `(run, node)` every
 * item the node produces from then on releases without a per-item checkpoint (the whole-step
 * key uses `node_id` with an empty `item_key` so it never collides with an item row).
 *
 * Keyed by `(run_id, node_id)` and upserted in one statement (no transaction, matching the
 * rest of the schema); never updated outside the `PUT .../auto-release` route.
 */
export const runNodeAutoRelease = pgTable(
  'run_node_auto_release',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.nodeId] })],
);

/**
 * A frozen intermediate list used as test data (Issue #52 stage B).
 *
 * Freezing copies one step's produced list artifact (its `items[]` and envelope) into an
 * immutable row so a downstream trial or a single-step sample trial can skip that upstream
 * step and reuse the exact bytes. Keyed by `(workspace, id)`; never updated after insert.
 */
export const frozenLists = pgTable(
  'frozen_lists',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    sourceRunId: text('source_run_id').notNull(),
    /** The artifact node whose produced list was frozen. */
    sourceNodeId: text('source_node_id').notNull(),
    /** The frozen envelope (type, summary, storageUri, sizeBytes, items, inputHash, ...). */
    artifact: jsonb('artifact').notNull(),
    /** How many list items the frozen artifact carries. */
    itemCount: integer('item_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('frozen_lists_workspace_source_idx').on(
      table.workspaceId,
      table.sourceNodeId,
      table.createdAt,
    ),
  ],
);

/**
 * The editable canvas draft, one row per workflow.
 *
 * Separate from `runs` on purpose: a run freezes its graph and blackboard snapshot at
 * trigger time, and an operator editing the canvas while a run is suspended at an
 * approval must not be able to mutate what that run will resume with. `revision` is a
 * compare-and-set token — a save carrying a stale revision is rejected instead of
 * silently overwriting an edit that landed in another tab.
 *
 * `undoSeq` is the cursor into `workbench_undo`: the row at `seq = undoSeq` is the state
 * this draft holds, so undo and redo move the pointer instead of deleting rows.
 */
export const workbenchDrafts = pgTable(
  'workbench_drafts',
  {
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    graph: jsonb('graph').notNull(),
    blackboard: jsonb('blackboard').notNull(),
    /** Canvas card positions. Not part of `GraphIR`: layout is not orchestration. */
    positions: jsonb('positions').notNull().default({}),
    revision: integer('revision').notNull().default(1),
    undoSeq: integer('undo_seq').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.graphId] })],
);

/**
 * The draft's undo stack.
 *
 * It stores whole draft states rather than inverse mutation batches. A private skill
 * variant lives inside the `StepNode` that owns it, so an inverse batch would have to
 * reconstruct a variant body from a diff — and a whole-state row restores the exact body
 * by construction. The rows are bounded by the store, not by this schema.
 */
export const workbenchUndo = pgTable(
  'workbench_undo',
  {
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    /** Monotonic within a workflow; the draft's `undoSeq` points at the newest live one. */
    seq: integer('seq').notNull(),
    graph: jsonb('graph').notNull(),
    blackboard: jsonb('blackboard').notNull(),
    positions: jsonb('positions').notNull().default({}),
    /** The revision this snapshot replaced, kept for the audit trail. */
    revision: integer('revision').notNull(),
    /** Who or what made the change, e.g. `edit` or `agent: whole-graph`. */
    label: text('label').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.graphId, table.seq] }),
    index('workbench_undo_workspace_idx').on(table.workspaceId, table.seq),
  ],
);

/**
 * The workflow index: one row per graph an operator can open.
 *
 * The identifier is `GraphIR.graphId` itself rather than a second id, so a workflow and
 * its draft cannot drift apart. `(workspace_id, updated_at)` is the index `latest` needs
 * to answer "the workflow you were last editing" for a URL that carries no graphId.
 */
export const workflows = pgTable(
  'workflows',
  {
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.graphId] }),
    index('workflows_workspace_updated_idx').on(table.workspaceId, table.updatedAt),
  ],
);

/**
 * One model role's endpoint and key, per workspace.
 *
 * The key is stored as ciphertext and this layer never decrypts it: the encoding is the
 * credential layer's business, and keeping it opaque here means a change to the cipher
 * format needs no migration. `provider` is the role (`agent`, `fast_text`, `image`).
 */
export const providerCredentials = pgTable(
  'provider_credentials',
  {
    workspaceId: text('workspace_id').notNull(),
    provider: text('provider').notNull(),
    protocol: text('protocol').notNull(),
    baseUrl: text('base_url').notNull(),
    apiKeyCiphertext: text('api_key_ciphertext').notNull(),
    defaultModel: text('default_model').notNull(),
    /** Reuse the `agent` role's endpoint and key instead of the columns above. */
    inheritAgent: boolean('inherit_agent').notNull().default(false),
    /**
     * Whether the model can read images, as last probed (Issue #25 Cap1).
     *
     * Three-state so an unclassifiable probe (timeout, 5xx, an unrelated 400) is never
     * mistaken for "no vision". `unknown` is the absence of a verdict, not a negative one.
     */
    supportsVision: text('supports_vision').notNull().default('unknown'),
    advancedParamsJson: jsonb('advanced_params_json').notNull().default({}),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.provider] })],
);

/**
 * A third-party website's browser login profile, one per (workspace, ownerActor, profileKey).
 *
 * Kept strictly separate from `artifacts`: cookies and web storage are authentication
 * credentials, never workflow deliverables or cacheable canvas previews. `ownerActorId` is the
 * operator's `RequestIdentity.actorId` on selfhost and the BetterAuth user id on cloud (M2),
 * so keying by the triple bridges both deployments without a schema rewrite.
 */
export const browserProfiles = pgTable(
  'browser_profiles',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    ownerActorId: text('owner_actor_id').notNull(),
    /** Stable slug referenced by workflows/skills, e.g. "github-research" or "x-main". */
    profileKey: text('profile_key').notNull(),
    displayName: text('display_name').notNull(),
    startUrl: text('start_url').notNull(),
    /** Domain allowlist enforced on every navigation and redirect. */
    allowedDomains: jsonb('allowed_domains').$type<string[]>().notNull().default([]),
    /** Purpose note shown in the settings centre. Editable, never login material (Issue #47). */
    description: text('description'),
    /**
     * The site domains this named account is logged into (Issue #47 3A).
     *
     * Drives the "same registrable domain has >= 2 accounts" ambiguity check. A legacy
     * `auto.<domain>` row carries the bare domain here at migration time.
     */
    domainBindings: jsonb('domain_bindings').$type<string[]>().notNull().default([]),
    /** interactive_local (selfhost) | cloud_handoff (M2 reserved). */
    loginMethod: text('login_method').notNull().default('interactive_local'),
    /** named | auto (legacy `auto.<domain>` session) | device (`device.<domain>` trust row). */
    accountKind: text('account_kind').notNull().default('named'),
    /** pending_login | active | expired | revoked */
    status: text('status').notNull().default('pending_login'),
    /**
     * Self-describing AES-256-GCM ciphertext of `SerializedBrowserState`
     * (`v2-gz:<iv>:<ciphertext>:<authTag>`). Null while pending login, revoked, or offloaded
     * to encrypted object storage (`stateStorageUri`).
     */
    encryptedStateBlob: text('encrypted_state_blob'),
    /** Optional encrypted blob URI (e.g. R2 in M2 when state exceeds the DB threshold). */
    stateStorageUri: text('state_storage_uri'),
    /** Optional managed cloud provider profile id (Hyperbrowser / Browserbase / Steel Cloud). */
    remoteProfileRef: text('remote_profile_ref'),
    /** Monotonic CAS token to prevent lost updates during concurrent re-logins. */
    stateVersion: integer('state_version').notNull().default(0),
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('browser_profiles_owner_key_idx').on(
      table.workspaceId,
      table.ownerActorId,
      table.profileKey,
    ),
    index('browser_profiles_workspace_owner_idx').on(table.workspaceId, table.ownerActorId),
  ],
);

/**
 * Ephemeral browser runtime sessions (settings pre-login and workflow automation runs alike).
 *
 * Tracks provider handles, human-login pause state and wall-clock expiry so orphaned
 * containers or cloud sessions can always be reaped deterministically.
 */
export const browserSessions = pgTable(
  'browser_sessions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    ownerActorId: text('owner_actor_id').notNull(),
    profileId: text('profile_id'),
    /** Null for settings-page pre-login; populated for workflow step executions. */
    runId: text('run_id'),
    nodeId: text('node_id'),
    attempt: integer('attempt'),
    /** automation | human_login */
    mode: text('mode').notNull(),
    /** creating | active | awaiting_human_login | releasing | closed | failed */
    status: text('status').notNull(),
    /** selfhost_playwright | cloud_hyperbrowser | cloud_browserbase | cloud_steel */
    providerKind: text('provider_kind').notNull(),
    /** Container id (selfhost) or remote provider session id (cloud). Never exposed to Skill. */
    providerSessionRef: text('provider_session_ref').notNull(),
    allowedDomains: jsonb('allowed_domains').$type<string[]>().notNull().default([]),
    /** Optional reason / current URL while parked in `awaiting_human_login`. */
    checkpointMeta: jsonb('checkpoint_meta'),
    /**
     * Issue #107 Wave 0: the desensitised four-segment auth-wall evidence for the pause that
     * parked this session. Nullable and additive — older sessions and public skills that ran
     * directly have no evidence. Never raw page text or input values (sanitised upstream).
     */
    authWallEvidence: jsonb('auth_wall_evidence').$type<AuthWallEvidence>(),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('browser_sessions_workspace_status_idx').on(table.workspaceId, table.status),
    index('browser_sessions_run_node_idx').on(table.runId, table.nodeId, table.attempt),
    index('browser_sessions_expires_idx').on(table.status, table.expiresAt),
  ],
);

/**
 * Self-hosted "allow and remember" grants for local/private browser origins.
 *
 * One row per (workspace, ownerActor, origin), where `origin` is normalized to
 * `scheme://host[:port]` (default http/https ports omitted). Kept separate from
 * `browser_profiles` because a local-access grant is an authorization decision, not a login
 * session, and must be listable/revocable without touching encrypted login state.
 */
export const browserLocalAccessGrants = pgTable(
  'browser_local_access_grants',
  {
    workspaceId: text('workspace_id').notNull(),
    ownerActorId: text('owner_actor_id').notNull(),
    /** Normalized `scheme://host[:port]`. */
    origin: text('origin').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('browser_local_access_grants_owner_origin_idx').on(
      table.workspaceId,
      table.ownerActorId,
      table.origin,
    ),
  ],
);

/**
 * Encrypted storage for shared sensitive parameters (Issue #33 V2).
 *
 * A shared parameter marked `secret` never lands in the draft / run / undo JSON — the
 * snapshot carries only a `SecretRef` pointer (vault id + version + filled). This table is
 * that vault: one row per (workspace, vaultId), the value stored as AES-256-GCM ciphertext by
 * the self-hosted adapter. `version` is the CAS token folded into a referencing step's hash,
 * so bumping a secret invalidates exactly the steps that explicitly reference it.
 *
 * The column shape mirrors `provider_credentials`: opaque `ciphertext` that this layer never
 * decrypts (the encoding is the credential layer's business, so a cipher-format change needs
 * no migration), plus `created_at` / `updated_at`.
 */
export const sharedSecretVault = pgTable(
  'shared_secret_vault',
  {
    workspaceId: text('workspace_id').notNull(),
    vaultId: text('vault_id').notNull(),
    /**
     * Human-readable reference for the stored secret.
     *
     * `SecretVaultPort.put` keys solely on `(workspaceId, vaultId)` and does not carry the
     * parameter name, so this mirrors `vault_id`. Kept as its own column to match the
     * reviewed table shape and to leave room for a future param-name binding.
     */
    key: text('key').notNull(),
    /** AES-256-GCM ciphertext; never plaintext. */
    ciphertext: text('ciphertext').notNull(),
    /** Monotonic CAS token; starts at 1 and bumps on every successful `put`. */
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.vaultId] })],
);

/**
 * One background workflow-build job (Issue #35 1B+2B).
 *
 * A job runs independently of any HTTP request so a browser refresh cannot orphan it, and it
 * never writes `workbench_drafts` / `workflows` until it settles — the draft lives in
 * `last_valid_draft` instead, which is exactly what keeps an unfinished build from leaving a
 * half-baked workflow behind. `seq` is the highest published event seq (reconnect `afterSeq`
 * bound); `expires_at` is the post-terminal TTL a `prune()` sweep removes on.
 *
 * No foreign keys, matching the rest of this schema.
 */
export const buildJobs = pgTable(
  'build_jobs',
  {
    creationId: text('creation_id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    instruction: text('instruction').notNull(),
    attachments: jsonb('attachments').notNull().default([]),
    /** queued|running|drafting|repairing|paused_duplicate|paused_max_rounds|completed|stopped|failed|abandoned */
    status: text('status').notNull().default('queued'),
    round: integer('round').notNull().default(0),
    /** Highest event seq published so far. */
    seq: bigint('seq', { mode: 'number' }).notNull().default(0),
    /** Desensitized GraphIR + positions + safe-blackboard snapshot; never plaintext secrets. */
    lastValidDraft: jsonb('last_valid_draft'),
    /** [{round, atMs, validatorReason?, mutationHash?, scrubbedExcerpt, usage}]. */
    roundLog: jsonb('round_log').notNull().default([]),
    failureReason: text('failure_reason'),
    /** Epoch milliseconds. */
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    /** Post-terminal TTL as epoch ms; null while the job is active. */
    expiresAt: bigint('expires_at', { mode: 'number' }),
  },
  (table) => [
    index('build_jobs_ws_status_idx').on(table.workspaceId, table.status, table.updatedAt),
    index('build_jobs_expires_idx').on(table.expiresAt),
  ],
);

/**
 * Per-attempt evidence for Skill evolution (Issue #42).
 *
 * One row per `(run, node, attempt)`: the run's outcome, a compact desensitised
 * `SkillProcessSummary` aggregated from `sandbox_results.process_summary`, and the plain
 * `signals` booleans/counts that `shouldEvolve` (WP4) decides over. Never a raw container
 * log — a secret plaintext or binary payload has no column here to land in.
 */
export const skillRunInsights = pgTable(
  'skill_run_insights',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    /** Per-item insight (Issue #52 stage B); `''` keeps every whole-step key unchanged. */
    itemKey: text('item_key').notNull().default(''),
    attempt: integer('attempt').notNull(),
    skillId: text('skill_id').notNull(),
    skillVersion: text('skill_version').notNull(),
    /** The draft-private variant that ran; null when a public skill ran directly. */
    variantId: text('variant_id'),
    outcome: text('outcome').$type<SkillRunOutcome>().notNull(),
    /** Why this attempt was recorded/considered; null when nothing triggered it. */
    triggerReason: text('trigger_reason'),
    /** Compact container-level process summary (WP4 aggregation). */
    summary: jsonb('summary').$type<SkillProcessSummary>().notNull(),
    signals: jsonb('signals').$type<SkillRunSignals>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One recorded attempt per item; a replayed callback lands on the same key instead of
    // double-counting. `itemKey=''` reduces to the old (run, node, attempt) key.
    uniqueIndex('skill_run_insights_attempt_idx').on(
      table.runId,
      table.nodeId,
      table.itemKey,
      table.attempt,
    ),
    // Insights are read one run at a time when a run finishes.
    index('skill_run_insights_run_idx').on(table.runId),
  ],
);

/**
 * The append-only, sequence-numbered event log for {@link buildJobs}.
 *
 * Kept in its own table (not `canvas_events`) so a build job's phase-level stream never
 * collides with a live run's node-level events. `payload` is the desensitized event body;
 * `phase` is the coarse overall phase at emit time.
 */
export const buildEvents = pgTable(
  'build_events',
  {
    creationId: text('creation_id').notNull(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    /** Epoch milliseconds. */
    ts: bigint('ts', { mode: 'number' }).notNull(),
    /** loading_capabilities|drafting|validating|repairing|finalizing|done */
    phase: text('phase').notNull(),
    kind: text('kind').notNull(),
    /** Desensitized event body. */
    payload: jsonb('payload').notNull(),
  },
  (table) => [primaryKey({ columns: [table.creationId, table.seq] })],
);

/**
 * One Agent single-step edit task (Issue #82).
 *
 * Deliberately parallel to {@link buildJobs} but a separate table (isolated from #35's
 * build tables, zero interaction). A task runs independently of any HTTP request, so closing
 * the drawer or refreshing the page cannot orphan it. Its proposed mutations live in
 * `last_valid_draft`, NOT in `workbench_drafts`/`workflows`, so an unfinished edit never leaves
 * a half-applied workflow behind. `expires_at` is the post-terminal TTL a `prune()` sweep removes on.
 *
 * A partial unique index (`step_edit_tasks_active_node_idx`) enforces "one active task per
 * (graph, node)" — only the statuses a task can legitimately occupy while still alive are
 * indexed, so a new task can be created again once the previous one settles.
 *
 * No foreign keys, matching the rest of this schema.
 */
export const stepEditTasks = pgTable(
  'step_edit_tasks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    nodeId: text('node_id').notNull(),
    /** queued|running|ready|stopping|stopped|failed|paused_repair|applied|abandoned|expired */
    status: text('status').notNull().default('queued'),
    round: integer('round').notNull().default(0),
    /** The draft revision the edit was computed against (apply-time CAS). */
    baseRevision: integer('base_revision').notNull(),
    /** The operator's original natural-language edit instruction. */
    instruction: text('instruction').notNull(),
    /** Issue #95: task origin — 'manual' (#82) or 'failure_diagnosis' (按本次报错调技能). */
    triggerKind: text('trigger_kind').notNull().default('manual'),
    /** Issue #95: failure-diagnosis source run (null for manual tasks). */
    sourceRunId: text('source_run_id'),
    /** Issue #95: failure-diagnosis source attempt (null for manual tasks). */
    sourceAttempt: integer('source_attempt'),
    /** Issue #95: triage verdict snapshot for failure-diagnosis tasks (`{ rootCause, summary, directions }`). */
    diagnosisPlan: jsonb('diagnosis_plan').$type<StepEditDiagnosisPlan>(),
    /** Issue #83 1B: edit the root + downstream subtree (server-computed) instead of one node. */
    syncDownstream: boolean('sync_downstream').notNull().default(false),
    /** Issue #83 1B: apply a validated batch automatically as one undo snapshot. */
    autoApply: boolean('auto_apply').notNull().default(false),
    /** Last validated candidate mutations (GraphMutation[]); empty array = no-op change. */
    lastValidDraft: jsonb('last_valid_draft'),
    /** Issue #83 2A: filename-scoped script patches accompanying `last_valid_draft`. */
    lastValidScriptsPatches: jsonb('last_valid_scripts_patches'),
    /** A one-line summary of the previous draft, carried into `continue`. */
    prevDraftSummary: jsonb('prev_draft_summary'),
    errorCode: text('error_code'),
    /** Epoch milliseconds. */
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    /** Post-terminal TTL as epoch ms; null while the task is active. */
    expiresAt: bigint('expires_at', { mode: 'number' }),
  },
  (table) => [
    // One active task per (graph, node). Only live statuses are indexed, so once a task
    // settles (applied/abandoned/stopped/failed/expired) a fresh task may be created again.
    uniqueIndex('step_edit_tasks_active_node_idx')
      .on(table.graphId, table.nodeId)
      .where(sql`${table.status} IN ('queued','running','paused_repair','stopping','ready','awaiting_input')`),
    index('step_edit_tasks_graph_idx').on(table.graphId, table.status, table.updatedAt),
    index('step_edit_tasks_expires_idx').on(table.expiresAt),
  ],
);

/**
 * The append-only, sequence-numbered event log for {@link stepEditTasks}.
 *
 * Kept in its own table (not `build_events` / `canvas_events`) so a single-step edit's stream
 * never collides with a build job or a live run. `payload` is the desensitized event body;
 * `phase` is the coarse overall phase at emit time. Composite primary key `(task_id, seq)`.
 */
export const stepEditEvents = pgTable(
  'step_edit_events',
  {
    taskId: text('task_id').notNull(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    /** Epoch milliseconds. */
    ts: bigint('ts', { mode: 'number' }).notNull(),
    kind: text('kind').notNull(),
    /** loading_capabilities|drafting|validating|repairing|finalizing|ready */
    phase: text('phase').notNull(),
    /** Desensitized event body. */
    payload: jsonb('payload').notNull(),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.seq] })],
);

/**
 * One standard interaction card (Issue #95).
 *
 * A single row is one card and carries the full state machine (`pending｜submitting｜answered｜
 * applied｜skipped｜superseded｜expired`). Cards are created by the server ONLY after
 * `validateInteractionCard` has cleaned the payload; the model never supplies `id/status/
 * timestamps/ownership`. Two partial-unique-index invariants keep concurrency honest:
 * - `agent_interaction_cards_live_key_idx`: at most one live (`pending/submitting`) card per
 *   `(workspace_id, graph_id, scope, conversation_key, COALESCE(node_id,''))`, so a chat turn / a
 *   step-edit task can never show two live cards at once;
 * - the `step_edit_tasks_active_node_idx` on the task side keeps one active diagnosis task per node.
 *
 * `payload` is the cleaned `InteractionCardV1` (no server fields); `response`/`answer_summary` hold
 * the normalized answer + its deterministic Chinese summary. `error_message` is always a
 * human-readable reason (never raw JSON/stack/secret). `submitting_at` is the submit-lease stamp
 * (>60s stale → recoverable); `consumed_at` marks a chat answer already resumed into a new turn.
 * No foreign keys, matching the rest of this schema.
 */
export const agentInteractionCards = pgTable(
  'agent_interaction_cards',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    /** Empty-canvas chat uses `''`. */
    graphId: text('graph_id').notNull().default(''),
    /** 'chat' | 'step_edit'. */
    scope: text('scope').notNull(),
    /** One of the five card kinds (audit/query only — the real source is `payload.kind`). */
    kind: text('kind').notNull(),
    version: integer('version').notNull().default(1),
    /** pending|submitting|answered|applied|skipped|superseded|expired */
    status: text('status').notNull().default('pending'),
    /** `chat`: graphId ('draft' for an empty canvas); `step_edit`: task_id. */
    conversationKey: text('conversation_key').notNull(),
    nodeId: text('node_id'),
    taskId: text('task_id'),
    runId: text('run_id'),
    toolCallId: text('tool_call_id'),
    /** Cleaned `InteractionCardV1` (no server fields). */
    payload: jsonb('payload').$type<InteractionCardV1>().notNull(),
    /** Normalized `InteractionAnswerV1`. */
    response: jsonb('response').$type<InteractionAnswerV1>(),
    answerSummary: text('answer_summary'),
    proposalId: text('proposal_id'),
    appliedRevision: integer('applied_revision'),
    rerunId: text('rerun_id'),
    errorMessage: text('error_message'),
    submittingAt: bigint('submitting_at', { mode: 'number' }),
    consumedAt: bigint('consumed_at', { mode: 'number' }),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    expiresAt: bigint('expires_at', { mode: 'number' }),
  },
  (table) => [
    // At most one live card per conversation/node; COALESCE(node_id,'') keeps chat cards (null node)
    // subject to the same uniqueness as task-bound cards.
    uniqueIndex('agent_interaction_cards_live_key_idx')
      .on(table.workspaceId, table.graphId, table.scope, table.conversationKey, sql`COALESCE(${table.nodeId}, '')`)
      .where(sql`${table.status} IN ('pending','submitting')`),
    index('agent_interaction_cards_graph_idx').on(table.graphId, table.scope, table.status, table.updatedAt),
    index('agent_interaction_cards_task_idx').on(table.taskId),
    index('agent_interaction_cards_expires_idx').on(table.expiresAt),
  ],
);

/**
 * One node's proposed variant change (Issue #42).
 *
 * `previous_variant` holds the node's complete `{ skillMarkdown, scripts }` snapshot taken
 * before the change; `proposed_variant` the candidate. Keeping the whole snapshot is what
 * makes "restore previous version" a single-node atomic mutation of THIS row's snapshot
 * instead of a global draft undo that would also revert later edits on other nodes.
 *
 * `baseRevision` is the draft revision the proposal was computed against;
 * `preChangeRevision` the revision right before the apply landed (the pushed undo row's
 * revision). `status` is a closed set: `pending` | `applied` | `rejected` | `superseded` |
 * `rolled_back` (a restore marks the applied row `rolled_back` because it is no longer in
 * effect; a newer pending/apply supersedes the older pending row).
 */
export const skillEvolutionProposals = pgTable(
  'skill_evolution_proposals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    nodeId: text('node_id').notNull(),
    baseRevision: integer('base_revision').notNull(),
    preChangeRevision: integer('pre_change_revision').notNull(),
    previousVariant: jsonb('previous_variant').$type<SkillVariantPackage>().notNull(),
    proposedVariant: jsonb('proposed_variant').$type<SkillVariantPackage>().notNull(),
    /** Operator-facing one-line Chinese explanation of the proposal. */
    summary: text('summary').notNull(),
    /**
     * Fingerprint of the run evidence that asked for this evolution (Issue #52 stage B).
     *
     * The absorb queue deduplicates on it: an attempt whose evidence matches an already
     * `applied` proposal for the same node is the same problem revisiting the same version,
     * so it is skipped instead of producing a second, near-identical evolution.
     */
    insightFingerprint: text('insight_fingerprint'),
    /** Read marker for the records drawer (Issue #68); `null` means unread. */
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    /** Step-definition fingerprint when generated; gates accept re-check and fingerprint unlock. */
    definitionFingerprint: text('definition_fingerprint'),
    /**
     * The variant baseline frozen in the run snapshot this proposal came from (Issue #68).
     * `previous_variant` stays the real pre-apply draft package.
     */
    baseVariant: jsonb('base_variant').$type<SkillVariantPackage>(),
    /** Attempt that produced this proposal, pointing at `skill_evolution_attempts.id`. */
    sourceAttemptId: text('source_attempt_id'),
    status: text('status').$type<SkillEvolutionProposalStatus>().notNull().default('pending'),
    /** Where this proposal came from (Issue #146): `auto_evolution` or `step_fix`. */
    origin: text('origin').$type<SkillProposalOrigin>().notNull().default('auto_evolution'),
    /** Why an expired proposal was retired (`superseded_by_user_edit`, ...), when applicable. */
    expiredReason: text('expired_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The panel reads one node's pending/applied proposal; so does the restore lookup.
    index('skill_evolution_proposals_node_status_idx').on(
      table.graphId,
      table.nodeId,
      table.status,
    ),
  ],
);

/**
 * One execution attempt of the evolution engine for a `(run, node, attempt, itemKey)`
 * (Issue #68).
 *
 * Carries the execution state (`running | applied | pending | failed | skipped`), the source
 * run (proposals themselves have no `run_id`), the operator-facing failure/skip reason, gate
 * outcome, and the `insight_fingerprint` the repair brake counts consecutive failures on.
 */
export const skillEvolutionAttempts = pgTable(
  'skill_evolution_attempts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    nodeId: text('node_id').notNull(),
    runId: text('run_id').notNull(),
    attempt: integer('attempt').notNull(),
    itemKey: text('item_key').notNull().default(''),
    status: text('status').$type<SkillEvolutionAttemptStatus>().notNull(),
    reasonCode: text('reason_code'),
    reasonMessage: text('reason_message'),
    gateStatus: text('gate_status'),
    gateSummary: jsonb('gate_summary').$type<Record<string, unknown>>(),
    insightFingerprint: text('insight_fingerprint'),
    rounds: integer('rounds'),
    durationMs: integer('duration_ms'),
    /** Read marker for the records drawer (Issue #68, 0023); `null` means unread. */
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    index('skill_evolution_attempts_graph_node_created_idx').on(
      table.graphId,
      table.nodeId,
      table.createdAt.desc(),
    ),
    index('skill_evolution_attempts_run_idx').on(table.runId),
    index('skill_evolution_attempts_workspace_status_idx').on(table.workspaceId, table.status),
  ],
);

/**
 * The runtime-effective variant of one node in one run (Issue #52 stage B, strategy B).
 *
 * `runs.graph_snapshot` is frozen at trigger time and is never rewritten, so the "newest
 * applied variant" a queued item should inherit lives here instead: one row per
 * `(run_id, node_id)`, written when an evolution lands while the run is still going. The
 * scheduler reads it at the instant a task starts and folds `variant_hash` into that item's
 * `input_hash`; an item that already started never re-reads it.
 *
 * `applied_revision` is the draft revision the variant was written at, and the upsert only
 * moves forward on it (`ON CONFLICT ... DO UPDATE ... WHERE applied_revision < excluded`),
 * which makes an out-of-order or replayed write a no-op without a transaction.
 */
export const runNodeVariantOverrides = pgTable(
  'run_node_variant_overrides',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    /** The evolution proposal whose application produced this variant. */
    proposalId: text('proposal_id'),
    /** `skillVariantHash` of `variant`: the same number `run_items.variant_hash` records. */
    variantHash: text('variant_hash').notNull(),
    /** The complete `SkillVariantOverride` the queued items should run. */
    variant: jsonb('variant').$type<SkillVariantOverride>().notNull(),
    /** Draft revision at which the variant was applied; the order key of the upsert. */
    appliedRevision: integer('applied_revision').notNull().default(0),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.nodeId] }),
    index('run_node_variant_overrides_graph_idx').on(table.graphId, table.nodeId),
  ],
);

/**
 * The single-writer gate for one `(run, node)`'s evolution (Issue #52 stage B).
 *
 * Two items of the same node can finish at nearly the same moment and each request an
 * evolution. Exactly one may execute and write; the others are parked in the absorb queue.
 * The lease is acquired by a single `INSERT ... ON CONFLICT DO UPDATE ... WHERE holder IS NULL
 * OR expired` and released by a holder-checked update, so a crashed writer self-heals after
 * the lease instead of wedging the node forever. No transaction is involved.
 */
export const skillEvolutionClaims = pgTable(
  'skill_evolution_claims',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    /** Holder token of the in-flight writer; `null` means the slot is free. */
    holder: text('holder'),
    acquiredAt: timestamp('acquired_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.runId, table.nodeId] })],
);

/**
 * The absorb queue for one `(run, node)` (Issue #52 stage B).
 *
 * An evolution request that arrives while another one holds the claim is recorded here
 * instead of racing it; when the active writer lands, it drains the queue in order: an
 * attempt whose evidence fingerprint an applied proposal already recorded is marked `deduped`
 * (the same old problem revisiting the fixed version), and anything still open is evolved
 * incrementally on top of the newest variant. `(run_id, node_id, attempt)` is the idempotency
 * key, so a replayed request cannot enqueue twice.
 */
export const skillEvolutionAbsorbPool = pgTable(
  'skill_evolution_absorb_pool',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    /**
     * Per-item identity (Issue #52 stage B review P0-3); `''` keeps the whole-step key.
     *
     * Two items of one node run the same attempt number, so without this column their parked
     * evolution requests collided on the primary key and the second was dropped.
     */
    itemKey: text('item_key').notNull().default(''),
    attempt: integer('attempt').notNull(),
    /** pending | absorbing | absorbed | deduped | skipped */
    status: text('status').notNull().default('pending'),
    /** `insightFingerprint` of the attempt's evidence; the dedupe key. */
    fingerprint: text('fingerprint').notNull(),
    /** Why a drained entry was skipped, for the operator-facing status line. */
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.nodeId, table.itemKey, table.attempt] }),
    index('skill_evolution_absorb_pool_pending_idx').on(
      table.runId,
      table.nodeId,
      table.itemKey,
      table.status,
    ),
  ],
);

/**
 * Global environment variables (Issue #47 §2).
 *
 * One row per (workspace, key). A `secret` row stores only a `vaultId` pointer into
 * `shared_secret_vault` and leaves `plain_value` null; a `plain` row stores its value in
 * `plain_value` and leaves `vault_id` null. `version` is the CAS token that bumps on every
 * successful write and that a referencing step's hash can fold in. The unique `(workspace_id,
 * key)` index is what rejects a duplicate name; the M2 multi-tenant edition widens it to a
 * scope-aware index in #46.
 */
export const workspaceEnvironmentVariables = pgTable(
  'workspace_environment_variables',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    ownerActorId: text('owner_actor_id'),
    /** workspace | personal | team (local always 'workspace'). */
    scope: text('scope').notNull().default('workspace'),
    key: text('key').notNull(),
    /** plain | secret */
    kind: text('kind').notNull(),
    /** ready | pending */
    status: text('status').notNull().default('pending'),
    description: text('description'),
    /** sandbox_env | proxy_injection (local always 'sandbox_env'). */
    deliveryMode: text('delivery_mode').notNull().default('sandbox_env'),
    /** Pointer into `shared_secret_vault` (shaped `env.<uuid>`); null for a plain row. */
    vaultId: text('vault_id'),
    /** The plaintext value of a plain row; null for every secret row. */
    plainValue: text('plain_value'),
    /** Monotonic CAS token; starts at 1 and bumps on every successful write. */
    version: integer('version').notNull().default(1),
    /** user | agent */
    updatedByType: text('updated_by_type').notNull(),
    updatedByActorId: text('updated_by_actor_id').notNull(),
    updatedByWorkflowId: text('updated_by_workflow_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('workspace_env_vars_workspace_key_idx').on(table.workspaceId, table.key),
    index('workspace_env_vars_workspace_idx').on(table.workspaceId),
  ],
);

/**
 * Change history for {@link workspaceEnvironmentVariables} (Issue #47 §2).
 *
 * Records `before_value` / `after_value` **only for plain** variables; a `secret` history row
 * keeps both null forever, so history can never become a plaintext backdoor around the vault.
 * Rows are append-only and read newest-first by `env_id` (and by `key` for the settings view).
 */
export const environmentVariableHistory = pgTable(
  'environment_variable_history',
  {
    id: text('id').primaryKey(),
    /** Owning workspace; every history read is scoped by it (Issue #47 P1-2). */
    workspaceId: text('workspace_id').notNull(),
    /** The `workspace_environment_variables.id` this entry belongs to. */
    envId: text('env_id').notNull(),
    key: text('key').notNull(),
    /** created | updated | rolled_back */
    change: text('change').notNull(),
    /** Previous plain value; null for a secret. */
    beforeValue: text('before_value'),
    /** New plain value; null for a secret. */
    afterValue: text('after_value'),
    /** user | agent */
    sourceType: text('source_type').notNull(),
    sourceActorId: text('source_actor_id').notNull(),
    workflowId: text('workflow_id'),
    version: integer('version').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('environment_variable_history_workspace_key_idx').on(
      table.workspaceId,
      table.key,
      table.at,
    ),
    index('environment_variable_history_env_idx').on(table.envId, table.at),
    index('environment_variable_history_key_idx').on(table.key, table.at),
  ],
);

/**
 * Access audit for environment variables and browser accounts (Issue #47 §2).
 *
 * Append-only. Carries **no value**: `target_key` names the variable / account, `meta` holds
 * only non-sensitive context (reason codes, counts). The composite index matches the settings
 * view's "events for this target, newest first" query.
 */
export const accessAuditEvents = pgTable(
  'access_audit_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    /** user | agent */
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    /** env.list | env.read | env.create | ... | account.delete | proxy.list | ... | proxy.trust.invalidate */
    action: text('action').notNull(),
    /** env_var | browser_account | proxy */
    targetKind: text('target_kind').notNull(),
    /** The variable key or account profileKey. Never a value. */
    targetKey: text('target_key').notNull(),
    runId: text('run_id'),
    workflowId: text('workflow_id'),
    /** Non-sensitive context only. Never a plaintext / ciphertext / login material. */
    meta: jsonb('meta').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('access_audit_events_target_idx').on(
      table.workspaceId,
      table.targetKind,
      table.targetKey,
      table.createdAt,
    ),
  ],
);

/**
 * Run-retention policy (Issue #52 milestone 1 stage A).
 *
 * One row per scope. `workspace_id` plus `graph_id` is the key: an empty `graph_id` (`''`) is
 * the workspace-global default, and a concrete `graph_id` is a per-workflow override. The
 * composite primary key is deliberate — it is what lets a later writer upsert with a single
 * `INSERT ... ON CONFLICT (workspace_id, graph_id) DO UPDATE`, honouring the no-transaction /
 * idempotent-single-statement rule instead of a read-modify-write.
 *
 * `keep_last_n` and `keep_days` are nullable: null means "not configured for this dimension".
 * `permanent` pins every run in scope regardless of the two above. The workdir TTLs bound how
 * long a successful / failed container working directory is kept after the run settles.
 * (`workspace_id` reuses the same text id as every other table; there is no foreign key,
 * matching the rest of this schema.)
 */
export const runRetentionSettings = pgTable(
  'run_retention_settings',
  {
    workspaceId: text('workspace_id').notNull(),
    /** `''` = the workspace-global default; a concrete id narrows the policy to one workflow. */
    graphId: text('graph_id').notNull().default(''),
    keepLastN: integer('keep_last_n'),
    keepDays: integer('keep_days'),
    permanent: boolean('permanent').notNull().default(false),
    /**
     * Explicit opt-in for the automatic sweep (Issue #52 follow-up). Defaults to false so an
     * unconfigured workspace never has its run history, artifacts or workdirs deleted by the
     * boot/hourly `runMaintenance.prune`: the sweep does nothing until the operator saves a
     * policy with this flag on. See {@link RetentionPolicy.autoPruneEnabled}.
     */
    autoPruneEnabled: boolean('auto_prune_enabled').notNull().default(false),
    workdirSuccessTtlHours: integer('workdir_success_ttl_hours').notNull().default(24),
    workdirFailTtlHours: integer('workdir_fail_ttl_hours').notNull().default(168),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.graphId] })],
);

/**
 * One configured proxy node (Issue #57 M1).
 *
 * `protocol` is a closed set of transport protocols (see `ProxyProtocol` in `@secondloop/core`),
 * stored as text like every other status field in this schema (no pg enum). Credentials are
 * **never** stored here: `vault_id` points into `shared_secret_vault`, encrypted under AAD
 * `(workspaceId, vaultId)`. `remote_dns` is the transparency flag for a remote third-party
 * proxy that resolves DNS at its side. The unique `(workspace_id, name)` index rejects a
 * duplicate node name within a workspace.
 */
export const proxyNodes = pgTable(
  'proxy_nodes',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    name: text('name').notNull(),
    protocol: text('protocol').$type<ProxyProtocol>().notNull(),
    host: text('host').notNull(),
    port: integer('port').notNull(),
    /** Pointer into `shared_secret_vault` (AAD `(workspace_id, vault_id)`); null when no auth. */
    vaultId: text('vault_id'),
    /** True when DNS is resolved by a remote third-party proxy. */
    remoteDns: boolean('remote_dns').notNull().default(false),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    enabled: boolean('enabled').notNull().default(true),
    /** unknown | healthy | unhealthy */
    health: text('health').$type<ProxyHealth>().notNull().default('unknown'),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('proxy_nodes_workspace_name_idx').on(table.workspaceId, table.name),
    index('proxy_nodes_workspace_enabled_idx').on(table.workspaceId, table.enabled),
  ],
);

/**
 * One proxy pool (Issue #57 M1).
 *
 * `mode` selects a static multi-node pool (`static_nodes`) or a dynamic sticky gateway template
 * (`dynamic_template`, which binds a single `template_node_id` and derives the session username
 * from `session_username_template`). `sticky_window_sec` is the sticky-session window; the
 * `on_node_failure` policy decides whether an eviction invalidates device trust or fails the
 * run outright (never a silent direct fallback).
 */
export const proxyPools = pgTable(
  'proxy_pools',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    name: text('name').notNull(),
    mode: text('mode').$type<ProxyPoolMode>().notNull().default('static_nodes'),
    templateNodeId: text('template_node_id'),
    sessionUsernameTemplate: text('session_username_template'),
    strategy: text('strategy').$type<ProxyPoolStrategy>().notNull().default('rendezvous'),
    stickyWindowSec: integer('sticky_window_sec').notNull().default(86_400),
    onNodeFailure: text('on_node_failure')
      .$type<ProxyOnNodeFailure>()
      .notNull()
      .default('switch_with_trust_invalidation'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('proxy_pools_workspace_enabled_idx').on(table.workspaceId, table.enabled)],
);

/**
 * A static pool's membership (Issue #57 M1).
 *
 * Explicitly-named composite primary key `(pool_id, node_id)` so a single `INSERT ... ON
 * CONFLICT` upsert can carry a member's weight/position. `workspace_id` is carried on every
 * table for tenant scoping.
 */
export const proxyPoolNodes = pgTable(
  'proxy_pool_nodes',
  {
    poolId: text('pool_id').notNull(),
    nodeId: text('node_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    weight: integer('weight').notNull().default(1),
    position: integer('position').notNull().default(0),
  },
  (table) => [
    primaryKey({
      name: 'proxy_pool_nodes_pool_id_node_id_pk',
      columns: [table.poolId, table.nodeId],
    }),
    index('proxy_pool_nodes_pool_idx').on(table.workspaceId, table.poolId),
  ],
);

/**
 * A per-site or global egress rule (Issue #57 M1).
 *
 * `scope = 'domain'` matches `pattern` (a registrable domain or `*.domain`); `scope = 'global'`
 * is the workspace default. `target_kind` is `direct | node | pool` and `target_id` names the
 * node/pool when applicable. `humanize_pacing` turns on light human-paced interaction for the
 * site; `trust_cookie_domains` lists extra domains whose device-trust cookies are retained.
 * Lower `position` wins when several rules match.
 */
export const proxyRules = pgTable(
  'proxy_rules',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    scope: text('scope').$type<ProxyRuleScope>().notNull().default('domain'),
    pattern: text('pattern').notNull().default(''),
    targetKind: text('target_kind').$type<ProxyEgressKind>().notNull().default('direct'),
    targetId: text('target_id'),
    humanizePacing: boolean('humanize_pacing').notNull().default(false),
    trustCookieDomains: jsonb('trust_cookie_domains').$type<string[]>().notNull().default([]),
    enabled: boolean('enabled').notNull().default(true),
    position: integer('position').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('proxy_rules_workspace_scope_idx').on(table.workspaceId, table.scope, table.position),
  ],
);

/**
 * A resolved sticky binding for one subject within a pool's window (Issue #57 M1).
 *
 * `subject_key` is the device-trust / account key, `sticky_key` the derived HMAC, `window_id` the
 * `floor(now / windowMs)` bucket. `state = 'stale'` marks a binding whose device-trust key was
 * invalidated by a node switch. The unique index is the sticky-session identity; `pool_id` is
 * part of it, so it is NOT NULL. `node_id` records the currently selected node (nullable while
 * a dynamic-template pool derives one per session).
 */
export const proxyBindings = pgTable(
  'proxy_bindings',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    subjectKey: text('subject_key').notNull(),
    poolId: text('pool_id').notNull(),
    nodeId: text('node_id'),
    stickyKey: text('sticky_key').notNull(),
    windowId: bigint('window_id', { mode: 'number' }).notNull(),
    state: text('state').$type<ProxyBindingState>().notNull().default('active'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('proxy_bindings_scope_idx').on(
      table.workspaceId,
      table.subjectKey,
      table.poolId,
      table.windowId,
    ),
  ],
);

/**
 * One connectivity probe result for a proxy node (Issue #57 M1).
 *
 * Append-only evidence behind the card's health light and latency; `stage` names the dial step
 * that settled the probe and `message` is the operator-facing Chinese reason on failure. Never
 * carries a credential.
 */
export const proxyTestResults = pgTable(
  'proxy_test_results',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    nodeId: text('node_id').notNull(),
    ok: boolean('ok').notNull(),
    latencyMs: integer('latency_ms'),
    stage: text('stage').$type<ProxyProbeStage>().notNull(),
    message: text('message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('proxy_test_results_node_idx').on(table.workspaceId, table.nodeId, table.createdAt),
  ],
);

/**
 * Workspace-level proxy / anti-bot policy (Issue #57 M1 increment).
 *
 * The settings-centre section's top bar needs a workspace singleton: the global default egress,
 * the operator's desktop/headful *intent* (headful_mode_ack — the effective mode is still the
 * deployment's `BROWSER_MODE` env) and the workspace-wide light human-paced interaction default.
 * One row per workspace, so `workspace_id` is the primary key.
 */
export const browserAntibotSettings = pgTable('browser_antibot_settings', {
  workspaceId: text('workspace_id').primaryKey(),
  defaultEgressKind: text('default_egress_kind')
    .$type<ProxyEgressKind>()
    .notNull()
    .default('direct'),
  defaultEgressTargetId: text('default_egress_target_id'),
  /** Operator intent only; the effective desktop mode is still decided by `BROWSER_MODE`. */
  headfulModeAck: boolean('headful_mode_ack').notNull().default(false),
  humanizeDefault: boolean('humanize_default').notNull().default(false),
  /**
   * Workspace browser concurrency ceiling (Issue #158). NULL follows the deployment default
   * (`SECONDLOOP_BROWSER_MAX_CONCURRENCY`, default 2); non-null is validated to 1..8.
   */
  browserMaxConcurrency: integer('browser_max_concurrency'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A configured provider channel (Issue #62, migration 0021).
 *
 * One row per channel per workspace; `name` is unique within the workspace so two "OpenAI 官方"
 * channels cannot be confused. The API key is stored only as ciphertext (`credential-crypto`'s
 * AES-256-GCM, purpose `provider-credentials`), which is why it can be copied verbatim from the
 * legacy `provider_credentials` table with no decryption during migration.
 */
export const providers = pgTable(
  'providers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: text('workspace_id').notNull(),
    name: text('name').notNull(),
    protocol: text('protocol').$type<ProviderProtocol>().notNull(),
    baseUrl: text('base_url').notNull(),
    apiKeyCiphertext: text('api_key_ciphertext').notNull().default(''),
    enabled: boolean('enabled').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('providers_workspace_name_idx').on(table.workspaceId, table.name)],
);

/**
 * One model under a provider (Issue #62, migration 0021).
 *
 * `kind` is one of the five frozen model kinds (2A), though only `llm`/`image` are exercised this
 * cycle. `protocolOverride` is the single-model protocol override (1A): null means inherit the
 * provider's protocol; a value lets one relay host mix protocols under one base URL + key.
 * `capabilitiesJson`/`defaultsJson` are opaque JSON so the five-kind shape can grow without a
 * migration. `visionState` is the three-state probe verdict, reset to `unknown` when the
 * protocol/base URL/key/model id changes.
 */
export const models = pgTable(
  'models',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: text('workspace_id').notNull(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => providers.id, { onDelete: 'restrict' }),
    modelKey: text('model_key').notNull(),
    displayName: text('display_name').notNull(),
    kind: text('kind').$type<ModelKind>().notNull(),
    protocolOverride: text('protocol_override').$type<ProviderProtocol>(),
    capabilitiesJson: jsonb('capabilities_json')
      .$type<ModelCapabilities>()
      .notNull()
      .default({} as ModelCapabilities),
    defaultsJson: jsonb('defaults_json')
      .$type<{ reasoningEffort?: ReasoningEffort; temperature?: number }>()
      .notNull()
      .default({}),
    purposeNote: text('purpose_note'),
    visionState: text('vision_state').$type<VisionState>().notNull().default('unknown'),
    enabled: boolean('enabled').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('models_provider_key_kind_idx').on(table.providerId, table.modelKey, table.kind),
    index('models_workspace_kind_enabled_idx').on(table.workspaceId, table.kind, table.enabled),
  ],
);

/**
 * The workspace's default model per kind (Issue #62, migration 0021).
 *
 * One row per workspace. `llmModelId` is application-required but not enforced here; the other
 * four are reserved (2A) and stay null this cycle. `on delete set null` means deleting a model
 * clears the default rather than blocking the delete — letting the route surface a clear
 * "default required" error is friendlier than a foreign-key failure.
 */
export const workspaceModelDefaults = pgTable('workspace_model_defaults', {
  workspaceId: text('workspace_id').primaryKey(),
  llmModelId: uuid('llm_model_id').references(() => models.id, { onDelete: 'set null' }),
  imageModelId: uuid('image_model_id').references(() => models.id, { onDelete: 'set null' }),
  ttsModelId: uuid('tts_model_id').references(() => models.id, { onDelete: 'set null' }),
  asrModelId: uuid('asr_model_id').references(() => models.id, { onDelete: 'set null' }),
  videoModelId: uuid('video_model_id').references(() => models.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One workspace-level MCP server (Issue #89, migration 0027).
 *
 * `config` holds only non-sensitive connection detail (`command`/`args`/`cwd` for `stdio`,
 * `url`/`headersRefs`/`oauthConnectionId` for remote); every secret is a pointer in
 * `credential_refs` (mirrored from `mcp_server_credentials`). `version` is the CAS token bumped
 * on every write and frozen into `runs.mcp_snapshot.config_version`. `(workspace_id, name)` is
 * unique so a JSON import can detect a same-name collision. No foreign keys, matching the rest
 * of this schema.
 */
export const mcpServers = pgTable(
  'mcp_servers',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    scope: text('scope').$type<McpServerScope>().notNull().default('workspace'),
    name: text('name').notNull(),
    description: text('description'),
    transport: text('transport').$type<McpTransportKind>().notNull(),
    /** Non-sensitive connection detail only — never a plaintext credential. */
    config: jsonb('config').$type<McpServerConfig>().notNull(),
    /** Credential pointers (`env:NAME` / `header:Name` / `oauth:*` slots), never plaintext. */
    credentialRefs: jsonb('credential_refs')
      .$type<McpCredentialSlot[]>()
      .notNull()
      .default([] as McpCredentialSlot[]),
    enabled: boolean('enabled').notNull().default(true),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('mcp_servers_workspace_name_idx').on(table.workspaceId, table.name)],
);

/**
 * One credential slot of an MCP server (Issue #89, migration 0027).
 *
 * PK `(workspace_id, server_id, slot)`. `kind === 'vault'` points at an encrypted
 * `shared_secret_vault` row (`vault_id` shaped `mcp.<uuid>`); `kind === 'env'` reads the process
 * env var named by the slot. No `value` column: a plaintext credential never lands here.
 */
export const mcpServerCredentials = pgTable(
  'mcp_server_credentials',
  {
    workspaceId: text('workspace_id').notNull(),
    serverId: text('server_id').notNull(),
    /** `env:NAME` | `header:Name` | `oauth:access` | `oauth:refresh` | `oauth:client_secret`. */
    slot: text('slot').notNull(),
    kind: text('kind').$type<'vault' | 'env'>().notNull(),
    /** Source workspace env key when an `env:<TARGET>` slot aliases a differently named key. */
    envKey: text('env_key'),
    /** Pointer into `shared_secret_vault` (`mcp.<uuid>`); null for a `kind === 'env'` slot. */
    vaultId: text('vault_id'),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.serverId, table.slot] })],
);

/**
 * The cached tool catalogue of one MCP server (Issue #89, migration 0027).
 *
 * PK `(workspace_id, server_id, tool_name)`. Refreshed by a `tools/list` probe and invalidated
 * on `notifications/tools/list_changed`. `schema_hash`/`server_version` let the preflight fold a
 * stable drift signature without re-reading the live schema; `enabled` is the per-tool "允许 AI
 * 使用" switch; `last_error` keeps the last probe failure for the settings card.
 */
export const mcpTools = pgTable(
  'mcp_tools',
  {
    workspaceId: text('workspace_id').notNull(),
    serverId: text('server_id').notNull(),
    toolName: text('tool_name').notNull(),
    title: text('title'),
    description: text('description'),
    inputSchema: jsonb('input_schema')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({} as Record<string, unknown>),
    outputSchema: jsonb('output_schema').$type<Record<string, unknown> | null>(),
    annotations: jsonb('annotations').$type<Record<string, unknown> | null>(),
    schemaHash: text('schema_hash'),
    serverVersion: integer('server_version'),
    enabled: boolean('enabled').notNull().default(true),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    lastError: text('last_error'),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.serverId, table.toolName] })],
);

/**
 * Issue #107 Wave 0: one immutable, content-addressed skill version.
 *
 * `id` is `computeSkillVersionId(graphId, nodeId, contentHash)` and `contentHash` is
 * `skillVariantHash(variant)`, so the same body always maps to the same row and registering it
 * twice is an idempotent no-op. A version is never mutated — only its `status` advances through
 * `candidate → trial → canary → active → retired/rolled_back`. `variant` may be absent for a
 * public skill that ran directly (older runs), matching the nullable long-term-sample columns.
 */
export const skillVersions = pgTable(
  'skill_versions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    nodeId: text('node_id').notNull(),
    contentHash: text('content_hash').notNull(),
    parentVersionId: text('parent_version_id'),
    /** candidate | trial | canary | active | retired | rolled_back */
    status: text('status').$type<SkillVersionStatus>().notNull().default('candidate'),
    /** Where this version came from (Issue #146). */
    origin: text('origin').$type<SkillVersionOrigin>().notNull().default('auto_evolution'),
    skillId: text('skill_id'),
    baseSkillVersion: text('base_skill_version'),
    variant: jsonb('variant').$type<SkillVariantPackage>(),
    summary: text('summary'),
    sourceProposalId: text('source_proposal_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
  },
  (table) => [
    // Content-addressing: one row per concrete body on a node.
    uniqueIndex('skill_versions_content_idx').on(table.graphId, table.nodeId, table.contentHash),
    index('skill_versions_node_status_idx').on(table.graphId, table.nodeId, table.status),
    // At most one `active` version per node, enforced by the DB (Issue #146).
    uniqueIndex('skill_versions_active_node_idx')
      .on(table.workspaceId, table.graphId, table.nodeId)
      .where(sql`${table.status} = 'active'`),
  ],
);

/**
 * Issue #107 Wave 0: the single-active pointer for one `(workspace, graph, node)`.
 *
 * `active_version_id` is the sole authority on "which version is live"; `epoch` is the CAS
 * token that makes a pointer advance atomic without a transaction. The anti-oscillation freeze
 * fields and `rolled_back_to_version_id` live here too, so a node's whole evolution control
 * state is one row — no more ambiguous multi-`applied` competition.
 */
export const skillVersionPointers = pgTable(
  'skill_version_pointers',
  {
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    nodeId: text('node_id').notNull(),
    activeVersionId: text('active_version_id'),
    epoch: integer('epoch').notNull().default(0),
    evolutionFrozenAt: timestamp('evolution_frozen_at', { withTimezone: true }),
    evolutionFrozenUntil: timestamp('evolution_frozen_until', { withTimezone: true }),
    evolutionFrozenReason: text('evolution_frozen_reason'),
    rolledBackToVersionId: text('rolled_back_to_version_id'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.graphId, table.nodeId] }),
  ],
);

/**
 * Issue #107 Wave 0: long-term, attempt-level outcome samples, exempt from `run-cleanup`.
 *
 * `run_id` is provenance only — never a deletion key — so a version's sample history survives
 * the runs that produced it. `content_hash`/`version_id` and every usage metric are nullable so
 * a public skill that ran directly (no private variant, older run) still records. `id` is the
 * deterministic `svs:<runId>:<nodeId>:<itemKey>:<attempt>` key, so a replayed callback cannot
 * double-count.
 */
export const skillVersionSamples = pgTable(
  'skill_version_samples',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    nodeId: text('node_id').notNull(),
    contentHash: text('content_hash'),
    versionId: text('version_id'),
    runId: text('run_id').notNull(),
    itemKey: text('item_key').notNull().default(''),
    attempt: integer('attempt').notNull(),
    skillId: text('skill_id').notNull(),
    skillVersion: text('skill_version').notNull(),
    outcome: text('outcome').$type<SkillRunOutcome>().notNull(),
    failureCategory: text('failure_category').$type<SkillSampleFailureCategory>(),
    durationMs: integer('duration_ms'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    sandboxSeconds: doublePrecision('sandbox_seconds'),
    modelCalls: integer('model_calls'),
    stepCount: integer('step_count'),
    retries: integer('retries'),
    signals: jsonb('signals').$type<SkillRunSignals>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('skill_version_samples_attempt_idx').on(
      table.runId,
      table.nodeId,
      table.itemKey,
      table.attempt,
    ),
    index('skill_version_samples_version_idx').on(table.versionId, table.createdAt),
    index('skill_version_samples_node_idx').on(table.graphId, table.nodeId, table.createdAt),
  ],
);

/**
 * Issue #107 Wave 0: one controlled trial of a candidate version against the live graph.
 *
 * `mode` is `shadow` (observe only) or `nextN` (run the candidate on the next N items);
 * `status` runs `pending → running → succeeded|failed|timed_out|budget_exceeded|cancelled|expired`.
 * `budget`/`safety` snapshot the guardrails the trial ran under; `run_ids` lists the runs it
 * consumed. The route layer (A3) drives the status machine — this table only persists it.
 */
export const skillVersionTrials = pgTable(
  'skill_version_trials',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    nodeId: text('node_id').notNull(),
    candidateVersionId: text('candidate_version_id').notNull(),
    baselineVersionId: text('baseline_version_id'),
    sourceRunId: text('source_run_id'),
    mode: text('mode').$type<SkillVersionTrialMode>().notNull(),
    status: text('status').$type<SkillVersionTrialStatus>().notNull(),
    targetSamples: integer('target_samples').notNull(),
    completedSamples: integer('completed_samples').notNull().default(0),
    runIds: jsonb('run_ids').$type<string[]>().notNull().default([]),
    budget: jsonb('budget').$type<Record<string, unknown>>(),
    safety: jsonb('safety').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    index('skill_version_trials_node_status_idx').on(table.graphId, table.nodeId, table.status),
  ],
);

/**
 * Issue #107 Wave 0: the append-only version audit timeline.
 *
 * `kind` is the closed event set (`registered|trial_started|trial_passed|trial_failed|promoted|
 * canary_started|degraded|rolled_back|retired`); `actor` records whether it was automatic or a
 * manual operator action, and `detail` carries the desensitised context. No foreign keys, like
 * the rest of the schema.
 */
export const skillVersionEvents = pgTable(
  'skill_version_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    graphId: text('graph_id').notNull(),
    nodeId: text('node_id').notNull(),
    versionId: text('version_id'),
    baselineVersionId: text('baseline_version_id'),
    kind: text('kind').$type<SkillVersionEventKind>().notNull(),
    actor: text('actor').$type<'auto' | 'manual'>(),
    detail: jsonb('detail').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('skill_version_events_node_created_idx').on(
      table.graphId,
      table.nodeId,
      table.createdAt,
    ),
    index('skill_version_events_version_created_idx').on(table.versionId, table.createdAt),
  ],
);

/** Issue #181: durable events consumed by the in-process workflow scheduler. */
export const workflowEvents = pgTable(
  'workflow_events',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    data: jsonb('data').$type<unknown>().notNull(),
    ts: bigint('ts', { mode: 'number' }).notNull(),
    dedupeKey: text('dedupe_key').unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
  },
  (table) => [
    index('workflow_events_name_ts_idx').on(table.name, table.ts),
    index('workflow_events_undispatched_ts_idx')
      .on(table.ts, table.createdAt, table.id)
      .where(sql`${table.dispatchedAt} IS NULL`),
  ],
);

/** Issue #181: one invocation of a registered workflow function. */
export const workflowRuns = pgTable(
  'workflow_runs',
  {
    id: text('id').primaryKey(),
    functionId: text('function_id').notNull(),
    triggerEventId: text('trigger_event_id'),
    triggerEventName: text('trigger_event_name').notNull(),
    eventData: jsonb('event_data').$type<unknown>().notNull(),
    concurrencyKey: text('concurrency_key'),
    status: text('status').notNull(),
    attempts: integer('attempts').notNull().default(0),
    maxRetries: integer('max_retries').notNull().default(2),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull().defaultNow(),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastError: text('last_error'),
    cancelReason: text('cancel_reason'),
    output: jsonb('output').$type<unknown>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    index('workflow_runs_status_next_idx').on(table.status, table.nextRunAt),
    index('workflow_runs_fn_concurrency_idx').on(
      table.functionId,
      table.concurrencyKey,
      table.status,
    ),
    uniqueIndex('workflow_runs_fn_trigger_event_idx')
      .on(table.functionId, table.triggerEventId)
      .where(sql`${table.triggerEventId} IS NOT NULL`),
  ],
);

/** Issue #181: memoized `step.run` outputs, scoped to one workflow run. */
export const workflowSteps = pgTable(
  'workflow_steps',
  {
    runId: text('run_id').notNull(),
    stepId: text('step_id').notNull(),
    output: jsonb('output').$type<unknown>().notNull(),
    status: text('status').notNull().default('completed'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'workflow_steps_run_id_step_id_pk',
      columns: [table.runId, table.stepId],
    }),
  ],
);

/** Issue #181: durable `step.waitForEvent` registrations. */
export const workflowWaits = pgTable(
  'workflow_waits',
  {
    runId: text('run_id').notNull(),
    stepId: text('step_id').notNull(),
    eventName: text('event_name').notNull(),
    conditionIf: text('condition_if'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    status: text('status').notNull(),
    matchedEventId: text('matched_event_id'),
    matchedEvent: jsonb('matched_event').$type<unknown>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({
      name: 'workflow_waits_run_id_step_id_pk',
      columns: [table.runId, table.stepId],
    }),
    index('workflow_waits_status_event_idx').on(table.status, table.eventName),
    index('workflow_waits_status_expires_idx').on(table.status, table.expiresAt),
  ],
);

/** Issue #181: cron schedule state, one row per `(function, expression)`. */
export const workflowCronTicks = pgTable(
  'workflow_cron_ticks',
  {
    functionId: text('function_id').notNull(),
    cronExpr: text('cron_expr').notNull(),
    lastSlotTs: bigint('last_slot_ts', { mode: 'number' }).notNull(),
    nextSlotTs: bigint('next_slot_ts', { mode: 'number' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'workflow_cron_ticks_function_id_cron_expr_pk',
      columns: [table.functionId, table.cronExpr],
    }),
  ],
);
