import { describe, expect, it } from 'vitest';
import {
  displayUrl,
  liveWatchPhasePill,
  liveWatchSuppressed,
  stalledDeadlineText,
  stalledDecisionTitle,
} from './live-watch-helpers.js';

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

  it('falls back to a neutral sentence when there is no deadline', () => {
    const text = stalledDeadlineText(undefined, 0);
    expect(text.expired).toBe(false);
    expect(text.text).toContain('自动安全停止');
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

describe('stalledDecisionTitle (budget vs real stall)', () => {
  it('titles a soft-limit pause as an usage-protection reminder, not a stall', () => {
    expect(
      stalledDecisionTitle(
        '本步骤累计用量已达保护软上限（1,500,000 / 1,500,000 tokens），请确认是否继续、人工接管或停止',
      ),
    ).toBe('用量已达保护提醒，需要确认');
  });

  it('titles a genuine no-progress stall as 疑似卡住', () => {
    expect(stalledDecisionTitle('连续 6 次操作后页面没有实质变化，可能被登录弹窗挡住了。')).toBe(
      '疑似卡住，需要人工介入',
    );
    expect(stalledDecisionTitle(undefined)).toBe('疑似卡住，需要人工介入');
  });
});
