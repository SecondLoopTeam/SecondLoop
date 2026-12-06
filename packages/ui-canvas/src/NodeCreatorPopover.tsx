import { useEffect, useMemo, useRef, useState } from 'react';
import type { DataTypeSpec, MediaKind } from '@secondloop/core';
import type { SkillOption } from './skill-variant.js';
import {
  MEDIA_LABEL,
  MEDIA_OPTIONS,
  filterSkills,
  rankSkillsForArtifact,
} from './node-creation.js';
import type { NodeCreationDirection } from './node-creation.js';

/**
 * The picker a drag-off-a-card opens on the empty canvas.
 *
 * The direction is decided before the popover appears — an artifact can only be followed by a
 * step and a step only by an artifact — so this component never asks "what kind of node", it
 * only asks "which one". For a step it lists skills, ranked so the ones that can read the
 * upstream artifact sit on top; for an artifact it lists the seven media the contract allows.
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
  skills: readonly SkillOption[];
  onChooseSkill(skill: SkillOption): void;
  onChooseMedia(media: MediaKind): void;
  onCancel(): void;
}

export function NodeCreatorPopover(props: NodeCreatorPopoverProps) {
  const { direction, anchor, upstream, skills, onChooseSkill, onChooseMedia, onCancel } = props;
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
    const width = 280;
    const height = direction === 'artifact_to_step' ? 340 : 240;
    const margin = 8;
    const x = Math.min(anchor.x, window.innerWidth - width - margin);
    const y = Math.min(anchor.y, window.innerHeight - height - margin);
    return { x: Math.max(margin, x), y: Math.max(margin, y) };
  }, [anchor.x, anchor.y, direction]);

  return (
    <div
      ref={panelRef}
      className="fixed z-50 w-[280px] rounded-lg border border-border bg-surface-raised floating-shadow"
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
        <MediaPicker onChoose={onChooseMedia} />
      )}
    </div>
  );
}

function SkillPicker(props: {
  query: string;
  onQueryChange(next: string): void;
  upstream: DataTypeSpec | null;
  skills: readonly SkillOption[];
  onChoose(skill: SkillOption): void;
}) {
  const ranked = useMemo(
    () => filterSkills(rankSkillsForArtifact(props.upstream, props.skills).map((r) => r.skill), props.query),
    [props.upstream, props.skills, props.query],
  );
  return (
    <div className="flex max-h-[328px] flex-col">
      <div className="border-b border-border p-space-sm">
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
      <ul className="min-h-0 flex-1 overflow-y-auto py-1">
        {ranked.length === 0 ? (
          <li className="px-space-sm py-2 text-body-sm text-text-muted">没有匹配的技能</li>
        ) : (
          ranked.map((skill) => (
            <li key={skill.skillId}>
              <button
                type="button"
                className="flex w-full flex-col items-start gap-0.5 px-space-sm py-1.5 text-left hover:bg-surface-sunken"
                onClick={() => props.onChoose(skill)}
              >
                <span className="text-body-sm text-text-primary">{skill.name}</span>
                {skill.description === undefined ? null : (
                  <span className="line-clamp-2 text-label-sm text-text-muted">
                    {skill.description}
                  </span>
                )}
              </button>
            </li>
          ))
        )}
      </ul>
    </div>
  );
}

function MediaPicker(props: {
  onChoose(media: MediaKind): void;
}) {
  return (
    <div className="flex flex-col">
      <div className="border-b border-border px-space-sm py-1.5 text-label-md text-text-secondary">
        选择产物类型
      </div>
      <div className="grid grid-cols-2 gap-1 p-space-sm">
        {MEDIA_OPTIONS.map((media) => (
          <button
            key={media}
            type="button"
            className="rounded border border-border px-2 py-1.5 text-body-sm text-text-primary hover:bg-surface-sunken"
            onClick={() => props.onChoose(media)}
          >
            {MEDIA_LABEL[media]}
          </button>
        ))}
      </div>
    </div>
  );
}
