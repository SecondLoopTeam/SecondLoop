import { useEffect, useRef, type ReactNode } from 'react';
import { Icon } from '../icons/Icon.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

export interface SideFormDrawerProps {
  /** The drawer title, e.g. 「添加供应商渠道」. Rendered as the `aria-labelledby` heading. */
  title: ReactNode;
  /**
   * The id the `aria-labelledby` points at. Callers pass a stable value so tests and
   * assistive tech can find the heading; it falls back to a per-instance id.
   */
  titleId?: string;
  /** Optional pill beside the title, e.g. 「语言模型」/「供应商渠道」. */
  badgeLabel?: string;
  onClose(): void;
  /** The scrollable body; the drawer owns the outer scroll container and spacing. */
  children: ReactNode;
  /**
   * Left-aligned bottom-bar slot. Editing forms put their destructive action here
   * (e.g. 「删除渠道」); when omitted the right-hand 取消/保存 group stays right-aligned.
   */
  footerLeft?: ReactNode;
  /** The idle label of the primary (save) button. While busy it shows 「保存中…」. */
  primaryLabel: string;
  onPrimary(): void;
  primaryDisabled?: boolean;
  primaryBusy?: boolean;
  cancelLabel?: string;
}

let drawerScopeSeq = 0;

/**
 * The shared right-side, full-height form drawer every create/edit panel rides on.
 *
 * One container, overlay, header, scroll region and sticky action bar means the model
 * drawer and the provider drawer cannot drift: the width (`w-[460px]`), the `bg-scrim/35`
 * scrim, the 56px header/footer rails, the light/dark tokens and the keyboard behaviour all
 * live here once. It also owns the two keyboard seams a drawer must not forget — the focus
 * trap (`useModalFocusTrap`) and the shared LIFO Escape stack — because forgetting either is
 * invisible until an operator tabs into the page behind an open drawer or presses Escape and
 * closes the wrong surface.
 *
 * Only secondary-confirmation / blocking dialogs stay centred; see
 * `.agents/skills/web-ui-conventions/SKILL.md`.
 */
export function SideFormDrawer(props: SideFormDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef);

  const scopeRef = useRef(`side-form-drawer-${(drawerScopeSeq += 1)}`);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;
  useEffect(() => {
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const titleId = props.titleId ?? `${scopeRef.current}-title`;

  return (
    <div className="sl-app-no-drag fixed inset-0 z-[60] flex justify-end bg-scrim/35 backdrop-blur-[1px]">
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex h-full w-[460px] max-w-full flex-col border-l border-border bg-surface shadow-xl"
      >
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-border px-space-lg">
          <div className="flex items-center gap-2">
            <h2 id={titleId} className="font-headline-sm text-headline-sm text-text-primary">
              {props.title}
            </h2>
            {props.badgeLabel === undefined ? null : (
              <span className="rounded-lg bg-accent-soft px-2 py-0.5 font-label-sm text-label-sm text-accent-ink">
                {props.badgeLabel}
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="flex flex-1 flex-col gap-space-md overflow-y-auto px-space-lg py-space-md">
          {props.children}
        </div>

        <footer className="flex h-14 shrink-0 items-center justify-between border-t border-border bg-surface px-space-lg">
          {props.footerLeft ?? <span />}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={props.onClose}
              className="h-8 rounded-lg border border-border bg-surface-raised px-space-md font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              {props.cancelLabel ?? '取消'}
            </button>
            <button
              type="button"
              onClick={props.onPrimary}
              disabled={props.primaryDisabled === true || props.primaryBusy === true}
              className="h-8 rounded-lg bg-accent-solid px-space-md font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {props.primaryBusy === true ? '保存中…' : props.primaryLabel}
            </button>
          </div>
        </footer>
      </aside>
    </div>
  );
}
