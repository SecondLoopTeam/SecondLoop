import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Issue #68 明暗双主题对比度锁。
 *
 * The new 1A surfaces (top-bar unread badge, four-state step footer, evolution toast and the
 * records drawer) all paint on existing `theme.css` semantic tokens. These measure the token
 * pairs actually used in both themes so a future token edit cannot quietly regress legibility,
 * and forbid hardcoded hex literals in the new components.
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

const css = readFileSync(new URL('../theme.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const light = tokenBlock(css, ':root');
const dark = tokenBlock(css, '.dark');

const PAIRS: Array<{ name: string; fg: string; bg: string; min: number }> = [
  { name: 'accent-ink on accent-soft', fg: '--sl-accent-ink', bg: '--sl-accent-soft', min: 4.8 },
  { name: 'success-ink on success-soft', fg: '--sl-success-ink', bg: '--sl-success-soft', min: 4.5 },
  { name: 'warning-ink on warning-soft', fg: '--sl-warning-ink', bg: '--sl-warning-soft', min: 4.5 },
  { name: 'danger-ink on danger-soft', fg: '--sl-danger-ink', bg: '--sl-danger-soft', min: 4.5 },
  { name: 'text-primary on surface-raised', fg: '--sl-text-primary', bg: '--sl-surface-raised', min: 4.5 },
  { name: 'text-secondary on surface-raised', fg: '--sl-text-secondary', bg: '--sl-surface-raised', min: 4.5 },
  { name: 'text-muted on surface-sunken', fg: '--sl-text-muted', bg: '--sl-surface-sunken', min: 4.5 },
  // The drawer diff line-number gutter: the design pins the light value at #434655
  // (9.35:1) and the dark twin at #8a97a8, so both sides clear AA.
  { name: 'diff-gutter on surface', fg: '--sl-diff-gutter', bg: '--sl-surface', min: 4.5 },
];

describe('Issue #68 明暗双主题对比度', () => {
  for (const theme of [
    { name: 'light', block: light },
    { name: 'dark', block: dark },
  ]) {
    it(`keeps every evolution token pair legible in ${theme.name}`, () => {
      for (const pair of PAIRS) {
        const ratio = contrast(token(theme.block, pair.fg), token(theme.block, pair.bg));
        expect(ratio, `${pair.name} (${theme.name})`).toBeGreaterThanOrEqual(pair.min);
      }
    });

    it(`keeps the drawer diff gutter on the design's opaque light value in ${theme.name}`, () => {
      const gutter = token(theme.block, '--sl-diff-gutter');
      expect(gutter).toBe(theme.name === 'light' ? '#434655' : '#8a97a8');
    });

    it(`keeps the solid accent unread badge white-on-blue in ${theme.name}`, () => {
      expect(token(theme.block, '--sl-accent-solid')).toBe('#2563eb');
      expect(contrast('#ffffff', token(theme.block, '--sl-accent-solid'))).toBeGreaterThanOrEqual(5);
    });
  }

  it('uses only semantic tokens (no hardcoded hex colours) in the new evolution surfaces', () => {
    const files = [
      new URL('../shell/TopBar.tsx', import.meta.url),
      new URL('../shell/ShellMenus.tsx', import.meta.url),
      new URL('../shell/SkillEvolutionToast.tsx', import.meta.url),
      new URL('../shell/SkillEvolutionRecordsDrawer.tsx', import.meta.url),
      new URL('../shell/StepModifyHistoryPanel.tsx', import.meta.url),
      new URL('../shell/SkillEvolutionPanel.tsx', import.meta.url),
      new URL('../shell/SkillVersionScoreTable.tsx', import.meta.url),
      new URL('../shell/SkillVersionTrialDialog.tsx', import.meta.url),
      new URL('../../../../packages/ui-canvas/src/StepCard.tsx', import.meta.url),
    ];
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
        .replace(/\r\n/g, '\n')
        .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, '');
      expect(source, file.pathname).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
    }
  });
});
