/**
 * How a run's start time reads in the history list and the run-data panel.
 *
 * The design wants "今天 / 昨天 / 更早" rather than a raw timestamp: an operator scrolling
 * back through runs thinks in "did this happen today", not in ISO strings. The clock is
 * still appended so two runs on the same day stay distinguishable, and the format is
 * `zh-CN`, 24-hour, because every other time in the app is.
 */

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * `今天 09:05` / `昨天 23:30` / `2026-03-10 08:00`.
 *
 * `now` is injectable so the boundary cases (today, yesterday, older) can be pinned in tests
 * without depending on the wall clock.
 */
export function formatRunTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';

  const clock = date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const today = startOfDay(now);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);

  if (date.getTime() >= today.getTime()) return `今天 ${clock}`;
  if (date.getTime() >= yesterday.getTime()) return `昨天 ${clock}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`;
}
