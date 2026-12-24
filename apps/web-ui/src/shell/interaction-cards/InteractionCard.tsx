import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type {
  ChoiceOption,
  InteractionAnswerV1,
  InteractionCardV1,
  InteractionCardView,
  MiniFormField,
  SkillDiffAction,
  SkillDiffFile,
} from '@secondloop/core';
import {
  summarizeInteractionAnswer,
  validateInteractionAnswer,
  validateInteractionCard,
} from '@secondloop/core';
import { Icon } from '../../icons/Icon.js';
import type { InteractionCardDisplayStatus, InteractionCardProps } from './types.js';

/**
 * Issue #95 WP4 · 5 类标准交互卡片（对话流内嵌，非模态）。
 *
 * 视觉严格对齐 `docs/design/09016846….html`（明）/`4c2685e7….html`（暗）屏组 1：
 * - 全部颜色取自 `theme.css` 语义 token，组件内零硬编码色值；
 * - 卡片字段一律 React 文本节点纯文本渲染，绝不 `dangerouslySetInnerHTML`/Markdown/外链；
 * - 4 态：待答(pending)/提交中(submitting)/已选归档(answered，紧凑可展开回看)/已跳过(skipped)；
 * - 可访问性：`role=radiogroup/checkbox/switch`、label 关联、键盘方向键 / 空格外按钮原生可点；
 * - 提交前用 core `validateInteractionAnswer` 做前端校验，非法只给温和中文提示。
 *
 * 渲染前再用 core `validateInteractionCard` 对载荷做二次校验：不合法则降级为温和纯文本提示，
 * 绝不白屏、绝不渲染破损卡片（对应 Spec §5 L3）。
 */

const CHANGE_LABEL: Record<SkillDiffFile['change'], string> = {
  added: '新增',
  modified: '修改',
  removed: '删除',
};

const CHANGE_TONE: Record<SkillDiffFile['change'], string> = {
  added: 'text-success',
  modified: 'text-warning-ink',
  removed: 'text-danger',
};

const ACTION_LABEL: Record<SkillDiffAction, string> = {
  apply_and_rerun: '应用修改并单步重跑',
  apply_only: '仅应用修改',
  discuss: '暂不修改（继续讨论）',
  skip: '跳过',
};

function isActiveStatus(status: InteractionCardDisplayStatus): boolean {
  return status === 'pending' || status === 'submitting';
}

/** 归档摘要：优先用服务端 `answerSummary`，其次用 core 纯函数从作答重算，最后兜底。 */
function resolveSummary(
  payload: InteractionCardV1,
  response: InteractionAnswerV1 | null | undefined,
  answerSummary: string | null | undefined,
): string {
  if (typeof answerSummary === 'string' && answerSummary.trim() !== '') return answerSummary;
  if (response !== null && response !== undefined) {
    return summarizeInteractionAnswer(payload, response);
  }
  return '已提交';
}

function skippedLabel(status: InteractionCardDisplayStatus): string {
  if (status === 'superseded') return '已由新消息替代';
  if (status === 'expired') return '已过期';
  return '已跳过';
}

export function InteractionCard(props: InteractionCardProps) {
  const { card, status } = props;

  // 二次校验载荷：不合法（旧数据/手改库/降级）→ 温和纯文本提示，绝不让它把面板弄坏。
  const validated = useMemo(() => {
    if (card.card === undefined) return null;
    return validateInteractionCard(card.card);
  }, [card.card]);

  if (validated === null || validated.ok !== true) {
    return (
      <div
        data-interaction-card-id={card.id}
        data-interaction-status={status}
        className="rounded-xl border border-border/60 bg-surface-sunken px-3 py-2 font-body-sm text-body-sm leading-snug text-text-secondary"
      >
        这条交互卡片暂不可用，请直接用文字继续告诉我想怎么处理。
      </div>
    );
  }

  const payload = validated.card;

  if (!isActiveStatus(status)) {
    return <ArchivedRow payload={payload} {...props} />;
  }

  return <ActiveCard payload={payload} {...props} />;
}

// ---------------------------------------------------------------------------
// 待答 / 提交中
// ---------------------------------------------------------------------------

interface ActiveBodyProps {
  payload: InteractionCardV1;
  busy: boolean;
  submitting: boolean;
  submit(raw: unknown): void;
  skip(): void;
}

function multiChoiceHint(
  payload: Extract<InteractionCardV1, { kind: 'multi_choice' }>,
): string | undefined {
  const parts: string[] = [];
  const min = payload.minSelect ?? 0;
  const max = payload.maxSelect ?? payload.options.length;
  if (min > 0) parts.push(`至少选 ${min} 项`);
  if (max < payload.options.length) parts.push(`最多选 ${max} 项`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function ActiveCard(
  props: { payload: InteractionCardV1; card: InteractionCardView } & InteractionCardProps,
) {
  const { payload, status, onRespond } = props;
  const [localError, setLocalError] = useState<string | null>(null);
  const submitting = status === 'submitting' || props.busy === true;
  // Synchronous in-flight guard: two rapid clicks in one tick both pass the `busy` render
  // check, so the ref is what actually stops a second submit from overwriting the archived
  // state. Resets when the card returns to an interactive (pending) state.
  const inFlightRef = useRef(false);
  useEffect(() => {
    if (status !== 'submitting' && props.busy !== true) inFlightRef.current = false;
  }, [status, props.busy]);

  const submit = (raw: unknown): void => {
    if (inFlightRef.current || submitting) return;
    const result = validateInteractionAnswer(payload, raw);
    if (!result.ok) {
      setLocalError(result.issues.map((issue) => issue.message).join('；'));
      return;
    }
    setLocalError(null);
    inFlightRef.current = true;
    void onRespond(result.answer);
  };

  const skip = (): void => {
    setLocalError(null);
    void props.onSkip();
  };

  const errorText = props.error ?? localError;
  const aside = payload.kind === 'multi_choice' ? multiChoiceHint(payload) : undefined;

  return (
    <section
      data-interaction-card-id={props.card.id}
      data-interaction-card-kind={payload.kind}
      data-interaction-status={status}
      aria-label={payload.title}
      className="space-y-space-md rounded-xl border border-border bg-surface p-space-md"
    >
      <CardHeading payload={payload} status={status} busy={submitting} aside={aside} />

      <Body payload={payload} busy={submitting} submitting={submitting} submit={submit} skip={skip} />

      {errorText !== null && errorText !== '' ? (
        <p
          role="alert"
          data-interaction-error="true"
          className="rounded-lg border border-danger/30 bg-danger-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm leading-snug text-danger"
        >
          {errorText}
        </p>
      ) : null}
    </section>
  );
}

function CardHeading(props: {
  payload: InteractionCardV1;
  status: InteractionCardDisplayStatus;
  busy: boolean;
  aside?: string;
}) {
  const { payload } = props;
  const showSubmitting = props.busy || props.status === 'submitting';
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-title-md text-title-md text-text-primary">{payload.title}</h3>
        {props.aside !== undefined ? (
          <span className="shrink-0 font-label-sm text-label-sm text-text-secondary">
            {props.aside}
          </span>
        ) : null}
        {showSubmitting ? (
          <span className="shrink-0 font-label-sm text-label-sm text-text-muted">提交中…</span>
        ) : null}
      </div>
      {payload.description !== undefined && payload.description !== '' ? (
        <p className="font-body-sm text-body-sm leading-snug text-text-secondary">
          {payload.description}
        </p>
      ) : null}
    </div>
  );
}

function Body(props: ActiveBodyProps) {
  const { payload } = props;
  switch (payload.kind) {
    case 'single_choice':
      return <SingleChoiceBody {...props} payload={payload} />;
    case 'multi_choice':
      return <MultiChoiceBody {...props} payload={payload} />;
    case 'confirm':
      return <ConfirmBody {...props} payload={payload} />;
    case 'mini_form':
      return <MiniFormBody {...props} payload={payload} />;
    case 'skill_diff_confirm':
      return <SkillDiffBody {...props} payload={payload} />;
    default:
      return null;
  }
}

function FooterActions(props: {
  busy: boolean;
  submitLabel: string;
  onSkip: () => void;
  onSubmit: () => void;
}) {
  return (
    <div className="flex items-center justify-end gap-space-sm pt-1">
      <button
        type="button"
        disabled={props.busy}
        onClick={props.onSkip}
        className="h-7 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken disabled:opacity-40"
      >
        跳过
      </button>
      <button
        type="button"
        disabled={props.busy}
        onClick={props.onSubmit}
        className="h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
      >
        {props.submitLabel}
      </button>
    </div>
  );
}

// ---- single_choice ----

function SingleChoiceBody(
  props: ActiveBodyProps & { payload: Extract<InteractionCardV1, { kind: 'single_choice' }> },
) {
  const { payload, busy } = props;
  const [selected, setSelected] = useState<string | null>(null);
  const [other, setOther] = useState('');
  const groupLabelId = useId();
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const options = payload.options;

  const move = (delta: number): void => {
    if (options.length === 0) return;
    const currentIndex = selected === null ? -1 : options.findIndex((o) => o.id === selected);
    const nextIndex = (currentIndex + delta + options.length) % options.length;
    const next = options[nextIndex];
    if (next !== undefined) {
      setSelected(next.id);
      // Move focus with the selection so arrow-key navigation lands on the chosen radio.
      radioRefs.current[nextIndex]?.focus();
    }
  };

  const buildAnswer = (): InteractionAnswerV1 => {
    const trimmed = other.trim();
    return {
      kind: 'single_choice',
      ...(selected !== null ? { optionId: selected } : {}),
      ...(payload.allowOther === true && trimmed !== '' ? { other: trimmed } : {}),
    };
  };

  return (
    <div className="space-y-space-md">
      <div
        role="radiogroup"
        aria-labelledby={groupLabelId}
        className="space-y-2"
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
            event.preventDefault();
            move(1);
          } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
            event.preventDefault();
            move(-1);
          }
        }}
      >
        <span id={groupLabelId} className="sr-only">
          {payload.title}
        </span>
        {options.map((option, index) => (
          <RadioOption
            key={option.id}
            option={option}
            selected={selected === option.id}
            disabled={busy}
            tabIndex={selected === null ? (index === 0 ? 0 : -1) : selected === option.id ? 0 : -1}
            buttonRef={(element) => {
              radioRefs.current[index] = element;
            }}
            onSelect={() => setSelected(option.id)}
          />
        ))}
      </div>

      {payload.allowOther === true ? (
        <div className="space-y-1">
          <label htmlFor={`${groupLabelId}-other`} className="block font-label-sm text-label-sm text-text-secondary">
            其他（自由输入补充）
          </label>
          <input
            id={`${groupLabelId}-other`}
            type="text"
            value={other}
            disabled={busy}
            onChange={(event) => setOther(event.target.value)}
            placeholder={payload.otherPlaceholder ?? '输入补充说明…'}
            className="h-[30px] w-full rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />
        </div>
      ) : null}

      <FooterActions
        busy={busy}
        submitLabel="确认选择"
        onSkip={props.skip}
        onSubmit={() => props.submit(buildAnswer())}
      />
    </div>
  );
}

function RadioOption(props: {
  option: ChoiceOption;
  selected: boolean;
  disabled: boolean;
  tabIndex: number;
  buttonRef(element: HTMLButtonElement | null): void;
  onSelect(): void;
}) {
  const { option, selected } = props;
  return (
    <button
      ref={props.buttonRef}
      type="button"
      role="radio"
      aria-checked={selected}
      tabIndex={props.tabIndex}
      disabled={props.disabled}
      data-option-id={option.id}
      onClick={props.onSelect}
      className={`flex w-full items-start gap-2.5 rounded-xl border p-2.5 text-left transition-all disabled:opacity-60 ${
        selected
          ? 'border-accent bg-accent-soft/60'
          : 'border-border bg-surface hover:bg-surface-sunken'
      }`}
    >
      <span
        aria-hidden="true"
        className={`mt-0.5 h-4 w-4 shrink-0 rounded-full ${
          selected ? 'border-4 border-accent bg-surface' : 'border border-border bg-surface'
        }`}
      />
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex flex-wrap items-center gap-1.5">
          <span
            className={`font-label-md text-label-md text-text-primary${selected ? ' font-semibold' : ''}`}
          >
            {option.label}
          </span>
          {option.recommended === true ? (
            <span className="rounded bg-accent-soft px-1.5 py-0.5 font-label-sm text-label-sm text-accent-ink">
              推荐
            </span>
          ) : null}
        </span>
        {option.description !== undefined && option.description !== '' ? (
          <span className="block font-body-sm text-body-sm leading-snug text-text-secondary">
            {option.description}
          </span>
        ) : null}
      </span>
    </button>
  );
}

// ---- multi_choice ----

function MultiChoiceBody(
  props: ActiveBodyProps & { payload: Extract<InteractionCardV1, { kind: 'multi_choice' }> },
) {
  const { payload, busy } = props;
  const [checked, setChecked] = useState<string[]>([]);
  const [other, setOther] = useState('');
  const groupLabelId = useId();
  const toggle = (id: string): void => {
    setChecked((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  };

  const buildAnswer = (): InteractionAnswerV1 => {
    const trimmed = other.trim();
    return {
      kind: 'multi_choice',
      optionIds: checked,
      ...(payload.allowOther === true && trimmed !== '' ? { other: trimmed } : {}),
    };
  };

  return (
    <div className="space-y-space-md">
      <span id={groupLabelId} className="sr-only">
        {payload.title}
      </span>

      <div role="group" aria-labelledby={groupLabelId} className="flex flex-wrap gap-1.5">
        {payload.options.map((option) => {
          const isChecked = checked.includes(option.id);
          return (
            <button
              key={option.id}
              type="button"
              role="checkbox"
              aria-checked={isChecked}
              disabled={busy}
              data-option-id={option.id}
              onClick={() => toggle(option.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-label-md text-label-md transition-all disabled:opacity-60 ${
                isChecked
                  ? 'border-accent bg-accent-soft/60 text-accent-ink'
                  : 'border-border bg-surface text-text-secondary hover:bg-surface-sunken'
              }`}
            >
              <span
                aria-hidden="true"
                className={`flex h-4 w-4 items-center justify-center rounded-[3px] border ${
                  isChecked ? 'border-accent bg-accent-solid text-white' : 'border-border bg-surface'
                }`}
              >
                {isChecked ? <Icon name="check" size={11} /> : null}
              </span>
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>

      {payload.allowOther === true ? (
        <div className="space-y-1 border-t border-border/40 pt-2">
          <label htmlFor={`${groupLabelId}-other`} className="block font-label-sm text-label-sm text-text-secondary">
            其他（自由输入补充）
          </label>
          <input
            id={`${groupLabelId}-other`}
            type="text"
            value={other}
            disabled={busy}
            onChange={(event) => setOther(event.target.value)}
            placeholder="输入补充说明…"
            className="h-[30px] w-full rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />
        </div>
      ) : null}

      <FooterActions
        busy={busy}
        submitLabel="确认提交"
        onSkip={props.skip}
        onSubmit={() => props.submit(buildAnswer())}
      />
    </div>
  );
}

// ---- confirm ----

function ConfirmBody(
  props: ActiveBodyProps & { payload: Extract<InteractionCardV1, { kind: 'confirm' }> },
) {
  const { payload, busy } = props;
  const danger = payload.tone === 'danger';
  return (
    <div className="flex items-center justify-end gap-space-sm pt-1">
      <button
        type="button"
        disabled={busy}
        onClick={() => props.submit({ kind: 'confirm', action: 'cancel' })}
        className="h-7 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken disabled:opacity-40"
      >
        {payload.cancelLabel ?? '取消'}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => props.submit({ kind: 'confirm', action: 'confirm' })}
        className={
          danger
            ? 'h-7 rounded-lg bg-danger-solid px-3 font-label-md text-label-md text-white hover:opacity-90 disabled:opacity-40'
            : 'h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40'
        }
      >
        {payload.confirmLabel ?? '确认'}
      </button>
    </div>
  );
}

// ---- mini_form ----

function MiniFormBody(
  props: ActiveBodyProps & { payload: Extract<InteractionCardV1, { kind: 'mini_form' }> },
) {
  const { payload, busy } = props;
  const fieldIdPrefix = useId();
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
    const initial: Record<string, string | boolean> = {};
    for (const field of payload.fields) {
      if (field.type === 'switch') {
        initial[field.id] = field.defaultValue === true;
      } else if (field.type === 'select') {
        initial[field.id] =
          typeof field.defaultValue === 'string'
            ? field.defaultValue
            : (field.options?.[0]?.value ?? '');
      } else {
        initial[field.id] = typeof field.defaultValue === 'string' ? field.defaultValue : '';
      }
    }
    return initial;
  });

  const setValue = (id: string, value: string | boolean): void => {
    setValues((current) => ({ ...current, [id]: value }));
  };

  // 空文本视为「未填写」，这样 required 才能被 core 校验识别为缺失；开关/选项始终保留。
  const submitValues = (): Record<string, string | boolean> => {
    const out: Record<string, string | boolean> = {};
    for (const field of payload.fields) {
      const value = values[field.id];
      if (value === undefined) continue;
      if (typeof value === 'string' && value.trim() === '') continue;
      out[field.id] = value;
    }
    return out;
  };

  // Pair consecutive compact controls (select + switch) into the 2-col grid the screen draws.
  const rows: MiniFormField[][] = [];
  const isCompact = (field: MiniFormField | undefined): boolean =>
    field !== undefined && (field.type === 'select' || field.type === 'switch');
  for (let i = 0; i < payload.fields.length; i += 1) {
    const current = payload.fields[i];
    if (current === undefined) continue;
    const next = payload.fields[i + 1];
    if (next !== undefined && isCompact(current) && isCompact(next)) {
      rows.push([current, next]);
      i += 1;
    } else {
      rows.push([current]);
    }
  }

  const renderField = (field: MiniFormField): ReactElement => (
    <MiniFormFieldRow
      key={field.id}
      field={field}
      inputId={`${fieldIdPrefix}-${field.id}`}
      value={values[field.id] ?? (field.type === 'switch' ? false : '')}
      disabled={busy}
      onChange={(value) => setValue(field.id, value)}
    />
  );

  return (
    <div className="space-y-space-md">
      {rows.map((row, rowIndex) => {
        const first = row[0];
        const second = row[1];
        if (first !== undefined && second !== undefined) {
          return (
            <div key={`row-${rowIndex}`} className="grid grid-cols-2 gap-space-sm">
              {renderField(first)}
              {renderField(second)}
            </div>
          );
        }
        return first !== undefined ? renderField(first) : null;
      })}
      <FooterActions
        busy={busy}
        submitLabel={payload.submitLabel ?? '确认提交'}
        onSkip={props.skip}
        onSubmit={() => props.submit({ kind: 'mini_form', values: submitValues() })}
      />
    </div>
  );
}

function MiniFormFieldRow(props: {
  field: MiniFormField;
  inputId: string;
  value: string | boolean;
  disabled: boolean;
  onChange(value: string | boolean): void;
}) {
  const { field, inputId } = props;
  const required = field.required === true;

  return (
    <div className="space-y-1">
      <label htmlFor={inputId} className="flex items-center gap-0.5 font-label-md text-label-md text-text-primary">
        <span>{field.label}</span>
        {required ? (
          <span aria-hidden="true" className="text-danger">
            *
          </span>
        ) : null}
      </label>

      {field.type === 'short_text' ? (
        <input
          id={inputId}
          type="text"
          value={typeof props.value === 'string' ? props.value : ''}
          disabled={props.disabled}
          required={required}
          aria-required={required || undefined}
          maxLength={field.maxLength}
          onChange={(event) => props.onChange(event.target.value)}
          placeholder={field.placeholder ?? ''}
          className="h-[30px] w-full rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
        />
      ) : field.type === 'long_text' ? (
        <textarea
          id={inputId}
          value={typeof props.value === 'string' ? props.value : ''}
          disabled={props.disabled}
          required={required}
          aria-required={required || undefined}
          maxLength={field.maxLength}
          rows={3}
          onChange={(event) => props.onChange(event.target.value)}
          placeholder={field.placeholder ?? ''}
          className="w-full resize-y rounded-lg border border-border bg-surface px-2.5 py-1.5 font-body-sm text-body-sm leading-relaxed text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
        />
      ) : field.type === 'select' ? (
        <select
          id={inputId}
          value={typeof props.value === 'string' ? props.value : ''}
          disabled={props.disabled}
          required={required}
          aria-required={required || undefined}
          onChange={(event) => props.onChange(event.target.value)}
          className="h-[30px] w-full rounded-lg border border-border bg-surface px-2 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
        >
          {(field.options ?? []).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : (
        <button
          type="button"
          id={inputId}
          role="switch"
          aria-checked={props.value === true}
          aria-required={required || undefined}
          aria-label={field.label}
          disabled={props.disabled}
          onClick={() => props.onChange(props.value !== true)}
          className="flex h-[30px] w-full items-center justify-between rounded-lg border border-border bg-surface px-2.5 disabled:opacity-60"
        >
          <span className="font-body-sm text-body-sm text-text-primary">
            {props.value === true ? '开启' : '关闭'}
          </span>
          <span
            aria-hidden="true"
            className={`relative h-4 w-7 rounded-full transition-colors ${
              props.value === true ? 'bg-accent-solid' : 'bg-border'
            }`}
          >
            <span
              className={`absolute top-0.5 h-3 w-3 rounded-full bg-surface transition-all ${
                props.value === true ? 'right-0.5' : 'left-0.5'
              }`}
            />
          </span>
        </button>
      )}

      {field.helpText !== undefined && field.helpText !== '' ? (
        <p className="font-label-sm text-label-sm text-text-muted">{field.helpText}</p>
      ) : null}
    </div>
  );
}

// ---- skill_diff_confirm ----

function SkillDiffBody(
  props: ActiveBodyProps & { payload: Extract<InteractionCardV1, { kind: 'skill_diff_confirm' }> },
) {
  const { payload, busy } = props;
  const actions = useMemo<SkillDiffAction[]>(() => {
    const ordered: SkillDiffAction[] = ['apply_and_rerun', 'apply_only', 'discuss'];
    const present = ordered.filter((action) => payload.actions.includes(action));
    return present;
  }, [payload.actions]);

  return (
    <div className="space-y-space-md">
      <div className="space-y-1">
        <p className="font-label-md text-label-md text-text-primary">{payload.stepLabel}</p>
        <p className="font-body-sm text-body-sm leading-snug text-text-secondary">{payload.reason}</p>
      </div>

      <div className="space-y-2">
        {payload.diff.files.map((file, index) => (
          <DiffFileBlock key={`${file.path}-${index}`} file={file} />
        ))}
      </div>

      {/* 吸底操作栏：本卡三动作即是最终确认，不再叠加 confirm 卡（产品细节 ①）。 */}
      <div className="flex flex-wrap items-center justify-end gap-space-sm border-t border-border/40 pt-2">
        <button
          type="button"
          disabled={busy}
          onClick={props.skip}
          className="h-7 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken disabled:opacity-40"
        >
          跳过
        </button>
        {actions.map((action) => (
          <button
            key={action}
            type="button"
            disabled={busy}
            onClick={() =>
              props.submit({
                kind: 'skill_diff_confirm',
                action,
              })
            }
            className={
              action === 'apply_and_rerun'
                ? 'h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40'
                : 'h-7 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40'
            }
          >
            {ACTION_LABEL[action]}
          </button>
        ))}
      </div>
    </div>
  );
}

function DiffFileBlock(props: { file: SkillDiffFile }) {
  const { file } = props;
  return (
    <div className="overflow-hidden rounded-lg border border-border/60 bg-surface-sunken/60">
      <div className="flex items-center justify-between gap-2 border-b border-border/40 px-2.5 py-1.5">
        <span className="truncate font-mono-sm text-mono-sm text-text-primary">{file.path}</span>
        <span className="flex shrink-0 items-center gap-2">
          {file.byteDelta !== undefined ? (
            <span className="font-mono-sm text-mono-sm text-text-muted">
              {file.byteDelta > 0 ? `+${file.byteDelta}` : String(file.byteDelta)} B
            </span>
          ) : null}
          <span className={`font-label-sm text-label-sm ${CHANGE_TONE[file.change]}`}>
            {CHANGE_LABEL[file.change]}
          </span>
        </span>
      </div>
      <div className="space-y-1 px-2.5 py-2">
        {file.beforeExcerpt !== undefined && file.beforeExcerpt !== '' ? (
          <div>
            <div className="font-label-sm text-label-sm text-text-muted">改前</div>
            {/* 产品细节 ②：Diff 用 whitespace-pre overflow-x-auto，禁 break-all 断字。 */}
            <pre className="mt-0.5 overflow-x-auto whitespace-pre rounded bg-surface px-2 py-1.5 font-mono-sm text-mono-sm text-text-secondary">
              {file.beforeExcerpt}
            </pre>
          </div>
        ) : null}
        {file.afterExcerpt !== undefined && file.afterExcerpt !== '' ? (
          <div>
            <div className="font-label-sm text-label-sm text-text-muted">改后</div>
            <pre className="mt-0.5 overflow-x-auto whitespace-pre rounded bg-surface px-2 py-1.5 font-mono-sm text-mono-sm text-text-primary">
              {file.afterExcerpt}
            </pre>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 已选归档 / 已跳过
// ---------------------------------------------------------------------------

function ArchivedRow(
  props: { payload: InteractionCardV1; card: InteractionCardView } & InteractionCardProps,
) {
  const { payload, status } = props;
  const [open, setOpen] = useState(false);
  const isSkipped = status === 'skipped' || status === 'superseded' || status === 'expired';
  const summary = resolveSummary(payload, props.response, props.answerSummary);

  const shellClass = isSkipped
    ? 'bg-skip-soft text-skip-ink'
    : 'border border-border/60 bg-surface-sunken';

  return (
    <div
      data-interaction-card-id={props.card.id}
      data-interaction-card-kind={payload.kind}
      data-interaction-status={status}
      className={`rounded-xl ${shellClass}`}
    >
      <div className="flex items-center justify-between gap-2 px-space-md py-2">
        <div className="flex min-w-0 items-center gap-2">
          {isSkipped ? (
            <Icon name="arrow_forward" size={15} className="shrink-0 text-skip-ink" />
          ) : (
            <Icon name="check_circle" size={16} className="shrink-0 text-text-secondary" />
          )}
          <span
            className={`truncate font-body-sm text-body-sm ${isSkipped ? 'text-skip-ink' : 'text-text-primary'}`}
          >
            {isSkipped ? `${skippedLabel(status)} · ${payload.title}` : summary}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className={`ml-2 shrink-0 font-label-sm text-label-sm hover:underline ${
            isSkipped ? 'text-skip-ink' : 'text-accent'
          }`}
        >
          {open ? '收起详情' : '展开详情'}
        </button>
      </div>
      {props.error !== undefined && props.error !== null && props.error !== '' ? (
        <p
          role="alert"
          data-interaction-notice="true"
          className="px-space-md pb-2 font-body-sm text-body-sm leading-snug text-text-secondary"
        >
          {props.error}
        </p>
      ) : null}
      {open ? (
        <div className="border-t border-border/40 px-space-md py-space-md">
          <ArchivedDetail payload={payload} response={props.response ?? null} />
        </div>
      ) : null}
    </div>
  );
}

/** 归档展开后的只读回看：展示原题与已展示选项（纯文本、禁用态控件）。 */
function ArchivedDetail(props: { payload: InteractionCardV1; response: InteractionAnswerV1 | null }) {
  const { payload, response } = props;
  switch (payload.kind) {
    case 'single_choice': {
      const selectedId = response?.kind === 'single_choice' ? response.optionId : undefined;
      const other = response?.kind === 'single_choice' ? response.other : undefined;
      return (
        <div className="space-y-2">
          <p className="font-label-sm text-label-sm text-text-secondary">原题：{payload.title}</p>
          <div className="space-y-1.5">
            {payload.options.map((option) => (
              <ReadOnlyOption
                key={option.id}
                shape="radio"
                label={option.label}
                chosen={selectedId === option.id}
              />
            ))}
          </div>
          {other !== undefined ? (
            <p className="font-body-sm text-body-sm text-text-secondary">补充：{other}</p>
          ) : null}
        </div>
      );
    }
    case 'multi_choice': {
      const chosenIds = response?.kind === 'multi_choice' ? response.optionIds : [];
      const other = response?.kind === 'multi_choice' ? response.other : undefined;
      return (
        <div className="space-y-2">
          <p className="font-label-sm text-label-sm text-text-secondary">原题：{payload.title}</p>
          <div className="space-y-1.5">
            {payload.options.map((option) => (
              <ReadOnlyOption
                key={option.id}
                shape="checkbox"
                label={option.label}
                chosen={chosenIds.includes(option.id)}
              />
            ))}
          </div>
          {other !== undefined ? (
            <p className="font-body-sm text-body-sm text-text-secondary">补充：{other}</p>
          ) : null}
        </div>
      );
    }
    case 'confirm': {
      const action = response?.kind === 'confirm' ? response.action : undefined;
      return (
        <div className="space-y-1">
          <p className="font-label-sm text-label-sm text-text-secondary">原题：{payload.title}</p>
          <p className="font-body-sm text-body-sm text-text-primary">
            结果：{action === 'confirm' ? '已确认' : action === 'cancel' ? '已取消' : '未作答'}
          </p>
        </div>
      );
    }
    case 'mini_form': {
      const values = response?.kind === 'mini_form' ? response.values : {};
      return (
        <div className="space-y-1.5">
          <p className="font-label-sm text-label-sm text-text-secondary">原题：{payload.title}</p>
          {payload.fields.map((field) => {
            const value = values[field.id];
            const rendered =
              value === undefined
                ? '—'
                : typeof value === 'boolean'
                  ? value
                    ? '是'
                    : '否'
                  : field.type === 'select'
                    ? (field.options?.find((option) => option.value === value)?.label ?? value)
                    : value;
            return (
              <div key={field.id} className="flex items-center justify-between gap-2 font-body-sm text-body-sm">
                <span className="text-text-secondary">{field.label}</span>
                <span className="truncate text-text-primary">{rendered}</span>
              </div>
            );
          })}
        </div>
      );
    }
    case 'skill_diff_confirm': {
      const action = response?.kind === 'skill_diff_confirm' ? response.action : undefined;
      return (
        <div className="space-y-2">
          <p className="font-label-sm text-label-sm text-text-secondary">原题：{payload.title}</p>
          <p className="font-body-sm text-body-sm text-text-primary">{payload.reason}</p>
          <p className="font-body-sm text-body-sm text-text-secondary">
            结果：{action === undefined ? '未作答' : ACTION_LABEL[action]}
          </p>
          <div className="space-y-2">
            {payload.diff.files.map((file, index) => (
              <DiffFileBlock key={`${file.path}-${index}`} file={file} />
            ))}
          </div>
        </div>
      );
    }
    default:
      return null;
  }
}

function ReadOnlyOption(props: { shape: 'radio' | 'checkbox'; label: string; chosen: boolean }) {
  return (
    <div
      className={`flex items-center gap-2.5 rounded-xl border p-2 font-body-sm text-body-sm ${
        props.chosen ? 'border-accent bg-accent-soft/40 text-text-primary' : 'border-border/60 bg-surface text-text-secondary'
      }`}
    >
      <span
        aria-hidden="true"
        className={`h-4 w-4 shrink-0 ${
          props.shape === 'radio'
            ? `rounded-full ${props.chosen ? 'border-4 border-accent bg-surface' : 'border border-border'}`
            : `flex items-center justify-center rounded-[3px] ${props.chosen ? 'border border-accent bg-accent-solid text-white' : 'border border-border'}`
        }`}
      >
        {props.shape === 'checkbox' && props.chosen ? <Icon name="check" size={11} /> : null}
      </span>
      <span>{props.label}</span>
    </div>
  );
}
