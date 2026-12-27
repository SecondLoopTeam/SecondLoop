import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ApiRequestError } from '@secondloop/ui-canvas';
import { describeBrowserError } from './browser-errors.js';
import {
  LIVE_VIEW_ESCAPE_SCOPE,
  REVIEW_MODAL_ESCAPE_SCOPE,
  SETTINGS_ESCAPE_SCOPE,
  escapeScopeDepth,
  isTopEscapeScope,
  pushEscapeScope,
} from './modal-escape-scope.js';

/**
 * The Escape key, and the container it used to leak.
 *
 * Both the settings dialog and the Live View modal that opens inside it listen for Escape on
 * `window`. The settings dialog registers first, so a single Escape closed it, unmounted the
 * Live View, and skipped the `onCancel` that releases the browser container. Two of those hit
 * the global concurrency ceiling and every later "去登录" answered 500 for ten minutes.
 */

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

/** The handler bodies both components install, expressed against the shared arbiter. */
function pressEscapeOnce(): string[] {
  const actions: string[] = [];
  if (isTopEscapeScope(SETTINGS_ESCAPE_SCOPE)) actions.push('close-settings');
  if (isTopEscapeScope(LIVE_VIEW_ESCAPE_SCOPE)) actions.push('cancel-live-view');
  return actions;
}

describe('modal escape scope', () => {
  it('gives Escape to the innermost modal only', () => {
    expect(escapeScopeDepth()).toBe(0);
    const releaseSettings = pushEscapeScope(SETTINGS_ESCAPE_SCOPE);
    const releaseLiveView = pushEscapeScope(LIVE_VIEW_ESCAPE_SCOPE);
    try {
      // One Escape closes the Live View (which releases the session) and leaves the settings
      // dialog open so the operator can immediately re-open the login.
      expect(pressEscapeOnce()).toEqual(['cancel-live-view']);
    } finally {
      releaseLiveView();
    }
    try {
      // With the Live View gone, Escape belongs to the settings dialog again.
      expect(pressEscapeOnce()).toEqual(['close-settings']);
    } finally {
      releaseSettings();
    }
    expect(escapeScopeDepth()).toBe(0);
  });

  it('is safe to release twice and out of order', () => {
    const releaseSettings = pushEscapeScope(SETTINGS_ESCAPE_SCOPE);
    const releaseLiveView = pushEscapeScope(LIVE_VIEW_ESCAPE_SCOPE);
    releaseSettings();
    expect(isTopEscapeScope(LIVE_VIEW_ESCAPE_SCOPE)).toBe(true);
    releaseSettings();
    releaseLiveView();
    expect(escapeScopeDepth()).toBe(0);
  });
});

describe('Escape scope survives the five-second parent re-render (UX P1)', () => {
  /**
   * The shipped bug: `App` re-renders every five seconds (the runs poll) with a fresh inline
   * `onClose`, so a `[onClose]` dependency made `SettingsDialog`'s effect re-run — pop then
   * push — which lifted `settings-dialog` back above the nested `browser-live-view` scope.
   * One Escape then closed the whole settings dialog. This test documents that failure mode so
   * the invariant below is not vacuous.
   */
  it('shows the failure mode: re-running the effect puts settings back on top', () => {
    const releaseSettings = pushEscapeScope(SETTINGS_ESCAPE_SCOPE);
    const releaseLiveView = pushEscapeScope(LIVE_VIEW_ESCAPE_SCOPE);
    try {
      releaseSettings(); // the `[onClose]` effect cleanup
      const releaseSettingsAgain = pushEscapeScope(SETTINGS_ESCAPE_SCOPE); // …and its re-run
      try {
        expect(pressEscapeOnce()).toEqual(['close-settings']);
      } finally {
        releaseSettingsAgain();
      }
    } finally {
      releaseLiveView();
    }
  });

  it('keeps settings-dialog below browser-live-view across many re-renders', () => {
    const releaseSettings = pushEscapeScope(SETTINGS_ESCAPE_SCOPE);
    const releaseLiveView = pushEscapeScope(LIVE_VIEW_ESCAPE_SCOPE);
    try {
      // Both Escape effects are pinned to mount-only (empty dependency list, callback in a
      // ref), so a re-render with a brand-new callback performs no arbiter call at all. Model
      // twelve renders (the 5s poll firing repeatedly) and assert the order never moves.
      for (let render = 0; render < 12; render += 1) {
        expect(isTopEscapeScope(LIVE_VIEW_ESCAPE_SCOPE)).toBe(true);
        expect(isTopEscapeScope(SETTINGS_ESCAPE_SCOPE)).toBe(false);
        expect(pressEscapeOnce()).toEqual(['cancel-live-view']);
      }
    } finally {
      releaseLiveView();
      releaseSettings();
    }
  });

  it('pins both Escape effects to mount-only and holds the callback in a ref', () => {
    const settings = source('./SettingsDialog.tsx');
    const modal = source('./BrowserLiveViewModal.tsx');
    const drawer = source('./BrowserLoginDrawer.tsx');
    const app = source('../App.tsx');

    // The scope push and its handler must live in an effect whose dependency list is empty;
    // anything that can re-run it is exactly the regression.
    expect(settings).toMatch(/const release = pushEscapeScope\(SETTINGS_ESCAPE_SCOPE\);\s*[\s\S]*?\}, \[\]\);/u);
    expect(settings).toContain('onCloseRef.current');
    expect(settings).not.toMatch(/\}, \[onClose\]\);/u);

    expect(modal).toMatch(/const release = pushEscapeScope\(LIVE_VIEW_ESCAPE_SCOPE\);\s*[\s\S]*?\}, \[\]\);/u);
    expect(modal).toContain('onCancelRef.current');
    expect(modal).not.toMatch(/\}, \[onCancel\]\);/u);

    // The drawer's preparing overlay uses the same pattern.
    expect(drawer).toContain('cancelRef.current');
    expect(drawer).not.toMatch(/\}, \[session, cancel, onClose\]\);/u);

    // And the parent hands the settings dialog a memoised callback rather than an inline arrow.
    expect(app).toContain('const closeSettings = useCallback(');
    expect(app).toContain('onClose={closeSettings}');
    expect(app).toContain('const closeLoginDrawer = useCallback(');
    expect(app).toContain('onClose={closeLoginDrawer}');
  });
});

describe('review modal escape scope (Wave 2B)', () => {
  it('owns Escape while open and hands it back on close, LIFO', () => {
    expect(escapeScopeDepth()).toBe(0);
    const releaseSettings = pushEscapeScope(SETTINGS_ESCAPE_SCOPE);
    const releaseReview = pushEscapeScope(REVIEW_MODAL_ESCAPE_SCOPE);
    try {
      // The review modal is innermost, so it — not the settings dialog — owns Escape.
      expect(isTopEscapeScope(REVIEW_MODAL_ESCAPE_SCOPE)).toBe(true);
      expect(isTopEscapeScope(SETTINGS_ESCAPE_SCOPE)).toBe(false);
    } finally {
      releaseReview();
    }
    try {
      expect(isTopEscapeScope(SETTINGS_ESCAPE_SCOPE)).toBe(true);
    } finally {
      releaseSettings();
    }
    expect(escapeScopeDepth()).toBe(0);
  });

  it('keeps the review modal below the browser live view when both are mounted', () => {
    const releaseReview = pushEscapeScope(REVIEW_MODAL_ESCAPE_SCOPE);
    const releaseLiveView = pushEscapeScope(LIVE_VIEW_ESCAPE_SCOPE);
    try {
      // The live view out-ranks the review modal, so Escape closes it first.
      expect(isTopEscapeScope(LIVE_VIEW_ESCAPE_SCOPE)).toBe(true);
      expect(isTopEscapeScope(REVIEW_MODAL_ESCAPE_SCOPE)).toBe(false);
    } finally {
      releaseLiveView();
      releaseReview();
    }
  });
});

describe('review modal draft guard (Wave 2B)', () => {
  it('asks before discarding an uncommitted draft', () => {
    const shell = source('./ReviewModalShell.tsx');
    expect(shell).toContain('REVIEW_MODAL_ESCAPE_SCOPE');
    expect(shell).toContain('有未保存的修改，确定放弃并关闭吗？');
    expect(shell).toContain('放弃并关闭');
    expect(shell).toContain('继续编辑');
  });
});

describe('Live View frame keeps its 16:10 ratio in a short viewport (UX P2-2)', () => {
  it('constrains both max width and max height of the iframe container', () => {
    const modal = source('./BrowserLiveViewModal.tsx');
    // 230px of chrome leaves the 16:10 frame comfortably inside a 1280x800 viewport (>=24px
    // margin top and bottom) instead of touching the edges; the width cap derived from the
    // same height keeps the 1.6 ratio in both 1440x900 and 1280x800.
    expect(modal).toContain('aspect-[16/10]');
    expect(modal).toContain('max-h-[calc(100vh-230px)]');
    expect(modal).toContain('max-w-[calc((100vh-230px)*1.6)]');
    expect(modal).toContain('mx-auto');
  });
});

describe('browser login UI wiring after the rework', () => {
  const profiles = source('./BrowserProfilesTab.tsx');
  const drawer = source('./BrowserLoginDrawer.tsx');
  const modal = source('./BrowserLiveViewModal.tsx');
  const settings = source('./SettingsDialog.tsx');

  it('has both dialogs arbitrate Escape instead of both closing', () => {
    expect(settings).toContain('isTopEscapeScope(SETTINGS_ESCAPE_SCOPE)');
    expect(settings).toContain('pushEscapeScope(SETTINGS_ESCAPE_SCOPE)');
    expect(modal).toContain('isTopEscapeScope(LIVE_VIEW_ESCAPE_SCOPE)');
    expect(modal).toContain('pushEscapeScope(LIVE_VIEW_ESCAPE_SCOPE)');
    expect(modal).toContain('onCancelRef.current');
  });

  it('releases an owned session when the tab or drawer unmounts', () => {
    expect(profiles).toContain('ownedSessionRef');
    expect(profiles).toContain('releaseBrowserSession(owned)');
    expect(drawer).toContain('sessionIdRef');
    expect(drawer).toContain('releaseBrowserSession(owned)');
  });

  it('no longer treats the 60s handshake ticket as a login deadline', () => {
    // The old modal locked 保存登录态 on ticket expiry; the button must depend on `busy` only.
    expect(modal).toContain('disabled={props.busy}');
    expect(modal).not.toContain('disabled={props.busy || expired}');
    expect(modal).toContain("secondloop-live-view");
  });

  it('sizes the remote viewport to its 16:10 ratio', () => {
    expect(modal).toContain('aspect-[16/10]');
  });

  it('shows the full domain list in a tooltip', () => {
    const card = source('./BrowserAccountCard.tsx');
    expect(card).toContain("title={account.domainBindings.join(', ')}");
  });

  it('opens the settings dialog on the accounts tab from the step inspector', () => {
    const app = source('../App.tsx');
    expect(app).toContain("openSettings('accounts')");
    expect(settings).toContain('initialTab');
    // The login drawer prefers the run the operator is looking at.
    expect(app).toContain('entry.runId === selectedRunId');
  });
});

describe('describeBrowserError', () => {
  const at = (status: number, message = 'boom'): ApiRequestError =>
    new ApiRequestError(status, { error: message });

  it('explains a full concurrency ceiling and what to do about it', () => {
    expect(describeBrowserError(at(429))).toContain('并发上限已满');
    expect(describeBrowserError(at(429))).toContain('关闭已有登录窗口');
  });

  it('explains a replay conflict', () => {
    expect(describeBrowserError(at(409))).toContain('已被处理过');
  });

  it('keeps the server detail for a validation error', () => {
    expect(describeBrowserError(at(400, 'profileKey 只能包含字母、数字、下划线与连字符'))).toContain(
      'profileKey',
    );
  });

  it('never surfaces a bare English 500', () => {
    const message = describeBrowserError(at(500, 'Internal Server Error'));
    expect(message).toContain('稍后重试');
    expect(message).not.toBe('Internal Server Error');
  });

  it('passes a non-HTTP error through unchanged', () => {
    expect(describeBrowserError(new Error('network down'))).toBe('network down');
  });
});

describe('review surface keeps Escape arbitration across variants (Issue #168 T1b)', () => {
  it('ReviewSurfaceShell still owns REVIEW_MODAL_ESCAPE_SCOPE', () => {
    const shell = source('./ReviewModalShell.tsx');
    expect(shell).toContain('REVIEW_MODAL_ESCAPE_SCOPE');
    expect(shell).toContain('useModalFocusTrap');
    expect(shell).toContain('有未保存的修改，确定放弃并关闭吗？');
  });
});
