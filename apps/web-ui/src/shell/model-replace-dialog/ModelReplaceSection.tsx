import type { ModelPreflightAffectedStep } from '@secondloop/core';
import { STEP_MODEL_SLOT_LABEL } from '@secondloop/core';
import type { JSX } from 'react';
import {
  MODEL_STATUS_LABEL,
  modelChoiceKey,
  resolveModelChoice,
} from './model-preflight.js';
import type { ModelPreflightSlot } from './model-preflight.js';

/**
 * The S3A model-replacement block: one row per affected step/slot with the original model,
 * its Chinese reason and a same-kind-ready alternatives select, plus the bottom checkbox
 * (unchecked by default). Styling uses only semantic tokens so light and dark themes both
 * read the same contrast; the numbered disc is accent-solid with a white digit (≥4.5:1).
 */
export interface ModelReplaceSectionProps {
  steps: readonly ModelPreflightAffectedStep[];
  selectedModelIds: Readonly<Record<string, string>>;
  onSelect(stepId: string, slot: ModelPreflightSlot, modelId: string): void;
  saveAsDefault: boolean;
  onToggleSaveAsDefault(next: boolean): void;
  disabled?: boolean;
}

export function ModelReplaceSection(props: ModelReplaceSectionProps): JSX.Element {
  return (
    <section data-model-replace-section="true" className="space-y-space-md">
      <div className="flex items-center gap-2">
        <span
          data-model-replace-index="1"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent-solid font-mono-sm text-mono-sm font-semibold text-white"
        >
          1
        </span>
        <h2 className="break-words font-title-md text-title-md text-text-primary">
          请为以下受影响步骤替换可用模型
        </h2>
      </div>

      <div className="space-y-space-sm">
        {props.steps.map((step) => {
          const key = modelChoiceKey(step.stepId, step.slot);
          const slotLabel = STEP_MODEL_SLOT_LABEL[step.slot];
          const original =
            step.displayName ?? step.modelKey ?? step.modelId ?? '尚未设置模型';
          const value = resolveModelChoice(step, props.selectedModelIds) ?? '';
          return (
            <div
              key={key}
              data-model-replace-row={key}
              className="flex flex-col gap-3 rounded-xl border border-border bg-surface-raised p-3.5 md:flex-row md:items-center md:justify-between"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-words font-title-md text-title-md text-text-primary">
                    {step.stepLabel}
                  </span>
                  <span className="shrink-0 rounded-lg bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
                    {slotLabel}
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <span className="break-words font-mono-sm text-mono-sm text-text-secondary">
                    {original}
                  </span>
                  <span className="shrink-0 rounded-lg bg-danger-soft px-1.5 py-0.5 font-label-sm text-label-sm text-danger-ink">
                    {MODEL_STATUS_LABEL[step.status]}
                  </span>
                </div>
                <p className="mt-1 break-words font-body-sm text-body-sm leading-snug text-text-secondary">
                  {step.reason}
                </p>
              </div>

              <div className="w-full shrink-0 md:w-[260px]">
                {step.alternatives.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border bg-surface-sunken px-2.5 py-2 font-body-sm text-body-sm text-text-muted">
                    暂无可用{slotLabel}，请前往设置中心添加或启用同类型模型
                  </p>
                ) : (
                  <select
                    aria-label={`选择可用${slotLabel}`}
                    value={value}
                    disabled={props.disabled === true}
                    onChange={(event) =>
                      props.onSelect(step.stepId, step.slot, event.target.value)
                    }
                    className="h-8 w-full rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-focus-ring/20 disabled:opacity-50"
                  >
                    {step.alternatives.map((alternative) => (
                      <option key={alternative.modelId} value={alternative.modelId}>
                        {alternative.displayName} · {alternative.providerName}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border/60 bg-surface-sunken/60 p-2.5">
        <input
          type="checkbox"
          checked={props.saveAsDefault}
          disabled={props.disabled === true}
          onChange={(event) => props.onToggleSaveAsDefault(event.target.checked)}
          data-model-save-default="true"
          className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-border text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        />
        <span className="min-w-0">
          <span className="block font-label-md text-label-md text-text-primary">
            同时保存为本工作流的默认模型
          </span>
          <span className="mt-0.5 block font-body-sm text-body-sm text-text-secondary">
            勾选后将同步更新对应步骤的模型配置，下次运行不再提示
          </span>
        </span>
      </label>
    </section>
  );
}
