import { useEffect, useRef, useState } from 'react';
import {
  clampReasoningEffort,
  normalizeReasoningEffort,
  resolveModelReasoning,
  type CreateModelRequest,
  type ModelCapabilities,
  type ModelKind,
  type ModelView,
  type ProviderProtocol,
  type ProviderView,
  type ReasoningEffort,
  type VisionState,
} from '@secondloop/core';
import { Icon } from '../../icons/Icon.js';
import { isTopEscapeScope, pushEscapeScope } from '../modal-escape-scope.js';
import { useModalFocusTrap } from '../useModalFocusTrap.js';
import { describeModelError, probe } from './api.js';
import {
  CONTEXT_PRESETS,
  PROTOCOL_LABEL,
  PROTOCOL_OPTIONS,
  REASONING_LABEL,
  VISION_LABEL,
} from './labels.js';
import { Badge, FIELD_CLASS, Field, Toggle } from './primitives.js';

export interface ModelDrawerProps {
  mode: 'create' | 'edit';
  kind: ModelKind;
  model?: ModelView;
  providers: ProviderView[];
  allModels: ModelView[];
  busy: boolean;
  error: string | null;
  onSubmit(body: CreateModelRequest): void;
  onDelete?(): void;
  onClose(): void;
}

interface DrawerTestState {
  busy: boolean;
  ok?: boolean;
  message?: string;
}

const VISION_TONE: Record<VisionState, 'success' | 'neutral'> = {
  true: 'success',
  false: 'neutral',
  unknown: 'neutral',
};

let drawerScopeSeq = 0;

/**
 * The S1B edit drawer for one model (language or image).
 *
 * Reproduces the design's compact vertical form: provider, wire id, display name, protocol
 * inheritance/override, and — for language models — vision, context length, temperature,
 * reasoning tier and purpose note. The reasoning tier only *defaults* the per-call strength;
 * a model that cannot reach a true zero shows its floor note instead of pretending `关闭` works.
 */
export function ModelDrawer(props: ModelDrawerProps) {
  const editing = props.mode === 'edit' && props.model !== undefined;
  const isLlm = props.kind === 'llm';

  const [providerId, setProviderId] = useState(props.model?.providerId ?? props.providers[0]?.id ?? '');
  const [modelKey, setModelKey] = useState(props.model?.modelKey ?? '');
  const [displayName, setDisplayName] = useState(props.model?.displayName ?? '');
  const [override, setOverride] = useState(props.model ? !props.model.protocolInherited : false);
  const [protocolOverride, setProtocolOverride] = useState<ProviderProtocol>(
    props.model && !props.model.protocolInherited ? props.model.protocol : 'openai',
  );
  const [visionState, setVisionState] = useState<VisionState>(props.model?.visionState ?? 'unknown');
  const [contextWindow, setContextWindow] = useState(
    props.model?.capabilities.contextWindow === undefined
      ? ''
      : `${props.model.capabilities.contextWindow}`,
  );
  const [temperature, setTemperature] = useState(
    props.model?.defaults.temperature === undefined ? '' : `${props.model.defaults.temperature}`,
  );
  const [reasoning, setReasoning] = useState<ReasoningEffort>(
    normalizeReasoningEffort(props.model?.defaults.reasoningEffort) ?? 'default',
  );
  const [purposeNote, setPurposeNote] = useState(props.model?.purposeNote ?? '');
  const [enabled, setEnabled] = useState(props.model?.enabled ?? true);
  const [touched, setTouched] = useState(false);
  const [test, setTest] = useState<DrawerTestState>({ busy: false });

  const provider = props.providers.find((entry) => entry.id === providerId);
  const providerProtocol = provider?.protocol ?? 'openai';
  const effectiveProtocol = override ? protocolOverride : providerProtocol;
  // The reasoning capabilities are derived from the registry on every render, so typing a
  // model id or switching protocol updates the offered tiers immediately — both for a new
  // model and while editing an existing one.
  const reasoningSpec = resolveModelReasoning({ protocol: effectiveProtocol, modelKey });
  const clamp = clampReasoningEffort(reasoningSpec, reasoning);
  const effectiveReasoning = clamp.effort;
  const reasoningOptions: ReasoningEffort[] = ['default', ...reasoningSpec.tiers];
  const clampNotice =
    reasoningSpec.tiers.length === 0 || clamp.clampedFrom === undefined
      ? undefined
      : clamp.reason === 'cannot-disable'
        ? `该模型不支持完全关闭思考，已调整为「${REASONING_LABEL[clamp.effort]}」`
        : `所选模型不支持「${REASONING_LABEL[clamp.clampedFrom]}」，已调整为「${REASONING_LABEL[clamp.effort]}」`;
  const reasoningNote = reasoningSpec.note;

  const drawerRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(drawerRef);
  const scopeRef = useRef(`model-drawer-${(drawerScopeSeq += 1)}`);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;
  useEffect(() => {
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const duplicate = props.allModels.some(
    (other) =>
      other.id !== props.model?.id &&
      other.providerId === providerId &&
      other.kind === props.kind &&
      other.modelKey.trim() !== '' &&
      other.modelKey.toLowerCase() === modelKey.trim().toLowerCase(),
  );

  const nameError = touched && displayName.trim() === '' ? '请填写显示名称' : null;
  const keyError = touched && modelKey.trim() === '' ? '请填写模型 ID' : null;
  const duplicateError = duplicate && modelKey.trim() !== '' ? '同一渠道下已存在该模型 ID' : null;
  const imageBlocked = !isLlm && effectiveProtocol === 'anthropic';
  const valid =
    displayName.trim() !== '' &&
    modelKey.trim() !== '' &&
    !duplicate &&
    providerId !== '' &&
    !imageBlocked;

  const buildCapabilities = (): ModelCapabilities => {
    const existing = props.model?.capabilities;
    if (!isLlm) {
      return (
        existing ?? {
          vision: 'unknown',
          toolCall: false,
          reasoning: { supported: false, tiers: [] },
          inputModalities: ['text'],
          outputModalities: ['image'],
        }
      );
    }
    const parsedContext = parseOptionalNumber(contextWindow);
    return {
      ...(existing ?? {}),
      vision: visionState,
      toolCall: existing?.toolCall ?? true,
      reasoning: {
        supported: reasoningSpec.tiers.length > 0,
        tiers: [...reasoningSpec.tiers],
      },
      ...(parsedContext === undefined
        ? { contextWindow: undefined }
        : { contextWindow: parsedContext }),
      inputModalities: visionState === 'true' ? ['text', 'image'] : ['text'],
      outputModalities: ['text'],
    };
  };

  const buildBody = (): CreateModelRequest => {
    const parsedTemperature = parseOptionalNumber(temperature);
    const defaults = isLlm
      ? {
          ...(effectiveReasoning === 'default' ? {} : { reasoningEffort: effectiveReasoning }),
          ...(parsedTemperature === undefined ? {} : { temperature: parsedTemperature }),
        }
      : {};
    return {
      providerId,
      modelKey: modelKey.trim(),
      displayName: displayName.trim(),
      kind: props.kind,
      protocolOverride: override ? protocolOverride : null,
      capabilities: buildCapabilities(),
      defaults,
      purposeNote: purposeNote.trim() === '' ? '' : purposeNote.trim(),
      visionState,
      enabled,
    };
  };

  const submit = () => {
    setTouched(true);
    if (!valid) return;
    props.onSubmit(buildBody());
  };

  const runTest = async () => {
    if (provider === undefined || modelKey.trim() === '') return;
    setTest({ busy: true });
    try {
      const result = await probe({
        scope: 'model',
        providerId,
        ...(props.model === undefined ? {} : { modelId: props.model.id }),
        draft: {
          protocol: effectiveProtocol,
          baseUrl: provider.baseUrl,
          apiKey: '',
          modelKey: modelKey.trim(),
          kind: props.kind,
        },
      });
      setTest({ busy: false, ok: result.ok, message: result.message });
      if (result.vision !== undefined) setVisionState(result.vision);
    } catch (error) {
      setTest({ busy: false, ok: false, message: describeModelError(error) });
    }
  };

  const showTemperatureHint =
    isLlm &&
    (reasoningSpec.omitsTemperature === 'always' ||
      (reasoningSpec.omitsTemperature === 'when-thinking' &&
        effectiveReasoning !== 'default' &&
        effectiveReasoning !== 'none'));

  return (
    <div className="fixed inset-0 z-[60] flex justify-end bg-text-primary/25 backdrop-blur-[1px]">
      <aside
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="model-drawer-title"
        className="flex h-full w-[460px] max-w-full flex-col border-l border-border bg-surface shadow-xl"
      >
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-border px-space-lg">
          <div className="flex items-center gap-2">
            <h2 id="model-drawer-title" className="font-headline-sm text-headline-sm text-text-primary">
              {editing ? '编辑' : '添加'}
              {isLlm ? '语言模型' : '生图模型'}
            </h2>
            <span className="rounded-lg bg-accent-soft px-2 py-0.5 font-label-sm text-label-sm text-accent-ink">
              {isLlm ? '语言模型' : '生图模型'}
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="flex flex-1 flex-col gap-space-md overflow-y-auto px-space-lg py-space-md">
          <Field id="model-provider" label="所属供应商" required>
            <div className="relative">
              <select
                id="model-provider"
                className={`${FIELD_CLASS} appearance-none pr-8`}
                value={providerId}
                onChange={(event) => setProviderId(event.target.value)}
              >
                {props.providers.length === 0 ? <option value="">暂无供应商</option> : null}
                {props.providers.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}（默认：{PROTOCOL_LABEL[entry.protocol]}）
                  </option>
                ))}
              </select>
              <Icon
                name="expand_more"
                size={16}
                className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-text-secondary"
              />
            </div>
          </Field>

          <Field id="model-key" label="模型 ID" required hint={keyError ?? duplicateError ?? undefined}>
            <input
              id="model-key"
              type="text"
              className={`${FIELD_CLASS} font-mono-sm`}
              value={modelKey}
              placeholder="如 gpt-4.1"
              onChange={(event) => setModelKey(event.target.value)}
            />
          </Field>

          <Field id="model-display-name" label="显示名称" required hint={nameError ?? undefined}>
            <input
              id="model-display-name"
              type="text"
              className={FIELD_CLASS}
              value={displayName}
              placeholder="如 GPT-4.1"
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </Field>

          <div className="flex flex-col gap-1.5 border-t border-border/50 pt-1">
            <span className="font-label-md text-label-md text-text-primary">接口格式</span>
            <div className="grid grid-cols-2 rounded-lg border border-border bg-surface-sunken p-0.5">
              <button
                type="button"
                onClick={() => setOverride(false)}
                aria-pressed={!override}
                className={
                  !override
                    ? 'h-7 rounded-md bg-surface font-label-md text-label-md text-accent shadow-sm'
                    : 'h-7 rounded-md font-label-md text-label-md text-text-secondary hover:text-text-primary'
                }
              >
                默认继承渠道（{PROTOCOL_LABEL[providerProtocol]}）
              </button>
              <button
                type="button"
                onClick={() => setOverride(true)}
                aria-pressed={override}
                className={
                  override
                    ? 'h-7 rounded-md bg-surface font-label-md text-label-md text-accent shadow-sm'
                    : 'h-7 rounded-md font-label-md text-label-md text-text-secondary hover:text-text-primary'
                }
              >
                单独覆盖
              </button>
            </div>
            {override ? (
              <div className="mt-0.5 flex flex-col gap-1">
                <div className="relative">
                  <select
                    aria-label="覆盖接口格式"
                    className={`${FIELD_CLASS} appearance-none pr-8`}
                    value={protocolOverride}
                    onChange={(event) => setProtocolOverride(event.target.value as ProviderProtocol)}
                  >
                    {PROTOCOL_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <Icon
                    name="expand_more"
                    size={16}
                    className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-text-secondary"
                  />
                </div>
                <p className="font-body-sm text-body-sm text-text-muted">
                  仅当该模型与所属渠道默认协议不一致时覆盖
                </p>
              </div>
            ) : null}
          </div>

          {imageBlocked ? (
            <p
              role="alert"
              className="rounded-lg bg-warning-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm text-warning-ink"
            >
              Anthropic 协议不支持文生图，请改用 OpenAI 兼容或 Gemini 渠道，或将接口格式改为 OpenAI 兼容 / Gemini。
            </p>
          ) : null}

          {isLlm ? (
            <>
              <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
                <div className="flex items-center gap-2">
                  <Toggle
                    checked={visionState === 'true'}
                    onChange={(next) => setVisionState(next ? 'true' : 'false')}
                    label="支持多模态看图"
                  />
                  <span className="font-label-md text-label-md text-text-primary">支持多模态看图</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {modelKey.trim() === '' ? (
                    <span className="font-body-sm text-body-sm text-text-muted">先填写模型 ID</span>
                  ) : null}
                  <Badge tone={VISION_TONE[visionState]} dot={visionState === 'true'}>
                    {visionState === 'unknown' ? '识图待确认' : VISION_LABEL[visionState]}
                  </Badge>
                  <button
                    type="button"
                    onClick={() => void runTest()}
                    disabled={test.busy || provider === undefined || modelKey.trim() === ''}
                    className="h-7 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
                  >
                    {test.busy ? '测试中…' : '测试连通'}
                  </button>
                </div>
              </div>
              {test.message === undefined ? null : (
                <span
                  role="status"
                  aria-live="polite"
                  className={`font-body-sm text-body-sm ${test.ok === false ? 'text-danger' : 'text-success'}`}
                >
                  {test.message}
                </span>
              )}

              <div className="grid grid-cols-2 gap-space-md border-t border-border/50 pt-1">
                <Field id="model-context" label="最大上下文长度">
                  <div className="flex flex-col gap-1">
                    <div className="relative flex items-center">
                      <input
                        id="model-context"
                        type="number"
                        className={`${FIELD_CLASS} font-mono-sm`}
                        value={contextWindow}
                        placeholder="留空表示未知"
                        onChange={(event) => setContextWindow(event.target.value)}
                      />
                      <span className="pointer-events-none absolute right-2.5 font-mono-sm text-mono-sm text-text-muted">
                        tokens
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {CONTEXT_PRESETS.map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          onClick={() => setContextWindow(`${preset.value}`)}
                          className="rounded border border-border bg-surface px-1.5 font-label-sm text-label-sm text-text-secondary hover:text-text-primary"
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </Field>
                <Field
                  id="model-temperature"
                  label="温度 (Temperature)"
                  hint={showTemperatureHint ? '当前思考档位下将自动省略温度参数' : undefined}
                >
                  <input
                    id="model-temperature"
                    type="number"
                    min={0}
                    max={2}
                    step={0.1}
                    className={`${FIELD_CLASS} font-mono-sm`}
                    value={temperature}
                    placeholder="留空不传"
                    onChange={(event) => setTemperature(event.target.value)}
                  />
                </Field>
              </div>

              <div className="flex flex-col gap-1.5 border-t border-border/50 pt-1">
                <span className="font-label-md text-label-md text-text-primary">默认思考强度</span>
                {reasoningSpec.tiers.length === 0 ? (
                  <p
                    data-reasoning-note="true"
                    className="rounded-lg bg-warning-soft/40 px-2 py-1 font-body-sm text-body-sm text-warning-ink"
                  >
                    {reasoningNote ?? '该模型不支持思考强度调节'}
                  </p>
                ) : (
                  <>
                    <div
                      role="group"
                      aria-label="默认思考强度"
                      data-reasoning-tiers="true"
                      className="flex flex-wrap gap-0.5 rounded-lg border border-border bg-surface-sunken p-0.5"
                    >
                      {reasoningOptions.map((tier) => (
                        <button
                          key={tier}
                          type="button"
                          data-reasoning-tier={tier}
                          aria-pressed={effectiveReasoning === tier}
                          onClick={() => setReasoning(tier)}
                          className={
                            effectiveReasoning === tier
                              ? 'h-7 min-w-[44px] flex-1 basis-[48px] rounded-md bg-surface px-1 font-label-md text-label-md whitespace-nowrap text-accent shadow-sm'
                              : 'h-7 min-w-[44px] flex-1 basis-[48px] rounded-md px-1 font-label-md text-label-md whitespace-nowrap text-text-secondary hover:text-text-primary'
                          }
                        >
                          {REASONING_LABEL[tier]}
                        </button>
                      ))}
                    </div>
                    <p className="font-body-sm text-body-sm text-text-muted">
                      单步未指定思考强度时采用此默认值
                    </p>
                    {clampNotice === undefined ? null : (
                      <p
                        role="status"
                        data-reasoning-clamp-notice="true"
                        className="rounded-lg bg-warning-soft/40 px-2 py-1 font-body-sm text-body-sm text-warning-ink"
                      >
                        {clampNotice}
                      </p>
                    )}
                    {reasoningNote === undefined ? null : (
                      <p
                        data-reasoning-note="true"
                        className="rounded-lg bg-warning-soft/40 px-2 py-1 font-body-sm text-body-sm text-warning-ink"
                      >
                        {reasoningNote}
                      </p>
                    )}
                  </>
                )}
              </div>
            </>
          ) : (
            <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
              <span className="font-label-md text-label-md text-text-primary">连通测试</span>
              <div className="flex items-center gap-1.5">
                {modelKey.trim() === '' ? (
                  <span className="font-body-sm text-body-sm text-text-muted">先填写模型 ID</span>
                ) : null}
                {test.message === undefined ? null : (
                  <span
                    role="status"
                    aria-live="polite"
                    className={`font-body-sm text-body-sm ${test.ok === false ? 'text-danger' : 'text-success'}`}
                  >
                    {test.message}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => void runTest()}
                  disabled={test.busy || provider === undefined || modelKey.trim() === ''}
                  className="h-7 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
                >
                  {test.busy ? '测试中…' : '测试连通'}
                </button>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1 border-t border-border/50 pt-1">
            <label htmlFor="model-purpose" className="font-label-md text-label-md text-text-primary">
              用途说明（供主 Agent 选型参考）
            </label>
            <textarea
              id="model-purpose"
              rows={3}
              maxLength={120}
              className="w-full resize-none rounded-lg border border-border bg-surface p-space-sm font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
              value={purposeNote}
              placeholder="如：高速低成本，适合长文档摘要"
              onChange={(event) => setPurposeNote(event.target.value)}
            />
          </div>

          <div className="flex items-center justify-between border-t border-border/50 pt-1.5">
            <span className="font-label-md text-label-md text-text-primary">启用该模型</span>
            <Toggle checked={enabled} onChange={setEnabled} label="启用该模型" />
          </div>

          {props.error !== null ? (
            <p role="alert" aria-live="assertive" className="font-body-sm text-body-sm text-danger">
              {props.error}
            </p>
          ) : null}
        </div>

        <footer className="flex h-14 shrink-0 items-center justify-between border-t border-border bg-surface px-space-lg">
          {editing && props.onDelete !== undefined ? (
            <button
              type="button"
              onClick={props.onDelete}
              className="h-8 rounded-lg px-space-sm font-label-md text-label-md text-danger-ink transition-colors hover:bg-danger-soft/40"
            >
              删除模型
            </button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={props.onClose}
              className="h-8 rounded-lg border border-border bg-surface-raised px-space-md font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              取消
            </button>
            <button
              type="button"
              onClick={submit}
              disabled={props.busy || imageBlocked}
              className="h-8 rounded-lg bg-accent-solid px-space-md font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {props.busy ? '保存中…' : editing ? '保存修改' : '创建模型'}
            </button>
          </div>
        </footer>
      </aside>
    </div>
  );
}

function parseOptionalNumber(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}
