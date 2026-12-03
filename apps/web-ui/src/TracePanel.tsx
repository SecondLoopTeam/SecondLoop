import type { CanvasStreamEvent, NodeTraceResponse, RunView } from '@secondloop/core';
import { useEffect, useState } from 'react';
import { getNodeTrace } from './api.js';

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
    <div className="slc-trace" role="dialog" aria-label={`Trace for ${nodeId}`}>
      <header className="slc-trace__head">
        <h2>Trace · {nodeId}</h2>
        <button type="button" onClick={onClose} aria-label="Close trace">
          ×
        </button>
      </header>

      {loading ? <p className="slc-empty">Loading events…</p> : null}
      {error === null ? null : <p className="slc-trace__error">{error}</p>}
      {!loading && error === null && events.length === 0 ? (
        <p className="slc-empty">No events recorded for this node.</p>
      ) : null}

      <ol className="slc-trace__events">
        {events.map((event) => (
          <li key={event.seq} className={`slc-trace__event slc-trace__event--${event.kind}`}>
            <span className="slc-trace__seq">#{event.seq}</span>
            <span className="slc-trace__kind">{event.kind}</span>
            <span className="slc-trace__attempt">a{event.attempt}</span>
            <pre>{describe(event)}</pre>
          </li>
        ))}
      </ol>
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
