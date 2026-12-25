import type { PaletteCommand } from './command-filter.js';

/**
 * The command palette's contents, as a pure function.
 *
 * The shell owns the graph and the run list; this file only turns that snapshot into the
 * flat list the palette renders. Keeping the mapping pure means the ordering, the ids and
 * the Chinese titles are all testable without mounting React or reaching for the DOM, and
 * the same list feeds both the palette and the global-shortcut dispatcher.
 *
 * Ids are namespaced (`action:`/`node:`/`workflow:`/`run:`) so a single `onExecute(id)`
 * switch can route every command back to exactly one handler without a lookup table keyed
 * on display text — display text is copy, and copy changes.
 */

export interface CommandContext {
  nodes: { id: string; label: string; nodeType: 'artifact' | 'step'; statusLabel?: string }[];
  workflows: { graphId: string; name: string; nodeCount: number }[];
  runs: { runId: string; runNumber: number; createdAt: string; statusLabel: string }[];
  dataPanelExpanded: boolean;
  /** Shared tidy label from the shell: 整理所选 (>=2 selected) or 整理画布. */
  tidyLabel?: string;
  /** Unified disabled guard for the tidy action. */
  tidyDisabled?: boolean;
  /** True while a tidy layout is in flight. */
  tidying?: boolean;
}

/** Chinese nouns for the two node kinds, used in the node group's keywords. */
const NODE_TYPE_LABEL: Record<CommandContext['nodes'][number]['nodeType'], string> = {
  artifact: '产物',
  step: '步骤',
};

/**
 * Build the full command list for one snapshot of the shell.
 *
 * The three groups are authored in the order an operator reaches for them: actions first
 * (what you do mid-run), then jumping to a node, then switching workflow or looking at an
 * old run. `hint` carries the keyboard chord for the actions that have one, so the palette
 * is also where an operator learns the shortcut rather than only where they use it.
 *
 * The run commands intentionally use `第 N 次 · <状态>` to match the top-bar badge: the same
 * wording in both places means an operator does not have to translate between them, and it
 * keeps the raw `Run #` technical badge out of the shipped UI.
 */
export function buildCommands(ctx: CommandContext): PaletteCommand[] {
  const actions: PaletteCommand[] = [
    {
      id: 'action:run',
      group: 'action',
      title: '运行整图',
      keywords: ['run', '运行', '执行'],
      hint: '⌘⏎',
    },
    {
      id: 'action:stop',
      group: 'action',
      title: '停止运行',
      keywords: ['stop', '停止', '中止'],
    },
    {
      id: 'action:tidy',
      group: 'action',
      title:
        ctx.tidying === true
          ? `${ctx.tidyLabel ?? '整理画布'}（整理中…）`
          : (ctx.tidyLabel ?? '整理画布'),
      keywords: [
        'tidy',
        '整理',
        '排布',
        'layout',
        ctx.tidyLabel ?? '整理画布',
        ctx.tidyLabel === '整理所选' ? 'Tidy selection' : 'Tidy canvas',
        ...(ctx.tidyDisabled === true ? ['不可用'] : []),
      ],
      hint: '⇧⌥F',
    },
    {
      id: 'action:undo',
      group: 'action',
      title: '撤销',
      keywords: ['undo', '撤销'],
      hint: '⌘Z',
    },
    {
      id: 'action:redo',
      group: 'action',
      title: '重做',
      keywords: ['redo', '重做'],
      hint: '⇧⌘Z',
    },
    {
      id: 'action:next-pending',
      group: 'action',
      title: '跳到下一个待拍板',
      keywords: ['pending', '待拍板', '审批'],
      hint: '⌘J',
    },
    {
      id: 'action:toggle-data-panel',
      group: 'action',
      title: ctx.dataPanelExpanded ? '收起运行数据面板' : '展开运行数据面板',
      keywords: ['data', 'panel', '运行数据', '面板'],
    },
    {
      id: 'action:export-deliverables',
      group: 'action',
      title: '导出交付物',
      keywords: ['export', 'deliverables', '交付物', '下载'],
    },
    {
      id: 'action:open-settings',
      group: 'action',
      title: '打开设置',
      keywords: ['settings', '设置', '配置'],
    },
  ];

  const nodeCommands: PaletteCommand[] = ctx.nodes.map((node) => {
    const typeLabel = NODE_TYPE_LABEL[node.nodeType];
    const keywords = [typeLabel, node.id];
    if (node.statusLabel !== undefined && node.statusLabel !== '') keywords.push(node.statusLabel);
    return {
      id: `node:${node.id}`,
      group: 'goto-node',
      title: node.label,
      keywords,
    };
  });

  const workflowCommands: PaletteCommand[] = ctx.workflows.map((workflow) => ({
    id: `workflow:${workflow.graphId}`,
    group: 'switch',
    title: `${workflow.name}（${String(workflow.nodeCount)} 个节点）`,
    keywords: ['工作流', 'workflow', workflow.name],
  }));

  const runCommands: PaletteCommand[] = ctx.runs.map((run) => ({
    id: `run:${run.runId}`,
    group: 'switch',
    title: `第 ${String(run.runNumber)} 次 · ${run.statusLabel}`,
    keywords: ['运行历史', 'run', run.statusLabel, run.createdAt],
  }));

  return [...actions, ...nodeCommands, ...workflowCommands, ...runCommands];
}
