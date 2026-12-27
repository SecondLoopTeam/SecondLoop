/**
 * Which modal owns the Escape key right now.
 *
 * `SettingsDialog` and the Live View modal that opens inside it both listen for Escape on
 * `window`, and the settings dialog registers first — so a single Escape closed the whole
 * settings dialog and unmounted the Live View before its `onCancel` could release the browser
 * container. The leaked container then held a concurrency slot for the rest of its session
 * lifetime, and every later "去登录" answered 500.
 *
 * A tiny LIFO stack fixes the ordering without either component knowing about the other: the
 * innermost scope is the top of the stack, and only the top scope reacts.
 */
const stack: string[] = [];

/** Register a scope; returns the disposer to call on unmount. */
export function pushEscapeScope(id: string): () => void {
  stack.push(id);
  return () => {
    const index = stack.lastIndexOf(id);
    if (index >= 0) stack.splice(index, 1);
  };
}

/** True when `id` is the innermost open scope and therefore owns Escape. */
export function isTopEscapeScope(id: string): boolean {
  return stack.length > 0 && stack[stack.length - 1] === id;
}

/** Test seam: how many scopes are currently open. */
export function escapeScopeDepth(): number {
  return stack.length;
}

export const SETTINGS_ESCAPE_SCOPE = 'settings-dialog';
export const LIVE_VIEW_ESCAPE_SCOPE = 'browser-live-view';
export const LOGIN_DRAWER_ESCAPE_SCOPE = 'browser-login-drawer';
/** The entry big-text editor opened from the drawer: Escape closes it before the drawer. */
export const ENTRY_BIG_EDITOR_ESCAPE_SCOPE = 'entry-big-editor';
/** The "确定放弃等待？" confirmation stacked above the login live view: Escape cancels it only. */
export const LOGIN_CONFIRM_ESCAPE_SCOPE = 'browser-login-confirm';
/**
 * The centered review / edit modals (text, JSON, image, file, media).
 *
 * They out-rank the top-bar menus (`z-[60]`) visually, so they must also own Escape before
 * anything underneath them. A single shared scope is enough: only one review modal is ever
 * mounted at a time (they are keyed off `reviewNodeId`), and the draft guard is per-modal.
 */
export const REVIEW_MODAL_ESCAPE_SCOPE = 'review-modal';
/** The local-network access grant dialog opened for a `local_network_access` checkpoint. */
export const LOCAL_ACCESS_ESCAPE_SCOPE = 'local-access-dialog';
/** The high-risk action confirmation dialog opened for a `sensitive_action` checkpoint. */
export const SENSITIVE_ACTION_ESCAPE_SCOPE = 'sensitive-action-dialog';
/** The full-screen batch review console (Issue #159 R1). */
export const BATCH_REVIEW_ESCAPE_SCOPE = 'batch-review-console';
