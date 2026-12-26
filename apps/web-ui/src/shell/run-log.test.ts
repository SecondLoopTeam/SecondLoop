import type { CanvasStreamEvent, CanvasStreamEventKind } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { buildRunLog } from './run-log.js';

function event(
  seq: number,
  kind: CanvasStreamEventKind,
  payload: Record<string, unknown>,
  nodeId = 'n1',
): CanvasStreamEvent {
  return { runId: 'r1', nodeId, attempt: 1, seq, ts: 1000 + seq, kind, payload };
}

describe('buildRunLog', () => {
  it('turns a tool_start into one ok entry carrying its Chinese action summary', () => {
    const log = buildRunLog(
      [event(1, 'tool_start', { toolName: 'browser_goto', detail: '打开 www.douyin.com/user/x' })],
      'n1',
    );
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      ts: 1001,
      tool: 'browser_goto',
      status: 'ok',
      summaryZh: '打开 www.douyin.com/user/x',
    });
    // An ok row does not repeat the summary in a second detail line.
    expect(log[0]?.detailZh).toBeUndefined();
    expect(log[0]?.summaryZh).not.toContain('browser_goto');
  });

  it('flips a matching tool_end(status=failed) to a fail entry carrying the real error', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolCallId: 'call-1', toolName: 'browser_click', detail: '点关闭' }),
        event(2, 'tool_end', {
          toolCallId: 'call-1',
          status: 'failed',
          detail: 'page.click: Timeout 10000ms exceeded.',
        }),
      ],
      'n1',
    );
    expect(log).toHaveLength(1);
    expect(log[0]?.status).toBe('fail');
    expect(log[0]?.detailZh).toBe('page.click: Timeout 10000ms exceeded.');
  });

  it('reads error/detail from a failed tool_end instead of keeping the start action text', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolCallId: 'call-2', toolName: 'write_file', detail: '保存中间结果' }),
        event(2, 'tool_end', {
          toolCallId: 'call-2',
          status: 'failed',
          error: '写文件失败：磁盘已满',
        }),
      ],
      'n1',
    );
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ status: 'fail', detailZh: '写文件失败：磁盘已满' });
  });

  it('matches a tool_end without toolCallId to the latest open row of the same tool', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolName: 'read_file', path: 'input/a.json' }),
        event(2, 'tool_end', { toolName: 'read_file', ok: true, path: 'input/a.json' }),
        event(3, 'tool_start', { toolName: 'write_file', path: 'output/result.md' }),
        event(4, 'tool_end', {
          toolName: 'write_file',
          ok: false,
          error: '写入失败：没有权限',
        }),
      ],
      'n1',
    );
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ tool: 'read_file', status: 'ok' });
    expect(log[1]).toMatchObject({
      tool: 'write_file',
      status: 'fail',
      detailZh: '写入失败：没有权限',
    });
    expect(JSON.stringify(log)).not.toContain('output/result.md');
  });

  it('appends a failed row when a non-browser tool_end has no matching tool_start', () => {
    const log = buildRunLog(
      [event(1, 'tool_end', { toolName: 'write_file', ok: false, error: '写入失败：磁盘已满' })],
      'n1',
    );
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      tool: 'write_file',
      status: 'fail',
      summaryZh: '保存中间结果',
      detailZh: '写入失败：磁盘已满',
    });
  });

  it('keeps selectors, refs and paths out of ok rows', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolName: 'read_file', path: 'input/a.json' }),
        event(2, 'tool_start', {
          toolName: 'browser_click',
          detail: '点击元素 [id^="login-full-panel"] [class*="close"]',
        }),
        event(3, 'tool_start', { toolName: 'browser_click', detail: '点击元素 e12' }),
      ],
      'n1',
    );
    expect(log).toHaveLength(3);
    expect(log[0]?.summaryZh).toBe('读取输入内容');
    expect(log[0]?.detailZh).toBeUndefined();
    for (const entry of log) {
      expect(entry.detailZh).toBeUndefined();
      expect(entry.summaryZh).not.toMatch(/[\[\]]|login-full-panel|class\*=|input\/a\.json|\be12\b/);
    }
  });

  it('redacts selectors, refs and paths from a failed row detail', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolName: 'browser_wait', detail: '等待页面元素出现' }),
        event(2, 'tool_end', {
          toolName: 'browser_wait',
          ok: false,
          detail: "等待页面条件超时（selector：[id^='login-full-panel']）",
        }),
      ],
      'n1',
    );
    expect(log).toHaveLength(1);
    expect(log[0]?.status).toBe('fail');
    expect(log[0]?.detailZh).not.toContain('login-full-panel');
    expect(log[0]?.detailZh).not.toContain('[id');
  });

  it('ignores events for other nodes', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolName: 'browser_goto' }, 'n1'),
        event(2, 'tool_start', { toolName: 'browser_goto' }, 'n2'),
      ],
      'n1',
    );
    expect(log).toHaveLength(1);
  });

  it('labels a tool with the current coarse phase in plain Chinese', () => {
    const log = buildRunLog(
      [
        event(1, 'assistant_delta', { phase: 'tool_call' }),
        event(2, 'tool_start', { toolName: 'browser_snapshot' }),
      ],
      'n1',
    );
    expect(log[0]?.phase).toBe('执行操作');
  });
});

describe('buildRunLog — vision downgrade (Issue #25 Cap1)', () => {
  it('turns a vision_downgraded event into a Chinese 降级 row carrying the reason', () => {
    const log = buildRunLog(
      [event(1, 'vision_downgraded', { reason: '模型拒绝图片输入，已自动切换纯结构化模式继续' })],
      'n1',
    );
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      phase: '降级',
      status: 'ok',
      summaryZh: '模型拒绝图片输入，已自动切换纯结构化模式继续',
    });
    // No engineering token survives.
    expect(JSON.stringify(log)).not.toContain('vision_downgraded');
  });

  it('appends the downgrade note between tool rows without reordering them', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolCallId: 'c1', toolName: 'browser_snapshot' }),
        event(2, 'vision_downgraded', { reason: '模型拒绝图片输入，已自动切换纯结构化模式继续' }),
        event(3, 'tool_start', { toolCallId: 'c2', toolName: 'browser_extract' }),
      ],
      'n1',
    );
    expect(log).toHaveLength(3);
    expect(log[1]).toMatchObject({ phase: '降级', status: 'ok' });
  });
});

describe('buildRunLog — browser_scroll result summary (Live Watch)', () => {
  it('keeps an interrupted scroll on its own row when another tool reuses the id', () => {
    const log = buildRunLog([
      event(1, 'tool_start', { toolCallId: '1', toolName: 'browser_scroll' }),
      event(2, 'tool_start', { toolCallId: '1', toolName: 'browser_click' }),
      event(3, 'tool_end', { toolCallId: '1', toolName: 'browser_scroll', detail: '实际位移 200px，目标已脱离' }),
    ], 'n1');
    expect(log[0]?.detailZh).toContain('200px');
    expect(log[1]?.detailZh).toBeUndefined();
  });

  it('shows the real displacement of a successful scroll on the ok row', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolCallId: 's1', toolName: 'browser_scroll', detail: '向下滚动页面' }),
        event(2, 'tool_end', {
          toolCallId: 's1',
          toolName: 'browser_scroll',
          detail: '向下滚动页面（实际位移 720px，目标内部容器）',
        }),
      ],
      'n1',
    );
    expect(log).toHaveLength(1);
    expect(log[0]?.status).toBe('ok');
    expect(log[0]?.summaryZh).toBe('向下滚动页面');
    expect(log[0]?.detailZh).toContain('位移');
    expect(log[0]?.detailZh).toContain('720');
  });

  it('states a not-moved / boundary outcome instead of a silent success', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolCallId: 's2', toolName: 'browser_scroll', detail: '向下滚动页面' }),
        event(2, 'tool_end', {
          toolCallId: 's2',
          toolName: 'browser_scroll',
          detail: '已到滚动边界，本次未滚动',
        }),
      ],
      'n1',
    );
    expect(log[0]?.status).toBe('ok');
    expect(log[0]?.detailZh).toContain('未滚动');
  });

  it('does not repeat the static action label for a legacy scroll event', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolCallId: 's3', toolName: 'browser_scroll', detail: '向下滚动页面' }),
        event(2, 'tool_end', { toolCallId: 's3', toolName: 'browser_scroll', detail: '向下滚动页面' }),
      ],
      'n1',
    );
    expect(log).toHaveLength(1);
    expect(log[0]?.detailZh).toBeUndefined();
  });

  it('keeps the failure reason path for a failed scroll', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolCallId: 's4', toolName: 'browser_scroll', detail: '向下滚动页面' }),
        event(2, 'tool_end', {
          toolCallId: 's4',
          toolName: 'browser_scroll',
          status: 'failed',
          detail: '页面需要登录后才能访问',
        }),
      ],
      'n1',
    );
    expect(log[0]?.status).toBe('fail');
    expect(log[0]?.detailZh).toBe('页面需要登录后才能访问');
  });

  it('never surfaces a scroll result on a different tool and strips selectors', () => {
    const log = buildRunLog(
      [
        event(1, 'tool_start', { toolCallId: 'w1', toolName: 'browser_wait' }),
        event(2, 'tool_end', {
          toolCallId: 'w1',
          toolName: 'browser_wait',
          detail: '向下滚动页面（实际位移 1px）',
        }),
        event(3, 'tool_start', { toolCallId: 's5', toolName: 'browser_scroll', detail: '向下滚动页面' }),
        event(4, 'tool_end', {
          toolCallId: 's5',
          toolName: 'browser_scroll',
          detail: '向下滚动页面（实际位移 720px，目标 div#comments.col）',
        }),
      ],
      'n1',
    );
    const wait = log.find((entry) => entry.tool === 'browser_wait');
    const scroll = log.find((entry) => entry.tool === 'browser_scroll');
    expect(wait?.detailZh).toBeUndefined();
    expect(scroll?.detailZh).toContain('位移');
    expect(scroll?.detailZh).not.toContain('div#comments');
  });
});
