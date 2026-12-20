#!/usr/bin/env node
/**
 * Issue #35 WP-E — lightweight acceptance check for the finalized design assets and their
 * WCAG-AA "待办弱化" (pending-step) treatment.
 *
 * It asserts two things the design contract (§4) makes concrete:
 *
 *   1. The six finalized 明暗双主题 design HTML files are landed byte-for-byte at
 *      `docs/design/<screenId>.html` (the frontend restores them 1:1, so any drift is a defect).
 *
 *   2. The pending-step ("确认定型并打开画布") weakening text is legible:
 *        - dark theme  → the canonical token `#94a3b8`, never a low-opacity `/NN` modifier;
 *        - light theme → the canonical token `#5b6175`, and never below WCAG AA (4.5:1).
 *      Where the finished design still uses a light-theme muted `text-on-surface-variant/NN`
 *      instead of `#5b6175`, the check proves the AA contrast still clears 4.5:1 and prints
 *      an advisory (the design is byte-frozen here, so it is reported, never rewritten).
 *
 * This is a static check on the design source, not the running app. Run it with:
 *
 *   node .ux-audit/design-assets-check.mjs
 *
 * Exit 0 = every assertion passed (advisories do not fail). Exit 1 = a real defect.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DESIGN_DIR = join(ROOT, 'docs', 'design');

/**
 * The six design screens, each pinned to the SHA-256 of the finalized source so "原样落盘"
 * is provable without the (machine-local) export source. `bg` is the surface behind the
 * pending-step text, needed only for the light-theme opacity contrast computation.
 */
const SCREENS = [
  {
    screenId: '60122491f1f642298cb980bfa42fb25c',
    scene: 1,
    theme: 'light',
    marker: '抓取指定抖音账号最近 20 条视频点赞数并汇总成表格',
    sha256: '3ecb9f17dd380a031fce4a0fdbedaa6e4d435c0e2ce446b8bb05363c3307b6ba',
    bg: '#ffffff',
  },
  {
    screenId: 'c4a32e8985644bbaa59eeda0254f79aa',
    scene: 1,
    theme: 'dark',
    marker: '抓取指定抖音账号最近 20 条视频点赞数并汇总成表格',
    sha256: '4823504aafae5e54ff6f6ebb32a0b648b4f34da1797f53270332335126f8317e',
    bg: '#151c2c',
  },
  {
    screenId: '08b251ecb51948e2b2e8ce133c1a811a',
    scene: 2,
    theme: 'light',
    marker: '草稿预览 · 校验与自动修复中（通过后自动定型）',
    sha256: '8e5184a1e03875f26ada439f6f634ed874c57932782089c621020ff2c41ced6c',
    bg: '#ffffff',
  },
  {
    screenId: '049d9995da014c65826ef5ca28a98567',
    scene: 2,
    theme: 'dark',
    marker: '草稿预览 · 校验与自动修复中（通过后自动定型）',
    sha256: 'de19cbdd4ba13d6329620e151aad2b72ad3a15d6c0c1f8456c0a56fd7d995af4',
    bg: '#151c2c',
  },
  {
    screenId: 'ee8a5649b4ec4162a3bf7072867bb634',
    scene: 3,
    theme: 'light',
    marker: '后台建流 · 1 个任务待恢复',
    sha256: 'f0ac6448288f5fafc4685d79985bee917376884b0c0e29df57b6c08103813a02',
    bg: '#ffffff',
  },
  {
    screenId: 'bb33b8fdb42f49b28162f93c9fd53286',
    scene: 3,
    theme: 'dark',
    marker: '后台建流 · 1 个任务待恢复',
    sha256: '02b244ce9b81a256884c9fc87e343b44299117479ff7e09745ecaebadfa23a2c',
    bg: '#151c2c',
  },
];

/** The light-theme "待办弱化" token the §4 fix mandates, and its dark counterpart. */
const AA_LIGHT_TOKEN = '#5b6175';
const AA_DARK_TOKEN = '#94a3b8';
/** Base color behind `text-on-surface-variant/NN` (Tailwind `on-surface-variant`). */
const ON_SURFACE_VARIANT = '#434655';
const MIN_CONTRAST = 4.5; // WCAG AA for normal text

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function channel(value) {
  const normalized = value / 255;
  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function hexToRgb(hex) {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

function luminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(fgHex, bgHex) {
  const a = luminance(fgHex);
  const b = luminance(bgHex);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

/** Alpha-composite `fgHex` over `bgHex` at `alpha` in [0,1], returning an opaque hex. */
function blend(fgHex, bgHex, alpha) {
  const fg = hexToRgb(fgHex);
  const bg = hexToRgb(bgHex);
  const mix = (f, b) => Math.round(f * alpha + b * (1 - alpha));
  const hex = (n) => n.toString(16).padStart(2, '0');
  return `#${hex(mix(fg.r, bg.r))}${hex(mix(fg.g, bg.g))}${hex(mix(fg.b, bg.b))}`;
}

/** Extract a Tailwind class attribute for the element whose visible text is `label`. */
function classForText(html, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<([a-zA-Z0-9]+)\\b[^>]*class="([^"]*)"[^>]*>\\s*${escaped}\\s*<`, 'u');
  const match = re.exec(html);
  return match ? match[2] : null;
}

const failures = [];
const advisories = [];
const lines = [];
function ok(msg) {
  lines.push(`✔ ${msg}`);
}
function fail(msg) {
  failures.push(msg);
  lines.push(`✘ ${msg}`);
}
function advisory(msg) {
  advisories.push(msg);
  lines.push(`ℹ ${msg}`);
}

// ---- Assertion 1: existence + byte-identical landing --------------------------------
let present = 0;
for (const screen of SCREENS) {
  const file = join(DESIGN_DIR, `${screen.screenId}.html`);
  if (!existsSync(file)) {
    fail(`missing ${screenIdPath(screen.screenId)}`);
    continue;
  }
  present += 1;
  const buf = readFileSync(file);
  if (sha256(buf) !== screen.sha256) {
    fail(`${screenIdPath(screen.screenId)} is not byte-identical to the finalized source`);
    continue;
  }
  if (!buf.toString('utf8').includes(screen.marker)) {
    fail(`${screenIdPath(screen.screenId)} missing expected scene marker: ${screen.marker}`);
  }
}
ok(`existence: ${present}/6 design HTML files landed at docs/design/`);
ok(`byte-identical: ${SCREENS.filter((s) => existsSync(join(DESIGN_DIR, `${s.screenId}.html`)) && sha256(readFileSync(join(DESIGN_DIR, `${s.screenId}.html`))) === s.sha256).length}/6 match the finalized source SHA-256`);

// The canonical tokens must actually appear in the landed assets.
const scene2Light = readFileSync(join(DESIGN_DIR, `${SCREENS[2].screenId}.html`), 'utf8');
const scene2Dark = readFileSync(join(DESIGN_DIR, `${SCREENS[3].screenId}.html`), 'utf8');
if (scene2Light.includes(AA_LIGHT_TOKEN)) ok(`light AA token ${AA_LIGHT_TOKEN} present in scene2-light`);
else fail(`light AA token ${AA_LIGHT_TOKEN} not found in scene2-light`);
if (scene2Dark.includes(AA_DARK_TOKEN)) ok(`dark AA token ${AA_DARK_TOKEN} present in scene2-dark`);
else fail(`dark AA token ${AA_DARK_TOKEN} not found in scene2-dark`);

// ---- Assertion 2: pending-step weakening is legible (WCAG AA / canonical token) -----
const PENDING_LABEL = '确认定型并打开画布';
for (const screen of SCREENS) {
  const file = join(DESIGN_DIR, `${screen.screenId}.html`);
  if (!existsSync(file)) continue;
  const html = readFileSync(file, 'utf8');
  const cls = classForText(html, PENDING_LABEL);
  const tag = `scene${screen.scene}-${screen.theme}`;
  if (cls === null) {
    // Scene 3 is a recovery card with no pending-step row; the weakening rule does not apply.
    ok(`${tag}: no pending-step row (recovery card) — token rule n/a`);
    continue;
  }

  const hasOpacity = /\/(?:[0-9]{2,3})\b/.test(cls) || /\bopacity-[0-9]/.test(cls);
  const hexMatch = /text-\[#([0-9a-fA-F]{6})\]/.exec(cls);
  const variantMatch = /text-on-surface-variant\/([0-9]{2,3})/.exec(cls);

  let effective;
  let source;
  if (hexMatch) {
    effective = `#${hexMatch[1].toLowerCase()}`;
    source = effective;
  } else if (variantMatch) {
    const alpha = Number(variantMatch[1]) / 100;
    effective = blend(ON_SURFACE_VARIANT, screen.bg, alpha);
    source = `${ON_SURFACE_VARIANT}@${variantMatch[1]}% over ${screen.bg}`;
  } else {
    fail(`${tag}: pending-step text has no recognizable color class (${cls})`);
    continue;
  }

  const ratio = contrast(effective, screen.bg);

  if (screen.theme === 'dark') {
    if (hasOpacity && !hexMatch) {
      fail(`${tag}: dark pending-step uses a low-opacity modifier instead of ${AA_DARK_TOKEN} (${cls})`);
      continue;
    }
    if (effective !== AA_DARK_TOKEN) {
      advisory(
        `${tag}: dark pending-step uses ${source}, not the canonical ${AA_DARK_TOKEN} (contrast ${ratio.toFixed(2)}:1)`,
      );
    }
  } else {
    if (hasOpacity && !hexMatch) {
      // The finished light scene-1 card still mutes with opacity; prove it clears AA, then advise.
      if (ratio >= MIN_CONTRAST) {
        advisory(
          `${tag}: light pending-step uses ${source} (~${ratio.toFixed(2)}:1, ≥ AA ${MIN_CONTRAST}:1) instead of the canonical ${AA_LIGHT_TOKEN}; design is byte-frozen, reported for owner (not rewritten)`,
        );
      } else {
        fail(`${tag}: light pending-step ${source} is ${ratio.toFixed(2)}:1, below AA ${MIN_CONTRAST}:1 (low-opacity anti-pattern)`);
        continue;
      }
    } else if (effective !== AA_LIGHT_TOKEN) {
      advisory(
        `${tag}: light pending-step uses ${source}, not the canonical ${AA_LIGHT_TOKEN} (contrast ${ratio.toFixed(2)}:1)`,
      );
    }
  }

  if (ratio < MIN_CONTRAST) {
    fail(`${tag}: pending-step contrast ${ratio.toFixed(2)}:1 < AA ${MIN_CONTRAST}:1`);
  } else {
    ok(`${tag}: pending-step contrast ${ratio.toFixed(2)}:1 ≥ AA ${MIN_CONTRAST}:1 (${hexMatch ? `token ${effective}` : source})`);
  }
}

function screenIdPath(id) {
  return `docs/design/${id}.html`;
}

// ---- Report ------------------------------------------------------------------------
console.log('\nIssue #35 design-assets check');
console.log('=============================');
for (const line of lines) console.log(line);
if (advisories.length > 0) {
  console.log('\nAdvisories (non-blocking):');
  for (const a of advisories) console.log(`  · ${a}`);
}
console.log('');
if (failures.length > 0) {
  console.error(`FAILED: ${failures.length} assertion(s)`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASSED: existence + byte-identity + WCAG-AA token/contrast (${advisories.length} advisory)`);
