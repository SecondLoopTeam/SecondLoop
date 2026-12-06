import { useEffect } from 'react';

/**
 * Keeps Tab inside an open modal, and hands focus back when it closes.
 *
 * Without this, Tab from a modal walked straight into the top bar behind it: the dialog
 * stayed open, the focus ring was on a button the operator could not see, and Enter pressed
 * a control they never meant to reach. Escape-to-close does not help here — the operator is
 * already lost by the time they reach for it.
 *
 * The first control gets focus on open so the dialog is reachable without tabbing through
 * the page behind it.
 */
export function useModalFocusTrap(ref: React.RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const container = ref.current;
    if (container === null) return;

    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);

    focusable()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const items = focusable();
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;

      if (event.shiftKey && (active === first || !container.contains(active))) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && (active === last || !container.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      previous?.focus();
    };
  }, [ref]);
}
