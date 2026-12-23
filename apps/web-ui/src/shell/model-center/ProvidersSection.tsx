import type { ProviderView } from '@secondloop/core';
import { Icon } from '../../icons/Icon.js';
import { PROTOCOL_LABEL } from './labels.js';
import { Badge, InlineStatus, Toggle } from './primitives.js';

export interface ProviderTestState {
  busy: boolean;
  ok?: boolean;
  message?: string;
}

export interface ProviderPullState {
  busy: boolean;
}

export interface ProvidersSectionProps {
  providers: ProviderView[];
  writable: boolean;
  testState: Record<string, ProviderTestState>;
  pullState?: Record<string, ProviderPullState>;
  onAdd(): void;
  onEdit(provider: ProviderView): void;
  onToggle(provider: ProviderView, enabled: boolean): void;
  onDelete(provider: ProviderView): void;
  onTest(provider: ProviderView): void;
  onPull(provider: ProviderView): void;
}

/**
 * 供应商渠道 — the channel cards (Issue #62, S1).
 *
 * The card shows exactly the facts the operator needs to recognise a channel: name, protocol
 * badge, base URL, whether a key is stored, and a per-kind model count. Reference counts are a
 * #64 concern, so the right-hand action cluster leaves a slot for that badge but renders no
 * number today.
 */
export function ProvidersSection(props: ProvidersSectionProps) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-baseline gap-3">
          <h3 className="font-headline-sm text-headline-sm text-text-primary">供应商渠道</h3>
          <span className="font-body-sm text-body-sm text-text-secondary">
            支持 OpenAI / Anthropic / Gemini / OpenRouter / 自定义中转
          </span>
        </div>
        {props.writable ? (
          <button
            type="button"
            onClick={props.onAdd}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
          >
            <Icon name="add" size={16} />
            <span>添加供应商</span>
          </button>
        ) : null}
      </div>

      {props.providers.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-surface-raised px-4 py-8 text-center">
          <Icon name="hub" size={28} className="text-text-muted" />
          <p className="font-body-md text-body-md text-text-secondary">
            还没有配置任何供应商渠道
          </p>
          {props.writable ? (
            <button
              type="button"
              onClick={props.onAdd}
              className="h-7 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              添加第一个渠道
            </button>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {[...props.providers]
            .sort((a, b) => a.sortOrder - b.sortOrder)
            .map((provider) => {
            const readOnly = !props.writable || provider.source === 'env';
            const test = props.testState[provider.id];
            const pulling = props.pullState?.[provider.id]?.busy === true;
            const modelTotal = provider.modelCounts.llm + provider.modelCounts.image;
            return (
              <div
                key={provider.id}
                className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-surface-raised px-4 py-3 transition-colors hover:border-text-muted/50"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-3">
                  <span className="shrink-0 font-title-md text-title-md text-text-primary">
                    {provider.name}
                  </span>
                  <Badge>{PROTOCOL_LABEL[provider.protocol]}</Badge>
                  <button
                    type="button"
                    title="复制接口地址"
                    onClick={() => copyText(provider.baseUrl)}
                    className="inline-flex min-w-0 items-center gap-1 font-mono-sm text-mono-sm text-text-secondary hover:text-text-primary"
                  >
                    <span className="truncate">{provider.baseUrl}</span>
                    <Icon name="content_copy" size={13} className="shrink-0 text-text-muted" />
                  </button>
                  {provider.hasApiKey ? (
                    <Badge tone="success" dot>
                      API Key 已配置
                    </Badge>
                  ) : (
                    <Badge>未配置 Key</Badge>
                  )}
                  {provider.source === 'env' ? <Badge tone="warning">来自环境变量</Badge> : null}
                  <span className="shrink-0 font-body-sm text-body-sm text-text-secondary">
                    {modelTotal} 个模型
                  </span>
                  {test?.busy === true ? (
                    <BusyStatus label="测试中…" />
                  ) : (
                    <InlineStatus ok={test?.ok} message={test?.message} />
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <Toggle
                    checked={provider.enabled}
                    disabled={readOnly}
                    label={`启用 ${provider.name}`}
                    onChange={(next) => props.onToggle(provider, next)}
                  />
                  <div className="h-4 w-px bg-border" />
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => props.onTest(provider)}
                      disabled={test?.busy === true}
                      className={ACTION_CLASS}
                    >
                      测试连通
                    </button>
                    {readOnly ? null : (
                      <>
                        <button
                          type="button"
                          onClick={() => props.onPull(provider)}
                          disabled={pulling}
                          aria-busy={pulling}
                          className={`${ACTION_CLASS} inline-flex items-center gap-1 disabled:cursor-not-allowed`}
                        >
                          {pulling ? (
                            <>
                              <Icon
                                name="progress_activity"
                                size={14}
                                className="animate-spin motion-reduce:animate-none"
                              />
                              <span>拉取中…</span>
                            </>
                          ) : (
                            '拉取模型'
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => props.onEdit(provider)}
                          className={ACTION_CLASS}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          onClick={() => props.onDelete(provider)}
                          className={DANGER_CLASS}
                        >
                          删除
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
            })}
        </div>
      )}
    </section>
  );
}

function BusyStatus({ label }: { label: string }) {
  return (
    <span role="status" aria-live="polite" className="font-mono-sm text-mono-sm text-text-secondary">
      {label}
    </span>
  );
}

const ACTION_CLASS =
  'h-7 rounded-lg px-2 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40';
const DANGER_CLASS =
  'h-7 rounded-lg px-2 font-label-md text-label-md text-danger-ink transition-colors hover:bg-danger-soft/40 focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none';

async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard?.writeText(value);
  } catch {
    // Clipboard can be denied; the address is still visible, so this is a convenience only.
  }
}
