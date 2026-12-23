import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  FieldChange,
  GraphMutation,
  StepEditStreamEvent,
  TypeDiagnostic,
} from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import { mutateWorkbench, operatorToken, parseFailure } from '../api.js';
import { initStepEditView, projectStepEditEvent } from './step-edit-types.js';
import type { StepEditView } from './step-edit-types.js';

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
}

/** The full task detail, used to restore a preview after a refresh. */
export interface StepEditTaskDetail extends StepEditTaskSummary {
  lastValidDraft: GraphMutation[] | null;
  prevDraftSummary: unknown;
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
  apply(): Promise<boolean>;
  /** Reload any active task for this (graph, node) and reattach the stream. Returns found. */
  resume(): Promise<boolean>;
  clearConflict(): void;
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
): Promise<StepEditTaskSummary[]> {
  return requestJson<StepEditTaskSummary[]>(
    basePath,
    token,
    `/step-edit-tasks?graphId=${encodeURIComponent(graphId)}`,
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

  const lastSeqRef = useRef(0);
  const baseRevisionRef = useRef(0);
  const onTaskStateChangeRef = useRef(options.onTaskStateChange);
  useEffect(() => {
    onTaskStateChangeRef.current = options.onTaskStateChange;
  }, [options.onTaskStateChange]);
  const notifyTaskStateChange = useCallback(() => {
    onTaskStateChangeRef.current?.();
  }, []);

  const seed = useMemo(
    () => initStepEditView(graphId, nodeId, ''),
    [graphId, nodeId],
  );
  const baseView = useMemo(
    () => events.reduce(projectStepEditEvent, seed),
    [events, seed],
  );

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
  }, [baseView.status, baseView.mutations, baseView.scriptsPatches, preview.loaded, graphId]);

  const resetPreview = useCallback(() => {
    setPreview({ fieldChanges: [], diagnostics: [], modelNotices: [], loaded: false });
  }, []);

  const start = useCallback(
    async (
      instruction: string,
      baseRevision: number,
      options?: { syncDownstream?: boolean; autoApply?: boolean },
    ) => {
      setBusy(true);
      setActionError(null);
      setConflict(false);
      resetPreview();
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
    [graphId, nodeId, basePath, token, resetPreview, notifyTaskStateChange],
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
    [taskId, basePath, token, resetPreview, notifyTaskStateChange],
  );

  const retry = useCallback(
    async (instruction?: string) => {
      if (taskId === null) return;
      setBusy(true);
      setActionError(null);
      setConflict(false);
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
    [taskId, basePath, token, resetPreview, notifyTaskStateChange],
  );

  const discard = useCallback(async () => {
    if (taskId === null) {
      setTaskId(null);
      setEvents([]);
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
      notifyTaskStateChange();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }, [taskId, basePath, token, notifyTaskStateChange]);

  const apply = useCallback(
    async (): Promise<boolean> => {
      if (taskId === null) return false;
      const mutations = baseView.mutations;
      const scriptsPatches = baseView.scriptsPatches;
      setBusy(true);
      setActionError(null);
      setConflict(false);
      try {
        await mutateWorkbench({
          mutations,
          baseRevision: baseRevisionRef.current,
          graphId,
          dryRun: false,
          origin: 'agent',
          label: 'AI 修改步骤',
          ...(scriptsPatches.length === 0 ? {} : { scriptsPatches }),
        });
        // Release the active slot so a refresh cannot resurrect the applied preview.
        await requestVoid(
          basePath,
          token,
          `/step-edit-tasks/${encodeURIComponent(taskId)}/finalize`,
          'POST',
          { outcome: 'applied' },
        ).catch(() => undefined);
        setTaskId(null);
        setEvents([]);
        notifyTaskStateChange();
        return true;
      } catch (error) {
        if (isRevisionConflict(error)) setConflict(true);
        else setActionError(errorMessage(error));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [taskId, baseView.mutations, baseView.scriptsPatches, graphId, basePath, token, notifyTaskStateChange],
  );

  const resume = useCallback(async (): Promise<boolean> => {
    setBusy(true);
    setActionError(null);
    try {
      const tasks = await listActiveStepEditTasks(graphId, basePath, token);
      const task = tasks.find((entry) => entry.nodeId === nodeId);
      if (task === undefined) return false;
      baseRevisionRef.current = task.baseRevision;
      setInstructionText(task.instruction);
      resetPreview();
      setTaskId(task.id);
      return true;
    } catch (error) {
      setActionError(errorMessage(error));
      return false;
    } finally {
      setBusy(false);
    }
  }, [graphId, nodeId, basePath, token, resetPreview]);

  const clearConflict = useCallback(() => setConflict(false), []);

  const view = useMemo<StepEditView>(
    () => ({
      ...baseView,
      taskId,
      instruction: instructionText,
      fieldChanges: preview.fieldChanges,
      diagnostics: preview.diagnostics,
      modelNotices: [...new Set([...baseView.modelNotices, ...preview.modelNotices])],
    }),
    [baseView, taskId, instructionText, preview],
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
    resume,
    clearConflict,
  };
}
