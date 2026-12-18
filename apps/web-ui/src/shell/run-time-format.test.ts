import { describe, expect, it } from 'vitest';
import { formatRunTime } from './run-time-format.js';

/**
 * The three buckets the history list depends on.
 *
 * `now` is fixed so the today/yesterday boundary is deterministic; a test that read the wall
 * clock would drift into the "昨天" bucket as soon as it ran across midnight.
 */
describe('formatRunTime', () => {
  const now = new Date(2026, 2, 15, 12, 0, 0); // 2026-03-15 12:00 local

  it('labels a same-day time as 今天 with a 24-hour clock', () => {
    const iso = new Date(2026, 2, 15, 9, 5, 0).toISOString();
    expect(formatRunTime(iso, now)).toBe('今天 09:05');
  });

  it('labels the previous calendar day as 昨天', () => {
    const iso = new Date(2026, 2, 14, 23, 30, 0).toISOString();
    expect(formatRunTime(iso, now)).toBe('昨天 23:30');
  });

  it('falls back to an absolute date for anything older', () => {
    const iso = new Date(2026, 2, 10, 8, 0, 0).toISOString();
    expect(formatRunTime(iso, now)).toBe('2026-03-10 08:00');
  });

  it('treats midnight earlier today as 今天, not 昨天', () => {
    const iso = new Date(2026, 2, 15, 0, 0, 0).toISOString();
    expect(formatRunTime(iso, now)).toBe('今天 00:00');
  });

  it('returns a dash for an unparseable timestamp', () => {
    expect(formatRunTime('not-a-date', now)).toBe('—');
  });
});
