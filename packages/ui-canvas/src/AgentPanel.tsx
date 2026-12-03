import { useCallback, useMemo, useState } from 'react';
import type {
  AgentMutateResponse,
  GraphDiff,
  GraphNode,
  TypeDiagnostic,
} from '@secondloop/core';
import { AGENT_MODE_COPY, resolveAgentScope } from './agent-scope.js';
import type { AgentMode } from './agent-scope.js';

/**
 * The node-scoped agent panel.
 *
 * The two intents are a segmented control, not a guess. "Make the cover warmer" means
 * *edit this node's definition* in Design and *tell the running container to redo it* in
 * Runtime; a model asked to infer which one would sometimes rewrite a template the
 * operator wanted left alone. The switch is therefore the input, and `resolveAgentScope`
 * turns it into an `AgentScope` — including refusing Runtime when there is no run to
 * steer.
 *
 * The reply is never applied here. It becomes a `PendingPreview` in the shell, which
 * dry-runs it and shows the diff; only the shell's Apply button writes.
 */

export interface AgentPanelProps {
  nodeId: string;
  nodeLabel: string;
  runId: string | null;
  /** Whether the selected node is a step; runtime steering only makes sense for one. */
  nodeIsStep: boolean;
  busy: boolean;
  error: string | null;
  /** The last reply, kept so its summary and conflicts stay readable. */
  reply: AgentMutateResponse | null;
  onSubmit(scope: ReturnType<typeof resolveAgentScope>, instruction: string, mode: AgentMode): void;
  onClose(): void;
}

export function AgentPanel({
  nodeId,
  nodeLabel,
  runId,
  nodeIsStep,
  busy,
  error,
  reply,
  onSubmit,
  onClose,
}: AgentPanelProps) {
  const [mode, setMode] = useState<AgentMode>('design');
  const [instruction, setInstruction] = useState('');

  const resolved = useMemo(
    () => resolveAgentScope(mode, { kind: 'node', nodeId, runId }),
    [mode, nodeId, runId],
  );

  const submit = useCallback(() => {
    const text = instruction.trim();
    if (text.length === 0 || !resolved.ok) return;
    onSubmit(resolved, text, mode);
    setInstruction('');
  }, [instruction, mode, onSubmit, resolved]);

  return (
    <section className="slc-panel slc-agent" aria-label="Node agent">
      <header className="slc-panel__head">
        <h2>Agent · {nodeLabel}</h2>
        <button type="button" onClick={onClose} aria-label="Close agent panel">
          ×
        </button>
      </header>

      <div className="slc-segmented" role="group" aria-label="Agent scope">
        {(['design', 'runtime'] as const).map((candidate) => (
          <button
            key={candidate}
            type="button"
            className={mode === candidate ? 'is-active' : undefined}
            aria-pressed={mode === candidate}
            onClick={() => setMode(candidate)}
            disabled={candidate === 'runtime' && !nodeIsStep}
            title={
              candidate === 'runtime' && !nodeIsStep
                ? 'Runtime steering reaches a step that is running, not an artifact'
                : AGENT_MODE_COPY[candidate].hint
            }
          >
            {AGENT_MODE_COPY[candidate].label}
          </button>
        ))}
      </div>

      <p className="slc-panel__hint">{AGENT_MODE_COPY[mode].hint}</p>
      {mode === 'runtime' && runId === null ? (
        <p className="slc-panel__error">No run selected; start a run before steering it.</p>
      ) : null}
      {mode === 'runtime' ? (
        <p className="slc-panel__hint">
          A runtime correction never edits the draft: it steers this run's node or re-runs it.
        </p>
      ) : null}

      <form
        className="slc-agent__form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <textarea
          rows={3}
          value={instruction}
          onChange={(event) => setInstruction(event.target.value)}
          placeholder={
            mode === 'design'
              ? 'What should this node do differently?'
              : 'What should this run change?'
          }
          aria-label="Agent instruction"
        />
        <button type="submit" disabled={busy || !resolved.ok}>
          {busy ? 'Thinking…' : 'Ask'}
        </button>
      </form>

      {resolved.ok ? null : <p className="slc-panel__error">{resolved.reason}</p>}
      {error === null ? null : <p className="slc-panel__error">{error}</p>}

      {reply === null ? null : (
        <div className="slc-agent__reply">
          <p className="slc-agent__summary">{reply.summary}</p>
          {reply.steering === undefined ? null : (
            <p className="slc-panel__hint">
              Steering instruction queued for {reply.steering.nodeId} on run{' '}
              {reply.steering.runId}. Nothing was written to the draft.
            </p>
          )}
          {reply.conflicts.length === 0 ? null : (
            <div className="slc-agent__conflicts">
              <h3>Outside this scope</h3>
              <ul>
                {reply.conflicts.map((conflict) => (
                  <li key={conflict}>{conflict}</li>
                ))}
              </ul>
              <p className="slc-panel__hint">
                The agent may not edit neighbours from here. Widen the scope to the whole graph to
                repair them together.
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** One row of the preview panel: what a batch would do to one node. */
export interface DiffNodeRow {
  nodeId: string;
  label: string;
  change: 'added' | 'modified' | 'removed';
  /** The type transition, when the change touched `dataType`. */
  typeChange?: { from: string; to: string };
  variantCreated?: string;
}

function describeType(node: GraphNode): string {
  if (node.nodeType !== 'artifact') {
    return node.outputs.map((port) => `${port.slot}:${port.dataType.media}`).join(', ');
  }
  return node.dataType.semanticTag === undefined
    ? `${node.dataType.media} · ${node.dataType.cardinality}`
    : `${node.dataType.media} · ${node.dataType.cardinality} · ${node.dataType.semanticTag}`;
}

/**
 * Flatten a diff into rows the panel renders.
 *
 * A type change is shown as before/after rather than as "node modified", because the whole
 * point of previewing a type edit is seeing which side moved — and the diagnostics below it
 * are what say whether the move broke a neighbour.
 */
export function diffRows(diff: GraphDiff, current: readonly GraphNode[]): DiffNodeRow[] {
  const rows: DiffNodeRow[] = [];
  const byId = new Map(current.map((node) => [node.id, node]));
  const variants = new Map(diff.variants.map((entry) => [entry.nodeId, entry.variantId]));

  for (const node of diff.addedNodes) {
    rows.push({
      nodeId: node.id,
      label: node.label,
      change: 'added',
      ...(variants.has(node.id) ? { variantCreated: variants.get(node.id) } : {}),
    });
  }
  for (const entry of diff.modifiedNodes) {
    const before = describeType(entry.before);
    const after = describeType(entry.after);
    rows.push({
      nodeId: entry.nodeId,
      label: entry.after.label,
      change: 'modified',
      ...(before === after ? {} : { typeChange: { from: before, to: after } }),
      ...(variants.has(entry.nodeId) ? { variantCreated: variants.get(entry.nodeId) } : {}),
    });
  }
  for (const nodeId of diff.removedNodeIds) {
    rows.push({
      nodeId,
      label: byId.get(nodeId)?.label ?? nodeId,
      change: 'removed',
    });
  }
  return rows;
}

export interface DiffPreviewProps {
  summary?: string;
  label: string;
  diff: GraphDiff;
  graph: readonly GraphNode[];
  diagnostics: readonly TypeDiagnostic[];
  issues: readonly string[];
  conflicts: readonly string[];
  canApply: boolean;
  busy: boolean;
  error: string | null;
  onApply(): void;
  onCancel(): void;
  /** Widens a node-scoped request to the whole graph so neighbours can be repaired. */
  onWiden?(): void;
}

export function DiffPreview({
  summary,
  label,
  diff,
  graph,
  diagnostics,
  issues,
  conflicts,
  canApply,
  busy,
  error,
  onApply,
  onCancel,
  onWiden,
}: DiffPreviewProps) {
  const rows = useMemo(() => diffRows(diff, graph), [diff, graph]);
  const edgeChanges =
    diff.addedEdges.length + diff.removedEdgeIds.length + diff.modifiedEdges.length;

  return (
    <section className="slc-panel slc-diff" aria-label="Pending change">
      <header className="slc-panel__head">
        <h2>Preview</h2>
        <span className="slc-panel__meta">{label}</span>
      </header>

      {summary === undefined ? null : <p className="slc-agent__summary">{summary}</p>}

      <ul className="slc-diff__nodes">
        {rows.length === 0 ? <li className="slc-empty">No node changes.</li> : null}
        {rows.map((row) => (
          <li key={`${row.change}-${row.nodeId}`} className={`slc-diff__row slc-diff__row--${row.change}`}>
            <span className="slc-diff__marker" aria-hidden="true">
              {row.change === 'added' ? '+' : row.change === 'removed' ? '−' : '~'}
            </span>
            <span className="slc-diff__label">{row.label}</span>
            {row.typeChange === undefined ? null : (
              <span className="slc-diff__type">
                {row.typeChange.from} → {row.typeChange.to}
              </span>
            )}
            {row.variantCreated === undefined ? null : (
              <span className="slc-badge slc-badge--source-variant">variant {row.variantCreated}</span>
            )}
          </li>
        ))}
      </ul>

      {edgeChanges === 0 ? null : (
        <p className="slc-diff__edges">
          {diff.addedEdges.length} edge(s) added, {diff.removedEdgeIds.length} removed,{' '}
          {diff.modifiedEdges.length} rewired
        </p>
      )}

      {diff.promotedSkillIds.length === 0 ? null : (
        <p className="slc-diff__promoted">
          Writes public skill packages: {diff.promotedSkillIds.join(', ')}
        </p>
      )}
      {diff.blackboardChanged ? <p className="slc-diff__edges">Blackboard changed.</p> : null}

      {diagnostics.length === 0 ? null : (
        <ul className="slc-diff__diagnostics">
          {diagnostics.map((diagnostic, index) => (
            <li
              key={`${diagnostic.edgeId ?? diagnostic.nodeId ?? 'node'}-${String(index)}`}
              className={`slc-diff__diagnostic slc-diff__diagnostic--${diagnostic.state}`}
            >
              {diagnostic.message}
            </li>
          ))}
        </ul>
      )}

      {issues.length === 0 ? null : (
        <ul className="slc-diff__issues">
          {issues.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      )}

      {conflicts.length === 0 ? null : (
        <div className="slc-diff__conflicts">
          <h3>Neighbours this would break</h3>
          <ul>
            {conflicts.map((conflict) => (
              <li key={conflict}>{conflict}</li>
            ))}
          </ul>
          {onWiden === undefined ? null : (
            <button type="button" onClick={onWiden} disabled={busy}>
              Widen the scope and repair together
            </button>
          )}
        </div>
      )}

      {error === null ? null : <p className="slc-panel__error">{error}</p>}

      <footer className="slc-diff__actions">
        <button type="button" onClick={onApply} disabled={!canApply || busy}>
          Apply
        </button>
        <button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </footer>
      <p className="slc-panel__hint">
        Cancelling discards this preview only: the draft revision does not move.
      </p>
    </section>
  );
}
