import { useEffect, useRef, useState } from 'react';
import type { ProviderProtocol, ProviderView } from '@secondloop/core';
import { Icon } from '../../icons/Icon.js';
import { isTopEscapeScope, pushEscapeScope } from '../modal-escape-scope.js';
import { useModalFocusTrap } from '../useModalFocusTrap.js';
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

export interface ProviderFormModalProps {
  mode: 'create' | 'edit';
  provider?: ProviderView;
  busy: boolean;
  error: string | null;
  onSubmit(draft: ProviderDraft): void;
  onClose(): void;
}

let formScopeSeq = 0;

/**
 * The add / edit channel form (Issue #62).
 *
 * The key field never receives a value from the server: on edit it starts empty and the
 * placeholder promises "留空表示保留原密钥" when a key is already stored, or
 * "留空表示暂不配置" when creating a channel (or editing one with no key), so a name change
 * cannot silently wipe a key the operator did not retype. Presets only fill the base URL and protocol — the name and key stay
 * the operator's to set.
 */
export function ProviderFormModal(props: ProviderFormModalProps) {
  const editing = props.mode === 'edit' && props.provider !== undefined;
  const [name, setName] = useState(props.provider?.name ?? '');
  const [protocol, setProtocol] = useState<ProviderProtocol>(props.provider?.protocol ?? 'openai');
  const [baseUrl, setBaseUrl] = useState(props.provider?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [enabled, setEnabled] = useState(props.provider?.enabled ?? true);
  const [touched, setTouched] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const scopeRef = useRef(`provider-form-${(formScopeSeq += 1)}`);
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

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-text-primary/30 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="provider-form-title"
        className="flex w-full max-w-[480px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-center justify-between border-b border-border px-space-lg py-space-md">
          <h2 id="provider-form-title" className="font-headline-sm text-headline-sm text-text-primary">
            {editing ? '编辑供应商渠道' : '添加供应商渠道'}
          </h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="flex flex-col gap-space-md overflow-y-auto px-space-lg py-space-md">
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
                editing && props.provider?.hasApiKey
                  ? '留空表示保留原密钥'
                  : '留空表示暂不配置'
              }
              onChange={(event) => setApiKey(event.target.value)}
            />
          </Field>

          <div className="flex items-center justify-between rounded-lg border border-border bg-surface-sunken/40 px-3 py-2">
            <span className="font-label-md text-label-md text-text-primary">启用该渠道</span>
            <Toggle checked={enabled} onChange={setEnabled} label="启用该渠道" />
          </div>

          {props.error !== null ? (
            <p role="alert" aria-live="assertive" className="font-body-sm text-body-sm text-danger">
              {props.error}
            </p>
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border bg-surface-sunken/40 px-space-lg py-space-md">
          <button
            type="button"
            onClick={props.onClose}
            className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
          >
            取消
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={props.busy}
            className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
          >
            {props.busy ? '保存中…' : editing ? '保存修改' : '创建渠道'}
          </button>
        </footer>
      </div>
    </div>
  );
}
