import { useEffect, useMemo, useRef, useState } from 'react';
import { MEDIA_LABEL_ZH, type DataTypeSpec, type MediaKind } from '@secondloop/core';
import type { SkillOption } from './skill-variant.js';
import {
  filterSkills,
  groupSkillsForArtifact,
  orderMediaForStep,
} from './node-creation.js';
import type { NodeCreationDirection, RankedSkill, SkillGroups } from './node-creation.js';
import { CardIcon } from './icons.js';

/**
 * The picker a drag-off-a-card opens on the empty canvas.
 *
 * The direction is decided before the popover appears — an artifact can only be followed by a
 * step and a step only by an artifact — so this component never asks "what kind of node", it
 * only asks "which one". For a step it lists skills, grouped so the ones that can actually
 * read the upstream artifact sit on top; for an artifact it lists the media the contract
 * allows, with the step's own output media recommended first.
 *
 * Every media name this panel prints comes from `MEDIA_LABEL_ZH`, the same map the
 * refused-drop toast reads through `describeConnectionCheck`: the filter hint and the toast
 * describe the same fact, so they must say it the same way. `MEDIA_LABEL` (the format-style
 * name) stays behind for naming the artifact node itself, where 「Markdown」 is the format the
 * card holds rather than a medium a person picks.
 *
 * It floats at the drop point in viewport coordinates (`position: fixed`) because the drop
 * happened against the window, not against a canvas coordinate the popover could reuse while
 * the canvas is panned or zoomed.
 */
export interface NodeCreatorPopoverProps {
  direction: NodeCreationDirection;
  /** Where the pointer was released, in viewport pixels. */
  anchor: { x: number; y: number };
  /** The upstream artifact's type, used to rank skills; null when the source is unknown. */
  upstream: DataTypeSpec | null;
  /**
   * The source step's output media, used to recommend a media when building an artifact.
   * Absent/null keeps the design's media order.
   */
  stepOutputMedia?: MediaKind | null;
  skills: readonly SkillOption[];
  onChooseSkill(skill: SkillOption): void;
  onChooseMedia(media: MediaKind): void;
  onCancel(): void;
}

export function NodeCreatorPopover(props: NodeCreatorPopoverProps) {
  const {
    direction,
    anchor,
    upstream,
    stepOutputMedia,
    skills,
    onChooseSkill,
    onChooseMedia,
    onCancel,
  } = props;
  const [query, setQuery] = useState('');
  const panelRef = useRef<HTMLDivElement>(null);

  // A click anywhere off the panel means the operator moved on, so the picker dismisses
  // without a mutation — the same outcome as Escape. `pointerdown` (not `click`) so it fires
  // before the canvas starts its own gesture on the press.
  useEffect(() => {
    function onDown(event: PointerEvent) {
      if (panelRef.current !== null && !panelRef.current.contains(event.target as Node)) onCancel();
    }
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [onCancel]);

  // Nudge the panel back on screen when the drop is near an edge, so it is never half-cut.
  const offset = useMemo(() => {
    const width = 300;
    const height = direction === 'artifact_to_step' ? 380 : 260;
    const margin = 8;
    const x = Math.min(anchor.x, window.innerWidth - width - margin);
    const y = Math.min(anchor.y, window.innerHeight - height - margin);
    return { x: Math.max(margin, x), y: Math.max(margin, y) };
  }, [anchor.x, anchor.y, direction]);

  return (
    <div
      ref={panelRef}
      className="fixed z-50 w-[300px] rounded-lg border border-border bg-surface-raised floating-shadow"
      style={{ left: offset.x, top: offset.y }}
      role="dialog"
      aria-label={direction === 'artifact_to_step' ? '选择技能' : '选择产物类型'}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      {direction === 'artifact_to_step' ? (
        <SkillPicker
          query={query}
          onQueryChange={setQuery}
          upstream={upstream}
          skills={skills}
          onChoose={onChooseSkill}
        />
      ) : (
        <MediaPicker stepOutputMedia={stepOutputMedia ?? null} onChoose={onChooseMedia} />
      )}
    </div>
  );
}

/** Keep only the ranked entries whose skill survives a search-query filter. */
function filterRanked(list: readonly RankedSkill[], query: string): RankedSkill[] {
  const allowed = new Set(filterSkills(list.map((entry) => entry.skill), query).map((skill) => skill.skillId));
  return list.filter((entry) => allowed.has(entry.skill.skillId));
}

function SkillPicker(props: {
  query: string;
  onQueryChange(next: string): void;
  upstream: DataTypeSpec | null;
  skills: readonly SkillOption[];
  onChoose(skill: SkillOption): void;
}) {
  const [showOthers, setShowOthers] = useState(false);
  const groups = useMemo<SkillGroups>(() => {
    const grouped = groupSkillsForArtifact(props.upstream, props.skills);
    return {
      compatible: filterRanked(grouped.compatible, props.query),
      needsTweak: filterRanked(grouped.needsTweak, props.query),
      others: filterRanked(grouped.others, props.query),
    };
  }, [props.upstream, props.skills, props.query]);

  const total = groups.compatible.length + groups.needsTweak.length + groups.others.length;
  const filterHint =
    props.upstream === null
      ? '按名称筛选技能'
      : `仅显示可接收『${MEDIA_LABEL_ZH[props.upstream.media]}』的技能`;

  return (
    <div className="flex max-h-[370px] flex-col">
      <div className="border-b border-border p-space-sm">
        <p className="mb-1.5 text-label-sm text-text-muted">{filterHint}</p>
        <input
          autoFocus
          type="search"
          value={props.query}
          onChange={(event) => props.onQueryChange(event.target.value)}
          placeholder="搜索技能"
          aria-label="搜索技能"
          className="h-8 w-full rounded border border-border bg-surface px-2 text-body-sm"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {total === 0 ? (
          <p className="px-space-sm py-2 text-body-sm text-text-muted">没有匹配的技能</p>
        ) : (
          <>
            <SkillSection
              title="完全匹配"
              tone="compatible"
              entries={groups.compatible}
              onChoose={props.onChoose}
            />
            <SkillSection
              title="需微调字段"
              tone="warning"
              entries={groups.needsTweak}
              onChoose={props.onChoose}
            />
            {groups.others.length === 0 ? null : (
              <div>
                <button
                  type="button"
                  className="flex w-full items-center justify-between px-space-sm py-1.5 text-left font-label-sm text-label-sm text-text-muted hover:bg-surface-sunken"
                  onClick={() => setShowOthers((open) => !open)}
                >
                  <span>{`其他技能 (${String(groups.others.length)})`}</span>
                  <span aria-hidden="true">{showOthers ? '收起' : '展开'}</span>
                </button>
                {showOthers ? (
                  <ul>
                    {groups.others.map((entry) => (
                      <SkillRow key={entry.skill.skillId} entry={entry} onChoose={props.onChoose} />
                    ))}
                  </ul>
                ) : null}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function SkillSection(props: {
  title: string;
  tone: 'compatible' | 'warning';
  entries: readonly RankedSkill[];
  onChoose(skill: SkillOption): void;
}) {
  if (props.entries.length === 0) return null;
  const badge =
    props.tone === 'compatible'
      ? 'text-success-ink bg-success-soft'
      : 'text-warning-ink bg-warning-soft';
  return (
    <div>
      <div className="flex items-center gap-1.5 px-space-sm pb-0.5 pt-1.5">
        <span className={`rounded-[4px] px-1.5 py-0.5 font-label-sm text-label-sm ${badge}`}>
          {props.title}
        </span>
        <span className="text-label-sm text-text-muted">{props.entries.length}</span>
      </div>
      <ul>
        {props.entries.map((entry) => (
          <SkillRow key={entry.skill.skillId} entry={entry} onChoose={props.onChoose} />
        ))}
      </ul>
    </div>
  );
}

function SkillRow(props: { entry: RankedSkill; onChoose(skill: SkillOption): void }) {
  const { skill } = props.entry;
  return (
    <li>
      <button
        type="button"
        className="flex w-full items-start gap-2 px-space-sm py-1.5 text-left hover:bg-surface-sunken"
        onClick={() => props.onChoose(skill)}
      >
        <span className="mt-0.5 shrink-0 text-text-muted" aria-hidden="true">
          <CardIcon name="auto_awesome" size={14} />
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="text-body-sm text-text-primary">{skill.name}</span>
          {skill.description === undefined ? null : (
            <span className="line-clamp-1 text-label-sm text-text-muted">{skill.description}</span>
          )}
        </span>
      </button>
    </li>
  );
}

function MediaPicker(props: {
  stepOutputMedia: MediaKind | null;
  onChoose(media: MediaKind): void;
}) {
  const ordered = useMemo(() => orderMediaForStep(props.stepOutputMedia), [props.stepOutputMedia]);
  const recommended = ordered[0];
  return (
    <div className="flex flex-col">
      <div className="border-b border-border px-space-sm py-1.5 text-label-md text-text-secondary">
        选择产物类型
      </div>
      <div className="grid grid-cols-2 gap-1 p-space-sm">
        {ordered.map((media) => {
          const isRecommended = media === recommended && props.stepOutputMedia !== null;
          return (
            <button
              key={media}
              type="button"
              className={`flex items-center justify-between gap-1 rounded border px-2 py-1.5 text-body-sm ${
                isRecommended
                  ? 'border-success bg-success-soft text-success-ink'
                  : `border-border text-text-primary hover:bg-surface-sunken ${
                      props.stepOutputMedia === null ? '' : 'opacity-70'
                    }`
              }`}
              onClick={() => props.onChoose(media)}
            >
              <span>{MEDIA_LABEL_ZH[media]}</span>
              {isRecommended ? (
                <span className="rounded-[4px] bg-success-solid px-1 py-0.5 font-label-sm text-label-sm text-white">
                  推荐
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

