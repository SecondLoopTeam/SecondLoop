import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { EnvKind } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import { revealEnvironmentVariable } from '../api.js';
import { Icon } from '../icons/Icon.js';
import { EyeIcon, EyeOffIcon, LockIcon } from './env-icons.js';
import { describeEnvError } from './env-utils.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

export interface EnvVariableFormDraft {
  key: string;
  kind: EnvKind;
  value: string;
  description: string;
}

export interface EnvVariableFormModalProps {
  mode: 'create' | 'edit';
  initial: {
    key: string;
    kind: EnvKind;
    value: string;
    description: string;
    filled: boolean;
  };
  existingKeys: string[];
  onSubmit(draft: EnvVariableFormDraft): Promise<void>;
  onClose(): void;
}

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const FIELD_CLASS =
  'h-8 w-full rounded-lg border border-border bg-surface px-space-sm font-body-sm text-body-sm text-text-primary placeholder:text-text-secondary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

let formScopeSeq = 0;

/**
 * The create / edit form for one global environment variable.
 *
 * Duplicate keys are flagged inline the moment they are typed; a secret value is never
 * prefilled, and revealing an existing secret keeps the plaintext only in this component's
 * state until blur, a second eye click or unmount.
 */
export function EnvVariableFormModal(props: EnvVariableFormModalProps) {
  const { mode, initial } = props;
  const [key, setKey] = useState(initial.key);
  const [keyTouched, setKeyTouched] = useState(false);
  const [serverKeyError, setServerKeyError] = useState<string | null>(null);
  const [kind, setKind] = useState<EnvKind>(initial.kind);
  const [value, setValue] = useState(initial.value);
  const [description, setDescription] = useState(initial.description);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [secretVisible, setSecretVisible] = useState(false);
  const [revealedOriginal, setRevealedOriginal] = useState<string | null>(null);
  const [revealBusy, setRevealBusy] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  const scopeRef = useRef(`env-variable-form-${(formScopeSeq += 1)}`);
  const aliveRef = useRef(true);
  const busyRef = useRef(submitting);
  const closeRef = useRef(props.onClose);
  busyRef.current = submitting;
  closeRef.current = props.onClose;
  useModalFocusTrap(panelRef);

  useEffect(() => {
    aliveRef.current = true;
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      if (!busyRef.current) closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      aliveRef.current = false;
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const trimmedKey = key.trim();
  const liveKeyError = useMemo(() => {
    if (mode !== 'create') return null;
    if (trimmedKey === '') {
      return keyTouched ? '请填写变量名' : null;
    }
    if (!KEY_PATTERN.test(trimmedKey)) {
      return '变量名需以字母或下划线开头，仅包含字母、数字、下划线（最长 128 个字符）';
    }
    if (props.existingKeys.includes(trimmedKey)) {
      return '变量名已存在，请换一个名称';
    }
    return null;
  }, [mode, trimmedKey, keyTouched, props.existingKeys]);
  const keyError = serverKeyError ?? liveKeyError;
  const descriptionError =
    description.length > 500 ? '用途说明不能超过 500 个字符' : null;

  const canReveal = mode === 'edit' && kind === 'secret' && initial.filled;

  const maskSecret = () => {
    if (!secretVisible) return;
    if (revealedOriginal !== null && value === revealedOriginal) {
      setValue('');
    }
    setSecretVisible(false);
    setRevealedOriginal(null);
  };

  // A window-level blur must mask the revealed secret just like an input blur.
  useEffect(() => {
    if (!secretVisible) return;
    const hide = () => {
      if (revealedOriginal !== null && value === revealedOriginal) {
        setValue('');
      }
      setSecretVisible(false);
      setRevealedOriginal(null);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') hide();
    };
    window.addEventListener('blur', hide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', hide);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [secretVisible, value, revealedOriginal]);

  const toggleSecret = async () => {
    if (!canReveal) return;
    if (secretVisible) {
      maskSecret();
      return;
    }
    setRevealBusy(true);
    setFormError(null);
    try {
      const revealed = await revealEnvironmentVariable(initial.key);
      if (!aliveRef.current) return;
      setValue(revealed.value);
      setRevealedOriginal(revealed.value);
      setSecretVisible(true);
    } catch (error) {
      if (aliveRef.current) {
        setFormError(`无法显示敏感值：${describeEnvError(error)}`);
      }
    } finally {
      if (aliveRef.current) setRevealBusy(false);
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setKeyTouched(true);
    setServerKeyError(null);
    if (liveKeyError !== null || descriptionError !== null) return;
    const draftValue =
      kind === 'secret' && revealedOriginal !== null && value === revealedOriginal
        ? ''
        : value;
    setSubmitting(true);
    setFormError(null);
    try {
      await props.onSubmit({
        key: trimmedKey,
        kind,
        value: draftValue,
        description: description.trim(),
      });
      props.onClose();
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409 && mode === 'create') {
        setServerKeyError('变量名已存在，请换一个名称');
      } else {
        setFormError(describeEnvError(error));
      }
    } finally {
      if (aliveRef.current) setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="env-variable-form-title"
        className="flex w-full max-w-[480px] flex-col gap-space-md rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start justify-between gap-space-md">
          <div className="flex flex-col gap-1">
            <h2
              id="env-variable-form-title"
              className="font-headline-sm text-headline-sm text-text-primary"
            >
              {mode === 'create' ? '新增环境变量' : '编辑环境变量'}
            </h2>
            <p className="font-body-sm text-body-sm text-text-secondary">
              全局环境变量对全部工作流生效；同名时以工作流共享参数为准。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={submitting}
            onClick={props.onClose}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <form noValidate onSubmit={(event) => void submit(event)} className="flex flex-col gap-space-sm">
          <div className="flex flex-col gap-0.5">
            <label
              htmlFor="env-form-key"
              className="font-label-sm text-label-sm text-text-primary"
            >
              变量名
            </label>
            <input
              id="env-form-key"
              value={key}
              readOnly={mode === 'edit'}
              aria-invalid={keyError !== null}
              aria-describedby={keyError === null ? undefined : 'env-form-key-error'}
              placeholder="如 FEISHU_GROUP_NAME"
              onChange={(event) => {
                setKey(event.target.value);
                setServerKeyError(null);
              }}
              onBlur={() => setKeyTouched(true)}
              className={`${FIELD_CLASS} font-mono-sm ${
                mode === 'edit' ? 'text-text-secondary' : ''
              } ${keyError === null ? '' : 'border-danger'}`}
            />
            {keyError === null ? null : (
              <p
                id="env-form-key-error"
                role="alert"
                className="font-label-sm text-label-sm text-danger-ink"
              >
                {keyError}
              </p>
            )}
            {mode === 'edit' ? (
              <p className="font-label-sm text-label-sm text-text-secondary">
                变量名创建后不可更改。
              </p>
            ) : null}
          </div>

          <div className="flex flex-col gap-0.5">
            <label
              htmlFor="env-form-kind"
              className="font-label-sm text-label-sm text-text-primary"
            >
              类型
            </label>
            {mode === 'create' ? (
              <select
                id="env-form-kind"
                value={kind}
                onChange={(event) => {
                  setKind(event.target.value === 'secret' ? 'secret' : 'plain');
                  setFormError(null);
                }}
                className={FIELD_CLASS}
              >
                <option value="plain">普通</option>
                <option value="secret">敏感</option>
              </select>
            ) : (
              <div
                id="env-form-kind"
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-surface-sunken px-space-sm py-1.5"
              >
                {kind === 'secret' ? (
                  <>
                    <span className="inline-flex h-5 items-center gap-1 rounded-lg bg-accent-soft/70 px-1.5 font-label-sm text-label-sm text-accent-ink">
                      <LockIcon size={12} />
                      <span>敏感</span>
                    </span>
                    <span className="font-label-sm text-label-sm text-text-secondary">
                      敏感值加密保存，类型创建后不可更改
                    </span>
                  </>
                ) : (
                  <>
                    <span className="inline-flex h-5 items-center rounded-lg bg-surface px-1.5 font-label-sm text-label-sm text-text-secondary">
                      普通
                    </span>
                    <span className="font-label-sm text-label-sm text-text-secondary">
                      普通值直接可见、可回退，类型创建后不可更改
                    </span>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-0.5">
            <label
              htmlFor="env-form-value"
              className="font-label-sm text-label-sm text-text-primary"
            >
              值
            </label>
            <div className="relative">
              <input
                id="env-form-value"
                type={kind === 'secret' && !secretVisible ? 'password' : 'text'}
                value={value}
                autoComplete={kind === 'secret' ? 'new-password' : 'off'}
                spellCheck={false}
                placeholder={
                  kind === 'secret'
                    ? mode === 'edit' && initial.filled
                      ? '留空则保留原加密值'
                      : '填写敏感值（可留空，稍后补填）'
                    : '填写变量值（可留空，稍后补填）'
                }
                onChange={(event) => setValue(event.target.value)}
                onBlur={() => {
                  if (kind === 'secret' && secretVisible) maskSecret();
                }}
                className={`${FIELD_CLASS} font-mono-sm ${
                  kind === 'secret' && canReveal ? 'pr-10' : ''
                }`}
              />
              {kind === 'secret' && canReveal ? (
                <button
                  type="button"
                  aria-label={secretVisible ? '隐藏敏感值' : '显示敏感值'}
                  aria-pressed={secretVisible}
                  disabled={revealBusy}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => void toggleSecret()}
                  className="absolute right-1.5 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
                >
                  {secretVisible ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />}
                </button>
              ) : null}
            </div>
            {kind === 'secret' ? (
              <p className="font-label-sm text-label-sm text-text-secondary">
                {mode === 'edit' && initial.filled
                  ? '点眼睛可临时显示并编辑，失焦后立即恢复遮挡；留空保存则保留原加密值。'
                  : '敏感值加密保存，界面默认遮挡；可先留空，稍后在列表中补填。'}
              </p>
            ) : null}
          </div>

          <div className="flex flex-col gap-0.5">
            <label
              htmlFor="env-form-description"
              className="font-label-sm text-label-sm text-text-primary"
            >
              用途说明（可选）
            </label>
            <input
              id="env-form-description"
              value={description}
              placeholder="如 飞书通知默认目标群"
              onChange={(event) => setDescription(event.target.value)}
              className={`${FIELD_CLASS} ${descriptionError === null ? '' : 'border-danger'}`}
            />
            {descriptionError === null ? null : (
              <p role="alert" className="font-label-sm text-label-sm text-danger-ink">
                {descriptionError}
              </p>
            )}
          </div>

          {formError === null ? null : (
            <p
              role="alert"
              className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
            >
              {formError}
            </p>
          )}

          <div className="mt-1 flex justify-end gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={props.onClose}
              className="h-8 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
            >
              {submitting ? '保存中…' : '保存'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
