import { useEffect, useMemo, useRef } from 'react';
import type { NodeAction, NodeMenuNode } from './node-actions-types.js';

/**
 * One row of the context menu, before it becomes a button.
 *
 * `shortcut` is a hint only — this component never binds a global key. The shell's
 * keybindings own the real shortcuts; drawing them here is what teaches them.
 */
interface MenuItem {
  key: string;
  label: string;
  shortcut?: string;
  /** Delete reads red: it is the one irreversible item on the list. */
  danger?: boolean;
  /** A two-state item (approval / deliverable) shows its current value inline. */
  toggleOn?: boolean;
  run(): void;
}

const SHORTCUT_ENTER = '⏎';
const SHORTCUT_RENAME = 'F2';
const SHORTCUT_COPY = '⌘D';
const SHORTCUT_DELETE = '⌫';

export interface NodeContextMenuProps {
  /** Where the menu should appear, in viewport pixels. */
  x: number;
  y: number;
  node: NodeMenuNode;
  onAction(action: NodeAction): void;
  onClose(): void;
  /**
   * The rename item opens the in-place editor rather than committing a label, so it cannot
   * be a `NodeAction` (which carries a label). The menu asks the canvas to open the editor;
   * the editor is what eventually emits the `rename` action.
   */
  onRequestRename?(nodeId: string): void;
}

/**
 * Build the item list for a node, strictly by kind.
 *
 * A step and an artifact are different objects with different verbs. A step has no approval
 * point or deliverable flag to switch; an entry artifact has no upstream to run from, so its
 * run buttons are omitted rather than disabled — an item that does nothing is worse than no
 * item.
 */
export function menuItemsForNode(
  node: NodeMenuNode,
  emit: (action: NodeAction) => void,
  requestRename: (nodeId: string) => void,
): MenuItem[] {
  const items: MenuItem[] = [];

  if (node.nodeType === 'step') {
    items.push(
      {
        key: 'open-agent',
        label: '✨ 用 AI 修改此步骤',
        run: () => emit({ kind: 'openAgent', nodeId: node.id }),
      },
      {
        key: 'run',
        label: '单步运行',
        shortcut: SHORTCUT_ENTER,
        run: () => emit({ kind: 'runNode', nodeId: node.id }),
      },
      {
        key: 'rerun-downstream',
        label: '从此处重跑下游',
        run: () => emit({ kind: 'rerunDownstream', nodeId: node.id }),
      },
      { key: 'rename', label: '重命名', shortcut: SHORTCUT_RENAME, run: () => requestRename(node.id) },
      { key: 'copy', label: '复制一份', shortcut: SHORTCUT_COPY, run: () => emit({ kind: 'copy', nodeId: node.id }) },
      {
        key: 'delete',
        label: '删除节点',
        shortcut: SHORTCUT_DELETE,
        danger: true,
        run: () => emit({ kind: 'delete', nodeId: node.id }),
      },
    );
    return items;
  }

  // Artifact. The run-type items only make sense when a step feeds it.
  const isEntry = node.isEntry === true || node.producerStepId === undefined;
  if (!isEntry) {
    items.push(
      {
        key: 'run',
        label: '单步运行',
        shortcut: SHORTCUT_ENTER,
        run: () => emit({ kind: 'runNode', nodeId: node.id }),
      },
      {
        key: 'rerun-downstream',
        label: '从此处重跑下游',
        run: () => emit({ kind: 'rerunDownstream', nodeId: node.id }),
      },
    );
  }
  items.push(
    { key: 'rename', label: '重命名', shortcut: SHORTCUT_RENAME, run: () => requestRename(node.id) },
    { key: 'copy', label: '复制一份', shortcut: SHORTCUT_COPY, run: () => emit({ kind: 'copy', nodeId: node.id }) },
    {
      key: 'approval',
      label: '设为审批点',
      toggleOn: node.requiresApproval === true,
      run: () => emit({ kind: 'toggleApproval', nodeId: node.id, next: node.requiresApproval !== true }),
    },
    {
      key: 'deliverable',
      label: '标为交付物',
      toggleOn: node.deliverable === true,
      run: () => emit({ kind: 'toggleDeliverable', nodeId: node.id, next: node.deliverable !== true }),
    },
    {
      key: 'delete',
      label: '删除节点',
      shortcut: SHORTCUT_DELETE,
      danger: true,
      run: () => emit({ kind: 'delete', nodeId: node.id }),
    },
  );
  return items;
}

/**
 * The compact node context menu.
 *
 * It owns nothing but its own item list: every click turns into `onAction` (or the rename
 * request) and a close. It never mutates, never reads runtime state, and never reorders the
 * graph — the shell does all of that.
 */
export function NodeContextMenu(props: NodeContextMenuProps) {
  const { x, y, node, onAction, onClose } = props;
  const panelRef = useRef<HTMLDivElement>(null);

  const items = useMemo(
    () =>
      menuItemsForNode(node, onAction, (nodeId) => {
        props.onRequestRename?.(nodeId);
        onClose();
      }),
    [node, onAction, onClose, props.onRequestRename],
  );

  // A press off the panel dismisses it, the same as Escape. `pointerdown` so it fires before
  // the canvas starts its own gesture on the press.
  useEffect(() => {
    function onDown(event: PointerEvent) {
      if (panelRef.current !== null && !panelRef.current.contains(event.target as Node)) onClose();
    }
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [onClose]);

  // Keep the menu on screen when the right-click lands near an edge.
  const offset = useMemo(() => {
    const width = 208;
    const height = items.length * 32 + 8;
    const margin = 8;
    const left = Math.min(x, window.innerWidth - width - margin);
    const top = Math.min(y, window.innerHeight - height - margin);
    return { left: Math.max(margin, left), top: Math.max(margin, top) };
  }, [x, y, items.length]);

  return (
    <div
      ref={panelRef}
      role="menu"
      aria-label="节点操作"
      className="fixed z-50 w-[208px] rounded-lg border border-border bg-surface-raised py-1 floating-shadow"
      style={{ left: offset.left, top: offset.top }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          role="menuitem"
          className={`flex w-full items-center justify-between gap-3 px-space-sm py-1.5 text-left text-body-sm hover:bg-surface-sunken ${
            item.danger === true ? 'text-danger-ink' : 'text-text-primary'
          }`}
          onClick={() => item.run()}
        >
          <span className="flex items-center gap-1.5">{item.label}</span>
          {item.toggleOn !== undefined ? (
            <span
              className={`inline-flex items-center gap-1 font-label-sm text-label-sm ${
                item.toggleOn ? 'text-success-ink' : 'text-text-muted'
              }`}
            >
              {item.toggleOn ? '已开启' : '已关闭'}
            </span>
          ) : item.shortcut === undefined ? null : (
            <span className="font-mono-sm text-mono-sm text-text-muted">{item.shortcut}</span>
          )}
        </button>
      ))}
    </div>
  );
}
