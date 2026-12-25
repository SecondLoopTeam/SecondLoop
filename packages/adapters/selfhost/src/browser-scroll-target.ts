/**
 * Scroll-target resolution and measurement (In-page seam).
 *
 * The historical `scroll` implementation only ever moved `window` when no selector was given
 * and silently fell back to the window when an explicit selector missed. On a page whose real
 * scroll surface is an inner container (e.g. the Douyin comment panel), that produced
 * "点击后无参滚仅 window 无持续位移": the call reported success while the page never actually
 * scrolled.
 *
 * This module pushes the decision *into the page* so one code path can:
 *  - keep an explicit selector strict: a blank or missed selector is `selector_not_found` and
 *    NEVER a silent window fallback;
 *  - describe a target by an identity-verified, re-findable path (root chain + unique selector
 *    + a tag/class fingerprint) so a re-render that reorders same-tag siblings or a same-name
 *    shadow host cannot silently retarget, and a detached target stops instead of reading the
 *    window;
 *  - walk from the hit element up to at most 12 scrollable ancestors through open shadow hosts,
 *    and report which one it settled on;
 *  - support open shadow roots and same-origin iframes without ever reading a cross-origin
 *    frame's document, using lazy bounded traversal (never a full `querySelectorAll('*')` /
 *    whole-`innerText` scan);
 *  - with no selector, prefer a scrollable main window, then the focused element / the last
 *    click point, then a bounded geometry-only probe — and refuse to guess when more than one
 *    container qualifies (`ambiguous_scroll_containers`).
 *
 * Everything here runs inside `page.evaluate`, so each phase is a single self-contained
 * function: Playwright serialises the function source and cannot see module-scope helpers.
 * The pure functions are exported so unit tests can drive them against a fake DOM.
 */

export type ScrollDirection = 'down' | 'up' | 'top' | 'bottom';

export type ScrollStatus =
  | 'ok'
  | 'selector_not_found'
  | 'ambiguous_scroll_containers'
  | 'not_scrollable'
  | 'already_at_boundary';

/** One hop from the top document down into a nested root, re-findable by child indices. */
export interface ScrollRootHop {
  kind: 'shadow' | 'iframe';
  /** Child indices from the previous root down to the host element / iframe. */
  path: number[];
}

/** A JSON-serialisable description of the resolved scroll target. */
export interface ScrollDescriptorInPage {
  kind: 'window' | 'element';
  /** Empty/absent for a `window` target. */
  rootChain?: ScrollRootHop[];
  /** Unique CSS path to the element within its immediate root. */
  selector?: string;
  /** Internal identity (`tag|className`) used to reject a re-find that hit a different node. */
  fingerprint?: string;
}

export interface ScrollTargetSummary {
  kind: 'window' | 'element';
  /** Anonymous tag label (never a raw page id/class) with a `shadow`/`iframe` suffix. */
  label: string;
  /** True when the target lives inside a shadow root or a same-origin iframe. */
  nested: boolean;
  /** 0 = the hit element itself; n = the n-th scrollable ancestor that had room. */
  ancestorHops?: number;
}

export interface ScrollCandidateSummary {
  /** Unique, re-findable CSS path (empty when it could not be proven unique). */
  selector: string;
  /** Anonymous tag label (never a raw page id/class). */
  label: string;
  position: 'left' | 'center' | 'right';
  /** Short, desensitised visible anchor from the container (no email/newline/id/class). */
  anchor: string;
  /** 0..1 scroll progress within the container. */
  progress: number;
  /** True when the container lives inside a shadow root / same-origin iframe. */
  nested?: boolean;
  /** Root chain for re-querying a nested candidate (`selector` alone cannot cross roots). */
  rootChain?: ScrollRootHop[];
}

export interface ScrollStateSnapshot {
  scrollTop: number;
  scrollHeight: number;
  viewportHeight: number;
  visibleSummary: string;
  atTop: boolean;
  atBottom: boolean;
  /** Scrollable pixels left in the requested direction. */
  remaining: number;
}

export interface ScrollInPageParams {
  phase: 'resolve' | 'scroll' | 'measure';
  direction: ScrollDirection;
  amount?: number | null;
  /** `null`/absent = no selector given; a string (even blank) is an explicit selector. */
  selector?: string | null;
  /** Last click point in top-document CSS pixels, for the no-selector heuristic. */
  interactionPoint?: { x: number; y: number } | null;
  /** For `scroll`/`measure` after a prior `resolve`, re-find the exact target. */
  descriptor?: ScrollDescriptorInPage | null;
}

export interface ScrollInPageResult {
  status: ScrollStatus;
  descriptor?: ScrollDescriptorInPage;
  target?: ScrollTargetSummary;
  before?: ScrollStateSnapshot;
  after?: ScrollStateSnapshot;
  delta?: number;
  moved?: boolean;
  /** Humanoid only: the visible, safe point to place the wheel, in top-document px. */
  hitPoint?: { x: number; y: number } | null;
  candidates?: ScrollCandidateSummary[];
  /** Short internal reason code for logs (never a secret). */
  reason?: string;
}

/** Read a navigation/visibility token so a stale click point cannot survive a reload. */
export function readScrollDocTokenInPage(): { timeOrigin: number; visibility: string; href: string } {
  const g = globalThis as unknown as {
    performance?: { timeOrigin?: number };
    document?: { visibilityState?: string; location?: { href?: string } };
    location?: { href?: string };
  };
  const timeOrigin = Number(g.performance?.timeOrigin ?? 0);
  const visibility = String(g.document?.visibilityState ?? 'visible');
  const href = String(g.location?.href ?? g.document?.location?.href ?? '');
  return { timeOrigin, visibility, href };
}

/**
 * Re-find the resolved target and return a **real node/window handle** (used with
 * `page.evaluateHandle`). It deliberately does NOT check a fingerprint: the handle is acquired
 * once at resolve time and held across every step, so a later class change / sibling re-order
 * cannot retarget it. A cloneNode/replacement instead leaves the held node disconnected, which
 * the op below detects (`isConnected === false`) and reports as detached.
 */
export function locateScrollTargetHandleInPage(descriptor: ScrollDescriptorInPage): any {
  const g = globalThis as unknown as { document: any };
  const doc = g.document;
  if (descriptor.kind === 'window') return g;
  let root: any = doc;
  for (const hop of descriptor.rootChain ?? []) {
    let host: any = root;
    for (const index of hop.path) {
      host = host?.children?.[index];
      if (host === null || host === undefined) return null;
    }
    root = hop.kind === 'shadow' ? host.shadowRoot : host.contentDocument;
    if (root === null || root === undefined) return null;
  }
  if (typeof descriptor.selector !== 'string' || descriptor.selector === '') return null;
  try {
    const matches = root.querySelectorAll(descriptor.selector);
    return matches.length === 1 ? matches[0] : null;
  } catch {
    return null;
  }
}

/**
 * Operate on an already-held real target handle: `op: 'state' | 'scroll' | 'hit'`. Self-contained
 * (Playwright serialises it). Always re-checks `isConnected` and the owning document before doing
 * anything, so a navigated/cloned/replaced node yields `{ status: 'detached' }` and the caller
 * keeps the displacement it already measured rather than reading the fresh window.
 */
export function handleScrollOpInPage(
  el: any,
  params: { op: 'state' | 'scroll' | 'hit'; direction: ScrollDirection; amount?: number; scrollTopWindow?: boolean },
): {
  connected: boolean;
  status: 'ok' | 'detached';
  isWindow?: boolean;
  before?: ScrollStateSnapshot;
  after?: ScrollStateSnapshot;
  delta?: number;
  moved?: boolean;
  hitPoint?: { x: number; y: number } | null;
} {
  const g = globalThis as unknown as {
    document: any;
    innerHeight: number;
    innerWidth: number;
    scrollY: number;
    scrollTo: (x: number, y: number) => void;
    getComputedStyle?: (n: any) => { overflowY?: string };
  };
  const doc = g.document;
  const isWindow = el === g || (el !== null && el !== undefined && el.window === el);
  const composedParent = (node: any): any => {
    if (node === null || node === undefined) return null;
    if (node.parentElement !== null && node.parentElement !== undefined) return node.parentElement;
    const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
    return root?.host ?? null;
  };
  const isRootNode = (node: any): boolean =>
    node === doc || node === doc.documentElement || node === doc.body || node === (doc.scrollingElement ?? doc.documentElement);
  const scrollerOf = (node: any): any => {
    let cur = node;
    let hops = 0;
    while (cur !== null && cur !== undefined && hops < 30) {
      if (cur.nodeType === 1 && !isRootNode(cur)) {
        const room = Number(cur.scrollHeight ?? 0) - Number(cur.clientHeight ?? 0);
        if (room > 2) {
          let oy = '';
          try {
            oy = String(g.getComputedStyle?.(cur).overflowY ?? '');
          } catch {
            oy = '';
          }
          if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return cur;
        }
      }
      cur = composedParent(cur);
      hops += 1;
    }
    return null;
  };
  const readVisible = (target: any, budget: number): string => {
    let out = '';
    let visited = 0;
    const stack: any[] = target === null || target === undefined ? [] : [target];
    while (stack.length > 0 && out.length < budget && visited < 300) {
      const node = stack.pop();
      visited += 1;
      if (node.nodeType === 3) {
        out += String(node.nodeValue ?? '');
        continue;
      }
      if (node.nodeType === 1) {
        const tag = String(node.tagName ?? '').toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') continue;
        if (node !== target) {
          try {
            const r = node.getBoundingClientRect();
            if (r.width === 0 || r.height === 0 || r.bottom < 0 || r.right < 0 || r.top > g.innerHeight || r.left > g.innerWidth) continue;
          } catch {
            // ignore
          }
        }
      } else if (node.nodeType !== 9 && node.nodeType !== 11) {
        continue;
      }
      const kids: any[] = [];
      let child = node.firstChild;
      while (child !== null && child !== undefined && kids.length < 40) {
        kids.push(child);
        child = child.nextSibling;
      }
      for (let index = kids.length - 1; index >= 0; index -= 1) stack.push(kids[index]);
    }
    return out;
  };
  const stateOf = (): ScrollStateSnapshot => {
    if (isWindow) {
      const scroller = doc.scrollingElement ?? doc.documentElement;
      const scrollTop = Number(g.scrollY ?? scroller?.scrollTop ?? 0);
      const scrollHeight = Number(doc.documentElement?.scrollHeight ?? 0);
      const viewportHeight = Number(g.innerHeight ?? 0);
      const text = readVisible(doc.body ?? doc.documentElement, 600).replace(/\s+/gu, ' ').trim().slice(0, 300);
      return {
        scrollTop, scrollHeight, viewportHeight, visibleSummary: text,
        atTop: scrollTop <= 1, atBottom: scrollHeight - viewportHeight - scrollTop <= 1,
        remaining: params.direction === 'top' ? scrollTop : Math.max(0, scrollHeight - viewportHeight - scrollTop),
      };
    }
    const scrollTop = Number(el.scrollTop ?? 0);
    const scrollHeight = Number(el.scrollHeight ?? 0);
    const viewportHeight = Number(el.clientHeight ?? 0);
    const text = readVisible(el, 600).replace(/\s+/gu, ' ').trim().slice(0, 300);
    return {
      scrollTop, scrollHeight, viewportHeight, visibleSummary: text,
      atTop: scrollTop <= 1, atBottom: scrollHeight - viewportHeight - scrollTop <= 1,
      remaining: params.direction === 'top' ? scrollTop : Math.max(0, scrollHeight - viewportHeight - scrollTop),
    };
  };
  const containsComposed = (ancestor: any, node: any): boolean => {
    let cur = node;
    let hops = 0;
    while (cur !== null && cur !== undefined && hops < 30) {
      if (cur === ancestor) return true;
      cur = composedParent(cur);
      hops += 1;
    }
    return false;
  };

  if (!isWindow && (el === null || el === undefined || el.isConnected !== true)) {
    return { connected: false, status: 'detached' };
  }
  const before = stateOf();
  if (params.op === 'state') return { connected: true, status: 'ok', isWindow, before };
  if (params.op === 'scroll') {
    const step = typeof params.amount === 'number' && params.amount > 0 ? params.amount : Math.floor(before.viewportHeight * 0.9);
    const maxScroll = Math.max(0, before.scrollHeight - before.viewportHeight);
    let next = before.scrollTop;
    if (params.direction === 'top') next = 0;
    else if (params.direction === 'bottom') next = maxScroll;
    else if (params.direction === 'up') next -= step;
    else next += step;
    next = Math.max(0, Math.min(maxScroll, next));
    if (isWindow) {
      if (typeof g.scrollTo === 'function') g.scrollTo(0, next);
    } else {
      el.scrollTop = next;
    }
    const after = stateOf();
    return { connected: true, status: 'ok', isWindow, before, after, delta: after.scrollTop - before.scrollTop, moved: after.scrollTop !== before.scrollTop };
  }
  // op === 'hit'
  const width = Number(g.innerWidth ?? 0);
  const height = Number(g.innerHeight ?? 0);
  if (isWindow) {
    const xs = [0.08, 0.3, 0.5, 0.7, 0.92];
    const ys = [0.12, 0.3, 0.5, 0.7, 0.9];
    for (const yRatio of ys) {
      for (const xRatio of xs) {
        const x = Math.min(Math.max(1, width * xRatio), Math.max(1, width - 1));
        const y = Math.min(Math.max(1, height * yRatio), Math.max(1, height - 1));
        const hit = doc.elementFromPoint?.(x, y) ?? null;
        if (hit === null) continue;
        if (scrollerOf(hit) !== null) continue;
        try {
          if (hit.getRootNode() !== doc) continue;
        } catch {
          // ignore
        }
        return { connected: true, status: 'ok', isWindow, before, hitPoint: { x, y } };
      }
    }
    return { connected: true, status: 'ok', isWindow, before, hitPoint: null };
  }
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect === null) return { connected: true, status: 'ok', isWindow, before, hitPoint: null };
  const points = [
    { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
    { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 40) },
    { x: rect.left + rect.width / 2, y: rect.top + Math.max(rect.height / 2, rect.height - 40) },
    { x: rect.left + Math.min(rect.width / 2, 40), y: rect.top + Math.min(rect.height / 2, 40) },
  ];
  for (const point of points) {
    const x = Math.min(Math.max(1, point.x), Math.max(1, width - 1));
    const y = Math.min(Math.max(1, point.y), Math.max(1, height - 1));
    const hit = doc.elementFromPoint?.(x, y) ?? null;
    if (hit === null) continue;
    if (!containsComposed(el, hit)) continue; // hover/overlay covers the target here
    if (scrollerOf(hit) !== el) continue; // a nested scroller would eat the wheel
    return { connected: true, status: 'ok', isWindow, before, hitPoint: { x, y } };
  }
  return { connected: true, status: 'ok', isWindow, before, hitPoint: null };
}


/**
 * Resolve the target, optionally perform one programmatic scroll step, and read the geometry.
 * Self-contained because Playwright serialises it into the page.
 */
export function scrollInPage(params: ScrollInPageParams): ScrollInPageResult {
  const g = globalThis as unknown as {
    document: any;
    innerHeight: number;
    innerWidth: number;
    scrollX: number;
    scrollY: number;
    scrollTo: (x: number, y: number) => void;
    performance?: { timeOrigin?: number };
    getComputedStyle?: (el: any) => { overflowY?: string; overflow?: string };
  };
  const doc = g.document;
  const MAX_ANCESTOR_HOPS = 24;
  const MIN_SCROLLABLE = 2;
  const NODE_BUDGET = 900;
  const MAX_ROOT_DEPTH = 6;
  const ANCHOR_CHARS = 48;

  function cssEscape(value: string): string {
    const anyCss = (g as unknown as { CSS?: { escape?: (v: string) => string } }).CSS;
    if (anyCss !== undefined && typeof anyCss.escape === 'function') return anyCss.escape(value);
    return value.replace(/([^a-zA-Z0-9_-])/gu, '\\$1');
  }

  function tagOf(el: any): string {
    return String(el?.tagName ?? 'node').toLowerCase();
  }

  /** Anonymous, stable label: the tag plus a `»shadow`/`»iframe` marker — never id/class. */
  function tagLabel(el: any, nested: boolean): string {
    return nested ? `${tagOf(el)}（嵌套）` : tagOf(el);
  }

  /** A stable class token for a path, skipping obviously hashed/dynamic tokens. */
  function stableClass(el: any): string | undefined {
    const raw = typeof el?.className === 'string' ? el.className.trim() : '';
    if (raw === '') return undefined;
    for (const token of raw.split(/\s+/u)) {
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/u.test(token)) continue;
      if (/\d{4,}/u.test(token)) continue; // hashed/auto-generated id-ish class
      return token;
    }
    return undefined;
  }

  function fingerprintOf(el: any): string {
    const cls = typeof el?.className === 'string' ? el.className.trim() : '';
    return `${tagOf(el)}|${cls}`;
  }

  /** nth-of-type index (1-based) among same-tag siblings, plus count. */
  function nthOfType(node: any): { index: number; count: number } {
    const parent = node.parentElement;
    if (parent === null || parent === undefined) return { index: 1, count: 1 };
    let index = 0;
    let count = 0;
    let child = parent.firstElementChild;
    while (child !== null && child !== undefined) {
      if (child.tagName === node.tagName) {
        count += 1;
        if (child === node) index = count;
      }
      child = child.nextElementSibling;
    }
    return { index: index === 0 ? 1 : index, count };
  }

  function uniqueIn(root: any, selector: string, el: any): boolean {
    try {
      const all = root.querySelectorAll(selector);
      return all.length === 1 && all[0] === el;
    } catch {
      return false;
    }
  }

  /**
   * A CSS path from `root` to `el` that re-queries to exactly `el`. Prefers `#id`, else a
   * `tag.class`/`tag:nth-of-type(a)` chain, always verifying uniqueness so a class suffix is
   * never dropped when it is what disambiguates the element.
   */
  function buildSelector(el: any, root: any): string {
    const id = typeof el?.id === 'string' ? el.id : '';
    if (id !== '') {
      const idSel = `#${cssEscape(id)}`;
      if (uniqueIn(root, idSel, el)) return idSel;
    }
    const withClass: string[] = [];
    const structural: string[] = [];
    let node = el;
    let depth = 0;
    while (node !== null && node !== undefined && node !== root && depth < 40 && node.nodeType === 1) {
      const tag = tagOf(node);
      const cls = stableClass(node);
      const nth = nthOfType(node);
      const suffix = nth.count > 1 ? `:nth-of-type(${String(nth.index)})` : '';
      withClass.unshift(`${tag}${cls === undefined ? '' : `.${cls}`}${suffix}`);
      structural.unshift(`${tag}${suffix}`);
      node = node.parentElement;
      depth += 1;
    }
    const classPath = withClass.join(' > ');
    if (classPath !== '' && uniqueIn(root, classPath, el)) return classPath;
    const structuralPath = structural.join(' > ');
    if (structuralPath !== '' && uniqueIn(root, structuralPath, el)) return structuralPath;
    // Last resort: a child-index path that cannot be expressed as CSS is not attempted here;
    // an unprovable path returns '' so the caller treats the target as not re-findable.
    return '';
  }

  function rootNodeOf(el: any): any {
    try {
      return typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    } catch {
      return null;
    }
  }

  /** Indices of `node` within each `children` collection up to (not including) `root`. */
  function childIndices(node: any, root: any): number[] | null {
    const path: number[] = [];
    let cur = node;
    let guard = 0;
    while (cur !== null && cur !== undefined && cur !== root && guard < 60) {
      const parent = cur.parentNode;
      if (parent === null || parent === undefined) return null;
      const siblings = parent.children;
      if (siblings === null || siblings === undefined) return null;
      const idx = Array.prototype.indexOf.call(siblings, cur);
      if (idx < 0) return null;
      path.unshift(idx);
      cur = parent;
      guard += 1;
    }
    return cur === root ? path : null;
  }

  /** Build the root chain + verified in-root selector for an arbitrary element. */
  function describeElement(el: any): ScrollDescriptorInPage {
    const innerHops: ScrollRootHop[] = [];
    let node = el;
    let guard = 0;
    while (guard < 8) {
      const rootNode = rootNodeOf(node);
      if (rootNode !== null && rootNode !== undefined && rootNode.host !== undefined) {
        const host = rootNode.host;
        const path = childIndices(host, host.getRootNode());
        if (path === null) break;
        innerHops.push({ kind: 'shadow', path });
        node = host;
        guard += 1;
        continue;
      }
      if (rootNode !== null && rootNode !== undefined && rootNode.nodeType === 9 && rootNode !== doc) {
        const frame = rootNode.defaultView !== null && rootNode.defaultView !== undefined
          ? rootNode.defaultView.frameElement
          : null;
        if (frame !== null && frame !== undefined) {
          const path = childIndices(frame, frame.getRootNode());
          if (path === null) break;
          innerHops.push({ kind: 'iframe', path });
          node = frame;
          guard += 1;
          continue;
        }
      }
      break;
    }
    const rootChain = innerHops.slice().reverse();
    const ownRoot = rootNodeOf(el) ?? doc;
    return {
      kind: 'element',
      rootChain,
      selector: buildSelector(el, ownRoot),
      fingerprint: fingerprintOf(el),
    };
  }

  /** Re-find an element from a descriptor; null when absent, moved or a different node. */
  function elementFromDescriptor(descriptor: ScrollDescriptorInPage): any {
    if (descriptor.kind === 'window') return null;
    let root: any = doc;
    for (const hop of descriptor.rootChain ?? []) {
      let host = root;
      for (const index of hop.path) {
        host = host.children[index];
        if (host === null || host === undefined) return null;
      }
      root = hop.kind === 'shadow' ? host.shadowRoot : host.contentDocument;
      if (root === null || root === undefined) return null;
    }
    if (descriptor.selector === undefined || descriptor.selector === '') return null;
    let all: any[];
    try {
      all = root.querySelectorAll(descriptor.selector);
    } catch {
      return null;
    }
    if (all.length !== 1) return null; // ambiguous path: stop, never pick a sibling
    const found = all[0];
    if (descriptor.fingerprint !== undefined && fingerprintOf(found) !== descriptor.fingerprint) {
      return null; // re-ordered onto a different node: stop, never retarget
    }
    return found;
  }

  function overflowY(el: any): string {
    let style: { overflowY?: string; overflow?: string } | undefined;
    try {
      const view = el.ownerDocument?.defaultView ?? g;
      if (typeof view.getComputedStyle === 'function') style = view.getComputedStyle(el);
    } catch {
      style = undefined;
    }
    return String(style?.overflowY ?? style?.overflow ?? '').toLowerCase();
  }

  function scrollerOf(el: any): { scrollTop: number; scrollHeight: number; clientHeight: number } {
    return {
      scrollTop: Number(el?.scrollTop ?? 0),
      scrollHeight: Number(el?.scrollHeight ?? 0),
      clientHeight: Number(el?.clientHeight ?? 0),
    };
  }

  function remainingFor(scrollTop: number, scrollHeight: number, clientHeight: number): number {
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    if (params.direction === 'down' || params.direction === 'bottom') {
      return Math.max(0, maxScroll - scrollTop);
    }
    return Math.max(0, scrollTop);
  }

  function isRootNode(node: any): boolean {
    const scroller = doc.scrollingElement ?? doc.documentElement;
    return node === doc.documentElement || node === doc.body || node === scroller || node === doc;
  }

  function elementCanScroll(el: any): { scrollable: boolean; remaining: number } {
    const { scrollTop, scrollHeight, clientHeight } = scrollerOf(el);
    const hasOverflow = scrollHeight - clientHeight > MIN_SCROLLABLE;
    if (!hasOverflow) return { scrollable: false, remaining: 0 };
    if (!isRootNode(el)) {
      const oy = overflowY(el);
      if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') {
        return { scrollable: false, remaining: 0 };
      }
    }
    return { scrollable: true, remaining: remainingFor(scrollTop, scrollHeight, clientHeight) };
  }

  /** True when the html root is overflow-locked (html alone, or body when html is absent). */
  function rootOverflowLocked(): boolean {
    const html = doc.documentElement;
    const body = doc.body;
    const locked = (el: any): boolean => {
      const oy = overflowY(el);
      return oy === 'hidden' || oy === 'clip';
    };
    if (html !== null && html !== undefined) return locked(html);
    return body !== null && body !== undefined ? locked(body) : false;
  }

  function windowState(): ScrollStateSnapshot {
    const scroller = doc.scrollingElement ?? doc.documentElement;
    const scrollTop = Number(g.scrollY ?? scroller?.scrollTop ?? 0);
    const scrollHeight = Number(doc.documentElement?.scrollHeight ?? scroller?.scrollHeight ?? 0);
    const viewportHeight = Number(g.innerHeight ?? scroller?.clientHeight ?? 0);
    return {
      scrollTop,
      scrollHeight,
      viewportHeight,
      visibleSummary: '',
      atTop: scrollTop <= 1,
      atBottom: scrollHeight - viewportHeight - scrollTop <= 1,
      remaining: remainingFor(scrollTop, scrollHeight, viewportHeight),
    };
  }

  function windowCanScroll(): boolean {
    if (rootOverflowLocked()) return false;
    const state = windowState();
    return state.scrollHeight - state.viewportHeight > MIN_SCROLLABLE && state.remaining > 0;
  }

  /** Per-element visibility: skip script/style/noscript, display:none/visibility hidden/
   * aria-hidden and off-screen nodes, so private off-screen text never leaks into a summary. */
  function nodeVisible(el: any): boolean {
    const tag = tagOf(el);
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return false;
    if (el.getAttribute !== undefined) {
      if (el.getAttribute('aria-hidden') === 'true' || el.getAttribute('hidden') !== null) return false;
    }
    try {
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      const vw = Number(g.innerWidth ?? 0);
      const vh = Number(g.innerHeight ?? 0);
      if (rect !== null && (Number(rect.width ?? 0) === 0 || Number(rect.height ?? 0) === 0)) return false;
      if (rect !== null) {
        const right = Number(rect.right ?? (Number(rect.left ?? 0) + Number(rect.width ?? 0)));
        const bottom = Number(rect.bottom ?? (Number(rect.top ?? 0) + Number(rect.height ?? 0)));
        if (bottom < 0 || right < 0 || Number(rect.top ?? 0) > vh || Number(rect.left ?? 0) > vw) return false;
      }
    } catch {
      // geometry unavailable: keep going
    }
    return true;
  }

  /** Lazy, bounded, visibility-filtered text sample: never script/none/off-screen; no whole
   * sibling sweep (≤40 children per parent) and a hard visit budget. */
  function boundedText(el: any, budget: number): string {
    if (el === null || el === undefined) return '';
    let out = '';
    const stack: any[] = [el];
    let visited = 0;
    const VISIT_LIMIT = 300;
    const CHILD_LIMIT = 40;
    while (stack.length > 0 && out.length < budget && visited < VISIT_LIMIT) {
      const node = stack.pop();
      visited += 1;
      if (node.nodeType === 3) {
        out += String(node.nodeValue ?? '');
        continue;
      }
      if (node.nodeType === 1) {
        if (node !== el && !nodeVisible(node)) continue;
        const tag = tagOf(node);
        if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') continue;
      } else if (node.nodeType !== 9 && node.nodeType !== 11) {
        continue;
      }
      const children: any[] = [];
      let child = node.firstChild;
      while (child !== null && child !== undefined && children.length < CHILD_LIMIT) {
        children.push(child);
        child = child.nextSibling;
      }
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
    }
    return out;
  }

  function visibleSummaryFor(el: any, scrollTop: number, scrollHeight: number, viewportHeight: number): string {
    const textNode = el ?? doc.body ?? doc.documentElement;
    const text = boundedText(textNode, 600).replace(/\s+/gu, ' ').trim();
    const windowChars = 300;
    const maxScroll = Math.max(1, scrollHeight - viewportHeight);
    const ratio = Math.min(1, Math.max(0, scrollTop / maxScroll));
    const maxStart = Math.max(0, text.length - windowChars);
    const start = Math.floor(ratio * maxStart);
    return text.slice(start, start + windowChars);
  }

  function elementState(el: any): ScrollStateSnapshot {
    const { scrollTop, scrollHeight, clientHeight } = scrollerOf(el);
    return {
      scrollTop,
      scrollHeight,
      viewportHeight: clientHeight,
      visibleSummary: visibleSummaryFor(el, scrollTop, scrollHeight, clientHeight),
      atTop: scrollTop <= 1,
      atBottom: scrollHeight - clientHeight - scrollTop <= 1,
      remaining: remainingFor(scrollTop, scrollHeight, clientHeight),
    };
  }

  /** Snapshot for a descriptor; null when an element descriptor no longer resolves. */
  function stateOf(descriptor: ScrollDescriptorInPage): ScrollStateSnapshot | null {
    if (descriptor.kind === 'window') {
      const base = windowState();
      base.visibleSummary = visibleSummaryFor(
        doc.body ?? doc.documentElement,
        base.scrollTop,
        base.scrollHeight,
        base.viewportHeight,
      );
      return base;
    }
    const el = elementFromDescriptor(descriptor);
    if (el === null) return null;
    return elementState(el);
  }

  function composedParent(el: any): any {
    if (el === null || el === undefined) return null;
    if (el.parentElement !== null && el.parentElement !== undefined) return el.parentElement;
    const root = rootNodeOf(el);
    if (root !== null && root !== undefined && root.host !== undefined) return root.host;
    return null;
  }

  /** Bounded ancestor walk that crosses open shadow hosts (for nested focus). */
  function scrollableAncestors(el: any): Array<{ el: any; hops: number; remaining: number; scrollable: boolean }> {
    const out: Array<{ el: any; hops: number; remaining: number; scrollable: boolean }> = [];
    let node = el;
    let hops = 0;
    const seen: any[] = [];
    while (node !== null && node !== undefined && hops <= MAX_ANCESTOR_HOPS) {
      if (seen.indexOf(node) >= 0) break;
      seen.push(node);
      if (!isRootNode(node) || node === el) {
        const verdict = elementCanScroll(node);
        out.push({ el: node, hops, remaining: verdict.remaining, scrollable: verdict.scrollable });
      }
      node = composedParent(node);
      hops += 1;
    }
    return out;
  }

  /** The element a wheel at `node` would scroll first (nearest scrollable ancestor, self incl). */
  function firstScrollableReceiver(node: any): any {
    let cur = node;
    let hops = 0;
    while (cur !== null && cur !== undefined && hops <= MAX_ANCESTOR_HOPS) {
      if (!isRootNode(cur) && elementCanScroll(cur).scrollable) return cur;
      cur = composedParent(cur);
      hops += 1;
    }
    return null;
  }

  function safeQuery(root: any, selector: string): any {
    try {
      return root.querySelector !== undefined ? root.querySelector(selector) : null;
    } catch {
      return null;
    }
  }

  /** Lazy bounded visit of every element under `root` (no full querySelectorAll('*')). */
  function eachElement(root: any, visit: (node: any) => boolean, budget: { used: number }): void {
    const stack: any[] = [];
    let child = root.firstElementChild;
    while (child !== null && child !== undefined) {
      stack.push(child);
      child = child.nextElementSibling;
    }
    while (stack.length > 0) {
      if (budget.used >= NODE_BUDGET) return;
      const node = stack.pop();
      budget.used += 1;
      if (!visit(node)) return;
      let inner = node.firstElementChild;
      while (inner !== null && inner !== undefined) {
        stack.push(inner);
        inner = inner.nextElementSibling;
      }
    }
  }

  /** Find an explicit selector, crossing open shadow roots / same-origin iframes lazily. */
  function findElementDeep(selector: string): { el: any; nested: boolean } | { exhausted: true } | null {
    const direct = safeQuery(doc, selector);
    if (direct !== null && direct !== undefined) return { el: direct, nested: false };
    const budget = { used: 0 };
    const roots: Array<{ root: any; depth: number }> = [{ root: doc, depth: 0 }];
    while (roots.length > 0) {
      if (budget.used >= NODE_BUDGET) return { exhausted: true };
      const current = roots.shift();
      if (current === undefined || current.depth > MAX_ROOT_DEPTH) continue;
      let found: any = null;
      eachElement(current.root, (node: any) => {
        const shadow = node.shadowRoot;
        if (shadow !== null && shadow !== undefined) {
          const hit = safeQuery(shadow, selector);
          if (hit !== null && hit !== undefined) {
            found = hit;
            return false;
          }
          roots.push({ root: shadow, depth: current.depth + 1 });
        }
        if (tagOf(node) === 'iframe') {
          let inner: any = null;
          try {
            inner = node.contentDocument;
          } catch {
            inner = null; // cross-origin: never touch it
          }
          if (inner !== null && inner !== undefined) {
            const hit = safeQuery(inner, selector);
            if (hit !== null && hit !== undefined) {
              found = hit;
              return false;
            }
            roots.push({ root: inner, depth: current.depth + 1 });
          }
        }
        return true;
      }, budget);
      if (found !== null) return { el: found, nested: true };
    }
    return budget.used >= NODE_BUDGET ? { exhausted: true } : null;
  }

  function elementAtPoint(x: number, y: number, root: any, offsetX: number, offsetY: number, depth: number): any {
    if (depth > MAX_ROOT_DEPTH) return null;
    let el: any = null;
    try {
      el = root.elementFromPoint(x - offsetX, y - offsetY);
    } catch {
      el = null;
    }
    if (el === null || el === undefined) return null;
    if (el.shadowRoot !== null && el.shadowRoot !== undefined) {
      const inner = elementAtPoint(x, y, el.shadowRoot, offsetX, offsetY, depth + 1);
      if (inner !== null) return inner;
    }
    if (tagOf(el) === 'iframe') {
      let innerDoc: any = null;
      let rect: any = null;
      try {
        innerDoc = el.contentDocument;
        rect = el.getBoundingClientRect();
      } catch {
        innerDoc = null;
      }
      if (innerDoc !== null && innerDoc !== undefined && rect !== null && rect !== undefined) {
        const inner = elementAtPoint(
          x,
          y,
          innerDoc,
          offsetX + Number(rect.left ?? 0),
          offsetY + Number(rect.top ?? 0),
          depth + 1,
        );
        if (inner !== null) return inner;
      }
    }
    return el;
  }

  /** A short, desensitised visible anchor: no email/URL/newline/tab, bounded length. */
  function safeAnchor(el: any): string {
    let text = boundedText(el, 240);
    text = text
      .replace(/[\r\n\t]+/gu, ' ')
      .replace(/[^\S ]+/gu, ' ')
      .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gu, '【邮箱】')
      .replace(/(?:https?:\/\/|www\.)\S+/giu, '【链接】')
      .replace(/\s+/gu, ' ')
      .trim();
    if (text.length > ANCHOR_CHARS) text = `${text.slice(0, ANCHOR_CHARS)}…`;
    return text;
  }

  function candidateSummary(el: any): ScrollCandidateSummary {
    const state = elementState(el);
    const maxScroll = Math.max(1, state.scrollHeight - state.viewportHeight);
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const centerX = rect !== null ? Number(rect.left ?? 0) + Number(rect.width ?? 0) / 2 : Number(g.innerWidth ?? 0) / 2;
    const viewportWidth = Number(g.innerWidth ?? 0) || 1;
    const position: 'left' | 'center' | 'right' =
      centerX < viewportWidth / 3 ? 'left' : centerX > (viewportWidth * 2) / 3 ? 'right' : 'center';
    const descriptor = describeElement(el);
    const nested = (descriptor.rootChain?.length ?? 0) > 0;
    return {
      selector: descriptor.selector ?? '',
      label: tagLabel(el, nested),
      position,
      anchor: safeAnchor(el),
      progress: Math.min(1, Math.max(0, state.scrollTop / maxScroll)),
      ...(nested ? { nested: true } : {}),
      ...(descriptor.rootChain === undefined ? {} : { rootChain: descriptor.rootChain }),
    };
  }

  /** Geometry-only bounds of a node on screen (not display:none / off-screen). */
  function onScreen(el: any): boolean {
    try {
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (rect === null) return false;
      const vw = Number(g.innerWidth ?? 0);
      const vh = Number(g.innerHeight ?? 0);
      const right = Number(rect.right ?? (Number(rect.left ?? 0) + Number(rect.width ?? 0)));
      const bottom = Number(rect.bottom ?? (Number(rect.top ?? 0) + Number(rect.height ?? 0)));
      return Number(rect.width ?? 0) > 0 && Number(rect.height ?? 0) > 0 &&
        bottom > 0 && right > 0 && Number(rect.top ?? 0) < vh && Number(rect.left ?? 0) < vw;
    } catch {
      return false;
    }
  }

  /** True when the element's own centre is covered by something outside it. */
  function occluded(el: any): boolean {
    try {
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (rect === null) return false;
      const x = clamp(rect.left + rect.width / 2, 1, Math.max(1, Number(g.innerWidth ?? 0) - 1));
      const y = clamp(rect.top + rect.height / 2, 1, Math.max(1, Number(g.innerHeight ?? 0) - 1));
      const hit = elementAtPoint(x, y, doc, 0, 0, 0);
      return hit === null || !containsNode(el, hit);
    } catch {
      return false;
    }
  }

  /**
   * Dense sampling plus a bounded geometry traversal that supplements the gaps between sample
   * points (e.g. a right column at 665–785 of a 1000px viewport). Occluded/off-screen nodes are
   * excluded. `truncated` marks that the node budget/root depth was hit, so the caller must not
   * claim a unique container.
   */
  function detectContainers(): { list: any[]; truncated: boolean } {
    const xs = [0.04, 0.12, 0.2, 0.35, 0.5, 0.65, 0.8, 0.88, 0.95];
    const ys = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 0.95];
    const width = Number(g.innerWidth ?? 0);
    const height = Number(g.innerHeight ?? 0);
    const seen: any[] = [];
    const push = (el: any): void => {
      if (el === null || el === undefined) return;
      if (seen.indexOf(el) < 0 && !occluded(el)) seen.push(el);
    };
    for (const yRatio of ys) {
      for (const xRatio of xs) {
        const el = elementAtPoint(width * xRatio, height * yRatio, doc, 0, 0, 0);
        let node = el;
        let hops = 0;
        const visited: any[] = [];
        while (node !== null && node !== undefined && hops <= MAX_ANCESTOR_HOPS) {
          if (visited.indexOf(node) >= 0) break;
          visited.push(node);
          const verdict = elementCanScroll(node);
          if (verdict.scrollable && verdict.remaining > 0 && !isRootNode(node)) push(node);
          node = composedParent(node);
          hops += 1;
        }
      }
    }
    // Bounded traversal supplement: catches containers the grid sampled over (gaps, right band).
    const budget = { used: 0 };
    let truncated = false;
    const roots: Array<{ root: any; depth: number }> = [{ root: doc, depth: 0 }];
    while (roots.length > 0) {
      const current = roots.shift();
      if (current === undefined) break;
      if (current.depth > MAX_ROOT_DEPTH) {
        truncated = true;
        continue;
      }
      eachElement(current.root, (node: any) => {
        const verdict = elementCanScroll(node);
        if (verdict.scrollable && verdict.remaining > 0 && !isRootNode(node) && onScreen(node)) {
          push(node);
        }
        const shadow = node.shadowRoot;
        if (shadow !== null && shadow !== undefined) roots.push({ root: shadow, depth: current.depth + 1 });
        if (tagOf(node) === 'iframe') {
          let inner: any = null;
          try {
            inner = node.contentDocument;
          } catch {
            inner = null;
          }
          if (inner !== null && inner !== undefined) roots.push({ root: inner, depth: current.depth + 1 });
        }
        return true;
      }, budget);
      if (budget.used >= NODE_BUDGET) {
        truncated = true;
        break;
      }
    }
    return { list: seen, truncated };
  }

  function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
  }

  function containsNode(ancestor: any, node: any): boolean {
    let cur = node;
    let hops = 0;
    while (cur !== null && cur !== undefined && hops <= MAX_ANCESTOR_HOPS) {
      if (cur === ancestor) return true;
      cur = composedParent(cur);
      hops += 1;
    }
    return false;
  }

  /** A wheel point on `el` where the first receiver of the wheel is `el` itself. */
  function targetHitPoint(el: any): { x: number; y: number } | null {
    if (typeof el.getBoundingClientRect !== 'function') return null;
    const rect = el.getBoundingClientRect();
    const width = Number(g.innerWidth ?? 0);
    const height = Number(g.innerHeight ?? 0);
    const candidates: Array<{ x: number; y: number }> = [
      { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 40) },
      { x: rect.left + rect.width / 2, y: rect.top + Math.max(rect.height / 2, rect.height - 40) },
      { x: rect.left + Math.min(rect.width / 2, 40), y: rect.top + Math.min(rect.height / 2, 40) },
    ];
    for (const point of candidates) {
      const x = clamp(point.x, 1, Math.max(1, width - 1));
      const y = clamp(point.y, 1, Math.max(1, height - 1));
      const hit = elementAtPoint(x, y, doc, 0, 0, 0);
      if (hit === null) continue;
      if (!containsNode(el, hit)) continue; // hover/overlay covers the target here
      if (firstScrollableReceiver(hit) !== el) continue; // a nested scroller would eat the wheel
      return { x, y };
    }
    return null;
  }

  /** Wheel point only when the target is not inside an iframe (its rect is frame-local). */
  function safeHitPoint(el: any): { x: number; y: number } | null {
    const descriptor = describeElement(el);
    if ((descriptor.rootChain ?? []).some((hop) => hop.kind === 'iframe')) return null;
    return targetHitPoint(el);
  }

  function windowHitPoint(): { x: number; y: number } | null {
    const width = Number(g.innerWidth ?? 0);
    const height = Number(g.innerHeight ?? 0);
    const points = [
      { x: width * 0.5, y: height * 0.5 },
      { x: width * 0.5, y: height * 0.2 },
      { x: width * 0.5, y: height * 0.8 },
      { x: width * 0.15, y: height * 0.5 },
      { x: width * 0.85, y: height * 0.5 },
    ];
    for (const point of points) {
      const x = clamp(point.x, 1, Math.max(1, width - 1));
      const y = clamp(point.y, 1, Math.max(1, height - 1));
      const hit = elementAtPoint(x, y, doc, 0, 0, 0);
      if (hit === null) continue;
      // A wheel over an iframe or inner scroller would not scroll the window.
      if (rootNodeOf(hit) !== doc) continue;
      if (firstScrollableReceiver(hit) !== null) continue;
      return { x, y };
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Measure phase.
  // ---------------------------------------------------------------------------
  if (params.phase === 'measure') {
    const descriptor = params.descriptor ?? { kind: 'window' as const };
    const after = stateOf(descriptor);
    if (after === null) return { status: 'not_scrollable', reason: 'target_detached', descriptor };
    return { status: 'ok', descriptor, after };
  }

  // ---------------------------------------------------------------------------
  // Scroll phase.
  // ---------------------------------------------------------------------------
  if (params.phase === 'scroll') {
    const descriptor = params.descriptor ?? null;
    if (descriptor === null) return { status: 'not_scrollable', reason: 'missing_descriptor' };
    const before = stateOf(descriptor);
    if (before === null) return { status: 'not_scrollable', reason: 'target_detached', descriptor };
    const step =
      typeof params.amount === 'number' && params.amount > 0
        ? params.amount
        : Math.floor(before.viewportHeight * 0.9);
    const maxScroll = Math.max(0, before.scrollHeight - before.viewportHeight);
    let next = before.scrollTop;
    if (params.direction === 'top') next = 0;
    else if (params.direction === 'bottom') next = maxScroll;
    else if (params.direction === 'up') next = before.scrollTop - step;
    else next = before.scrollTop + step;
    next = clamp(next, 0, maxScroll);
    if (descriptor.kind === 'window') {
      if (typeof g.scrollTo === 'function') g.scrollTo(0, next);
    } else {
      const el = elementFromDescriptor(descriptor);
      if (el === null) return { status: 'not_scrollable', reason: 'target_detached', descriptor, before };
      el.scrollTop = next;
    }
    const after = stateOf(descriptor);
    if (after === null) return { status: 'not_scrollable', reason: 'target_detached', descriptor, before };
    return {
      status: 'ok',
      descriptor,
      before,
      after,
      delta: after.scrollTop - before.scrollTop,
      moved: after.scrollTop !== before.scrollTop,
    };
  }

  // ---------------------------------------------------------------------------
  // Resolve phase.
  // ---------------------------------------------------------------------------
  const explicitSelector = params.selector !== null && params.selector !== undefined;
  const selector = explicitSelector ? String(params.selector).trim() : '';
  const windowBase = windowState();
  windowBase.visibleSummary = visibleSummaryFor(
    doc.body ?? doc.documentElement,
    windowBase.scrollTop,
    windowBase.scrollHeight,
    windowBase.viewportHeight,
  );

  if (explicitSelector) {
    // An explicit selector — even blank — must never fall through to the window.
    if (selector === '') {
      return { status: 'selector_not_found', reason: 'blank_selector', before: windowBase };
    }
    const found = findElementDeep(selector);
    if (found !== null && 'exhausted' in found) {
      return { status: 'not_scrollable', reason: 'traversal_budget_exhausted', before: windowBase };
    }
    if (found === null) {
      return { status: 'selector_not_found', reason: 'selector_not_found', before: windowBase };
    }
    const chain = scrollableAncestors(found.el);
    const withRoom = chain.find((entry) => entry.scrollable && entry.remaining > 0);
    if (withRoom !== undefined) {
      const descriptor = describeElement(withRoom.el);
      return {
        status: 'ok',
        descriptor,
        target: {
          kind: 'element',
          label: tagLabel(withRoom.el, found.nested),
          nested: found.nested,
          ancestorHops: withRoom.hops,
        },
        before: elementState(withRoom.el),
        hitPoint: safeHitPoint(withRoom.el),
      };
    }
    const scrollableButBoundary = chain.some((entry) => entry.scrollable);
    return {
      status: scrollableButBoundary ? 'already_at_boundary' : 'not_scrollable',
      reason: scrollableButBoundary ? 'already_at_boundary' : 'not_scrollable',
      before: elementState(found.el),
    };
  }

  // No selector: prefer a scrollable main window.
  if (windowCanScroll()) {
    const descriptor: ScrollDescriptorInPage = { kind: 'window' };
    return {
      status: 'ok',
      descriptor,
      target: { kind: 'window', label: 'window', nested: false },
      before: windowBase,
      hitPoint: windowHitPoint(),
    };
  }

  // Focused element and last click point; merge scrollable candidates and boundary, and if
  // they disagree do not guess.
  const interactionEls: any[] = [];
  const considerInteraction = (node: any): void => {
    if (node === null || node === undefined) return;
    const chain = scrollableAncestors(node);
    const pick = chain.find((entry) => entry.scrollable && entry.remaining > 0) ??
      chain.find((entry) => entry.scrollable);
    if (pick !== undefined && interactionEls.indexOf(pick.el) < 0) interactionEls.push(pick.el);
  };
  const active = (() => {
    let node = doc.activeElement;
    let depth = 0;
    while (
      node !== null && node !== undefined &&
      node.shadowRoot !== null && node.shadowRoot !== undefined &&
      node.shadowRoot.activeElement !== null && node.shadowRoot.activeElement !== undefined &&
      depth < MAX_ROOT_DEPTH
    ) {
      node = node.shadowRoot.activeElement;
      depth += 1;
    }
    return node;
  })();
  if (active !== null && active !== undefined && !isRootNode(active) && active !== doc.body) {
    considerInteraction(active);
  }
  const point = params.interactionPoint ?? null;
  if (point !== null && typeof point.x === 'number' && typeof point.y === 'number') {
    const hit = elementAtPoint(point.x, point.y, doc, 0, 0, 0);
    if (hit !== null && hit !== undefined) considerInteraction(hit);
  }

  if (interactionEls.length === 1) {
    const targetEl = interactionEls[0];
    const verdict = elementCanScroll(targetEl);
    if (verdict.remaining > 0) {
      const descriptor = describeElement(targetEl);
      const nested = (descriptor.rootChain?.length ?? 0) > 0;
      return {
        status: 'ok',
        descriptor,
        target: { kind: 'element', label: tagLabel(targetEl, nested), nested, ancestorHops: 0 },
        before: elementState(targetEl),
        hitPoint: safeHitPoint(targetEl),
      };
    }
    // The touched/focused container is already pinned: report its real boundary offset instead
    // of falling through and scrolling an unrelated sidebar.
    return { status: 'already_at_boundary', reason: 'already_at_boundary', before: elementState(targetEl) };
  }
  if (interactionEls.length > 1) {
    // Focus and click point disagree (or a boundary/scrollable conflict): do not guess.
    return {
      status: 'ambiguous_scroll_containers',
      reason: 'ambiguous_scroll_containers',
      before: windowBase,
      candidates: interactionEls.slice(0, 5).map((el) => candidateSummary(el)),
    };
  }

  // Bounded sampling + geometry traversal across the viewport (and same-origin frames).
  const detected = detectContainers();
  const containers = detected.list;
  if (containers.length === 1 && !detected.truncated) {
    const targetEl = containers[0];
    const descriptor = describeElement(targetEl);
    const nested = (descriptor.rootChain?.length ?? 0) > 0;
    return {
      status: 'ok',
      descriptor,
      target: { kind: 'element', label: tagLabel(targetEl, nested), nested, ancestorHops: 0 },
      before: elementState(targetEl),
      hitPoint: safeHitPoint(targetEl),
    };
  }
  if (containers.length > 0) {
    // Multiple containers, or a truncated traversal that cannot prove uniqueness: don't guess.
    return {
      status: 'ambiguous_scroll_containers',
      reason: detected.truncated ? 'detection_budget_exhausted' : 'ambiguous_scroll_containers',
      before: windowBase,
      candidates: containers.slice(0, 5).map((el) => candidateSummary(el)),
    };
  }
  if (detected.truncated) {
    return { status: 'not_scrollable', reason: 'detection_budget_exhausted', before: windowBase };
  }

  const anyBoundary =
    !windowCanScroll() && windowBase.scrollHeight - windowBase.viewportHeight > MIN_SCROLLABLE;
  const boundaryState = interactionEls.length > 0 ? elementState(interactionEls[0]) : windowBase;
  return {
    status: anyBoundary ? 'already_at_boundary' : 'not_scrollable',
    reason: anyBoundary ? 'already_at_boundary' : 'not_scrollable',
    before: boundaryState,
  };
}

/** Natural-language, operator-facing explanation for a non-`ok` scroll outcome. */
export function scrollStatusMessage(
  status: ScrollStatus,
  options: {
    direction?: ScrollDirection;
    selector?: string;
    candidates?: ScrollCandidateSummary[];
    moved?: boolean;
    delta?: number;
    reason?: string;
  } = {},
): string | undefined {
  switch (status) {
    case 'ok':
      return undefined;
    case 'selector_not_found': {
      if (options.reason === 'blank_selector') {
        return '未提供有效的滚动 selector（空白），本次没有滚动。请传入标准 CSS 选择器（如 ".comment-list"、"#main"、"a[href]"）；省略 selector 才会自动判断可滚动区域。';
      }
      // Only standards-based CSS is supported; never suggest an unsupported `text=` form.
      return '滚动 selector 未匹配到任何元素，本次没有滚动。请改用标准 CSS 选择器（如 ".comment-list"、"#main"、"a[href]"、"div.scroll > div"）；开放 Shadow / 同源 iframe 内的元素也可用其内部 CSS 选择器命中。';
    }
    case 'ambiguous_scroll_containers': {
      const list = (options.candidates ?? [])
        .map((candidate, index) => {
          const dir = candidate.position === 'left' ? '左侧' : candidate.position === 'right' ? '右侧' : '中部';
          const anchor = candidate.anchor === '' ? '' : `，可见内容「${candidate.anchor}」`;
          const where = candidate.nested === true ? '（嵌套）' : '';
          const sel = candidate.selector === '' ? '' : `，selector: ${candidate.selector}`;
          return `${String(index + 1)}. ${dir} ${candidate.label}${where}${anchor}（进度 ${String(Math.round(candidate.progress * 100))}%）${sel}`;
        })
        .join('；');
      return `检测到多个可滚动容器，为避免误滚到侧边栏，本次没有滚动任何容器。请在 selector 中明确指定要滚动的容器（标准 CSS）后重试。候选：${list}。`;
    }
    case 'already_at_boundary':
      return options.direction === 'down' || options.direction === 'bottom'
        ? '已到可滚动内容的底部，没有更多内容可向下滚动（already_at_boundary）。如需继续加载，请先滚动其它区域或触发“加载更多”。'
        : '已到可滚动内容的顶部，没有更多内容可向上滚动（already_at_boundary）。';
    case 'not_scrollable':
      if (
        options.reason === 'traversal_budget_exhausted' ||
        options.reason === 'detection_budget_exhausted'
      ) {
        return '在限定遍历预算内未能确认唯一的可滚动容器（页面结构过深或大量 Shadow/iframe），为避免误滚，本次没有滚动。请用 selector 明确指定目标容器后重试。';
      }
      return '当前页面及命中元素都不是可滚动区域，本次没有滚动（not_scrollable）。请确认页面是否需要先点击展开、或改用 selector 指定真正的滚动容器。';
    default:
      return undefined;
  }
}
