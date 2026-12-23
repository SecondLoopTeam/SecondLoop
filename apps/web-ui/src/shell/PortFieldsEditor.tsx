import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { FieldKind, PortSpec } from '@secondloop/core';

/**
 * The editable list of fields a step expects to find in its input ports.
 *
 * Field-gap warnings are advisory and only run when both sides declare their fields, so this
 * editor is the missing write side: it edits `inputs[].dataType.requiredFields` in place of
 * the step definition, without touching any sibling port or field. Keys may be plain names
 * (`title`) or canonical field paths (`videos[].link`).
 */

export const REQUIRED_FIELD_KEY_PATTERN =
  /^[A-Za-z_][A-Za-z0-9_]*(\[\]\.[A-Za-z_][A-Za-z0-9_]*|\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export const FIELD_KINDS: readonly FieldKind[] = [
  'string',
  'number',
  'boolean',
  'array',
  'object',
];

export interface PortFieldsEditorProps {
  /** The ports whose `dataType.requiredFields` this editor edits. */
  ports: PortSpec[];
  /** Called with a new `PortSpec[]`; the passed-in `ports` and its nested objects are never mutated. */
  onChange: (next: PortSpec[]) => void | Promise<void>;
  disabled?: boolean;
  /** Heading; defaults to 「期望输入字段」 so existing input callers are unchanged. */
  title?: string;
  /** The one-line advisory under the heading. */
  hint?: string;
  /** The empty state when `ports` is empty. */
  emptyPortsHint?: string;
  /** Accessible label for the section. */
  ariaLabel?: string;
}

/** Safety valve for a dropped parent write: never leave the editor latched busy forever. */
export const PORT_FIELDS_BUSY_FALLBACK_MS = 1500;

function normalizedKey(key: string): string {
  return key.trim().toLowerCase();
}

function fieldEntries(port: PortSpec): Array<[string, FieldKind]> {
  return Object.entries(port.dataType.requiredFields ?? {});
}

interface PortFieldRowProps {
  port: PortSpec;
  onAdd(key: string, kind: FieldKind): void;
  onRemove(key: string): void;
  disabled: boolean;
}

function PortFieldRow(props: PortFieldRowProps) {
  const { port, disabled } = props;
  const keyInputId = useId();
  const kindSelectId = useId();
  const errorId = useId();
  const [draftKey, setDraftKey] = useState('');
  const [draftKind, setDraftKind] = useState<FieldKind>('string');
  const [error, setError] = useState<string | null>(null);
  const entries = fieldEntries(port);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled) return;

    const raw = draftKey.trim();
    if (raw === '') {
      setError('请输入字段名');
      return;
    }
    if (!REQUIRED_FIELD_KEY_PATTERN.test(raw)) {
      setError('字段名格式不合法，示例：videos[].link');
      return;
    }
    const candidate = normalizedKey(raw);
    const duplicate = entries.some(([key]) => normalizedKey(key) === candidate);
    if (duplicate) {
      setError(`字段「${raw}」已存在，请勿重复添加`);
      return;
    }

    props.onAdd(raw, draftKind);
    setDraftKey('');
    setDraftKind('string');
    setError(null);
  };

  return (
    <div
      data-port-slot={port.slot}
      className="flex flex-col gap-2 rounded-lg border border-border bg-surface-raised p-3"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="break-all font-mono-md text-mono-md font-semibold text-text-primary">
          {port.slot}
        </span>
        {port.label === '' ? null : (
          <span className="break-words font-body-sm text-body-sm text-text-secondary">
            {port.label}
          </span>
        )}
      </div>

      {entries.length === 0 ? (
        <p
          data-port-fields-empty="fields"
          className="font-body-sm text-body-sm text-text-muted"
        >
          尚未声明期望字段
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {entries.map(([key, kind]) => (
            <li
              key={key}
              data-field-key={key}
              className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-surface px-2 py-1.5"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="min-w-0 break-all font-mono-sm text-mono-sm text-text-primary">
                  {key}
                </span>
                <span className="inline-flex h-5 shrink-0 items-center rounded-lg bg-accent-soft px-1.5 font-mono-sm text-mono-sm text-accent-ink">
                  {kind}
                </span>
              </div>
              <button
                type="button"
                data-field-action="delete"
                aria-label={`删除字段 ${key}`}
                disabled={disabled}
                onClick={() => {
                  if (!disabled) props.onRemove(key);
                }}
                className="h-6 shrink-0 rounded-lg px-2 font-label-sm text-label-sm text-danger-ink transition-colors hover:bg-danger-soft/40 focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
              >
                删除
              </button>
            </li>
          ))}
        </ul>
      )}

      <form noValidate onSubmit={submit} className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <label htmlFor={keyInputId} className="sr-only">
            新增字段名（{port.slot}）
          </label>
          <input
            id={keyInputId}
            type="text"
            data-field-input="key"
            aria-label={`端口 ${port.slot} 的新增字段名`}
            aria-invalid={error === null ? undefined : true}
            aria-describedby={error === null ? undefined : errorId}
            value={draftKey}
            disabled={disabled}
            placeholder="例如 videos[].link"
            onChange={(event) => {
              setDraftKey(event.target.value);
              if (error !== null) setError(null);
            }}
            className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-surface px-2 font-mono-sm text-mono-sm text-text-primary placeholder:text-text-muted focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
          />
          <label htmlFor={kindSelectId} className="sr-only">
            字段类型（{port.slot}）
          </label>
          <select
            id={kindSelectId}
            data-field-input="kind"
            aria-label={`端口 ${port.slot} 的新增字段类型`}
            value={draftKind}
            disabled={disabled}
            onChange={(event) => {
              setDraftKind(event.target.value as FieldKind);
            }}
            className="h-7 rounded-lg border border-border bg-surface px-1.5 font-mono-sm text-mono-sm text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
          >
            {FIELD_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
          <button
            type="submit"
            data-field-action="add"
            disabled={disabled}
            className="h-7 shrink-0 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-accent-ink transition-colors hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
          >
            添加字段
          </button>
        </div>
        {error === null ? null : (
          <p
            id={errorId}
            role="alert"
            data-field-error="true"
            className="font-body-sm text-body-sm text-danger-ink"
          >
            {error}
          </p>
        )}
      </form>
    </div>
  );
}

export function PortFieldsEditor(props: PortFieldsEditorProps) {
  const {
    ports,
    disabled = false,
    title = '期望输入字段',
    hint = '字段缺口预警是提示性的，不阻断运行；两端都声明后才参与检查',
    emptyPortsHint = '该步骤没有输入端口',
    ariaLabel = '期望输入字段',
  } = props;
  // P2-7: a rapid second add/remove while the shell's direct-apply write is in flight was
  // dropped by `directApplyingRef` while the form had already cleared itself. Hold the
  // editor briefly busy until the parent confirms by delivering new `ports`, with a timer
  // fallback so a rejected write cannot latch the form shut.
  const [applying, setApplying] = useState(false);
  const applyingRef = useRef(false);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearApplying = (): void => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    applyingRef.current = false;
    setApplying(false);
  };

  useEffect(() => {
    // The parent confirms a write by handing down the new ports array.
    clearApplying();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ports]);

  useEffect(
    () => () => {
      if (fallbackTimerRef.current !== null) clearTimeout(fallbackTimerRef.current);
    },
    [],
  );

  const commit = (next: PortSpec[]): void => {
    if (disabled || applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    if (fallbackTimerRef.current !== null) clearTimeout(fallbackTimerRef.current);
    fallbackTimerRef.current = setTimeout(() => {
      fallbackTimerRef.current = null;
      applyingRef.current = false;
      setApplying(false);
    }, PORT_FIELDS_BUSY_FALLBACK_MS);
    const result = props.onChange(next);
    if (result !== undefined) {
      void Promise.resolve(result).finally(clearApplying);
    }
  };

  const addField = (portIndex: number, key: string, kind: FieldKind) => {
    if (disabled || applyingRef.current) return;
    const next = ports.map((port, index) => {
      if (index !== portIndex) return port;
      return {
        ...port,
        dataType: {
          ...port.dataType,
          requiredFields: {
            ...(port.dataType.requiredFields ?? {}),
            [key]: kind,
          },
        },
      };
    });
    commit(next);
  };

  const removeField = (portIndex: number, key: string) => {
    if (disabled || applyingRef.current) return;
    const next = ports.map((port, index) => {
      if (index !== portIndex) return port;
      const rest = { ...(port.dataType.requiredFields ?? {}) };
      delete rest[key];
      return {
        ...port,
        dataType: {
          ...port.dataType,
          requiredFields: rest,
        },
      };
    });
    commit(next);
  };

  const controlsDisabled = disabled || applying;

  return (
    <section
      data-port-fields-editor="true"
      data-port-fields-applying={applying ? 'true' : 'false'}
      aria-label={ariaLabel}
      aria-busy={applying || undefined}
      className="flex flex-col gap-3"
    >
      <div className="flex flex-col gap-1">
        <h3 className="font-label-md text-label-md text-text-primary">{title}</h3>
        <p className="font-body-sm text-body-sm text-text-muted">{hint}</p>
      </div>

      {ports.length === 0 ? (
        <p
          data-port-fields-empty="ports"
          className="rounded-lg border border-border bg-surface-sunken px-3 py-2 font-body-sm text-body-sm text-text-secondary"
        >
          {emptyPortsHint}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {ports.map((port, index) => (
            <PortFieldRow
              key={`${port.slot}:${String(index)}`}
              port={port}
              disabled={controlsDisabled}
              onAdd={(key, kind) => addField(index, key, kind)}
              onRemove={(key) => removeField(index, key)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
