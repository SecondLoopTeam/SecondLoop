import { Icon } from '../../icons/Icon.js';

/**
 * The one read-only banner every review surface shares.
 *
 * A review opened from history / an archived run is for reading, not editing: the operator
 * must be told why the fields do not respond, rather than left clicking a button that quietly
 * does nothing. T1c's four sub-modals (text / image / media / file) and the JSON modal all
 * drop this same banner at the top of their body, so the copy and the tone are one place.
 */
export interface ReadOnlyNoticeBannerProps {
  /** Override the default sentence (e.g. to name the reason). */
  text?: string;
  className?: string;
}

const DEFAULT_TEXT = '只读查看：当前产物不可编辑，不能保存、替换、采纳放行或打回重做。';

export function ReadOnlyNoticeBanner(props: ReadOnlyNoticeBannerProps) {
  return (
    <div
      data-read-only-notice="true"
      role="status"
      className={`mb-space-md flex items-start gap-2 rounded-lg border border-border bg-surface-sunken px-2.5 py-2 font-body-sm text-body-sm text-text-secondary ${props.className ?? ''}`}
    >
      <Icon name="info" size={15} className="mt-0.5 shrink-0 text-text-muted" />
      <span className="min-w-0 flex-1">{props.text ?? DEFAULT_TEXT}</span>
    </div>
  );
}
