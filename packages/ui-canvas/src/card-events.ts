/**
 * One click rule for the controls inside a canvas card.
 *
 * React Flow selects a node from a click anywhere on the node wrapper, so a button inside
 * the card that only stops its own event still selects the node — and the click that was
 * meant to open the review modal also re-selected the card, closing the inspector that was
 * open on another node. Stopping the bubble here, once per card, is what keeps a control
 * click a control click; the card body itself keeps selecting the node.
 */
export function stopControlClick(event: {
  target: EventTarget | null;
  stopPropagation(): void;
}): void {
  const target = event.target;
  if (typeof Element === 'undefined' || !(target instanceof Element)) return;
  if (target.closest('button, input, textarea, select, a, label, [role="button"]') === null) {
    return;
  }
  event.stopPropagation();
}
