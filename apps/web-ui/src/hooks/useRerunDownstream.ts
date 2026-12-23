import { useCallback } from 'react';

/**
 * Issue #83 3A: re-run the downstream subtree from the step that was just edited.
 *
 * This is deliberately a *by-demand* action (3B auto-rerun is out of scope): after a linkage
 * batch lands the operator chooses 「重跑下游刷新产物」. The one honest rule here is that a
 * structural or lost-history failure must never surface as a raw error code — every non-happy
 * path degrades to a plain sentence plus the 「从头完整运行」 offer.
 */

export type RerunDownstreamDegradeKind =
  | 'no_run'
  | 'step_ports_changed'
  | 'not_found'
  | 'unknown';

export interface RerunDownstreamDegrade {
  kind: RerunDownstreamDegradeKind;
  /** A plain-language sentence, never an error code. */
  message: string;
  /** Whether to offer the 「从头完整运行」 action alongside the message. */
  offerFullRun: boolean;
}

/** Map a thrown rerun error to a plain-language degradation. */
export function classifyRerunDownstreamFailure(error: unknown): RerunDownstreamDegrade {
  // Prefer the stable machine code (carried by parseFailure as `code`), falling back to the
  // legacy `message` path for callers that still surface the raw backend code as the message.
  const code = (error as { code?: unknown } | null)?.code;
  const message = (error as { message?: unknown } | null)?.message;
  const status = (error as { status?: unknown } | null)?.status;
  if (code === 'step_ports_changed' || message === 'step_ports_changed') {
    return {
      kind: 'step_ports_changed',
      message: '本次修改调整了步骤的数据口结构（端口或产物类型），无法只重跑下游，需要从头完整运行一次才能生效。',
      offerFullRun: true,
    };
  }
  if (code === 'not_found' || message === 'not found' || status === 404) {
    return {
      kind: 'not_found',
      message: '找不到这次历史运行的结果，需要从头完整运行一次才能刷新产物。',
      offerFullRun: true,
    };
  }
  return {
    kind: 'unknown',
    message: '这次无法从上次结果继续重跑下游，可以改为从头完整运行一次。',
    offerFullRun: true,
  };
}

/**
 * Issue #83 UX R1: the shared degradation decision reused by both the applied drawer's
 * {@link useRerunDownstream} and the App's `handleRerun` (which backs the canvas step-card bar
 * and the node-detail 底栏 「重跑下游」). Returns the plain-language banner to show, or null to
 * fall back to the generic error surface (`scope==='single'` or a non-structural failure).
 */
export interface RerunFallbackBanner {
  message: string;
  offerFullRun: boolean;
}

export function rerunFailureBanner(
  scope: 'single' | 'downstream',
  error: unknown,
): RerunFallbackBanner | null {
  if (scope !== 'downstream') return null;
  const degrade = classifyRerunDownstreamFailure(error);
  if (degrade.kind === 'step_ports_changed' || degrade.kind === 'not_found') {
    return { message: degrade.message, offerFullRun: degrade.offerFullRun };
  }
  return null;
}

export interface RerunDownstreamDeps {
  /** The historical run to continue from; null when the canvas has no run on screen. */
  sourceRunId: string | null;
  /** Apply any still-pending definition edit first; resolve true once the draft is applied. */
  ensureDefinitionApplied: () => Promise<boolean>;
  /** POST /runs/:runId/nodes/:nodeId/rerun { scope: 'downstream' }. */
  rerun: (runId: string, nodeId: string) => Promise<{ runId?: string }>;
  /** Follow the freshly created run. */
  onRerunStarted: (newRunId: string) => Promise<void> | void;
  /** Show a plain-language notice; `offerFullRun` adds the 「从头完整运行」 action. */
  notify: (message: string, options: { offerFullRun: boolean }) => void;
  onError?: (error: unknown) => void;
}

/**
 * Build the 「重跑下游」 handler. `rootNodeId` is the step that was just edited (the source of
 * the linkage batch); the run continues through its affected downstream subtree.
 */
export function useRerunDownstream(deps: RerunDownstreamDeps): (rootNodeId: string) => Promise<void> {
  const { sourceRunId, ensureDefinitionApplied, rerun, onRerunStarted, notify, onError } = deps;
  return useCallback(
    async (rootNodeId: string) => {
      if (sourceRunId === null) {
        notify('还没有可延续的历史运行结果，需要从头完整运行一次才能刷新产物。', {
          offerFullRun: true,
        });
        return;
      }
      const applied = await ensureDefinitionApplied();
      if (!applied) {
        notify('本次修改还没有成功保存，已保留你的修改，可稍后再点「重跑下游」。', {
          offerFullRun: false,
        });
        return;
      }
      try {
        const result = await rerun(sourceRunId, rootNodeId);
        if (result.runId !== undefined && result.runId !== '') {
          await onRerunStarted(result.runId);
        }
      } catch (error) {
        const degrade = classifyRerunDownstreamFailure(error);
        notify(degrade.message, { offerFullRun: degrade.offerFullRun });
        onError?.(error);
      }
    },
    [sourceRunId, ensureDefinitionApplied, rerun, onRerunStarted, notify, onError],
  );
}
