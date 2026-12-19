import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ERR_REPEAT_LIMIT,
  DEFAULT_NO_PROGRESS_LIMIT,
  DEFAULT_SCROLL_NO_PROGRESS_LIMIT,
  ProgressTracker,
  isScrollToolName,
  normalizeErrorFingerprint,
  resolveProgressLimits,
} from './step-progress.js';

/** The pointer that a single record result tripped (or not). */
function tripOf(outcome: { tripped: boolean; kind?: string }): string {
  return outcome.tripped ? (outcome.kind ?? 'unknown') : 'none';
}

describe('resolveProgressLimits', () => {
  it('uses the product-owner defaults when the env is empty', () => {
    expect(resolveProgressLimits({})).toEqual({
      errRepeat: DEFAULT_ERR_REPEAT_LIMIT,
      noProgress: DEFAULT_NO_PROGRESS_LIMIT,
      scrollNoProgress: DEFAULT_SCROLL_NO_PROGRESS_LIMIT,
    });
    // The product-owner thresholds pinned by the issue.
    expect(DEFAULT_ERR_REPEAT_LIMIT).toBe(5);
    expect(DEFAULT_NO_PROGRESS_LIMIT).toBe(6);
    expect(DEFAULT_SCROLL_NO_PROGRESS_LIMIT).toBe(8);
  });

  it('honours each env override and ignores a non-positive value', () => {
    const limits = resolveProgressLimits({
      SECONDLOOP_STEP_ERR_REPEAT_LIMIT: '3',
      SECONDLOOP_STEP_NO_PROGRESS_LIMIT: '4',
      SECONDLOOP_STEP_NO_PROGRESS_LIMIT_SCROLL: '9',
    });
    expect(limits).toEqual({ errRepeat: 3, noProgress: 4, scrollNoProgress: 9 });

    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_ERR_REPEAT_LIMIT: '0' }).errRepeat,
    ).toBe(DEFAULT_ERR_REPEAT_LIMIT);
    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_NO_PROGRESS_LIMIT: 'nope' }).noProgress,
    ).toBe(DEFAULT_NO_PROGRESS_LIMIT);
  });
});

describe('normalizeErrorFingerprint', () => {
  it('collapses timestamps, uuids, numbers and temp paths to one fingerprint', () => {
    const a = normalizeErrorFingerprint(
      'Timeout at 2025-01-02T03:04:05.678Z for request a1b2c3d4-1111-2222-3333-444455556666 in /tmp/skill-9f8e/x.log',
    );
    const b = normalizeErrorFingerprint(
      'Timeout at 2026-09-09T09:09:09.000Z for request ffffffff-0000-1111-2222-333344445555 in /tmp/skill-1a2b/y.log',
    );
    expect(a).toBe(b);
    expect(a).toContain('<ts>');
    expect(a).toContain('<uuid>');
    expect(a).toContain('<tmp>');
  });

  it('keeps genuinely different errors distinct', () => {
    expect(normalizeErrorFingerprint('cannot read /workspace/input/a.json')).not.toBe(
      normalizeErrorFingerprint('cannot write /workspace/output/b.json'),
    );
  });
});

describe('isScrollToolName', () => {
  it('matches a bare and MCP-qualified scroll name only', () => {
    expect(isScrollToolName('browser_scroll')).toBe(true);
    expect(isScrollToolName('mcp__browser__browser_scroll')).toBe(true);
    expect(isScrollToolName('browser_snapshot')).toBe(false);
    expect(isScrollToolName('read_file')).toBe(false);
  });
});

describe('ProgressTracker error streak', () => {
  it('trips on the 5th consecutive identical error and resets on a different one', () => {
    const tracker = new ProgressTracker();
    for (let i = 1; i <= 4; i += 1) {
      expect(tripOf(tracker.record({ toolName: 'read_file', isError: true, errorText: 'boom 2025-01-01T00:00:00Z' }))).toBe('none');
    }
    // A different error resets the streak.
    expect(tripOf(tracker.record({ toolName: 'read_file', isError: true, errorText: 'different failure' }))).toBe('none');
    // Two more identical to the new error... only at 5 again does it trip.
    for (let i = 0; i < 3; i += 1) {
      expect(tripOf(tracker.record({ toolName: 'read_file', isError: true, errorText: 'different failure' }))).toBe('none');
    }
    expect(tripOf(tracker.record({ toolName: 'read_file', isError: true, errorText: 'different failure' }))).toBe('error');
  });

  it('matches the same error despite a changing timestamp', () => {
    const tracker = new ProgressTracker();
    const results: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      results.push(
        tripOf(
          tracker.record({
            toolName: 'read_file',
            isError: true,
            errorText: `cannot read x at 2025-01-01T00:00:0${String(i)}Z`,
          }),
        ),
      );
    }
    expect(results).toEqual(['none', 'none', 'none', 'none', 'error']);
  });
});

describe('ProgressTracker result-state streaks', () => {
  it('trips a non-scroll tool after 6 identical results', () => {
    const tracker = new ProgressTracker();
    const results: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      results.push(tripOf(tracker.record({ toolName: 'browser_snapshot', isError: false, fingerprint: 'same' })));
    }
    expect(results).toEqual(['none', 'none', 'none', 'none', 'none', 'no_progress']);
  });

  it('uses the relaxed scroll ceiling: 7 identical scrolls do not trip, the 8th does', () => {
    const tracker = new ProgressTracker();
    const results: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      results.push(tripOf(tracker.record({ toolName: 'browser_scroll', isError: false, fingerprint: 'same' })));
    }
    expect(results).toEqual(['none', 'none', 'none', 'none', 'none', 'none', 'none']);
    expect(tripOf(tracker.record({ toolName: 'browser_scroll', isError: false, fingerprint: 'same' }))).toBe('no_progress');
  });

  it('never trips a legitimate long scroll that keeps producing new results (20 and 50 calls)', () => {
    for (const total of [20, 50]) {
      const tracker = new ProgressTracker();
      let tripped = false;
      for (let i = 0; i < total; i += 1) {
        // Each scroll advanced the viewport / loaded more rows -> a different fingerprint.
        const outcome = tracker.record({
          toolName: 'browser_scroll',
          isError: false,
          fingerprint: `scrollY:${String(i * 800)};scrollHeight:${String(4000 + i * 800)}`,
        });
        if (outcome.tripped) tripped = true;
      }
      expect(tripped).toBe(false);
    }
  });

  it('resets the progress streak when the result fingerprint changes', () => {
    const tracker = new ProgressTracker();
    for (let i = 0; i < 5; i += 1) {
      expect(tripOf(tracker.record({ toolName: 'browser_snapshot', isError: false, fingerprint: 'A' }))).toBe('none');
    }
    // A change resets, so the next identical run starts from 1 again.
    expect(tripOf(tracker.record({ toolName: 'browser_snapshot', isError: false, fingerprint: 'B' }))).toBe('none');
    for (let i = 0; i < 4; i += 1) {
      expect(tripOf(tracker.record({ toolName: 'browser_snapshot', isError: false, fingerprint: 'B' }))).toBe('none');
    }
    expect(tripOf(tracker.record({ toolName: 'browser_snapshot', isError: false, fingerprint: 'B' }))).toBe('no_progress');
  });

  it('treats an undefined fingerprint as progress and does not accumulate', () => {
    const tracker = new ProgressTracker();
    for (let i = 0; i < 10; i += 1) {
      expect(tripOf(tracker.record({ toolName: 'generate_image', isError: false }))).toBe('none');
    }
  });

  it('clears the error streak when a success intervenes', () => {
    const tracker = new ProgressTracker();
    for (let i = 0; i < 4; i += 1) {
      tracker.record({ toolName: 'read_file', isError: true, errorText: 'boom' });
    }
    tracker.record({ toolName: 'read_file', isError: false, fingerprint: 'ok' });
    // The error count restarted, so four more identical errors still do not trip.
    for (let i = 0; i < 4; i += 1) {
      expect(tripOf(tracker.record({ toolName: 'read_file', isError: true, errorText: 'boom' }))).toBe('none');
    }
    expect(tripOf(tracker.record({ toolName: 'read_file', isError: true, errorText: 'boom' }))).toBe('error');
  });

  it('reset() clears both streaks', () => {
    const tracker = new ProgressTracker();
    for (let i = 0; i < 5; i += 1) tracker.record({ toolName: 'read_file', isError: true, errorText: 'boom' });
    tracker.reset();
    for (let i = 0; i < 4; i += 1) {
      expect(tripOf(tracker.record({ toolName: 'read_file', isError: true, errorText: 'boom' }))).toBe('none');
    }
  });
});
