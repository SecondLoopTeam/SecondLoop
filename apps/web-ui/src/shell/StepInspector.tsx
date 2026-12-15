import { useEffect, useMemo, useRef, useState } from 'react';
import type { BrowserProfileSummary, GraphMutation, StepNode } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import type { SkillOption } from '@secondloop/ui-canvas';
import { ChatTextarea, SOURCE_LABEL, configFields, stepSource } from '@secondloop/ui-canvas';

/**
 * One step's edits, as the mutation batch the control plane understands.
 *
 * Every edit is `updateStep` with a patch: the node type never changes here, and a label
 * edit is a patch like any other rather than a separate verb. Keeping these three helpers
 * beside the drawer is what stops each field from assembling its own batch shape.
 */
function patchStep(nodeId: string, patch: Record<string, unknown>): GraphMutation[] {
  return [{ kind: 'updateStep', nodeId, patch } as GraphMutation];
}

/**
 * The step inspector, first level.
 *
 * One skeleton, two bodies. The header (editable name, source label), the input/output
 * description, the single-node conversation, the folded run budget and the door to the
 * second level are the same for every step; only the core differs by *form*:
 *
 * - a skill step shows its instruction summary and the parameters its `SKILL.md` declares;
 * - a light step shows its processing mode and the prompt or transform rule behind it.
 *
 * That split is not cosmetic. The two forms are edited by different mutations and only the
 * skill form can be promoted to a public skill, so a shared editor would have to ask "which
 * kind are you" before every field.
 *
 * Two things stay off this level on purpose: the English `skillId` and the execution tier.
 * They are diagnosis material, and they live behind the second-level door at the bottom.
 */

export interface StepInspectorProps {
  node: StepNode;
  skills: readonly SkillOption[];
  onClose(): void;
  /** Hands a batch to the shell, which dry-runs and previews it. */
  onPropose(mutations: GraphMutation[], label: string): void;
  /** Opens the second level: readable capabilities, read-only instruction, folded trace. */
  onOpenDetail(): void;
  /** Sends a single-node conversation turn at design or runtime scope. */
  onConverse(instruction: string, mode: 'design' | 'runtime'): void;
  /** Whether a run is in flight, which is what makes "只改本次结果" selectable. */
  runtimeAvailable: boolean;
  /** Whether a single-node turn is in flight. */
  busy: boolean;
  /** The last single-node turn's failure, shown under the input so it is not swallowed. */
  error?: string | null;
  /** The last single-node turn's success/explanation note (steering sent, or "nothing to change"). */
  notice?: string | null;
  /** Browser login profiles the step can bind for a browser-capable skill. */
  browserProfiles?: BrowserProfileSummary[];
  /** True when the step's skill declares the controlled browser tools. */
  browserCapable?: boolean;
  /** Opens 设置 → 账号连接 so a missing profile can be created inline. */
  onCreateProfile?: () => void;
}

const MODE_LABEL = {
  inline_prompt: '单轮提示词',
  builtin_transform: '内置变换',
} as const;

/** One labelled control, so every field in the drawer shares a baseline and a height. */
function Field(props: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <label className="font-label-sm text-label-sm text-text-primary">{props.label}</label>
      {props.children}
      {props.hint === undefined ? null : (
        <p className="font-label-sm text-label-sm text-text-muted">{props.hint}</p>
      )}
    </div>
  );
}

const INPUT_CLASS =
  'h-[30px] w-full rounded-lg border border-border bg-surface-raised px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

const TEXTAREA_CLASS =
  'w-full resize-none rounded-lg border border-border bg-surface-raised p-2.5 font-body-sm text-body-sm leading-relaxed text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

export function StepInspector(props: StepInspectorProps) {
  const { node, skills } = props;
  const source = stepSource(node);
  // Opening the inspector is a deliberate move; leaving focus on the card behind it makes
  // the panel invisible to a keyboard or screen-reader user until they tab into it by luck.
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    panelRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  const [name, setName] = useState(node.label);
  const [prompt, setPrompt] = useState(node.lightSpec?.prompt ?? '');
  const [conversation, setConversation] = useState('');
  const [scope, setScope] = useState<'design' | 'runtime'>('design');
  const [budgetOpen, setBudgetOpen] = useState(false);

  // The declared parameters of the skill this step points at. A skill that declares none
  // produces an empty list, and the section is then omitted rather than shown empty.
  const fields = useMemo(() => {
    if (node.kind !== 'skill') return [];
    const schema = skills.find((entry) => entry.skillId === node.skillRef?.skillId)?.configSchema;
    return configFields(node, schema ?? []);
  }, [node, skills]);

  const setBrowserProfile = (value: string) => {
    const nextConfig: Record<string, unknown> = { ...node.config };
    if (value === '') delete nextConfig['browserProfileKey'];
    else nextConfig['browserProfileKey'] = value;
    props.onPropose(patchStep(node.id, { config: nextConfig }), '选择浏览器账号');
  };

  const instructionSummary = useMemo(() => {
    if (node.kind === 'light') {
      return node.lightSpec?.mode === 'builtin_transform'
        ? `内置变换：${node.lightSpec.transformOp ?? '未选择'}`
        : (node.lightSpec?.prompt ?? '（尚未填写提示词）');
    }
    const skill = skills.find((entry) => entry.skillId === node.skillRef?.skillId);
    return skill === undefined ? '（该技能没有提供说明）' : `${skill.name} · ${skill.executionTier}`;
  }, [node, skills]);

  const sendConversation = (): void => {
    const text = conversation.trim();
    if (text === '' || props.busy) return;
    props.onConverse(text, scope);
    setConversation('');
  };

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      aria-label="步骤检查器"
      className="z-30 flex h-full w-[340px] shrink-0 flex-col border-l border-border bg-surface outline-none"
    >
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/60 px-space-lg py-space-md">
        <div className="min-w-0">
          <input
            aria-label="步骤名称"
            value={name}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => {
              const next = name.trim();
              if (next === '' || next === node.label) {
                setName(node.label);
                return;
              }
              props.onPropose(patchStep(node.id, { label: next }), '重命名步骤');
            }}
            className="-ml-1 w-[180px] rounded border border-transparent px-1 py-0.5 font-title-md text-title-md text-text-primary transition-all hover:border-border focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />
          <div className="mt-1.5 flex items-center gap-1.5">
            <span className="rounded bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
              {SOURCE_LABEL[source]}
            </span>
          </div>
        </div>
        <button
          type="button"
          aria-label="关闭检查器"
          onClick={props.onClose}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
        >
          <Icon name="close" size={16} />
        </button>
      </div>

      <div className="flex-1 space-y-space-lg overflow-y-auto p-space-lg">
        <section>
          <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">输入与产出</h3>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between rounded-lg border border-border/50 bg-surface-sunken px-2.5 py-1.5">
              <span className="font-label-sm text-label-sm text-text-secondary">接收</span>
              <span className="flex items-center gap-1.5 font-body-sm text-body-sm text-text-primary">
                <span className="h-1.5 w-1.5 rounded-full bg-warning" />
                <span>
                  {node.inputs.length === 0
                    ? '无上游输入'
                    : node.inputs.map((port) => port.dataType.media).join('、')}
                </span>
              </span>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-border/50 bg-surface-sunken px-2.5 py-1.5">
              <span className="font-label-sm text-label-sm text-text-secondary">产出</span>
              <span className="font-body-sm text-body-sm text-text-primary">
                {node.outputs.length === 0
                  ? '未声明产出'
                  : node.outputs.map((port) => port.dataType.media).join('、')}
              </span>
            </div>
          </div>
        </section>

        {node.kind === 'light' ? (
          <>
            <section className="space-y-1.5 border-t border-border/60 pt-space-md">
              <label className="block font-label-md text-label-md text-text-primary">处理方式</label>
              <div className="grid grid-cols-2 rounded-lg border border-border bg-surface-sunken p-0.5">
                {(['inline_prompt', 'builtin_transform'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() =>
                      props.onPropose(
                        mode === 'inline_prompt'
                          ? patchStep(node.id, { lightPrompt: prompt })
                          : patchStep(node.id, {
                              transformOp: node.lightSpec?.transformOp ?? 'to_markdown',
                            }),
                        '切换处理方式',
                      )
                    }
                    className={
                      (node.lightSpec?.mode ?? 'inline_prompt') === mode
                        ? 'h-7 rounded-md bg-surface text-accent shadow-sm font-label-md text-label-md'
                        : 'h-7 rounded-md font-label-md text-label-md text-text-secondary hover:text-text-primary'
                    }
                  >
                    {MODE_LABEL[mode]}
                  </button>
                ))}
              </div>
              <p className="font-body-sm text-body-sm leading-snug text-text-secondary">
                无需技能包，直接按提示词轻量处理；或切至「内置变换」做提取字段、合并输入、格式转换。
              </p>
            </section>

            <section className="space-y-1.5 border-t border-border/60 pt-space-md">
              <label
                className="block font-label-md text-label-md text-text-primary"
                htmlFor="exec-prompt"
              >
                {node.lightSpec?.mode === 'builtin_transform' ? '变换规则' : '执行提示词'}
              </label>
              <textarea
                id="exec-prompt"
                rows={4}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                onBlur={() => {
                  if (prompt === (node.lightSpec?.prompt ?? '')) return;
                  props.onPropose(patchStep(node.id, { lightPrompt: prompt }), '编辑执行提示词');
                }}
                placeholder="这一步要做什么…"
                className={TEXTAREA_CLASS}
              />
            </section>
          </>
        ) : (
          <>
            <section className="border-t border-border/60 pt-space-md">
              <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">
                执行指令摘要
              </h3>
              <div className="mb-space-sm rounded-lg border border-border/50 bg-surface-sunken p-2.5 font-body-sm leading-snug text-text-secondary">
                {instructionSummary}
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={props.onOpenDetail}
                  className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  查看 / 定制指令
                </button>
                <button
                  type="button"
                  onClick={props.onOpenDetail}
                  className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  更换技能
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onPropose(
                      [
                        {
                          kind: 'promoteVariantToSkill',
                          nodeId: node.id,
                          targetSkillId: node.skillRef?.skillId ?? node.id,
                        } as GraphMutation,
                      ],
                      '发布为公共技能',
                    )
                  }
                  className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  发布为公共技能
                </button>
                <button
                  type="button"
                  onClick={props.onOpenDetail}
                  className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  导出技能包
                </button>
              </div>
            </section>

            {props.browserCapable === true ? (
              <section className="border-t border-border/60 pt-space-md">
                <div className="mb-space-sm flex items-center justify-between gap-2">
                  <h3 className="font-label-sm text-label-sm text-text-secondary">
                    浏览器账号（Profile）
                  </h3>
                  <button
                    type="button"
                    onClick={props.onCreateProfile}
                    className="h-6 rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-accent hover:bg-surface-sunken"
                  >
                    + 新建连接
                  </button>
                </div>
                <select
                  className={INPUT_CLASS}
                  value={
                    typeof node.config['browserProfileKey'] === 'string'
                      ? (node.config['browserProfileKey'] as string)
                      : ''
                  }
                  onChange={(event) => setBrowserProfile(event.target.value)}
                >
                  <option value="">不登录（匿名浏览）</option>
                  {(props.browserProfiles ?? []).map((profile) => (
                    <option key={profile.id} value={profile.profileKey}>
                      {profile.displayName}（{profile.profileKey}）
                      {profile.status === 'active' ? ' · 已连接' : ''}
                    </option>
                  ))}
                </select>
                <p className="mt-1 font-body-sm text-body-sm leading-snug text-text-muted">
                  选择后会以该账号的登录态浏览；目标站点必须在其允许域名内。
                </p>
              </section>
            ) : null}

            {fields.length === 0 ? null : (
              <section className="border-t border-border/60 pt-space-md">
                <div className="mb-space-sm">
                  <h3 className="font-label-sm text-label-sm text-text-secondary">技能参数</h3>
                  <p className="mt-0.5 font-label-sm text-label-sm text-text-muted">
                    由当前技能声明，未声明时自动隐藏
                  </p>
                </div>
                <div className="space-y-space-sm">
                  {fields.map((field) => (
                    <Field key={field.key} label={field.label}>
                      <input
                        className={INPUT_CLASS}
                        value={String(node.config[field.key] ?? field.value ?? '')}
                        onChange={(event) =>
                          props.onPropose(
                            patchStep(node.id, {
                              config: { ...node.config, [field.key]: event.target.value },
                            }),
                            '修改技能参数',
                          )
                        }
                      />
                    </Field>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        <section className="border-t border-border/60 pt-space-md">
          <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">单节点对话</h3>
          <div className="mb-space-sm grid grid-cols-2 rounded-lg border border-border bg-surface-sunken p-0.5">
            <button
              type="button"
              onClick={() => setScope('design')}
              className={
                scope === 'design'
                  ? 'h-6 rounded bg-surface text-accent shadow-sm font-label-sm text-label-sm'
                  : 'h-6 rounded font-label-sm text-label-sm text-text-secondary hover:text-text-primary'
              }
            >
              改流程模板
            </button>
            <button
              type="button"
              disabled={!props.runtimeAvailable}
              onClick={() => setScope('runtime')}
              title={props.runtimeAvailable ? undefined : '当前没有进行中的运行'}
              className={
                scope === 'runtime'
                  ? 'h-6 rounded bg-surface text-accent shadow-sm font-label-sm text-label-sm'
                  : 'h-6 rounded font-label-sm text-label-sm text-text-secondary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40'
              }
            >
              只改本次结果
            </button>
          </div>
          <ChatTextarea
            rows={2}
            value={conversation}
            onChange={setConversation}
            onSubmit={sendConversation}
            maxHeight={140}
            disabled={props.busy}
            placeholder="描述你想如何修改此节点…"
            className={TEXTAREA_CLASS}
          />
          {props.error === undefined || props.error === null ? null : (
            <p className="mt-1.5 rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm leading-snug text-danger">
              {props.error}
            </p>
          )}
          {props.notice === undefined || props.notice === null ? null : (
            <p className="mt-1.5 rounded-lg bg-success/10 px-2.5 py-1.5 font-body-sm text-body-sm leading-snug text-success">
              {props.notice}
            </p>
          )}
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <span className="font-label-sm text-label-sm text-text-muted">
              {props.busy ? '正在提交，请稍候…' : 'Enter 发送 · Shift+Enter 换行'}
            </span>
            <button
              type="button"
              disabled={props.busy || conversation.trim() === ''}
              onClick={sendConversation}
              className="h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {props.busy ? '发送中…' : '发送'}
            </button>
          </div>
        </section>

        <section className="border-t border-border/60 pt-space-md">
          <button
            type="button"
            aria-expanded={budgetOpen}
            onClick={() => setBudgetOpen((open) => !open)}
            className="flex w-full items-center justify-between rounded-lg border border-border/50 bg-surface-sunken px-2.5 py-2 transition-colors hover:bg-surface-sunken/70"
          >
            <span className="font-mono-sm text-mono-sm text-text-secondary">
              运行上限（最多 {node.budget.maxSteps} 步 · {node.budget.maxTokens.toLocaleString()} 字 ·{' '}
              {node.budget.timeoutSec} 秒）
            </span>
            <Icon name={budgetOpen ? 'expand_more' : 'chevron_right'} size={16} className="text-text-secondary" />
          </button>
          {budgetOpen ? (
            <div className="mt-space-sm grid grid-cols-3 gap-2">
              {(
                [
                  ['maxSteps', '步数'],
                  ['maxTokens', '字数'],
                  ['timeoutSec', '秒'],
                ] as const
              ).map(([key, label]) => (
                <Field key={key} label={label}>
                  <input
                    type="number"
                    className={INPUT_CLASS}
                    value={node.budget[key]}
                    onChange={(event) =>
                      props.onPropose(
                        patchStep(node.id, {
                          budget: { ...node.budget, [key]: Number(event.target.value) },
                        }),
                        '修改运行上限',
                      )
                    }
                  />
                </Field>
              ))}
            </div>
          ) : null}
        </section>
      </div>

      <div className="flex shrink-0 items-center justify-between border-t border-border bg-surface-sunken/50 px-space-lg py-space-sm">
        <button
          type="button"
          onClick={props.onOpenDetail}
          className="flex items-center gap-1 font-label-md text-label-md text-accent hover:underline"
        >
          <span>查看执行指令与排障日志</span>
          <span>›</span>
        </button>
      </div>
    </aside>
  );
}
