import { useCallback, useEffect, useRef, useState } from 'react';
import type { AiEditBadge, BuildJobUiStatus } from '@secondloop/ui-canvas';
import {
  listActiveStepEditTasks,
  stopStepEditTask,
} from './useStepEditTaskStream.js';
import type { StepEditTaskSummary } from './useStepEditTaskStream.js';

/**
 * Canvas-side projection of the single-step AI edit tasks (Issue #82 WP2B / 2A).
 *
 * `GET /step-edit-tasks?graphId=` is the single source of truth: it is what restores the badge
 * and the mini capsule after a refresh, without the drawer open. The pure helpers below fold a
 * task list into (a) the per-node badge map and (b) the one capsule to show; the hook polls the
 * list so a task that starts or ends elsewhere still shows up here.
 *
 * Honesty rules: there is no percentage and no ETA. The capsule's clock is the time elapsed
 * since the shell first observed the task, ticked locally — never a fabricated server number.
 */

/** The task statuses that carry an on-canvas badge. Settled/abandoned states do not. */
const BADGE_STATUSES = new Set([
  'queued',
  'running',
  'paused_repair',
  'stopping',
  'ready',
  'stopped',
  'failed',
]);

/**
 * Fold one task into a badge, or `null` when it should not draw one.
 *
 * - queued / running(round≤1) / stopping → blue「AI 修改中」
 * - running(round>1) / paused_repair    → amber「修复中 · 第 N 轮」
 * - ready                              → highlighted「修改待确认」
 * - stopped / failed                   → gentle「修改未完成」
 */
export function badgeForTask(task: StepEditTaskSummary): AiEditBadge | null {
  if (!BADGE_STATUSES.has(task.status)) return null;
  const round = typeof task.round === 'number' ? task.round : 1;
  if (task.status === 'ready') {
    return { state: 'ready', round, taskId: task.id };
  }
  if (task.status === 'stopped' || task.status === 'failed') {
    return { state: 'incomplete', round, taskId: task.id };
  }
  if (task.status === 'paused_repair' || (task.status === 'running' && round > 1)) {
    return { state: 'repairing', round: Math.max(round, 1), taskId: task.id };
  }
  return { state: 'editing', round: Math.max(round, 1), taskId: task.id };
}

/** One badge per step node. A step can only ever have one active task (the DB enforces it). */
export function badgesFromTasks(
  tasks: readonly StepEditTaskSummary[],
): Record<string, AiEditBadge> {
  const map: Record<string, AiEditBadge> = {};
  for (const task of tasks) {
    const badge = badgeForTask(task);
    if (badge !== null) map[task.nodeId] = badge;
  }
  return map;
}

/** The task the mini capsule follows: the most recently updated one that is genuinely running. */
export function capsuleTaskFrom(tasks: readonly StepEditTaskSummary[]): StepEditTaskSummary | null {
  let best: StepEditTaskSummary | null = null;
  for (const task of tasks) {
    if (task.status !== 'queued' && task.status !== 'running' && task.status !== 'stopping' && task.status !== 'paused_repair') {
      continue;
    }
    if (best === null || task.updatedAt > best.updatedAt) best = task;
  }
  return best;
}

/** A few words for the capsule's single line, e.g. `修改中` / `第 2 轮修复中`. */
export function capsuleStageLabel(task: StepEditTaskSummary): string {
  const round = Math.max(task.round, 1);
  switch (task.status) {
    case 'queued':
      return '排队中';
    case 'stopping':
      return '正在停止';
    case 'paused_repair':
      return `修复暂停 · 第 ${String(round)} 轮`;
    case 'running':
      return round > 1 ? `第 ${String(round)} 轮修复中` : 'AI 正在修改';
    default:
      return 'AI 修改中';
  }
}

/** Map a task status onto the shared capsule's coarse status vocabulary. */
export function capsuleStatus(task: StepEditTaskSummary): BuildJobUiStatus {
  if (task.status === 'paused_repair') return 'paused';
  if (task.status === 'stopping') return 'stopped';
  if (task.status === 'running' && task.round > 1) return 'repairing';
  return 'running';
}

export interface StepEditTasksController {
  tasks: StepEditTaskSummary[];
  /** When this shell first observed each task; seeds the capsule's local elapsed clock. */
  firstSeen: ReadonlyMap<string, number>;
  refresh(): Promise<void>;
  stop(taskId: string): Promise<void>;
}

/**
 * Poll the active task list for the current graph.
 *
 * `enabled` is false on a blank workspace or a read-only historical snapshot, where the entries
 * are hidden anyway. Polling (rather than only refreshing on drawer events) is what lets a
 * background task — started, left running, drawer closed — still show its badge and capsule.
 */
export function useStepEditTasks(graphId: string | null, enabled: boolean): StepEditTasksController {
  const [tasks, setTasks] = useState<StepEditTaskSummary[]>([]);
  const firstSeenRef = useRef<Map<string, number>>(new Map());

  const refresh = useCallback(async () => {
    if (graphId === null || !enabled) return;
    try {
      const list = await listActiveStepEditTasks(graphId);
      const now = Date.now();
      const map = firstSeenRef.current;
      for (const task of list) if (!map.has(task.id)) map.set(task.id, now);
      const alive = new Set(list.map((task) => task.id));
      for (const id of [...map.keys()]) if (!alive.has(id)) map.delete(id);
      setTasks(list);
    } catch {
      // Badges are best-effort; a transient read failure must not break the canvas.
    }
  }, [graphId, enabled]);

  const stop = useCallback(async (taskId: string) => {
    try {
      await stopStepEditTask(taskId);
    } catch {
      // The capsule's stop is best-effort too; the next poll reflects the true state.
    }
    await refresh();
  }, [refresh]);

  useEffect(() => {
    if (graphId === null || !enabled) {
      setTasks([]);
      return;
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [graphId, enabled, refresh]);

  return { tasks, firstSeen: firstSeenRef.current, refresh, stop };
}
