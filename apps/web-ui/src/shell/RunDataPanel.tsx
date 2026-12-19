import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type {
  ArtifactPreviewResponse,
  GraphIR,
  RunNodeView,
  RunView,
  SourceInput,
} from '@secondloop/core';
import { sourceInputAttachments } from '@secondloop/core';
import {
  artifactPreviewView,
  cacheHitCount,
  describeRunError,
  stepDurationMs,
  totalRunDurationMs,
  totalRunTokens,
} from '@secondloop/ui-canvas';
import { getArtifactPreview } from '../api.js';
import { Icon } from '../icons/Icon.js';
import { formatDurationZh } from './node-detail-helpers.js';
import { formatRunTime } from './run-time-format.js';

/**
 * The run-data panel.
 *
 * One run, seen two ways: the left column is every node in execution order, the right column
 * is the selected node's inputs beside its outputs. It is a *read* view of a frozen run — the
 * replay button starts a new run from this one's entry inputs and never touches this history,
 * which is why the header says so.
 *
 * The panel is presentational and owns its own selection + preview fetches (only for the
 * selected node, so opening it does not fire N requests at once). The shell owns the run, the
 * graph and the replay wiring, and hands them down.
 */

export interface RunDataPanelProps {
  run: RunView | null;
  expanded: boolean;
  onToggleExpanded(): void;
  /** Double-click a left-column row, or click its locate icon, to centre the node. */
  onFocusNode(nodeId: string): void;
  /** Start a fresh run seeded with this run's entry inputs. Never rewrites history. */
  onReplay(): void;
  replayBusy?: boolean;
  /**
   * The frozen graph this run rendered, for turning `nodeId`/`producerStepId` into the
   * operator-facing Chinese label. Optional: without it the panel falls back to the ids so
   * it still works when the shell has not loaded a graph.
   */
  graph?: GraphIR | null;
}

const STATE_LABEL: Record<RunNodeView['state'], string> = {
  queued: '排队中',
  running: '运行中',
  waiting_approval: '待拍板',
  succeeded: '已完成',
  failed: '失败',
  aborted: '已中止',
  skipped: '已跳过',
};

const STATE_DOT: Record<RunNodeView['state'], string> = {
  queued: 'bg-text-muted',
  running: 'bg-accent animate-pulse',
  waiting_approval: 'bg-warning animate-pulse',
  succeeded: 'bg-success',
  failed: 'bg-danger',
  aborted: 'bg-text-muted',
  skipped: 'bg-text-muted',
};

function nodeLabelOf(graph: GraphIR | null, nodeId: string): string {
  return graph?.nodes.find((node) => node.id === nodeId)?.label ?? nodeId;
}

/**
 * Whether a run node is a step or an artifact.
 *
 * The graph is authoritative when present; otherwise the fields `buildRunView` stamps tell
 * the two apart — a step carries `inputArtifactNodeIds`, an artifact carries one of
 * `producerStepId` / `entrySourceInput` / a produced `artifact`.
 */
function nodeKindOf(graph: GraphIR | null, node: RunNodeView | undefined): 'step' | 'artifact' {
  if (node !== undefined) {
    const graphNode = graph?.nodes.find((entry) => entry.id === node.nodeId);
    if (graphNode !== undefined) return graphNode.nodeType;
    if (node.inputArtifactNodeIds !== undefined) return 'step';
    if (
      node.producerStepId !== undefined ||
      node.entrySourceInput !== undefined ||
      node.artifact !== undefined
    ) {
      return 'artifact';
    }
  }
  return 'artifact';
}

function sourceInputValueText(input: SourceInput): string {
  const value = input.value;
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return JSON.stringify(value, null, 2);
}

function sourceInputToText(input: SourceInput): string {
  const valueText = sourceInputValueText(input);
  const attachmentText = sourceInputAttachments(input)
    .map((attachment) => attachment.name ?? attachment.assetUri)
    .join('、');
  return [valueText, attachmentText].filter((part) => part !== '').join('\n');
}

function formatSeconds(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0.0 秒';
  return `${(durationMs / 1000).toFixed(1)} 秒`;
}

/** The entry input's text and attachments, rendered inline. */
function SourceInputView(props: { input: SourceInput }) {
  const valueText = sourceInputValueText(props.input);
  const attachments = sourceInputAttachments(props.input);
  return (
    <div className="space-y-1">
      {valueText === '' ? (
        <p className="font-body-sm text-body-sm text-text-muted">（无文本输入）</p>
      ) : (
        <div className="whitespace-pre-wrap break-words rounded border border-border bg-surface p-2 font-body-sm text-body-sm text-text-primary">
          {valueText}
        </div>
      )}
      {attachments.length > 0 ? (
        <ul className="space-y-0.5">
          {attachments.map((attachment, index) => (
            <li
              key={attachment.id ?? attachment.assetUri ?? String(index)}
              className="flex items-center gap-1 font-label-sm text-label-sm text-text-secondary"
            >
              <Icon name="attach_file" size={12} />
              <span className="truncate">{attachment.name ?? attachment.assetUri}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * A preview body, mirroring the drawer's renderer so the panel and the drawer show an
 * artifact the same way (image, video, audio, file, JSON fields, or plain text).
 */
function PreviewBody(props: {
  view: ReturnType<typeof artifactPreviewView>;
  label: string;
  mediaUrls: readonly string[] | undefined;
}) {
  const { view, label } = props;
  if (view.loading) {
    return (
      <div className="flex h-20 items-center justify-center rounded border border-border bg-surface font-body-sm text-body-sm text-text-muted">
        读取内容中…
      </div>
    );
  }
  if (view.error !== undefined) {
    return (
      <div className="rounded border border-danger/40 bg-danger-soft px-2 py-1 font-body-sm text-body-sm text-danger-ink">
        {describeRunError(view.error)}
      </div>
    );
  }
  switch (view.kind) {
    case 'image': {
      const urls =
        props.mediaUrls !== undefined && props.mediaUrls.length > 0
          ? props.mediaUrls
          : view.imageUrl === undefined
            ? []
            : [view.imageUrl];
      if (urls.length === 0) {
        return <div className="flex h-20 items-center justify-center text-text-muted">暂无图片</div>;
      }
      return <img alt={label} className="max-h-40 w-full rounded object-contain" src={urls[0]} />;
    }
    case 'video':
      return view.mediaUrl === undefined ? (
        <div className="flex h-20 items-center justify-center text-text-muted">暂无视频</div>
      ) : (
        <video className="max-h-40 w-full rounded object-contain" src={view.mediaUrl} controls preload="metadata" />
      );
    case 'audio':
      return view.mediaUrl === undefined ? null : <audio className="w-full" src={view.mediaUrl} controls />;
    case 'file':
      return (
        <div className="flex items-center gap-2 rounded border border-border bg-surface px-2 py-1">
          <Icon name="picture_as_pdf" size={16} className="shrink-0 text-accent" />
          <span className="min-w-0 flex-1 truncate font-body-sm text-body-sm text-text-primary">
            {view.fileName ?? label}
          </span>
          <span className="shrink-0 font-mono-sm text-mono-sm text-text-secondary">{view.sizeLabel}</span>
        </div>
      );
    case 'json':
      return (
        <div className="space-y-1 rounded border border-border bg-surface p-2 font-mono-sm text-mono-sm">
          {(view.jsonFields ?? []).length === 0
            ? (view.lines ?? []).map((line, index) => (
                <p key={String(index)} className="break-words">
                  {line}
                </p>
              ))
            : (view.jsonFields ?? []).map((field) => (
                <div
                  key={field.key}
                  className="flex items-baseline justify-between gap-2 border-b border-border/40 py-0.5 last:border-b-0"
                >
                  <span className="shrink-0 text-text-secondary">{field.key}</span>
                  <span className="min-w-0 truncate text-right text-text-primary">{field.value}</span>
                </div>
              ))}
        </div>
      );
    default:
      return (
        <div className="whitespace-pre-wrap break-words rounded border border-border bg-surface p-2 font-body-sm text-body-sm text-text-primary">
          {(view.lines ?? []).join('\n').trim() === '' ? (
            <span className="text-text-muted">暂无内容</span>
          ) : (
            (view.lines ?? []).join('\n')
          )}
        </div>
      );
  }
}

export function RunDataPanel(props: RunDataPanelProps) {
  const { run, expanded } = props;
  const graph = props.graph ?? null;
  const nodes = run?.nodes ?? [];

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, ArtifactPreviewResponse>>({});
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});
  const requested = useRef<Set<string>>(new Set());
  const [panelHeight, setPanelHeight] = useState(280);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  // A new run — or a re-open — starts from a clean slate: no stale selection, no previews of
  // a different run's artifacts.
  useEffect(() => {
    setSelectedId(null);
    setPreviews({});
    setPreviewErrors({});
    requested.current = new Set();
  }, [run?.runId, expanded]);

  const selected = nodes.find((node) => node.nodeId === selectedId) ?? nodes[0];
  const selectedKind = nodeKindOf(graph, selected);
  const inputIds = selected?.inputArtifactNodeIds ?? [];

  const outputNodes = useMemo<RunNodeView[]>(() => {
    if (selected === undefined) return [];
    if (selectedKind === 'step') {
      // A step's products are the artifacts whose `producerStepId` names it.
      return nodes.filter((node) => node.producerStepId === selected.nodeId && node.artifact !== undefined);
    }
    return selected.artifact !== undefined ? [selected] : [];
  }, [selected, selectedKind, nodes]);

  const inputArtifactIds = useMemo(() => {
    if (selectedKind !== 'step') return [] as string[];
    return inputIds
      .map((id) => nodes.find((node) => node.nodeId === id)?.artifact?.artifactId)
      .filter((id): id is string => id !== undefined);
  }, [selectedKind, inputIds.join('|'), nodes]);

  const idsToFetch = useMemo(() => {
    const ids = new Set<string>();
    for (const node of outputNodes) if (node.artifact !== undefined) ids.add(node.artifact.artifactId);
    for (const id of inputArtifactIds) ids.add(id);
    return [...ids];
  }, [outputNodes, inputArtifactIds]);

  useEffect(() => {
    if (!expanded) return;
    // One cancel flag for the whole batch, set by the cleanup: collapsing the panel, switching
    // run and unmounting all discard the responses still on the wire. A body that landed under
    // a state the operator already left is not a cache fill — re-expanding re-uses it, so the
    // pane showed a preview fetched while it was closed instead of the current one.
    let cancelled = false;
    const inFlight = new Set<string>();
    for (const id of idsToFetch) {
      if (previews[id] !== undefined || previewErrors[id] !== undefined || requested.current.has(id)) {
        continue;
      }
      requested.current.add(id);
      inFlight.add(id);
      getArtifactPreview(id).then(
        (response) => {
          inFlight.delete(id);
          if (!cancelled) setPreviews((current) => ({ ...current, [id]: response }));
        },
        (error: unknown) => {
          inFlight.delete(id);
          if (!cancelled) {
            const message = error instanceof Error ? error.message : String(error);
            setPreviewErrors((current) => ({ ...current, [id]: message }));
          }
        },
      );
    }
    return () => {
      cancelled = true;
      // Hand the abandoned ids back to the `requested` guard: their responses were dropped, so
      // a re-expanded panel or a re-selected node has to ask again or the preview stays blank.
      for (const id of inFlight) requested.current.delete(id);
    };
    // `previews`/`previewErrors` are intentionally out of the deps: the `requested` set is the
    // guard, and including them would re-run the effect on every fetched result.
  }, [idsToFetch, expanded]);

  const copyText = (key: string, text: string): void => {
    if (text === '') return;
    const clipboard = globalThis.navigator?.clipboard;
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') {
      setCopyError('当前环境不支持自动复制，请手动选择内容');
      setTimeout(() => setCopyError(null), 1800);
      return;
    }
    void clipboard.writeText(text).then(
      () => {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1500);
      },
      () => {
        setCopyError('复制失败，请手动复制');
        setTimeout(() => setCopyError(null), 1800);
      },
    );
  };

  const onDragStart = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const startY = event.clientY;
    const startHeight = panelHeight;
    const onMove = (move: PointerEvent): void => {
      const next = startHeight + (startY - move.clientY);
      setPanelHeight(Math.min(600, Math.max(180, next)));
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Collapsed: just the capsule. Its position is the parent's job; the capsule only has to be
  // small and sit alongside the "修改工作流" trigger without covering it.
  if (!expanded) {
    return (
      <button
        type="button"
        onClick={props.onToggleExpanded}
        className="pointer-events-auto flex h-9 items-center gap-1.5 rounded-full border border-border bg-surface px-3 floating-shadow transition-colors hover:border-accent"
      >
        <Icon name="dashboard_customize" size={16} className="shrink-0 text-accent" />
        <span className="font-body-sm text-body-sm text-text-primary">运行数据</span>
        {run !== null ? (
          <span className="font-mono-sm text-mono-sm text-text-muted">第 {run.runNumber} 次</span>
        ) : null}
      </button>
    );
  }

  const totalDurationMs = run === null ? 0 : totalRunDurationMs(run);
  const cacheCount = run === null ? 0 : cacheHitCount(run);
  const totalTokens = run === null ? 0 : totalRunTokens(run);

  const previewCopyText = (node: RunNodeView): string => {
    const artifact = node.artifact;
    if (artifact === undefined) return '';
    const preview = previews[artifact.artifactId];
    if (preview?.text !== undefined) return preview.text;
    if (preview?.json !== undefined) return JSON.stringify(preview.json, null, 2);
    return artifact.summary;
  };

  const inputPaneText = (() => {
    if (selected === undefined) return '';
    if (selectedKind === 'step') {
      return inputIds
        .map((id) => {
          const inputNode = nodes.find((node) => node.nodeId === id);
          if (inputNode?.entrySourceInput !== undefined) return sourceInputToText(inputNode.entrySourceInput);
          if (inputNode?.artifact !== undefined) return previewCopyText(inputNode);
          return '';
        })
        .filter((text) => text !== '')
        .join('\n\n');
    }
    if (selected.entrySourceInput !== undefined) return sourceInputToText(selected.entrySourceInput);
    return '';
  })();

  const outputPaneText = outputNodes
    .map((node) => previewCopyText(node))
    .filter((text) => text !== '')
    .join('\n\n');

  const renderCopyButton = (key: string, text: string) => {
    const copied = copiedKey === key;
    return (
      <button
        type="button"
        data-copy-button=""
        disabled={text === ''}
        onClick={() => copyText(key, text)}
        className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 font-label-sm text-[11px] text-text-secondary transition-colors hover:border-accent hover:text-accent disabled:opacity-40"
      >
        <Icon name={copied ? 'check' : 'content_copy'} size={12} />
        {copied ? '已复制' : '复制'}
      </button>
    );
  };

  const renderPreviewBlock = (node: RunNodeView) => {
    const artifact = node.artifact;
    if (artifact === undefined) {
      return <p className="font-body-sm text-body-sm text-text-muted">暂无内容</p>;
    }
    const preview = previews[artifact.artifactId] ?? null;
    const error = previewErrors[artifact.artifactId] ?? null;
    const view = artifactPreviewView({
      media: artifact.type,
      sizeBytes: artifact.sizeBytes,
      ...(node.artifactUrl === undefined ? {} : { artifactUrl: node.artifactUrl }),
      ...(artifact.summary === '' ? {} : { summary: artifact.summary }),
      preview,
      previewError: error,
      loading: preview === null && error === null,
      textLines: 20,
      fromCache: node.fromCache === true,
    });
    return <PreviewBody view={view} label={artifact.summary} mediaUrls={node.mediaUrls} />;
  };

  const renderInputs = () => {
    if (selected === undefined) return null;
    if (selectedKind === 'step') {
      if (inputIds.length === 0) {
        return <p className="font-body-sm text-body-sm text-text-muted">无上游输入</p>;
      }
      return (
        <div className="space-y-2">
          {inputIds.map((id) => {
            const inputNode = nodes.find((node) => node.nodeId === id);
            return (
              <div key={id} className="rounded-lg border border-border/60 bg-surface-sunken p-2">
                <div className="mb-1 font-label-sm text-label-sm text-text-secondary">
                  {nodeLabelOf(graph, id)}
                </div>
                {inputNode?.entrySourceInput !== undefined ? (
                  <SourceInputView input={inputNode.entrySourceInput} />
                ) : inputNode?.artifact !== undefined ? (
                  renderPreviewBlock(inputNode)
                ) : (
                  <p className="font-body-sm text-body-sm text-text-muted">暂无内容</p>
                )}
              </div>
            );
          })}
        </div>
      );
    }
    if (selected.entrySourceInput !== undefined) {
      return <SourceInputView input={selected.entrySourceInput} />;
    }
    if (selected.producerStepId !== undefined) {
      return (
        <p className="font-body-sm text-body-sm text-text-secondary">
          由「{nodeLabelOf(graph, selected.producerStepId)}」生成
        </p>
      );
    }
    return <p className="font-body-sm text-body-sm text-text-muted">无上游输入</p>;
  };

  const renderOutputs = () => {
    if (selected === undefined) return null;
    if (outputNodes.length === 0) {
      return (
        <p className="font-body-sm text-body-sm text-text-muted">
          {selectedKind === 'step' ? '该步骤没有产出内容' : '尚未产出内容'}
        </p>
      );
    }
    return (
      <div className="space-y-2">
        {outputNodes.map((node) => (
          <div key={node.nodeId} className="rounded-lg border border-border/60 bg-surface-sunken p-2">
            <div className="mb-1 font-label-sm text-label-sm text-text-secondary">
              {nodeLabelOf(graph, node.nodeId)}
            </div>
            {renderPreviewBlock(node)}
          </div>
        ))}
      </div>
    );
  };

  return (
    // Docked, not floating: the shell renders the expanded panel as a flex-none block at the
    // bottom of its column and owns that block's border, so the panel only has to be a
    // column that fills the width it is given. The grip above is its resize handle.
    <div
      data-run-data-panel="true"
      className="flex w-full flex-col bg-surface"
      style={{ height: panelHeight }}
    >
      <div
        onPointerDown={onDragStart}
        aria-hidden="true"
        className="flex h-2.5 shrink-0 cursor-row-resize items-center justify-center"
      >
        <span className="h-1 w-10 rounded-full bg-border" />
      </div>

      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="dashboard_customize" size={18} className="shrink-0 text-accent" />
          <div className="min-w-0">
            <div className="truncate font-title-md text-title-md text-text-primary">
              {run === null
                ? '运行数据'
                : `运行数据 · 第 ${run.runNumber} 次运行（${formatRunTime(run.createdAt)}）`}
            </div>
            {run !== null ? (
              <div className="truncate font-label-sm text-label-sm text-text-muted">
                {[
                  `总耗时 ${formatSeconds(totalDurationMs)}`,
                  totalTokens > 0 ? `已用 ${totalTokens.toLocaleString('zh-CN')} Token` : null,
                  `缓存命中 ${cacheCount} 处`,
                ]
                  .filter((part): part is string => part !== null)
                  .join(' · ')}
              </div>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="hidden font-label-sm text-label-sm text-text-muted md:inline">
            生成新运行，不改写原历史
          </span>
          <button
            type="button"
            onClick={props.onReplay}
            disabled={run === null || props.replayBusy === true}
            className="inline-flex items-center gap-1 rounded-lg bg-accent-solid px-2.5 py-1.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
          >
            <Icon name="refresh" size={15} />
            {props.replayBusy === true ? '重放中…' : '用这次的输入再跑一遍'}
          </button>
          <button
            type="button"
            aria-label="收起运行数据"
            onClick={props.onToggleExpanded}
            className="flex h-7 w-7 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="expand_more" size={18} />
          </button>
        </div>
      </header>

      {copyError !== null ? (
        <div className="shrink-0 border-b border-border/60 bg-warning-soft px-3 py-1 font-label-sm text-label-sm text-warning-ink">
          {copyError}
        </div>
      ) : null}

      {run === null || nodes.length === 0 ? (
        <div data-run-empty="" className="flex flex-1 items-center justify-center p-4">
          <p className="max-w-[420px] text-center font-body-sm text-body-sm text-text-muted">
            本次还没有运行数据。运行一次后，这里会列出每个节点的输入与产出，还能一键重放。
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div
            data-panel-left=""
            className="flex w-[36%] min-w-[140px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border/60 p-1"
          >
            {nodes.map((node) => {
              const active = selected?.nodeId === node.nodeId;
              // Only a step carries a real elapsed time. The artifact it produced repeats the
              // same value, so showing it there would read as a second identical duration.
              // `stepDurationMs` is the same fallback the run total uses, so a failed or
              // aborted step that reported no usage shows the wall-clock span here instead of
              // "0 ms" while the header claims real seconds for the same run.
              const durationMs =
                nodeKindOf(graph, node) === 'step' ? stepDurationMs(node) : undefined;
              return (
                <div
                  key={node.nodeId}
                  role="button"
                  tabIndex={0}
                  data-run-node={node.nodeId}
                  onClick={() => setSelectedId(node.nodeId)}
                  onDoubleClick={() => props.onFocusNode(node.nodeId)}
                  className={`group flex items-center gap-1.5 rounded px-2 py-1 text-left ${
                    active ? 'bg-accent-soft/60' : 'hover:bg-surface-sunken'
                  }`}
                >
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${STATE_DOT[node.state] ?? 'bg-text-muted'}`}
                    aria-label={STATE_LABEL[node.state] ?? node.state}
                  />
                  <span className="min-w-0 flex-1 truncate font-body-sm text-body-sm text-text-primary">
                    {nodeLabelOf(graph, node.nodeId)}
                  </span>
                  {node.fromCache ? (
                    <span className="shrink-0 rounded bg-accent-soft px-1 font-label-sm text-[10px] text-accent-ink">
                      缓存
                    </span>
                  ) : null}
                  {node.state === 'waiting_approval' ? (
                    <span className="shrink-0 rounded bg-warning-soft px-1 font-label-sm text-[10px] text-warning-ink">
                      待拍板
                    </span>
                  ) : null}
                  {node.state === 'failed' ? (
                    <span className="shrink-0 rounded bg-danger-soft px-1 font-label-sm text-[10px] text-danger">
                      失败
                    </span>
                  ) : null}
                  {durationMs !== undefined ? (
                    <span className="shrink-0 font-mono-sm text-[10px] text-text-muted">
                      {formatDurationZh(durationMs)}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    aria-label={`定位到 ${nodeLabelOf(graph, node.nodeId)}`}
                    data-focus-node={node.nodeId}
                    onClick={(event) => {
                      event.stopPropagation();
                      props.onFocusNode(node.nodeId);
                    }}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-muted opacity-0 transition-opacity hover:text-accent focus:opacity-100 group-hover:opacity-100"
                  >
                    <Icon name="chevron_right" size={14} />
                  </button>
                </div>
              );
            })}
          </div>

          <div data-panel-right="" className="flex min-w-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
            {selected === undefined ? (
              <p className="font-body-sm text-body-sm text-text-muted">没有可显示的节点。</p>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <section className="flex min-h-0 flex-col rounded-lg border border-border/60">
                  <div className="flex items-center justify-between gap-1 border-b border-border/60 px-2 py-1">
                    <span className="font-label-md text-label-md text-text-secondary">输入内容</span>
                    {renderCopyButton(`input:${selected.nodeId}`, inputPaneText)}
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto p-2">{renderInputs()}</div>
                </section>
                <section className="flex min-h-0 flex-col rounded-lg border border-border/60">
                  <div className="flex items-center justify-between gap-1 border-b border-border/60 px-2 py-1">
                    <span className="font-label-md text-label-md text-text-secondary">产出内容</span>
                    {renderCopyButton(`output:${selected.nodeId}`, outputPaneText)}
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto p-2">{renderOutputs()}</div>
                </section>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
