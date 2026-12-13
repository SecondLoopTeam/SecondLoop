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
  const card = readFileSync(
    new URL('../../../packages/ui-canvas/src/ArtifactCard.tsx', import.meta.url),
    'utf8',
  );

  /**
   * The card grew a type-switcher, so there are now more accent-soft badges than the two
   * the original guard counted. The rule it protects is unchanged — an accent-soft badge is
   * only legible on `text-accent-ink` — so the guard checks every badge instead of a count.
   */
  it('keeps every accent-soft badge on the accessible ink token', () => {
    const badgeLines = card
      .split('\n')
      .filter((line) => line.includes('bg-accent-soft '));
    expect(badgeLines.length).toBeGreaterThanOrEqual(2);
    for (const line of badgeLines) {
      expect(line).toContain('text-accent-ink');
      expect(line).not.toMatch(/text-accent(?!-ink)/);
    }
  });

  it('still draws the entry role and the manual-edit badge', () => {
    expect(card).toContain("role === '入口'");
    expect(card).toContain('手动改稿');
  });
});

describe('pending approval button classes', () => {
  const topBar = readFileSync(
    new URL('./shell/TopBar.tsx', import.meta.url),
    'utf8',
  );

  it('keeps the disabled badge on the tested surface and ink without fading it', () => {
    const badge = topBar
      .split('\n')
      .find((line) => line.includes('disabled:bg-surface-sunken'));
    expect(badge).toBeDefined();
    expect(badge).toContain('disabled:text-text-muted');
    expect(badge).not.toContain('disabled:opacity-');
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
    './shell/StepInspector.tsx',
    './shell/ImageReviewModal.tsx',
    './shell/RunGateDialog.tsx',
    './shell/DiffAndDraft.tsx',
    './shell/TextReviewModal.tsx',
    './shell/SkillDrawer.tsx',
    './shell/EmptyWorkbench.tsx',
    './shell/FileReviewModal.tsx',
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
    './shell/StepInspector.tsx',
    './shell/ImageReviewModal.tsx',
    './shell/RunGateDialog.tsx',
    './shell/DiffAndDraft.tsx',
    './shell/TextReviewModal.tsx',
    './shell/SkillDrawer.tsx',
    './shell/EmptyWorkbench.tsx',
    './shell/FileReviewModal.tsx',
    './shell/EdgeWarningPanel.tsx',
    './shell/SettingsDialog.tsx',
    './shell/WorkflowAgentPanelBody.tsx',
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
