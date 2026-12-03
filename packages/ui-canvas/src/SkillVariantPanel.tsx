import { useMemo } from 'react';
import type { StepNode } from '@secondloop/core';
import { SOURCE_LABEL, canPublish, stepSource } from './skill-variant.js';
import type { SkillOption } from './skill-variant.js';

/**
 * The public-skill / draft-variant split, made visible.
 *
 * The one thing this panel exists to prevent is an operator believing they edited a public
 * skill when they edited their own draft. So the two are labelled with different words, the
 * public one carries an explicit "read-only here" note, and the actions are split by what
 * they do to `skills/`: nothing, or a write the confirmation panel names by directory.
 */

export interface SkillVariantPanelProps {
  node: StepNode;
  /** The palette, for the public skill's declared contract. */
  skills: readonly SkillOption[];
  onOpenConfig(): void;
  onFork(): void;
  onPromote(): void;
  onExportLight(): void;
  busy: boolean;
  error: string | null;
}

export function SkillVariantPanel({
  node,
  skills,
  onOpenConfig,
  onFork,
  onPromote,
  onExportLight,
  busy,
  error,
}: SkillVariantPanelProps) {
  const source = stepSource(node);
  const publicSkill = useMemo(
    () =>
      node.skillRef === undefined
        ? undefined
        : skills.find((skill) => skill.skillId === node.skillRef?.skillId),
    [node.skillRef, skills],
  );

  return (
    <section className="slc-panel slc-variant" aria-label="Skill source">
      <header className="slc-panel__head">
        <h2>Skill source</h2>
        <span className={`slc-badge slc-badge--source-${source}`}>{SOURCE_LABEL[source]}</span>
      </header>

      <p className="slc-panel__hint">
        {source === 'public' ? (
          <>
            Running the public skill <code>{node.skillRef?.skillId}</code> v
            {node.skillRef?.skillVersion}. Nothing under <code>skills/</code> changes when you
            edit this step.
          </>
        ) : source === 'variant' ? (
          <>
            Running a copy private to this graph, derived from{' '}
            <code>{node.skillRef?.variant?.baseSkillId}</code> v
            {node.skillRef?.variant?.baseSkillVersion}. The public skill package is unchanged.
          </>
        ) : (
          <>A light step: one prompt, no package, lives only in this draft.</>
        )}
      </p>

      {publicSkill === undefined ? null : (
        <dl className="slc-variant__contract">
          <div>
            <dt>Tier</dt>
            <dd>{publicSkill.executionTier}</dd>
          </div>
          <div>
            <dt>Inputs</dt>
            <dd>
              {publicSkill.inputs.length === 0
                ? 'none'
                : publicSkill.inputs.map((port) => `${port.slot}:${port.dataType.media}`).join(', ')}
            </dd>
          </div>
          <div>
            <dt>Outputs</dt>
            <dd>
              {publicSkill.outputs.length === 0
                ? 'none'
                : publicSkill.outputs.map((port) => `${port.slot}:${port.dataType.media}`).join(', ')}
            </dd>
          </div>
        </dl>
      )}

      <div className="slc-variant__actions">
        <button type="button" onClick={onOpenConfig} disabled={busy}>
          Tune parameters
        </button>
        <span className="slc-panel__hint">Config keys only — no variant is created.</span>
      </div>

      {source === 'light' ? (
        <div className="slc-variant__actions">
          <button type="button" onClick={onOpenConfig} disabled={busy}>
            Edit the prompt
          </button>
          <span className="slc-panel__hint">Still draft-only; nothing is written to skills/.</span>
        </div>
      ) : (
        <div className="slc-variant__actions">
          <button type="button" onClick={onFork} disabled={busy}>
            Change instructions or ports
          </button>
          <span className="slc-panel__hint">
            Forks a copy private to this graph. The public skill is not edited.
          </span>
        </div>
      )}

      {canPublish(node) ? (
        <div className="slc-variant__actions">
          <button
            type="button"
            onClick={source === 'light' ? onExportLight : onPromote}
            disabled={busy}
          >
            {source === 'light' ? 'Export as a public skill' : 'Update the public skill version'}
          </button>
          <span className="slc-panel__hint">
            Writes a new package under <code>skills/</code>. The confirmation panel names it
            before anything lands.
          </span>
        </div>
      ) : null}

      {error === null ? null : <p className="slc-panel__error">{error}</p>}
    </section>
  );
}
