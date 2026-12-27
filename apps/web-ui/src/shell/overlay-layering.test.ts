import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Mobile overlay layering contracts from the UX audit (no DOM library in this package, so
 * these lock the class/structure decisions at the source level):
 *  - the collapsed agent capsule must out-rank the bottom diff sheet (z-40) and sit in the
 *    top safe area so a phone user can always get back to the conversation;
 *  - the diff sheet offers a 「回到对话」 shortcut as a redundant path back;
 *  - the top-bar workflow/run dropdowns must out-rank the z-50 mobile agent drawer, and
 *    opening either must collapse the drawer so 「新建工作流」 is never intercepted.
 */
function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('mobile overlay layering', () => {
  it('moves the agent capsule above the diff sheet when a preview is open', () => {
    const trigger = read('./CanvasFloating.tsx');
    expect(trigger).toContain('hasOpenPreview');
    expect(trigger).toContain('z-[45]');
    expect(trigger).toContain('top-24');
  });

  it('offers a 回到对话 shortcut on the diff sheet', () => {
    const diff = read('./DiffAndDraft.tsx');
    expect(diff).toContain('回到对话');
    expect(diff).toContain('onOpenConversation');
  });

  it('raises the top-bar dropdowns above the mobile agent drawer', () => {
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    // Two menu wrappers (workflow + run history) now use z-[60].
    expect((app.match(/z-\[60\]/gu) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('collapses the agent drawer when a top-bar menu is opened', () => {
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    expect(app).toMatch(
      /onOpenWorkflowMenu=\{\(\) => \{[\s\S]*?setAgentPanelOpen\(false\);[\s\S]*?setWorkflowMenuOpen/u,
    );
    expect(app).toMatch(
      /onOpenRunMenu=\{\(\) => \{[\s\S]*?setAgentPanelOpen\(false\);[\s\S]*?setRunMenuOpen/u,
    );
  });
});
/**
 * Wave 2B layering: the centered review modals and the browser login / live view modal must
 * sit above the top-bar menus (z-[60]). Review modals are z-[65]; the live view is z-[75] and
 * therefore out-ranks settings, the menus and the review modals as the innermost surface.
 */
describe('Wave 2B modal layering', () => {
  it('draws the centered review modals above the top-bar menus', () => {
    expect(read('./ReviewModalShell.tsx')).toContain('z-[65]');
  });

  it('draws the browser live view above settings, menus and review modals', () => {
    expect(read('./BrowserLiveViewModal.tsx')).toContain('z-[75]');
  });

  it('keeps the top-bar menus at z-[60], below both', () => {
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    expect((app.match(/z-\[60\]/gu) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});

describe('shared review surface geometry (Issue #168 T1b)', () => {
  it('exposes ReviewSurfaceShell with centered and wide-centered variants', () => {
    const shell = read('./ReviewModalShell.tsx');
    expect(shell).toContain('ReviewSurfaceShell');
    // Both variant geometries are present, and the surface still out-ranks the top-bar menus.
    expect(shell).toContain("'wide-centered'");
    expect(shell).toContain('max-w-[1240px]');
    expect(shell).toContain('w-[94vw]');
    expect(shell).toContain('max-w-[1480px]');
    expect(shell).toContain('h-[90vh]');
    expect(shell).toContain('z-[65]');
  });
});
