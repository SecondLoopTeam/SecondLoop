import { useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CardIcon } from './icons.js';
import type { CardIconName } from './icons.js';

/**
 * One row of a card's 「更多 ⋯」 menu.
 *
 * Internal to the canvas package: the menu never leaves `index.ts` unexported, and every
 * click is a plain callback supplied by the card that owns the node.
 */
export interface CardMoreMenuItem {
  key: string;
  label: string;
  icon?: CardIconName;
  title?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Marks a menu item that opens the artifact type switcher, carrying that card's id. */
  triggerId?: string;
  onClick(): void;
}

export interface CardMoreMenuProps {
  /** Viewport rect of the trigger that opened the menu, used for edge clamping. */
  anchorRect?: { left: number; top: number; bottom: number; right: number } | null;
  items: readonly CardMoreMenuItem[];
  onClose(): void;
  /** Identifies this card's trigger so pressing it toggles instead of closing. */
  triggerId?: string;
  ariaLabel?: string;
}

/**
 * The compact fixed-position menu behind 「更多 ⋯」.
 *
 * It follows `NodeContextMenu`'s interaction contract: `fixed` placement clamped inside the
 * viewport, outside `pointerdown` dismiss, and `Escape` dismiss. The trigger is excluded
 * from outside presses so clicking it can toggle the menu closed.
 */
export function CardMoreMenu(props: CardMoreMenuProps) {
  const { anchorRect, items, onClose, triggerId, ariaLabel = '更多操作' } = props;
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function onPointerDown(event: PointerEvent): void {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target) === true) return;
      if (target instanceof Element && triggerId !== undefined) {
        const trigger = target.closest('[data-card-more-trigger]');
        if (trigger !== null && trigger.getAttribute('data-card-more-trigger') === triggerId) return;
      }
      onClose();
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') onClose();
    }
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    // The menu is portalled to `document.body` so `position: fixed` uses the real viewport
    // even inside React Flow's transformed node layer. Any viewport resize or canvas
    // scroll/zoom/pan invalidates the captured anchor rect; dismiss instead of leaving a
    // floating menu detached from its card. `scroll` must be captured because element
    // scroll events do not bubble.
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('wheel', onClose, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('wheel', onClose, true);
    };
  }, [onClose, triggerId]);

  const offset = useMemo(() => {
    const width = 208;
    const height = items.length * 32 + 8;
    const margin = 8;
    const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth;
    const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight;
    const anchorLeft = anchorRect?.left ?? margin;
    const anchorBottom = anchorRect?.bottom ?? margin;
    const left = Math.min(anchorLeft, viewportWidth - width - margin);
    const top = Math.min(anchorBottom + 4, viewportHeight - height - margin);
    return { left: Math.max(margin, left), top: Math.max(margin, top) };
  }, [anchorRect, items.length]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={panelRef}
      role="menu"
      aria-label={ariaLabel}
      data-card-more-menu="true"
      className="floating-shadow fixed z-50 w-[208px] rounded-lg border border-border bg-surface-raised py-1"
      style={{ left: offset.left, top: offset.top }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          role="menuitem"
          data-more-item={item.key}
          disabled={item.disabled === true}
          title={item.title}
          {...(item.triggerId === undefined
            ? {}
            : { 'data-type-switcher-trigger': item.triggerId })}
          className={`flex w-full items-center justify-between gap-3 px-space-sm py-1.5 text-left text-body-sm hover:bg-surface-sunken disabled:opacity-40 ${
            item.danger === true ? 'text-danger-ink' : 'text-text-primary'
          }`}
          onClick={() => {
            if (item.disabled === true) return;
            item.onClick();
            onClose();
          }}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {item.icon === undefined ? null : (
              <CardIcon name={item.icon} size={13} className="shrink-0" />
            )}
            <span className="truncate">{item.label}</span>
          </span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
