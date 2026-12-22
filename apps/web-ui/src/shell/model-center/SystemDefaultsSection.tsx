import { useEffect, useState } from 'react';
import type { ModelDefaultsView, ModelView } from '@secondloop/core';
import { Icon } from '../../icons/Icon.js';

export interface SystemDefaultsSectionProps {
  models: ModelView[];
  defaults: ModelDefaultsView;
  saving: boolean;
  error: string | null;
  /** A metadata-only deployment (#65 cloud) cannot write defaults either. */
  writable: boolean;
  onSave(next: ModelDefaultsView): void;
}

/**
 * The 系统默认模型 block (Issue #62 · 4B).
 *
 * Exactly two assignments live here: the required main-agent language model and the optional
 * image model. The retired 「快速文本模型 / 轻量默认模型」 card is gone for good — the light
 * channel now reuses the main agent model at its lowest reasoning tier.
 */
export function SystemDefaultsSection(props: SystemDefaultsSectionProps) {
  const [llmModelId, setLlmModelId] = useState(props.defaults.llmModelId ?? '');
  const [imageModelId, setImageModelId] = useState(props.defaults.imageModelId ?? '');

  // Enabled models are always offered. A model already bound as the default is kept in the list
  // even after it is disabled, so the selector shows the real assignment instead of a blank — it
  // is flagged as 已停用 rather than silently dropped, and can be switched at any time.
  const selectable = (kind: ModelView['kind'], selectedId: string): ModelView[] =>
    props.models.filter((model) => model.kind === kind && (model.enabled || model.id === selectedId));
  const llmOptions = selectable('llm', llmModelId);
  const imageOptions = selectable('image', imageModelId);
  const llmDisabled = props.models.some((model) => model.id === llmModelId && !model.enabled);
  const imageDisabled = props.models.some(
    (model) => model.id === imageModelId && !model.enabled,
  );

  // Re-sync after a save round-trips through the server (the parent hands back fresh defaults).
  useEffect(() => {
    setLlmModelId(props.defaults.llmModelId ?? '');
    setImageModelId(props.defaults.imageModelId ?? '');
  }, [props.defaults.llmModelId, props.defaults.imageModelId]);

  const dirty =
    llmModelId !== (props.defaults.llmModelId ?? '') ||
    imageModelId !== (props.defaults.imageModelId ?? '');
  const missingLlm = llmModelId === '';
  const disabled = props.saving || !props.writable || missingLlm || !dirty;

  const save = () => {
    props.onSave({
      ...(llmModelId === '' ? {} : { llmModelId }),
      // An explicit `null` clears the optional image default; omitting the key would mean
      // "leave it unchanged" and the server would keep the old model, so the select would
      // silently rebound to the value the operator just removed.
      ...(imageModelId === '' ? { imageModelId: null } : { imageModelId }),
    });
  };

  return (
    <section className="flex flex-col gap-3">
      <h3 className="font-headline-sm text-headline-sm text-text-primary">系统默认模型</h3>
      <div className="grid grid-cols-1 gap-5 rounded-xl border border-border bg-surface-raised p-4 md:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <label
              htmlFor="default-agent-model"
              className="font-title-md text-title-md text-text-primary"
            >
              主 Agent 默认模型
            </label>
            <span className="rounded-lg bg-accent-soft px-1.5 py-0.5 font-label-sm text-label-sm text-accent-ink">
              必填
            </span>
          </div>
          <div className="relative">
            <select
              id="default-agent-model"
              aria-label="主 Agent 默认模型"
              className={`${FIELD_SELECT} ${missingLlm ? 'border-danger text-danger' : ''}`}
              value={llmModelId}
              disabled={!props.writable}
              onChange={(event) => setLlmModelId(event.target.value)}
            >
              <option value="">
                {llmOptions.length === 0 ? '暂无已启用的语言模型' : '未设置（请选择）'}
              </option>
              {llmOptions.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.displayName}（{model.providerName}）{model.enabled ? '' : '（已停用）'}
                </option>
              ))}
            </select>
            <Icon
              name="expand_more"
              size={16}
              className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-text-secondary"
            />
          </div>
          <p className="mt-0.5 font-body-sm text-body-sm text-text-secondary">
            工作流自动命名、非公共技能跑后优化及未单独选模型的轻量步骤，将自动复用此模型的最低思考档位
          </p>
          {llmDisabled ? (
            <p role="status" className="font-body-sm text-body-sm text-warning-ink">
              当前默认模型已停用，工作流运行前请改选其他模型或重新启用。
            </p>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <label
              htmlFor="default-image-model"
              className="font-title-md text-title-md text-text-primary"
            >
              默认生图模型
            </label>
            <span className="rounded-lg bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
              选填
            </span>
          </div>
          <div className="relative">
            <select
              id="default-image-model"
              aria-label="默认生图模型"
              className={FIELD_SELECT}
              value={imageModelId}
              disabled={!props.writable}
              onChange={(event) => setImageModelId(event.target.value)}
            >
              <option value="">不设置</option>
              {imageOptions.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.displayName}（{model.providerName}）{model.enabled ? '' : '（已停用）'}
                </option>
              ))}
            </select>
            <Icon
              name="expand_more"
              size={16}
              className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-text-secondary"
            />
          </div>
          {imageDisabled ? (
            <p role="status" className="font-body-sm text-body-sm text-warning-ink">
              当前默认生图模型已停用，生成图片前请改选其他模型或重新启用。
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <span role="status" aria-live="polite" className="font-body-sm text-body-sm">
          {!props.writable ? (
            <span className="text-text-secondary">当前配置来自环境变量，只读</span>
          ) : missingLlm ? (
            <span className="text-danger">请先选择主 Agent 默认模型后再保存</span>
          ) : props.error !== null ? (
            <span className="text-danger">{props.error}</span>
          ) : (
            <span className="text-text-secondary">保存后立即生效，无需重启</span>
          )}
        </span>
        <button
          type="button"
          onClick={save}
          disabled={disabled}
          className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
        >
          {props.saving ? '保存中…' : '保存默认模型'}
        </button>
      </div>
    </section>
  );
}

const FIELD_SELECT =
  'h-8 w-full appearance-none rounded-lg border border-border bg-surface pl-2.5 pr-8 font-body-md text-body-md text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15 disabled:opacity-60';
