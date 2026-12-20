import { useEffect, useRef, useState } from 'react';
import type { GraphIR, GraphNode } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';

/**
 * The dashed draft preview (1B), drawn as an independent overlay.
 *
 * It deliberately does *not* feed `Canvas`: `Canvas` memoises the whole graph into React Flow
 * nodes and re-runs the async, whole-graph ELK layout every time `graph`/`positions` change,
 * which flickers and costs O(n²) when a draft grows batch by batch. Instead this overlay reads
 * the accumulated draft directly and lays it out synchronously in layers, so a progressive
 * draft grows smoothly and never disturbs the real canvas underneath.
 */

const NODE_WIDTH = 236;
const NODE_HEIGHT = 96;
const GAP_X = 96;
const GAP_Y = 40;

export interface DraftLayout {
  positions: Record<string, { x: number; y: number }>;
  width: number;
  height: number;
}

/**
 * Lay the draft out left-to-right by topological depth, synchronously.
 *
 * Longest-path depth puts each node one column to the right of its deepest upstream so the
 * flow reads left to right. A cycle (which a mid-repair draft can briefly contain) is capped
 * rather than looping forever. This is a preview layout, not the canvas layout: it never
 * needs to be pixel-identical to the final `layoutGraph`.
 */
export function layoutDraftGraph(graph: GraphIR): DraftLayout {
  const order = graph.nodes.map((node) => node.id);
  const depth = new Map<string, number>();
  for (const id of order) depth.set(id, 0);

  const sequencing = graph.edges.filter((edge) => edge.kind !== 'branch' && edge.kind !== 'loop');
  // Relaxation bounded by node count: a DAG settles within |V| passes; a cycle stops at the cap.
  for (let pass = 0; pass < order.length; pass += 1) {
    let changed = false;
    for (const edge of sequencing) {
      const sourceDepth = depth.get(edge.source);
      const targetDepth = depth.get(edge.target);
      if (sourceDepth === undefined || targetDepth === undefined) continue;
      if (targetDepth < sourceDepth + 1 && sourceDepth + 1 <= order.length) {
        depth.set(edge.target, sourceDepth + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const rowCount = new Map<number, number>();
  const positions: Record<string, { x: number; y: number }> = {};
  let maxDepth = 0;
  let maxRows = 0;
  for (const id of order) {
    const d = depth.get(id) ?? 0;
    const row = rowCount.get(d) ?? 0;
    rowCount.set(d, row + 1);
    positions[id] = { x: d * (NODE_WIDTH + GAP_X), y: row * (NODE_HEIGHT + GAP_Y) };
    maxDepth = Math.max(maxDepth, d);
    maxRows = Math.max(maxRows, row + 1);
  }

  return {
    positions,
    width: maxDepth * (NODE_WIDTH + GAP_X) + NODE_WIDTH,
    height: maxRows * (NODE_HEIGHT + GAP_Y),
  };
}

export interface DraftConflicts {
  nodeIds: Set<string>;
  edgeIds: Set<string>;
}

/**
 * Resolve which draft nodes/edges a validation round marked as conflicting.
 *
 * The backend reports conflicts as human-readable strings; treating a conflict as matching a
 * node when it names the id *or* the label keeps the highlight robust to either form, and an
 * edge is conflicting when it is named or when either endpoint is.
 */
export function resolveDraftConflicts(
  graph: GraphIR,
  conflicts: readonly string[],
): DraftConflicts {
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  const text = conflicts.join(' \u0000 ');
  if (text.trim() === '') return { nodeIds, edgeIds };

  for (const node of graph.nodes) {
    if (conflicts.some((c) => c === node.id || c.includes(node.id) || c.includes(node.label))) {
      nodeIds.add(node.id);
    }
  }
  for (const edge of graph.edges) {
    if (
      conflicts.some((c) => c === edge.id || c.includes(edge.id)) ||
      nodeIds.has(edge.source) ||
      nodeIds.has(edge.target)
    ) {
      edgeIds.add(edge.id);
    }
  }
  return { nodeIds, edgeIds };
}

function nodeIcon(node: GraphNode): 'description' | 'smart_toy' {
  return node.nodeType === 'artifact' ? 'description' : 'smart_toy';
}

function nodeSubtitle(node: GraphNode): string {
  if (node.nodeType === 'artifact') return '入口 / 产物';
  if (node.kind === 'light') return '轻量步骤';
  return node.skillRef?.skillId ?? '步骤';
}

export function DraftGraphOverlay(props: {
  graph: GraphIR | null;
  conflicts: readonly string[];
  round: number;
  paused?: boolean;
  showHint?: boolean;
}) {
  const layout = props.graph === null ? null : layoutDraftGraph(props.graph);
  const resolved = props.graph === null ? null : resolveDraftConflicts(props.graph, props.conflicts);
  const showHint = props.showHint !== false;

  // Fit the whole draft into the viewport. A 4-step bipartite graph is wide; without scaling
  // the outer `overflow-hidden` clipped the left/right nodes at 1280/1440. We scale down to fit
  // (never up), measured against the container so any viewport works.
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const layoutWidth = layout?.width ?? 0;
  const layoutHeight = layout?.height ?? 0;
  useEffect(() => {
    const node = containerRef.current;
    if (node === null || layoutWidth <= 0 || layoutHeight <= 0) return;
    const compute = (): void => {
      const width = node.clientWidth;
      const height = node.clientHeight;
      if (width <= 0 || height <= 0) return;
      const padding = 48;
      const next = Math.min(1, (width - padding) / layoutWidth, (height - padding) / layoutHeight);
      setScale(next > 0 ? next : 1);
    };
    compute();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(compute);
    observer.observe(node);
    return () => observer.disconnect();
  }, [layoutWidth, layoutHeight]);

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" data-draft-overlay="true">
      {showHint ? (
        <div className="absolute left-1/2 top-4 z-10 -translate-x-1/2">
          <div
            className={`flex items-center gap-2 rounded-full border px-3.5 py-1.5 font-label-md text-label-md shadow-sm backdrop-blur-sm ${
              props.paused
                ? 'border-warning-soft bg-warning-soft/60 text-warning-ink'
                : 'border-border bg-surface/85 text-text-secondary'
            }`}
            data-draft-hint={props.paused ? 'paused' : 'repairing'}
          >
            {props.paused ? (
              <Icon name="warning" size={14} className="text-warning-ink" />
            ) : (
              <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-warning" />
            )}
            <span>
              {props.paused
                ? '未通过最终校验 · 仅草稿预览'
                : '草稿预览 · 校验与自动修复中（通过后自动定型）'}
            </span>
          </div>
        </div>
      ) : null}

      {props.graph === null || layout === null ? null : (
        <div ref={containerRef} className="absolute inset-0 flex items-center justify-center overflow-hidden">
          <div
            className="relative"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `scale(${String(scale)})`,
              transformOrigin: 'center center',
            }}
          >
            <svg
              className="pointer-events-none absolute inset-0 z-0"
              width={layout.width}
              height={layout.height}
              fill="none"
              aria-hidden="true"
            >
              {props.graph.edges.map((edge) => {
                const source = layout.positions[edge.source];
                const target = layout.positions[edge.target];
                if (source === undefined || target === undefined) return null;
                const sx = source.x + NODE_WIDTH;
                const sy = source.y + NODE_HEIGHT / 2;
                const tx = target.x;
                const ty = target.y + NODE_HEIGHT / 2;
                const midX = (sx + tx) / 2;
                const conflicted = resolved?.edgeIds.has(edge.id) ?? false;
                return (
                  <path
                    key={edge.id}
                    className="animate-dash-flow"
                    d={`M ${String(sx)} ${String(sy)} C ${String(midX)} ${String(sy)}, ${String(midX)} ${String(ty)}, ${String(tx)} ${String(ty)}`}
                    stroke={conflicted ? 'var(--sl-warning)' : 'var(--sl-edge-muted)'}
                    strokeWidth={conflicted ? 1.75 : 1.5}
                    strokeDasharray="5 4"
                    data-draft-edge={edge.id}
                    data-conflicted={conflicted ? 'true' : 'false'}
                  />
                );
              })}
            </svg>

            {props.graph.nodes.map((node) => {
              const pos = layout.positions[node.id];
              if (pos === undefined) return null;
              const conflicted = resolved?.nodeIds.has(node.id) ?? false;
              return (
                <div
                  key={node.id}
                  className={`absolute z-10 w-[236px] rounded-xl border-[1.5px] border-dashed p-3 shadow-sm backdrop-blur-[2px] ${
                    conflicted
                      ? 'border-warning bg-surface/85'
                      : 'border-border bg-surface/80'
                  }`}
                  style={{ left: pos.x, top: pos.y }}
                  data-draft-node={node.id}
                  data-conflicted={conflicted ? 'true' : 'false'}
                >
                  <div className="mb-2 flex items-center justify-between">
                    {conflicted ? (
                      <span className="flex items-center gap-1 rounded bg-warning-soft px-1.5 py-0.5 font-label-sm text-label-sm text-warning-ink">
                        <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-warning" />
                        <span>{`第 ${String(Math.max(props.round, 1))} 轮修复中`}</span>
                      </span>
                    ) : (
                      <span className="rounded bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
                        草稿
                      </span>
                    )}
                    <Icon
                      name={nodeIcon(node)}
                      size={15}
                      className={conflicted ? 'text-warning-ink' : 'text-accent'}
                    />
                  </div>
                  <div className="mb-1 font-title-md text-title-md leading-snug text-text-primary">
                    {node.label}
                  </div>
                  <div
                    className={`font-body-sm text-body-sm ${conflicted ? 'text-warning-ink' : 'text-text-secondary'}`}
                  >
                    {nodeSubtitle(node)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
