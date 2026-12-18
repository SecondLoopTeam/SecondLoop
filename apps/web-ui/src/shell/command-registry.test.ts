import { describe, expect, it } from 'vitest';
import { buildCommands } from './command-registry.js';
import type { CommandContext } from './command-registry.js';

function makeContext(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    nodes: [
      { id: 'n1', label: '封面图', nodeType: 'artifact', statusLabel: '已完成' },
      { id: 'n2', label: '排版', nodeType: 'step' },
    ],
    workflows: [{ graphId: 'g1', name: '小红书图文', nodeCount: 2 }],
    runs: [{ runId: 'r1', runNumber: 14, createdAt: '2026-01-01T10:28:00Z', statusLabel: '待拍板' }],
    dataPanelExpanded: false,
    ...overrides,
  };
}

describe('buildCommands', () => {
  it('splits the snapshot into the three groups in order', () => {
    const commands = buildCommands(makeContext());

    const actions = commands.filter((command) => command.group === 'action');
    expect(actions.map((command) => command.id)).toEqual([
      'action:run',
      'action:stop',
      'action:tidy',
      'action:undo',
      'action:redo',
      'action:next-pending',
      'action:toggle-data-panel',
      'action:export-deliverables',
      'action:open-settings',
    ]);

    expect(commands.filter((command) => command.group === 'goto-node').map((c) => c.id)).toEqual([
      'node:n1',
      'node:n2',
    ]);

    expect(commands.filter((command) => command.group === 'switch').map((c) => c.id)).toEqual([
      'workflow:g1',
      'run:r1',
    ]);
  });

  it('namespaces every id by its kind and carries the shortcut hints', () => {
    const commands = buildCommands(makeContext());
    for (const command of commands) {
      if (command.group === 'action') expect(command.id).toMatch(/^action:/u);
      if (command.group === 'goto-node') expect(command.id).toMatch(/^node:/u);
    }

    const byId = new Map(commands.map((command) => [command.id, command]));
    expect(byId.get('action:run')?.hint).toBe('⌘⏎');
    expect(byId.get('action:tidy')?.hint).toBe('⇧⌥F');
    expect(byId.get('action:undo')?.hint).toBe('⌘Z');
    expect(byId.get('action:redo')?.hint).toBe('⇧⌘Z');
    expect(byId.get('action:next-pending')?.hint).toBe('⌘J');
  });

  it('toggles the data-panel command title with the expanded state', () => {
    const collapsed = buildCommands(makeContext({ dataPanelExpanded: false }));
    expect(collapsed.find((command) => command.id === 'action:toggle-data-panel')?.title).toBe(
      '展开运行数据面板',
    );

    const expanded = buildCommands(makeContext({ dataPanelExpanded: true }));
    expect(expanded.find((command) => command.id === 'action:toggle-data-panel')?.title).toBe(
      '收起运行数据面板',
    );
  });

  it('lists nodes with their type and status in the keywords', () => {
    const commands = buildCommands(makeContext());
    const cover = commands.find((command) => command.id === 'node:n1');
    expect(cover?.title).toBe('封面图');
    expect(cover?.keywords).toContain('产物');
    expect(cover?.keywords).toContain('已完成');

    const step = commands.find((command) => command.id === 'node:n2');
    expect(step?.keywords).toContain('步骤');
  });

  it('renders workflows with node counts and runs as 第 N 次 · 状态', () => {
    const commands = buildCommands(makeContext());
    expect(commands.find((command) => command.id === 'workflow:g1')?.title).toBe(
      '小红书图文（2 个节点）',
    );
    expect(commands.find((command) => command.id === 'run:r1')?.title).toBe('第 14 次 · 待拍板');
  });
});
