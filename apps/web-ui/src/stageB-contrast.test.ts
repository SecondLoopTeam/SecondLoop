import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Issue #52 stage B dark/light contrast locks (delivery doc §4).
 *
 * The delivery audit calibrated four dark token pairs for AA; the stage-B P2 adds the
 * excluded row's ≥3:1 floor. These measure the CSS variables directly so a theme edit
 * cannot quietly regress them.
 */

function tokenBlock(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  const end = css.indexOf('\n}', start);
  return css.slice(start, end);
}

function token(block: string, name: string): string {
  const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(block);
  if (match === null) throw new Error(`missing ${name}`);
  return match[1] ?? '';
}

function channel(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  return (
    0.2126 * channel((value >> 16) & 255) +
    0.7152 * channel((value >> 8) & 255) +
    0.0722 * channel(value & 255)
  );
}

function contrast(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  const [lighter, darker] = a > b ? [a, b] : [b, a];
  return (lighter + 0.05) / (darker + 0.05);
}

const css = readFileSync(new URL('./theme.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const light = tokenBlock(css, ':root');
const dark = tokenBlock(css, '.dark');

describe('stage B dark token calibration', () => {
  it('keeps the primary run / runtime badge at #2563eb with white ≥ 5:1', () => {
    expect(token(dark, '--sl-accent-solid')).toBe('#2563eb');
    expect(contrast('#ffffff', token(dark, '--sl-accent-solid'))).toBeGreaterThanOrEqual(5);
  });

  it('keeps the dark selected blue on #1e293b ≥ 5:1', () => {
    expect(token(dark, '--sl-selected-bg')).toBe('#1e293b');
    expect(token(dark, '--sl-selected-ink')).toBe('#93c5fd');
    expect(
      contrast(token(dark, '--sl-selected-ink'), token(dark, '--sl-selected-bg')),
    ).toBeGreaterThanOrEqual(5);
  });

  it('repaints the independent concurrency solid to Teal #0f766e in both themes with white ≥ 5:1', () => {
    for (const [name, block] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      expect(token(block, '--sl-independent-solid'), name).toBe('#0f766e');
      expect(contrast('#ffffff', token(block, '--sl-independent-solid')), name).toBeGreaterThanOrEqual(5);
    }
  });

  it('paints same-source resume Indigo #4f46e5 in both themes with white ≥ 4.5:1', () => {
    for (const [name, block] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      expect(token(block, '--sl-same-solid'), name).toBe('#4f46e5');
      expect(contrast('#ffffff', token(block, '--sl-same-solid')), name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('maps the new tokens into the Tailwind theme', () => {
    expect(css).toContain('--color-selected-ink: var(--sl-selected-ink);');
    expect(css).toContain('--color-independent-solid: var(--sl-independent-solid);');
    expect(css).toContain('--color-lane-same-bg: var(--sl-lane-same-bg);');
    expect(css).toContain('--color-lane-indep-bg: var(--sl-lane-indep-bg);');
    expect(css).toContain('--color-excluded-ink: var(--sl-excluded-ink);');
    // Issue #126: the Indigo same-source family is a first-class Tailwind colour too.
    expect(css).toContain('--color-same-solid: var(--sl-same-solid);');
    expect(css).toContain('--color-same-ink: var(--sl-same-ink);');
    expect(css).toContain('--color-same-soft: var(--sl-same-soft);');
  });
});

describe('stage B legibility floors', () => {
  it('keeps the excluded review row at or above 3:1 in both themes', () => {
    for (const [name, block] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      expect(
        contrast(token(block, '--sl-excluded-ink'), token(block, '--sl-surface')),
        name,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps the independent ink readable on its soft ground in both themes', () => {
    for (const [name, block] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      expect(
        contrast(token(block, '--sl-independent-ink'), token(block, '--sl-independent-soft')),
        name,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the same-source Indigo ink readable on its soft ground in both themes', () => {
    for (const [name, block] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      expect(
        contrast(token(block, '--sl-same-ink'), token(block, '--sl-same-soft')),
        name,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the trial-preview badge ink readable on its ground in both themes', () => {
    for (const [name, block] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      expect(
        contrast(token(block, '--sl-trial-preview-ink'), token(block, '--sl-trial-preview-bg')),
        name,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
