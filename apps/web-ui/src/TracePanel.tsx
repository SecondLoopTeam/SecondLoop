import type { CanvasStreamEvent, NodeTraceResponse, RunView } from '@secondloop/core';
import { useEffect, useState } from 'react';
import { getNodeTrace } from './api.js';
import { Icon } from './icons/Icon.js';

/**
 * The expert drill-down: one node's raw event log.
 *
 * Only opened from the detail LOD, because that is the only tier where an operator has
 * already decided this node is the interesting one.
 */

export interface TracePanelProps {
  run: RunView | null;
  nodeId: string | null;
  onClose(): void;
}

const VISIBLE_EVENTS = 200;

export function TracePanel({ run, nodeId, onClose }: TracePanelProps) {
  const [trace, setTrace] = useState<NodeTraceResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Only the identity of the run matters here: the view object is replaced on every
  // refetch, and re-requesting the trace each time would turn a live run into a poll.
  const runId = run?.runId ?? null;

  useEffect(() => {
    if (runId === null || nodeId === null) {
      setTrace(null);
      setError(null);
      return;
    }

    let active = true;
    setLoading(true);
    setError(null);

    getNodeTrace(runId, nodeId)
      .then((next) => {
        if (active) setTrace(next);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [runId, nodeId]);

  if (nodeId === null) return null;

  const events = trace?.events.slice(-VISIBLE_EVENTS) ?? [];

  return (
    <div
      role="dialog"
      aria-label={`${nodeId} 的事件日志`}
      className="fixed inset-y-0 right-0 z-50 flex w-[440px] flex-col border-l border-border bg-surface"
    >
      <header className="flex shrink-0 items-center justify-between border-b border-border px-space-lg py-space-md">
        <div className="flex items-center gap-1.5">
          <Icon name="data_object" size={16} className="text-accent" />
          <h2 className="font-title-md text-title-md text-text-primary">事件日志</h2>
          <span className="font-mono-sm text-mono-sm text-text-muted">{nodeId}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭事件日志"
          className="flex h-6 w-6 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
        >
          <Icon name="close" size={15} />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-space-md">
        {loading ? (
          <p className="font-body-sm text-body-sm text-text-muted">正在读取事件…</p>
        ) : null}
        {error === null ? null : (
          <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
            {error}
          </p>
        )}
        {!loading && error === null && events.length === 0 ? (
          <p className="font-body-sm text-body-sm text-text-muted">这个节点还没有记录任何事件。</p>
        ) : null}

        <ol className="space-y-1">
          {events.map((event) => (
            <li
              key={event.seq}
              className="rounded-lg border border-border/60 bg-surface-sunken px-2 py-1.5"
            >
              <div className="flex items-center gap-1.5">
                <span className="font-mono-sm text-mono-sm text-text-muted">#{event.seq}</span>
                <span className="rounded bg-accent-soft/50 px-1 font-label-sm text-label-sm text-accent">
                  {event.kind}
                </span>
                <span className="font-mono-sm text-mono-sm text-text-muted">a{event.attempt}</span>
              </div>
              <pre className="mt-1 whitespace-pre-wrap break-words font-mono-sm text-mono-sm leading-relaxed text-text-secondary">
                {describe(event)}
              </pre>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

function describe(event: CanvasStreamEvent): string {
  const entries = Object.entries(event.payload);
  if (entries.length === 0) return '(no payload)';
  return entries.map(([key, value]) => `${key}: ${stringify(value)}`).join('\n');
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value.length > 400 ? `${value.slice(0, 400)}…` : value;
  // The lib types say `string`, but `JSON.stringify` really returns `undefined` for
  // values it cannot represent (undefined, functions, symbols).
  const encoded: string | undefined = JSON.stringify(value);
  return encoded === undefined ? String(value) : encoded;
}
