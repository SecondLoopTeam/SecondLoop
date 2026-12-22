import { describe, expect, it } from 'vitest';
import {
  HUMANIZE_SHORT_INPUT_MAX,
  humanizeTypeDelayMs,
  paceClick,
  paceFill,
  paceScroll,
  type PacedLocator,
  type PacedPage,
} from '../src/browser-mcp-gateway.js';

/**
 * Issue #57 M5 — light human pacing (site-scoped, global default OFF).
 *
 * Asserted against a fake page/locator: the two switch states differ exactly as specified and
 * the OFF state produces zero extra mouse events (byte-for-byte today's fast path).
 */

interface Calls {
  fill: string[];
  pressSequentially: Array<{ value: string; delay: number | undefined }>;
  click: number;
  move: Array<{ x: number; y: number }>;
  wheel: Array<{ dx: number; dy: number }>;
}

function fake(): { page: PacedPage; locator: PacedLocator; calls: Calls } {
  const calls: Calls = { fill: [], pressSequentially: [], click: 0, move: [], wheel: [] };
  const page: PacedPage = {
    mouse: {
      async move(x, y) {
        calls.move.push({ x, y });
      },
      async wheel(dx, dy) {
        calls.wheel.push({ dx, dy });
      },
    },
  };
  const locator: PacedLocator = {
    async fill(value) {
      calls.fill.push(value);
    },
    async pressSequentially(value, options) {
      calls.pressSequentially.push({ value, delay: options?.delay });
    },
    async click() {
      calls.click += 1;
    },
    async boundingBox() {
      return { x: 0, y: 0, width: 100, height: 40 }; // centre (50, 20)
    },
  };
  return { page, locator, calls };
}

describe('humanizeTypeDelayMs', () => {
  it('stays within 60±40ms (20..100)', () => {
    expect(humanizeTypeDelayMs(() => 0)).toBe(20);
    expect(humanizeTypeDelayMs(() => 0.5)).toBe(60);
    expect(humanizeTypeDelayMs(() => 1)).toBe(100);
  });
});

describe('paceFill — switch off vs on', () => {
  it('OFF: uses plain fill, no pressSequentially, no mouse events', async () => {
    const { page, locator, calls } = fake();
    await paceFill(page, locator, '短输入', { humanize: false });
    expect(calls.fill).toEqual(['短输入']);
    expect(calls.pressSequentially).toHaveLength(0);
    expect(calls.move).toHaveLength(0);
    expect(calls.wheel).toHaveLength(0);
  });

  it('ON: types short input (≤40) with a jittered delay', async () => {
    const { page, locator, calls } = fake();
    const value = '你好，世界';
    expect(value.length).toBeLessThanOrEqual(HUMANIZE_SHORT_INPUT_MAX);
    await paceFill(page, locator, value, { humanize: true, rng: () => 0.5 });
    expect(calls.fill).toHaveLength(0);
    expect(calls.pressSequentially).toEqual([{ value, delay: 60 }]);
  });

  it('ON: long input (>40) still uses atomic fill', async () => {
    const { page, locator, calls } = fake();
    const value = 'a'.repeat(41);
    await paceFill(page, locator, value, { humanize: true });
    expect(calls.fill).toEqual([value]);
    expect(calls.pressSequentially).toHaveLength(0);
  });
});

describe('paceClick — switch off vs on', () => {
  it('OFF: single click, no mouse hover moves', async () => {
    const { page, locator, calls } = fake();
    await paceClick(page, locator, { humanize: false });
    expect(calls.click).toBe(1);
    expect(calls.move).toHaveLength(0);
  });

  it('ON: two jittered mouse moves (≤30px) before the click', async () => {
    const { page, locator, calls } = fake();
    const delays: number[] = [];
    await paceClick(page, locator, {
      humanize: true,
      rng: () => 0.5, // zero jitter → deterministic approach points
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(calls.move).toEqual([
      { x: 26, y: 2 }, // centre (50,20) minus (24,18)
      { x: 50, y: 20 },
    ]);
    expect(calls.click).toBe(1);
    expect(delays.length).toBe(2);
  });

  it('ON: uses the supplied click override after two moves + delays (provider timeout path)', async () => {
    const { page, locator, calls } = fake();
    const delays: number[] = [];
    let overridden = 0;
    await paceClick(page, locator, {
      humanize: true,
      rng: () => 0.5,
      sleep: async (ms) => {
        delays.push(ms);
      },
      click: async () => {
        overridden += 1;
      },
    });
    expect(calls.move).toHaveLength(2);
    expect(delays).toHaveLength(2);
    expect(overridden).toBe(1);
    expect(calls.click).toBe(0);
  });

  it('OFF: uses the click override with zero mouse events', async () => {
    const { page, locator, calls } = fake();
    let overridden = 0;
    await paceClick(page, locator, {
      humanize: false,
      click: async () => {
        overridden += 1;
      },
    });
    expect(overridden).toBe(1);
    expect(calls.move).toHaveLength(0);
  });

  it('ON: jitter never exceeds 30px', async () => {
    const { page, locator, calls } = fake();
    await paceClick(page, locator, {
      humanize: true,
      rng: () => 1, // maximum positive jitter (+30)
      sleep: async () => undefined,
    });
    expect(calls.move).toHaveLength(2);
    // First move: cx-24+30 = 56, cy-18+30 = 32; second: cx+12, cy+12.
    expect(calls.move[0]).toEqual({ x: 56, y: 32 });
    expect(calls.move[1]).toEqual({ x: 62, y: 32 });
    expect(calls.click).toBe(1);
  });
});

describe('paceScroll — switch off vs on', () => {
  it('OFF: one wheel event with the full delta', async () => {
    const { page, calls } = fake();
    await paceScroll(page, 400, { humanize: false });
    expect(calls.wheel).toEqual([{ dx: 0, dy: 400 }]);
  });

  it('ON: 2..5 wheel steps with 80..200ms pacing, summing to the delta', async () => {
    const { page, calls } = fake();
    const delays: number[] = [];
    await paceScroll(page, 400, {
      humanize: true,
      rng: () => 0.5,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(calls.wheel.length).toBeGreaterThanOrEqual(2);
    expect(calls.wheel.length).toBeLessThanOrEqual(5);
    const total = calls.wheel.reduce((sum, step) => sum + step.dy, 0);
    expect(total).toBe(400);
    expect(delays.length).toBe(calls.wheel.length);
    for (const ms of delays) {
      expect(ms).toBeGreaterThanOrEqual(80);
      expect(ms).toBeLessThanOrEqual(200);
    }
  });
});
