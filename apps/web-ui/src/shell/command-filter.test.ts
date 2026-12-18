import { describe, expect, it } from 'vitest';
import { GROUP_LABEL, filterCommands } from './command-filter.js';
import type { PaletteCommand } from './command-filter.js';

const commands: PaletteCommand[] = [
  { id: 'switch-run', group: 'switch', title: '查看运行历史', keywords: ['run', 'history'] },
  { id: 'goto-node', group: 'goto-node', title: '跳转到「封面图」', keywords: ['cover', 'node'] },
  { id: 'run', group: 'action', title: '运行工作流', keywords: ['run', 'execute'] },
  { id: 'stop', group: 'action', title: '停止运行', keywords: ['stop', 'abort'] },
  { id: 'tidy', group: 'action', title: '整理画布', keywords: ['tidy', 'layout'] },
];

describe('GROUP_LABEL', () => {
  it('labels each group in plain Chinese', () => {
    expect(GROUP_LABEL.action).toBe('常用操作');
    expect(GROUP_LABEL['goto-node']).toBe('跳转到节点');
    expect(GROUP_LABEL.switch).toBe('切换工作流 / 运行历史');
  });
});

describe('filterCommands', () => {
  it('returns everything in group order for an empty query, preserving order within a group', () => {
    const ids = filterCommands(commands, '').map((command) => command.id);
    expect(ids).toEqual(['run', 'stop', 'tidy', 'goto-node', 'switch-run']);

    // Whitespace-only is treated as empty.
    expect(filterCommands(commands, '   ').map((command) => command.id)).toEqual(ids);
  });

  it('ranks a title hit above a keyword-only hit', () => {
    // "运行" hits two titles directly; the keyword-only run/history entry must come after.
    const ids = filterCommands(commands, '运行').map((command) => command.id);
    expect(ids).toEqual(['run', 'stop', 'switch-run']);
    expect(ids.indexOf('run')).toBeLessThan(ids.indexOf('switch-run'));
  });

  it('matches on keywords as well as titles', () => {
    const ids = filterCommands(commands, 'cover').map((command) => command.id);
    expect(ids).toEqual(['goto-node']);
  });

  it('returns an empty array when nothing matches', () => {
    expect(filterCommands(commands, 'zzz-none')).toEqual([]);
  });
});
