// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  accumulateFrameOffsets,
  buildRef,
  centerOfRect,
  collectCardsInPage,
  collectSnapshotInPage,
  computeTier,
  createSnapshotGeneration,
  cssLengthToDevicePx,
  cssPointToNormalized,
  describeObscurer,
  devicePxToCssLength,
  doesCandidateObscure,
  isInViewport,
  isPointerEventsOpaque,
  isRefStale,
  isVisibleStyle,
  normalizedToCssPoint,
  offsetRect,
  parseRef,
  rectsIntersect,
  sortAndCapElements,
  sortByTierStable,
  type CollectSnapshotResult,
  type SnapshotRect,
} from '../src/browser-snapshot.js';

const doc = (globalThis as unknown as { document: any }).document;

beforeEach(() => {
  doc.body.innerHTML = '';
});

describe('tier ordering & truncation', () => {
  it('maps overlay → 0, viewport → 1, off-screen → 2', () => {
    expect(computeTier({ inOverlay: true, inViewport: false })).toBe(0);
    expect(computeTier({ inOverlay: false, inViewport: true })).toBe(1);
    expect(computeTier({ inOverlay: false, inViewport: false })).toBe(2);
  });

  it('is stable within a tier and orders strictly by tier across them', () => {
    const items = [
      { id: 'a', tier: 2 },
      { id: 'b', tier: 1 },
      { id: 'c', tier: 0 },
      { id: 'd', tier: 1 },
      { id: 'e', tier: 0 },
    ];
    const sorted = sortByTierStable(items, (item) => item.tier);
    expect(sorted.map((item) => item.id)).toEqual(['c', 'e', 'b', 'd', 'a']);
  });

  it('sorts before capping so a top-layer control survives a small cap and reports truncation', () => {
    // 300 off-screen links followed by one overlay dialog button: with the old document-order
    // slice the button was dropped; tier sorting must keep it.
    const items = [
      ...Array.from({ length: 300 }, (_, index) => ({ id: `link-${index}`, tier: 1 })),
      { id: 'dialog-close', tier: 0 },
    ];
    const { elements, truncated } = sortAndCapElements(items, (item) => item.tier, 300);
    expect(truncated).toBe(true);
    expect(elements).toHaveLength(300);
    expect(elements[0]?.id).toBe('dialog-close');
  });

  it('does not report truncation when everything fits', () => {
    const { elements, truncated } = sortAndCapElements(
      [{ tier: 1 }, { tier: 0 }],
      (item) => item.tier,
      5,
    );
    expect(truncated).toBe(false);
    expect(elements).toHaveLength(2);
    expect(elements[0]?.tier).toBe(0);
  });
});

describe('geometry and coordinate conversion', () => {
  const viewport = { width: 1000, height: 500 };

  it('computes rect centre and intersection', () => {
    const rect: SnapshotRect = { x: 10, y: 20, width: 100, height: 40 };
    expect(centerOfRect(rect)).toEqual({ x: 60, y: 40 });
    expect(rectsIntersect(rect, { x: 100, y: 0, width: 50, height: 50 })).toBe(true);
    expect(rectsIntersect(rect, { x: 200, y: 0, width: 50, height: 50 })).toBe(false);
  });

  it('judges viewport membership from the rect and viewport size', () => {
    expect(isInViewport({ x: -10, y: -10, width: 20, height: 20 }, viewport)).toBe(true);
    expect(isInViewport({ x: 1000, y: 0, width: 10, height: 10 }, viewport)).toBe(false);
    expect(isInViewport({ x: 0, y: 600, width: 10, height: 10 }, viewport)).toBe(false);
  });

  it('round-trips CSS points through normalized viewport coordinates', () => {
    const normalized = cssPointToNormalized({ x: 250, y: 100 }, viewport);
    expect(normalized).toEqual({ nx: 0.25, ny: 0.2 });
    expect(normalizedToCssPoint(normalized, viewport)).toEqual({ x: 250, y: 100 });
  });

  it('converts CSS length ↔ device pixels with the ratio, clamping an invalid ratio to 1', () => {
    expect(cssLengthToDevicePx(120, 2)).toBe(240);
    expect(devicePxToCssLength(240, 2)).toBe(120);
    expect(devicePxToCssLength(50, 0)).toBe(50);
  });

  it('accumulates nested frame offsets and translates a frame-relative rect', () => {
    // Outer iframe at (100, 50) in the top page; nested iframe at (20, 10) in the outer frame.
    const offset = accumulateFrameOffsets([
      { x: 20, y: 10 },
      { x: 100, y: 50 },
    ]);
    expect(offset).toEqual({ x: 120, y: 60 });
    expect(offsetRect({ x: 5, y: 6, width: 30, height: 40 }, offset)).toEqual({
      x: 125,
      y: 66,
      width: 30,
      height: 40,
    });
  });

  it('recognises hidden styles and pointer-events decoration', () => {
    expect(isVisibleStyle({ display: 'none' })).toBe(false);
    expect(isVisibleStyle({ visibility: 'hidden' })).toBe(false);
    expect(isVisibleStyle({ opacity: '0' })).toBe(false);
    expect(isVisibleStyle({ display: 'block', visibility: 'visible', opacity: '1' })).toBe(true);
    expect(isPointerEventsOpaque({ pointerEvents: 'none' })).toBe(false);
    expect(isPointerEventsOpaque({ pointerEvents: 'auto' })).toBe(true);
  });
});

describe('ref generation and staleness', () => {
  it('builds and parses a generation-scoped ref', () => {
    const ref = buildRef('g123', 'abc-1');
    expect(ref).toBe('g123:abc-1');
    expect(parseRef(ref)).toEqual({ generation: 'g123', localKey: 'abc-1' });
  });

  it('treats a legacy plain ref as unparseable rather than stale', () => {
    expect(parseRef('e1')).toBeNull();
    expect(parseRef(':x')).toBeNull();
    expect(parseRef('g1:')).toBeNull();
    expect(isRefStale('e1', 'g2')).toBe(false);
  });

  it('flags a ref from an older generation as stale, and a current or unknown one as fresh', () => {
    expect(isRefStale('g123:abc-1', 'g456')).toBe(true);
    expect(isRefStale('g456:abc-1', 'g456')).toBe(false);
    expect(isRefStale('g456:abc-1', undefined)).toBe(false);
  });

  it('creates non-empty, distinct generations', () => {
    const first = createSnapshotGeneration();
    const second = createSnapshotGeneration();
    expect(first).not.toBe('');
    expect(first).not.toBe(second);
  });
});

describe('hit-test judgement', () => {
  it('does not treat the target, its descendants, or an ancestor as an obscurer', () => {
    expect(doesCandidateObscure({ isTargetElement: true })).toBe(false);
    expect(doesCandidateObscure({ containsTarget: true })).toBe(false);
    expect(doesCandidateObscure({ isAncestorOfTarget: true })).toBe(false);
  });

  it('never reports a pointer-events:none decoration as obscuring', () => {
    expect(doesCandidateObscure({ pointerEvents: 'none' })).toBe(false);
    expect(doesCandidateObscure({ pointerEvents: 'auto' })).toBe(true);
  });

  it('describes an obscurer with role and name', () => {
    expect(describeObscurer({ role: 'dialog', name: '登录弹窗' })).toBe('dialog「登录弹窗」');
    expect(describeObscurer({ tag: 'div', name: '   ' })).toBe('div');
    expect(describeObscurer({ role: 'div', name: '' })).toBe('div');
  });
});

describe('collectSnapshotInPage (DOM fixture)', () => {
  it('collects a bare close icon span that only has cursor:pointer and ignores plain spans', () => {
    doc.body.innerHTML = `
      <span id="plain">普通文本</span>
      <span id="close" style="cursor:pointer" aria-label="关闭">×</span>
      <svg id="svgi" style="cursor:pointer"></svg>
    `;
    const result = collectSnapshotInPage({ mode: 'text', cap: 300, refPrefix: 'g1:' });
    const refs = result.elements.map((element) => element.role + ':' + element.name);
    expect(result.elements.some((element) => element.name === '关闭' || element.name === '×')).toBe(
      true,
    );
    // The plain span carries no interactivity signal and must not be collected.
    expect(refs.some((entry) => entry.includes('普通文本'))).toBe(false);
    // Every element carries a generation-prefixed ref and the matching attribute for lookup.
    for (const element of result.elements) {
      expect(element.ref.startsWith('g1:')).toBe(true);
    }
    const close = doc.getElementById('close');
    expect(close.getAttribute('data-sl-ref')).toMatch(/^g1:/u);
  });

  it('pierces an open shadow root and records the shadow-hosted element', () => {
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const button = doc.createElement('button');
    button.textContent = 'Shadow 按钮';
    shadow.appendChild(button);

    const result = collectSnapshotInPage({ mode: 'text', cap: 300, refPrefix: 'g2:' });
    const found = result.elements.find((element) => element.name === 'Shadow 按钮');
    expect(found).toBeDefined();
    expect(found?.tag).toBe('button');
    expect(found?.ref.startsWith('g2:')).toBe(true);
    expect(button.getAttribute('data-sl-ref')).toBe(found?.ref);
  });

  it('sorts a top dialog close control ahead of document links and flags truncation', () => {
    const links = Array.from(
      { length: 12 },
      (_, index) => `<a href="/p${index}">link ${index}</a>`,
    ).join('');
    doc.body.innerHTML = `${links}
      <div role="dialog" aria-modal="true">
        <button id="close">关闭</button>
      </div>`;
    const result = collectSnapshotInPage({ mode: 'text', cap: 3, refPrefix: 'g3:' });
    expect(result.truncated).toBe(true);
    expect(result.elements).toHaveLength(3);
    expect(result.elements[0]?.name).toBe('关闭');
  });

  it('scans a portal dialog close icon before the bounded generic icon budget (P1-1)', () => {
    // Many ordinary interactive icon carriers exhaust a tiny generic scan budget under the old
    // document-order scan; a bare × inside a portal dialog appended at the end of <body> must
    // still be collected because overlay subtrees are scanned first.
    const filler = Array.from(
      { length: 20 },
      (_, index) => `<span class="dot-${index}" style="cursor:pointer">·</span>`,
    ).join('');
    doc.body.innerHTML = `${filler}
      <div role="dialog" aria-modal="true">
        <span id="popup-close" style="cursor:pointer">×</span>
      </div>`;
    const result = collectSnapshotInPage({
      mode: 'text',
      cap: 300,
      refPrefix: 'g9:',
      iconScanCap: 2,
    });
    expect(result.elements.some((element) => element.name === '×')).toBe(true);
  });

  it('never echoes the value of a password input', () => {
    doc.body.innerHTML = `<input id="pw" type="password" value="s3cr3t-value" />`;
    const result: CollectSnapshotResult = collectSnapshotInPage({
      mode: 'text',
      cap: 300,
      refPrefix: 'g4:',
    });
    expect(JSON.stringify(result.elements)).not.toContain('s3cr3t-value');
    const pw = result.elements.find((element) => element.tag === 'input');
    expect(pw?.inputType).toBe('password');
    expect(pw?.value).toBeUndefined();
  });

  it('attaches rect/inViewport/visible metadata to each element', () => {
    doc.body.innerHTML = `<button id="ok">OK</button>`;
    const result = collectSnapshotInPage({ mode: 'text', cap: 300, refPrefix: 'g5:' });
    const button = result.elements[0];
    expect(button).toBeDefined();
    expect(button?.visible).toBe(true);
    expect(button?.inViewport).toBe(true);
    expect(button?.clickable).toBe(true);
    expect(button?.rect).toEqual({ x: expect.any(Number), y: expect.any(Number), width: expect.any(Number), height: expect.any(Number) });
  });
});


describe('accessible name resolution (Issue #30)', () => {
  it('records nameSource and keeps raw aria-label/title when they differ from the name', () => {
    doc.body.innerHTML = `
      <span id="lbl">关闭对话框</span>
      <button id="labelled" aria-labelledby="lbl" aria-label="备用名称" title="提示文本">×</button>
      <button id="aria" aria-label="点赞">点赞</button>
      <span id="count" style="cursor:pointer">5883</span>
      <svg id="svg" style="cursor:pointer"><title>分享</title></svg>
      <input id="ph" placeholder="请输入关键词" />
    `;
    const result = collectSnapshotInPage({ mode: 'text', cap: 300, refPrefix: 'g-name:' });
    const byId = (id: string) => {
      const el = doc.getElementById(id);
      const ref = el?.getAttribute('data-sl-ref');
      return result.elements.find((entry) => entry.ref === ref);
    };
    expect(byId('labelled')).toMatchObject({
      name: '关闭对话框',
      nameSource: 'aria-labelledby',
      ariaLabel: '备用名称',
      title: '提示文本',
    });
    expect(byId('aria')).toMatchObject({ name: '点赞', nameSource: 'aria-label' });
    expect(byId('count')).toMatchObject({ name: '5883', nameSource: 'text' });
    expect(byId('svg')).toMatchObject({ name: '分享', nameSource: 'svg-title' });
    expect(byId('ph')).toMatchObject({ name: '请输入关键词', nameSource: 'placeholder' });
  });
});

describe('collectCardsInPage (Issue #30, site-agnostic)', () => {
  it('groups semantic article cards and pairs page-provided aria-label metrics', () => {
    doc.body.innerHTML = `
      <article>
        <h3>作品一</h3>
        <div><svg role="img" aria-label="点赞"></svg><span>5883</span></div>
        <a href="https://example.com/v/1">观看</a>
      </article>
      <article>
        <h3>作品二</h3>
        <div><svg role="img" aria-label="点赞"></svg><span>12.4万</span></div>
        <a href="https://example.com/v/2">观看</a>
      </article>
      <article>
        <h3>作品三</h3>
        <div><svg role="img" aria-label="点赞"></svg><span>1024</span></div>
        <a href="https://example.com/v/3">观看</a>
      </article>
    `;
    const cards = collectCardsInPage({ cap: 30 });
    expect(cards).toHaveLength(3);
    expect(cards[0]?.groupBy).toBe('semantic');
    expect(cards[0]?.title).toBe('作品一');
    expect(cards[0]?.href).toBe('https://example.com/v/1');
    expect(cards[0]?.metrics).toEqual([
      { label: '点赞', labelSource: 'aria-label', value: '5883', paired: true },
    ]);
    expect(cards[0]?.labels).toContain('点赞');
  });

  it('falls back to repeated sibling structure without relying on site class names', () => {
    doc.body.innerHTML = `
      <div id="grid">
        <a href="/v/1">第一条作品 5883</a>
        <a href="/v/2">第二条作品 12.4万</a>
        <a href="/v/3">第三条作品 1024</a>
      </div>
    `;
    const cards = collectCardsInPage({ cap: 30 });
    expect(cards).toHaveLength(3);
    expect(cards[0]?.groupBy).toBe('repeated');
    expect(cards[0]?.href).toBe('http://localhost:3000/v/1');
  });

  it('pairs an svg <title> label and a short sibling text label', () => {
    doc.body.innerHTML = `
      <article><h3>作品甲号</h3><div><svg><title>点赞</title></svg><span>5883</span></div></article>
      <article><h3>作品乙号</h3><div><span>赞</span><span>120</span></div></article>
      <article><h3>作品丙号</h3><div><span>评论</span><span>45</span></div></article>
    `;
    const cards = collectCardsInPage({ cap: 30 });
    expect(cards).toHaveLength(3);
    expect(cards[0]?.metrics?.[0]).toEqual({
      label: '点赞',
      labelSource: 'svg-title',
      value: '5883',
      paired: true,
    });
    expect(cards[1]?.metrics?.[0]).toEqual({
      label: '赞',
      labelSource: 'sibling-text',
      value: '120',
      paired: true,
    });
    expect(cards[2]?.metrics?.[0]).toEqual({
      label: '评论',
      labelSource: 'sibling-text',
      value: '45',
      paired: true,
    });
  });

  it('reports an unlabeled number honestly as label:null and never guesses a field name', () => {
    doc.body.innerHTML = `
      <article><h3>作品一</h3><div><svg></svg><span>5883</span></div></article>
      <article><h3>作品二</h3><div><svg></svg><span>12.4万</span></div></article>
      <article><h3>作品三</h3><div><svg></svg><span>1024</span></div></article>
    `;
    const cards = collectCardsInPage({ cap: 30 });
    expect(cards).toHaveLength(3);
    expect(cards[0]?.metrics).toEqual([
      { label: null, labelSource: 'none', value: '5883', paired: false },
    ]);
  });

  it('does not reuse a stale data-sl-ref from an older generation and writes new refs to the DOM', () => {
    doc.body.innerHTML = `
      <div id="grid">
        <a href="/v/1" data-sl-ref="g-old:stale-1">第一条作品 5883</a>
        <a href="/v/2">第二条作品 12.4万</a>
        <a href="/v/3">第三条作品 1024</a>
      </div>
    `;
    const cards = collectCardsInPage({ cap: 30, refPrefix: 'g-new:' });
    expect(cards).toHaveLength(3);
    const anchors = Array.from(doc.querySelectorAll('#grid a')) as Array<{
      getAttribute(name: string): string | null;
    }>;
    for (const [index, card] of cards.entries()) {
      expect(card.ref, `card ${index} should carry a fresh ref`).toBeTruthy();
      expect(card.ref?.startsWith('g-new:')).toBe(true);
      expect(card.ref).not.toContain('g-old:');
      // The ref is locatable through the DOM attribute written by the collector.
      expect(anchors[index]?.getAttribute('data-sl-ref')).toBe(card.ref);
      const located = doc.querySelector(`[data-sl-ref="${card.ref ?? ''}"]`);
      expect(located).toBe(anchors[index]);
    }
  });

  it('omits card.ref when the minted ref cannot be written to the DOM', () => {
    doc.body.innerHTML = `
      <div id="grid">
        <a href="/v/1">第一条作品 5883</a>
        <a href="/v/2">第二条作品 12.4万</a>
        <a href="/v/3">第三条作品 1024</a>
      </div>
    `;
    const anchors = Array.from(doc.querySelectorAll('#grid a')) as Array<{
      setAttribute(name: string, value: string): void;
    }>;
    for (const anchor of anchors) {
      anchor.setAttribute = () => {
        throw new Error('immutable node');
      };
    }
    const cards = collectCardsInPage({ cap: 30, refPrefix: 'g-new:' });
    expect(cards).toHaveLength(3);
    for (const card of cards) {
      expect(card.ref).toBeUndefined();
    }
  });

  it('deduplicates nested numeric wrappers to one metric', () => {
    doc.body.innerHTML = `
      <article><h3>作品一</h3><div><span><span>5883</span></span></div></article>
      <article><h3>作品二</h3><div><span><span>12.4万</span></span></div></article>
      <article><h3>作品三</h3><div><span><span>1024</span></span></div></article>
    `;
    const cards = collectCardsInPage({ cap: 30 });
    expect(cards).toHaveLength(3);
    expect(cards[0]?.metrics).toEqual([
      { label: null, labelSource: 'none', value: '5883', paired: false },
    ]);
  });
});
