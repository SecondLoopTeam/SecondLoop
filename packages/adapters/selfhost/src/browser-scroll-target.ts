/** Self-contained Playwright page function. The provider holds the resolution object in
 * Chromium, including the original node and document, until the last measurement. */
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
  ordinal?: number;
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
  phase: 'resolve' | 'scroll' | 'measure' | 'hit' | 'click';
  capture?: boolean;
  binding?: ScrollInPageResult;
  interaction?: ScrollInPageResult;
  wheelPoint?: { x: number; y: number };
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
  /** Only present on a remote JSHandle. Never serialized into a tool result. */
  held?: { node: any; owner: any; document: any; lastScroll?: ScrollStateSnapshot; removeGuard?: () => void };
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

/** Local callers can also supply a node directly. */
export function handleScrollOpInPage(
  el: any,
  params: { op: 'state' | 'scroll' | 'hit'; direction: ScrollDirection; amount?: number },
) {
  const document = (globalThis as any).document;
  const isWindow = el === globalThis;
  const result = scrollInPage({
    ...params,
    phase: params.op === 'state' ? 'measure' : params.op,
    binding: { status: 'ok', held: { node: el, owner: el?.ownerDocument ?? document, document } },
  });
  const connected = result.reason !== 'target_detached';
  return { ...result, before: result.before ?? result.after, isWindow, connected,
    status: connected ? 'ok' as const : 'detached' as const };
}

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
  const MAX_ANCESTOR_HOPS = 12;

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
    const parent = node.parentElement ?? node.parentNode;
    if (parent === null || parent === undefined) return { index: 1, count: 1 };
    let index = 0;
    let count = 0;
    let child = parent.firstElementChild;
    let visited = 0;
    while (child != null && visited++ < NODE_BUDGET) {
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
    if (/^[A-Za-z_][\w-]{0,47}$/u.test(id) && !/\d{6}/u.test(id)) {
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
      let idx = 0;
      while (idx < NODE_BUDGET && siblings[idx] && siblings[idx] !== cur) idx += 1;
      if (siblings[idx] !== cur) return null;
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
      if (el.nodeType === 1 && typeof view.getComputedStyle === 'function') style = view.getComputedStyle(el);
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
    const owner = node?.ownerDocument ?? doc;
    return node === owner.documentElement || node === owner.body || node === owner.scrollingElement || node === owner;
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

  /** True when the html root is overflow-locked (html or body). */
  function rootOverflowLocked(): boolean {
    const html = doc.documentElement;
    const body = doc.body;
    const locked = (el: any): boolean => {
      const oy = overflowY(el);
      return oy === 'hidden' || oy === 'clip';
    };
    if (html != null && locked(html)) return true;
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

  // Intersect in the local viewport, translating through each enclosing frame. Check
  // the ancestors above the target too (e.g. an aria-hidden panel or clipped carousel).
  function visibleRect(el: any, rect: any, text = false) {
    let left = rect.left, top = rect.top, right = rect.right ?? left + rect.width,
      bottom = rect.bottom ?? top + rect.height;
    let node = el;
    for (let depth = 0; node != null && depth < 64; depth += 1) {
      const owner = node.ownerDocument ?? doc;
      const view = owner.defaultView ?? g;
      if (node.nodeType !== 1) return null;
      const style = view.getComputedStyle?.(node);
      if (text && node === el) {
        const fill = style?.webkitTextFillColor || style?.color || '';
        if (/^(?:transparent|rgba\(.*?,\s*0\)|.*\/\s*0\))$/u.test(fill)) return null;
      }
      // A missed center is evidence against including text, not against an exposed edge.
      if (text && style?.clipPath && style.clipPath !== 'none') {
        const hit = node.getRootNode().elementFromPoint((left + right) / 2, (top + bottom) / 2);
        if (!containsNode(node, hit)) return null;
      }
      // Only discard a clipped container when the insets prove the area is zero.
      const inset = !text && style?.clipPath?.match(/^inset\(([^)]+)\)$/u);
      if (inset) {
        const sides = inset[1].split(' ');
        if (sides.every((v: string) => /^\d+(?:\.\d+)?%$/u.test(v) || v === '0px')) {
          const [t, r = t, b = t, l = r] = sides.map(parseFloat);
          if (t + b >= 100 || l + r >= 100) return null;
        }
      }
      if (style?.display === 'none' || style?.visibility === 'hidden' ||
          style?.opacity === '0' || node.getAttribute?.('aria-hidden') === 'true' ||
          node.hasAttribute?.('hidden')) return null;
      if (style?.overflowX !== 'visible' || style?.overflowY !== 'visible') {
        const box = node.getBoundingClientRect();
        if (style?.overflowX && style.overflowX !== 'visible') {
          const x = box.left + (node.clientLeft ?? 0);
          left = Math.max(left, x);
          right = Math.min(right, x + node.clientWidth);
        }
        if (style?.overflowY && style.overflowY !== 'visible') {
          const y = box.top + (node.clientTop ?? 0);
          top = Math.max(top, y);
          bottom = Math.min(bottom, y + (node.clientHeight || box.height));
        }
      }
      node = composedParent(node);
      if (node != null) continue;
      left = Math.max(left, 0);
      top = Math.max(top, 0);
      right = Math.min(right, view.innerWidth);
      bottom = Math.min(bottom, view.innerHeight);
      if (right <= left || bottom <= top) return null;
      if (owner === doc) return { left, top, width: right - left, height: bottom - top };
      node = view.frameElement;
      if (!node) return null;
      const frame = node.getBoundingClientRect();
      const dx = frame.left + node.clientLeft, dy = frame.top + node.clientTop;
      left += dx; right += dx; top += dy; bottom += dy;
    }
    return null;
  }

  function boundedText(el: any, budget: number): string {
    let out = '';
    const stack = [el];
    const until = Date.now() + 35;
    for (let visited = 0; stack.length && visited < 300 && out.length < budget; visited += 1) {
      const node = stack.pop();
      if (Date.now() > until) break;
      if (!node) continue;
      if (node.nodeType === 3) {
        const parent = composedParent(node);
        if (!parent) continue;
        const range = node.ownerDocument?.createRange();
        const value = String(node.nodeValue ?? '').slice(0, 600);
        if (!value.trim()) continue;
        if (range) {
          range.setStart(node, 0);
          range.setEnd(node, value.length);
        }
        const rects = range?.getClientRects() ?? [parent.getBoundingClientRect()];
        for (let i = 0; i < Math.min(rects.length, 40); i += 1) {
          const visible = visibleRect(parent, rects[i], true);
          if (!visible) continue;
          // A wrapped text node can straddle the viewport. Sample only the visible lines.
          if (rects.length === 1 && visible.width >= rects[i].width) out += ' ' + value;
          else {
            for (let j = 0; j < value.length && out.length < budget; j += 1) {
              if (Date.now() > until) break;
              range.setStart(node, j);
              range.setEnd(node, j + 1);
              if (visibleRect(parent, range.getBoundingClientRect(), true)) out += value[j];
            }
          }
          break;
        }
        continue;
      }
      if (['script', 'style', 'noscript', 'template'].includes(tagOf(node))) continue;
      const children: any[] = [];
      // Assigned content replaces fallback children. Walk the slot itself on the way
      // back up so hidden shadow ancestors also apply to light-DOM text.
      const assigned = tagOf(node) === 'slot' ? node.assignedNodes() : [];
      let child = assigned.length ? null : (node.shadowRoot ?? node).firstChild;
      for (let i = 0; i < Math.min(40, assigned.length); i += 1) children.push(assigned[i]);
      while (child != null && children.length < 40) {
        children.push(child);
        child = child.nextSibling;
      }
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }
    return out.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gu, '【邮箱】')
      .replace(/(?:https?:\/\/|www\.)\S+/giu, '【链接】')
      .replace(/(?:token|password|secret|authorization)\s*[:=]\s*\S+/giu, '【已隐藏】')
      .replace(/\s+/gu, ' ').trim().slice(0, budget);
  }

  function elementState(el: any): ScrollStateSnapshot {
    const { scrollTop, scrollHeight, clientHeight } = scrollerOf(el);
    return {
      scrollTop,
      scrollHeight,
      viewportHeight: clientHeight,
      visibleSummary: boundedText(el, 300),
      atTop: scrollTop <= 1,
      atBottom: scrollHeight - clientHeight - scrollTop <= 1,
      remaining: remainingFor(scrollTop, scrollHeight, clientHeight),
    };
  }

  function windowSnapshot(): ScrollStateSnapshot {
    return { ...windowState(), visibleSummary: boundedText(doc.body ?? doc.documentElement, 300) };
  }

  function composedParent(el: any): any {
    if (el === null || el === undefined) return null;
    if (el.assignedSlot) return el.assignedSlot;
    if (el.parentElement) return el.parentElement;
    if (el.parentNode?.nodeType === 1) return el.parentNode;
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
    while (cur !== null && cur !== undefined && hops <= 64) {
      if (!isRootNode(cur) && elementCanScroll(cur).scrollable) return cur;
      cur = composedParent(cur);
      hops += 1;
    }
    return cur == null ? null : undefined;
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
    const stack = [root.firstElementChild];
    while (stack.length) {
      const node = stack.pop();
      if (node == null) continue;
      if (budget.used >= NODE_BUDGET || Date.now() > deadline) {
        budget.used = NODE_BUDGET;
        return;
      }
      budget.used += 1;
      if (!visit(node)) return;
      stack.push(node.nextElementSibling, node.firstElementChild);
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
          offsetX + rect.left + (el.clientLeft ?? 0),
          offsetY + rect.top + (el.clientTop ?? 0),
          depth + 1,
        );
        if (inner !== null) return inner;
      }
    }
    return el;
  }

  // A candidate is useful only if the public selector alone finds exactly this node
  // across all accessible roots. A root-local duplicate would steer a retry elsewhere.
  function uniqueCandidate(el: any, selector: string): boolean {
    if (!selector) return false;
    const roots = [doc];
    const budget = { used: 0 };
    let found = false;
    while (roots.length) {
      const root = roots.pop();
      if (Date.now() > deadline) return false;
      const hits = root.querySelectorAll(selector);
      if (hits.length > 1 || (hits.length === 1 && (found || hits[0] !== el))) return false;
      if (hits.length) found = true;
      eachElement(root, (node) => {
        const nested = node.shadowRoot ?? (tagOf(node) === 'iframe' ? node.contentDocument : null);
        if (nested) roots.push(nested);
        return true;
      }, budget);
      if (budget.used >= NODE_BUDGET) return false;
    }
    return found;
  }

  function candidateSummary(el: any): ScrollCandidateSummary {
    const state = elementState(el);
    const maxScroll = Math.max(1, state.scrollHeight - state.viewportHeight);
    const rect = visibleRect(el, el.getBoundingClientRect());
    const centerX = rect !== null ? Number(rect.left ?? 0) + Number(rect.width ?? 0) / 2 : Number(g.innerWidth ?? 0) / 2;
    const viewportWidth = Number(g.innerWidth ?? 0) || 1;
    const position: 'left' | 'center' | 'right' =
      centerX < viewportWidth / 3 ? 'left' : centerX > (viewportWidth * 2) / 3 ? 'right' : 'center';
    const descriptor = describeElement(el);
    const nested = (descriptor.rootChain?.length ?? 0) > 0;
    return {
      selector: uniqueCandidate(el, descriptor.selector ?? '') ? descriptor.selector! : '',
      label: tagLabel(el, nested),
      position,
      anchor: state.visibleSummary.slice(0, ANCHOR_CHARS),
      progress: Math.min(1, Math.max(0, state.scrollTop / maxScroll)),
      ...(nested ? { nested: true } : {}),
      ...(descriptor.rootChain === undefined ? {} : { rootChain: descriptor.rootChain }),
    };
  }

  function visiblePoint(el: any, wheel = false) {
    const rect = visibleRect(el, el.getBoundingClientRect());
    if (!rect) return null;
    for (const fy of [0.5, 0.1, 0.9, 0.25, 0.75]) {
      for (const fx of [0.5, 0.1, 0.9]) {
        const x = rect.left + rect.width * fx, y = rect.top + rect.height * fy;
        const hit = elementAtPoint(x, y, doc, 0, 0, 0);
        if (containsNode(el, hit) && (!wheel || receiverAt(x, y, el))) return { x, y };
      }
    }
    return null;
  }

  /**
   * Dense sampling plus a bounded geometry traversal that supplements the gaps between sample
   * points (e.g. a right column at 665–785 of a 1000px viewport). Missed samples cannot rule out
   * a second partially exposed container. A truncated search cannot prove uniqueness.
   */
  function detectContainers(): { list: any[]; truncated: boolean } {
    const xs = [0.04, 0.12, 0.2, 0.35, 0.5, 0.65, 0.8, 0.88, 0.95];
    const ys = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 0.95];
    const width = Number(g.innerWidth ?? 0);
    const height = Number(g.innerHeight ?? 0);
    const seen: any[] = [];
    const push = (el: any): void => {
      if (el === null || el === undefined) return;
      if (seen.includes(el)) return;
      if (visibleRect(el, el.getBoundingClientRect())) seen.push(el);
    };
    for (const yRatio of ys) {
      for (const xRatio of xs) {
        if (Date.now() > deadline) return { list: seen, truncated: true };
        const el = elementAtPoint(width * xRatio, height * yRatio, doc, 0, 0, 0);
        let node = el;
        let hops = 0;
        const visited: any[] = [];
        while (node !== null && node !== undefined && hops <= 64) {
          if (visited.indexOf(node) >= 0) break;
          visited.push(node);
          const verdict = elementCanScroll(node);
          if (verdict.scrollable && !isRootNode(node)) push(node);
          node = composedParent(node);
          hops += 1;
        }
      }
    }
    const gridHit = seen.length > 0;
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
        if (verdict.scrollable && !isRootNode(node)) {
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
    // Geometry alone can disprove uniqueness. Automatic scrolling still needs a hit.
    if (seen.length === 1 && !gridHit && !visiblePoint(seen[0])) return { list: [], truncated };
    return { list: seen, truncated };
  }

  function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
  }

  function containsNode(ancestor: any, node: any): boolean {
    let cur = node;
    let hops = 0;
    while (cur !== null && cur !== undefined && hops <= 64) {
      if (cur === ancestor) return true;
      cur = composedParent(cur);
      hops += 1;
    }
    return false;
  }

  function receiverAt(x: number, y: number, target: any): boolean {
    const hit = elementAtPoint(x, y, doc, 0, 0, 0);
    if (!hit || tagOf(hit) === 'iframe' || hit.shadowRoot ||
        hit.ownerDocument !== (target.ownerDocument ?? doc)) return false;
    const receiver = firstScrollableReceiver(hit);
    return target === g ? receiver === null && windowCanScroll() :
      receiver === target && elementCanScroll(target).remaining > 0;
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
      if (!receiverAt(x, y, g)) continue;
      return { x, y };
    }
    return null;
  }

  function held(node: any) {
    return { node, owner: node.ownerDocument ?? doc, document: doc };
  }

  function connected(binding: ScrollInPageResult['held']): boolean {
    if (!binding || binding.document !== doc) return false;
    if (binding.node === g) return true;
    if (!binding.node.isConnected || binding.node.ownerDocument !== binding.owner) return false;
    let owner = binding.owner;
    while (owner !== doc) {
      const frame = owner.defaultView?.frameElement;
      if (!frame?.isConnected || frame.contentDocument !== owner) return false;
      owner = frame.ownerDocument;
    }
    return true;
  }

  if (params.phase === 'click') {
    const point = params.interactionPoint;
    const hit = point && elementAtPoint(point.x, point.y, doc, 0, 0, 0);
    const node = firstScrollableReceiver(hit);
    if (!node || !visibleRect(node, node.getBoundingClientRect()) || doc.visibilityState !== 'visible' ||
        (params.binding && (!connected(params.binding.held) || params.binding.held?.node !== node))) {
      return { status: 'not_scrollable' };
    }
    return { status: 'ok', ...(params.capture ? { held: held(node) } : {}) };
  }

  if (params.phase !== 'resolve') {
    const binding = params.binding?.held;
    const descriptor = params.descriptor ?? { kind: 'window' as const };
    const node = binding ? binding.node : descriptor.kind === 'window' ? g : elementFromDescriptor(descriptor);
    if (!node || (params.binding && !connected(binding))) {
      return { status: 'not_scrollable', reason: 'target_detached', after: binding?.lastScroll };
    }
    const state = () => node === g ? windowSnapshot() : elementState(node);
    const before = state();
    if (params.phase === 'measure') return { status: 'ok', after: before };
    if (params.phase === 'hit') {
      const point = params.wheelPoint;
      const hitPoint = point ? (receiverAt(point.x, point.y, node) ? point : null)
        : node === g ? windowHitPoint() : visiblePoint(node, true);
      // A target listener may open a scrollable overlay during the event itself.
      // Check again in the bubble phase, before Chromium performs the default scroll.
      if (point && hitPoint && binding && !binding.removeGuard) {
        const view = binding.owner.defaultView;
        const guard = (event: any) => {
          if (!connected(binding) || !receiverAt(point.x, point.y, node)) event.preventDefault();
        };
        view.addEventListener('wheel', guard, { passive: false });
        // Capture runs before the target's onscroll can detach it. Read the real
        // offset here, since a disconnected element reports scrollTop zero.
        const observe = () => {
          if (connected(binding)) binding.lastScroll = state();
        };
        node.addEventListener('scroll', observe, true);
        binding.removeGuard = () => {
          node.removeEventListener('scroll', observe, true);
          view.removeEventListener('wheel', guard);
        };
      }
      return { status: 'ok', before, hitPoint };
    }
    const step = params.amount ?? Math.floor(before.viewportHeight * 0.9);
    const max = Math.max(0, before.scrollHeight - before.viewportHeight);
    const next = params.direction === 'top' ? 0 : params.direction === 'bottom' ? max :
      clamp(before.scrollTop + (params.direction === 'up' ? -step : step), 0, max);
    if (node === g) g.scrollTo(0, next);
    else node.scrollTop = next;
    const after = state();
    const delta = after.scrollTop - before.scrollTop;
    return { status: 'ok', before, after, delta, moved: delta !== 0 };
  }

  // ---------------------------------------------------------------------------
  // Resolve phase.
  // ---------------------------------------------------------------------------
  const explicitSelector = params.selector !== null && params.selector !== undefined;
  const selector = explicitSelector ? String(params.selector).trim() : '';
  const windowBase = windowSnapshot();
  const deadline = Date.now() + 80;
  function resolveElement(el: any, ancestorHops = 0): ScrollInPageResult {
    const descriptor = describeElement(el);
    const nested = (descriptor.rootChain?.length ?? 0) > 0;
    const before = elementState(el);
    const boundary = before.remaining <= 0;
    // Numeric structural token distinguishes equal tags without exposing selectors.
    const path = [...(descriptor.rootChain ?? []).flatMap((hop) => hop.path),
      ...(childIndices(el, rootNodeOf(el)) ?? [])];
    const ordinal = path.reduce((n, i) => (Math.imul(n, 31) + i + 1) >>> 0, 1);
    const target = { ordinal, kind: 'element' as const, label: tagLabel(el, nested), nested, ancestorHops };
    return {
      status: boundary ? 'already_at_boundary' : 'ok',
      ...(boundary ? { reason: 'already_at_boundary' } : {}),
      ...(params.capture ? { held: held(el) } : {}),
      descriptor, before, target, hitPoint: visiblePoint(el, true),
    };
  }

  if (explicitSelector) {
    // An explicit selector — even blank — must never fall through to the window.
    if (selector === '') {
      return { status: 'selector_not_found', reason: 'blank_selector', before: windowBase };
    }
    const found = findElementDeep(selector);
    if (found !== null && 'exhausted' in found) {
      return { status: 'selector_not_found', reason: 'traversal_budget_exhausted', before: windowBase };
    }
    if (found === null) {
      return { status: 'selector_not_found', reason: 'selector_not_found', before: windowBase };
    }
    const chain = scrollableAncestors(found.el);
    const withRoom = chain.find((entry) => entry.scrollable && entry.remaining > 0);
    const selected = withRoom ?? chain.find((entry) => entry.scrollable);
    if (selected) return resolveElement(selected.el, selected.hops);
    return { status: 'not_scrollable', reason: 'not_scrollable', before: elementState(found.el) };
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
      ...(params.capture ? { held: held(g) } : {}),
    };
  }

  // Focused element and last click point; merge scrollable candidates and boundary, and if
  // they disagree do not guess.
  const interactionEls: any[] = [];
  const considerInteraction = (node: any, clicked = false): void => {
    const el = firstScrollableReceiver(node);
    if (!el || interactionEls.includes(el)) return;
    if (clicked ? visibleRect(el, el.getBoundingClientRect()) : visiblePoint(el)) interactionEls.push(el);
  };
  let active = doc.activeElement;
  for (let depth = 0; active && depth < MAX_ROOT_DEPTH; depth += 1) {
    const inner = active.shadowRoot?.activeElement ?? active.contentDocument?.activeElement;
    if (!inner) break;
    active = inner;
  }
  if (active && !isRootNode(active)) considerInteraction(active);
  const point = params.interactionPoint;
  if (point) {
    const hit = elementAtPoint(point.x, point.y, doc, 0, 0, 0);
    const prior = params.interaction?.held;
    if (!params.interaction || (connected(prior) && firstScrollableReceiver(hit) === prior?.node)) {
      considerInteraction(hit, true);
    }
  }
  if (interactionEls.length === 1) return resolveElement(interactionEls[0]);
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
  if (containers.length === 1 && !detected.truncated) return resolveElement(containers[0]);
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
    !rootOverflowLocked() && windowBase.scrollHeight - windowBase.viewportHeight > MIN_SCROLLABLE;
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
    reason?: string;
  } = {},
): string | undefined {
  if (options.reason === 'target_detached') {
    const movement = options.moved && typeof options.delta === 'number'
      ? `实际位移 ${String(options.delta)}px` : '本次未滚动';
    return `${movement}，滚动目标已脱离文档，已停止。请重新获取页面快照。`;
  }
  if (options.reason === 'no_displacement') {
    return '本次未滚动，目标仍有余量但未发生位移，请检查页面拦截或等待渲染。';
  }
  switch (status) {
    case 'ok':
      return options.moved ? `实际位移 ${String(options.delta)}px` : undefined;
    case 'selector_not_found': {
      if (options.reason === 'traversal_budget_exhausted') return '限定范围内未命中 selector，本次未滚动，请检查选择器。';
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
      if (options.reason === 'detection_budget_exhausted') {
        return `探测已达上限，无法确认唯一目标，本次未滚动。请用 selector 指定容器。候选：${list}。`;
      }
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
