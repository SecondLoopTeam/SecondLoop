import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ApprovalDecision, DataTypeSpec, MediaKind } from '@secondloop/core';
import { checkpointScope, useDecisionKeys } from './approval-key.js';
import { artifactPreviewView, isManualArtifact, typeBadgeLabel } from './artifact-preview.js';
import { useCanvasRuntime } from './canvas-context.js';
import type { ArtifactFlowNode } from './graph-to-flow.js';
import { StreamProgress } from './StreamProgress.js';

/**
 * An artifact, drawn as a card whose body *is* the artifact.
 *
 * The M1 card stood for "one skill execution". This one stands for a piece of data: what it
 * is (type badges), what it currently holds (a real preview), and what a human may do to it
 * (approve, adopt, reject, branch-select, retype). The step that produced it is a separate
 * card, because "the work" and "the thing the work made" fail, retry and get approved
 * independently.
 *
 * The three LOD tiers answer three questions: *what is this* (overview), *what does it hold*
 * (standard), *why does it hold that* (detail, which adds the hash and the attempt).
 */

const STATE_LABEL: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  waiting_approval: 'Waiting for approval',
  succeeded: 'Succeeded',
  failed: 'Failed',
  aborted: 'Aborted',
  skipped: 'Skipped',
};

const MEDIA_OPTIONS: MediaKind[] = ['markdown', 'text', 'json', 'image', 'audio', 'video', 'bundle'];

function statusOf(state: string): 'idle' | 'busy' | 'waiting' | 'ok' | 'bad' {
  switch (state) {
    case 'running':
      return 'busy';
    case 'waiting_approval':
      return 'waiting';
    case 'succeeded':
      return 'ok';
    case 'failed':
    case 'aborted':
      return 'bad';
    default:
      return 'idle';
  }
}

export function ArtifactCard(props: NodeProps<ArtifactFlowNode>) {
  const { id, data } = props;
  const runtime = useCanvasRuntime();
  const { runId, lod, runtimes, streams, previews, previewErrors, onLoadPreview } = runtime;
  const node = runtimes[id];
  const stream = streams[id];
  const preview = previews[id];
  const [rejecting, setRejecting] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [editingType, setEditingType] = useState(false);

  const state = node?.state ?? 'queued';
  const status = statusOf(state);
  const attempt = node?.attempt ?? 0;
  const isWaiting = node?.awaitingApproval === true || state === 'waiting_approval';
  const branchCandidates = node?.branchCandidates ?? [];
  const keyFor = useDecisionKeys(checkpointScope(runId ?? '', id, attempt));

  // Only the media kinds whose body is worth fetching are fetched: a bundle's card shows
  // metadata, and asking the server for its bytes would be a large download to display a
  // file size the envelope already carries.
  const wantsPreview = data.media === 'markdown' || data.media === 'text' || data.media === 'json';
  const artifactId = node?.artifact?.artifactId;
  useEffect(() => {
    if (!wantsPreview) return;
    if (artifactId === undefined) return;
    if (preview !== undefined || previewErrors[id] !== undefined) return;
    onLoadPreview(id);
  }, [wantsPreview, artifactId, preview, previewErrors, id, onLoadPreview]);

  const view = useMemo(
    () =>
      artifactPreviewView({
        media: data.media,
        sizeBytes: node?.artifact?.sizeBytes ?? 0,
        ...(node?.artifactUrl === undefined ? {} : { artifactUrl: node.artifactUrl }),
        preview: preview ?? null,
        previewError: previewErrors[id] ?? null,
        loading: wantsPreview && node?.artifact !== undefined && preview === undefined,
        textLines: lod === 'detail' ? 12 : lod === 'standard' ? 5 : 2,
      }),
    [data.media, node?.artifact, node?.artifactUrl, preview, previewErrors, id, wantsPreview, lod],
  );

  const decide = useCallback(
    (decision: ApprovalDecision, selectedBranchNodeId?: string, revision?: string) => {
      runtime.onDecision(id, decision, {
        idempotencyKey: keyFor(decision, selectedBranchNodeId),
        ...(selectedBranchNodeId === undefined ? {} : { selectedBranchNodeId }),
        ...(revision === undefined || revision.trim().length === 0
          ? {}
          : { revisionInstruction: revision.trim() }),
      });
    },
    [id, keyFor, runtime],
  );

  const applyType = useCallback(
    (patch: Partial<DataTypeSpec>) => {
      const next: DataTypeSpec = {
        media: data.media,
        cardinality: data.cardinality,
        ...(data.semanticTag === undefined ? {} : { semanticTag: data.semanticTag }),
        ...(data.requiredFields === undefined ? {} : { requiredFields: data.requiredFields }),
        ...patch,
      };
      runtime.onEditArtifactType(id, next);
      setEditingType(false);
    },
    [data, id, runtime],
  );

  const classes = [
    'slc-card',
    'slc-card--artifact',
    `slc-card--${lod}`,
    `slc-card--${status}`,
    `slc-card--type-${data.typeState}`,
    data.ghost ? 'slc-card--ghost' : '',
  ]
    .filter((name) => name.length > 0)
    .join(' ');

  return (
    <article
      className={classes}
      data-node-id={id}
      data-node-kind="artifact"
      data-lod={lod}
      data-type-state={data.typeState}
      aria-label={`${data.label} — ${data.media} artifact, ${STATE_LABEL[state] ?? state}`}
    >
      {/* Left/target and right/source for both node kinds: an artifact feeds a step to its
          right, so a layered left-to-right graph reads as data flowing into work. */}
      <Handle type="target" position={Position.Left} className="slc-handle slc-handle--in" />
      <Handle type="source" position={Position.Right} className="slc-handle slc-handle--out" />

      <header className="slc-card__head">
        <span className={`slc-light slc-light--${status}`} aria-hidden="true" />
        <span className="slc-card__title" title={data.label}>
          {data.label}
        </span>
        {data.entry ? (
          <span className="slc-badge slc-badge--entry" title="Entry material: a run can start here">
            IN
          </span>
        ) : null}
        {data.deliverable ? (
          <span className="slc-badge slc-badge--deliverable" title="Marked as a final deliverable">
            OUT
          </span>
        ) : null}
        {data.requiresApproval ? (
          <span className="slc-badge slc-badge--approval" title="A run parks here for review">
            CP
          </span>
        ) : null}
      </header>

      <p className="slc-card__types">
        {editingType ? (
          <span className="slc-card__type-editor nodrag nopan">
            <select
              aria-label="Artifact media"
              value={data.media}
              onChange={(event) => applyType({ media: event.target.value as MediaKind })}
            >
              {MEDIA_OPTIONS.map((media) => (
                <option key={media} value={media}>
                  {media}
                </option>
              ))}
            </select>
            <select
              aria-label="Artifact cardinality"
              value={data.cardinality}
              onChange={(event) =>
                applyType({ cardinality: event.target.value as DataTypeSpec['cardinality'] })
              }
            >
              <option value="single">one</option>
              <option value="list">list</option>
            </select>
            <button type="button" onClick={() => setEditingType(false)}>
              Close
            </button>
          </span>
        ) : (
          <>
            <span className={`slc-type slc-type--${data.typeState}`}>
              {typeBadgeLabel(data.media, data.cardinality, data.semanticTag)}
            </span>
            <button
              type="button"
              className="slc-card__type-edit nodrag nopan"
              onClick={() => setEditingType(true)}
              title="Change this artifact's declared type. Downstream connections re-check immediately."
            >
              edit type
            </button>
          </>
        )}
      </p>

      {view.kind === 'image' && view.imageUrl !== undefined ? (
        <img className="slc-card__thumb" src={view.imageUrl} alt={node?.artifact?.summary ?? data.label} />
      ) : null}

      {view.kind === 'text' ? (
        view.text === undefined ? (
          <p className="slc-card__thumb-text slc-empty">{view.loading ? 'Loading…' : 'No body yet.'}</p>
        ) : (
          <pre className="slc-card__body">{view.text}</pre>
        )
      ) : null}

      {view.kind === 'json' ? (
        view.json === undefined ? (
          <p className="slc-card__thumb-text slc-empty">
            {view.loading ? 'Loading…' : (view.text ?? 'No body yet.')}
          </p>
        ) : (
          <dl className="slc-card__json">
            {view.json.map((field) => (
              <div key={field.key}>
                <dt title={field.type}>{field.key}</dt>
                <dd>{field.display}</dd>
              </div>
            ))}
          </dl>
        )
      ) : null}

      {view.kind === 'meta' && view.meta !== undefined ? (
        <p className="slc-card__meta-line">
          {view.meta.media} · {view.meta.sizeLabel}
        </p>
      ) : null}

      {view.error === undefined ? null : <p className="slc-card__error">{view.error}</p>}

      <p className="slc-card__state">
        {STATE_LABEL[state] ?? state}
        {stream?.fromCache === true ? (
          <span className="slc-badge slc-badge--cache" title="Reused from the artifact cache; nothing re-ran">
            cached
          </span>
        ) : null}
        {isManualArtifact(node?.artifact) || stream?.edited === true ? (
          <span className="slc-badge slc-badge--manual" title="A human edited this artifact">
            manual
          </span>
        ) : null}
      </p>

      {lod === 'overview' ? null : (
        <>
          {node?.artifact?.summary === undefined ? null : (
            <p className="slc-card__summary">{node.artifact.summary}</p>
          )}
          <StreamProgress stream={stream} compact={lod === 'standard'} />
        </>
      )}

      {node?.error === undefined ? null : <p className="slc-card__error">{node.error}</p>}
      {node?.skipReason === undefined ? null : (
        <p className="slc-card__skip">Skipped: {node.skipReason}</p>
      )}

      {lod === 'detail' ? (
        <dl className="slc-card__meta">
          <div>
            <dt>Attempt</dt>
            <dd>{attempt}</dd>
          </div>
          <div>
            <dt>inputHash</dt>
            <dd title={node?.artifact?.inputHash ?? 'not computed yet'}>
              {node?.artifact === undefined ? '—' : node.artifact.inputHash.slice(0, 12)}
            </dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd>{node?.artifact === undefined ? '—' : `${String(node.artifact.sizeBytes)} B`}</dd>
          </div>
          <div>
            <dt>Artifact</dt>
            <dd title={node?.artifact?.artifactId}>{node?.artifact?.artifactId.slice(0, 12) ?? '—'}</dd>
          </div>
        </dl>
      ) : null}

      {lod === 'overview' ? null : (
        <footer className="slc-card__actions nodrag nopan">
          {isWaiting ? (
            <>
              <button type="button" className="slc-card__approve" onClick={() => decide('approve')}>
                Approve
              </button>
              <button type="button" onClick={() => setRejecting((open) => !open)}>
                Reject &amp; retry
              </button>
            </>
          ) : null}
          {isManualArtifact(node?.artifact) ? (
            <button
              type="button"
              className="slc-card__approve"
              onClick={() => decide('approve')}
              title="Adopt the manual edit"
            >
              Adopt
            </button>
          ) : null}
          <button type="button" onClick={() => runtime.onOpenAgent(id)} title="Edit this node with the agent">
            Agent
          </button>
          {lod === 'detail' ? (
            <button type="button" onClick={() => runtime.onOpenTrace(id)}>
              Trace
            </button>
          ) : null}
        </footer>
      )}

      {lod !== 'overview' && isWaiting && branchCandidates.length > 0 ? (
        <div className="slc-card__branches nodrag nopan">
          <span className="slc-card__branches-label">Pick a branch</span>
          {branchCandidates.map((candidate) => (
            <button key={candidate} type="button" onClick={() => decide('branch_select', candidate)}>
              {candidate}
            </button>
          ))}
        </div>
      ) : null}

      {lod !== 'overview' && rejecting ? (
        <form
          className="slc-card__steer nodrag nopan"
          onSubmit={(event) => {
            event.preventDefault();
            decide('reject', undefined, instruction);
            setInstruction('');
            setRejecting(false);
          }}
        >
          <input
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            placeholder="What should the upstream step change?"
            aria-label="Rejection instruction"
          />
          <button type="submit">Reject</button>
        </form>
      ) : null}
    </article>
  );
}
