import { useMemo } from 'react';
import type { GraphIR, GraphMutation } from '@secondloop/core';
import { analyzeLinking } from './linking.js';
import type { LinkingAction, LinkingReport } from './linking.js';

/**
 * The bidirectional-linking panel.
 *
 * Selecting a node asks one question — "what did my last change break, and what may I do
 * about it?" — and the answer is always a list of *explicit* actions. Nothing here applies
 * itself: a type change never rewrites a neighbour, and a step whose ports moved leaves its
 * old connections on the canvas as red, broken lines rather than deleting them. Deleting an
 * edge is the operator's decision, so it is a button and never a side effect.
 */

export interface LinkingPanelProps {
  graph: GraphIR;
  selectedNodeId: string | null;
  /** The node the operator most recently changed; defaults to the selection. */
  changedNodeId?: string | null;
  onAction(action: LinkingAction): void;
  busy: boolean;
  error: string | null;
}

function nodeLabel(graph: GraphIR, nodeId: string): string {
  return graph.nodes.find((node) => node.id === nodeId)?.label ?? nodeId;
}

export function LinkingPanel({
  graph,
  selectedNodeId,
  changedNodeId,
  onAction,
  busy,
  error,
}: LinkingPanelProps) {
  const subjectId = changedNodeId ?? selectedNodeId;
  const report = useMemo<LinkingReport | null>(
    () => (subjectId === null ? null : analyzeLinking(graph, subjectId)),
    [graph, subjectId],
  );

  const subject = subjectId === null ? undefined : graph.nodes.find((node) => node.id === subjectId);

  return (
    <section className="slc-panel slc-linking" aria-label="Type linking">
      <header className="slc-panel__head">
        <h2>Type linking</h2>
        <span className="slc-panel__meta">
          {report === null ? 'nothing selected' : `${String(report.broken.length)} to fix`}
        </span>
      </header>

      {subject === undefined || report === null ? (
        <p className="slc-empty">Select a card to see which connections its type breaks.</p>
      ) : (
        <>
          <p className="slc-panel__hint">
            Editing <strong>{subject.label}</strong> re-checks every connection it touches. Nothing
            downstream is rewritten until you pick one of these.
          </p>

          {report.broken.length === 0 && report.gaps.length === 0 ? (
            <p className="slc-empty">Every connection around this node still lines up.</p>
          ) : null}

          {report.broken.map((link) => (
            <article className={`slc-link slc-link--${link.state}`} key={link.edgeId}>
              <header className="slc-link__head">
                <span className={`slc-dot slc-dot--${link.state}`} aria-hidden="true" />
                <strong>
                  {nodeLabel(graph, link.artifactNodeId)} → {nodeLabel(graph, link.stepNodeId)}
                </strong>
                <code className="slc-link__slot">{link.slot}</code>
              </header>
              <p className="slc-link__message">{link.message}</p>
              <div className="slc-link__actions">
                {link.actions.map((action) => (
                  <button
                    key={`${action.kind}-${action.nodeId}`}
                    type="button"
                    className={action.kind === 'disconnect' ? 'slc-link__danger' : undefined}
                    disabled={busy}
                    title={action.reason}
                    onClick={() => onAction(action)}
                  >
                    {action.label}
                  </button>
                ))}
              </div>
            </article>
          ))}

          {report.gaps.map((gap) => (
            <article className="slc-link slc-link--gap" key={gap.stepNodeId}>
              <header className="slc-link__head">
                <span className="slc-dot slc-dot--incompatible" aria-hidden="true" />
                <strong>{nodeLabel(graph, gap.stepNodeId)}</strong>
                <code className="slc-link__slot">needs {gap.requiredMedia}</code>
              </header>
              <p className="slc-link__message">
                This step declares no {gap.requiredMedia} output
                {gap.supported.length === 0 ? '' : ` (it produces ${gap.supported.join(', ')})`}, so
                no parameter change can satisfy it.
              </p>
              <div className="slc-link__actions">
                {gap.guidance.map((action) => (
                  <button
                    key={action.kind}
                    type="button"
                    disabled={busy}
                    title={action.reason}
                    onClick={() => onAction(action)}
                  >
                    {action.label}
                  </button>
                ))}
              </div>
            </article>
          ))}

          {error === null ? null : <p className="slc-panel__error">{error}</p>}
        </>
      )}
    </section>
  );
}

/** What one linking action turns into, or `null` when it needs the agent instead. */
export function linkingMutation(action: LinkingAction): GraphMutation | null {
  if (action.kind === 'disconnect') {
    if (action.edgeId === undefined) return null;
    return { kind: 'disconnect', edgeId: action.edgeId };
  }
  if (action.kind === 'sync_neighbour_type') {
    if (action.dataType === undefined) return null;
    return { kind: 'updateArtifactType', nodeId: action.nodeId, dataType: action.dataType };
  }
  // `agent_adapt`, `replace_skill`, `escalate_tier` and `insert_adapter` all need a proposal
  // the agent makes; a hand-built mutation for them would be guessing at a contract.
  return null;
}
