import type { BrowserCheckpointKind } from './browser.js';
import type { StepCheckpointKind } from './step-control.js';

/**
 * Shared wire contract for the local "migrate from an external assistant" channel (Issue #203).
 *
 * The channel lives entirely in the desktop control plane's memory: its bearer token is
 * returned once at start and never appears in a status snapshot. These types are the single
 * vocabulary shared by the control plane, the Electron bridge and the Web UI.
 *
 * Pure TypeScript only — no Node builtins, no database, no crypto.
 */

/** What the in-memory channel is allowed to touch for this session. */
export type MigrationChannelScope =
  | { mode: 'create_only' }
  | { mode: 'locked_workflow'; graphId: string };

/** One human-readable entry in the channel activity feed. */
export interface MigrationActivityItem {
  id: string;
  kind:
    | 'connected'
    | 'workflow_created'
    | 'draft_updated'
    | 'secret_imported'
    | 'trial_started'
    | 'trial_step'
    | 'trial_waiting_human'
    | 'trial_succeeded'
    | 'trial_failed'
    | 'trial_circuit_open';
  message: string;
  /** ISO-8601 timestamp. */
  timestamp: string;
  graphId?: string;
  runId?: string;
}

/** Compact summary of one workflow created or updated through the migration channel. */
export interface MigrationWorkflowSummary {
  graphId: string;
  title: string;
  stepCount: number;
  /** ISO-8601 timestamp. */
  updatedAt: string;
  lastTrialStatus?: string;
}

/**
 * Current channel snapshot returned to the desktop shell and UI.
 *
 * Deliberately carries no `token`: the plaintext bearer token is only returned once by
 * `MigrationStartResult` and never persisted or echoed in status polls.
 */
export interface MigrationChannelStatus {
  enabled: boolean;
  port: number | null;
  baseUrl: string | null;
  scope: MigrationChannelScope;
  allowedGraphIds: string[];
  connected: boolean;
  activeTrialCount: number;
  trialAttempts: number;
  consecutiveFailures: number;
  trialCircuitOpen: boolean;
  trialCircuitReason?: string;
  recentActivities: MigrationActivityItem[];
  migratedWorkflows: MigrationWorkflowSummary[];
  /** ISO-8601 timestamp when the current channel was started, or `null` while stopped. */
  createdAt: string | null;
}

/** Live event streamed from the control plane to the desktop shell / UI. */
export type MigrationEvent =
  | { kind: 'channel_changed'; status: MigrationChannelStatus }
  | { kind: 'workflow_created'; graphId: string; workflow: MigrationWorkflowSummary }
  | { kind: 'draft_updated'; graphId: string; workflow: MigrationWorkflowSummary }
  | { kind: 'secret_imported'; targetKey: string; graphId?: string }
  | { kind: 'trial_started'; graphId: string; runId: string }
  | { kind: 'trial_updated'; graphId: string; runId: string; status: string }
  | { kind: 'trial_blocked'; graphId?: string; runId?: string; reason: string; code?: string };

/** Payload delivered when a system notification is clicked and the main window focuses a node. */
export interface MigrationDeepLinkPayload {
  graphId?: string;
  runId?: string;
  nodeId?: string;
  checkpointKind?: BrowserCheckpointKind | StepCheckpointKind;
  browserSessionId?: string;
}

/**
 * Result of starting the in-memory migration channel.
 *
 * `token` is only returned here to the trusted desktop shell, which hands it to the User to
 * paste into the external assistant via `guideText`; it never enters channel status snapshots.
 */
export interface MigrationStartResult {
  status: MigrationChannelStatus;
  token: string;
  guideText: string;
}

/** Request to import one secret directly from the desktop clipboard into the workspace vault. */
export interface MigrationClipboardSecretImportRequest {
  targetKey: string;
  graphId?: string;
}

/**
 * Result of a clipboard secret import.
 *
 * No plaintext ever travels back; the flags only tell the drawer the target is ready and that
 * the system clipboard still contains the secret so it can prompt the operator to clear it.
 */
export interface MigrationClipboardSecretImportResult {
  targetKey: string;
  kind: 'secret';
  status: 'ready';
  filled: true;
  clipboardStillContainsSecret: true;
}
