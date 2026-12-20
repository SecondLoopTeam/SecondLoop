import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundCardsJson, readScrollStateInPage, scrollAtBottomInPage } from '../src/browser-provider.js';

/**
 * P1-4 pure seams of the browser provider.
 *
 * `readScrollStateInPage` / `scrollAtBottomInPage` pin the selector-container geometry and
 * viewport-window visible text sample that replaced always reading `window.scrollY` and
 * `innerText.slice(0, 300)` (which made local scroll containers look stuck).
 */

interface FakeElement {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  innerText: string;
}

function fakeElement(spec: FakeElement): FakeElement {
  return spec;
}

describe('selector scroll state and visible window (P1-4)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mountContainer(spec: FakeElement) {
    const container = fakeElement(spec);
    vi.stubGlobal('document', {
      querySelector: (selector: string) => (selector === '#list' ? container : null),
      scrollingElement: { scrollTop: 0, scrollHeight: 500, clientHeight: 500 },
      documentElement: { scrollHeight: 500, clientHeight: 500 },
      body: { innerText: 'whole page body' },
    });
    vi.stubGlobal('innerHeight', 600);
    vi.stubGlobal('scrollY', 0);
    return container;
  }

  it('reads the target selector geometry instead of the window when a selector is given', () => {
    const text = Array.from({ length: 100 }, (_v, i) => `item-${String(i)}`).join(' ');
    const container = mountContainer({
      scrollTop: 800,
      scrollHeight: 2000,
      clientHeight: 400,
      innerText: text,
    });

    const state = readScrollStateInPage('#list');
    expect(state.scrollHeight).toBe(2000);
    expect(state.viewportHeight).toBe(400);
    expect(state.scrollY).toBe(800);
    // Not the top 300 chars: the visible window reflects the scrolled position.
    expect(state.visibleSummary).not.toContain('item-0 ');
    expect(state.visibleSummary).toContain('item-');

    // The target's own bottom check must not read the window (which is at scrollY 0).
    expect(scrollAtBottomInPage('#list')).toEqual({ scrollHeight: 2000, atBottom: false });
    container.scrollTop = 1600;
    expect(scrollAtBottomInPage('#list')).toEqual({ scrollHeight: 2000, atBottom: true });
    expect(readScrollStateInPage('#list').visibleSummary).not.toBe(state.visibleSummary);
  });

  it('changes visibleSummary as a list scrolls or updates in place, even at a fixed height', () => {
    const first = Array.from({ length: 80 }, (_v, i) => `row-${String(i)}`).join(' ');
    const container = mountContainer({
      scrollTop: 200,
      scrollHeight: 1000,
      clientHeight: 200,
      innerText: first,
    });
    const a = readScrollStateInPage('#list');
    container.innerText = Array.from({ length: 80 }, (_v, i) => `fresh-${String(i)}`).join(' ');
    const b = readScrollStateInPage('#list');
    expect(b.visibleSummary).not.toBe(a.visibleSummary);
  });

  it('falls back to window geometry for an unscoped scroll', () => {
    vi.stubGlobal('scrollY', 250);
    vi.stubGlobal('innerHeight', 500);
    vi.stubGlobal('document', {
      querySelector: () => null,
      scrollingElement: { scrollTop: 250, scrollHeight: 1000, clientHeight: 500 },
      documentElement: { scrollHeight: 1000, clientHeight: 500 },
      body: { innerText: Array.from({ length: 100 }, (_v, i) => `page-${String(i)}`).join(' ') },
    });
    const state = readScrollStateInPage(null);
    expect(state.scrollY).toBe(250);
    expect(state.scrollHeight).toBe(1000);
    expect(state.viewportHeight).toBe(500);
    expect(state.visibleSummary).not.toContain('page-0 ');
  });
});


describe('extract cards JSON budget (Issue #30 P2-5)', () => {
  const cards = [
    { title: '作品一', text: '第一条作品正文内容', metrics: [{ label: '点赞', labelSource: 'aria-label', value: '5883', paired: true }] },
    { title: '作品二', text: '第二条作品正文内容', metrics: [{ label: '点赞', labelSource: 'aria-label', value: '12.4万', paired: true }] },
    { title: '作品三', text: '第三条作品正文内容', metrics: [{ label: '点赞', labelSource: 'aria-label', value: '1024', paired: true }] },
  ];

  it('returns the full JSON unchanged when within maxChars', () => {
    const result = boundCardsJson(cards, 10_000);
    expect(result.truncated).toBe(false);
    expect(JSON.parse(result.content)).toEqual(cards);
  });

  it('drops whole cards from the tail and keeps valid JSON when over maxChars', () => {
    const full = JSON.stringify(cards);
    const maxChars = full.length - 20;
    const result = boundCardsJson(cards, maxChars);
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBeLessThanOrEqual(maxChars);
    const parsed = JSON.parse(result.content) as typeof cards;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThan(cards.length);
    expect(parsed).toEqual(cards.slice(0, parsed.length));
  });

  it('stays valid JSON even for a tiny budget', () => {
    const result = boundCardsJson(cards, 1);
    expect(result.truncated).toBe(true);
    expect(result.content).toBe('[]');
    expect(JSON.parse(result.content)).toEqual([]);
  });
});
