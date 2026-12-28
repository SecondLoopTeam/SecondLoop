import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The role and "manual edit" badges are 11px, so WCAG AA requires 4.5:1. The audit measured
 * 3.99:1 on `text-accent` over `accent-soft`; this test pins the replacement token above
 * the threshold with a little headroom for anti-aliasing and rounding.
 */
const MIN_RATIO = 4.8;

function tokenBlock(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector} block`);
  const end = css.indexOf('\n}', start);
  if (end < 0) throw new Error(`unterminated ${selector} block`);
  return css.slice(start, end);
}

function token(block: string, name: string): string {
  const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(block);
  if (match === null) throw new Error(`missing ${name}`);
  return match[1] ?? '';
}

function channel(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.03928
    ? normalized / 12.92
    : ((normalized + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  return (
    0.2126 * channel((value >> 16) & 255) +
    0.7152 * channel((value >> 8) & 255) +
    0.0722 * channel(value & 255)
  );
}

function contrast(foreground: string, background: string): number {
  const first = luminance(foreground);
  const second = luminance(background);
  const [lighter, darker] = first > second ? [first, second] : [second, first];
  return (lighter + 0.05) / (darker + 0.05);
}

describe('role badge contrast', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it('keeps the light badge at or above 4.8:1', () => {
    const light = tokenBlock(css, ':root');
    expect(
      contrast(token(light, '--sl-accent-ink'), token(light, '--sl-accent-soft')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it('keeps the dark badge at or above 4.8:1', () => {
    const dark = tokenBlock(css, '.dark');
    expect(
      contrast(token(dark, '--sl-accent-ink'), token(dark, '--sl-accent-soft')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it('paints the 生效来源 badge on the accessible ink token', () => {
    // Issue #47 P1-2: the dark audit measured 3.99:1 on `text-accent`; the fix must land on
    // `text-accent-ink`, not merely leave the token defined. This pins the actual badge.
    const settings = readFileSync(new URL('./shell/SettingsDialog.tsx', import.meta.url), 'utf8');
    const badgeLines = settings
      .split('\n')
      .filter((line) => line.includes('bg-accent-soft/50'));
    expect(badgeLines.length).toBeGreaterThanOrEqual(1);
    for (const line of badgeLines) {
      expect(line).toContain('text-accent-ink');
      expect(line).not.toMatch(/text-accent(?!-ink)/);
    }
  });
});

describe('pending approval badge contrast', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it('keeps the disabled light badge at or above 4.8:1', () => {
    const light = tokenBlock(css, ':root');
    expect(
      contrast(token(light, '--sl-text-muted'), token(light, '--sl-surface-sunken')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it('keeps the disabled dark badge at or above 4.8:1', () => {
    const dark = tokenBlock(css, '.dark');
    expect(
      contrast(token(dark, '--sl-text-muted'), token(dark, '--sl-surface-sunken')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });
});

describe('artifact badge classes', () => {
  const read = (source: string): string => readFileSync(new URL(source, import.meta.url), 'utf8');
  const card = read('../../../packages/ui-canvas/src/ArtifactCard.tsx');

  /**
   * The card grew a type-switcher, so there are now more accent-soft badges than the two
   * the original guard counted. The rule it protects is unchanged — an accent-soft badge is
   * only legible on `text-accent-ink` — so the guard checks every badge instead of a count.
   *
   * The run-data panel's 缓存 pill joined the scan: it is the same pairing on the same soft
   * ground (`text-accent` measured 3.99:1 light / 4.00:1 dark there), so leaving it out of
   * the guard is what let the defect through the first time.
   */
  const accentSoftSources = [
    { name: 'ArtifactCard', text: card, minimum: 2 },
    { name: 'RunDataPanel', text: read('./shell/RunDataPanel.tsx'), minimum: 1 },
    // The run-history menu's "N 处待拍板" pill is warning-soft today, but the same rule
    // applies to any accent-soft pill this file may gain; minimum 0 records that it has
    // none right now while still guarding a future badge.
    { name: 'ShellMenus', text: read('./shell/ShellMenus.tsx'), minimum: 0 },
  ];

  it('keeps every accent-soft badge on the accessible ink token', () => {
    for (const { name, text, minimum } of accentSoftSources) {
      const badgeLines = text
        .split('\n')
        .filter((line) => line.includes('bg-accent-soft '));
      expect(badgeLines.length, `${name} has no accent-soft badge`).toBeGreaterThanOrEqual(
        minimum,
      );
      for (const line of badgeLines) {
        expect(line, name).toContain('text-accent-ink');
        expect(line).not.toMatch(/text-accent(?!-ink)/);
      }
    }
  });

  it('still draws the entry role and the manual-edit badge', () => {
    expect(card).toContain("role === '入口'");
    expect(card).toContain('手动改稿');
  });
});

/**
 * The other two 10px state pills in the run-data panel's left column. 待拍板 shared the
 * accent pill's defect — `text-warning` on `warning-soft` is 4.02:1 in the light theme — so
 * it moved onto the tested `text-warning-ink` pairing as well. 失败 keeps `text-danger`
 * because that pair already clears AA in both themes (5.00:1 light / 4.55:1 dark), and it is
 * pinned by measurement below instead of by a class guard. The run-history menu's
 * "N 处待拍板" pill is the same warning-soft pairing, so the class guard scans ShellMenus
 * too.
 */
describe('run data panel pill classes', () => {
  const panel = readFileSync(new URL('./shell/RunDataPanel.tsx', import.meta.url), 'utf8');
  const shellMenus = readFileSync(new URL('./shell/ShellMenus.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it('paints every warning-soft pill with the tested warning ink token', () => {
    const sources = [
      { name: 'RunDataPanel', text: panel, minimum: 2 },
      { name: 'ShellMenus', text: shellMenus, minimum: 1 },
    ];
    for (const { name, text, minimum } of sources) {
      const pillLines = text
        .split('\n')
        .filter((line) => line.includes('bg-warning-soft '));
      expect(pillLines.length, `${name} has no warning-soft pill`).toBeGreaterThanOrEqual(
        minimum,
      );
      for (const line of pillLines) {
        expect(line, name).toContain('text-warning-ink');
        expect(line, name).not.toMatch(/text-warning(?!-ink)/);
      }
    }
    expect(panel).toContain('待确认');
    expect(shellMenus).toContain('处待确认');
  });

  it.each([
    ['light', ':root', '--sl-accent-ink', '--sl-accent-soft'],
    ['dark', '.dark', '--sl-accent-ink', '--sl-accent-soft'],
    ['light', ':root', '--sl-warning-ink', '--sl-warning-soft'],
    ['dark', '.dark', '--sl-warning-ink', '--sl-warning-soft'],
  ])('keeps the %s badge ink at or above 4.8:1 on its soft ground', (_theme, selector, ink, soft) => {
    const block = tokenBlock(css, selector);
    expect(contrast(token(block, ink!), token(block, soft!))).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it('keeps the 失败 pill legible on its soft ground in both themes', () => {
    for (const selector of [':root', '.dark']) {
      const block = tokenBlock(css, selector);
      expect(
        contrast(token(block, '--sl-danger'), token(block, '--sl-danger-soft')),
      ).toBeGreaterThanOrEqual(MIN_BUTTON_RATIO);
    }
  });
});

describe('pending approval button classes', () => {
  const topBar = readFileSync(
    new URL('./shell/TopBar.tsx', import.meta.url),
    'utf8',
  );

  it('hides the pending button when nothing is pending and pulses it when there is', () => {
    // A zero-count button rendered as an empty gray dot; it is omitted entirely now, so no
    // blank control sits in the bar, and the dot pulses only when it counts something.
    expect(topBar).toContain("primaryPendingLabel(props) === '' ? null : (");
    expect(topBar).toContain('animate-pulse');
    expect(topBar).not.toContain('opacity-40');
  });
});

/**
 * Primary buttons pair white labels with a solid accent fill. The audit measured 3.68:1 on
 * dark `bg-accent` (#3b82f6), so the fill moved to `--sl-accent-solid`; both the resting and
 * hover fills must clear AA for the 11-12px labels they carry.
 */
const MIN_BUTTON_RATIO = 4.5;

describe('primary button contrast', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s primary button at or above 4.5:1, resting and hover', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast('#ffffff', token(block, '--sl-accent-solid')),
    ).toBeGreaterThanOrEqual(MIN_BUTTON_RATIO);
    expect(
      contrast('#ffffff', token(block, '--sl-accent-solid-hover')),
    ).toBeGreaterThanOrEqual(MIN_BUTTON_RATIO);
  });

  it('keeps dark accent text legible on the surfaces it still paints', () => {
    const dark = tokenBlock(css, '.dark');
    for (const surface of ['--sl-surface', '--sl-surface-sunken']) {
      expect(
        contrast(token(dark, '--sl-accent'), token(dark, surface)),
      ).toBeGreaterThanOrEqual(MIN_BUTTON_RATIO);
    }
  });

  it('maps the solid accent tokens into Tailwind theme variables', () => {
    const theme = tokenBlock(css, '@theme inline');
    expect(theme).toContain('--color-accent-solid: var(--sl-accent-solid);');
    expect(theme).toContain('--color-accent-solid-hover: var(--sl-accent-solid-hover);');
  });
});

describe('primary button classes', () => {
  const sources = [
    './App.tsx',
    './shell/DeliverablesOverlay.tsx',
    './shell/NodeDetailDrawer.tsx',
    './shell/RunPreflightDialog.tsx',
    './shell/DiffAndDraft.tsx',
    './shell/ReviewModalFooter.tsx',
    './shell/EmptyWorkbench.tsx',
    './shell/EdgeWarningPanel.tsx',
    './shell/SettingsDialog.tsx',
    './shell/WorkflowAgentPanelBody.tsx',
    '../../../packages/ui-canvas/src/StepCard.tsx',
    '../../../packages/ui-canvas/src/ArtifactCard.tsx',
  ].map((source) => ({
    name: source,
    text: readFileSync(new URL(source, import.meta.url), 'utf8'),
  }));

  it('uses the solid accent fill for every labelled primary button', () => {
    for (const { name, text } of sources) {
      const lines = text
        .split('\n')
        .filter(
          (line) =>
            /bg-accent(?:-solid)?(?![\w-])/.test(line) &&
            /(?:font|text)-(?:label|body|title)-/.test(line),
        );
      expect(lines.length, `${name} has no labelled primary button`).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line, `${name}: ${line}`).toContain('bg-accent-solid');
        expect(line).toContain('hover:bg-accent-solid-hover');
        expect(line).toContain('text-white');
        expect(line).not.toContain('hover:opacity-90');
      }
    }
  });

  it('keeps the top bar primary button on the tested combination', () => {
    const topBar = readFileSync(new URL('./shell/TopBar.tsx', import.meta.url), 'utf8');
    expect(topBar).toContain("'bg-accent-solid text-white hover:bg-accent-solid-hover'");
    expect(topBar).not.toContain("'bg-accent text-white hover:opacity-90'");
  });

  it('keeps the workflow-agent trigger capsule on the solid fill', () => {
    const floating = readFileSync(
      new URL('./shell/CanvasFloating.tsx', import.meta.url),
      'utf8',
    );
    const solidLines = floating
      .split('\n')
      .filter((line) => line.includes('bg-accent-solid'));
    expect(solidLines).toHaveLength(1);
    for (const line of solidLines) {
      expect(line).toContain('text-white');
      expect(line).toContain('hover:bg-accent-solid-hover');
    }
  });

  it('leaves no bg-accent + text-white combination in any component', () => {
    const componentSources = [
      ...sources.map(({ name }) => name),
      './shell/TopBar.tsx',
      './shell/CanvasFloating.tsx',
    ];
    for (const source of componentSources) {
      const text = readFileSync(new URL(source, import.meta.url), 'utf8');
      const legacy = text
        .split('\n')
        .filter(
          (line) => /bg-accent(?![\w-])/.test(line) && line.includes('text-white'),
        );
      expect(legacy, source).toEqual([]);
    }
  });
});

/**
 * The status surfaces the redesigned cards draw, and the solid danger fill the retry button
 * pairs with white. Every one of these pairs is small text on a soft ground or white on a
 * solid fill, so the AA threshold applies to all of them.
 */
const MIN_STATUS_RATIO = 4.5;

describe('status soft tokens', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it.each([
    ['light', ':root', ['--sl-danger-ink', '--sl-danger-soft']],
    ['light', ':root', ['--sl-warning-ink', '--sl-warning-soft']],
    ['light', ':root', ['--sl-success-ink', '--sl-success-soft']],
    ['light', ':root', ['--sl-skip-ink', '--sl-skip-soft']],
    ['light', ':root', ['--sl-accent-ink', '--sl-accent-soft']],
    ['dark', '.dark', ['--sl-danger-ink', '--sl-danger-soft']],
    ['dark', '.dark', ['--sl-warning-ink', '--sl-warning-soft']],
    ['dark', '.dark', ['--sl-success-ink', '--sl-success-soft']],
    ['dark', '.dark', ['--sl-skip-ink', '--sl-skip-soft']],
    ['dark', '.dark', ['--sl-accent-ink', '--sl-accent-soft']],
  ])('keeps %s ink legible on its soft ground (%s)', (_theme, selector, [ink, soft]) => {
    const block = tokenBlock(css, selector);
    expect(contrast(token(block, ink!), token(block, soft!))).toBeGreaterThanOrEqual(
      MIN_STATUS_RATIO,
    );
  });

  it('repaints the dark soft grounds instead of reusing one placeholder value', () => {
    const dark = tokenBlock(css, '.dark');
    expect(token(dark, '--sl-danger-soft')).toBe('#2c1518');
    expect(token(dark, '--sl-warning-soft')).toBe('#2a1f10');
    expect(token(dark, '--sl-success-soft')).toBe('#0d261a');
  });
});

describe('solid danger button', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps white on the %s solid danger fill at or above 4.5:1', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(contrast('#ffffff', token(block, '--sl-danger-solid'))).toBeGreaterThanOrEqual(
      MIN_STATUS_RATIO,
    );
  });

  it('keeps the light warning ink at the design value that clears AA', () => {
    const light = tokenBlock(css, ':root');
    // #a65900 measured 4.02:1 on #ffdcc3 — the one P1 the dynamic UX audit found. The
    // design's own ink for that pill (#6e3900) is 7.24:1, and it is also legible on white
    // for the failure copy that shares the token.
    expect(token(light, '--sl-warning-ink')).toBe('#6e3900');
    expect(contrast('#6e3900', '#ffffff')).toBeGreaterThanOrEqual(MIN_STATUS_RATIO);
  });

  it('maps the new card tokens into Tailwind theme variables', () => {
    const theme = tokenBlock(css, '@theme inline');
    for (const name of [
      '--color-border-step: var(--sl-border-step);',
      '--color-success-soft: var(--sl-success-soft);',
      '--color-warning-ink: var(--sl-warning-ink);',
      '--color-danger-ink: var(--sl-danger-ink);',
      '--color-danger-solid: var(--sl-danger-solid);',
      '--color-skip-ink: var(--sl-skip-ink);',
    ]) {
      expect(theme).toContain(name);
    }
  });
});

/**
 * A white label on a plain danger fill is the combination the audit measured at 3.76:1 in
 * the dark theme. The solid token exists for exactly that pairing (`--sl-danger-solid`), so
 * the components must never reach for `bg-danger` with white text again.
 */
describe('danger fill button classes', () => {
  const sources = [
    './App.tsx',
    './shell/DeliverablesOverlay.tsx',
    './shell/NodeDetailDrawer.tsx',
    './shell/ImageReviewModal.tsx',
    './shell/RunPreflightDialog.tsx',
    './shell/DiffAndDraft.tsx',
    './shell/TextReviewModal.tsx',
    './shell/EmptyWorkbench.tsx',
    './shell/FileReviewModal.tsx',
    './shell/EdgeWarningPanel.tsx',
    './shell/SettingsDialog.tsx',
    './shell/WorkflowAgentPanelBody.tsx',
    './shell/model-center/ProvidersSection.tsx',
    './shell/model-center/ModelDrawer.tsx',
    './shell/model-center/ModelLibrary.tsx',
    '../../../packages/ui-canvas/src/StepCard.tsx',
    '../../../packages/ui-canvas/src/ArtifactCard.tsx',
  ];

  it('never pairs a plain bg-danger with a white label', () => {
    for (const source of sources) {
      const text = readFileSync(new URL(source, import.meta.url), 'utf8');
      const offenders = text
        .split('\n')
        .filter((line) => /bg-danger(?![\w-])/.test(line) && line.includes('text-white'));
      expect(offenders, source).toEqual([]);
    }
  });

  it('paints the solid danger fill for the retry buttons', () => {
    for (const source of [
      '../../../packages/ui-canvas/src/StepCard.tsx',
      '../../../packages/ui-canvas/src/ArtifactCard.tsx',
    ]) {
      const text = readFileSync(new URL(source, import.meta.url), 'utf8');
      const solid = text
        .split('\n')
        .filter((line) => line.includes('bg-danger-solid') && line.includes('text-white'));
      expect(solid.length, source).toBeGreaterThan(0);
    }
  });
});

/**
 * Issue #62 model centre: the channel-row 删除 and the drawer 删除模型 sit on the raised
 * surface. In the dark theme the plain `--sl-danger` reads 3.89:1 there, so destructive action
 * text must use `--sl-danger-ink` (already the AA ink), not the plain danger token.
 */
describe('destructive action ink (model centre)', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps --sl-danger-ink legible on --sl-surface-raised in %s', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-danger-ink'), token(block, '--sl-surface-raised')),
    ).toBeGreaterThanOrEqual(MIN_STATUS_RATIO);
  });

  it('paints the channel-row delete and the drawer delete with text-danger-ink', () => {
    const providers = readFileSync(
      new URL('./shell/model-center/ProvidersSection.tsx', import.meta.url),
      'utf8',
    );
    expect(providers).toContain('font-label-md text-label-md text-danger-ink');
    const drawer = readFileSync(
      new URL('./shell/model-center/ModelDrawer.tsx', import.meta.url),
      'utf8',
    );
    expect(drawer).toContain('font-label-md text-label-md text-danger-ink');
    const library = readFileSync(
      new URL('./shell/model-center/ModelLibrary.tsx', import.meta.url),
      'utf8',
    );
    expect(library).toContain('hover:text-danger-ink');
  });
});

/**
 * Direction A's surfaces: the blue step capsule, its solid 36px action disc, the failed-step
 * ground, the artifact footer strip and the solid danger fill. Every pair here is small text
 * on a tinted ground or a white glyph on a solid disc, so AA applies to all of them.
 */
const MIN_CARD_RATIO = 4.5;

describe('direction A card contrast', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps %s secondary text legible on the step capsule and the footer', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-text-secondary'), token(block, '--sl-card-step')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
    expect(
      contrast(token(block, '--sl-text-secondary'), token(block, '--sl-card-footer')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps %s danger ink legible on the failed-step ground', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-danger-ink'), token(block, '--sl-step-fail-bg')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps white legible on the %s solid step/danger discs', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    for (const name of ['--sl-step-icon-bg', '--sl-step-icon-ok', '--sl-danger-solid']) {
      expect(contrast('#ffffff', token(block, name))).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
    }
  });

  it('maps the direction A card tokens into Tailwind theme variables', () => {
    const theme = tokenBlock(css, '@theme inline');
    for (const name of [
      '--color-step-icon-bg: var(--sl-step-icon-bg);',
      '--color-step-icon-ok: var(--sl-step-icon-ok);',
      '--color-step-fail-bg: var(--sl-step-fail-bg);',
      '--color-step-fail-border: var(--sl-step-fail-border);',
      '--color-card-footer: var(--sl-card-footer);',
      '--color-border-footer: var(--sl-border-footer);',
    ]) {
      expect(theme).toContain(name);
    }
  });
});

/**
 * The running-path surfaces WP1 added: the edge data pill, the pruned/skipped card ground and
 * the diff-highlight edge colours. The pill and the pruned card carry 11-12px labels, so AA
 * applies to both; the pruned card is painted as a solid, high-contrast ground precisely so
 * it never relies on card-wide opacity.
 */
describe('running path tokens', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s edge data pill legible on its own surface', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-pill-ink'), token(block, '--sl-pill-bg')),
    ).toBeGreaterThanOrEqual(MIN_STATUS_RATIO);
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s pruned card label legible on its solid ground', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-card-pruned-ink'), token(block, '--sl-card-pruned-bg')),
    ).toBeGreaterThanOrEqual(MIN_STATUS_RATIO);
  });

  it('maps the running path tokens into Tailwind theme variables', () => {
    const theme = tokenBlock(css, '@theme inline');
    for (const name of [
      '--color-edge-success: var(--sl-edge-success);',
      '--color-edge-running: var(--sl-edge-running);',
      '--color-edge-failed: var(--sl-edge-failed);',
      '--color-edge-muted: var(--sl-edge-muted);',
      '--color-edge-added: var(--sl-edge-added);',
      '--color-edge-modified: var(--sl-edge-modified);',
      '--color-edge-removed: var(--sl-edge-removed);',
      '--color-pill-bg: var(--sl-pill-bg);',
      '--color-pill-border: var(--sl-pill-border);',
      '--color-pill-ink: var(--sl-pill-ink);',
      '--color-card-pruned-bg: var(--sl-card-pruned-bg);',
      '--color-card-pruned-border: var(--sl-card-pruned-border);',
      '--color-card-pruned-ink: var(--sl-card-pruned-ink);',
    ]) {
      expect(theme).toContain(name);
    }
  });
});

describe('direction A hardening', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it('disables the running halo animation under prefers-reduced-motion', () => {
    const start = css.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(start).toBeGreaterThan(-1);
    const block = css.slice(start);
    expect(block).toContain('.animate-step-pulse');
    expect(block).toContain('animation: none;');
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s waiting subtitle legible on the step capsule', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-warning-ink'), token(block, '--sl-card-step')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
  });

  it('paints the waiting step subtitle with the accessible warning ink token', () => {
    const step = readFileSync(
      new URL('../../../packages/ui-canvas/src/StepCard.tsx', import.meta.url),
      'utf8',
    );
    expect(step).toContain('text-warning-ink font-medium');
  });
});

/**
 * Issue #51: the unavailable-skill notice paints `text-danger-ink` on `bg-danger-soft`
 * (drawer notice) and the card subtitle paints `text-danger-ink` on `bg-card-step` (step
 * card). Both are 11-12px labels, so both pairings must clear 4.8:1 in light and dark.
 */
describe('skill unavailable danger contrast', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps danger-ink legible on danger-soft and card-step (%s)', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-danger-ink'), token(block, '--sl-danger-soft')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
    expect(
      contrast(token(block, '--sl-danger-ink'), token(block, '--sl-card-step')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });
});

/**
 * Issue #63 · T2-C: the drawer's 「使用模型」 section and the canvas micro-badge.
 *
 * Three S2 pairings are new and each one is small text, so each must clear 4.5:1 in both
 * themes: the amber 看图 warning (`warning-ink` on `warning-soft`), the pinned-source badge
 * (`accent-ink` on `accent-soft`), and the neutral 跟随默认 badge (`text-secondary` on
 * `surface-sunken`). The canvas chip prints 11px mono on the card ground, so it is pinned on
 * `card-artifact` too.
 */
describe('step model section contrast', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');
  const section = readFileSync(new URL('./shell/model-badge/StepModelSection.tsx', import.meta.url), 'utf8');
  const card = readFileSync(new URL('../../../packages/ui-canvas/src/StepCard.tsx', import.meta.url), 'utf8');

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the amber need-vision hint at or above 4.5:1 (%s)', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-warning-ink'), token(block, '--sl-warning-soft')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps both model-source badges at or above 4.5:1 (%s)', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    // Pin = accent ink on the accent tint; follow-the-default = secondary text on the sunken
    // ground. The 暗色 column's #93c5fd on #172554 measures 8.15:1, well clear of the floor.
    expect(
      contrast(token(block, '--sl-accent-ink'), token(block, '--sl-accent-soft')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
    expect(
      contrast(token(block, '--sl-text-secondary'), token(block, '--sl-surface-sunken')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
  });

  it('keeps the canvas model chip legible on the step card', () => {
    expect(
      contrast(token(tokenBlock(css, ':root'), '--sl-text-secondary'), token(tokenBlock(css, ':root'), '--sl-card-artifact')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
    expect(
      contrast(token(tokenBlock(css, '.dark'), '--sl-text-secondary'), token(tokenBlock(css, '.dark'), '--sl-card-artifact')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
  });

  it('paints the amber hint on the warning ink token, never on the raw warning', () => {
    const hint = /data-vision-warning="true"[\s\S]*?<\/div>/u.exec(section)?.[0] ?? '';
    expect(hint).toContain('bg-warning-soft');
    expect(hint).toContain('text-warning-ink');
    expect(hint).not.toMatch(/text-warning(?!-ink)/u);
  });

  it('paints the source badge on the accessible ink tokens', () => {
    const badge = /export function ModelSourceBadge[\s\S]*?\n\}/u.exec(section)?.[0] ?? '';
    expect(badge).toContain('bg-accent-soft');
    expect(badge).toContain('text-accent-ink');
    expect(badge).not.toMatch(/text-accent(?!-ink)/u);
    expect(badge).toContain('bg-surface-sunken');
    expect(badge).toContain('text-text-secondary');
  });

  /**
   * R1 P2-3: the degraded picker's retry link printed `text-accent` on the amber `warning-soft`
   * ground, which measured 4.01:1 (light) / 4.39:1 (dark) — under the 4.5:1 floor for 11px text.
   * It now sits on the neutral sunken ground in `accent-ink`; those two pairings are pinned here,
   * and the old pairing is spelled out so a future edit cannot quietly restore it.
   */
  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the degraded picker readable (%s)', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    // The retry link.
    expect(
      contrast(token(block, '--sl-accent-ink'), token(block, '--sl-surface-sunken')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
    // The failure copy beside it.
    expect(
      contrast(token(block, '--sl-text-secondary'), token(block, '--sl-surface-sunken')),
    ).toBeGreaterThanOrEqual(MIN_CARD_RATIO);
    // The pairing that failed, kept as a regression note: it must stay below the floor, so a
    // re-introduction of it (accent on the amber ground) is caught by the source guard below.
    expect(
      contrast(token(block, '--sl-accent'), token(block, '--sl-warning-soft')),
    ).toBeLessThan(MIN_CARD_RATIO);
  });

  it('paints the retry link and its placeholder on the accessible tokens', () => {
    const from = section.indexOf('function ModelPickerPlaceholder');
    const to = section.indexOf('export function ModelSourceBadge');
    const placeholder = from < 0 || to < from ? '' : section.slice(from, to);
    expect(placeholder).toContain('bg-surface-sunken');
    expect(placeholder).toContain('text-text-secondary');
    expect(placeholder).toContain('text-accent-ink');
    expect(placeholder).not.toMatch(/text-accent(?!-ink)/u);
    // The degraded row must not fall back to the amber ground the failing version used.
    expect(placeholder).not.toContain('bg-warning-soft');
  });

  it('keeps the step card chip on the secondary ink', () => {
    const chip = /function ModelBadgeChip[\s\S]*?\n\}/u.exec(card)?.[0] ?? '';
    expect(chip).toContain('bg-card-artifact');
    expect(chip).toContain('text-text-secondary');
    expect(chip).not.toMatch(/text-accent(?!-ink)/u);
  });
});

/**
 * Issue #67: the JSON and Markdown views draw syntax inks, type pills, table headers and
 * markdown code on their own grounds. Every pair below is small text (11-13px), so the 4.8:1
 * guard applies. The card's own ground is used where the card draws the text, so a token that
 * only clears the threshold on white would still fail here.
 */
describe('JSON and Markdown rendering tokens', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');
  const issue67Tokens = [
    '--sl-json-key',
    '--sl-json-string',
    '--sl-json-number',
    '--sl-json-boolean',
    '--sl-json-null',
    '--sl-json-pill-bg',
    '--sl-json-pill-ink',
    '--sl-json-pill-border',
    '--sl-json-guide',
    '--sl-table-header-bg',
    '--sl-table-border',
    '--sl-table-stripe',
    '--sl-table-row-hover',
    '--sl-md-code-bg',
    '--sl-md-code-border',
    '--sl-md-code-ink',
    '--sl-md-quote-bg',
    '--sl-md-quote-border',
    '--sl-md-link',
  ];

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('defines all 19 issue #67 tokens in the %s theme', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    for (const name of issue67Tokens) {
      expect(() => token(block, name), name).not.toThrow();
    }
  });

  it.each([
    ['light', ':root', '--sl-card-artifact'],
    ['dark', '.dark', '--sl-card-artifact'],
  ])('keeps every JSON syntax ink legible on the %s card ground', (_theme, selector, ground) => {
    const block = tokenBlock(css, selector);
    for (const ink of [
      '--sl-json-key',
      '--sl-json-string',
      '--sl-json-number',
      '--sl-json-boolean',
      '--sl-json-null',
    ]) {
      expect(contrast(token(block, ink), token(block, ground)), ink).toBeGreaterThanOrEqual(
        MIN_RATIO,
      );
    }
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s null ink legible on a hovered table row', (_theme, selector) => {
    // The tree/table highlight is the tightest ground a null prints on: 4.86:1 light /
    // 4.84:1 dark in the design, so it is pinned rather than assumed.
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-json-null'), token(block, '--sl-table-row-hover')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s type pill legible on its own ground', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-json-pill-ink'), token(block, '--sl-json-pill-bg')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s markdown code legible on its code ground', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-md-code-ink'), token(block, '--sl-md-code-bg')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s markdown link legible on the card ground', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-md-link'), token(block, '--sl-card-artifact')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s quote legible on its quote ground', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-text-secondary'), token(block, '--sl-md-quote-bg')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps the %s table header legible on its header ground', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(
      contrast(token(block, '--sl-text-primary'), token(block, '--sl-table-header-bg')),
    ).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  it('maps the JSON/table/markdown tokens into Tailwind theme variables', () => {
    const theme = tokenBlock(css, '@theme inline');
    for (const name of [
      '--color-json-key: var(--sl-json-key);',
      '--color-json-string: var(--sl-json-string);',
      '--color-json-number: var(--sl-json-number);',
      '--color-json-boolean: var(--sl-json-boolean);',
      '--color-json-null: var(--sl-json-null);',
      '--color-json-pill-bg: var(--sl-json-pill-bg);',
      '--color-json-pill-ink: var(--sl-json-pill-ink);',
      '--color-json-pill-border: var(--sl-json-pill-border);',
      '--color-json-guide: var(--sl-json-guide);',
      '--color-table-header-bg: var(--sl-table-header-bg);',
      '--color-table-border: var(--sl-table-border);',
      '--color-table-stripe: var(--sl-table-stripe);',
      '--color-table-row-hover: var(--sl-table-row-hover);',
      '--color-md-code-bg: var(--sl-md-code-bg);',
      '--color-md-code-border: var(--sl-md-code-border);',
      '--color-md-code-ink: var(--sl-md-code-ink);',
      '--color-md-quote-bg: var(--sl-md-quote-bg);',
      '--color-md-quote-border: var(--sl-md-quote-border);',
      '--color-md-link: var(--sl-md-link);',
    ]) {
      expect(theme).toContain(name);
    }
  });
});

/**
 * Dual-theme UI audit P0-1/P0-2: the modal scrim must be a deep ink in both themes (dark
 * mode used to wash out with `bg-text-primary/40`), and the success/warning solid fills a
 * white label sits on must clear AA in light and dark alike.
 */
describe('scrim and solid status fills', () => {
  const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8');

  it('defines the scrim as a deep ink in both themes', () => {
    expect(token(tokenBlock(css, ':root'), '--sl-scrim')).toBe('#131b2e');
    expect(token(tokenBlock(css, '.dark'), '--sl-scrim')).toBe('#020617');
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps white on the %s solid success fill at or above 4.5:1', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(contrast('#ffffff', token(block, '--sl-success-solid'))).toBeGreaterThanOrEqual(
      MIN_BUTTON_RATIO,
    );
  });

  it.each([
    ['light', ':root'],
    ['dark', '.dark'],
  ])('keeps white on the %s solid warning fill at or above 4.5:1', (_theme, selector) => {
    const block = tokenBlock(css, selector);
    expect(contrast('#ffffff', token(block, '--sl-warning-solid'))).toBeGreaterThanOrEqual(
      MIN_BUTTON_RATIO,
    );
  });

  it('maps the scrim and solid status tokens into Tailwind theme variables', () => {
    const theme = tokenBlock(css, '@theme inline');
    for (const name of [
      '--color-scrim: var(--sl-scrim);',
      '--color-success-solid: var(--sl-success-solid);',
      '--color-warning-solid: var(--sl-warning-solid);',
      '--color-danger-solid: var(--sl-danger-solid);',
      '--color-warning-ink: var(--sl-warning-ink);',
    ]) {
      expect(theme).toContain(name);
    }
  });
});
