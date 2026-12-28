import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import type { UIMessage } from 'ai';
import type { GraphMutation, InteractionAnswerV1, InteractionCardView } from '@secondloop/core';
import { summarizeInteractionAnswer } from '@secondloop/core';
import { ChatTextarea, MarkdownProse } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { operatorToken, requestFailureCode } from '../api.js';
import { WorkflowAgentTriggerSurface } from './WorkflowAgentTriggerSurface.js';
import { InteractionCard } from './interaction-cards/InteractionCard.js';
import { listInteractionCards, respondInteractionCard } from './interaction-cards/api.js';
import type { InteractionCardDisplayStatus } from './interaction-cards/types.js';
import {
  EXAMPLES,
  INTERACTION_CARD_TOOL_TYPE,
  TOOL_LABELS,
  collectInteractionCardIds,
  extractInteractionCardParts,
  extractProposeToolIds,
  hasToolCallId,
  interactionCardViewFromOutput,
  interactionStateFromCard,
  loadInteractionStates,
  loadSession,
  applyInteractionState,
  mergeRemoteInteractionStates,
  readableError,
  saveInteractionStates,
  saveSession,
  toInteractionCardOutput,
  toProposeOutput,
  type AnyPart,
  type ApplyProposalResult,
  type InteractionStateSnapshot,
  type ProposeOutput,
  type WorkflowAgentPanelProps,
} from './workflow-agent-shared.js';
import {
  PROPOSAL_STATUS_LABEL,
  isProposalActionable,
  type ProposalStatus,
  type ProposalStatusMap,
} from './proposal-status.js';

/**
 * The workflow agent conversation body.
 *
 * Loaded lazily by `WorkflowAgentPanel` so the AI SDK + Markdown renderer stay out of the
 * first-load chunk. Everything about protocol, streaming and cancellation is `useChat`; this
 * component only renders the parts it produces and turns a validated proposal into the
 * existing preview-and-apply flow.
 */

type ToolStatus = 'running' | 'ok' | 'error' | 'aborted';

/** One card's UI state, held by the panel (optimistic submitting/answered/superseded + server error). */
interface InteractionUiState extends InteractionStateSnapshot {
  error?: string | null;
}

/** A continuation that already sent its answer but whose chat resume turn failed. */
interface PendingContinuation {
  interactionId: string;
  answerSummary: string;
}

interface ContinuationAttempt extends PendingContinuation {
  cardId: string;
}

/** Threaded down to every card so a submit/skip always runs the panel's API + continuation logic. */
interface InteractionController {
  stateFor(cardId: string): InteractionUiState;
  respond(view: InteractionCardView, answer: InteractionAnswerV1): void;
  skip(view: InteractionCardView): void;
  continuationFor(cardId: string): PendingContinuation | null;
  continueCard(cardId: string): void;
}

/** Map a submit/skip failure to a gentle Chinese line (never the raw JSON/stack). */
function describeRespondError(error: unknown): string {
  const code = requestFailureCode(error);
  if (code === 'interaction_not_pending' || code === 'interaction_already_settled') {
    return '这张卡片已经处理过了，无需重复提交。';
  }
  if (code === 'interaction_submitting') return '这张卡片正在提交中，请稍候。';
  if (code === 'revision_conflict') return '画布已被更新，请刷新后再试。';
  if (code === 'gate_failed') return '这次技能改动没有通过安全校验，已保留原状。';
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return '提交失败，请稍后重试。';
}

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
  // with that workflow's own transcript and shared proposal outcome state.
  const initialMessages = useMemo(() => loadSession(activeGraphId), [activeGraphId]);

  // ---------------------------------------------------------------------------------
  // Issue #95 WP4: interaction cards in the conversation stream.
  // ---------------------------------------------------------------------------------
  const continuationAttemptRef = useRef<ContinuationAttempt | null>(null);
  const [pendingContinuations, setPendingContinuations] = useState<
    Record<string, PendingContinuation>
  >({});
  const [interactionStates, setInteractionStates] = useState<Record<string, InteractionUiState>>(
    () => loadInteractionStates(activeGraphId),
  );
  const [restoredCards, setRestoredCards] = useState<InteractionCardView[]>([]);
  const [composerHint, setComposerHint] = useState<string | null>(null);
  const respondingRef = useRef<Set<string>>(new Set());
  const composerFormRef = useRef<HTMLFormElement>(null);

  const chat = useChat({
    id: `agent-${activeGraphId ?? 'default'}`,
    transport,
    messages: initialMessages,
    onError: () => {
      // A continuation (respond already succeeded) whose resume request failed: keep the card
      // archived and surface a 「继续」 retry that re-sends with the same interactionId.
      const attempt = continuationAttemptRef.current;
      if (attempt === null) return;
      continuationAttemptRef.current = null;
      setPendingContinuations((current) => ({
        ...current,
        [attempt.cardId]: {
          interactionId: attempt.interactionId,
          answerSummary: attempt.answerSummary,
        },
      }));
    },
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
  const [applyFeedback, setApplyFeedback] = useState<Record<string, string>>({});
  // Historical proposals are marked as already-seen so a refresh never re-opens their diff
  // preview (the storm the review reproduced). Only proposals that arrive *after* mount are
  // eligible for supersede handling and auto-preview.
  const seenProposals = useRef<Set<string>>(new Set(extractProposeToolIds(initialMessages)));
  const pendingAutoPreview = useRef<{
    id: string;
    mutations: GraphMutation[];
    summary: string;
    conflicts: string[];
  } | null>(null);
  const applyingRef = useRef<Set<string>>(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);

  const running = chat.status === 'submitted' || chat.status === 'streaming';

  const stateFor = useCallback(
    (cardId: string): InteractionUiState => interactionStates[cardId] ?? { status: 'pending' },
    [interactionStates],
  );

  // Persist settled card states per graph so a refresh keeps answered/skipped/superseded cards
  // archived instead of resurrecting them as pending interactive cards.
  useEffect(() => {
    saveInteractionStates(activeGraphId, interactionStates);
  }, [activeGraphId, interactionStates]);

  const refreshCards = useCallback(async (): Promise<InteractionCardView[]> => {
    if (activeGraphId === null) return [];
    try {
      const cards = await listInteractionCards({
        graphId: activeGraphId,
        scope: 'chat',
        status: 'all',
      });
      setRestoredCards(
        cards.filter((card) => card.status === 'pending' || card.status === 'submitting'),
      );
      setInteractionStates((current) => mergeRemoteInteractionStates(current, cards));
      return cards;
    } catch {
      return [];
    }
  }, [activeGraphId]);

  const handleCardActionError = useCallback(
    async (id: string, error: unknown): Promise<void> => {
      const code = requestFailureCode(error);
      if (code === 'interaction_not_pending' || code === 'interaction_already_settled') {
        // Another tab / earlier request already settled this card: refresh to its current
        // archived state instead of leaving a clickable pending card behind, keeping a gentle
        // "already handled" notice.
        const cards = await refreshCards();
        const remote = cards.find((card) => card.id === id);
        setInteractionStates((current) => ({
          ...current,
          [id]: {
            ...(current[id] ?? {}),
            ...(remote !== undefined
              ? interactionStateFromCard(remote)
              : { status: 'answered' as InteractionCardDisplayStatus }),
            error: '这张卡片已经处理过了，无需重复提交。',
          },
        }));
        return;
      }
      setInteractionStates((current) => ({
        ...current,
        [id]: { ...(current[id] ?? {}), status: 'pending', error: describeRespondError(error) },
      }));
    },
    [refreshCards],
  );

  // Restore pending cards + merge settled DB states on mount so a browser refresh keeps
  // archived cards archived and still shows unanswered questions (transcript cards are deduped).
  useEffect(() => {
    if (activeGraphId === null) {
      setRestoredCards([]);
      return;
    }
    void refreshCards();
  }, [activeGraphId, refreshCards]);

  const runContinuation = useCallback(
    (cardId: string, interactionId: string, answerSummary: string): void => {
      continuationAttemptRef.current = { cardId, interactionId, answerSummary };
      void chat.sendMessage({ text: answerSummary }, { body: { interactionId } }).then(
        () => {
          // `sendMessage` resolves even when the stream failed; the `onError` callback (which
          // runs first) records the failed continuation and clears the attempt ref.
          if (
            continuationAttemptRef.current !== null &&
            continuationAttemptRef.current.cardId === cardId
          ) {
            continuationAttemptRef.current = null;
          }
        },
        () => {
          const attempt = continuationAttemptRef.current;
          if (attempt !== null && attempt.cardId === cardId) {
            continuationAttemptRef.current = null;
            setPendingContinuations((current) => ({
              ...current,
              [cardId]: { interactionId, answerSummary },
            }));
          }
        },
      );
    },
    [chat],
  );

  const retryContinuation = useCallback(
    (cardId: string): void => {
      const pending = pendingContinuations[cardId];
      if (pending === undefined) return;
      setPendingContinuations((current) => {
        if (!(cardId in current)) return current;
        const next = { ...current };
        delete next[cardId];
        return next;
      });
      runContinuation(cardId, pending.interactionId, pending.answerSummary);
    },
    [pendingContinuations, runContinuation],
  );

  const focusComposer = useCallback((): void => {
    composerFormRef.current?.querySelector('textarea')?.focus();
  }, []);

  const respond = useCallback(
    (view: InteractionCardView, answer: InteractionAnswerV1): void => {
      const id = view.id;
      if (respondingRef.current.has(id)) return;
      respondingRef.current.add(id);
      setInteractionStates((current) => ({
        ...current,
        [id]: { ...(current[id] ?? {}), status: 'submitting', error: null },
      }));
      void (async () => {
        try {
          const result = await respondInteractionCard(id, { answer });
          const payload = result.card.card ?? view.card;
          const serverSummary =
            typeof result.card.answerSummary === 'string' ? result.card.answerSummary.trim() : '';
          const summary =
            serverSummary !== ''
              ? serverSummary
              : payload !== undefined
                ? summarizeInteractionAnswer(payload, answer)
                : '已提交';
          const settled: InteractionCardDisplayStatus =
            result.card.status === 'applied' ? 'applied' : 'answered';
          setInteractionStates((current) => ({
            ...current,
            [id]: { status: settled, response: answer, answerSummary: summary },
          }));
          setPendingContinuations((current) => {
            if (!(id in current)) return current;
            const next = { ...current };
            delete next[id];
            return next;
          });
          // Idempotent replay: the answer was already consumed, do not run the turn again.
          if (result.replayed !== true) {
            const interactionId =
              result.continuation?.kind === 'chat_resume' ? result.continuation.interactionId : id;
            runContinuation(id, interactionId, summary);
          }
        } catch (error: unknown) {
          await handleCardActionError(id, error);
        } finally {
          respondingRef.current.delete(id);
        }
      })();
    },
    [runContinuation, handleCardActionError],
  );

  const skip = useCallback(
    (view: InteractionCardView): void => {
      const id = view.id;
      if (respondingRef.current.has(id)) return;
      respondingRef.current.add(id);
      setInteractionStates((current) => ({
        ...current,
        [id]: { ...(current[id] ?? {}), status: 'submitting', error: null },
      }));
      void (async () => {
        try {
          const result = await respondInteractionCard(id, { skip: true });
          const serverSummary =
            typeof result.card.answerSummary === 'string' ? result.card.answerSummary.trim() : '';
          setInteractionStates((current) => ({
            ...current,
            [id]: {
              ...(current[id] ?? {}),
              status: 'skipped',
              answerSummary: serverSummary !== '' ? serverSummary : '已跳过',
              error: null,
            },
          }));
          setComposerHint('已跳过，可继续输入你的想法');
          focusComposer();
        } catch (error: unknown) {
          await handleCardActionError(id, error);
        } finally {
          respondingRef.current.delete(id);
        }
      })();
    },
    [handleCardActionError, focusComposer],
  );

  const interaction = useMemo<InteractionController>(
    () => ({
      stateFor,
      respond,
      skip,
      continuationFor: (cardId: string) => pendingContinuations[cardId] ?? null,
      continueCard: retryContinuation,
    }),
    [stateFor, respond, skip, pendingContinuations, retryContinuation],
  );

  const transcriptCardIds = useMemo(() => collectInteractionCardIds(chat.messages), [chat.messages]);

  /** Optimistically flip every local pending card to `superseded` before a free-text send. */
  const supersedePendingCards = useCallback((): void => {
    const pendingIds = new Set<string>();
    for (const part of extractInteractionCardParts(chat.messages, activeGraphId)) {
      pendingIds.add(part.cardId);
    }
    for (const card of restoredCards) pendingIds.add(card.id);
    if (pendingIds.size === 0) return;
    setInteractionStates((current) => {
      let changed = false;
      const next = { ...current };
      for (const id of pendingIds) {
        const state = current[id];
        if (state === undefined || state.status === 'pending') {
          next[id] = { ...(state ?? {}), status: 'superseded' };
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [chat.messages, activeGraphId, restoredCards]);

  useEffect(() => {
    saveSession(activeGraphId, chat.messages);
  }, [activeGraphId, chat.messages]);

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
    setComposerHint(null);
    // Free-text interrupt: optimistically retire local pending cards (the server also
    // supersedes on a request without interactionId); they show as 「已由新消息替代」.
    supersedePendingCards();
    void chat.sendMessage({ text });
  }, [chat, input, running, supersedePendingCards]);

  const applyProposal = useCallback(
    async (part: AnyPart, output: ProposeOutput) => {
      const id = part.toolCallId;
      if (!hasToolCallId(id) || output.mutations === undefined || output.baseRevision === undefined) {
        return;
      }
      if (!isProposalActionable(props.proposalStatus, id)) return;
      // Synchronous guard: two rapid clicks in one tick both pass a state check, but not a ref.
      if (applyingRef.current.has(id)) return;
      applyingRef.current.add(id);
      try {
        const result: ApplyProposalResult = await props.onApplyProposal(
          id,
          output.mutations,
          output.baseRevision,
        );
        if (result.ok) {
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
    (proposalId: string, mutations: GraphMutation[], summary: string, conflicts?: string[]) => {
      props.onPreviewProposal(proposalId, mutations, summary, conflicts);
      // On a phone the panel is a bottom sheet over the canvas; collapse it so the operator
      // sees the diff preview and the highlighted cards it just opened.
      if (typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches) {
        props.onClose();
      }
    },
    [props],
  );

  /*
   * A fresh, valid proposal supersedes any older pending proposal in both surfaces, then
   * auto-opens its diff preview unless an unrelated preview is already open. Historical
   * proposals (present at mount) are already in `seenProposals`, so a refresh never replays
   * them or resurrects their buttons.
   */
  useEffect(() => {
    const arrivedIds: string[] = [];
    const arrivedSet = new Set<string>();
    const freshById = new Map<
      string,
      { output: ProposeOutput; mutations: GraphMutation[] }
    >();
    for (const message of chat.messages) {
      const parts = message.parts as unknown as AnyPart[];
      for (const part of parts) {
        if (part.type !== 'tool-propose_workflow_changes' || part.state !== 'output-available') {
          continue;
        }
        const id = part.toolCallId;
        if (!hasToolCallId(id)) continue;
        const alreadySeen = seenProposals.current.has(id);
        if (!alreadySeen) seenProposals.current.add(id);
        const output = toProposeOutput(part.output);
        const mutations = output?.mutations;
        // Only valid, renderable/applicable proposals participate in ordering; a failed
        // proposal after a valid one must not become the "latest" and supersede it.
        if (output === null || output.ok !== true || mutations === undefined) continue;
        if (!arrivedSet.has(id)) {
          arrivedSet.add(id);
          arrivedIds.push(id);
        }
        if (alreadySeen) continue;
        freshById.set(id, { output, mutations });
      }
    }
    const latestArrivedId = arrivedIds[arrivedIds.length - 1];
    if (freshById.size > 0 && latestArrivedId !== undefined) {
      // Supersede direction follows transcript order (generation order), not the order the
      // parallel tool calls finish in. If an older call completes after a newer one, the
      // newer proposal stays the latest and the late older one is the one superseded.
      const superseded = arrivedIds.filter((id) => id !== latestArrivedId);
      props.onProposalArrived(latestArrivedId, superseded);
      const newestFresh = freshById.get(latestArrivedId);
      if (newestFresh !== undefined) {
        pendingAutoPreview.current = {
          id: latestArrivedId,
          mutations: newestFresh.mutations,
          summary: newestFresh.output.summary ?? 'Agent 建议的修改',
          conflicts: newestFresh.output.conflicts ?? [],
        };
      }
    }
    const candidate = pendingAutoPreview.current;
    if (candidate === null) return;
    if (!isProposalActionable(props.proposalStatus, candidate.id)) {
      pendingAutoPreview.current = null;
      return;
    }
    if (props.busyCanvas) return;
    const openPreviewId = props.openPreviewProposalId ?? null;
    if (props.hasOpenPreview) {
      if (openPreviewId === candidate.id) {
        pendingAutoPreview.current = null;
        return;
      }
      // A hand-opened (non-proposal) preview must not be replaced; wait until it closes.
      if (openPreviewId === null) return;
      // An older proposal that is still actionable is waiting for the shell to supersede it
      // (e.g. while its apply is still in flight); do not replace its preview early.
      if (isProposalActionable(props.proposalStatus, openPreviewId)) return;
    }
    pendingAutoPreview.current = null;
    previewProposal(candidate.id, candidate.mutations, candidate.summary, candidate.conflicts);
  }, [
    chat.messages,
    props.busyCanvas,
    props.hasOpenPreview,
    props.openPreviewProposalId,
    props.proposalStatus,
    props.onProposalArrived,
    previewProposal,
  ]);

  const newConversation = useCallback(async () => {
    // Stop any in-flight turn first: clearing the message list mid-stream leaves the run's
    // chunks writing into a transcript that no longer holds their call, which is how the
    // unfinished-tool-part wedge started.
    await chat.stop();
    chat.setMessages([]);
    saveSession(activeGraphId, []);
    seenProposals.current = new Set();
    pendingAutoPreview.current = null;
    props.onResetProposals();
    setApplyFeedback({});
    setInput('');
    setRestoredCards([]);
    setInteractionStates({});
    setPendingContinuations({});
    setComposerHint(null);
    respondingRef.current = new Set();
    continuationAttemptRef.current = null;
    saveInteractionStates(activeGraphId, {});
    void chat.clearError();
  }, [activeGraphId, chat, props.onResetProposals]);

  if (!props.open) {
    return <WorkflowAgentTriggerSurface running={running} hasOpenPreview={props.hasOpenPreview} suppressed={props.suppressed} onOpen={props.onOpen} portalTarget={props.triggerPortalTarget} />;
  }

  const errorText = readableError(chat.error);
  const pendingContinuationIds = Object.keys(pendingContinuations);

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
          <span className="font-body-sm text-body-sm leading-snug text-warning-ink">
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
            graphId={activeGraphId}
            interaction={interaction}
            proposalStatus={props.proposalStatus}
            applyFeedback={applyFeedback}
            chatRunning={running}
            busyCanvas={props.busyCanvas}
            onPreview={previewProposal}
            onApply={applyProposal}
          />
        ))}

        {restoredCards
          .filter((card) => !transcriptCardIds.has(card.id))
          .map((card) => {
            const state = stateFor(card.id);
            const continuation = pendingContinuations[card.id];
            return (
              <div key={`restored-${card.id}`} className="space-y-1.5">
                <InteractionCard
                  card={applyInteractionState(card, state)}
                  status={state.status}
                  response={state.response}
                  answerSummary={state.answerSummary}
                  error={state.error}
                  busy={state.status === 'submitting'}
                  onRespond={(answer) => respond(card, answer)}
                  onSkip={() => skip(card)}
                />
                {continuation === undefined ? null : (
                  <ContinuationRetryRow
                    answerSummary={continuation.answerSummary}
                    onContinue={() => retryContinuation(card.id)}
                  />
                )}
              </div>
            );
          })}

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
              onClick={() => {
                // If the last failure was a chat continuation, retry it with its interactionId
                // instead of a bare regenerate (which would lose the idempotent resume link).
                const continuationId = pendingContinuationIds[0];
                if (continuationId !== undefined) retryContinuation(continuationId);
                else void chat.regenerate();
              }}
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

      {composerHint === null ? null : (
        <p role="status" className="px-3 pb-1 pt-1 font-body-sm text-body-sm text-text-secondary">
          {composerHint}
        </p>
      )}

      <form
        ref={composerFormRef}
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

/** Shown under an archived card when its post-answer chat resume failed; retries with the
 * same `interactionId` so the server does not consume the answer twice. */
function ContinuationRetryRow(props: { answerSummary: string; onContinue(): void }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-surface-sunken px-space-md py-1.5">
      <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
        续跑没有完成，点击继续重试：{props.answerSummary}
      </span>
      <button
        type="button"
        onClick={props.onContinue}
        className="h-6 shrink-0 rounded-lg bg-accent-solid px-2.5 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover"
      >
        继续
      </button>
    </div>
  );
}

function MessageBubble(props: {
  message: UIMessage;
  graphId: string | null;
  interaction: InteractionController;
  proposalStatus: ProposalStatusMap;
  applyFeedback: Record<string, string>;
  chatRunning: boolean;
  busyCanvas: boolean;
  onPreview(
    proposalId: string,
    mutations: GraphMutation[],
    summary: string,
    conflicts?: string[],
  ): void;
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
                key={hasToolCallId(part.toolCallId) ? part.toolCallId : `${String(index)}-${part.type}`}
                part={part}
                graphId={props.graphId}
                interaction={props.interaction}
                proposalStatus={props.proposalStatus}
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
  graphId: string | null;
  interaction: InteractionController;
  proposalStatus: ProposalStatusMap;
  applyFeedback: Record<string, string>;
  chatRunning: boolean;
  busyCanvas: boolean;
  onPreview(
    proposalId: string,
    mutations: GraphMutation[],
    summary: string,
    conflicts?: string[],
  ): void;
  onApply(part: AnyPart, output: ProposeOutput): Promise<void>;
}) {
  const { part } = props;

  if (part.type === 'text') {
    return (
      <div className="agent-md text-text-primary">
        <MarkdownProse content={part.text ?? ''} density="drawer" />
      </div>
    );
  }

  if (part.type === 'reasoning') {
    return <ReasoningBlock text={part.text ?? ''} />;
  }

  if (part.type === INTERACTION_CARD_TOOL_TYPE) {
    const output = toInteractionCardOutput(part.output);
    const view = output === null ? null : interactionCardViewFromOutput(output, props.graphId);
    if (view === null) {
      // Weak-model downgrade or a still-streaming tool call: nothing renderable as a card.
      return null;
    }
    const state = props.interaction.stateFor(view.id);
    const continuation = props.interaction.continuationFor(view.id);
    return (
      <div className="space-y-1.5">
        <InteractionCard
          card={applyInteractionState(view, state)}
          status={state.status}
          response={state.response}
          answerSummary={state.answerSummary}
          error={state.error}
          busy={state.status === 'submitting'}
          onRespond={(answer) => props.interaction.respond(view, answer)}
          onSkip={() => props.interaction.skip(view)}
        />
        {continuation === null ? null : (
          <ContinuationRetryRow
            answerSummary={continuation.answerSummary}
            onContinue={() => props.interaction.continueCard(view.id)}
          />
        )}
      </div>
    );
  }

  if (part.type.startsWith('tool-')) {
    return (
      <ToolCard
        name={part.type.slice('tool-'.length)}
        part={part}
        proposalStatus={props.proposalStatus}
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
  proposalStatus: ProposalStatusMap;
  applyFeedback: Record<string, string>;
  chatRunning: boolean;
  busyCanvas: boolean;
  onPreview(
    proposalId: string,
    mutations: GraphMutation[],
    summary: string,
    conflicts?: string[],
  ): void;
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
        proposalStatus={
          hasToolCallId(part.toolCallId) ? props.proposalStatus[part.toolCallId] : undefined
        }
        feedback={hasToolCallId(part.toolCallId) ? props.applyFeedback[part.toolCallId] : undefined}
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
  proposalStatus?: ProposalStatus;
  feedback?: string;
  busyCanvas: boolean;
  onPreview(
    proposalId: string,
    mutations: GraphMutation[],
    summary: string,
    conflicts?: string[],
  ): void;
  onApply(part: AnyPart, output: ProposeOutput): Promise<void>;
}) {
  const { output, status, part } = props;
  const failed = status === 'error' || (output !== null && output.ok === false);
  const running = status === 'running';
  const aborted = status === 'aborted';
  const settledStatus = props.proposalStatus;
  const actionable = settledStatus === undefined;
  const proposalId = hasToolCallId(part.toolCallId) ? part.toolCallId : undefined;
  const canPreview = output?.mutations !== undefined && proposalId !== undefined;
  const canApply =
    output !== null &&
    output.mutations !== undefined &&
    output.baseRevision !== undefined &&
    proposalId !== undefined;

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
        {settledStatus === undefined ? null : (
          <span
            data-proposal-status={settledStatus}
            className={`shrink-0 rounded px-1.5 py-0.5 font-label-sm text-label-sm ${
              settledStatus === 'applied'
                ? 'bg-success/15 text-success'
                : 'bg-surface-sunken text-text-muted'
            }`}
          >
            {PROPOSAL_STATUS_LABEL[settledStatus]}
          </span>
        )}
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
                <p className="font-label-sm text-label-sm text-warning-ink">注意：会影响范围外的节点</p>
                {conflicts.slice(0, 3).map((conflict) => (
                  <p key={conflict} className="font-body-sm text-body-sm leading-snug text-warning-ink">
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

        {status === 'ok' && !failed && actionable ? (
          <div className="flex items-center gap-1.5 pt-0.5">
            <button
              type="button"
              disabled={props.busyCanvas || !canPreview}
              onClick={() =>
                canPreview && output?.mutations !== undefined && proposalId !== undefined
                  ? props.onPreview(
                      proposalId,
                      output.mutations,
                      output.summary ?? 'Agent 建议的修改',
                      output.conflicts ?? [],
                    )
                  : undefined
              }
              className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
            >
              预览差异
            </button>
            <button
              type="button"
              disabled={props.busyCanvas || !canApply}
              onClick={() => (canApply && output !== null ? void props.onApply(part, output) : undefined)}
              className="h-7 rounded-lg bg-accent-solid px-2.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              直接应用到画布
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function CountChip(props: { tone: 'added' | 'modified' | 'removed'; text: string }) {
  const tone =
    props.tone === 'added' ? 'text-success' : props.tone === 'removed' ? 'text-danger' : 'text-warning-ink';
  return (
    <span className={`rounded bg-surface px-1.5 py-0.5 font-label-sm text-label-sm ${tone}`}>
      {props.text}
    </span>
  );
}
