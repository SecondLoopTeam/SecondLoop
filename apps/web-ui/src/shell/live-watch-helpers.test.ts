import type { CanvasStreamEvent, LiveLogEntry } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import {
  displayUrl,
  filterNoiseLog,
  latestPointerHighlight,
  liveWatchPhasePill,
  liveWatchStepEnded,
  liveWatchSuppressed,
  pointerToFrame,
  stalledDeadlineText,
  stalledDecisionTitle,
  takeoverBar,
  trailingFailureStreak,
} from './live-watch-helpers.js';

function logEntry(over: Partial<LiveLogEntry>): LiveLogEntry {
  return { ts: 0, phase: '执行操作', status: 'ok', summaryZh: '打开网页', ...over };
}

describe('takeoverBar (Cap2 × Cap4)', () => {
  it('shows a login-wall bar when the checkpoint is a browser_login', () => {
    const bar = takeoverBar([], { authWall: true });
    expect(bar.show).toBe(true);
    expect(bar.reason).toBe('auth_wall');
    expect(bar.text).toContain('检测到登录遮罩');
    expect(bar.text).toContain('登录/接管');
  });

  it('does not show for an ordinary successful log', () => {
    const bar = takeoverBar([logEntry({}), logEntry({})]);
    expect(bar.show).toBe(false);
    expect(bar.reason).toBeNull();
  });

  it('shows a takeover bar after several consecutive failures, naming the count', () => {
    const bar = takeoverBar([
      logEntry({ status: 'fail' }),
      logEntry({ status: 'fail' }),
      logEntry({ status: 'fail' }),
    ]);
    expect(bar.show).toBe(true);
    expect(bar.reason).toBe('repeated_failure');
    expect(bar.text).toContain('连续 3 次');
    expect(bar.text).toContain('接管');
  });

  it('breaks the failure streak on a success', () => {
    expect(trailingFailureStreak([logEntry({ status: 'fail' }), logEntry({ status: 'ok' })])).toBe(0);
    expect(trailingFailureStreak([logEntry({ status: 'ok' }), logEntry({ status: 'fail' })])).toBe(1);
  });
});

describe('filterNoiseLog', () => {
  it('collapses back-to-back identical rows but keeps distinct actions', () => {
    const filtered = filterNoiseLog([
      logEntry({ summaryZh: '等待页面' }),
      logEntry({ summaryZh: '等待页面' }),
      logEntry({ summaryZh: '点击页面元素' }),
    ]);
    expect(filtered.map((entry) => entry.summaryZh)).toEqual(['等待页面', '点击页面元素']);
  });
});

describe('live-watch helpers', () => {
  it('names each Live Watch phase in plain Chinese, never an English token', () => {
    expect(liveWatchPhasePill('readonly').text).toBe('只读观看中');
    expect(liveWatchPhasePill('pausing').text).toContain('正在暂停');
    expect(liveWatchPhasePill('interactive').text).toBe('人工接管中');
    for (const phase of ['connecting', 'readonly', 'pausing', 'interactive'] as const) {
      expect(liveWatchPhasePill(phase).text).not.toMatch(/[a-z_]/u);
    }
  });

  it('renders a stall deadline as a Chinese countdown and flags an expired one', () => {
    const now = 1_000_000;
    const live = stalledDeadlineText(now + 9 * 60_000 + 58_000, now);
    expect(live.expired).toBe(false);
    expect(live.text).toContain('09:58');
    expect(live.text).toContain('自动安全停止');

    const expired = stalledDeadlineText(now - 1, now);
    expect(expired.expired).toBe(true);
    expect(expired.text).toContain('超时');
  });

  it('falls back to a steady-wait sentence when there is no deadline', () => {
    const text = stalledDeadlineText(undefined, 0);
    expect(text.expired).toBe(false);
    expect(text.text).toContain('持续等待');
    expect(text.text).not.toContain('自动安全停止');
  });

  it('trims only a trailing slash for display, keeping the URL otherwise whole', () => {
    expect(displayUrl('https://example.com/a/b/')).toBe('https://example.com/a/b');
    expect(displayUrl('https://example.com/')).toBe('https://example.com');
    expect(displayUrl(undefined)).toBe('');
  });
});

describe('liveWatchSuppressed (dual-stream dedup)', () => {
  it('hides the floating overlay when a login or stall viewer owns the same session', () => {
    expect(liveWatchSuppressed({ sessionId: 's1' }, { loginSessionId: 's1' })).toBe(true);
    expect(liveWatchSuppressed({ sessionId: 's1' }, { stalledSessionId: 's1' })).toBe(true);
  });

  it('keeps the overlay when the full-screen viewer is a different session or absent', () => {
    expect(liveWatchSuppressed({ sessionId: 's1' }, { loginSessionId: 's2' })).toBe(false);
    expect(liveWatchSuppressed({ sessionId: 's1' }, {})).toBe(false);
    expect(liveWatchSuppressed(null, { loginSessionId: 's1' })).toBe(false);
  });
});

describe('stalledDecisionTitle (2A stall only)', () => {
  it('titles every stalled checkpoint as 疑似卡住, including legacy soft-limit reasons', () => {
    // Issue #30 removed the cumulative-token soft limit; only the anti-idle stall remains.
    // An old persisted reason mentioning the retired soft limit must not resurrect its title.
    expect(
      stalledDecisionTitle(
        '本步骤累计用量已达保护软上限（1,500,000 / 1,500,000 tokens），请确认是否继续、人工接管或停止',
      ),
    ).toBe('疑似卡住，需要人工介入');
    expect(stalledDecisionTitle('连续 6 次操作后页面没有实质变化，可能被登录弹窗挡住了。')).toBe(
      '疑似卡住，需要人工介入',
    );
    expect(stalledDecisionTitle(undefined)).toBe('疑似卡住，需要人工介入');
  });
});

function streamEvent(over: Partial<CanvasStreamEvent>): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    seq: 0,
    ts: 1000,
    kind: 'browser_pointer',
    payload: {},
    ...over,
  };
}

function pointerEvent(
  browserSessionId: string,
  nx: number,
  ny: number,
  ts: number,
  seq: number,
): CanvasStreamEvent {
  return streamEvent({ ts, seq, payload: { browserSessionId, nx, ny, vw: 1280, vh: 800 } });
}

describe('latestPointerHighlight (Issue #26 click landing)', () => {
  it('returns the newest fresh pointer for the matching session, ignoring other sessions', () => {
    const events = [
      pointerEvent('s1', 0.1, 0.2, 1000, 1),
      pointerEvent('s2', 0.5, 0.5, 1300, 2), // wrong session
      pointerEvent('s1', 0.8, 0.9, 1400, 3), // newest for s1
    ];
    expect(latestPointerHighlight(events, 's1', 1500)).toEqual({ nx: 0.8, ny: 0.9, ts: 1400 });
  });

  it('drops a stale pointer past the freshness window so an SSE replay never re-lights', () => {
    const events = [pointerEvent('s1', 0.5, 0.5, 1000, 1)];
    // now - ts = 1600 >= 1500
    expect(latestPointerHighlight(events, 's1', 2600)).toBeUndefined();
    // exactly at the boundary is stale (>=)
    expect(latestPointerHighlight(events, 's1', 2500)).toBeUndefined();
    // just inside is fresh
    expect(latestPointerHighlight(events, 's1', 2499)).toEqual({ nx: 0.5, ny: 0.5, ts: 1000 });
  });

  it('returns undefined when the only events are stale, even if an older one exists', () => {
    const events = [
      pointerEvent('s1', 0.3, 0.3, 1000, 1),
      pointerEvent('s1', 0.6, 0.6, 1100, 2),
    ];
    expect(latestPointerHighlight(events, 's1', 9000)).toBeUndefined();
  });

  it('ignores malformed payloads and clamps out-of-range coordinates', () => {
    const events = [
      streamEvent({ seq: 1, payload: { browserSessionId: 's1', nx: 'x', ny: 0.5 } }),
      pointerEvent('s1', 1.4, -0.2, 1200, 2),
    ];
    expect(latestPointerHighlight(events, 's1', 1300)).toEqual({ nx: 1, ny: 0, ts: 1200 });
  });

  it('returns undefined for an empty log', () => {
    expect(latestPointerHighlight([], 's1', 0)).toBeUndefined();
  });
});

describe('pointerToFrame (normalized → decoded frame pixels)', () => {
  it('maps normalized coordinates onto the frame at either resolution', () => {
    expect(pointerToFrame(0.5, 0.5, 1280, 800)).toEqual({ x: 640, y: 400 });
    expect(pointerToFrame(0.5, 0.5, 960, 600)).toEqual({ x: 480, y: 300 });
  });

  it('clamps to the frame so a stray value never plots off-canvas', () => {
    expect(pointerToFrame(-1, 2, 100, 100)).toEqual({ x: 0, y: 100 });
    expect(pointerToFrame(Number.NaN, 0.5, 100, 100)).toEqual({ x: 0, y: 50 });
  });
});

describe('liveWatchStepEnded (App terminal-state wiring, Layer 3)', () => {
  it('treats succeeded / failed / aborted as ended', () => {
    expect(liveWatchStepEnded('succeeded')).toBe(true);
    expect(liveWatchStepEnded('failed')).toBe(true);
    expect(liveWatchStepEnded('aborted')).toBe(true);
  });

  it('does not treat a live or not-yet-started step as ended', () => {
    expect(liveWatchStepEnded('running')).toBe(false);
    expect(liveWatchStepEnded('queued')).toBe(false);
    expect(liveWatchStepEnded('waiting_approval')).toBe(false);
    expect(liveWatchStepEnded('skipped')).toBe(false);
    expect(liveWatchStepEnded(undefined)).toBe(false);
  });
});
