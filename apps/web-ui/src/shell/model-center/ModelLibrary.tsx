import { useMemo, useState } from 'react';
import type { ModelKind, ModelView, ProviderView } from '@secondloop/core';
import { Icon } from '../../icons/Icon.js';
import { SearchIcon } from '../env-icons.js';
import {
  PROTOCOL_LABEL,
  REASONING_LABEL,
  formatContext,
  imageSupportedByProtocol,
} from './labels.js';
import { Badge, InlineStatus, Toggle } from './primitives.js';

export interface ModelTestState {
  busy: boolean;
  ok?: boolean;
  message?: string;
}

export interface ModelLibraryProps {
  models: ModelView[];
  providers: ProviderView[];
  writable: boolean;
  testState: Record<string, ModelTestState>;
  onAdd(kind: ModelKind): void;
  onEdit(model: ModelView): void;
  onToggle(model: ModelView, enabled: boolean): void;
  onDelete(model: ModelView): void;
  onTest(model: ModelView): void;
  onPull(kind: ModelKind): void;
}

type Tab = 'llm' | 'image';

/**
 * 模型库 — the two-tab model list (Issue #62 · 2A).
 *
 * Only 语言模型 and 生图模型 are surfaced: the schema knows about TTS/ASR/video, but no
 * execution tools exist yet, so those tabs are deliberately absent rather than empty shells.
 */
export function ModelLibrary(props: ModelLibraryProps) {
  const [tab, setTab] = useState<Tab>('llm');
  const [providerFilter, setProviderFilter] = useState('all');
  const [search, setSearch] = useState('');

  const llmCount = props.models.filter((model) => model.kind === 'llm').length;
  const imageCount = props.models.filter((model) => model.kind === 'image').length;

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    return props.models.filter((model) => {
      if (model.kind !== tab) return false;
      if (providerFilter !== 'all' && model.providerId !== providerFilter) return false;
      if (query === '') return true;
      return (
        model.displayName.toLowerCase().includes(query) ||
        model.modelKey.toLowerCase().includes(query)
      );
    });
  }, [props.models, tab, providerFilter, search]);

  const providerOptions = props.providers;
  /** A non-default filter/search is why the list may be empty; the empty copy must say so. */
  const filtering = search.trim() !== '' || providerFilter !== 'all';
  const hasImageProvider = props.providers.some((provider) =>
    imageSupportedByProtocol(provider.protocol),
  );
  const imageBlocked = tab === 'image' && !hasImageProvider;

  return (
    <section className="flex flex-col gap-3 pb-6">
      <h3 className="font-headline-sm text-headline-sm text-text-primary">模型库</h3>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" aria-label="模型库分类" className="inline-flex items-center gap-1 border-b border-border">
          {(
            [
              ['llm', `语言模型 (${llmCount})`],
              ['image', `生图模型 (${imageCount})`],
            ] as const
          ).map(([value, label]) => {
            const active = tab === value;
            return (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={active}
                data-tab={value}
                onClick={() => setTab(value)}
                className={
                  active
                    ? '-mb-px border-b-2 border-accent px-3 py-1.5 font-label-md text-label-md font-semibold text-accent focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
                    : '-mb-px border-b-2 border-transparent px-3 py-1.5 font-label-md text-label-md text-text-secondary hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none'
                }
              >
                {label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative">
            <select
              aria-label="按供应商筛选"
              className="h-7 appearance-none rounded-lg border border-border bg-surface pl-2.5 pr-8 font-label-md text-label-md text-text-primary focus:outline-none focus:ring-2 focus:ring-accent/15"
              value={providerFilter}
              onChange={(event) => setProviderFilter(event.target.value)}
            >
              <option value="all">全部供应商</option>
              {providerOptions.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>
            <Icon
              name="expand_more"
              size={15}
              className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-text-secondary"
            />
          </div>
          <div className="relative">
            <SearchIcon size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-secondary" />
            <input
              aria-label="搜索模型名或 ID"
              type="text"
              className="h-7 w-44 rounded-lg border border-border bg-surface pl-8 pr-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/15"
              placeholder="搜索模型名或 ID"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          {props.writable ? (
            <button
              type="button"
              onClick={() => {
                if (!imageBlocked) props.onAdd(tab);
              }}
              disabled={imageBlocked}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name="add" size={16} />
              <span>添加模型</span>
            </button>
          ) : null}
        </div>
      </div>

      {imageBlocked ? (
        <p className="rounded-lg bg-warning-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm text-warning-ink">
          当前没有支持文生图的渠道（Anthropic 协议不支持生图），请先添加 OpenAI 兼容或 Gemini 渠道。
        </p>
      ) : null}

      {visible.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-surface-raised px-4 py-8 text-center">
          <Icon name={tab === 'image' ? 'image' : 'chat'} size={26} className="text-text-muted" />
          <p className="font-body-md text-body-md text-text-secondary">
            {filtering
              ? '没有匹配的模型'
              : tab === 'image'
                ? '还没有生图模型'
                : '还没有语言模型'}
          </p>
          {props.writable ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (!imageBlocked) props.onAdd(tab);
                }}
                disabled={imageBlocked}
                className="h-7 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40"
              >
                添加模型
              </button>
              <button
                type="button"
                onClick={() => props.onPull(tab)}
                className="h-7 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
              >
                从渠道拉取
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {visible.map((model) => (
            <ModelRow
              key={model.id}
              model={model}
              writable={props.writable}
              test={props.testState[model.id]}
              onEdit={props.onEdit}
              onToggle={props.onToggle}
              onDelete={props.onDelete}
              onTest={props.onTest}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function ModelRow({
  model,
  writable,
  test,
  onEdit,
  onToggle,
  onDelete,
  onTest,
}: {
  model: ModelView;
  writable: boolean;
  test: ModelTestState | undefined;
  onEdit(model: ModelView): void;
  onToggle(model: ModelView, enabled: boolean): void;
  onDelete(model: ModelView): void;
  onTest(model: ModelView): void;
}) {
  const readOnly = !writable || model.source === 'env';
  const context = formatContext(model.capabilities.contextWindow);
  const multimodal = model.capabilities.vision === 'true';
  const overrideProtocol = model.protocolInherited ? undefined : PROTOCOL_LABEL[model.protocol];
  const reasoning =
    model.kind === 'llm' ? REASONING_LABEL[model.defaults.reasoningEffort ?? 'default'] : undefined;

  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-surface-raised px-4 py-3 transition-colors hover:border-text-muted/50">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="font-title-md text-title-md text-text-primary">{model.displayName}</span>
          <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono-sm text-mono-sm text-text-secondary">
            {model.modelKey}
          </code>
          <span className="font-body-sm text-body-sm text-text-secondary">· {model.providerName}</span>
          <div className="flex items-center gap-1.5">
            {multimodal ? <Badge tone="accent">多模态</Badge> : null}
            {context === undefined ? null : (
              <span className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono-sm text-mono-sm text-text-secondary">
                {context}
              </span>
            )}
            {reasoning === undefined ? null : (
              <span className="rounded bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
                思考: {reasoning}
              </span>
            )}
            {overrideProtocol === undefined ? null : (
              <span className="rounded bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
                {overrideProtocol} 协议
              </span>
            )}
            {model.source === 'env' ? <Badge tone="warning">来自环境变量</Badge> : null}
          </div>
        </div>
        {model.purposeNote !== undefined && model.purposeNote !== '' ? (
          <p className="truncate font-body-sm text-body-sm text-text-secondary">{model.purposeNote}</p>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-3">
        {/* #64 will render a reference-count badge here; reserved, never fabricated. */}
        <div aria-hidden="true" className="hidden w-[96px] shrink-0 md:block" />
        {test?.busy === true ? (
          <span role="status" aria-live="polite" className="font-mono-sm text-mono-sm text-text-secondary">
            测试中…
          </span>
        ) : (
          <InlineStatus ok={test?.ok} message={test?.message} />
        )}
        <Toggle
          checked={model.enabled}
          disabled={readOnly}
          label={`启用 ${model.displayName}`}
          onChange={(next) => onToggle(model, next)}
        />
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title="测试连通"
            aria-label="测试连通"
            onClick={() => onTest(model)}
            disabled={test?.busy === true}
            className={ICON_BUTTON}
          >
            <Icon name="network_check" size={16} />
          </button>
          {readOnly ? null : (
            <>
              <button type="button" title="编辑" aria-label="编辑" onClick={() => onEdit(model)} className={ICON_BUTTON}>
                <Icon name="edit" size={16} />
              </button>
              <button
                type="button"
                title="删除"
                aria-label="删除"
                onClick={() => onDelete(model)}
                className={DANGER_ICON_BUTTON}
              >
                <Icon name="delete" size={16} />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const ICON_BUTTON =
  'inline-flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40';
const DANGER_ICON_BUTTON =
  'inline-flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-danger-soft/40 hover:text-danger-ink focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none';
