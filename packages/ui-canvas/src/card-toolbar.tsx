import { useState } from 'react';
import type { ReactNode } from 'react';
import { CardIcon } from './icons.js';
import type { CardIconName } from './icons.js';
import { CardMoreMenu } from './card-more-menu.js';
import type { CardMoreMenuItem } from './card-more-menu.js';

/** One exposed action button on a card's hover toolbar. */
export interface CardToolbarAction {
  key: string;
  icon: CardIconName;
  label: string;
  title?: string;
  /** Extra spoken description for a tooltip that differs from the visible label. */
  description?: string;
  disabled?: boolean;
  /** Marks the artifact type switcher trigger, carrying that card's id. */
  triggerId?: string;
  active?: boolean;
  onClick(): void;
}

export interface CardToolbarProps {
  actions: readonly CardToolbarAction[];
  /** Everything that did not earn one of the ≤3 exposed slots lives in the 「更多 ⋯」 menu. */
  moreItems?: readonly CardMoreMenuItem[];
  moreOpen?: boolean;
  onMoreOpenChange?(open: boolean): void;
  moreTriggerId?: string;
  /** Hover/selection opacity classes, owned by the card so its group-hover works. */
  visibleClass: string;
  /** Keeps the capsule width bounded so it cannot stretch across a neighbouring card. */
  maxWidthClass?: string;
  /** Optional compact popover rendered above the capsule (e.g. the temporary steer form). */
  panel?: ReactNode;
  ariaLabel?: string;
}

/**
 * The controlled floating action toolbar shared by both card kinds.
 *
 * It renders only the ≤3 exposed actions and an optional 「更多 ⋯」 trigger. The menu is
 * fixed-positioned through `CardMoreMenu`, so its open state stays controlled by the card
 * and can be mutually exclusive with other popovers (the artifact type switcher).
 */
export function CardToolbar(props: CardToolbarProps) {
  const {
    actions,
    moreItems = [],
    moreOpen = false,
    onMoreOpenChange,
    moreTriggerId,
    visibleClass,
    maxWidthClass = 'max-w-[232px]',
    panel,
    ariaLabel = '节点操作',
  } = props;
  const [moreAnchor, setMoreAnchor] = useState<{
    left: number;
    top: number;
    bottom: number;
    right: number;
  } | null>(null);
  const hasMore = moreItems.length > 0 && onMoreOpenChange !== undefined;

  return (
    <div
      data-card-toolbar="true"
      aria-label={ariaLabel}
      className={`nodrag nopan absolute bottom-full left-1/2 z-20 flex w-max ${maxWidthClass} -translate-x-1/2 flex-col items-center whitespace-nowrap pb-2 transition-opacity ${visibleClass}`}
    >
      {panel === undefined ? null : (
        <div className="mb-1 max-w-full whitespace-normal">{panel}</div>
      )}
      <div className="floating-shadow flex max-w-full flex-nowrap items-center gap-0.5 overflow-hidden rounded-[8px] border border-border-step bg-card-artifact px-1 py-1">
        {actions.map((action) => (
          <button
            key={action.key}
            type="button"
            disabled={action.disabled === true}
            title={action.title}
            data-toolbar-action={action.key}
            aria-pressed={action.active === undefined ? undefined : action.active}
            {...(action.description === undefined
              ? {}
              : { 'aria-description': action.description })}
            {...(action.triggerId === undefined
              ? {}
              : { 'data-type-switcher-trigger': action.triggerId })}
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] px-1.5 py-0.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
            onClick={action.onClick}
          >
            <CardIcon name={action.icon} size={13} className="shrink-0" />
            {action.label}
          </button>
        ))}
        {hasMore ? (
          <button
            type="button"
            data-card-more-trigger={moreTriggerId ?? 'true'}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            title="更多操作"
            className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-[4px] px-1.5 py-0.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setMoreAnchor({
                left: rect.left,
                top: rect.top,
                bottom: rect.bottom,
                right: rect.right,
              });
              onMoreOpenChange?.(!moreOpen);
            }}
          >
            <span>更多 ⋯</span>
          </button>
        ) : null}
      </div>
      {hasMore && moreOpen ? (
        <CardMoreMenu
          anchorRect={moreAnchor}
          items={moreItems}
          onClose={() => onMoreOpenChange?.(false)}
          {...(moreTriggerId === undefined ? {} : { triggerId: moreTriggerId })}
        />
      ) : null}
    </div>
  );
}
