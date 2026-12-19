import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applySessionPauseTransition,
  readScrollStateInPage,
  scrollAtBottomInPage,
  sessionActiveElapsedMs,
  sessionExpiryReason,
  sessionPausedMs,
  type SessionExpiryState,
} from '../src/browser-provider.js';

/**
 * P0-3 / P1-4 pure seams of the browser provider.
 *
 * - `session*` helpers pin that human pauses (`awaiting_human_login`) are exempt from the
 *   reaper and excluded from the max-duration budget, so resuming after a 15-minute takeover
 *   does not look like a 16-minute session and get reaped immediately.
 * - `readScrollStateInPage` / `scrollAtBottomInPage` pin the selector-container geometry and
 *   viewport-window visible text sample that replaced always reading `window.scrollY` and
 *   `innerText.slice(0, 300)` (which made local scroll containers look stuck).
 */

describe('browser session active clock (P0-3)', () => {
  it('excludes paused intervals from active elapsed time and expiry', () => {
    const clock = { createdAtMs: 0, pausedMs: 0 };
    // 60s active, then a 15-minute human takeover (awaiting_human_login), then resumed.
    applySessionPauseTransition(clock, false, true, 60_000);
    expect(sessionPausedMs(clock, 960_000)).toBe(900_000);
    expect(sessionActiveElapsedMs(clock, 960_000)).toBe(60_000);
    applySessionPauseTransition(clock, true, false, 960_000);
    expect(clock.pausedMs).toBe(900_000);

    const state: SessionExpiryState = {
      ...clock,
      status: 'active',
      lastActivityMs: 960_000,
      maxDurationMs: 900_000,
      idleTimeoutMs: 120_000,
    };
    // Wall time is 16 minutes, but active time is only 60s: not expired at all.
    expect(sessionExpiryReason(state, 960_009)).toBeNull();

    // While awaiting a human both caps are fully exempt.
    expect(
      sessionExpiryReason(
        {
          status: 'awaiting_human_login',
          createdAtMs: 0,
          pausedMs: 0,
          pausedAtMs: 60_000,
          lastActivityMs: 0,
          maxDurationMs: 10_000,
          idleTimeoutMs: 10_000,
        },
        500_000,
      ),
    ).toBeNull();

    // After enough *active* time (901s total active) max_duration fires.
    expect(sessionExpiryReason(state, 960_000 + 900_000)).toBe('max_duration');
  });

  it('idle timeout still applies to an active resumed session after the pause', () => {
    const state: SessionExpiryState = {
      status: 'active',
      createdAtMs: 0,
      pausedMs: 900_000,
      pausedAtMs: undefined,
      lastActivityMs: 960_000,
      maxDurationMs: 10_000_000,
      idleTimeoutMs: 120_000,
    };
    expect(sessionExpiryReason(state, 960_000 + 119_000)).toBeNull();
    expect(sessionExpiryReason(state, 960_000 + 121_000)).toBe('idle_timeout');
  });
});

interface FakeElement {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  innerText: string;
}

function fakeElement(spec: FakeElement): FakeElement {
  return spec;
}

describe('selector scroll state and visible window (P1-4)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mountContainer(spec: FakeElement) {
    const container = fakeElement(spec);
    vi.stubGlobal('document', {
      querySelector: (selector: string) => (selector === '#list' ? container : null),
      scrollingElement: { scrollTop: 0, scrollHeight: 500, clientHeight: 500 },
      documentElement: { scrollHeight: 500, clientHeight: 500 },
      body: { innerText: 'whole page body' },
    });
    vi.stubGlobal('innerHeight', 600);
    vi.stubGlobal('scrollY', 0);
    return container;
  }

  it('reads the target selector geometry instead of the window when a selector is given', () => {
    const text = Array.from({ length: 100 }, (_v, i) => `item-${String(i)}`).join(' ');
    const container = mountContainer({
      scrollTop: 800,
      scrollHeight: 2000,
      clientHeight: 400,
      innerText: text,
    });

    const state = readScrollStateInPage('#list');
    expect(state.scrollHeight).toBe(2000);
    expect(state.viewportHeight).toBe(400);
    expect(state.scrollY).toBe(800);
    // Not the top 300 chars: the visible window reflects the scrolled position.
    expect(state.visibleSummary).not.toContain('item-0 ');
    expect(state.visibleSummary).toContain('item-');

    // The target's own bottom check must not read the window (which is at scrollY 0).
    expect(scrollAtBottomInPage('#list')).toEqual({ scrollHeight: 2000, atBottom: false });
    container.scrollTop = 1600;
    expect(scrollAtBottomInPage('#list')).toEqual({ scrollHeight: 2000, atBottom: true });
    expect(readScrollStateInPage('#list').visibleSummary).not.toBe(state.visibleSummary);
  });

  it('changes visibleSummary as a list scrolls or updates in place, even at a fixed height', () => {
    const first = Array.from({ length: 80 }, (_v, i) => `row-${String(i)}`).join(' ');
    const container = mountContainer({
      scrollTop: 200,
      scrollHeight: 1000,
      clientHeight: 200,
      innerText: first,
    });
    const a = readScrollStateInPage('#list');
    container.innerText = Array.from({ length: 80 }, (_v, i) => `fresh-${String(i)}`).join(' ');
    const b = readScrollStateInPage('#list');
    expect(b.visibleSummary).not.toBe(a.visibleSummary);
  });

  it('falls back to window geometry for an unscoped scroll', () => {
    vi.stubGlobal('scrollY', 250);
    vi.stubGlobal('innerHeight', 500);
    vi.stubGlobal('document', {
      querySelector: () => null,
      scrollingElement: { scrollTop: 250, scrollHeight: 1000, clientHeight: 500 },
      documentElement: { scrollHeight: 1000, clientHeight: 500 },
      body: { innerText: Array.from({ length: 100 }, (_v, i) => `page-${String(i)}`).join(' ') },
    });
    const state = readScrollStateInPage(null);
    expect(state.scrollY).toBe(250);
    expect(state.scrollHeight).toBe(1000);
    expect(state.viewportHeight).toBe(500);
    expect(state.visibleSummary).not.toContain('page-0 ');
  });
});
