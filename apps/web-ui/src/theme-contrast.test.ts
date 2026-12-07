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

  it('uses the accessible ink token on both accent-soft badges', () => {
    const badgeLines = card
      .split('\n')
      .filter((line) => line.includes('bg-accent-soft '));
    expect(badgeLines).toHaveLength(2);
    for (const line of badgeLines) {
      expect(line).toContain('text-accent-ink');
      expect(line).not.toMatch(/text-accent(?!-ink)/);
    }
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
