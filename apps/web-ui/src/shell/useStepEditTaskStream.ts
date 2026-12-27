import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  FieldChange,
  GraphMutation,
  InteractionAnswerV1,
  InteractionCardView,
  SkillVariantApplySummary,
  StepEditStreamEvent,
  TypeDiagnostic,
} from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import { getSkillEvolutionState, mutateWorkbench, operatorToken, parseFailure } from '../api.js';
import { initStepEditView, projectStepEditEvent } from './step-edit-types.js';
import type {
  StepEditAppliedFixResult,
  StepEditUiStatus,
  StepEditView,
} from './step-edit-types.js';
import type { InteractionCardDisplayStatus } from './interaction-cards/types.js';
import {
  listInteractionCards,
  respondInteractionCard,
  restorePreviousSkill,
} from './interaction-cards/api.js';

/**
 * The step-edit task stream (Issue #82 WP2A).
 *
 * One hook owns the whole client side of a single-step AI edit: the SSE subscription with
 * `afterSeq` resume (an EventSource retries the *original* URL and would replay from seq 0, so
 * the error path reconnects by hand with the highest applied seq and every frame is deduped),
 * the pure event projection ({@link projectStepEditEvent}), and the API calls that start / stop
 * / continue / retry / discard / apply a task. The drawer renders `view` and calls the actions;
 * nothing here reaches into App globals, so WP2B can mount it anywhere.
 */

const DEFAULT_BASE_PATH = '/api';
const DEFAULT_RECONNECT_DELAY_MS = 1500;
const DEFAULT_MAX_EVENTS = 5000;

/** One active/recoverable task, as `GET /step-edit-tasks?graphId=` returns it. */
export interface StepEditTaskSummary {
  id: string;
  graphId: string;
  nodeId: string;
  status: string;
  round: number;
  baseRevision: number;
  instruction: string;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
  /** Issue #95: `manual` (default) or `failure_diagnosis` (from a failed run). */
  triggerKind?: string;
  /** Issue #95: the failed run a diagnosis started from. */
  sourceRunId?: string | null;
  /** Issue #95: the pending interaction card for an `awaiting_input` task, for refresh recovery. */
  interactionCardId?: string | null;
}

/** Issue #95 WP6 D1: server-persisted applied-fix summary for rebuilding the applied panel. */
export interface StepEditAppliedFixSnapshot {
  interactionCardId: string;
  revision?: number;
  proposalId?: string;
  runId?: string;
}

/** The full task detail, used to restore a preview after a refresh. */
export interface StepEditTaskDetail extends StepEditTaskSummary {
  lastValidDraft: GraphMutation[] | null;
  prevDraftSummary: unknown;
  /** Present when the task is applied and the applied proposal is still in effect. */
  appliedFix?: StepEditAppliedFixSnapshot | null;
}

/**
 * The outcome of an apply: `ok` is false when the draft write itself failed (nothing landed).
 * `needsFinalizeRetry` is true when the draft landed but the settlement (finalize) failed, so
 * the caller must keep the drawer open on the retry banner instead of closing it.
 */
export interface StepEditApplyResult {
  ok: boolean;
  /** Issue #146: the linkage summary when this apply promoted a new active baseline. */
  applySummary?: SkillVariantApplySummary;
  /** The draft landed but `finalize` failed; show the retry banner, do not close. */
  needsFinalizeRetry?: boolean;
}

/**
 * The surface the drawer consumes. `view` is the pure projection; the actions are already
 * token-aware and relative-URL based, so a caller never builds a request itself.
 */
export interface StepEditController {
  view: StepEditView;
  connected: boolean;
  streamError: string | null;
  lastSeq: number;
  /** A create/stop/continue/preview/apply request is in flight. */
  busy: boolean;
  actionError: string | null;
  /** The last apply was refused with a 409 revision conflict — never overwrite the canvas. */
  conflict: boolean;
  start(
    instruction: string,
    baseRevision: number,
    options?: { syncDownstream?: boolean; autoApply?: boolean },
  ): Promise<void>;
  stop(): Promise<void>;
  continueWith(instruction: string): Promise<void>;
  retry(instruction?: string): Promise<void>;
  discard(): Promise<void>;
  /** `true` when the batch landed on the canvas (caller then closes / highlights). The CAS base
   * is always the revision the proposal was generated from (the task's `baseRevision`), never a
   * revision the caller observed later — a newer revision would silently overwrite edits made
   * to the canvas after the AI started. */
  apply(): Promise<StepEditApplyResult>;
  /** Issue #147 A4: a settlement (finalize) failure after a successful draft apply. */
  finalizeError: string | null;
  /** Issue #147 A4: retry the settlement of the task whose draft is already applied. */
  retryFinalize(): Promise<void>;
  /** Reload any active task for this (graph, node) and reattach the stream. Returns found. */
  resume(): Promise<boolean>;
  clearConflict(): void;
  /** Issue #95: a card respond/skip request is in flight. */
  interactionBusy: boolean;
  /** Issue #95: 「恢复上一版」 is in flight. */
  restoring: boolean;
  /** Issue #95: human-readable restore error (never raw JSON/stack). */
  restoreError: string | null;
  /**
   * Issue #95: submit a card answer. Returns the applied fix result when the card was a
   * `skill_diff_confirm` applied via `apply_and_rerun` / `apply_only`; `null` otherwise.
   */
  respondInteraction(cardId: string, answer: InteractionAnswerV1): Promise<StepEditAppliedFixResult | null>;
  /** Issue #95: skip a card (unified 跳过 entry). */
  skipInteraction(cardId: string): Promise<void>;
  /** Issue #95: 「恢复上一版」 — restore the node to before this fix. Returns success. */
  restorePrevious(): Promise<boolean>;
}

export interface UseStepEditTaskStreamOptions {
  graphId: string;
  nodeId: string;
  /** Operator token; defaults to the one the control plane injected into the page. */
  token?: string;
  basePath?: string;
  reconnectDelayMs?: number;
  maxEvents?: number;
  /**
   * Called the moment the persisted task state may have changed — after a successful
   * start/stop/continue/retry/finalize and on every stream status transition — so the canvas
   * badge and mini capsule can refresh immediately instead of waiting for the 3s poll.
   */
  onTaskStateChange?: () => void;
  /**
   * Issue #120 §2 (product revision 3): before the preview dry-run leaves, let the shell flush
   * any in-flight layout debounce and snapshot the canvas for the preview hold. Returning a
   * number updates the task's base revision so the preview/apply use the converged revision.
   */
  onBeforePreview?: () => Promise<number | undefined> | number | undefined;
  /**
   * Issue #120 §2: whether the drawer currently holds a pending preview. While held the shell
   * keeps layout changes in memory and never writes positions.
   */
  onLayoutHoldChange?: (held: boolean) => void;
}

function authHeaders(json: boolean, token: string): HeadersInit {
  return {
    ...(json ? { 'content-type': 'application/json' } : {}),
    ...(token.length === 0 ? {} : { authorization: `Bearer ${token}` }),
  };
}

async function requestJson<T>(
  basePath: string,
  token: string,
  path: string,
  method: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${basePath}${path}`, {
    method,
    headers: authHeaders(body !== undefined, token),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await parseFailure(response);
  return (await response.json()) as T;
}

async function requestVoid(
  basePath: string,
  token: string,
  path: string,
  method: string,
  body?: unknown,
): Promise<void> {
  const response = await fetch(`${basePath}${path}`, {
    method,
    headers: authHeaders(body !== undefined, token),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await parseFailure(response);
}

export interface CreateStepEditTaskParams {
  graphId: string;
  nodeId: string;
  instruction: string;
  baseRevision: number;
  /** Issue #83 1B: edit the current step + its downstream subtree (server-computed). */
  syncDownstream?: boolean;
  /** Issue #83 1B: apply the validated batch automatically (single undo) instead of previewing. */
  autoApply?: boolean;
}

export function createStepEditTask(
  params: CreateStepEditTaskParams,
  basePath = DEFAULT_BASE_PATH,
  token = operatorToken(),
): Promise<{ taskId: string }> {
  return requestJson<{ taskId: string }>(basePath, token, '/step-edit-tasks', 'POST', params);
}

export function listActiveStepEditTasks(
  graphId: string,
  basePath = DEFAULT_BASE_PATH,
  token = operatorToken(),
  options?: { includeApplied?: boolean },
): Promise<StepEditTaskSummary[]> {
  const suffix = options?.includeApplied === true ? '&includeApplied=1' : '';
  return requestJson<StepEditTaskSummary[]>(
    basePath,
    token,
    `/step-edit-tasks?graphId=${encodeURIComponent(graphId)}${suffix}`,
    'GET',
  );
}

/**
 * Issue #95: fetch one task's detail. Only the detail endpoint carries `interactionCardId`
 * (the list summary does not), so a refresh can recover an `awaiting_input` card even when the
 * SSE replay was truncated and no `interaction_requested` event was seen.
 */
export function getStepEditTask(
  taskId: string,
  basePath = DEFAULT_BASE_PATH,
  token = operatorToken(),
): Promise<StepEditTaskDetail> {
  return requestJson<StepEditTaskDetail>(
    basePath,
    token,
    `/step-edit-tasks/${encodeURIComponent(taskId)}`,
    'GET',
  );
}

/** Stop a task from outside the drawer (the canvas mini capsule's own stop button). */
export function stopStepEditTask(
  taskId: string,
  basePath = DEFAULT_BASE_PATH,
  token = operatorToken(),
): Promise<void> {
  return requestVoid(
    basePath,
    token,
    `/step-edit-tasks/${encodeURIComponent(taskId)}/stop`,
    'POST',
    {},
  );
}

function isStepEditStreamEvent(value: unknown): value is StepEditStreamEvent {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['kind'] === 'string' &&
    typeof candidate['seq'] === 'number' &&
    typeof candidate['ts'] === 'number' &&
    typeof candidate['taskId'] === 'string' &&
    typeof candidate['phase'] === 'string'
  );
}

/** A 409 revision conflict, however the control plane phrased the body. */
function isRevisionConflict(error: unknown): boolean {
  if (error instanceof ApiRequestError) {
    if (error.status === 409) return true;
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'revision_conflict') return true;
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 409;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Issue #95: map a resumed task status onto the drawer's UI status for refresh recovery. */
function mapResumedStatus(status: string | null): StepEditUiStatus {
  switch (status) {
    case 'awaiting_input':
      return 'awaiting_input';
    case 'ready':
      return 'ready';
    case 'running':
      return 'running';
    case 'failed':
      return 'failed';
    case 'stopped':
      return 'stopped';
    case 'paused_repair':
      return 'paused';
    default:
      return 'idle';
  }
}

export function useStepEditTaskStream(
  options: UseStepEditTaskStreamOptions,
): StepEditController {
  const { graphId, nodeId } = options;
  const basePath = options.basePath ?? DEFAULT_BASE_PATH;
  const reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  const token = options.token ?? operatorToken();

  const [events, setEvents] = useState<StepEditStreamEvent[]>([]);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [instructionText, setInstructionText] = useState('');
  const [connected, setConnected] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [lastSeq, setLastSeq] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [preview, setPreview] = useState<{
    fieldChanges: FieldChange[];
    diagnostics: TypeDiagnostic[];
    modelNotices: string[];
    loaded: boolean;
  }>({ fieldChanges: [], diagnostics: [], modelNotices: [], loaded: false });

  // Issue #95: interaction-card state (direction card direction, or the skill diff card) plus
  // the applied-fix outcome and restore lifecycle. The card object is fetched from the API (the
  // stream only carries its id), so a refresh (events replay + GET) restores it identically.
  const [interactionCard, setInteractionCard] = useState<InteractionCardView | null>(null);
  const [interactionCardStatus, setInteractionCardStatus] =
    useState<InteractionCardDisplayStatus>('pending');
  const [interactionError, setInteractionError] = useState<string | null>(null);
  const [appliedResult, setAppliedResult] = useState<StepEditAppliedFixResult | null>(null);
  const [interactionBusy, setInteractionBusy] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // Issue #147 A4: settlement (finalize) failure after the draft already landed. Keeping this
  // state alive lets the operator retry without losing the saved canvas change.
  const [finalizeError, setFinalizeError] = useState<string | null>(null);
  const [finalizeTaskId, setFinalizeTaskId] = useState<string | null>(null);
  // Issue #95: the status the GET task-detail reported on resume. It lets a refresh land on
  // `awaiting_input` before the SSE replays the interaction event (and is superseded once it does).
  const [resumedStatus, setResumedStatus] = useState<string | null>(null);
  /** Issue #95: task provenance (manual vs failure diagnosis) restored from the task summary. */
  const [taskMeta, setTaskMeta] = useState<{
    triggerKind: 'manual' | 'failure_diagnosis' | null;
    sourceRunId: string | null;
  }>({ triggerKind: null, sourceRunId: null });

  const lastSeqRef = useRef(0);
  const baseRevisionRef = useRef(0);
  const onTaskStateChangeRef = useRef(options.onTaskStateChange);
  useEffect(() => {
    onTaskStateChangeRef.current = options.onTaskStateChange;
  }, [options.onTaskStateChange]);
  const onBeforePreviewRef = useRef(options.onBeforePreview);
  useEffect(() => {
    onBeforePreviewRef.current = options.onBeforePreview;
  }, [options.onBeforePreview]);
  const onLayoutHoldChangeRef = useRef(options.onLayoutHoldChange);
  useEffect(() => {
    onLayoutHoldChangeRef.current = options.onLayoutHoldChange;
  }, [options.onLayoutHoldChange]);
  const notifyTaskStateChange = useCallback(() => {
    onTaskStateChangeRef.current?.();
  }, []);
  const holdActiveRef = useRef(false);
  const appliedRef = useRef(false);
  // Distinguishes "onBeforePreview was called" (App may be holding the canvas before
  // notifyLayoutHold(true) ran) so unmount during that await still releases the hold (P1-4).
  const previewHoldRequestedRef = useRef(false);
  const notifyLayoutHold = useCallback((held: boolean) => {
    if (!held) previewHoldRequestedRef.current = false;
    if (holdActiveRef.current === held) return;
    holdActiveRef.current = held;
    onLayoutHoldChangeRef.current?.(held);
  }, []);
  // Releasing on unmount without an apply restores the pre-preview canvas (cancel/close).
  // Covers both the normal case (hold active) and the await window where App already set its
  // hold but `notifyLayoutHold(true)` has not fired yet.
  useEffect(
    () => () => {
      if (appliedRef.current) return;
      if (holdActiveRef.current || previewHoldRequestedRef.current) {
        holdActiveRef.current = false;
        previewHoldRequestedRef.current = false;
        onLayoutHoldChangeRef.current?.(false);
      }
    },
    [],
  );

  const seed = useMemo(
    () => initStepEditView(graphId, nodeId, ''),
    [graphId, nodeId],
  );
  const baseView = useMemo(
    () => events.reduce(projectStepEditEvent, seed),
    [events, seed],
  );

  // Issue #95: the latest interaction card the server asked us to render (null once answered), so
  // the fetch effect knows exactly which card to pull. Scans backwards: a later `interaction_answered`
  // means the previous request settled and there is no live card until the next request.
  const requestedCard = useMemo<{ cardId: string; kind: string } | null>(() => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event === undefined) continue;
      if (event.kind === 'interaction_requested') {
        const payload = event.payload as { cardId?: string; kind?: string };
        if (typeof payload.cardId === 'string' && payload.cardId !== '') {
          return { cardId: payload.cardId, kind: payload.kind ?? '' };
        }
        return null;
      }
      if (event.kind === 'interaction_answered' || event.kind === 'settled') return null;
    }
    return null;
  }, [events]);

  // --- SSE: subscribe with resume, dedupe by seq -------------------------------------------
  useEffect(() => {
    if (taskId === null) {
      lastSeqRef.current = 0;
      setEvents([]);
      setLastSeq(0);
      setConnected(false);
      setStreamError(null);
      return;
    }

    // A new task is a new sequence space; keeping the old buffer would mix tasks.
    lastSeqRef.current = 0;
    setEvents([]);
    setLastSeq(0);

    let disposed = false;
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = (): void => {
      if (disposed) return;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const url =
        `${basePath}/step-edit-tasks/${encodeURIComponent(taskId)}/stream` +
        `?afterSeq=${String(lastSeqRef.current)}&token=${encodeURIComponent(token)}`;
      const stream = new EventSource(url);
      source = stream;

      stream.onopen = () => {
        if (disposed) return;
        setConnected(true);
        setStreamError(null);
      };

      stream.onmessage = (message: MessageEvent<string>) => {
        if (disposed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(message.data);
        } catch (parseError) {
          setStreamError(`接收到的修改事件无法解析：${errorMessage(parseError)}`);
          return;
        }
        if (!isStepEditStreamEvent(parsed)) {
          setStreamError('接收到的修改事件格式不符合 StepEditStreamEvent');
          return;
        }
        if (parsed.seq <= lastSeqRef.current) return;
        const event = parsed;
        lastSeqRef.current = event.seq;
        setLastSeq(event.seq);
        setEvents((current) => {
          const next = [...current, event];
          return next.length > maxEvents ? next.slice(next.length - maxEvents) : next;
        });
      };

      stream.onerror = () => {
        stream.close();
        if (source === stream) source = null;
        if (disposed) return;
        setConnected(false);
        setStreamError('修改事件流已断开，正在重连…');
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(connect, reconnectDelayMs);
      };
    };

    connect();

    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      source?.close();
    };
  }, [taskId, basePath, reconnectDelayMs, maxEvents, token]);

  // --- Preview: once a draft is ready, project it into field changes via a dry-run ---------
  useEffect(() => {
    if (baseView.status !== 'ready' || preview.loaded) return;
    const mutations = baseView.mutations;
    const scriptsPatches = baseView.scriptsPatches;
    if (mutations.length === 0 && scriptsPatches.length === 0) {
      setPreview({ fieldChanges: [], diagnostics: [], modelNotices: [], loaded: true });
      return;
    }
    let cancelled = false;
    setBusy(true);
    void (async () => {
      try {
        // Issue #120 product revision 3: converge the pending layout debounce before the
        // preview dry-run so a delayed PUT cannot race the preview/apply and cause a 409.
        previewHoldRequestedRef.current = true;
        const converged = await onBeforePreviewRef.current?.();
        if (cancelled) return;
        if (typeof converged === 'number' && Number.isFinite(converged)) {
          baseRevisionRef.current = converged;
        }
        notifyLayoutHold(true);
        const response = await mutateWorkbench({
          mutations,
          baseRevision: baseRevisionRef.current,
          graphId,
          dryRun: true,
          origin: 'agent',
          ...(scriptsPatches.length === 0 ? {} : { scriptsPatches }),
        });
        if (cancelled) return;
        setPreview({
          fieldChanges: response.fieldChanges ?? [],
          diagnostics: response.diagnostics ?? [],
          modelNotices: response.modelNotices ?? [],
          loaded: true,
        });
      } catch (error) {
        if (cancelled) return;
        notifyLayoutHold(false);
        // A 409 on the preview means the proposal was generated against a stale revision: the
        // canvas is now ahead. Surface it as the real conflict state (not just an action error)
        // so the recovery UI is reachable through the actual flow, never only a crafted prop.
        if (isRevisionConflict(error)) setConflict(true);
        else setActionError(errorMessage(error));
        setPreview({ fieldChanges: [], diagnostics: [], modelNotices: [], loaded: true });
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [baseView.status, baseView.mutations, baseView.scriptsPatches, preview.loaded, graphId, notifyLayoutHold]);

  const resetPreview = useCallback(() => {
    setPreview({ fieldChanges: [], diagnostics: [], modelNotices: [], loaded: false });
  }, []);
  const releaseLayoutHold = useCallback(() => {
    notifyLayoutHold(false);
  }, [notifyLayoutHold]);

  // Issue #95: clear the interaction-card lifecycle (new task / discard / fresh start).
  const resetInteraction = useCallback(() => {
    setInteractionCard(null);
    setInteractionCardStatus('pending');
    setInteractionError(null);
    setAppliedResult(null);
    setRestoreError(null);
    setResumedStatus(null);
    setTaskMeta({ triggerKind: null, sourceRunId: null });
  }, []);

  // Fetch the card a `interaction_requested` event named. The event carries only `cardId`, so a
  // refresh (events replay + GET) and a live turn take the identical path.
  useEffect(() => {
    if (taskId === null || requestedCard === null) return;
    if (interactionCard?.id === requestedCard.cardId) return;
    let cancelled = false;
    void (async () => {
      try {
        const cards = await listInteractionCards({ taskId, status: 'all' }, basePath, token);
        const found = cards.find((entry) => entry.id === requestedCard.cardId);
        if (cancelled || found === undefined) return;
        setInteractionCard(found);
        setInteractionCardStatus(found.status as InteractionCardDisplayStatus);
      } catch {
        // A failed GET must not blank the drawer; the operator can still retry the task.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [taskId, requestedCard, interactionCard?.id, basePath, token]);

  // Once the SSE has replayed any event, its projection is authoritative and the resume-time
  // status hint is no longer needed.
  useEffect(() => {
    if (events.length > 0) setResumedStatus(null);
  }, [events.length]);

  const start = useCallback(
    async (
      instruction: string,
      baseRevision: number,
      options?: { syncDownstream?: boolean; autoApply?: boolean },
    ) => {
      setBusy(true);
      setActionError(null);
      setConflict(false);
      appliedRef.current = false;
      setFinalizeError(null);
      setFinalizeTaskId(null);
      releaseLayoutHold();
      resetPreview();
      resetInteraction();
      setInstructionText(instruction);
      baseRevisionRef.current = baseRevision;
      try {
        const { taskId: created } = await createStepEditTask(
          {
            graphId,
            nodeId,
            instruction,
            baseRevision,
            ...(options?.syncDownstream === undefined
              ? {}
              : { syncDownstream: options.syncDownstream }),
            ...(options?.autoApply === undefined ? {} : { autoApply: options.autoApply }),
          },
          basePath,
          token,
        );
        setTaskId(created);
        notifyTaskStateChange();
      } catch (error) {
        setActionError(errorMessage(error));
      } finally {
        setBusy(false);
      }
    },
    [graphId, nodeId, basePath, token, resetPreview, resetInteraction, notifyTaskStateChange, releaseLayoutHold],
  );

  const stop = useCallback(async () => {
    if (taskId === null) return;
    setBusy(true);
    setActionError(null);
    try {
      await requestVoid(
        basePath,
        token,
        `/step-edit-tasks/${encodeURIComponent(taskId)}/stop`,
        'POST',
        {},
      );
      notifyTaskStateChange();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }, [taskId, basePath, token, notifyTaskStateChange]);

  const continueWith = useCallback(
    async (instruction: string) => {
      if (taskId === null) return;
      setBusy(true);
      setActionError(null);
      setConflict(false);
      appliedRef.current = false;
      releaseLayoutHold();
      resetPreview();
      // An empty instruction means "resume the paused task without a new directive"; keep the
      // preserved instruction visible instead of blanking it while the resume runs.
      setInstructionText((prev) => (instruction.trim() === '' ? prev : instruction));
      try {
        await requestVoid(
          basePath,
          token,
          `/step-edit-tasks/${encodeURIComponent(taskId)}/continue`,
          'POST',
          { instruction },
        );
        notifyTaskStateChange();
      } catch (error) {
        setActionError(errorMessage(error));
      } finally {
        setBusy(false);
      }
    },
    [taskId, basePath, token, resetPreview, notifyTaskStateChange, releaseLayoutHold],
  );

  const retry = useCallback(
    async (instruction?: string) => {
      if (taskId === null) return;
      setBusy(true);
      setActionError(null);
      setConflict(false);
      appliedRef.current = false;
      releaseLayoutHold();
      resetPreview();
      if (instruction !== undefined) setInstructionText(instruction);
      try {
        await requestVoid(
          basePath,
          token,
          `/step-edit-tasks/${encodeURIComponent(taskId)}/retry`,
          'POST',
          instruction === undefined ? {} : { instruction },
        );
        notifyTaskStateChange();
      } catch (error) {
        setActionError(errorMessage(error));
      } finally {
        setBusy(false);
      }
    },
    [taskId, basePath, token, resetPreview, notifyTaskStateChange, releaseLayoutHold],
  );

  const discard = useCallback(async () => {
    setFinalizeError(null);
    setFinalizeTaskId(null);
    if (taskId === null) {
      setTaskId(null);
      setEvents([]);
      appliedRef.current = false;
      releaseLayoutHold();
      resetInteraction();
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      await requestVoid(
        basePath,
        token,
        `/step-edit-tasks/${encodeURIComponent(taskId)}/finalize`,
        'POST',
        { outcome: 'discard' },
      );
      setTaskId(null);
      setEvents([]);
      appliedRef.current = false;
      releaseLayoutHold();
      resetInteraction();
      notifyTaskStateChange();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }, [taskId, basePath, token, notifyTaskStateChange, resetInteraction, releaseLayoutHold]);

  const apply = useCallback(
    async (): Promise<StepEditApplyResult> => {
      if (taskId === null) return { ok: false };
      const mutations = baseView.mutations;
      const scriptsPatches = baseView.scriptsPatches;
      setBusy(true);
      setActionError(null);
      setConflict(false);
      setFinalizeError(null);
      setFinalizeTaskId(null);
      try {
        // Issue #153: forward this AI change's summary (or the operator's original instruction)
        // so the manual 「应用本次修改」 path records a real `skill_versions.summary`.
        // `instructionText` is the drawer's live input; `baseView.instruction` starts from an
        // empty seed and only echoes events, so it is empty for a fresh manual instruction.
        const changeSummary =
          baseView.summary.trim() !== '' ? baseView.summary.trim() : instructionText.trim();
        const response = (await mutateWorkbench({
          mutations,
          baseRevision: baseRevisionRef.current,
          graphId,
          dryRun: false,
          origin: 'agent',
          label: 'AI 修改步骤',
          ...(changeSummary === '' ? {} : { changeSummary }),
          ...(scriptsPatches.length === 0 ? {} : { scriptsPatches }),
        })) as { applySummary?: SkillVariantApplySummary };
        const applySummary = response.applySummary;
        // The draft is durably applied now; from here a settlement failure must never be
        // swallowed, or the active slot stays held and a refresh resurrects the preview.
        appliedRef.current = true;
        try {
          await requestVoid(
            basePath,
            token,
            `/step-edit-tasks/${encodeURIComponent(taskId)}/finalize`,
            'POST',
            { outcome: 'applied' },
          );
        } catch (finalizeCause) {
          setFinalizeError(
            `修改已保存到画布，但结算任务失败：${errorMessage(finalizeCause)}。可点击「重试结算」重试，画布改动不会丢失。`,
          );
          setFinalizeTaskId(taskId);
          notifyTaskStateChange();
          return {
            ok: true,
            needsFinalizeRetry: true,
            ...(applySummary === undefined ? {} : { applySummary }),
          };
        }
        setTaskId(null);
        setEvents([]);
        setFinalizeTaskId(null);
        notifyTaskStateChange();
        return { ok: true, ...(applySummary === undefined ? {} : { applySummary }) };
      } catch (error) {
        appliedRef.current = false;
        if (isRevisionConflict(error)) {
          setConflict(true);
          releaseLayoutHold();
        } else setActionError(errorMessage(error));
        return { ok: false };
      } finally {
        setBusy(false);
      }
    },
    [taskId, baseView.mutations, baseView.scriptsPatches, baseView.summary, instructionText, graphId, basePath, token, notifyTaskStateChange, releaseLayoutHold],
  );

  /** Issue #147 A4: retry settling a task whose draft is already applied. */
  const retryFinalize = useCallback(async (): Promise<void> => {
    const id = finalizeTaskId;
    if (id === null) return;
    setBusy(true);
    setFinalizeError(null);
    try {
      await requestVoid(
        basePath,
        token,
        `/step-edit-tasks/${encodeURIComponent(id)}/finalize`,
        'POST',
        { outcome: 'applied' },
      );
      setFinalizeTaskId(null);
      setTaskId(null);
      setEvents([]);
      appliedRef.current = true;
      notifyTaskStateChange();
    } catch (error) {
      setFinalizeError(
        `重试结算仍然失败：${errorMessage(error)}。可再次点击「重试结算」，画布改动不会丢失。`,
      );
    } finally {
      setBusy(false);
    }
  }, [finalizeTaskId, basePath, token, notifyTaskStateChange]);

  const resume = useCallback(async (): Promise<boolean> => {
    setBusy(true);
    setActionError(null);
    appliedRef.current = false;
    releaseLayoutHold();
    try {
      // Issue #95 WP6 D1: include recently applied tasks so a remounted drawer can rebuild the
      // applied panel from persisted GET data instead of relying on volatile local hook state.
      const tasks = await listActiveStepEditTasks(graphId, basePath, token, {
        includeApplied: true,
      });
      const forNode = tasks.filter((entry) => entry.nodeId === nodeId);
      const task =
        forNode.find((entry) => entry.status !== 'applied') ??
        forNode.find((entry) => entry.status === 'applied');
      if (task === undefined) return false;

      if (task.status === 'applied') {
        const detail = await getStepEditTask(task.id, basePath, token).catch(() => null);
        const appliedFix = detail?.appliedFix ?? null;
        if (appliedFix === null) return false;
        // The restore endpoint always rolls back the node's latest applied proposal. Only
        // rebuild the applied panel when that proposal is still the one this fix produced.
        if (appliedFix.proposalId !== undefined) {
          const evolution = await getSkillEvolutionState(graphId).catch(() => null);
          const applied = evolution?.nodes[nodeId]?.applied;
          if (applied === undefined || applied.proposalId !== appliedFix.proposalId) return false;
        }
        const cards = await listInteractionCards(
          { taskId: task.id, status: 'all' },
          basePath,
          token,
        ).catch(() => []);
        const card =
          cards.find((entry) => entry.id === appliedFix.interactionCardId) ??
          cards.find(
            (entry) => entry.kind === 'skill_diff_confirm' && entry.status === 'applied',
          ) ??
          null;
        if (card === null) return false;
        const revision = appliedFix.revision ?? task.baseRevision;
        baseRevisionRef.current = revision;
        setInstructionText(task.instruction);
        resetPreview();
        resetInteraction();
        setTaskId(task.id);
        setResumedStatus('applied');
        setTaskMeta({
          triggerKind:
            task.triggerKind === 'failure_diagnosis'
              ? 'failure_diagnosis'
              : task.triggerKind === 'manual'
                ? 'manual'
                : null,
          sourceRunId: task.sourceRunId ?? null,
        });
        setInteractionCard(card);
        setInteractionCardStatus('applied');
        setAppliedResult({
          revision,
          ...(appliedFix.proposalId === undefined ? {} : { proposalId: appliedFix.proposalId }),
          ...(appliedFix.runId === undefined ? {} : { runId: appliedFix.runId }),
        });
        return true;
      }

      baseRevisionRef.current = task.baseRevision;
      setInstructionText(task.instruction);
      resetPreview();
      resetInteraction();
      setTaskId(task.id);
      setResumedStatus(task.status);
      setTaskMeta({
        triggerKind:
          task.triggerKind === 'failure_diagnosis'
            ? 'failure_diagnosis'
            : task.triggerKind === 'manual'
              ? 'manual'
              : null,
        sourceRunId: task.sourceRunId ?? null,
      });
      // Issue #95: recover a pending card from the task detail's `interactionCardId` as a
      // fallback when SSE replay did not carry the `interaction_requested` event.
      if (task.status === 'awaiting_input' || task.status === 'ready') {
        let cardId: string | null = task.interactionCardId ?? null;
        if (cardId === null || cardId === '') {
          const detail = await getStepEditTask(task.id, basePath, token).catch(() => null);
          cardId = detail?.interactionCardId ?? null;
        }
        if (cardId !== null && cardId !== '') {
          const cards = await listInteractionCards(
            { taskId: task.id, status: 'all' },
            basePath,
            token,
          ).catch(() => []);
          const found =
            cards.find((entry) => entry.id === cardId) ??
            cards.find((entry) => entry.status === 'pending' || entry.status === 'submitting') ??
            null;
          if (found !== null) {
            setInteractionCard(found);
            setInteractionCardStatus(found.status as InteractionCardDisplayStatus);
          }
        }
      }
      return true;
    } catch (error) {
      setActionError(errorMessage(error));
      return false;
    } finally {
      setBusy(false);
    }
  }, [graphId, nodeId, basePath, token, resetPreview, resetInteraction, releaseLayoutHold]);

  const clearConflict = useCallback(() => setConflict(false), []);

  /** Issue #95: a human sentence for a card action failure — never raw JSON/stack. */
  const humanize = useCallback((error: unknown): string => {
    if (error instanceof ApiRequestError) return error.message;
    if (error instanceof Error && error.message.trim() !== '') return error.message;
    return '提交失败，请稍后重试';
  }, []);

  const respondInteraction = useCallback(
    async (
      cardId: string,
      answer: InteractionAnswerV1,
    ): Promise<StepEditAppliedFixResult | null> => {
      setInteractionBusy(true);
      setInteractionError(null);
      setRestoreError(null);
      try {
        const response = await respondInteractionCard(cardId, { answer }, basePath, token);
        setInteractionCard(response.card);
        setInteractionCardStatus(response.card.status as InteractionCardDisplayStatus);
        // Issue #147 P1-4: forward the #146 applySummary the backend now returns for B2 apply
        // (apply_only / apply_and_rerun) so the drawer can pop the linkage toast.
        const result: StepEditAppliedFixResult | null =
          response.card.status === 'applied' ? (response.result ?? null) : null;
        if (result !== null) {
          setAppliedResult(result);
          // WP6 D2: subsequent 「恢复上一版」 must CAS against the freshly applied revision, not
          // the pre-fix baseRevision the task was generated from.
          if (typeof result.revision === 'number' && result.revision > 0) {
            baseRevisionRef.current = result.revision;
          }
        }
        notifyTaskStateChange();
        return result;
      } catch (error) {
        // A gate failure (422) / revision conflict (409) / invalid answer (400) is recoverable:
        // show a calm human sentence and keep the card interactive for a retry.
        setInteractionError(humanize(error));
        setInteractionCardStatus('pending');
        return null;
      } finally {
        setInteractionBusy(false);
      }
    },
    [basePath, token, notifyTaskStateChange, humanize],
  );

  const skipInteraction = useCallback(
    async (cardId: string): Promise<void> => {
      setInteractionBusy(true);
      setInteractionError(null);
      try {
        const response = await respondInteractionCard(cardId, { skip: true }, basePath, token);
        setInteractionCard(response.card);
        setInteractionCardStatus(response.card.status as InteractionCardDisplayStatus);
        notifyTaskStateChange();
      } catch (error) {
        setInteractionError(humanize(error));
        setInteractionCardStatus('pending');
      } finally {
        setInteractionBusy(false);
      }
    },
    [basePath, token, notifyTaskStateChange, humanize],
  );

  const restorePrevious = useCallback(async (): Promise<boolean> => {
    setRestoring(true);
    setRestoreError(null);
    try {
      await restorePreviousSkill(
        {
          graphId,
          nodeId,
          ...(baseRevisionRef.current > 0 ? { baseRevision: baseRevisionRef.current } : {}),
        },
        basePath,
        token,
      );
      notifyTaskStateChange();
      return true;
    } catch (error) {
      setRestoreError(humanize(error));
      return false;
    } finally {
      setRestoring(false);
    }
  }, [graphId, nodeId, basePath, token, notifyTaskStateChange, humanize]);

  const view = useMemo<StepEditView>(
    () => ({
      ...baseView,
      // A finished apply wins; otherwise a replayed stream event wins; only when both are
      // silent (a fresh resume before SSE delivers) do we fall back to the GET task status.
      status:
        appliedResult !== null
          ? 'applied'
          : baseView.status !== 'idle'
            ? baseView.status
            : mapResumedStatus(resumedStatus),
      taskId,
      instruction: instructionText,
      fieldChanges: preview.fieldChanges,
      diagnostics: preview.diagnostics,
      modelNotices: [...new Set([...baseView.modelNotices, ...preview.modelNotices])],
      triggerKind: taskMeta.triggerKind,
      sourceRunId: taskMeta.sourceRunId,
      interactionCard,
      interactionCardStatus,
      interactionError,
      appliedResult,
      finalizeError,
    }),
    [
      baseView,
      taskId,
      instructionText,
      preview,
      resumedStatus,
      taskMeta,
      interactionCard,
      interactionCardStatus,
      interactionError,
      appliedResult,
      finalizeError,
    ],
  );

  // Every stream transition (running / repairing / ready / stopped / failed / paused) is a
  // persisted task-state change too; refresh the canvas projection right away rather than
  // letting the badge or capsule linger until the next 3s poll.
  const statusSignature = `${view.status}:${view.phase}:${String(view.round)}`;
  const lastNotifiedStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastNotifiedStatusRef.current === statusSignature) return;
    lastNotifiedStatusRef.current = statusSignature;
    if (view.taskId === null || view.status === 'idle') return;
    notifyTaskStateChange();
  }, [statusSignature, view.taskId, view.status, notifyTaskStateChange]);

  return {
    view,
    connected,
    streamError,
    lastSeq,
    busy,
    actionError,
    conflict,
    start,
    stop,
    continueWith,
    retry,
    discard,
    apply,
    finalizeError,
    retryFinalize,
    resume,
    clearConflict,
    interactionBusy,
    restoring,
    restoreError,
    respondInteraction,
    skipInteraction,
    restorePrevious,
  };
}
