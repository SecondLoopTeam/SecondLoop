import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  scrollInPage,
  scrollStatusMessage,
  type ScrollInPageParams,
  type ScrollInPageResult,
} from '../src/browser-scroll-target.js';

/**
 * Target resolution is the fix for "点击后无参滚仅 window 无持续位移": the old scroll only
 * ever moved `window` and silently fell back to it when a selector missed. These tests drive
 * the pure in-page resolver against a hand-built DOM so every branch of the contract is pinned.
 */

interface FEl {
  nodeType: number;
  tagName: string;
  id: string;
  className: string;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  innerText: string;
  textContent: string;
  parentElement: FEl | null;
  parentNode: any;
  children: FEl[];
  style: { overflowY?: string };
  shadowRoot?: any;
  ownerDocument: any;
  rect: { left: number; top: number; width: number; height: number };
  getRootNode: () => any;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  querySelector: (sel: string) => FEl | null;
  querySelectorAll: (sel: string) => FEl[];
  append: (child: FEl) => FEl;
  matches: (sel: string) => boolean;
}

function matches(el: FEl, sel: string): boolean {
  const s = sel.trim();
  if (s === '*') return true;
  const idMatch = /^#([\w-]+)$/u.exec(s);
  if (idMatch !== null) return el.id === idMatch[1];
  const clsMatch = /^\.([\w-]+)$/u.exec(s);
  if (clsMatch !== null) return el.className.split(/\s+/u).includes(clsMatch[1] ?? '');
  const tagId = /^([a-z0-9]+)#([\w-]+)$/iu.exec(s);
  if (tagId !== null) return el.tagName.toLowerCase() === tagId[1]?.toLowerCase() && el.id === tagId[2];
  return el.tagName.toLowerCase() === s.toLowerCase();
}

function descendants(el: FEl): FEl[] {
  const out: FEl[] = [];
  for (const child of el.children) {
    out.push(child);
    out.push(...descendants(child));
  }
  return out;
}

function makeEl(doc: any, spec: Partial<FEl> & { tagName: string }): FEl {
  const el: FEl = {
    nodeType: 1,
    tagName: spec.tagName,
    id: spec.id ?? '',
    className: spec.className ?? '',
    scrollTop: spec.scrollTop ?? 0,
    scrollHeight: spec.scrollHeight ?? spec.clientHeight ?? 0,
    clientHeight: spec.clientHeight ?? 0,
    innerText: spec.innerText ?? '',
    textContent: spec.textContent ?? spec.innerText ?? '',
    parentElement: spec.parentElement ?? null,
    parentNode: null,
    children: [],
    style: spec.style ?? { overflowY: 'auto' },
    ownerDocument: doc,
    rect: spec.rect ?? { left: 0, top: 0, width: 800, height: 600 },
    getRootNode: () => doc,
    getBoundingClientRect() {
      return this.rect;
    },
    querySelector(selector: string) {
      return descendants(this).find((node) => matches(node, selector)) ?? null;
    },
    querySelectorAll(selector: string) {
      return descendants(this).filter((node) => matches(node, selector));
    },
    append(child: FEl) {
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    matches(selector: string) {
      return matches(this, selector);
    },
  };
  el.parentNode = el.parentElement;
  return el;
}

interface FakeDoc {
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

function makeDoc(options: { atPoint?: (x: number, y: number) => FEl | null } = {}): FakeDoc {
  const doc = { nodeType: 9 } as unknown as FakeDoc;
  const html = makeEl(doc, { tagName: 'html', scrollHeight: 600, clientHeight: 600 });
  const body = makeEl(doc, { tagName: 'body', scrollHeight: 600, clientHeight: 600, innerText: 'page' });
  html.append(body);
  html.parentElement = null;
  html.parentNode = doc;
  doc.documentElement = html;
  doc.body = body;
  doc.scrollingElement = html;
  doc.children = [html];
  doc.activeElement = body;
  doc.defaultView = undefined;
  doc.querySelector = (sel: string) => html.querySelector(sel);
  doc.querySelectorAll = (sel: string) => html.querySelectorAll(sel);
  doc.elementFromPoint = (x: number, y: number) => (options.atPoint !== undefined ? options.atPoint(x, y) : null);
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
    expect(message).toContain('没有滚动');
  });

  it('targets the selector element itself when it is scrollable', () => {
    const doc = makeDoc();
    const list = makeEl(doc, { tagName: 'div', id: 'list', scrollHeight: 2000, clientHeight: 400, innerText: 'a b c' });
    doc.documentElement.append(list);
    installWindow(doc, { scrollHeight: 400, viewportHeight: 400 });

    const result = resolve({ direction: 'down', selector: '#list' });
    expect(result.status).toBe('ok');
    expect(result.target?.kind).toBe('element');
    expect(result.target?.ancestorHops).toBe(0);
    expect(result.before?.scrollHeight).toBe(2000);
    expect(result.before?.remaining).toBe(1600);

    const scroll = scrollInPage({
      phase: 'scroll',
      direction: 'down',
      amount: 300,
      descriptor: result.descriptor,
    });
    expect(scroll.after?.scrollTop).toBe(300);
    expect(scroll.moved).toBe(true);
    expect(scroll.delta).toBe(300);
    expect(list.scrollTop).toBe(300);
  });

  it('climbs to the nearest scrollable ancestor (with room) and marks the hop count', () => {
    const doc = makeDoc();
    const outer = makeEl(doc, { tagName: 'div', id: 'outer', scrollHeight: 2000, clientHeight: 400 });
    const inner = makeEl(doc, { tagName: 'div', id: 'inner', scrollHeight: 100, clientHeight: 100 });
    outer.append(inner);
    doc.documentElement.append(outer);
    installWindow(doc, { scrollHeight: 400, viewportHeight: 400 });

    const result = resolve({ direction: 'down', selector: '#inner' });
    // `#inner` is the unscrollable node; the resolver walks up to #outer.
    expect(result.status).toBe('ok');
    expect(result.target?.label).toContain('div#outer');
    expect(result.target?.ancestorHops).toBe(1);
  });

  it('distinguishes already_at_boundary from not_scrollable', () => {
    const doc = makeDoc();
    const list = makeEl(doc, {
      tagName: 'div',
      id: 'list',
      scrollHeight: 2000,
      clientHeight: 400,
      scrollTop: 1600,
    });
    const plain = makeEl(doc, { tagName: 'div', id: 'plain', scrollHeight: 100, clientHeight: 100 });
    doc.documentElement.append(list);
    doc.documentElement.append(plain);
    installWindow(doc, { scrollHeight: 400, viewportHeight: 400 });

    expect(resolve({ direction: 'down', selector: '#list' }).status).toBe('already_at_boundary');
    expect(resolve({ direction: 'down', selector: '#plain' }).status).toBe('not_scrollable');
  });
});

describe('no selector — prefer window, then point/focus, then bounded probe', () => {
  it('prefers a scrollable main window', () => {
    const doc = makeDoc();
    installWindow(doc, { scrollHeight: 3000, viewportHeight: 800, scrollY: 0 });
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ok');
    expect(result.target?.kind).toBe('window');
    expect(result.before?.remaining).toBe(2200);
  });

  it('uses the last click point to find the inner container when the window cannot scroll', () => {
    const doc = makeDoc();
    const commentList = makeEl(doc, { tagName: 'div', id: 'comments', scrollHeight: 1800, clientHeight: 500 });
    doc.documentElement.append(commentList);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    doc.elementFromPoint = () => commentList;

    const result = resolve({ direction: 'down', interactionPoint: { x: 400, y: 300 } });
    expect(result.status).toBe('ok');
    expect(result.target?.label).toContain('div#comments');
  });

  it('refuses to guess between multiple containers and returns safe candidates', () => {
    const doc = makeDoc();
    const left = makeEl(doc, { tagName: 'div', id: 'left', className: 'pane', scrollHeight: 1800, clientHeight: 500, innerText: '左侧列表' });
    const right = makeEl(doc, { tagName: 'div', id: 'right', className: 'pane', scrollHeight: 1900, clientHeight: 500, innerText: '右侧详情' });
    left.rect = { left: 0, top: 0, width: 300, height: 500 };
    right.rect = { left: 900, top: 0, width: 300, height: 500 };
    doc.documentElement.append(left);
    doc.documentElement.append(right);
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500, innerWidth: 1200 });
    doc.elementFromPoint = (x: number) => (x < 400 ? left : right);

    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ambiguous_scroll_containers');
    expect(result.candidates?.length).toBeGreaterThanOrEqual(2);
    const positions = (result.candidates ?? []).map((c) => c.position);
    expect(positions).toContain('left');
    expect(positions).toContain('right');
    const message = scrollStatusMessage('ambiguous_scroll_containers', { candidates: result.candidates });
    expect(message).toContain('多个可滚动容器');
    expect(message).toContain('selector');
  });

  it('reports not_scrollable when nothing on the page scrolls', () => {
    const doc = makeDoc();
    installWindow(doc, { scrollHeight: 500, viewportHeight: 500 });
    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('not_scrollable');
  });
  it('marks target.nested=true when the no-selector probe hits a scroll container inside an open shadow root', () => {
    const doc = makeDoc();
    installWindow(doc, { scrollHeight: 600, viewportHeight: 600 });
    const host = makeEl(doc, { tagName: 'div', id: 'host' });
    doc.documentElement.append(host);
    const inner = makeEl(doc, {
      tagName: 'div',
      id: 'shadowlist',
      scrollHeight: 1800,
      clientHeight: 400,
      innerText: 'shadow rows',
    });
    const shadowRoot: any = {
      host,
      children: [inner],
      elementFromPoint: () => inner,
      querySelector: (sel: string) => (sel === '#shadowlist' ? inner : null),
      querySelectorAll: () => [inner],
    };
    host.shadowRoot = shadowRoot;
    inner.parentElement = null;
    inner.parentNode = shadowRoot;
    inner.getRootNode = () => shadowRoot;
    host.getRootNode = () => doc;
    doc.elementFromPoint = () => host;

    const result = resolve({ direction: 'down' });
    expect(result.status).toBe('ok');
    expect(result.target?.kind).toBe('element');
    expect(result.target?.nested).toBe(true);
    expect((result.descriptor?.rootChain ?? []).some((hop) => hop.kind === 'shadow')).toBe(true);
  });

});

describe('scrollStatusMessage', () => {
  it('explains boundary, ambiguity and missing selectors in Chinese', () => {
    expect(scrollStatusMessage('already_at_boundary', { direction: 'down' })).toContain('底部');
    expect(scrollStatusMessage('not_scrollable')).toContain('没有滚动');
    expect(scrollStatusMessage('ok')).toBeUndefined();
  });
});
