import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ERR_REPEAT_LIMIT,
  DEFAULT_NO_PROGRESS_LIMIT,
  DEFAULT_SCROLL_NO_PROGRESS_LIMIT,
  DEFAULT_STALL_WINDOW_MS,
  DEFAULT_STALL_WINDOW_STEPS,
  MIN_STALL_WINDOW_MS,
  MIN_STALL_WINDOW_STEPS,
  ProgressTracker,
  isMcpCallToolName,
  isMcpReadOnlyMetaToolName,
  isScrollToolName,
  normalizeErrorFingerprint,
  resolveProgressLimits,
  type ProgressLimits,
  type StepObservation,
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
      stallWindowSteps: DEFAULT_STALL_WINDOW_STEPS,
      stallWindowMs: DEFAULT_STALL_WINDOW_MS,
    });
    // The product-owner thresholds pinned by the issue.
    expect(DEFAULT_ERR_REPEAT_LIMIT).toBe(5);
    expect(DEFAULT_NO_PROGRESS_LIMIT).toBe(6);
    expect(DEFAULT_SCROLL_NO_PROGRESS_LIMIT).toBe(8);
    // The sliding window sits in the issue's 8–12 steps / 30–60s envelope.
    expect(DEFAULT_STALL_WINDOW_STEPS).toBeGreaterThanOrEqual(8);
    expect(DEFAULT_STALL_WINDOW_STEPS).toBeLessThanOrEqual(12);
    expect(DEFAULT_STALL_WINDOW_MS).toBeGreaterThanOrEqual(30_000);
    expect(DEFAULT_STALL_WINDOW_MS).toBeLessThanOrEqual(60_000);
  });

  it('honours each env override and ignores a non-positive value', () => {
    const limits = resolveProgressLimits({
      SECONDLOOP_STEP_ERR_REPEAT_LIMIT: '3',
      SECONDLOOP_STEP_NO_PROGRESS_LIMIT: '4',
      SECONDLOOP_STEP_NO_PROGRESS_LIMIT_SCROLL: '9',
      SECONDLOOP_STEP_STALL_WINDOW_STEPS: '12',
      SECONDLOOP_STEP_STALL_WINDOW_MS: '60000',
    });
    expect(limits).toEqual({
      errRepeat: 3,
      noProgress: 4,
      scrollNoProgress: 9,
      stallWindowSteps: 12,
      stallWindowMs: 60000,
    });

    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_ERR_REPEAT_LIMIT: '0' }).errRepeat,
    ).toBe(DEFAULT_ERR_REPEAT_LIMIT);
    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_NO_PROGRESS_LIMIT: 'nope' }).noProgress,
    ).toBe(DEFAULT_NO_PROGRESS_LIMIT);
    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_STALL_WINDOW_STEPS: '-1' }).stallWindowSteps,
    ).toBe(DEFAULT_STALL_WINDOW_STEPS);
    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_STALL_WINDOW_MS: '0' }).stallWindowMs,
    ).toBe(DEFAULT_STALL_WINDOW_MS);
    // P2#2: a non-integer value (silent parseInt suffix) is rejected outright.
    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_STALL_WINDOW_STEPS: '10abc' }).stallWindowSteps,
    ).toBe(DEFAULT_STALL_WINDOW_STEPS);
    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_STALL_WINDOW_MS: '2x' }).stallWindowMs,
    ).toBe(DEFAULT_STALL_WINDOW_MS);
  });

  it('clamps an out-of-range sliding window up to the safe floor (P2#2)', () => {
    // A 1-step / 1ms window would trip on the very first fruitless step; it must be raised.
    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_STALL_WINDOW_STEPS: '1' }).stallWindowSteps,
    ).toBe(MIN_STALL_WINDOW_STEPS);
    expect(
      resolveProgressLimits({ SECONDLOOP_STEP_STALL_WINDOW_MS: '1' }).stallWindowMs,
    ).toBe(MIN_STALL_WINDOW_MS);
    expect(MIN_STALL_WINDOW_STEPS).toBeGreaterThanOrEqual(2);
    expect(MIN_STALL_WINDOW_MS).toBeGreaterThanOrEqual(5_000);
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

  it('collapses a dynamic attribute selector difference to one fingerprint', () => {
    const a = normalizeErrorFingerprint('browser_click 失败：等待 10 秒未找到元素 [data-sl-ref="e1"]');
    const b = normalizeErrorFingerprint('browser_click 失败：等待 10 秒未找到元素 [data-sl-ref="e2"]');
    expect(a).toBe(b);
  });

  it('collapses class and id selector differences', () => {
    expect(
      normalizeErrorFingerprint('click failed: element .semi-icon-close not found'),
    ).toBe(normalizeErrorFingerprint('click failed: element .semi-icon-close-2 not found'));
    expect(normalizeErrorFingerprint('click failed: element #login-panel not found')).toBe(
      normalizeErrorFingerprint('click failed: element #other-panel not found'),
    );
  });

  it('normalises the Run #9 compound selector and a single class selector to the same key', () => {
    // Two different selectors the model guessed at on the same blocked page must accumulate,
    // not reset the error counter (this was the Run #9 miss).
    const a = normalizeErrorFingerprint(
      'page.click: selector [id^="login-full-panel"] [class*="close"] timed out after 10000ms',
    );
    const b = normalizeErrorFingerprint(
      'page.click: selector .semi-icon-close timed out after 10000ms',
    );
    expect(a).toBe(b);
  });

  it('keeps genuinely different error categories distinct after selector stripping', () => {
    expect(
      normalizeErrorFingerprint('等待 10 秒未找到元素 [data-sl-ref="e1"]'),
    ).not.toBe(normalizeErrorFingerprint('导航超时，页面无法加载 [data-sl-ref="e1"]'));
  });

  it('does not mistake a file extension for a selector', () => {
    expect(normalizeErrorFingerprint('cannot read /workspace/input/a.json')).not.toBe(
      normalizeErrorFingerprint('cannot read /workspace/input/b.txt'),
    );
  });

  it('normalizes Windows drive and backslash paths (Issue #182)', () => {
    expect(normalizeErrorFingerprint('cannot read C:\\Users\\dev\\a.json')).not.toContain(
      'C:\\Users',
    );
    expect(normalizeErrorFingerprint('at C:\\Users\\dev\\mcp-output\\x\\y.txt')).toBe(
      normalizeErrorFingerprint('at D:\\other\\mcp-output\\a\\b.txt'),
    );
  });

  it('normalizes forward-slash drive and extended-length Windows paths (Issue #182 R1)', () => {
    expect(normalizeErrorFingerprint('at C:/Users/dev/mcp-output/x/y.txt')).toBe(
      normalizeErrorFingerprint('at D:/other/mcp-output/a/b.txt'),
    );
    expect(normalizeErrorFingerprint('cannot read \\\\?\\C:\\Users\\x\\a.json')).not.toContain(
      'C:\\Users',
    );
  });

  it('scrubs extended, forward-slash and space-containing Windows paths (Issue #182 R2)', () => {
    const cases = [
      'cannot read \\\\?\\C:\\Users\\Alice Smith\\secret.txt',
      'cannot read //?/C:/Users/Alice Smith/secret.txt',
      'cannot read C:/Users/Alice Smith/file.txt',
      'cannot read "C:\\Users\\Alice Smith\\secret.txt"',
    ];
    for (const raw of cases) {
      const out = normalizeErrorFingerprint(raw);
      expect(out).not.toContain('Alice');
      expect(out).not.toContain('Smith');
      expect(out).not.toContain('secret.txt');
    }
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

/**
 * Sliding-window same-page stall detector (Issue #25 Cap3).
 *
 * The streak guards only fire on a run of *identical* results/errors. A model that circles a
 * single blocked page by alternating tools (wait → screenshot → click(selector A) →
 * click(selector B) → extract → …) changes every call, so those streaks never grow. The
 * window judges result-state progress instead: staying on the same URL/domain with no growth
 * in page content, scroll position or artifacts for W steps (or 30–60s wall clock) means the
 * same page is stuck, whichever tool names were used.
 */
describe('ProgressTracker sliding window (same-page stall)', () => {
  const WINDOW: ProgressLimits = {
    errRepeat: 5,
    noProgress: 6,
    scrollNoProgress: 8,
    stallWindowSteps: 10,
    stallWindowMs: 45_000,
  };

  it('trips within the window when tools alternate on a blocked page with no real progress', () => {
    const tracker = new ProgressTracker(WINDOW);
    const url = 'https://www.douyin.com/user/abc';
    const tools = ['browser_wait', 'browser_screenshot', 'browser_click', 'browser_extract'];
    let now = 1_000_000;
    let trippedAt = -1;
    for (let i = 0; i < 30; i += 1) {
      now += 200; // fast steps: only the step-count window can fire, not the wall clock
      const tool = tools[i % tools.length]!;
      const isError = tool === 'browser_click';
      const outcome = tracker.record({
        toolName: tool,
        isError,
        // Distinct fingerprints every step: the streak guards can never accumulate here, so
        // only the sliding window can catch the loop.
        ...(isError
          ? { errorText: `等待 10 秒未找到元素 [data-sl-ref="e${String(i)}"]` }
          : { fingerprint: `${tool}#${String(i)}` }),
        observation: {
          url,
          // The blocked page always shows the same handful of elements/entries.
          snapshotElementCount: 3,
          nowMs: now,
        },
      });
      if (trippedAt < 0 && outcome.tripped) {
        trippedAt = i + 1;
        expect(outcome.kind).toBe('same_page_stall');
      }
    }
    expect(trippedAt).toBeGreaterThan(0);
    // One step opens the window, then W no-progress steps trip it.
    expect(trippedAt).toBeLessThanOrEqual(WINDOW.stallWindowSteps + 1);
  });

  // P1#2 (a) 漏检: a page frozen on a login wall where the model alternates a snapshot (the
  // element count never changes) with a scroll (scrollY never moves). The old code reset the
  // OTHER dimension's baseline each time either one was seen, so the step counter never grew
  // and it never tripped. The high-water marks now advance per-dimension, so it must trip.
  it('trips on a blocked page that alternates snapshot (same element count) and scroll (same scrollY) (P1#2 漏检)', () => {
    const tracker = new ProgressTracker(WINDOW);
    const url = 'https://www.douyin.com/user/blocked';
    let now = 1_000_000;
    let trippedAt = -1;
    for (let i = 0; i < 40; i += 1) {
      now += 200;
      const isSnapshot = i % 2 === 0;
      const outcome = tracker.record({
        toolName: isSnapshot ? 'browser_snapshot' : 'browser_scroll',
        isError: false,
        // Distinct fingerprints every step: the streak guards can never accumulate here, so
        // only the sliding window can catch the loop.
        fingerprint: `${isSnapshot ? 'snap' : 'scroll'}#${String(i)}`,
        observation: isSnapshot
          ? { url, snapshotElementCount: 3, nowMs: now }
          : { url, scrollY: 0, scrollHeight: 800, contentChanged: false, visibleSummary: 'blocked', nowMs: now },
      });
      if (trippedAt < 0 && outcome.tripped) {
        trippedAt = i + 1;
        expect(outcome.kind).toBe('same_page_stall');
      }
    }
    expect(trippedAt).toBeGreaterThan(0);
    // Step 1 opens the window and step 2 seeds the scroll baseline, then W fruitless steps trip.
    expect(trippedAt).toBeLessThanOrEqual(WINDOW.stallWindowSteps + 2);
  });

  // P1#2 (b) 计数器拆分: a page with 120 interactive elements must not stop an extract that is
  // growing (25 → 35 → 45 → …). With a shared counter the extract could never exceed the
  // element count and would false-trip; with split counters it is clearly progress.
  it('never trips when extract entries grow while the snapshot element count is a large constant (split counters)', () => {
    const tracker = new ProgressTracker({ ...WINDOW, stallWindowSteps: 4 });
    const url = 'https://example.com/doc';
    let now = 1_000_000;
    let entries = 25;
    let tripped = false;
    for (let i = 0; i < 24; i += 1) {
      now += 1000;
      const isExtract = i % 2 === 1;
      if (isExtract) entries += 10;
      const outcome = tracker.record({
        toolName: isExtract ? 'browser_extract' : 'browser_snapshot',
        isError: false,
        fingerprint: `step#${String(i)}`,
        observation: isExtract
          ? { url, extractEntryCount: entries, nowMs: now }
          : { url, snapshotElementCount: 120, nowMs: now },
      });
      if (outcome.tripped) tripped = true;
    }
    expect(tripped).toBe(false);
  });

  // P1#2 (b) 误杀: a slow-reasoning model filling three same-page form fields (each turn ~20 s,
  // no URL change, fill produces no content/scroll signal) must not be killed the moment the
  // 45 s wall clock elapses. The time trigger now needs >= 5 no-progress steps.
  it('does not trip a slow model filling three same-page form fields (P1#2 误杀)', () => {
    const tracker = new ProgressTracker(WINDOW);
    const url = 'https://example.com/signup';
    let now = 1_000_000;
    tracker.record({
      toolName: 'browser_snapshot',
      isError: false,
      fingerprint: 'open',
      observation: { url, snapshotElementCount: 10, nowMs: now },
    });
    let tripped = false;
    for (let i = 0; i < 3; i += 1) {
      now += 20_000; // a slow model, ~20 s of thinking per field
      const outcome = tracker.record({
        toolName: 'browser_fill',
        isError: false,
        fingerprint: `fill#${String(i)}`,
        observation: { url, nowMs: now }, // fill reports the URL only, no content/scroll signal
      });
      if (outcome.tripped) tripped = true;
    }
    expect(tripped).toBe(false);
  });

  // P1#2 (b) 人工暂停: a 2-minute human login wait must not be charged to the stall window. The
  // harness calls reset() when the tool returns `resumed`; the control proves the wait would
  // otherwise trip by wall clock once enough fruitless steps have accumulated.
  it('a human-resume reset keeps the wait wall clock out of the stall window (P1#2 误杀)', () => {
    const build = (resetOnResume: boolean) => {
      const tracker = new ProgressTracker({ ...WINDOW, stallWindowSteps: 999 }); // only time can trip
      const url = 'https://example.com/blocked';
      let now = 1_000_000;
      tracker.record({
        toolName: 'browser_snapshot',
        isError: false,
        fingerprint: 'open',
        observation: { url, snapshotElementCount: 10, nowMs: now },
      });
      // Four fruitless re-snapshots accumulate steps up to the time floor.
      for (let i = 0; i < 4; i += 1) {
        now += 1000;
        tracker.record({
          toolName: 'browser_snapshot',
          isError: false,
          fingerprint: `pre#${String(i)}`,
          observation: { url, snapshotElementCount: 10, nowMs: now },
        });
      }
      // The human logs in for two minutes; the harness resets when the tool returns `resumed`.
      now += 120_000;
      if (resetOnResume) tracker.reset();
      // One more fruitless step after the resume.
      now += 1000;
      return tracker.record({
        toolName: 'browser_snapshot',
        isError: false,
        fingerprint: 'post',
        observation: { url, snapshotElementCount: 10, nowMs: now },
      });
    };
    expect(build(true).tripped).toBe(false);
    // Control: without the resume reset, the 2-minute wait plus the accumulated steps trips.
    expect(build(false).tripped).toBe(true);
  });

  it('never trips on normal continuous pagination that keeps producing new items (20 and 50)', () => {
    for (const total of [20, 50]) {
      const tracker = new ProgressTracker(WINDOW);
      let tripped = false;
      let now = 1_000_000;
      for (let i = 0; i < total; i += 1) {
        now += 1000;
        const outcome = tracker.record({
          toolName: 'browser_scroll',
          isError: false,
          fingerprint: `scroll#${String(i)}`,
          observation: {
            url: 'https://example.com/list',
            scrollY: i * 800,
            scrollHeight: 4000 + i * 800,
            contentChanged: true,
            visibleSummary: `item-${String(i)}`,
            nowMs: now,
          },
        });
        if (outcome.tripped) tripped = true;
      }
      expect(tripped).toBe(false);
    }
  });

  it('never trips a virtual list whose geometry is pinned but whose visible rows advance', () => {
    const tracker = new ProgressTracker(WINDOW);
    let tripped = false;
    let now = 1_000_000;
    for (let i = 0; i < 25; i += 1) {
      now += 500;
      const outcome = tracker.record({
        toolName: 'browser_scroll',
        isError: false,
        fingerprint: `vscroll#${String(i)}`,
        observation: {
          url: 'https://example.com/list',
          scrollY: 800, // pinned container: geometry never grows
          scrollHeight: 1200,
          contentChanged: true,
          visibleSummary: `virtual-row-${String(i)}`,
          nowMs: now,
        },
      });
      if (outcome.tripped) tripped = true;
    }
    expect(tripped).toBe(false);
  });

  it('trips on the wall-clock window when a few slow steps make no progress', () => {
    // Steps are far apart in time (< W steps), so only the wall clock can trip.
    const tracker = new ProgressTracker({ ...WINDOW, stallWindowSteps: 999 });
    const url = 'https://example.com/blocked';
    let now = 1_000_000;
    tracker.record({
      toolName: 'browser_wait',
      isError: false,
      fingerprint: 'open',
      observation: { url, nowMs: now },
    });
    let tripped = false;
    for (let i = 0; i < 6; i += 1) {
      now += WINDOW.stallWindowMs;
      const outcome = tracker.record({
        toolName: 'browser_wait',
        isError: false,
        fingerprint: `slow#${String(i)}`,
        observation: { url, nowMs: now },
      });
      if (outcome.tripped) {
        tripped = true;
        expect(outcome.kind).toBe('same_page_stall');
        break;
      }
    }
    expect(tripped).toBe(true);
  });

  it('resets the window when the URL/domain changes (a real navigation is progress)', () => {
    const tracker = new ProgressTracker({ ...WINDOW, stallWindowSteps: 4 });
    let now = 1_000_000;
    for (let i = 0; i < 3; i += 1) {
      now += 100;
      tracker.record({
        toolName: 'browser_wait',
        isError: false,
        fingerprint: `a${String(i)}`,
        observation: { url: 'https://a.example.com/x', nowMs: now },
      });
    }
    const nav = tracker.record({
      toolName: 'browser_goto',
      isError: false,
      fingerprint: 'nav',
      observation: { url: 'https://b.example.com/y', nowMs: now },
    });
    expect(nav.tripped).toBe(false);
    // After the navigation reset, three more no-progress steps still do not reach W.
    for (let i = 0; i < 3; i += 1) {
      now += 100;
      const outcome = tracker.record({
        toolName: 'browser_wait',
        isError: false,
        fingerprint: `b${String(i)}`,
        observation: { url: 'https://b.example.com/y', nowMs: now },
      });
      expect(outcome.tripped).toBe(false);
    }
  });

  it('treats a newly created artifact as progress and resets the window', () => {
    const tracker = new ProgressTracker({ ...WINDOW, stallWindowSteps: 4 });
    let now = 1_000_000;
    for (let i = 0; i < 3; i += 1) {
      now += 100;
      tracker.record({
        toolName: 'browser_wait',
        isError: false,
        fingerprint: `a${String(i)}`,
        observation: { url: 'https://a.example.com/x', nowMs: now },
      });
    }
    const write = tracker.record({
      toolName: 'write_file',
      isError: false,
      fingerprint: 'out',
      observation: { artifactCount: 1, nowMs: now },
    });
    expect(write.tripped).toBe(false);
    // The window timer restarted with the artifact, so three more steps stay under W.
    for (let i = 0; i < 3; i += 1) {
      now += 100;
      const outcome = tracker.record({
        toolName: 'browser_wait',
        isError: false,
        fingerprint: `b${String(i)}`,
        observation: { url: 'https://a.example.com/x', nowMs: now },
      });
      expect(outcome.tripped).toBe(false);
    }
  });

  it('reset() clears the sliding window so a resumed step starts fresh', () => {
    const tracker = new ProgressTracker({ ...WINDOW, stallWindowSteps: 4 });
    let now = 1_000_000;
    for (let i = 0; i < 3; i += 1) {
      now += 100;
      tracker.record({
        toolName: 'browser_wait',
        isError: false,
        fingerprint: `a${String(i)}`,
        observation: { url: 'https://a.example.com/x', nowMs: now },
      });
    }
    tracker.reset();
    for (let i = 0; i < 3; i += 1) {
      now += 100;
      const outcome = tracker.record({
        toolName: 'browser_wait',
        isError: false,
        fingerprint: `b${String(i)}`,
        observation: { url: 'https://a.example.com/x', nowMs: now },
      });
      expect(outcome.tripped).toBe(false);
    }
  });

  it('accumulates two click failures that used different selectors (Run #9 miss)', () => {
    const tracker = new ProgressTracker({ ...WINDOW, errRepeat: 2 });
    const first = tracker.record({
      toolName: 'browser_click',
      isError: true,
      errorText: '等待 10 秒未找到元素 [data-sl-ref="e1"]',
    });
    expect(first.tripped).toBe(false);
    const second = tracker.record({
      toolName: 'browser_click',
      isError: true,
      errorText: '等待 10 秒未找到元素 [data-sl-ref="e2"]',
    });
    expect(second.tripped).toBe(true);
    expect(second.kind).toBe('error');
    expect(second.streak).toBe(2);
  });

  it('merges parallel calls from the same stepKey into one window step', () => {
    const tracker = new ProgressTracker({ ...WINDOW, stallWindowSteps: 4 });
    const url = 'https://example.com/user/abc';
    let now = 1_000_000;
    let tripped = false;
    // One parallel batch of 20 no-progress calls: it must count as a single step, not trip.
    for (let i = 0; i < 20; i += 1) {
      now += 50;
      const outcome = tracker.record({
        toolName: 'browser_extract',
        isError: false,
        observation: { url, extractEntryCount: 5, nowMs: now },
        stepKey: 'batch-1',
      });
      if (outcome.tripped) tripped = true;
    }
    expect(tripped).toBe(false);
    // Four separate later turns of no progress reach the window of 4 and still trip.
    for (let turn = 0; turn < 4; turn += 1) {
      now += 1000;
      const outcome = tracker.record({
        toolName: 'browser_extract',
        isError: false,
        observation: { url, extractEntryCount: 5, nowMs: now },
        stepKey: `batch-${String(turn + 2)}`,
      });
      if (outcome.tripped) {
        expect(outcome.kind).toBe('same_page_stall');
        tripped = true;
      }
    }
    expect(tripped).toBe(true);
  });

  it('treats new window content fingerprints as progress while identical results still trip', () => {
    const tracker = new ProgressTracker({ ...WINDOW, stallWindowSteps: 4 });
    const url = 'https://example.com/user/abc';
    let now = 1_000_000;
    // Same entry count every time, but each extract returns different content.
    for (let i = 0; i < 30; i += 1) {
      now += 100;
      const outcome = tracker.record({
        toolName: 'browser_extract',
        isError: false,
        windowFingerprint: `extract#${String(i)}`,
        observation: { url, extractEntryCount: 1, nowMs: now },
      });
      expect(outcome.tripped).toBe(false);
    }
    // Once the content stops changing, the same-page guard trips as before.
    let tripped = false;
    for (let i = 0; i < 6; i += 1) {
      now += 100;
      const outcome = tracker.record({
        toolName: 'browser_extract',
        isError: false,
        windowFingerprint: 'extract#frozen',
        observation: { url, extractEntryCount: 1, nowMs: now },
      });
      if (outcome.tripped) {
        expect(outcome.kind).toBe('same_page_stall');
        tripped = true;
      }
    }
    expect(tripped).toBe(true);
  });

  it('does not count returning to an already-seen content fingerprint as progress (A↔B oscillation)', () => {
    const tracker = new ProgressTracker({ ...WINDOW, stallWindowSteps: 4 });
    const url = 'https://example.com/user/abc';
    let now = 1_000_000;
    let tripped = false;
    for (let i = 0; i < 20; i += 1) {
      now += 100;
      const outcome = tracker.record({
        toolName: 'browser_extract',
        isError: false,
        windowFingerprint: i % 2 === 0 ? 'content-A' : 'content-B',
        observation: { url, extractEntryCount: 1, nowMs: now },
      });
      if (outcome.tripped) {
        expect(outcome.kind).toBe('same_page_stall');
        tripped = true;
      }
    }
    expect(tripped).toBe(true);
  });

  // Compile-time touch so the exported observation type is exercised by a value.
  it('exposes StepObservation as the result-state signal shape', () => {
    const obs: StepObservation = { url: 'https://a.example.com', snapshotElementCount: 1, nowMs: 0 };
    expect(obs.url).toBe('https://a.example.com');
  });
});

/**
 * MCP gateway progress semantics (Issue #93): a new `call_mcp_tool` result is real work,
 * read-only discovery meta calls are neutral, and long MCP work must not be soft-paused for
 * lacking browser progress.
 */
describe('ProgressTracker MCP meta calls and call_mcp_tool progress', () => {
  const WINDOW: ProgressLimits = {
    errRepeat: 5,
    noProgress: 6,
    scrollNoProgress: 8,
    stallWindowSteps: 4,
    stallWindowMs: 45_000,
  };
  const url = 'https://example.com/list';

  it('never trips on consecutive read-only MCP meta calls (bare or qualified)', () => {
    const tracker = new ProgressTracker(WINDOW);
    let now = 1_000_000;
    const names = [
      'list_mcp_servers',
      'mcp__mcp__search_mcp_tools',
      'mcp__mcp__get_mcp_tool_schema',
    ];
    for (let i = 0; i < 20; i += 1) {
      now += 1000;
      const outcome = tracker.record({
        toolName: names[i % names.length]!,
        isError: false,
        fingerprint: 'same-discovery-output',
        observation: { nowMs: now },
      });
      expect(outcome.tripped).toBe(false);
    }
    expect(isMcpReadOnlyMetaToolName('list_mcp_servers')).toBe(true);
    expect(isMcpReadOnlyMetaToolName('mcp__mcp__search_mcp_tools')).toBe(true);
    expect(isMcpReadOnlyMetaToolName('mcp__mcp__call_mcp_tool')).toBe(false);
    expect(isMcpCallToolName('call_mcp_tool')).toBe(true);
    expect(isMcpCallToolName('mcp__mcp__call_mcp_tool')).toBe(true);
  });

  it('does not let read-only meta calls refresh an open browser stall window', () => {
    const tracker = new ProgressTracker(WINDOW);
    let now = 1_000_000;
    tracker.record({
      toolName: 'browser_snapshot',
      isError: false,
      fingerprint: 'open',
      observation: { url, snapshotElementCount: 1, nowMs: now },
    });
    for (let i = 0; i < 2; i += 1) {
      now += 100;
      expect(
        tracker.record({
          toolName: 'browser_wait',
          isError: false,
          fingerprint: `wait#${String(i)}`,
          observation: { url, nowMs: now },
        }).tripped,
      ).toBe(false);
    }
    // Repeated discovery calls between browser steps must neither refresh nor increment.
    for (let i = 0; i < 8; i += 1) {
      now += 100;
      expect(
        tracker.record({
          toolName: 'mcp__mcp__list_mcp_servers',
          isError: false,
          observation: { nowMs: now },
        }).tripped,
      ).toBe(false);
    }
    now += 100;
    expect(
      tracker.record({
        toolName: 'browser_wait',
        isError: false,
        fingerprint: 'wait#2',
        observation: { url, nowMs: now },
      }).tripped,
    ).toBe(false);
    now += 100;
    const tripped = tracker.record({
      toolName: 'browser_wait',
      isError: false,
      fingerprint: 'wait#3',
      observation: { url, nowMs: now },
    });
    expect(tripped.tripped).toBe(true);
    expect(tripped.kind).toBe('same_page_stall');
  });

  it('counts a new call_mcp_tool result content hash as window progress', () => {
    const tracker = new ProgressTracker(WINDOW);
    let now = 1_000_000;
    tracker.record({
      toolName: 'browser_snapshot',
      isError: false,
      fingerprint: 'open',
      observation: { url, snapshotElementCount: 1, nowMs: now },
    });
    for (let i = 0; i < 3; i += 1) {
      now += 100;
      expect(
        tracker.record({
          toolName: 'browser_wait',
          isError: false,
          fingerprint: `wait#${String(i)}`,
          observation: { url, nowMs: now },
        }).tripped,
      ).toBe(false);
    }
    // A long MCP call (> stallWindowMs) returns new content: that is progress and restarts
    // the window clock instead of tripping it.
    now += 120_000;
    expect(
      tracker.record({
        toolName: 'mcp__mcp__call_mcp_tool',
        isError: false,
        fingerprint: 'mcp-result-new',
        windowFingerprint: 'mcp-content-hash-1',
        observation: { nowMs: now },
      }).tripped,
    ).toBe(false);
    now += 100;
    // One fresh no-progress browser step follows; without the MCP refresh this fourth step
    // plus the elapsed window would have tripped.
    expect(
      tracker.record({
        toolName: 'browser_wait',
        isError: false,
        fingerprint: 'after-mcp',
        observation: { url, nowMs: now },
      }).tripped,
    ).toBe(false);
  });

  it('never soft-pauses a long call_mcp_tool sequence for lacking browser progress', () => {
    const tracker = new ProgressTracker(WINDOW);
    let now = 1_000_000;
    tracker.record({
      toolName: 'browser_snapshot',
      isError: false,
      fingerprint: 'open',
      observation: { url, snapshotElementCount: 1, nowMs: now },
    });
    for (let i = 0; i < 20; i += 1) {
      now += 60_000;
      const outcome = tracker.record({
        toolName: i % 2 === 0 ? 'call_mcp_tool' : 'mcp__mcp__call_mcp_tool',
        isError: false,
        fingerprint: `mcp-result#${String(i)}`,
        windowFingerprint: `mcp-content-hash#${String(i)}`,
        observation: { nowMs: now },
      });
      expect(outcome.tripped).toBe(false);
    }
  });

  it('still trips the no-progress streak when call_mcp_tool repeats one result', () => {
    const tracker = new ProgressTracker(WINDOW);
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      outcomes.push(
        tripOf(
          tracker.record({
            toolName: 'mcp__mcp__call_mcp_tool',
            isError: false,
            fingerprint: 'same-result',
            windowFingerprint: 'same-content-hash',
            observation: { nowMs: 1_000_000 + i },
          }),
        ),
      );
    }
    expect(outcomes).toEqual(['none', 'none', 'none', 'none', 'none', 'no_progress']);
  });
});
