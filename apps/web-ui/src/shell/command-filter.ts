/**
 * The command palette's filtering, as a pure function.
 *
 * The palette is a keyboard front door to everything the shell can do: run, stop, tidy,
 * jump to a node, switch workflow or run. Its three groups are ordered — actions first
 * because that is what an operator reaches for mid-run, then navigation, then context
 * switching last — so an empty query lists them in that order rather than by accident of
 * insertion. A non-empty query scores title hits above keyword hits, because a command
 * whose *name* matches is almost always the one the operator meant.
 */

export type PaletteGroup = 'action' | 'goto-node' | 'switch';

export interface PaletteCommand {
  id: string;
  group: PaletteGroup;
  title: string;
  keywords: string[];
  hint?: string;
}

/** The heading each group renders under, in plain Chinese. */
export const GROUP_LABEL: Record<PaletteGroup, string> = {
  action: '常用操作',
  'goto-node': '跳转到节点',
  switch: '切换工作流 / 运行历史',
};

/** Group order for the empty-query listing and for tie-breaking equal scores. */
const GROUP_ORDER: Record<PaletteGroup, number> = {
  action: 0,
  'goto-node': 1,
  switch: 2,
};

/**
 * Score one command against the lower-cased needle.
 *
 * A title hit always outranks a keyword-only hit: 100/80/60 for an exact, prefix or
 * substring title match versus 20 for a keyword match. `0` means "no match".
 */
function scoreCommand(command: PaletteCommand, needle: string): number {
  const title = command.title.toLowerCase();
  if (title === needle) return 100;
  if (title.startsWith(needle)) return 80;
  if (title.includes(needle)) return 60;
  if (command.keywords.some((keyword) => keyword.toLowerCase().includes(needle))) return 20;
  return 0;
}

/**
 * Filter and order commands for the current query.
 *
 * An empty query returns everything in group order, preserving each group's authored order.
 * A non-empty query keeps only hits, ranked by score (so title matches lead), ties broken by
 * group order and then original position. No hits means an empty list, which the palette
 * renders as "no results".
 */
export function filterCommands(
  commands: readonly PaletteCommand[],
  query: string,
): PaletteCommand[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') {
    return [...commands].sort((a, b) => GROUP_ORDER[a.group] - GROUP_ORDER[b.group]);
  }

  return commands
    .map((command, index) => ({ command, index, score: scoreCommand(command, needle) }))
    .filter((entry) => entry.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        GROUP_ORDER[a.command.group] - GROUP_ORDER[b.command.group] ||
        a.index - b.index,
    )
    .map((entry) => entry.command);
}
