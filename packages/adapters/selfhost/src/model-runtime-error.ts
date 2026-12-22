import type {
  ModelLifecycleErrorPayload,
  ModelUnavailableErrorDetails,
  WorkflowModelSlot,
} from '@secondloop/core';

/**
 * Issue #64 (Ticket 3): the explicit runtime error for a frozen model that disappeared or was
 * disabled while a run was in flight.
 *
 * The message is operator-facing Chinese and always names the step, channel and model; the
 * machine code `model_unavailable_at_runtime` rides on `code`, `payload.code` and in the message
 * suffix so both control-plane executors and the sandbox SSE error frame can surface it.
 */
export interface ModelUnavailableAtRuntimeInfo {
  modelId: string;
  stepId?: string;
  stepLabel?: string;
  providerName?: string;
  displayName?: string;
  slot?: WorkflowModelSlot;
  reason?: string;
}

export function modelUnavailableAtRuntimePayload(
  info: ModelUnavailableAtRuntimeInfo,
): ModelLifecycleErrorPayload<ModelUnavailableErrorDetails> {
  const step = info.stepLabel ?? info.stepId ?? '当前步骤';
  const provider = info.providerName?.trim() ? info.providerName.trim() : '未知渠道';
  const model = info.displayName?.trim() ? info.displayName.trim() : info.modelId;
  const reason = info.reason ?? '模型或所在渠道已不存在或已停用';
  return {
    code: 'model_unavailable_at_runtime',
    message: `[model_unavailable_at_runtime] 所选模型当前不可用：步骤「${step}」所选模型「${model}」（渠道「${provider}」）${reason}，本次运行不会静默回退到默认模型`,
    details: {
      modelId: info.modelId,
      ...(info.stepId === undefined ? {} : { stepId: info.stepId }),
      ...(info.slot === undefined ? {} : { slot: info.slot }),
      reason,
    },
  };
}

export class ModelUnavailableAtRuntimeError extends Error {
  readonly code = 'model_unavailable_at_runtime' as const;
  readonly payload: ModelLifecycleErrorPayload<ModelUnavailableErrorDetails>;
  readonly details: ModelUnavailableErrorDetails;

  constructor(info: ModelUnavailableAtRuntimeInfo) {
    const payload = modelUnavailableAtRuntimePayload(info);
    super(payload.message);
    this.name = 'ModelUnavailableAtRuntimeError';
    this.payload = payload;
    this.details = payload.details ?? { modelId: info.modelId };
  }
}

export function isModelUnavailableAtRuntimeError(
  error: unknown,
): error is ModelUnavailableAtRuntimeError {
  return (
    error instanceof ModelUnavailableAtRuntimeError ||
    (error instanceof Error && (error as { code?: unknown }).code === 'model_unavailable_at_runtime')
  );
}
