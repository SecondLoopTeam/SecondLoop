import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import type { UIMessage } from 'ai';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { GraphMutation } from '@secondloop/core';
import { ChatTextarea } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { operatorToken } from '../api.js';
import { WorkflowAgentTriggerSurface } from './WorkflowAgentTriggerSurface.js';
import {
  EXAMPLES,
  TOOL_LABELS,
  extractProposeToolIds,
  loadApplied,
  loadSession,
  readableError,
  saveApplied,
  saveSession,
  toProposeOutput,
  type AnyPart,
  type ApplyProposalResult,
  type ProposeOutput,
  type WorkflowAgentPanelProps,
} from './workflow-agent-shared.js';

/**
 * The workflow agent conversation body.
 *
 * Loaded lazily by `WorkflowAgentPanel` so the AI SDK + Markdown renderer stay out of the
 * first-load chunk. Everything about protocol, streaming and cancellation is `useChat`; this
 * component only renders the parts it produces and turns a validated proposal into the
 * existing preview-and-apply flow.
 */

type ToolStatus = 'running' | 'ok' | 'error' | 'aborted';

/** Whether a tool part is still "in flight" purely from its own state. */
function isToolPending(part: AnyPart): boolean {
  return part.state === 'input-streaming' || part.state === 'input-available';
}

export function WorkflowAgentPanelBody(props: WorkflowAgentPanelProps) {
  const { activeGraphId } = props;

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: '/api/workbench/agent/chat',
        headers: { authorization: `Bearer ${operatorToken()}` },
        body: activeGraphId === null ? {} : { graphId: activeGraphId },
      }),
    [activeGraphId],
  );

  // Read once per mount; the shell keys this component by graph id, so a switch remounts it
  // with that workflow's own transcript and applied-card flags.
  const initialMessages = useMemo(() => loadSession(activeGraphId), [activeGraphId]);
  const chat = useChat({
    id: `agent-${activeGraphId ?? 'default'}`,
    transport,
    messages: initialMessages,
  });

  const [input, setInput] = useState(props.seedInstruction ?? '');

  // Re-seed the composer whenever the shell hands over a fresh repair instruction. Keyed on
  // the nonce so re-sending the same sentence still refreshes the field.
  useEffect(() => {
    if (props.seedInstruction !== undefined && props.seedInstruction !== '') {
      setInput(props.seedInstruction);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.seedNonce]);
  const [appliedIds, setAppliedIds] = useState<Record<string, boolean>>(() =>
    loadApplied(activeGraphId),
  );
  const [applyFeedback, setApplyFeedback] = useState<Record<string, string>>({});
  // Historical proposals are marked as already-handled so a refresh never re-opens their
  // diff preview (the storm the review reproduced). Only proposals that arrive *after* mount
  // are eligible for auto-preview.
  const autoPreviewed = useRef<Set<string>>(new Set(extractProposeToolIds(initialMessages)));
  const applyingRef = useRef<Set<string>>(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);

  const running = chat.status === 'submitted' || chat.status === 'streaming';

  useEffect(() => {
    saveSession(activeGraphId, chat.messages);
  }, [activeGraphId, chat.messages]);

  useEffect(() => {
    saveApplied(activeGraphId, appliedIds);
  }, [activeGraphId, appliedIds]);

  // Follow new output, but only while the operator is already at the bottom: someone who has
  // scrolled up to read history must not be yanked back down by the next token.
  useEffect(() => {
    const el = scrollRef.current;
    if (el !== null && atBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chat.messages, running]);

  const submit = useCallback(() => {
    const text = input.trim();
    if (text === '' || running) return;
    setInput('');
    void chat.sendMessage({ text });
  }, [chat, input, running]);

  const applyProposal = useCallback(
    async (part: AnyPart, output: ProposeOutput) => {
      const id = part.toolCallId;
      if (id === undefined || output.mutations === undefined || output.baseRevision === undefined) {
        return;
      }
      // Synchronous guard: two rapid clicks in one tick both pass a state check, but not a ref.
      if (applyingRef.current.has(id)) return;
      applyingRef.current.add(id);
      try {
        const result: ApplyProposalResult = await props.onApplyProposal(
          output.mutations,
          output.baseRevision,
        );
        if (result.ok) {
          setAppliedIds((current) => ({ ...current, [id]: true }));
          setApplyFeedback((current) => {
            const next = { ...current };
            delete next[id];
            return next;
          });
        } else if (result.message !== undefined) {
          setApplyFeedback((current) => ({ ...current, [id]: result.message ?? '' }));
        }
      } finally {
        applyingRef.current.delete(id);
      }
    },
    [props],
  );

  const previewProposal = useCallback(
    (mutations: GraphMutation[], summary: string, conflicts?: string[]) => {
      props.onPreviewProposal(mutations, summary, conflicts);
      // On a phone the panel is a bottom sheet over the canvas; collapse it so the operator
      // sees the diff preview and the highlighted cards it just opened.
      if (typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches) {
        props.onClose();
      }
    },
    [props],
  );

  /*
   * Auto-open the diff preview for a fresh, valid proposal — only when no preview is already
   * open (so a hand-opened one is never replaced), only for proposals that arrived this
   * session, and at most one per effect run.
   */
  useEffect(() => {
    if (props.busyCanvas || props.hasOpenPreview) return;
    for (const message of chat.messages) {
      const parts = message.parts as unknown as AnyPart[];
      for (const part of parts) {
        if (part.type !== 'tool-propose_workflow_changes' || part.state !== 'output-available') {
          continue;
        }
        const id = part.toolCallId;
        if (id === undefined || autoPreviewed.current.has(id)) continue;
        autoPreviewed.current.add(id);
        const output = toProposeOutput(part.output);
        if (output === null || output.ok !== true || output.mutations === undefined) continue;
        previewProposal(
          output.mutations,
          output.summary ?? 'Agent 建议的修改',
          output.conflicts ?? [],
        );
        return; // trigger one, then stop — do not open a pile of previews.
      }
    }
  }, [chat.messages, props.busyCanvas, props.hasOpenPreview, previewProposal]);

  const newConversation = useCallback(async () => {
    // Stop any in-flight turn first: clearing the message list mid-stream leaves the run's
    // chunks writing into a transcript that no longer holds their call, which is how the
    // unfinished-tool-part wedge started.
    await chat.stop();
    chat.setMessages([]);
    saveSession(activeGraphId, []);
    autoPreviewed.current = new Set();
    setAppliedIds({});
    saveApplied(activeGraphId, {});
    setApplyFeedback({});
    setInput('');
    void chat.clearError();
  }, [activeGraphId, chat]);

  if (!props.open) {
    return <WorkflowAgentTriggerSurface running={running} hasOpenPreview={props.hasOpenPreview} suppressed={props.suppressed} onOpen={props.onOpen} portalTarget={props.triggerPortalTarget} />;
  }

  const errorText = readableError(chat.error);

  return (
    <aside
      aria-label="修改工作流"
      className="fixed inset-x-0 bottom-0 z-50 flex h-[65vh] w-full flex-col rounded-t-2xl border-t border-border bg-surface shadow-2xl sm:static sm:z-30 sm:h-full sm:w-[380px] sm:shrink-0 sm:rounded-none sm:border-l sm:border-t-0 sm:shadow-none lg:w-[420px]"
    >
      <header className="flex shrink-0 items-center justify-between border-b border-border/60 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <Icon name="auto_awesome" size={16} className="text-accent" />
          <span className="font-title-md text-title-md text-text-primary">修改工作流</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void newConversation()}
            className="h-7 rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
          >
            新对话
          </button>
          <button
            type="button"
            aria-label="收起面板"
            onClick={props.onClose}
            className="flex h-7 w-7 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
          >
            <Icon name="expand_more" size={16} />
          </button>
        </div>
      </header>

      {props.settingsReady ? null : (
        <div className="m-2 flex items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning-soft/40 px-2.5 py-1.5">
          <span className="font-body-sm text-body-sm leading-snug text-warning">
            还没有可用的 Agent 模型凭据，暂时无法对话。
          </span>
          <button
            type="button"
            onClick={props.onOpenSettings}
            className="h-7 shrink-0 rounded-lg bg-accent-solid px-2.5 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover"
          >
            去配置
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
        }}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3"
      >
        {chat.messages.length === 0 ? (
          <div className="mt-2 space-y-2">
            <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
              用自然语言描述你想新建或修改的工作流。Agent 会先查看当前画布，再给出可预览、可应用的修改方案。
            </p>
            <div className="space-y-1.5">
              {EXAMPLES.map((example) => (
                <button
                  key={example}
                  type="button"
                  onClick={() => setInput(example)}
                  className="w-full rounded-lg border border-border/60 bg-surface-raised px-2.5 py-1.5 text-left font-body-sm text-body-sm leading-snug text-text-secondary transition-colors hover:border-accent hover:text-text-primary"
                >
                  {example}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {chat.messages.map((message) => (
          <MessageBubble
            key={message.id}
            message={message}
            appliedIds={appliedIds}
            applyFeedback={applyFeedback}
            chatRunning={running}
            busyCanvas={props.busyCanvas}
            onPreview={previewProposal}
            onApply={applyProposal}
          />
        ))}

        {running ? (
          <div className="flex items-center gap-1.5 font-body-sm text-body-sm text-text-muted">
            <span className="h-3 w-3 animate-spin rounded-full border-2 border-border border-t-accent" />
            <span>正在思考…</span>
          </div>
        ) : null}
      </div>

      {errorText === null ? null : (
        <div className="mx-2 mb-1 flex items-start justify-between gap-2 rounded-lg border border-danger/30 bg-danger-soft/40 px-2.5 py-1.5">
          <span className="min-w-0 break-words font-body-sm text-body-sm leading-snug text-danger">
            {errorText}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void chat.regenerate()}
              className="h-6 rounded border border-danger/40 px-1.5 font-label-sm text-label-sm text-danger hover:bg-danger-soft"
            >
              重试
            </button>
            <button
              type="button"
              aria-label="关闭错误提示"
              onClick={() => void chat.clearError()}
              className="flex h-6 w-6 items-center justify-center rounded text-danger hover:bg-danger-soft"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>
      )}

      <form
        className="shrink-0 border-t border-border/60 p-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="flex items-end gap-1.5">
          <ChatTextarea
            value={input}
            onChange={setInput}
            onSubmit={submit}
            rows={1}
            maxHeight={160}
            disabled={running}
            placeholder="用自然语言描述你想怎么改这个工作流…"
            className="min-h-9 w-full resize-none rounded-lg border border-border bg-surface-raised px-2.5 py-2 font-body-md text-body-md leading-relaxed text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />
          {running ? (
            <button
              type="button"
              aria-label="停止生成"
              onClick={() => void chat.stop()}
              className="flex h-9 shrink-0 items-center gap-1 rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 font-label-md text-label-md text-danger hover:bg-danger-soft"
            >
              <Icon name="stop" size={15} />
              <span>停止</span>
            </button>
          ) : (
            <button
              type="submit"
              aria-label="发送"
              disabled={input.trim() === ''}
              className="flex h-9 shrink-0 items-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              <Icon name="arrow_upward" size={15} />
              <span>发送</span>
            </button>
          )}
        </div>
        <p className="mt-1 px-0.5 font-label-sm text-label-sm text-text-muted">
          Enter 发送 · Shift+Enter 换行
        </p>
      </form>
    </aside>
  );
}

function MessageBubble(props: {
  message: UIMessage;
  appliedIds: Record<string, boolean>;
  applyFeedback: Record<string, string>;
  chatRunning: boolean;
  busyCanvas: boolean;
  onPreview(mutations: GraphMutation[], summary: string, conflicts?: string[]): void;
  onApply(part: AnyPart, output: ProposeOutput): Promise<void>;
}) {
  const isUser = props.message.role === 'user';
  const parts = props.message.parts as unknown as AnyPart[];

  return (
    <div className={isUser ? 'flex justify-end' : 'flex justify-start'}>
      <div
        className={
          isUser
            ? 'max-w-[85%] rounded-2xl rounded-br-sm bg-accent-soft/60 px-3 py-2 font-body-sm text-body-sm leading-relaxed text-text-primary'
            : 'w-full space-y-2'
        }
      >
        {isUser
          ? parts.map((part, index) =>
              part.type === 'text' ? (
                <span key={index} className="whitespace-pre-wrap break-words">
                  {part.text}
                </span>
              ) : null,
            )
          : parts.map((part, index) => (
              <AssistantPart
                key={part.toolCallId ?? `${String(index)}-${part.type}`}
                part={part}
                appliedIds={props.appliedIds}
                applyFeedback={props.applyFeedback}
                chatRunning={props.chatRunning}
                busyCanvas={props.busyCanvas}
                onPreview={props.onPreview}
                onApply={props.onApply}
              />
            ))}
      </div>
    </div>
  );
}

function AssistantPart(props: {
  part: AnyPart;
  appliedIds: Record<string, boolean>;
  applyFeedback: Record<string, string>;
  chatRunning: boolean;
  busyCanvas: boolean;
  onPreview(mutations: GraphMutation[], summary: string, conflicts?: string[]): void;
  onApply(part: AnyPart, output: ProposeOutput): Promise<void>;
}) {
  const { part } = props;

  if (part.type === 'text') {
    return (
      <div className="agent-md text-text-primary">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{part.text ?? ''}</ReactMarkdown>
      </div>
    );
  }

  if (part.type === 'reasoning') {
    return <ReasoningBlock text={part.text ?? ''} />;
  }

  if (part.type.startsWith('tool-')) {
    return (
      <ToolCard
        name={part.type.slice('tool-'.length)}
        part={part}
        appliedIds={props.appliedIds}
        applyFeedback={props.applyFeedback}
        chatRunning={props.chatRunning}
        busyCanvas={props.busyCanvas}
        onPreview={props.onPreview}
        onApply={props.onApply}
      />
    );
  }

  return null;
}

function ReasoningBlock(props: { text: string }) {
  const [open, setOpen] = useState(false);
  if (props.text.trim() === '') return null;
  return (
    <div className="rounded-lg border border-border/60 bg-surface-sunken/50">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left font-label-sm text-label-sm text-text-muted"
      >
        <Icon name={open ? 'expand_more' : 'chevron_right'} size={14} />
        <span>思考过程</span>
      </button>
      {open ? (
        <div className="whitespace-pre-wrap px-2.5 pb-2 font-body-sm text-body-sm leading-relaxed text-text-secondary">
          {props.text}
        </div>
      ) : null}
    </div>
  );
}

function StatusDot(props: { state: ToolStatus }) {
  if (props.state === 'running') {
    return <span className="h-3 w-3 animate-spin rounded-full border-2 border-border border-t-accent" />;
  }
  if (props.state === 'ok') {
    return <Icon name="check" size={15} className="text-success" />;
  }
  if (props.state === 'aborted') {
    return <span className="h-3 w-3 rounded-full border-2 border-text-muted" aria-label="已中止" />;
  }
  return <Icon name="error" size={15} className="text-danger" />;
}

function toolStatus(part: AnyPart, chatRunning: boolean): ToolStatus {
  const pending = isToolPending(part);
  if (pending) return chatRunning ? 'running' : 'aborted';
  if (part.state === 'output-error') return 'error';
  return 'ok';
}

function ToolCard(props: {
  name: string;
  part: AnyPart;
  appliedIds: Record<string, boolean>;
  applyFeedback: Record<string, string>;
  chatRunning: boolean;
  busyCanvas: boolean;
  onPreview(mutations: GraphMutation[], summary: string, conflicts?: string[]): void;
  onApply(part: AnyPart, output: ProposeOutput): Promise<void>;
}) {
  const { part, name } = props;
  const [open, setOpen] = useState(false);
  const status = toolStatus(part, props.chatRunning);
  const label = TOOL_LABELS[name] ?? name;

  if (name === 'propose_workflow_changes') {
    const output = toProposeOutput(part.output);
    return (
      <ProposalCard
        label={label}
        part={part}
        status={status}
        output={output}
        applied={part.toolCallId !== undefined && props.appliedIds[part.toolCallId] === true}
        feedback={part.toolCallId === undefined ? undefined : props.applyFeedback[part.toolCallId]}
        busyCanvas={props.busyCanvas}
        onPreview={props.onPreview}
        onApply={props.onApply}
      />
    );
  }

  const failed = status === 'error';
  const aborted = status === 'aborted';
  return (
    <div className="rounded-lg border border-border/60 bg-surface-raised">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left"
      >
        <StatusDot state={status} />
        <span className="flex-1 font-label-md text-label-md text-text-primary">
          {label}
          {aborted ? ' · 已中止' : ''}
        </span>
        <Icon name={open ? 'expand_more' : 'chevron_right'} size={14} className="text-text-muted" />
      </button>
      {open ? (
        <div className="space-y-1.5 border-t border-border/40 px-2.5 py-2">
          <JsonBlock label="入参" value={part.input} />
          <JsonBlock label={failed ? '错误' : '返回'} value={failed ? part.errorText : part.output} />
        </div>
      ) : null}
    </div>
  );
}

function JsonBlock(props: { label: string; value: unknown }) {
  const text =
    typeof props.value === 'string' ? props.value : JSON.stringify(props.value ?? null, null, 2);
  return (
    <div>
      <div className="font-label-sm text-label-sm text-text-muted">{props.label}</div>
      <pre className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-sunken px-2 py-1.5 font-mono-sm text-mono-sm text-text-secondary">
        {text}
      </pre>
    </div>
  );
}

function ProposalCard(props: {
  label: string;
  part: AnyPart;
  status: ToolStatus;
  output: ProposeOutput | null;
  applied: boolean;
  feedback?: string;
  busyCanvas: boolean;
  onPreview(mutations: GraphMutation[], summary: string, conflicts?: string[]): void;
  onApply(part: AnyPart, output: ProposeOutput): Promise<void>;
}) {
  const { output, status, part } = props;
  const failed = status === 'error' || (output !== null && output.ok === false);
  const running = status === 'running';
  const aborted = status === 'aborted';

  const addedNodes = output?.addedNodes?.length ?? 0;
  const updatedNodes = output?.updatedNodes?.length ?? 0;
  const removedNodes = output?.removedNodes?.length ?? 0;
  const addedEdges = output?.addedEdges?.length ?? 0;
  const removedEdges = output?.removedEdges?.length ?? 0;
  const conflicts = output?.conflicts ?? [];

  const title = running
    ? '正在校验工作流修改方案…'
    : aborted
      ? '已中止（方案未完成）'
      : failed
        ? '修改方案未通过校验'
        : props.label;

  return (
    <div className="rounded-lg border border-accent/30 bg-accent-soft/30">
      <div className="flex items-center gap-1.5 border-b border-accent/20 px-2.5 py-1.5">
        <StatusDot state={failed ? 'error' : status} />
        <span className="flex-1 font-label-md text-label-md text-text-primary">{title}</span>
        {props.applied ? (
          <span className="rounded bg-success/15 px-1.5 py-0.5 font-label-sm text-label-sm text-success">
            已应用
          </span>
        ) : null}
      </div>

      <div className="space-y-1.5 px-2.5 py-2">
        {running ? (
          <p className="font-body-sm text-body-sm text-text-secondary">
            正在检查节点、连线与端口类型……
          </p>
        ) : aborted ? (
          <p className="font-body-sm text-body-sm text-text-muted">
            生成被中止，未完成校验。可以再发一次请求，或点「新对话」重来。
          </p>
        ) : failed ? (
          <div className="space-y-1">
            <p className="font-body-sm text-body-sm text-danger">
              {output?.error ?? part.errorText ?? '校验失败，Agent 会据此修正后重试。'}
            </p>
            {(output?.issues ?? []).map((issue) => (
              <p key={issue} className="font-body-sm text-body-sm leading-snug text-danger">
                · {issue}
              </p>
            ))}
            {(output?.diagnostics ?? []).map((diagnostic, index) => (
              <p key={index} className="font-body-sm text-body-sm leading-snug text-danger">
                · {diagnostic.message ?? ''}
              </p>
            ))}
          </div>
        ) : (
          <div className="space-y-1">
            {output?.summary === undefined ? null : (
              <p className="font-body-sm text-body-sm leading-snug text-text-primary">
                {output.summary}
              </p>
            )}
            <div className="flex flex-wrap gap-1">
              <CountChip tone="added" text={`新增节点 ${String(addedNodes)}`} />
              <CountChip tone="modified" text={`修改节点 ${String(updatedNodes)}`} />
              {removedNodes > 0 ? <CountChip tone="removed" text={`删除节点 ${String(removedNodes)}`} /> : null}
              <CountChip tone="added" text={`新增连线 ${String(addedEdges)}`} />
              {removedEdges > 0 ? <CountChip tone="removed" text={`删除连线 ${String(removedEdges)}`} /> : null}
            </div>
            {conflicts.length > 0 ? (
              <div className="rounded border border-warning/40 bg-warning-soft/40 px-2 py-1">
                <p className="font-label-sm text-label-sm text-warning">注意：会影响范围外的节点</p>
                {conflicts.slice(0, 3).map((conflict) => (
                  <p key={conflict} className="font-body-sm text-body-sm leading-snug text-warning">
                    · {conflict}
                  </p>
                ))}
              </div>
            ) : null}
          </div>
        )}

        {props.feedback === undefined ? null : (
          <p className="rounded bg-danger-soft/40 px-2 py-1 font-body-sm text-body-sm leading-snug text-danger">
            {props.feedback}
          </p>
        )}

        {status === 'ok' && !failed ? (
          <div className="flex items-center gap-1.5 pt-0.5">
            <button
              type="button"
              disabled={output?.mutations === undefined}
              onClick={() =>
                output?.mutations === undefined
                  ? undefined
                  : props.onPreview(
                      output.mutations,
                      output.summary ?? 'Agent 建议的修改',
                      output.conflicts ?? [],
                    )
              }
              className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
            >
              预览差异
            </button>
            <button
              type="button"
              disabled={props.applied || props.busyCanvas || output === null}
              onClick={() => (output === null ? undefined : void props.onApply(part, output))}
              className="h-7 rounded-lg bg-accent-solid px-2.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {props.applied ? '已应用' : '直接应用到画布'}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function CountChip(props: { tone: 'added' | 'modified' | 'removed'; text: string }) {
  const tone =
    props.tone === 'added' ? 'text-success' : props.tone === 'removed' ? 'text-danger' : 'text-warning';
  return (
    <span className={`rounded bg-surface px-1.5 py-0.5 font-label-sm text-label-sm ${tone}`}>
      {props.text}
    </span>
  );
}
