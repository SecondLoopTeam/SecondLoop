import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleScrollOpInPage,
  readScrollDocTokenInPage,
  scrollInPage,
  scrollStatusMessage,
  type ScrollInPageParams,
  type ScrollInPageResult,
} from '../src/browser-scroll-target.js';

/**
 * Target resolution is the fix for "点击后无参滚仅 window 无持续位移". The first review found
 * several ways it could silently retarget (dropped class suffix, re-ordered shadow siblings,
 * right-edge/deep containers missed, stale click points, raw ids/classes in logs). These tests
 * pin the hardened contract against a hand-built DOM.
 */

interface FEl {
  nodeType: number;
  tagName: string;
  id: string;
  className: string;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  parentElement: FEl | null;
  parentNode: any;
  children: FEl[];
  firstElementChild: FEl | null;
  firstChild: any;
  nextSibling: any;
  nextElementSibling: FEl | null;
  style: { overflowY?: string };
  shadowRoot?: any;
  contentDocument?: any;
  ownerDocument: any;
  rect: { left: number; top: number; width: number; height: number };
  textContent: string;
  innerText: string;
  getRootNode: () => any;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  querySelector: (sel: string) => FEl | null;
  querySelectorAll: (sel: string) => FEl[];
  append: (child: FEl) => FEl;
  appendText: (value: string) => any;
  matches: (sel: string) => boolean;
  _childNodes: any[];
}

function elementsUnder(el: FEl): FEl[] {
  const out: FEl[] = [];
  for (const child of el.children) {
    out.push(child);
    out.push(...elementsUnder(child));
  }
  return out;
}

function nthOf(el: FEl): number {
  const parent = el.parentElement;
  if (parent === null) return 1;
  return parent.children.filter((child) => child.tagName === el.tagName).indexOf(el) + 1;
}

function matchesSegment(el: FEl, segment: string): boolean {
  let rest = segment.trim();
  let tag: string | undefined;
  const tagMatch = /^([a-zA-Z][\w-]*)/u.exec(rest);
  if (tagMatch !== null) {
    tag = tagMatch[1] ?? undefined;
    rest = rest.slice(tagMatch[0].length);
  }
  if (tag !== undefined && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  const idMatch = /#([\w-]+)/u.exec(rest);
  if (idMatch !== null && el.id !== idMatch[1]) return false;
  let classMatch: RegExpExecArray | null;
  const classRe = /\.([\w-]+)/gu;
  while ((classMatch = classRe.exec(rest)) !== null) {
    if (!el.className.split(/\s+/u).includes(classMatch[1] ?? '')) return false;
  }
  const nthMatch = /:nth-of-type\((\d+)\)/u.exec(rest);
  if (nthMatch !== null && nthOf(el) !== Number(nthMatch[1])) return false;
  return true;
}

function matchesChain(el: FEl, selector: string): boolean {
  const segments = selector.split(' > ').map((s) => s.trim());
  let cur: FEl | null = el;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (cur === null) return false;
    if (!matchesSegment(cur, segments[i] ?? '')) return false;
    cur = cur.parentElement;
  }
  return true;
}

function makeEl(doc: any, spec: Partial<FEl> & { tagName: string }): FEl {
  const el = {
    nodeType: 1,
    id: spec.id ?? '',
    className: spec.className ?? '',
    scrollTop: spec.scrollTop ?? 0,
    scrollHeight: spec.scrollHeight ?? spec.clientHeight ?? 0,
    clientHeight: spec.clientHeight ?? 0,
    parentElement: null as FEl | null,
    parentNode: null as any,
    children: [] as FEl[],
    style: spec.style ?? { overflowY: 'auto' },
    shadowRoot: spec.shadowRoot,
    contentDocument: spec.contentDocument,
    ownerDocument: doc,
    rect: spec.rect ?? { left: 0, top: 0, width: 800, height: 600 },
    _childNodes: [] as any[],
  } as unknown as FEl;
  Object.defineProperties(el, {
    tagName: { get: () => spec.tagName.toUpperCase() },
    firstElementChild: { get: () => (el as any).children[0] ?? null },
    firstChild: { get: () => (el as any)._childNodes[0] ?? null },
    nextSibling: {
      get: () => {
        const parent = (el as any).parentNode;
        if (parent === null || parent._childNodes === undefined) return null;
        const index = parent._childNodes.indexOf(el);
        return parent._childNodes[index + 1] ?? null;
      },
    },
    nextElementSibling: {
      get: () => {
        const parent = (el as any).parentElement as FEl | null;
        if (parent === null) return null;
        const index = parent.children.indexOf(el);
        return parent.children[index + 1] ?? null;
      },
    },
    textContent: {
      get: () =>
        (el as any)
          ._childNodes.map((node: any) => (node.nodeType === 3 ? String(node.nodeValue) : (node as FEl).textContent))
          .join(''),
    },
    innerText: { get: () => (el as any).textContent },
  });
  (el as any).getRootNode = () => doc;
  (el as any).getBoundingClientRect = () => (el as any).rect;
  (el as any).querySelectorAll = (sel: string) => elementsUnder(el).filter((node) => matchesChain(node, sel));
  (el as any).querySelector = (sel: string) => elementsUnder(el).find((node) => matchesChain(node, sel)) ?? null;
  (el as any).matches = (sel: string) => matchesChain(el, sel);
  (el as any).append = (child: FEl) => {
    child.parentElement = el;
    child.parentNode = el;
    (el as any).children.push(child);
    (el as any)._childNodes.push(child);
    return child;
  };
  (el as any).appendText = (value: string) => {
    const node = { nodeType: 3, nodeValue: value, parentNode: el };
    (el as any)._childNodes.push(node);
    return node;
  };
  return el;
}

interface FakeDoc {
  nodeType: number;
  documentElement: FEl;
  body: FEl;
  scrollingElement: FEl;
  children: FEl[];
  activeElement: FEl | null;
  defaultView: any;
  querySelector: (sel: string) => FEl | null;
  querySelectorAll: (sel: string) => FEl[];
  elementFromPoint: (x: number, y: number) => FEl | null;
}

function makeDoc(): FakeDoc {
  const doc = { nodeType: 9, children: [] as FEl[] } as unknown as FakeDoc;
  const html = makeEl(doc, { tagName: 'html', scrollHeight: 600, clientHeight: 600 });
  const body = makeEl(doc, { tagName: 'body', scrollHeight: 600, clientHeight: 600 });
  html.append(body);
  html.parentNode = doc;
  doc.documentElement = html;
  doc.body = body;
  doc.scrollingElement = html;
  doc.children = [html];
  (doc as any).firstElementChild = html;
  (doc as any).nextElementSibling = null;
  doc.activeElement = body;
  doc.defaultView = undefined;
  doc.querySelector = (sel: string) => html.querySelector(sel);
  doc.querySelectorAll = (sel: string) => html.querySelectorAll(sel);
  doc.elementFromPoint = () => null;
  return doc;
}

function installWindow(doc: FakeDoc, opts: { scrollHeight?: number; viewportHeight?: number; scrollY?: number; innerWidth?: number } = {}) {
  const state = { scrollY: opts.scrollY ?? 0 };
  const scrollHeight = opts.scrollHeight ?? doc.documentElement.scrollHeight;
  const viewportHeight = opts.viewportHeight ?? doc.documentElement.clientHeight;
  doc.documentElement.scrollHeight = scrollHeight;
  doc.documentElement.clientHeight = viewportHeight;
  doc.scrollingElement = doc.documentElement;
  vi.stubGlobal('document', doc);
  vi.stubGlobal('innerHeight', viewportHeight);
  vi.stubGlobal('innerWidth', opts.innerWidth ?? 1200);
  Object.defineProperty(globalThis, 'scrollY', { configurable: true, get: () => state.scrollY });
  vi.stubGlobal('scrollTo', (_x: number, y: number) => {
    state.scrollY = y;
  });
  vi.stubGlobal('getComputedStyle', (el: FEl) => ({ overflowY: el.style?.overflowY ?? 'auto' }));
  return state;
}

function resolve(params: Partial<ScrollInPageParams> & { direction: ScrollInPageParams['direction'] }): ScrollInPageResult {
  return scrollInPage({ phase: 'resolve', ...params } as ScrollInPageParams);
}

function scrollOf(descriptor: ScrollInPageResult['descriptor'], direction: 'down' | 'up' = 'down', amount = 300): ScrollInPageResult {
  return scrollInPage({ phase: 'scroll', direction, amount, descriptor } as ScrollInPageParams);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('explicit selector — strict, never falls back to the window', () => {
  it('reports selector_not_found (moved:false) and does NOT scroll the window', () => {
    const doc = makeDoc();
    installWindow(doc, { scrollHeight: 5000, viewportHeight: 800, scrollY: 0 });
    const result = resolve({ direction: 'down', selector: '#missing' });
    expect(result.status).toBe('selector_not_found');
    expect(result.descriptor).toBeUndefined();
    expect(result.before?.scrollTop).toBe(0);
    const message = scrollStatusMessage('selector_not_found', { selector: '#missing' });
    expect(message).toContain('未匹配');
    expect(message).not.toContain('text=');
  });

  it('reports a blank/whitespace explicit selector instead of falling back to the window', () => {
    const doc = makeDoc();
    installWindow(doc, { scrollHeight: 5000, viewportHeight: 800, scrollY: 0 });
    for (const blank of ['', '   ']) {
      const result = resolve({ direction: 'down', selector: blank });
      expect(result.status).toBe('selector_not_found');
      expect(result.reason).toBe('blank_selector');
    }
    expect(scrollStatusMessage('selector_not_found', { reason: 'blank_selector' })).toContain('空白');
  });

  it('targets the selector element itself and scrolls it programmatically', () => {
    const doc = makeDoc();
    const list = makeEl(doc, { tagName: 'div', id: 'list', scrollHeight: 2000, clientHeight: 400 });
    doc.documentElement.append(list);
    installWindow(doc, { scrollHeight: 400, viewportHeight: 400 });
    const result = resolve({ direction: 'down', selector: '#list' });
    expect(result.status).toBe('ok');
    expect(result.target?.ancestorHops).toBe(0);
    const scroll = scrollOf(result.descriptor);
    expect(scroll.after?.scrollTop).toBe(300);
    expect(scroll.moved).toBe(true);
    expect(list.scrollTop).toBe(300);
  });

  it('keeps the class suffix so an id-less `.comments` path stays unique and re-findable', () => {
    const doc = makeDoc();
    const app = makeEl(doc, { tagName: 'div', id: 'app' });
    const comments = makeEl(doc, { tagName: 'section', className: 'comments', scrollHeight: 2000, clientHeight: 400 });
    // A same-tag sibling right before it forces the path to disambiguate.
    app.append(makeEl(doc, { tagName: 'section', className: 'other' }));
    app.append(comments);
    doc.documentElement.append(app);
    installWindow(doc, { scrollHeight: 400, viewportHeight: 400 });
    const result = resolve({ direction: 'down', selector: 'section.comments' });
    expect(result.status).toBe('ok');
    expect(result.descriptor?.selector).toBeTruthy();
    expect(result.descriptor?.selector).toContain('comments');
    // The descriptor re-finds the same element (measure returns its geometry).
    const measured = scrollInPage({ phase: 'measure', direction: 'down', descriptor: result.descriptor } as ScrollInPageParams);
    expect(measured.reason).not.toBe('target_detached');
    expect(measured.after?.scrollHeight).toBe(2000);
  });

  it('stops as target_detached (never reads the window) when the element leaves the document', () => {
    const doc = makeDoc();
    const list = makeEl(doc, { tagName: 'div', id: 'list', scrollHeight: 2000, clientHeight: 400 });
    doc.documentElement.append(list);
    installWindow(doc, { scrollHeight: 3200, viewportHeight: 800, scrollY: 100 });
    const result = resolve({ direction: 'down', selector: '#list' });
    expect(result.status).toBe('ok');
    doc.documentElement.children = [];
    const measured = scrollInPage({ phase: 'measure', direction: 'down', descriptor: result.descriptor } as ScrollInPageParams);
    expect(measured.status).toBe('not_scrollable');
    expect(measured.reason).toBe('target_detached');
    expect(measured.after).toBeUndefined();
    expect(measured.before).toBeUndefined();
  });

  it('does not retarget a same-path node whose identity fingerprints differ (re-order guard)', () => {
    const doc = makeDoc();
    const host = makeEl(doc, { tagName: 'section' });
    const listA = makeEl(doc, { tagName: 'div', className: 'list a', scrollHeight: 2000, clientHeight: 400 });
    const shadowA: any = {
      host,
      children: [listA],
      firstElementChild: listA,
      querySelector: (sel: string) => (matchesChain(listA, sel) ? listA : null),
      querySelectorAll: (sel: string) => (matchesChain(listA, sel) ? [listA] : []),
      elementFromPoint: () => listA,
    };
    host.shadowRoot = shadowA;
    listA.parentElement = null;
    listA.parentNode = shadowA;
    listA.getRootNode = () => shadowA;
    doc.documentElement.append(host);
    installWindow(doc, { scrollHeight: 400, viewportHeight: 400 });
    doc.elementFromPoint = () => host;
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ok');
    expect(result.target?.nested).toBe(true);
    // Swap in a different node at the same path (same tag, different class).
    const listB = makeEl(doc, { tagName: 'div', className: 'list b', scrollHeight: 2000, clientHeight: 400 });
    shadowA.children = [listB];
    shadowA.firstElementChild = listB;
    shadowA.querySelectorAll = (sel: string) => (matchesChain(listB, sel) ? [listB] : []);
    listB.parentNode = shadowA;
    listB.getRootNode = () => shadowA;
    const measured = scrollInPage({ phase: 'measure', direction: 'down', descriptor: result.descriptor } as ScrollInPageParams);
    expect(measured.reason).toBe('target_detached');
  });

  it('climbs to the nearest scrollable ancestor and marks the hop count', () => {
    const doc = makeDoc();
    const outer = makeEl(doc, { tagName: 'div', id: 'outer', scrollHeight: 2000, clientHeight: 400 });
    const inner = makeEl(doc, { tagName: 'div', id: 'inner', scrollHeight: 100, clientHeight: 100 });
    outer.append(inner);
    doc.documentElement.append(outer);
    installWindow(doc, { scrollHeight: 400, viewportHeight: 400 });
    const result = resolve({ direction: 'down', selector: '#inner' });
    expect(result.status).toBe('ok');
    expect(result.target?.label).toBe('div');
    expect(result.target?.ancestorHops).toBe(1);
  });

  it('distinguishes already_at_boundary from not_scrollable', () => {
    const doc = makeDoc();
    const list = makeEl(doc, { tagName: 'div', id: 'list', scrollHeight: 2000, clientHeight: 400, scrollTop: 1600 });
    const plain = makeEl(doc, { tagName: 'div', id: 'plain', scrollHeight: 100, clientHeight: 100 });
    doc.documentElement.append(list);
    doc.documentElement.append(plain);
    installWindow(doc, { scrollHeight: 400, viewportHeight: 400 });
    expect(resolve({ direction: 'down', selector: '#list' }).status).toBe('already_at_boundary');
    expect(resolve({ direction: 'down', selector: '#plain' }).status).toBe('not_scrollable');
  });
});

describe('no selector — window, focus/point disambiguation, bounded probe', () => {
  it('prefers a scrollable main window', () => {
    const doc = makeDoc();
    installWindow(doc, { scrollHeight: 3000, viewportHeight: 800, scrollY: 0 });
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ok');
    expect(result.target?.kind).toBe('window');
  });

  it('does not choose a window whose root is overflow-locked', () => {
    const doc = makeDoc();
    doc.documentElement.style.overflowY = 'hidden';
    doc.body.style.overflowY = 'hidden';
    installWindow(doc, { scrollHeight: 3000, viewportHeight: 800, scrollY: 0 });
    const result = resolve({ direction: 'down' });
    expect(result.target?.kind).not.toBe('window');
  });

  it('uses the last click point to find the inner container when the window cannot scroll', () => {
    const doc = makeDoc();
    const comments = makeEl(doc, { tagName: 'div', id: 'comments', scrollHeight: 1800, clientHeight: 500 });
    doc.documentElement.append(comments);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    doc.elementFromPoint = () => comments;
    const result = resolve({ direction: 'down', interactionPoint: { x: 400, y: 300 } });
    expect(result.status).toBe('ok');
    expect(result.target?.label).toBe('div');
  });

  it('uses a nested (shadow) active element so a focused scroller is found', () => {
    const doc = makeDoc();
    const host = makeEl(doc, { tagName: 'section' });
    const inner = makeEl(doc, { tagName: 'div', className: 'list', scrollHeight: 1800, clientHeight: 500 });
    const shadow: any = {
      host,
      activeElement: inner,
      children: [inner],
      firstElementChild: inner,
      querySelector: (sel: string) => (matchesChain(inner, sel) ? inner : null),
      querySelectorAll: (sel: string) => (matchesChain(inner, sel) ? [inner] : []),
      elementFromPoint: () => inner,
    };
    host.shadowRoot = shadow;
    inner.parentElement = null;
    inner.parentNode = shadow;
    inner.getRootNode = () => shadow;
    host.getRootNode = () => doc;
    doc.documentElement.append(host);
    doc.activeElement = host;
    doc.elementFromPoint = () => host;
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ok');
    expect(result.target?.kind).toBe('element');
    expect(result.target?.nested).toBe(true);
  });

  it('reports ambiguity (no guess) when focus and click point disagree', () => {
    const doc = makeDoc();
    const focusBox = makeEl(doc, { tagName: 'div', id: 'focus', scrollHeight: 1800, clientHeight: 500 });
    const clickBox = makeEl(doc, { tagName: 'div', id: 'clicked', scrollHeight: 1800, clientHeight: 500 });
    doc.documentElement.append(focusBox);
    doc.documentElement.append(clickBox);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    doc.activeElement = focusBox;
    doc.elementFromPoint = (x) => x < 200 ? focusBox : clickBox;
    const result = resolve({ direction: 'down', interactionPoint: { x: 400, y: 300 } });
    expect(result.status).toBe('ambiguous_scroll_containers');
    expect((result.candidates ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('reports already_at_boundary for the touched container instead of scrolling a sidebar', () => {
    const doc = makeDoc();
    const main = makeEl(doc, { tagName: 'div', id: 'main', scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 });
    const sidebar = makeEl(doc, { tagName: 'div', id: 'side', scrollHeight: 2000, clientHeight: 500 });
    doc.documentElement.append(main);
    doc.documentElement.append(sidebar);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    doc.elementFromPoint = (x: number) => (x < 300 ? main : sidebar);
    const result = resolve({ direction: 'down', interactionPoint: { x: 200, y: 300 } });
    expect(result.status).toBe('already_at_boundary');
    expect(result.before?.scrollTop).toBe(1500);
  });

  it('samples the right-edge band (850–1000 of a 1000px viewport)', () => {
    const doc = makeDoc();
    const right = makeEl(doc, { tagName: 'div', id: 'right', scrollHeight: 1800, clientHeight: 500, rect: { left: 850, top: 0, width: 150, height: 500 } });
    doc.documentElement.append(right);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500, innerWidth: 1000 });
    doc.elementFromPoint = (x: number) => (x >= 850 ? right : doc.body);
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ok');
    expect(result.target?.kind).toBe('element');
  });

  it('finds a scroll container nested 13 layers deep', () => {
    const doc = makeDoc();
    let parent = doc.documentElement;
    for (let i = 0; i < 13; i += 1) {
      parent = parent.append(makeEl(doc, { tagName: 'div', className: `layer l${String(i)}` })) as FEl;
    }
    const scroller = parent.append(makeEl(doc, { tagName: 'div', className: 'scroller', scrollHeight: 1800, clientHeight: 500 })) as FEl;
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    doc.elementFromPoint = () => scroller;
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ok');
    expect(result.target?.kind).toBe('element');
  });

  it('refuses to wheel when a nested scroller sits under the target centre (no scroll-through)', () => {
    const doc = makeDoc();
    const outer = makeEl(doc, { tagName: 'div', id: 'outer', scrollHeight: 2000, clientHeight: 500 });
    const inner = makeEl(doc, { tagName: 'div', id: 'inner', scrollHeight: 900, clientHeight: 200 });
    outer.append(inner);
    doc.documentElement.append(outer);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    doc.elementFromPoint = () => inner;
    const result = resolve({ direction: 'down', selector: '#outer' });
    expect(result.status).toBe('ok');
    // The wheel receiver would be the inner scroller, so no safe hit point is offered.
    expect(result.hitPoint).toBeNull();
  });

  it('reports ambiguous_scroll_containers with desensitised anchors (no email/newline/id/class)', () => {
    const doc = makeDoc();
    const left = makeEl(doc, { tagName: 'div', id: 'left', className: 'pane', scrollHeight: 1800, clientHeight: 500, rect: { left: 0, top: 0, width: 300, height: 500 } });
    const right = makeEl(doc, { tagName: 'div', id: 'right', className: 'pane', scrollHeight: 1900, clientHeight: 500, rect: { left: 900, top: 0, width: 300, height: 500 } });
    left.appendText('联系 me@example.com\n左侧列表');
    right.appendText('右侧详情');
    doc.documentElement.append(left);
    doc.documentElement.append(right);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500, innerWidth: 1200 });
    doc.elementFromPoint = (x: number) => (x < 400 ? left : right);
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ambiguous_scroll_containers');
    for (const candidate of result.candidates ?? []) {
      expect(candidate.anchor).not.toContain('@');
      expect(candidate.anchor).not.toContain('\n');
      expect(candidate.label).not.toContain('#');
      expect(candidate.label).not.toContain('.');
    }
    const message = scrollStatusMessage('ambiguous_scroll_containers', { candidates: result.candidates });
    expect(message).toContain('多个可滚动容器');
  });

  it('finds a right column at 665–785 of a 1000px viewport via bounded traversal (sampling gap)', () => {
    const doc = makeDoc();
    const right = makeEl(doc, {
      tagName: 'aside',
      className: 'rail',
      scrollHeight: 1800,
      clientHeight: 500,
      rect: { left: 665, top: 0, width: 120, height: 500 },
    });
    doc.documentElement.append(right);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500, innerWidth: 1000 });
    // elementFromPoint only resolves inside the rail; the 0.65/0.8 sample points fall outside.
    doc.elementFromPoint = (x: number) => (x >= 665 && x < 785 ? right : doc.body);
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ok');
    expect(result.target?.kind).toBe('element');
  });

  it('locks the window when html alone is overflow:hidden', () => {
    const doc = makeDoc();
    doc.documentElement.style.overflowY = 'hidden';
    installWindow(doc, { scrollHeight: 3000, viewportHeight: 800, scrollY: 0 });
    const result = resolve({ direction: 'down' });
    expect(result.target?.kind).not.toBe('window');
  });

  it('excludes script / display:none / off-screen text from a candidate anchor', () => {
    const doc = makeDoc();
    const left = makeEl(doc, { tagName: 'div', id: 'l', className: 'pane', scrollHeight: 1800, clientHeight: 500, rect: { left: 0, top: 0, width: 300, height: 500 } });
    const right = makeEl(doc, { tagName: 'div', id: 'r', className: 'pane', scrollHeight: 1800, clientHeight: 500, rect: { left: 900, top: 0, width: 300, height: 500 } });
    left.appendText('可见文本');
    const script = makeEl(doc, { tagName: 'script' });
    script.appendText('SECRET_SCRIPT');
    left.append(script);
    const hidden = makeEl(doc, { tagName: 'div', rect: { left: 0, top: 0, width: 0, height: 0 } });
    hidden.appendText('SECRET_HIDDEN');
    left.append(hidden);
    const offscreen = makeEl(doc, { tagName: 'div', rect: { left: 0, top: 5000, width: 200, height: 100 } });
    offscreen.appendText('SECRET_OFFSCREEN');
    left.append(offscreen);
    doc.documentElement.append(left);
    doc.documentElement.append(right);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500, innerWidth: 1200 });
    doc.elementFromPoint = (x: number) => (x < 400 ? left : right);
    const result = resolve({ direction: 'down' });
    const anchors = (result.candidates ?? []).map((c) => c.anchor).join(' ');
    expect(anchors).not.toContain('SECRET_');
    expect(anchors).toContain('可见文本');
  });

  it('reports not_scrollable when nothing on the page scrolls', () => {
    const doc = makeDoc();
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('not_scrollable');
  });

  it('reports traversal_budget_exhausted instead of guessing on a huge tree', () => {
    const doc = makeDoc();
    let parent = doc.documentElement;
    for (let i = 0; i < 950; i += 1) {
      parent = parent.append(makeEl(doc, { tagName: 'div', className: `d${String(i)}` })) as FEl;
    }
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    const result = resolve({ direction: 'down', selector: 'no-such-node' });
    expect(result.status).toBe('selector_not_found');
    expect(result.reason).toBe('traversal_budget_exhausted');
  });
});

describe('readScrollDocTokenInPage', () => {
  it('returns the timeOrigin/visibility/href used to invalidate a stale click point', () => {
    vi.stubGlobal('performance', { timeOrigin: 1234 });
    vi.stubGlobal('document', { visibilityState: 'visible' });
    vi.stubGlobal('location', { href: 'https://example.com/a' });
    expect(readScrollDocTokenInPage()).toEqual({
      timeOrigin: 1234,
      visibility: 'visible',
      href: 'https://example.com/a',
    });
  });
});


describe('handleScrollOpInPage — held real node reference across steps', () => {
  it('stops as detached when the held node was replaced (isConnected false)', () => {
    const doc = makeDoc();
    const el = makeEl(doc, { tagName: 'div', scrollHeight: 1800, clientHeight: 500 });
    doc.documentElement.append(el);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    (el as any).isConnected = false; // cloneNode replacement / removal
    const result = handleScrollOpInPage(el, { op: 'scroll', direction: 'down', amount: 300 });
    expect(result.status).toBe('detached');
  });

  it('keeps scrolling the same node after a class mutation (no fingerprint re-check)', () => {
    const doc = makeDoc();
    const el = makeEl(doc, { tagName: 'div', scrollHeight: 1800, clientHeight: 500 });
    doc.documentElement.append(el);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    (el as any).isConnected = true;
    (el as any).className = 'added later';
    const result = handleScrollOpInPage(el, { op: 'scroll', direction: 'down', amount: 300 });
    expect(result.status).toBe('ok');
    expect(result.delta).toBe(300);
  });

  it('drives the window through the same op when the handle is the window', () => {
    const doc = makeDoc();
    installWindow(doc, { scrollHeight: 3000, viewportHeight: 800, scrollY: 200 });
    const result = handleScrollOpInPage(globalThis as any, { op: 'state', direction: 'down' });
    expect(result.isWindow).toBe(true);
    expect(result.status).toBe('ok');
    expect(result.before?.scrollTop).toBe(200);
  });

  it('returns no wheel point when the target is covered by an unrelated overlay', () => {
    const doc = makeDoc();
    const el = makeEl(doc, { tagName: 'div', scrollHeight: 1800, clientHeight: 500, rect: { left: 0, top: 0, width: 400, height: 300 } });
    doc.documentElement.append(el);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    (el as any).isConnected = true;
    const overlay = makeEl(doc, { tagName: 'div' });
    doc.elementFromPoint = () => overlay; // cover does not descend from `el`
    const result = handleScrollOpInPage(el, { op: 'hit', direction: 'down' });
    expect(result.hitPoint).toBeNull();
  });
});
