import { Inngest } from 'inngest';
import type { ArtifactEnvelope, TrialScope } from '@secondloop/core';
import type { InngestConfig } from '../config.js';

/**
 * The Inngest client and the event names the control plane exchanges with it.
 *
 * Two operational facts from the Week 1 probes shape this module:
 *
 * - The event key must equal the server's `--event-key`. A mismatch is not an
 *   error: sends are rejected with 401 and the run simply sits in `Running` with
 *   no other symptom, so the key is threaded through `InngestConfig` rather than
 *   read from an ambient environment variable.
 * - The signing key must be byte-identical on both sides for the same reason.
 */

/** A run was created; carries the frozen snapshots so a replay needs no extra read. */
export const RUN_REQUESTED_EVENT = 'secondloop/run.requested';

/** A human decided at a checkpoint. */
export const APPROVAL_SUBMITTED_EVENT = 'secondloop/approval.submitted';

/** A sandbox reported its result over the HMAC-signed callback. */
export const SANDBOX_RESULT_EVENT = 'secondloop/sandbox.result';

/** A human asked to stop a run entirely. Inngest's `cancelOn` matches on this. */
export const RUN_ABORTED_EVENT = 'secondloop/run.aborted';

export interface RunRequestedData {
  runId: string;
  workspaceId: string;
  startNodeIds?: string[];
  /** Mirrors `TriggerRunParams.scope`; absent means `downstream`. */
  scope?: 'single' | 'downstream';
  /** Mirrors `TriggerRunParams.baseRunId`; the run a partial re-run continues. */
  baseRunId?: string;
  /** 镜像 `TriggerRunParams.revisionInstruction`；带修改意见重试。 */
  revisionInstruction?: string;
  /** 镜像 `TriggerRunParams.humanRelay`；人工接力替代产物。 */
  humanRelay?: { nodeId: string; artifact: ArtifactEnvelope };
  /** 镜像 `TriggerRunParams.trialScope`；试跑抽样范围。 */
  trialScope?: TrialScope;
  /** 镜像 `TriggerRunParams.itemSeedKeys`；仅重试失败项种子。 */
  itemSeedKeys?: string[];
  /** 镜像 `TriggerRunParams.frozenLists`；冻结列表引用。 */
  frozenLists?: Record<string, string>;
  /** 镜像 `TriggerRunParams.forceExecuteNodeIds`；仅这些步骤绕过自身结果缓存。 */
  forceExecuteNodeIds?: readonly string[];
}

export interface ApprovalSubmittedData {
  runId: string;
  nodeId: string;
  /** Per-item checkpoint identity (Issue #52 stage B); absent for whole-step signals. */
  itemKey?: string;
  attempt: number;
  decision: 'approve' | 'reject' | 'branch_select' | 'exclude';
  actorId: string;
  idempotencyKey: string;
  selectedBranchNodeId?: string;
  annotations?: string;
  revisionInstruction?: string;
}

export interface SandboxResultData {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Per-item identity (Issue #52 stage B); absent for whole-step callbacks. */
  itemKey?: string;
  idempotencyKey: string;
  status: 'succeeded' | 'failed' | 'timed_out' | 'aborted';
  error?: string;
}

export function createInngestClient(config: InngestConfig): Inngest {
  return new Inngest({
    id: config.appId,
    eventKey: config.eventKey,
    signingKey: config.signingKey,
    baseUrl: config.baseUrl,
    // The self-hosted server has no signed webhook round-trip to Cloud, so SDK
    // dev-mode shortcuts (local URL discovery, signature skipping) must stay off.
    isDev: false,
  });
}

/**
 * The event payload for a human signal.
 *
 * `sendHumanSignal` persists the decision to `approvals` *before* sending this, so
 * the durable layer can recover a decision whose event was dropped in the
 * register-then-wait window. See `durable/checkpoint.ts`.
 */
export function toApprovalEventData(params: {
  runId: string;
  nodeId: string;
  itemKey?: string;
  attempt: number;
  decision: ApprovalSubmittedData['decision'];
  actorId: string;
  idempotencyKey: string;
  selectedBranchNodeId?: string;
  annotations?: string;
  revisionInstruction?: string;
}): ApprovalSubmittedData {
  return {
    runId: params.runId,
    nodeId: params.nodeId,
    ...(params.itemKey === undefined || params.itemKey === '' ? {} : { itemKey: params.itemKey }),
    attempt: params.attempt,
    decision: params.decision,
    actorId: params.actorId,
    idempotencyKey: params.idempotencyKey,
    ...(params.selectedBranchNodeId === undefined
      ? {}
      : { selectedBranchNodeId: params.selectedBranchNodeId }),
    ...(params.annotations === undefined ? {} : { annotations: params.annotations }),
    ...(params.revisionInstruction === undefined
      ? {}
      : { revisionInstruction: params.revisionInstruction }),
  };
}
