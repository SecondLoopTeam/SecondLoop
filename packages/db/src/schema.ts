import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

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
    status: text('status').notNull(),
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
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('artifacts_cache_idx').on(table.workspaceId, table.inputHash),
    index('artifacts_run_idx').on(table.runId, table.nodeId),
  ],
);

export const activeJobs = pgTable(
  'active_jobs',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    attempt: integer('attempt').notNull(),
    jobId: text('job_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.nodeId] })],
);

export const approvals = pgTable(
  'approvals',
  {
    runId: text('run_id').notNull(),
    nodeId: text('node_id').notNull(),
    attempt: integer('attempt').notNull(),
    decision: text('decision').notNull(),
    selectedBranchNodeId: text('selected_branch_node_id'),
    annotations: text('annotations'),
    revisionInstruction: text('revision_instruction'),
    actorId: text('actor_id').notNull(),
    /** Replaying the same key must not produce a second decision. */
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.nodeId, table.attempt] }),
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
    attempt: integer('attempt').notNull(),
    /** A replayed callback carries the same key and must not apply twice. */
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status').notNull(),
    artifacts: jsonb('artifacts').notNull().default([]),
    usage: jsonb('usage'),
    error: text('error'),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One delivery per (run, node, attempt): a node that timed out and was retried
    // gets a fresh attempt number, so this never swallows a legitimate second result.
    uniqueIndex('sandbox_results_attempt_idx').on(table.runId, table.nodeId, table.attempt),
    uniqueIndex('sandbox_results_idempotency_idx').on(table.idempotencyKey),
    index('sandbox_results_run_idx').on(table.runId),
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
    advancedParamsJson: jsonb('advanced_params_json').notNull().default({}),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.provider] })],
);
