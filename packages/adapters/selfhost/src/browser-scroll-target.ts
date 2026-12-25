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
 *  - keep an explicit selector strict: a miss is `selector_not_found` and NEVER a silent
 *    window fallback;
 *  - walk from the hit element up to at most 12 scrollable ancestors that still have room in
 *    the requested direction, and report which one it settled on;
 *  - support open shadow roots and same-origin iframes without ever reading a cross-origin
 *    frame's document;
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
  /** CSS path to the element within its immediate root. */
  selector?: string;
}

export interface ScrollTargetSummary {
  kind: 'window' | 'element';
  /** `tag#id.class`, with `» shadow` / `» iframe` suffixes when reached through a nested root. */
  label: string;
  /** True when the target lives inside a shadow root or a same-origin iframe. */
  nested: boolean;
  /** 0 = the hit element itself; n = the n-th scrollable ancestor that had room. */
  ancestorHops?: number;
}

export interface ScrollCandidateSummary {
  selector: string;
  label: string;
  position: 'left' | 'center' | 'right';
  /** Short, secret-free visible anchor from the container. */
  anchor: string;
  /** 0..1 scroll progress within the container. */
  progress: number;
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
    getComputedStyle?: (el: any) => { overflowY?: string; overflow?: string };
  };
  const doc = g.document;
  const MAX_ANCESTOR_HOPS = 12;
  const MIN_SCROLLABLE = 2;

  function cssEscape(value: string): string {
    const anyCss = (g as unknown as { CSS?: { escape?: (v: string) => string } }).CSS;
    if (anyCss !== undefined && typeof anyCss.escape === 'function') return anyCss.escape(value);
    return value.replace(/([^a-zA-Z0-9_-])/gu, '\\$1');
  }

  function tagLabel(el: any): string {
    const tag = String(el?.tagName ?? 'node').toLowerCase();
    const id = typeof el?.id === 'string' && el.id !== '' ? `#${el.id}` : '';
    const cls =
      typeof el?.className === 'string' && el.className.trim() !== ''
        ? `.${el.className.trim().split(/\s+/u).slice(0, 2).join('.')}`
        : '';
    return `${tag}${id}${cls}`;
  }

  /** A CSS path from `root` to `el`, preferring a unique `#id`. */
  function cssPath(el: any, root: any): string {
    const parts: string[] = [];
    let node = el;
    let depth = 0;
    while (node !== null && node !== root && depth < 40 && node.nodeType === 1) {
      const id = typeof node.id === 'string' ? node.id : '';
      if (id !== '') {
        const idSel = `#${cssEscape(id)}`;
        try {
          if (root.querySelector !== undefined && root.querySelector(idSel) === node) return idSel;
        } catch {
          // fall through to positional path
        }
      }
      const tag = String(node.tagName).toLowerCase();
      const parent = node.parentElement;
      let sel = tag;
      if (parent !== null && parent !== undefined) {
        const siblings = Array.from(parent.children as ArrayLike<any>).filter(
          (child) => child.tagName === node.tagName,
        );
        if (siblings.length > 1) sel += `:nth-of-type(${String(siblings.indexOf(node) + 1)})`;
      }
      parts.unshift(sel);
      node = parent;
      depth += 1;
    }
    return parts.join(' > ');
  }

  function composedParent(el: any): any {
    if (el === null || el === undefined) return null;
    if (el.parentElement !== null && el.parentElement !== undefined) return el.parentElement;
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    if (root !== null && root !== undefined && root.host !== undefined) return root.host;
    return null;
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

  /** Build the root chain + in-root selector for an arbitrary element. */
  function describeElement(el: any): ScrollDescriptorInPage {
    const innerHops: ScrollRootHop[] = [];
    let node = el;
    let guard = 0;
    while (guard < 8) {
      const rootNode = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      if (rootNode !== null && rootNode !== undefined && rootNode.host !== undefined) {
        const host = rootNode.host;
        const outerRoot = host.getRootNode();
        const path = childIndices(host, outerRoot);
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
    const ownRoot = (() => {
      const r = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
      return r !== null && r !== undefined && r.nodeType !== undefined ? r : doc;
    })();
    return { kind: 'element', rootChain, selector: cssPath(el, ownRoot) };
  }

  /** Re-find an element from a descriptor; null if it moved or was removed. */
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
    if (descriptor.selector === undefined) return null;
    try {
      return root.querySelector(descriptor.selector);
    } catch {
      return null;
    }
  }

  function overflowY(el: any): string {
    let style: { overflowY?: string; overflow?: string } | undefined;
    try {
      const view = el.ownerDocument?.defaultView ?? g;
      if (typeof view.getComputedStyle === 'function') style = view.getComputedStyle(el);
    } catch {
      style = undefined;
    }
    const value = String(style?.overflowY ?? style?.overflow ?? '').toLowerCase();
    return value;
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
    return (
      node === doc.documentElement ||
      node === doc.body ||
      node === scroller ||
      node === doc
    );
  }

  /** Scrollable with room in the requested direction (overflow + geometry). */
  function elementCanScroll(el: any): { scrollable: boolean; remaining: number } {
    const { scrollTop, scrollHeight, clientHeight } = scrollerOf(el);
    const hasOverflow = scrollHeight - clientHeight > MIN_SCROLLABLE;
    if (!hasOverflow) return { scrollable: false, remaining: 0 };
    if (!isRootNode(el)) {
      const oy = overflowY(el);
      const allows = oy === 'auto' || oy === 'scroll' || oy === 'overlay';
      // An explicit `hidden`/`visible` cannot be scrolled by the user.
      if (!allows) return { scrollable: false, remaining: 0 };
    }
    const remaining = remainingFor(scrollTop, scrollHeight, clientHeight);
    return { scrollable: true, remaining };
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
    const state = windowState();
    return state.scrollHeight - state.viewportHeight > MIN_SCROLLABLE && state.remaining > 0;
  }

  function visibleSummaryFor(el: any, scrollTop: number, scrollHeight: number, viewportHeight: number): string {
    const textNode = el ?? doc.body ?? doc.documentElement;
    const text = String(textNode?.innerText ?? textNode?.textContent ?? '')
      .replace(/\s+/gu, ' ')
      .trim();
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

  function stateOf(descriptor: ScrollDescriptorInPage): ScrollStateSnapshot {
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
    if (el === null) return windowState();
    return elementState(el);
  }

  /** Bounded walk up the ordinary ancestor chain (no cross-frame/cross-shadow climb). */
  function scrollableAncestors(el: any): Array<{ el: any; hops: number; remaining: number; scrollable: boolean }> {
    const out: Array<{ el: any; hops: number; remaining: number; scrollable: boolean }> = [];
    let node = el;
    let hops = 0;
    while (node !== null && node !== undefined && hops <= MAX_ANCESTOR_HOPS) {
      if (!isRootNode(node) || node === el) {
        const verdict = elementCanScroll(node);
        out.push({ el: node, hops, remaining: verdict.remaining, scrollable: verdict.scrollable });
      }
      node = node.parentElement;
      hops += 1;
    }
    return out;
  }

  function findElementDeep(selector: string): { el: any; nested: boolean } | null {
    try {
      const direct = doc.querySelector(selector);
      if (direct !== null && direct !== undefined) return { el: direct, nested: false };
    } catch {
      return null;
    }
    // Bounded traversal of open shadow roots and same-origin iframes.
    const queue: Array<{ root: any; depth: number }> = [{ root: doc, depth: 0 }];
    let scanned = 0;
    while (queue.length > 0 && scanned < 400) {
      const current = queue.shift();
      if (current === undefined || current.depth > 6) continue;
      let hosts: any[] = [];
      try {
        hosts = Array.from(current.root.querySelectorAll('*') as ArrayLike<any>);
      } catch {
        hosts = [];
      }
      for (const node of hosts) {
        scanned += 1;
        if (scanned >= 400) break;
        if (node.shadowRoot !== null && node.shadowRoot !== undefined) {
          try {
            const hit = node.shadowRoot.querySelector(selector);
            if (hit !== null && hit !== undefined) return { el: hit, nested: true };
          } catch {
            // ignore invalid selector inside a root
          }
          queue.push({ root: node.shadowRoot, depth: current.depth + 1 });
        }
        const tag = String(node.tagName ?? '').toLowerCase();
        if (tag === 'iframe') {
          let inner: any = null;
          try {
            inner = node.contentDocument;
          } catch {
            inner = null; // cross-origin: never touch it
          }
          if (inner !== null && inner !== undefined) {
            try {
              const hit = inner.querySelector(selector);
              if (hit !== null && hit !== undefined) return { el: hit, nested: true };
            } catch {
              // ignore
            }
            queue.push({ root: inner, depth: current.depth + 1 });
          }
        }
      }
    }
    return null;
  }

  function elementAtPoint(x: number, y: number, root: any, offsetX: number, offsetY: number, depth: number): any {
    if (depth > 6) return null;
    let el: any = null;
    try {
      el = root.elementFromPoint(x - offsetX, y - offsetY);
    } catch {
      el = null;
    }
    if (el === null || el === undefined) return null;
    // Descend into an open shadow root under the same point.
    if (el.shadowRoot !== null && el.shadowRoot !== undefined) {
      const inner = elementAtPoint(x, y, el.shadowRoot, offsetX, offsetY, depth + 1);
      if (inner !== null) return inner;
    }
    const tag = String(el.tagName ?? '').toLowerCase();
    if (tag === 'iframe') {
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

  function candidateSummary(el: any): ScrollCandidateSummary {
    const state = elementState(el);
    const maxScroll = Math.max(1, state.scrollHeight - state.viewportHeight);
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const centerX = rect !== null ? Number(rect.left ?? 0) + Number(rect.width ?? 0) / 2 : Number(g.innerWidth ?? 0) / 2;
    const viewportWidth = Number(g.innerWidth ?? 0) || 1;
    const position: 'left' | 'center' | 'right' =
      centerX < viewportWidth / 3 ? 'left' : centerX > (viewportWidth * 2) / 3 ? 'right' : 'center';
    const anchor = String(el.innerText ?? el.textContent ?? '')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 40);
    return {
      selector: cssPath(el, doc),
      label: tagLabel(el),
      position,
      anchor,
      progress: Math.min(1, Math.max(0, state.scrollTop / maxScroll)),
    };
  }

  /** Bounded, geometry-only scan for scrollable containers under a small viewport grid. */
  function detectContainers(): any[] {
    const xs = [0.2, 0.5, 0.8];
    const ys = [0.15, 0.35, 0.55, 0.75, 0.9];
    const width = Number(g.innerWidth ?? 0);
    const height = Number(g.innerHeight ?? 0);
    const seen: any[] = [];
    const push = (el: any): void => {
      if (el === null || el === undefined) return;
      if (!seen.includes(el)) seen.push(el);
    };
    for (const yRatio of ys) {
      for (const xRatio of xs) {
        const el = elementAtPoint(width * xRatio, height * yRatio, doc, 0, 0, 0);
        let node = el;
        let hops = 0;
        while (node !== null && node !== undefined && hops <= 8) {
          const verdict = elementCanScroll(node);
          if (verdict.scrollable && verdict.remaining > 0 && !isRootNode(node)) push(node);
          node = node.parentElement;
          hops += 1;
        }
      }
    }
    return seen;
  }

  function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
  }

  function targetHitPoint(el: any): { x: number; y: number } | null {
    if (typeof el.getBoundingClientRect !== 'function') return null;
    const rect = el.getBoundingClientRect();
    const width = Number(g.innerWidth ?? 0);
    const height = Number(g.innerHeight ?? 0);
    const candidates: Array<{ x: number; y: number }> = [
      { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 40) },
      { x: rect.left + Math.min(rect.width / 2, 40), y: rect.top + Math.min(rect.height / 2, 40) },
    ];
    for (const point of candidates) {
      const x = clamp(point.x, 1, Math.max(1, width - 1));
      const y = clamp(point.y, 1, Math.max(1, height - 1));
      const hit = elementAtPoint(x, y, doc, 0, 0, 0);
      if (hit === null) continue;
      let node = hit;
      let contains = false;
      let hops = 0;
      while (node !== null && node !== undefined && hops <= 6) {
        if (node === el) {
          contains = true;
          break;
        }
        node = composedParent(node);
        hops += 1;
      }
      if (contains) return { x, y };
    }
    return null;
  }

  /** A wheel point is only safe when the target is not inside an iframe (its rect would be
   * frame-local, not top-document). Iframe targets fall back to the programmatic path. */
  function safeHitPoint(el: any): { x: number; y: number } | null {
    const descriptor = describeElement(el);
    if ((descriptor.rootChain ?? []).some((hop) => hop.kind === 'iframe')) return null;
    return targetHitPoint(el);
  }

  function windowHitPoint(): { x: number; y: number } | null {
    // A wheel over an inner scroll container would scroll that container, not the window.
    // Only offer a point whose scroll ancestor chain has no inner scroller.
    const width = Number(g.innerWidth ?? 0);
    const height = Number(g.innerHeight ?? 0);
    const points = [
      { x: width / 2, y: height / 2 },
      { x: width * 0.5, y: height * 0.2 },
      { x: width * 0.5, y: height * 0.8 },
    ];
    for (const point of points) {
      const x = clamp(point.x, 1, Math.max(1, width - 1));
      const y = clamp(point.y, 1, Math.max(1, height - 1));
      const hit = elementAtPoint(x, y, doc, 0, 0, 0);
      let node = hit;
      let blocked = false;
      let hops = 0;
      while (node !== null && node !== undefined && hops <= 8) {
        if (!isRootNode(node) && elementCanScroll(node).scrollable) {
          blocked = true;
          break;
        }
        node = node.parentElement;
        hops += 1;
      }
      if (!blocked) return { x, y };
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Measure phase: re-find a previously resolved target and read its geometry.
  // ---------------------------------------------------------------------------
  if (params.phase === 'measure') {
    const descriptor = params.descriptor ?? { kind: 'window' as const };
    return { status: 'ok', descriptor, after: stateOf(descriptor) };
  }

  // ---------------------------------------------------------------------------
  // Scroll phase: resolve (reuse the descriptor when given) then move programmatically.
  // ---------------------------------------------------------------------------
  if (params.phase === 'scroll') {
    const descriptor = params.descriptor ?? null;
    if (descriptor === null) return { status: 'not_scrollable', reason: 'missing_descriptor' };
    const before = stateOf(descriptor);
    const step =
      typeof params.amount === 'number' && params.amount > 0
        ? params.amount
        : Math.floor(before.viewportHeight * 0.9);
    let after: ScrollStateSnapshot;
    if (descriptor.kind === 'window') {
      const maxScroll = Math.max(0, before.scrollHeight - before.viewportHeight);
      let next = before.scrollTop;
      if (params.direction === 'top') next = 0;
      else if (params.direction === 'bottom') next = maxScroll;
      else if (params.direction === 'up') next = before.scrollTop - step;
      else next = before.scrollTop + step;
      next = clamp(next, 0, maxScroll);
      if (typeof g.scrollTo === 'function') g.scrollTo(0, next);
      after = stateOf(descriptor);
    } else {
      const el = elementFromDescriptor(descriptor);
      if (el === null) return { status: 'not_scrollable', reason: 'target_detached', before };
      const maxScroll = Math.max(0, before.scrollHeight - before.viewportHeight);
      let next = before.scrollTop;
      if (params.direction === 'top') next = 0;
      else if (params.direction === 'bottom') next = maxScroll;
      else if (params.direction === 'up') next = before.scrollTop - step;
      else next = before.scrollTop + step;
      next = clamp(next, 0, maxScroll);
      el.scrollTop = next;
      after = elementState(el);
    }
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
  const selector = typeof params.selector === 'string' ? params.selector.trim() : '';
  const windowBase = windowState();
  windowBase.visibleSummary = visibleSummaryFor(
    doc.body ?? doc.documentElement,
    windowBase.scrollTop,
    windowBase.scrollHeight,
    windowBase.viewportHeight,
  );

  if (selector !== '') {
    const found = findElementDeep(selector);
    if (found === null) {
      return {
        status: 'selector_not_found',
        reason: 'selector_not_found',
        before: windowBase,
      };
    }
    const chain = scrollableAncestors(found.el);
    const withRoom = chain.find((entry) => entry.scrollable && entry.remaining > 0);
    if (withRoom !== undefined) {
      const descriptor = describeElement(withRoom.el);
      const target: ScrollTargetSummary = {
        kind: 'element',
        label: tagLabel(withRoom.el),
        nested: found.nested,
        ancestorHops: withRoom.hops,
      };
      return {
        status: 'ok',
        descriptor,
        target,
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

  // Focused element, then the last click point (both climb ancestors for disambiguation).
  const interactionCandidates: any[] = [];
  const active = doc.activeElement;
  if (active !== null && active !== undefined && !isRootNode(active) && active !== doc.body) {
    const chain = scrollableAncestors(active).find((entry) => entry.scrollable && entry.remaining > 0);
    if (chain !== undefined) interactionCandidates.push(chain.el);
  }
  const point = params.interactionPoint ?? null;
  if (point !== null && typeof point.x === 'number' && typeof point.y === 'number') {
    const hit = elementAtPoint(point.x, point.y, doc, 0, 0, 0);
    if (hit !== null && hit !== undefined) {
      const chain = scrollableAncestors(hit).find((entry) => entry.scrollable && entry.remaining > 0);
      if (chain !== undefined) interactionCandidates.push(chain.el);
    }
  }
  const uniqueInteraction = interactionCandidates.filter(
    (el, index, arr) => arr.indexOf(el) === index,
  );
  if (uniqueInteraction.length === 1) {
    const targetEl = uniqueInteraction[0];
    const descriptor = describeElement(targetEl);
    return {
      status: 'ok',
      descriptor,
      target: {
        kind: 'element',
        label: tagLabel(targetEl),
        nested: (descriptor.rootChain?.length ?? 0) > 0,
        ancestorHops: 0,
      },
      before: elementState(targetEl),
      hitPoint: safeHitPoint(targetEl),
    };
  }

  // Bounded geometry-only probe across the viewport.
  const containers = detectContainers();
  if (containers.length === 1) {
    const targetEl = containers[0];
    const descriptor = describeElement(targetEl);
    return {
      status: 'ok',
      descriptor,
      target: {
        kind: 'element',
        label: tagLabel(targetEl),
        nested: (descriptor.rootChain?.length ?? 0) > 0,
        ancestorHops: 0,
      },
      before: elementState(targetEl),
      hitPoint: safeHitPoint(targetEl),
    };
  }
  if (containers.length > 1) {
    const candidates = containers.slice(0, 5).map((el) => candidateSummary(el));
    return {
      status: 'ambiguous_scroll_containers',
      reason: 'ambiguous_scroll_containers',
      before: windowBase,
      candidates,
    };
  }

  // Nothing with room: distinguish "there is a scroller, it is pinned" from "nothing scrolls".
  const anyBoundary =
    !windowCanScroll() &&
    (windowBase.scrollHeight - windowBase.viewportHeight > MIN_SCROLLABLE ||
      uniqueInteraction.length > 0);
  return {
    status: anyBoundary ? 'already_at_boundary' : 'not_scrollable',
    reason: anyBoundary ? 'already_at_boundary' : 'not_scrollable',
    before: windowBase,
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
  } = {},
): string | undefined {
  switch (status) {
    case 'ok':
      return undefined;
    case 'selector_not_found': {
      const shown = options.selector === undefined || options.selector === ''
        ? ''
        : ` "${options.selector.length > 120 ? `${options.selector.slice(0, 120)}…` : options.selector}"`;
      return `滚动选择器${shown} 未匹配到任何元素，本次没有滚动。请改用标准 CSS 选择器（如 '.comment-list'、'#main'）或 Playwright 选择器（如 'text=评论'）重新指定滚动目标；也可以省略 selector 让系统自动判断可滚动区域。`;
    }
    case 'ambiguous_scroll_containers': {
      const list = (options.candidates ?? [])
        .map((candidate, index) => {
          const dir = candidate.position === 'left' ? '左侧' : candidate.position === 'right' ? '右侧' : '中部';
          const anchor = candidate.anchor === '' ? '' : `，可见内容「${candidate.anchor}」`;
          return `${String(index + 1)}. ${dir} ${candidate.label}${anchor}（进度 ${String(Math.round(candidate.progress * 100))}%），selector: ${candidate.selector}`;
        })
        .join('；');
      return `检测到多个可滚动容器，为避免误滚到侧边栏，本次没有滚动任何容器。请在 selector 中明确指定要滚动的容器后重试。候选：${list}。`;
    }
    case 'already_at_boundary':
      return options.direction === 'down' || options.direction === 'bottom'
        ? '已到可滚动内容的底部，没有更多内容可向下滚动（already_at_boundary）。如需继续加载，请先滚动其它区域或触发“加载更多”。'
        : '已到可滚动内容的顶部，没有更多内容可向上滚动（already_at_boundary）。';
    case 'not_scrollable':
      return '当前页面及命中元素都不是可滚动区域，本次没有滚动（not_scrollable）。请确认页面是否需要先点击展开、或改用 selector 指定真正的滚动容器。';
    default:
      return undefined;
  }
}
