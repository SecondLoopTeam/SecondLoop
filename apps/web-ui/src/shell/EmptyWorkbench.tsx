import { useState } from 'react';
import type { WorkflowTemplate } from '@secondloop/core';
import { ChatTextarea } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';

/**
 * The empty workbench.
 *
 * Three ways in, and the order is a judgement about who arrives here: most people have a
 * sentence describing what they want, fewer have a reference file, and fewer still want to
 * build a graph node by node. So the sentence box is the largest target, the file drop is
 * beside it, and "start from scratch" is a quiet link underneath.
 *
 * The example prompts are not decoration — an empty state that only says "describe your
 * workflow" leaves the operator guessing what a describable workflow sounds like. Each one
 * names a real shape the engine supports: a chain, a fork, and a loop.
 */

export interface EmptyWorkbenchProps {
  onCreateFromPrompt(instruction: string): void;
  onStartBlank(): void;
  onUploadReference(file: File): void;
  onOpenSettings(): void;
  /** Ready-made pipelines built from the shipped skills; empty when none are available. */
  templates: readonly WorkflowTemplate[];
  onCreateFromTemplate(templateId: string, name: string): void;
  busy: boolean;
  /** Shown when the agent credential is missing, in place of the prompt box's action. */
  blocked: boolean;
  error: string | null;
}

const EXAMPLES = [
  '把一段产品说明拆成小红书图文：先出封面图，再写标题与正文，最后统一校对一遍。',
  '同一个选题生成三版封面，人工挑一版后再写正文。',
  '把长文按段落切开逐段改写，最后合并回一篇并做一次合规检查。',
];

export function EmptyWorkbench(props: EmptyWorkbenchProps) {
  const [instruction, setInstruction] = useState('');
  const [dragging, setDragging] = useState(false);

  return (
    <div className="dot-grid-canvas flex flex-1 items-center justify-center overflow-y-auto p-space-xl">
      <div className="w-full max-w-[620px]">
        <div className="mb-space-lg flex flex-col items-center gap-2 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-accent-solid text-white">
            <Icon name="hub" size={24} />
          </span>
          <h1 className="font-headline-lg text-headline-lg text-text-primary">新建一个工作流</h1>
          <p className="max-w-[440px] font-body-md text-body-md leading-relaxed text-text-secondary">
            用一句话描述你想产出的东西，SecondLoop 会画出节点与连线；也可以直接上传参考素材，或从空白画布开始。
          </p>
        </div>

        <div className="rounded-xl border border-border bg-surface p-space-md floating-shadow">
          <ChatTextarea
            value={instruction}
            onChange={setInstruction}
            onSubmit={() => {
              const text = instruction.trim();
              if (text === '' || props.busy) return;
              props.onCreateFromPrompt(text);
            }}
            rows={3}
            maxHeight={200}
            disabled={props.busy || props.blocked}
            placeholder="例如：把这段访谈整理成三条短视频脚本，每条都配一句封面标题。"
            className="w-full resize-none rounded-lg border border-border bg-surface-raised p-2.5 font-body-md text-body-md leading-relaxed text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />
          <div className="mt-2 flex items-center justify-between gap-space-sm">
            <span className="font-body-sm text-body-sm text-text-muted">
              生成后可继续用自然语言修改工作流，也可以手动拖线。
            </span>
            <button
              type="button"
              disabled={props.busy || props.blocked || instruction.trim() === ''}
              onClick={() => props.onCreateFromPrompt(instruction.trim())}
              className="flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              <Icon name="auto_awesome" size={15} />
              <span>{props.busy ? '生成中…' : '生成工作流'}</span>
            </button>
          </div>
        </div>

        {props.blocked ? (
          <div className="mt-space-sm flex items-center justify-between gap-space-sm rounded-lg border border-warning/40 bg-warning-soft/40 px-3 py-2">
            <span className="font-body-sm text-body-sm text-warning">
              还没有可用的 Agent 模型凭据，自动生成暂时不可用。
            </span>
            <button
              type="button"
              onClick={props.onOpenSettings}
              className="h-7 shrink-0 rounded-lg bg-accent-solid px-2.5 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover"
            >
              去配置
            </button>
          </div>
        ) : null}

        {props.error === null ? null : (
          <p className="mt-space-sm rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
            {props.error}
          </p>
        )}

        <div className="mt-space-md grid grid-cols-2 gap-space-sm">
          <label
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              const file = event.dataTransfer.files[0];
              if (file !== undefined) props.onUploadReference(file);
            }}
            className={`flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed p-4 transition-colors ${
              dragging
                ? 'border-accent bg-accent-soft/40'
                : 'border-border bg-surface hover:border-accent hover:bg-surface-sunken/60'
            }`}
          >
            <input
              type="file"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file !== undefined) props.onUploadReference(file);
                event.target.value = '';
              }}
            />
            <Icon name="upload_file" size={20} className="text-text-secondary" />
            <span className="font-label-md text-label-md text-text-primary">上传参考素材</span>
            <span className="text-center font-body-sm text-body-sm text-text-muted">
              品牌规范、往期文案、样例图都可以
            </span>
          </label>

          <button
            type="button"
            onClick={props.onStartBlank}
            className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-surface p-4 transition-colors hover:border-accent hover:bg-surface-sunken/60"
          >
            <Icon name="dashboard_customize" size={20} className="text-text-secondary" />
            <span className="font-label-md text-label-md text-text-primary">从空白开始</span>
            <span className="text-center font-body-sm text-body-sm text-text-muted">
              自己摆卡片、自己连线
            </span>
          </button>
        </div>

        {props.templates.length === 0 ? null : (
          <div className="mt-space-lg">
            <span className="font-label-sm text-label-sm text-text-secondary">或选一个现成模板</span>
            <div className="mt-space-sm grid grid-cols-2 gap-space-sm">
              {props.templates.map((template) => (
                <button
                  key={template.id}
                  type="button"
                  disabled={props.busy}
                  onClick={() => props.onCreateFromTemplate(template.id, template.name)}
                  className="flex flex-col items-start gap-1 rounded-xl border border-border bg-surface p-3 text-left transition-colors hover:border-accent hover:bg-surface-sunken/60 disabled:opacity-40"
                >
                  <span className="flex items-center gap-1.5 font-label-md text-label-md text-text-primary">
                    <Icon name="hub" size={15} className="text-accent" />
                    {template.name}
                  </span>
                  <span className="font-body-sm text-body-sm leading-snug text-text-muted">
                    {template.description}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="mt-space-lg">
          <span className="font-label-sm text-label-sm text-text-secondary">可以这样描述</span>
          <ul className="mt-space-sm space-y-1">
            {EXAMPLES.map((example) => (
              <li key={example}>
                <button
                  type="button"
                  onClick={() => setInstruction(example)}
                  className="w-full rounded-lg border border-border/60 bg-surface px-2.5 py-1.5 text-left font-body-sm text-body-sm leading-snug text-text-secondary transition-colors hover:border-accent hover:text-text-primary"
                >
                  {example}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
