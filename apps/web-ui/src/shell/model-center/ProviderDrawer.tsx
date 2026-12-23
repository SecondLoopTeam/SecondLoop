import { useState } from 'react';
import type { ProviderProtocol, ProviderView } from '@secondloop/core';
import { SideFormDrawer } from '../SideFormDrawer.js';
import { PROTOCOL_OPTIONS, PROVIDER_PRESETS } from './labels.js';
import { FIELD_CLASS, Field, Toggle } from './primitives.js';

export interface ProviderDraft {
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  /** Empty means "keep the stored key" (editing) or "no key yet" (creating). */
  apiKey: string;
  enabled: boolean;
}

/** The channel connectivity probe result the panel owns and hands down (see ModelCenterPanel). */
export interface ProviderDrawerTestState {
  busy: boolean;
  ok?: boolean;
  message?: string;
}

export interface ProviderDrawerProps {
  mode: 'create' | 'edit';
  provider?: ProviderView;
  busy: boolean;
  error: string | null;
  /** Editing only: run the saved-channel connectivity probe (reuses the panel's `testProvider`). */
  onTest?(): void;
  /** The probe state for this channel, shown beside the edit-mode 测试连通 entry. */
  testState?: ProviderDrawerTestState;
  /**
   * Editing only: the footer-left 「删除渠道」 action. It calls back into the panel's existing
   * reference guard, which opens the confirm dialog or the 409 blocked-delete dialog — the
   * drawer never deletes by itself.
   */
  onDelete?(): void;
  onSubmit(draft: ProviderDraft): void;
  onClose(): void;
}

/**
 * The add / edit channel drawer (Issue #62; unified onto the shared right-side drawer).
 *
 * Rides on `SideFormDrawer` so it shares the model drawer's width, scrim, header, sticky
 * action bar, light/dark tokens and keyboard behaviour. The key field never receives a value
 * from the server: on edit it starts empty and the placeholder promises 「留空表示保留原密钥」
 * when a key is already stored, or 「留空表示暂不配置」 when creating a channel (or editing one
 * with no key), so a name change cannot silently wipe a key the operator did not retype.
 * Presets only fill the base URL and protocol — the name and key stay the operator's to set.
 */
export function ProviderDrawer(props: ProviderDrawerProps) {
  const editing = props.mode === 'edit' && props.provider !== undefined;
  const [name, setName] = useState(props.provider?.name ?? '');
  const [protocol, setProtocol] = useState<ProviderProtocol>(props.provider?.protocol ?? 'openai');
  const [baseUrl, setBaseUrl] = useState(props.provider?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [enabled, setEnabled] = useState(props.provider?.enabled ?? true);
  const [touched, setTouched] = useState(false);

  const nameError = touched && name.trim() === '' ? '请填写渠道名称' : null;
  const urlError = touched && baseUrl.trim() === '' ? '请填写接口地址' : null;
  const valid = name.trim() !== '' && baseUrl.trim() !== '';

  const submit = () => {
    setTouched(true);
    if (!valid) return;
    props.onSubmit({
      name: name.trim(),
      protocol,
      baseUrl: baseUrl.trim(),
      apiKey,
      enabled,
    });
  };

  const testState = props.testState;

  return (
    <SideFormDrawer
      title={editing ? '编辑供应商渠道' : '添加供应商渠道'}
      titleId="provider-drawer-title"
      badgeLabel="供应商渠道"
      onClose={props.onClose}
      primaryLabel={editing ? '保存修改' : '创建渠道'}
      onPrimary={submit}
      primaryBusy={props.busy}
      footerLeft={
        editing && props.onDelete !== undefined ? (
          <button
            type="button"
            onClick={props.onDelete}
            className="h-8 rounded-lg px-space-sm font-label-md text-label-md text-danger-ink transition-colors hover:bg-danger-soft/40"
          >
            删除渠道
          </button>
        ) : undefined
      }
    >
      {editing ? null : (
        <div className="flex flex-col gap-1.5">
          <span className="font-label-md text-label-md text-text-primary">常见厂商预设</span>
          <div className="flex flex-wrap gap-1.5">
            {PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  setProtocol(preset.protocol);
                  setBaseUrl(preset.baseUrl);
                  if (name.trim() === '') setName(preset.label);
                }}
                className="h-7 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-secondary hover:border-accent hover:text-text-primary"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <Field id="provider-name" label="渠道名称" required hint={nameError ?? undefined}>
        <input
          id="provider-name"
          type="text"
          className={FIELD_CLASS}
          value={name}
          placeholder="如 OpenAI 官方"
          onChange={(event) => setName(event.target.value)}
        />
      </Field>

      <Field id="provider-protocol" label="默认接口格式">
        <select
          id="provider-protocol"
          className={FIELD_CLASS}
          value={protocol}
          onChange={(event) => setProtocol(event.target.value as ProviderProtocol)}
        >
          {PROTOCOL_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </Field>

      <Field id="provider-base-url" label="接口地址" required hint={urlError ?? undefined}>
        <input
          id="provider-base-url"
          type="text"
          className={`${FIELD_CLASS} font-mono-sm`}
          value={baseUrl}
          placeholder="https://api.openai.com/v1"
          onChange={(event) => setBaseUrl(event.target.value)}
        />
      </Field>

      <Field
        id="provider-api-key"
        label="API Key"
        hint={editing && props.provider?.hasApiKey ? '已加密保存，留空表示保留原密钥' : undefined}
      >
        <input
          id="provider-api-key"
          type="password"
          autoComplete="new-password"
          className={`${FIELD_CLASS} font-mono-sm`}
          value={apiKey}
          placeholder={
            editing && props.provider?.hasApiKey ? '留空表示保留原密钥' : '留空表示暂不配置'
          }
          onChange={(event) => setApiKey(event.target.value)}
        />
      </Field>

      {editing && props.onTest !== undefined ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-1.5">
          <span className="font-label-md text-label-md text-text-primary">连通测试</span>
          <div className="flex items-center gap-1.5">
            {testState?.message === undefined ? null : (
              <span
                role="status"
                aria-live="polite"
                className={`font-body-sm text-body-sm ${testState.ok === false ? 'text-danger' : 'text-success'}`}
              >
                {testState.message}
              </span>
            )}
            <button
              type="button"
              onClick={props.onTest}
              disabled={testState?.busy === true}
              className="h-7 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
            >
              {testState?.busy === true ? '测试中…' : '测试连通'}
            </button>
          </div>
        </div>
      ) : null}

      <div className="flex items-center justify-between rounded-lg border border-border bg-surface-sunken/40 px-3 py-2">
        <span className="font-label-md text-label-md text-text-primary">启用该渠道</span>
        <Toggle checked={enabled} onChange={setEnabled} label="启用该渠道" />
      </div>

      {props.error !== null ? (
        <p role="alert" aria-live="assertive" className="font-body-sm text-body-sm text-danger">
          {props.error}
        </p>
      ) : null}
    </SideFormDrawer>
  );
}
