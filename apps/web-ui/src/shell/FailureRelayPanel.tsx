import { useEffect, useRef, useState } from 'react';
import type { GraphIR, MediaKind, StepNode } from '@secondloop/core';
import { formatBytes } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { RELAY_MAX_BYTES, RELAY_MAX_LABEL, useRelay, type RelayPayload } from '../lib/useRelay.js';
import { downstreamArtifactsOf } from './node-detail-helpers.js';

/**
 * The third recovery zone of a failed step: "skip this step and continue with content I type
 * or upload myself".
 *
 * A failed step normally offers a retry, but some failures a retry cannot fix — the model is
 * down, the source is gone. Relay lets the operator stand in for the step with a replacement
 * output, and the run carries on downstream from it. The input the operator sees is decided
 * by the media of the artifact this step was meant to produce: text-like artifacts get a box
 * to paste into, everything else gets a file drop. An empty box cannot be relayed, so the
 * submit button stays visibly dimmed until there is something to send.
 */

export interface FailureRelayPanelProps {
  graph: GraphIR;
  /** The failed step whose output is being replaced. */
  step: StepNode;
  /** The shell's relay handler; upload then `submitRelay` happens behind it. */
  onRelay?: (nodeId: string, payload: RelayPayload) => Promise<void> | void;
  /** Current run id, so the panel can submit directly when no handler is wired. */
  runId?: string | null;
  /** An unrelated action is in flight; the panel refuses to submit. */
  busy?: boolean;
}

const RELAY_BTN =
  'flex h-8 w-full items-center justify-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50';

const RELAY_TEXTAREA =
  'w-full resize-none rounded-lg border border-text-muted/50 bg-surface-raised p-2.5 font-body-sm text-body-sm leading-relaxed text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

export function FailureRelayPanel(props: FailureRelayPanelProps) {
  const { graph, step, onRelay, runId, busy } = props;

  const targets = downstreamArtifactsOf(graph, step.id);
  const multiple = targets.length > 1;
  const [targetId, setTargetId] = useState<string>(targets[0]?.id ?? '');
  const target = targets.find((candidate) => candidate.id === targetId) ?? targets[0];
  const media: MediaKind = target?.dataType.media ?? 'text';
  const textLike = media === 'text' || media === 'markdown' || media === 'json';

  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [sizeError, setSizeError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // 切换失败步骤时把替代目标重置为该步的首个产物。仅依赖 step.id：多产出步骤里
  // 用户在 <select> 选了第 2 个产出（异构媒体）后不能让 targetId 被弹回首项。
  useEffect(() => {
    setTargetId(targets[0]?.id ?? '');
    // targets 是每次渲染重算的派生数组，不作为依赖；step.id 变化时闭包已是新值。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step.id]);

  // 切换步骤、或同一步切换替代目标（换 media）时，上一份半填草稿不能串台过来。
  // 依赖 step.id 与 target.id 而不只是 media：同为文本的两个目标之间切换也要清空。
  // 该 effect 内不改 targetId，否则异构多产出的下拉会被弹回首项（P1-1）。
  useEffect(() => {
    setText('');
    setFile(null);
    setSizeError(null);
  }, [step.id, target?.id, media]);

  const relay = useRelay({
    commit: onRelay === undefined ? undefined : (payload) => onRelay(step.id, payload),
    runId: runId ?? null,
    nodeId: step.id,
  });

  const hasContent = textLike ? text.trim() !== '' : file !== null;
  const canSubmit = hasContent && !relay.disabled && busy !== true;

  const acceptFile = (candidate: File | undefined): void => {
    if (candidate === undefined) return;
    if (candidate.size > RELAY_MAX_BYTES) {
      setSizeError(`文件大小 ${formatBytes(candidate.size)}，超过 ${RELAY_MAX_LABEL} 上限，请压缩后重试`);
      setFile(null);
      return;
    }
    setSizeError(null);
    setFile(candidate);
  };

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    const artifactNodeId = multiple ? target?.id : undefined;
    const ok = await relay.submit({
      media,
      ...(textLike ? { text } : { file: file ?? undefined }),
      ...(artifactNodeId === undefined ? {} : { artifactNodeId }),
    });
    if (ok) {
      setText('');
      setFile(null);
      setSizeError(null);
    }
  };

  const errorText = sizeError ?? relay.error;

  return (
    <section
      data-relay-panel="true"
      className="space-y-2 rounded-xl border border-border bg-surface-raised p-space-md"
    >
      <div className="flex items-center gap-1.5 font-label-md text-label-md text-text-primary">
        <Icon name="upload_file" size={15} className="shrink-0 text-accent" />
        跳过此步 · 用我手填的替代内容继续跑
      </div>

      {multiple ? (
        <label className="flex flex-col gap-0.5">
          <span className="font-label-sm text-label-sm text-text-secondary">替代哪个产出</span>
          <select
            data-relay-artifact-select="true"
            className="h-[30px] w-full rounded-lg border border-text-muted/50 bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none"
            value={target?.id ?? ''}
            onChange={(event) => setTargetId(event.target.value)}
          >
            {targets.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {textLike ? (
        <textarea
          rows={4}
          data-relay-text-input="true"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="粘贴或编辑替代内容…"
          className={RELAY_TEXTAREA}
        />
      ) : (
        <div className="space-y-1.5">
          {file === null ? null : (
            <div
              data-relay-file-preview="true"
              className="flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2 py-1.5"
            >
              <Icon name="description" size={14} className="shrink-0 text-accent" />
              <span className="min-w-0 flex-1 truncate font-body-sm text-body-sm text-text-primary">
                {file.name}
              </span>
              <span className="shrink-0 font-mono-sm text-mono-sm text-text-muted">
                {formatBytes(file.size)}
              </span>
              <button
                type="button"
                aria-label="清除已选文件"
                data-relay-file-clear="true"
                onClick={() => setFile(null)}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-danger-soft hover:text-danger"
              >
                <Icon name="delete" size={13} />
              </button>
            </div>
          )}
          <div
            data-relay-upload="true"
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              acceptFile(event.dataTransfer.files[0]);
            }}
            className={`flex flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed px-3 py-4 text-center ${
              dragging ? 'border-accent bg-accent-soft' : 'border-border'
            }`}
          >
            <Icon name="upload_file" size={18} className="text-text-muted" />
            <p className="font-body-sm text-body-sm text-text-muted">
              拖拽文件到这里，或
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                className="ml-1 text-accent hover:underline"
              >
                点击选择
              </button>
            </p>
            <p className="font-label-sm text-label-sm text-text-muted">最大 {RELAY_MAX_LABEL}</p>
            <input
              ref={fileInput}
              type="file"
              className="hidden"
              data-relay-file-input="true"
              onChange={(event) => {
                acceptFile(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
          </div>
        </div>
      )}

      <p className="font-label-sm text-label-sm text-text-muted">填入替代内容或上传文件后即可接力跑下游</p>

      {errorText === null ? null : (
        <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
          {errorText}
        </p>
      )}

      <button
        type="button"
        data-relay-submit="true"
        className={RELAY_BTN}
        disabled={!canSubmit}
        onClick={() => void submit()}
      >
        {relay.uploading ? '正在接力…' : '使用此内容接力跑下游'}
      </button>
    </section>
  );
}
