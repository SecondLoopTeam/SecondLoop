import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent } from '@secondloop/core';
import {
  browserWindowStateForSession,
  deriveNodeStreams,
  readBrowserWindowState,
} from './run-state.js';

function windowEvent(
  payload: Record<string, unknown>,
  seq = 1,
  nodeId = 'step-1',
): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId,
    attempt: 1,
    seq,
    ts: seq,
    kind: 'browser_window_state',
    payload,
  } as CanvasStreamEvent;
}

describe('deriveNodeStreams browser_window_state projection', () => {
  it('projects a normal window with every payload field', () => {
    const streams = deriveNodeStreams([
      windowEvent({
        sessionId: 'sess-a',
        state: 'normal',
        available: true,
        visible: true,
        platform: 'darwin',
        reason: '展示中',
      }),
    ]);
    const projected = browserWindowStateForSession(streams['step-1'], 'sess-a');
    expect(projected).toEqual({
      sessionId: 'sess-a',
      state: 'normal',
      available: true,
      visible: true,
      platform: 'darwin',
      reason: '展示中',
    });
    expect(projected).toBe(streams['step-1']?.browserWindowStateBySession?.['sess-a']);
  });

  it('keeps minimized, closed and unavailable states distinct without losing reason', () => {
    const minimized = deriveNodeStreams([
      windowEvent({ sessionId: 's1', state: 'minimized', available: true, visible: false, platform: 'win32' }),
    ]);
    expect(minimized['step-1']?.browserWindowStateBySession?.['s1']).toEqual({
      sessionId: 's1',
      state: 'minimized',
      available: true,
      visible: false,
      platform: 'win32',
    });

    const closed = deriveNodeStreams([
      windowEvent({ sessionId: 's2', state: 'closed', available: true, visible: false, reason: '窗口已关闭' }),
    ]);
    expect(closed['step-1']?.browserWindowStateBySession?.['s2']).toMatchObject({
      state: 'closed',
      available: true,
      visible: false,
      reason: '窗口已关闭',
    });

    const unavailable = deriveNodeStreams([
      windowEvent({ sessionId: 's3', state: 'unavailable', available: false, visible: false, reason: '未启用桌面窗口' }),
    ]);
    expect(unavailable['step-1']?.browserWindowStateBySession?.['s3']).toEqual({
      sessionId: 's3',
      state: 'unavailable',
      available: false,
      visible: false,
      reason: '未启用桌面窗口',
    });
  });

  it('projects a stalled frame with frameStalled and stalledSinceMs', () => {
    const streams = deriveNodeStreams([
      windowEvent({
        sessionId: 'sess-stalled',
        state: 'normal',
        available: true,
        visible: true,
        frameStalled: true,
        stalledSinceMs: 1_700_000_000_000,
      }),
    ]);
    expect(browserWindowStateForSession(streams['step-1'], 'sess-stalled')).toEqual({
      sessionId: 'sess-stalled',
      state: 'normal',
      available: true,
      visible: true,
      frameStalled: true,
      stalledSinceMs: 1_700_000_000_000,
    });
  });

  it('isolates multiple sessions by sessionId and updates only the matching one', () => {
    const streams = deriveNodeStreams([
      windowEvent({ sessionId: 'a', state: 'normal', available: true, visible: true }, 1),
      windowEvent({ sessionId: 'b', state: 'minimized', available: true, visible: false }, 2),
      windowEvent({ sessionId: 'a', state: 'hidden', available: true, visible: false, reason: '自动隐藏' }, 3),
    ]);
    expect(Object.keys(streams['step-1']?.browserWindowStateBySession ?? {})).toEqual(['a', 'b']);
    expect(streams['step-1']?.browserWindowStateBySession?.['a']).toEqual({
      sessionId: 'a',
      state: 'hidden',
      available: true,
      visible: false,
      reason: '自动隐藏',
    });
    expect(streams['step-1']?.browserWindowStateBySession?.['b']).toEqual({
      sessionId: 'b',
      state: 'minimized',
      available: true,
      visible: false,
    });
  });

  it('leaves an empty event list free of window state', () => {
    const streams = deriveNodeStreams([]);
    expect(Object.keys(streams)).toEqual([]);
    expect(browserWindowStateForSession(streams['step-1'], 'a')).toBeUndefined();
  });

  it('never mixes into checkpoint or waiting state', () => {
    const streams = deriveNodeStreams([
      {
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        seq: 1,
        ts: 1,
        kind: 'checkpoint_waiting',
        payload: { checkpointKind: 'browser_login', reason: '需要扫码登录' },
      } as CanvasStreamEvent,
      windowEvent({ sessionId: 's1', state: 'minimized', available: true, visible: false }, 2),
    ]);
    const stream = streams['step-1'];
    expect(stream?.waiting).toBe(true);
    expect(stream?.checkpoint?.checkpointKind).toBe('browser_login');
    expect(stream?.browserWindowStateBySession?.['s1']?.state).toBe('minimized');

    const windowOnly = deriveNodeStreams([
      windowEvent({ sessionId: 's2', state: 'closed', available: true, visible: false }, 1),
    ]);
    expect(windowOnly['step-1']?.waiting).toBe(false);
    expect(windowOnly['step-1']?.checkpoint).toBeUndefined();
  });

  it('ignores a malformed payload without dropping the stream entry', () => {
    const streams = deriveNodeStreams([
      windowEvent({ state: 'normal', available: true, visible: true }, 1),
      windowEvent({ sessionId: 's1', state: 'bogus', available: true, visible: true }, 2),
    ]);
    expect(streams['step-1']?.browserWindowStateBySession).toBeUndefined();
    expect(streams['step-1']?.lastSeq).toBe(2);
    expect(readBrowserWindowState({ sessionId: 's1', state: 'hidden' })).toEqual({
      sessionId: 's1',
      state: 'hidden',
      available: false,
      visible: false,
    });
  });
});
