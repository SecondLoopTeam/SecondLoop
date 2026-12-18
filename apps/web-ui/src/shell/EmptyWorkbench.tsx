import { useState } from 'react';
import type {
  SettingsResponse,
  SkillSummary,
  SourceAttachment,
  WorkflowTemplate,
} from '@secondloop/core';
import { ChatTextarea } from '@secondloop/ui-canvas';
import { createUploadTarget } from '../api.js';
import { Icon } from '../icons/Icon.js';
import { templateReadiness } from './template-readiness.js';
import type { TemplateReadiness } from './template-readiness.js';

/**
 * The empty workbench: three ways into a workflow.
 *
 * The sentence box is the largest target because most operators arrive with a task in mind;
 * the ready-made templates sit underneath as concrete, runnable starting points; and the
 * blank canvas is a quiet link at the bottom for people who want to place every card
 * themselves. Template cards stay clickable even when a dependency is missing — the badge
 * tells the operator what to configure, it does not hide the template.
 */

export interface EmptyWorkbenchProps {
  onCreateFromPrompt(instruction: string, attachments?: SourceAttachment[]): void;
  onStartBlank(): void;
  onUploadReference?(file: File): void;
  onOpenSettings(): void;
  /** Ready-made pipelines built from the shipped skills; empty when none are available. */
  templates: readonly WorkflowTemplate[];
  onCreateFromTemplate(templateId: string, name: string): void;
  busy: boolean;
  /** Shown when the agent credential is missing, in place of the prompt box's action. */
  blocked: boolean;
  error: string | null;
  settings?: SettingsResponse | null;
  skills?: readonly SkillSummary[];
  skillsUnavailable?: boolean;
}

interface ExamplePrompt {
  label: string;
  prompt: string;
}

const EXAMPLES: readonly ExamplePrompt[] = [
  {
    label: '新品冷萃咖啡小红书图文',
    prompt: '根据新品冷萃咖啡的卖点与风味描述，生成小红书种草文案和 3 张封面配图。',
  },
  {
    label: '周报长文转公众号图文卡',
    prompt: '将本周产品周报长文提炼核心要点，转为适合公众号发布的图文卡片。',
  },
  {
    label: '产品更新日志转多平台宣发',
    prompt: '把产品更新日志同步改写为朋友圈、公众号与用户社群三个平台的宣发版本。',
  },
];

/**
 * PUT bytes to a signed upload target, failing loudly on a rejected upload.
 *
 * Kept local to the empty workbench so the component can upload reference material without
 * importing the shell (which imports this component). The status mapping mirrors the shell's
 * helper: 413/415/403 are actionable, anything else surfaces the server detail.
 */
async function uploadStorageBytes(
  target: string,
  body: BodyInit,
  contentType: string,
): Promise<void> {
  const response = await fetch(target, {
    method: 'PUT',
    headers: { 'content-type': contentType },
    body,
  });
  if (response.ok) return;
  const detail = await response.text().catch(() => '');
  if (response.status === 413) {
    throw new Error('文件过大，超过上传大小上限（最大 64MB），请压缩后重试');
  }
  if (response.status === 415) {
    throw new Error('文件类型不受支持（HTTP 415），请更换文件后重试');
  }
  if (response.status === 403) {
    throw new Error('上传凭证已过期或无效（HTTP 403），请重试');
  }
  throw new Error(
    `上传失败（HTTP ${String(response.status)}）${detail.trim() === '' ? '' : `：${detail.trim().slice(0, 120)}`}`,
  );
}

function badgeClass(state: TemplateReadiness['state']): string {
  if (state === 'ready') return 'bg-success-soft text-success-ink';
  if (state === 'missing') return 'bg-warning-soft text-warning-ink';
  return 'bg-skip-soft text-skip-ink';
}

function dotClass(state: TemplateReadiness['state']): string {
  if (state === 'ready') return 'bg-success';
  if (state === 'missing') return 'bg-warning';
  return 'bg-text-muted';
}

export function EmptyWorkbench(props: EmptyWorkbenchProps) {
  const [instruction, setInstruction] = useState('');
  const [dragging, setDragging] = useState(false);
  const [attachments, setAttachments] = useState<SourceAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const inputDisabled = props.busy || props.blocked;
  const attachDisabled = inputDisabled || uploading;
  const canSubmit = !props.busy && !props.blocked && !uploading && instruction.trim() !== '';

  const uploadFiles = async (files: File[]): Promise<void> => {
    if (files.length === 0 || attachDisabled) return;
    setUploadError(null);
    setUploading(true);
    try {
      for (const file of files) {
        const contentType = file.type === '' ? 'application/octet-stream' : file.type;
        const target = await createUploadTarget({ fileName: file.name, contentType });
        await uploadStorageBytes(target.uploadUrl, file, contentType);
        const uploaded: SourceAttachment = {
          id: target.key,
          assetUri: target.storageUri,
          name: file.name,
          mimeType: contentType,
          sizeBytes: file.size,
        };
        setAttachments((current) => [...current, uploaded]);
        props.onUploadReference?.(file);
      }
    } catch (cause: unknown) {
      // Network and proxy failures arrive as English platform messages; only surface a
      // cause that is already readable Chinese, otherwise fall back to a clear instruction.
      const message = cause instanceof Error ? cause.message : '';
      setUploadError(
        /[\u4e00-\u9fff]/u.test(message) ? message : '参考素材上传失败，请检查网络后重试',
      );
    } finally {
      setUploading(false);
    }
  };

  const submit = (): void => {
    const text = instruction.trim();
    if (!canSubmit || text === '') return;
    props.onCreateFromPrompt(text, attachments.length === 0 ? undefined : attachments);
  };

  const removeAttachment = (assetUri: string): void => {
    setAttachments((current) => current.filter((item) => item.assetUri !== assetUri));
  };

  return (
    <div className="dot-grid-canvas flex flex-1 items-center justify-center overflow-y-auto p-space-xl">
      <div className="w-full max-w-[620px]">
        <div className="mb-space-lg flex flex-col items-center gap-1 text-center">
          <h1 className="font-headline-lg text-headline-lg text-text-primary">
            描述你想自动完成的任务
          </h1>
          <p className="font-body-md text-body-md text-text-secondary">
            一句话生成完整工作流，稍后可随时微调每一步
          </p>
        </div>

        <div
          onDragOver={(event) => {
            if (attachDisabled) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            if (attachDisabled) return;
            void uploadFiles(Array.from(event.dataTransfer.files));
          }}
          className={`rounded-xl border bg-surface p-space-md transition-colors ${
            dragging
              ? 'border-accent'
              : 'border-border focus-within:border-accent'
          } floating-shadow`}
        >
          <ChatTextarea
            value={instruction}
            onChange={setInstruction}
            onSubmit={submit}
            rows={3}
            maxHeight={200}
            disabled={inputDisabled}
            placeholder="例如：根据新品卖点生成小红书种草文案和 3 张封面配图…"
            className="w-full resize-none rounded-lg border border-border bg-surface-raised p-2.5 font-body-md text-body-md leading-relaxed text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />

          {attachments.length > 0 || uploading || uploadError !== null ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {attachments.map((attachment) => {
                const label = attachment.name ?? attachment.assetUri;
                return (
                  <span
                    key={attachment.id ?? attachment.assetUri}
                    className="inline-flex items-center gap-1 rounded-lg bg-surface-sunken px-2 py-1 font-label-sm text-label-sm text-text-secondary"
                  >
                    <Icon name="attach_file" size={13} />
                    <span className="max-w-[180px] truncate">{label}</span>
                    <button
                      type="button"
                      aria-label={`移除 ${label}`}
                      disabled={props.busy}
                      onClick={() => removeAttachment(attachment.assetUri)}
                      className="rounded p-0.5 text-text-muted hover:bg-surface hover:text-text-primary disabled:opacity-40"
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </span>
                );
              })}
              {uploading ? (
                <span className="font-body-sm text-body-sm text-text-muted">
                  正在上传参考素材…
                </span>
              ) : null}
              {uploadError === null ? null : (
                <span className="font-body-sm text-body-sm text-danger-ink">{uploadError}</span>
              )}
            </div>
          ) : null}

          <div className="mt-2 flex flex-wrap items-center justify-between gap-space-sm border-t border-border pt-2">
            <label
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary ${
                attachDisabled ? 'pointer-events-none opacity-40' : ''
              }`}
            >
              <input
                type="file"
                multiple
                className="hidden"
                disabled={attachDisabled}
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = '';
                  void uploadFiles(files);
                }}
              />
              <Icon name="attach_file" size={16} />
              <span>粘贴或附带参考素材</span>
            </label>
            <button
              type="button"
              disabled={!canSubmit}
              onClick={submit}
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              <Icon name="auto_awesome" size={15} />
              <span>{props.busy ? '生成中…' : '生成工作流'}</span>
            </button>
          </div>
        </div>

        {props.busy ? (
          <p
            role="status"
            className="mt-space-sm text-center font-body-sm text-body-sm text-text-secondary"
          >
            正在生成工作流…
          </p>
        ) : null}

        {props.blocked ? (
          <div className="mt-space-sm flex items-center justify-between gap-space-sm rounded-lg border border-warning/40 bg-warning-soft/40 px-3 py-2">
            <span className="font-body-sm text-body-sm text-warning-ink">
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
          <p className="mt-space-sm rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
            {props.error}
          </p>
        )}

        <div className="mt-space-md flex flex-wrap items-center justify-center gap-space-sm">
          {EXAMPLES.map((example) => (
            <button
              key={example.label}
              type="button"
              disabled={props.busy}
              onClick={() => setInstruction(example.prompt)}
              className="rounded-full border border-border bg-surface px-3 py-1.5 font-body-sm text-body-sm text-text-secondary transition-colors hover:border-accent hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
            >
              {example.label}
            </button>
          ))}
        </div>

        {props.templates.length === 0 ? null : (
          <section className="mt-10">
            <h2 className="mb-space-md font-label-md text-label-md text-text-secondary">
              从现成模板开始
            </h2>
            <div className="flex flex-col gap-space-sm">
              {props.templates.map((template) => {
                const readiness = templateReadiness(template, {
                  settings: props.settings ?? null,
                  skills: props.skills ?? [],
                  ...(props.skillsUnavailable === undefined
                    ? {}
                    : { skillsUnavailable: props.skillsUnavailable }),
                });
                return (
                  <button
                    key={template.id}
                    type="button"
                    disabled={props.busy}
                    onClick={() => props.onCreateFromTemplate(template.id, template.name)}
                    className="group flex w-full items-center justify-between gap-space-md rounded-xl border border-border bg-surface p-space-md text-left transition-colors hover:border-accent hover:bg-surface-sunken/60 disabled:opacity-40"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block font-title-md text-title-md text-text-primary group-hover:text-accent">
                        {template.name}
                      </span>
                      <span className="mt-1 block font-body-sm text-body-sm leading-snug text-text-secondary">
                        {template.description}
                      </span>
                      <span className="mt-2 block font-label-sm text-label-sm text-text-muted">
                        {`${template.stepCount} 步骤 · ${template.artifactCount} 产物`}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span
                        className={`inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 font-label-sm text-label-sm ${badgeClass(readiness.state)}`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${dotClass(readiness.state)}`}
                        />
                        <span>{readiness.label}</span>
                      </span>
                      <Icon
                        name="arrow_forward"
                        size={16}
                        className="text-text-muted transition-transform group-hover:translate-x-0.5 group-hover:text-accent"
                      />
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        <div className="mt-space-xl text-center">
          <button
            type="button"
            disabled={props.busy}
            onClick={props.onStartBlank}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-body-sm text-body-sm text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
          >
            <Icon name="add" size={15} />
            <span>或从空白画布开始，手工添加第一个入口节点</span>
          </button>
        </div>
      </div>
    </div>
  );
}
