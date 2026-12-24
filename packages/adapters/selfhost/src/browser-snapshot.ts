import type {
  AccessibleNameSource,
  BrowserSnapshotCard,
  BrowserSnapshotMetric,
} from '@secondloop/core';

/**
 * Structured page-snapshot primitives (Issue #26 · capability 1; Issue #30 semantic cards).
 *
 * Two kinds of code live here:
 *
 * 1. `collectSnapshotInPage` — the page-side collection script. Playwright serializes a
 *    function's own source into the page, so it is deliberately **self-contained**: every
 *    helper it uses is defined inside the function body and it references nothing from this
 *    module's scope. The same pattern `detectAuthWall` already uses.
 * 2. Pure helpers (tier ordering, coordinate conversion, cross-frame offset accumulation,
 *    ref generation and hit-test judgement). These have no DOM/browser dependency, so they
 *    unit-test against plain objects and are shared by the provider on the Node side.
 */

/** A CSS-pixel rectangle, top-left plus size. */
export interface SnapshotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * A collected element before it is decorated with cross-frame offsets on the Node side.
 *
 * `rect` is relative to the owning document's own viewport (the frame's, for an iframe
 * element). `frame` is added by the provider once the element belongs to an iframe.
 */
export interface RawSnapshotElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
  inputType?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  rect?: SnapshotRect;
  inViewport: boolean;
  visible: boolean;
  obscuredBy?: string;
  clickable: boolean;
  frame?: string;
  /** Where `name` came from (accname order); absent when `name` is empty. */
  nameSource?: AccessibleNameSource;
  /** Raw aria-label when it differs from `name`. */
  ariaLabel?: string;
  /** Raw title attribute when non-empty and different from `name`. */
  title?: string;
}

/** A card/list item; extends the core contract so every new field is type-checked. */
export interface RawSnapshotCard extends BrowserSnapshotCard {
  metrics?: BrowserSnapshotMetric[];
}

export interface CollectCardsOptions {
  /** CSS selector scoping the card search; null/undefined searches the whole body. */
  rootSelector?: string | null;
  /** Maximum cards to return (default 30). */
  cap?: number;
  /** Optional ref prefix used to mint a ref for an interactive card root. */
  refPrefix?: string;
  /** Mark the detected list container with `data-sl-list="1"` for a scoped ariaSnapshot. */
  markListRoot?: boolean;
}

export interface CollectSnapshotResult {
  url: string;
  title: string;
  bodyText: string;
  elements: RawSnapshotElement[];
  /** True when the candidate pool was larger than `cap` and was truncated after tier sorting. */
  truncated: boolean;
  cards?: RawSnapshotCard[];
}

export interface CollectSnapshotOptions {
  mode: 'text' | 'structured';
  /** Maximum elements to keep after tier sorting. */
  cap: number;
  /**
   * Optional override for the bounded `svg/span/i` icon-carrier scan budget (default 2000).
   * Overlay subtrees and high-confidence close/dismiss controls are scanned *first* and do
   * not consume this budget (Issue #26 P1-1).
   */
  iconScanCap?: number;
  /**
   * Prefix for every generated ref. The provider passes `"<generation>:"` for the main frame
   * and `"<generation>:f<i>:"` for iframe #i so refs stay unique across frames and encode the
   * generation used for staleness detection.
   */
  refPrefix: string;
}

// ---------------------------------------------------------------------------
// Tier ordering
// ---------------------------------------------------------------------------

/**
 * `0` = inside a top-layer dialog / aria-modal / high-z overlay, `1` = inside the viewport,
 * `2` = off-screen. Sorting by this then truncating keeps a top login modal's close button
 * from being pushed past the cap by hundreds of document-order links.
 */
export type SnapshotTier = 0 | 1 | 2;

export interface TierContext {
  inOverlay: boolean;
  inViewport: boolean;
}

export function computeTier(context: TierContext): SnapshotTier {
  if (context.inOverlay) return 0;
  if (context.inViewport) return 1;
  return 2;
}

/**
 * Stable sort by tier: ties keep their original document order, so repeated snapshots are
 * deterministic for the same DOM.
 */
export function sortByTierStable<T>(items: readonly T[], tierOf: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, tier: tierOf(item) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map((entry) => entry.item);
}

/**
 * Sort by tier, then truncate to `cap`. Reports whether anything was dropped so the caller
 * can surface `elementsTruncated` instead of silently losing a top-layer control.
 */
export function sortAndCapElements<T>(
  items: readonly T[],
  tierOf: (item: T) => number,
  cap: number,
): { elements: T[]; truncated: boolean } {
  const limit = Math.max(0, Math.floor(cap));
  const sorted = sortByTierStable(items, tierOf);
  return { elements: sorted.slice(0, limit), truncated: sorted.length > limit };
}

// ---------------------------------------------------------------------------
// Geometry / coordinate conversion
// ---------------------------------------------------------------------------

export function centerOfRect(rect: SnapshotRect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

export function rectsIntersect(a: SnapshotRect, b: SnapshotRect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

export function isInViewport(
  rect: SnapshotRect,
  viewport: { width: number; height: number },
): boolean {
  return rectsIntersect(rect, { x: 0, y: 0, width: viewport.width, height: viewport.height });
}

/** `display:none` / `visibility:hidden` / `opacity:0` mean not visible. */
export function isVisibleStyle(style: {
  display?: string;
  visibility?: string;
  opacity?: string;
}): boolean {
  if (style.display === 'none') return false;
  if (style.visibility === 'hidden') return false;
  if (style.opacity === '0') return false;
  return true;
}

/** `pointer-events:none` decoration never receives the hit test, so it cannot obscure. */
export function isPointerEventsOpaque(style: { pointerEvents?: string }): boolean {
  return style.pointerEvents !== 'none';
}

export interface NormalizedPoint {
  /** 0..1 from the left edge. */
  nx: number;
  /** 0..1 from the top edge. */
  ny: number;
}

/** CSS viewport point → normalized viewport coordinate (0..1). */
export function cssPointToNormalized(
  point: { x: number; y: number },
  viewport: { width: number; height: number },
): NormalizedPoint {
  const width = viewport.width > 0 ? viewport.width : 1;
  const height = viewport.height > 0 ? viewport.height : 1;
  return { nx: point.x / width, ny: point.y / height };
}

/** Normalized viewport coordinate (0..1) → CSS viewport point. */
export function normalizedToCssPoint(
  normalized: NormalizedPoint,
  viewport: { width: number; height: number },
): { x: number; y: number } {
  return { x: normalized.nx * viewport.width, y: normalized.ny * viewport.height };
}

/** A CSS length → device (screenshot) pixels at the given device-pixel ratio. */
export function cssLengthToDevicePx(cssLength: number, devicePixelRatio: number): number {
  return cssLength * devicePixelRatio;
}

/** Device (screenshot) pixels → CSS length at the given device-pixel ratio. */
export function devicePxToCssLength(devicePx: number, devicePixelRatio: number): number {
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1;
  return devicePx / dpr;
}

// ---------------------------------------------------------------------------
// Cross-frame offset accumulation
// ---------------------------------------------------------------------------

export interface Offset {
  x: number;
  y: number;
}

/**
 * Sum a frame chain's `getBoundingClientRect().x/y` from the outermost iframe inward.
 *
 * Each entry is an iframe element's rect *relative to its own parent document's viewport*,
 * so adding them walks an element's frame-relative rect up to top-page coordinates.
 */
export function accumulateFrameOffsets(rects: readonly Offset[]): Offset {
  let x = 0;
  let y = 0;
  for (const rect of rects) {
    x += rect.x;
    y += rect.y;
  }
  return { x, y };
}

/** Translate an element rect by a cross-frame offset into top-page coordinates. */
export function offsetRect(rect: SnapshotRect, offset: Offset): SnapshotRect {
  return { x: rect.x + offset.x, y: rect.y + offset.y, width: rect.width, height: rect.height };
}

// ---------------------------------------------------------------------------
// Ref generation & staleness
// ---------------------------------------------------------------------------

/**
 * Create a short, opaque snapshot generation id. Refs embed it, so a ref minted by an older
 * snapshot is recognised as stale instead of silently resolving to a re-indexed node.
 */
export function createSnapshotGeneration(): string {
  const time = Date.now().toString(36);
  const random = Math.floor(Math.random() * 0x100000000).toString(36);
  return `g${time}${random}`;
}

/** `{generation}:{localKey}` — e.g. `gabc123:1f3x-7`. */
export function buildRef(generation: string, localKey: string): string {
  return `${generation}:${localKey}`;
}

export interface ParsedRef {
  generation: string;
  localKey: string;
}

/** Split a ref at the first colon; returns null for a legacy/plain ref like `e1`. */
export function parseRef(ref: string): ParsedRef | null {
  const index = ref.indexOf(':');
  if (index <= 0 || index === ref.length - 1) return null;
  return { generation: ref.slice(0, index), localKey: ref.slice(index + 1) };
}

/** True only when the ref carries a generation that differs from the current one. */
export function isRefStale(ref: string, currentGeneration: string | undefined): boolean {
  const parsed = parseRef(ref);
  if (parsed === null || currentGeneration === undefined) return false;
  return parsed.generation !== currentGeneration;
}

// ---------------------------------------------------------------------------
// Hit-test judgement
// ---------------------------------------------------------------------------

export interface HitTestCandidate {
  tag?: string;
  role?: string;
  name?: string;
  pointerEvents?: string;
  /** The hit-test top element is the target itself. */
  isTargetElement?: boolean;
  /** The hit-test top element is a descendant of the target. */
  containsTarget?: boolean;
  /** The hit-test top element is an ancestor of the target. */
  isAncestorOfTarget?: boolean;
}

/**
 * Whether the topmost hit-test element actually covers the target. A descendant/ancestor of
 * the target (e.g. the inner `<span>` of a button) does not; a `pointer-events:none`
 * decoration never receives the hit test in the first place, so it cannot obscure either.
 */
export function doesCandidateObscure(candidate: HitTestCandidate): boolean {
  if (
    candidate.isTargetElement === true ||
    candidate.containsTarget === true ||
    candidate.isAncestorOfTarget === true
  ) {
    return false;
  }
  if (candidate.pointerEvents === 'none') return false;
  return true;
}

/** Short Chinese-usable label of an obscuring element: `role「name」`. */
export function describeObscurer(candidate: HitTestCandidate): string {
  const role = candidate.role !== undefined && candidate.role !== '' ? candidate.role : (candidate.tag ?? '元素');
  const name = (candidate.name ?? '').trim();
  return name === '' ? role : `${role}「${name.slice(0, 30)}」`;
}

// ---------------------------------------------------------------------------
// Shadow-piercing hit test & composed-tree containment (Issue #111)
// ---------------------------------------------------------------------------
//
// Reusable pure helpers for the deterministic auth-wall geometry pass. They are exported so the
// detector's unit tests can drive the exact hit-test/containment logic against a DOM, and so
// Node-side code shares ONE implementation rather than re-deriving it. Each takes the DOM nodes
// as arguments (no closure) so it is a self-contained pure function of its inputs.

export interface PointRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The composed-tree parent of a node: a `<slot>`'s assigned node and a shadow root's host are
 * transparent boundaries, so containment across shadow/slot projection is preserved. Returns
 * `null` at the document root.
 */
export function composedParentNode(node: any): any {
  if (node === null || node === undefined) return null;
  if (node.assignedSlot) return node.assignedSlot;
  const parent = node.parentNode;
  if (parent === null || parent === undefined) return null;
  if (parent.nodeType === 11 && parent.host) return parent.host;
  return parent;
}

/** Whether `ancestor` contains `node` across shadow/slot projection (composed-tree walk). */
export function composedContains(ancestor: any, node: any): boolean {
  let current = node;
  let guard = 0;
  while (current !== null && current !== undefined && guard < 200) {
    if (current === ancestor) return true;
    current = composedParentNode(current);
    guard += 1;
  }
  return false;
}

/**
 * `elementFromPoint` that drills through nested open shadow roots to the deepest real hit.
 * `elementFromPoint` retargets an inner node to its shadow host, so without this a hit inside a
 * shadow-DOM modal would resolve to the host and lose the containment relationship. Returns
 * `null` when the document has no hit-test (e.g. a layout-less DOM) or nothing is under the point.
 */
export function pierceElementFromPoint(doc: any, x: number, y: number): any {
  let hit: any = doc?.elementFromPoint ? doc.elementFromPoint(x, y) : null;
  let guard = 0;
  while (
    hit !== null &&
    hit !== undefined &&
    hit.shadowRoot !== null &&
    hit.shadowRoot !== undefined &&
    guard < 20
  ) {
    const inner = hit.shadowRoot.elementFromPoint
      ? hit.shadowRoot.elementFromPoint(x, y)
      : null;
    if (inner === null || inner === undefined || inner === hit) break;
    hit = inner;
    guard += 1;
  }
  return hit;
}

// ---------------------------------------------------------------------------
// Page-side collector (serialized into page.evaluate; must be self-contained)
// ---------------------------------------------------------------------------

/**
 * Collect a structured snapshot inside the page.
 *
 * Self-contained by design: every helper is declared inside the body because Playwright ships
 * only this function's source into the page. It returns elements already tier-sorted and
 * capped, with refs assigned and `data-sl-ref` written so the Node side can locate them by
 * attribute (the attribute selector pierces open shadow roots in Playwright).
 */
export function collectSnapshotInPage(opts: CollectSnapshotOptions): CollectSnapshotResult {
  const g = globalThis as unknown as {
    document: any;
    location?: { href?: string };
    innerWidth?: number;
    innerHeight?: number;
    getComputedStyle?: (element: any) => any;
  };
  const doc = g.document;
  if (doc === null || doc === undefined) {
    return { url: '', title: '', bodyText: '', elements: [], truncated: false };
  }
  const win: any = doc.defaultView ?? g;
  const getStyle = (element: any): any => {
    try {
      if (typeof win.getComputedStyle === 'function') return win.getComputedStyle(element);
      if (typeof g.getComputedStyle === 'function') return g.getComputedStyle(element);
    } catch {
      // A detached node throws; it contributes no style.
    }
    return null;
  };
  const qsa = (root: any, selector: string): any[] => {
    try {
      const found = root.querySelectorAll(selector);
      return found === null || found === undefined ? [] : Array.from(found as ArrayLike<any>);
    } catch {
      return [];
    }
  };
  const cleanText = (value: unknown): string =>
    value === null || value === undefined ? '' : String(value);
  const attr = (element: any, name: string): string => {
    try {
      return element.getAttribute ? cleanText(element.getAttribute(name)) : '';
    } catch {
      return '';
    }
  };
  const classOf = (element: any): string => {
    const value = element.className;
    if (typeof value === 'string') return value;
    if (value !== null && value !== undefined && typeof value.baseVal === 'string') return value.baseVal;
    return '';
  };
  const textOf = (element: any): string =>
    cleanText(element.innerText ?? element.textContent).replace(/\s+/gu, ' ').trim();
  const PASSWORD_TYPE = 'password';

  const ACTIONABLE = [
    'input',
    'button',
    'a',
    'select',
    'textarea',
    'summary',
    'label',
    '[role]',
    '[contenteditable="true"]',
    '[onclick]',
    '[tabindex]:not([tabindex="-1"])',
    '[data-testid]',
  ].join(',');
  const ICON_CARRIERS =
    'svg, span, i, [class*="close"], [class*="Close"], [class*="btn"], [class*="Btn"], [class*="icon"], [class*="Icon"], [class*="dismiss"], [class*="Dismiss"], [class*="arrow"], [class*="Arrow"], [class*="prev"], [class*="next"], [class*="toggle"], [class*="caret"]';
  const ICON_CLASS_RE = /(?:^|[-_\s])(close|btn|button|icon|dismiss|caret|arrow|prev|next|toggle)(?:[-_\s]|$)/i;
  // Bound the icon-carrier scan so a huge page cannot turn one snapshot into tens of
  // thousands of style reads; the actionable pool is already included regardless.
  const MAX_ICON_SCAN =
    Number.isFinite(Number(opts.iconScanCap)) && Number(opts.iconScanCap) > 0
      ? Math.floor(Number(opts.iconScanCap))
      : 2_000;

  // --- clear stale refs across the document and every open shadow root -------------
  const roots: any[] = [];
  const walkRoots = (root: any): void => {
    roots.push(root);
    for (const element of qsa(root, '*')) {
      const shadow = element.shadowRoot;
      if (shadow !== null && shadow !== undefined) walkRoots(shadow);
    }
  };
  try {
    walkRoots(doc);
  } catch {
    roots.length = 0;
    roots.push(doc);
  }
  for (const root of roots) {
    for (const old of qsa(root, '[data-sl-ref]')) {
      try {
        old.removeAttribute('data-sl-ref');
      } catch {
        // Ignore an immutable node.
      }
    }
  }

  const isInteractiveCarrier = (element: any): boolean => {
    const tag = String(element.tagName ?? '').toLowerCase();
    if (
      tag === 'input' ||
      tag === 'button' ||
      tag === 'a' ||
      tag === 'select' ||
      tag === 'textarea' ||
      tag === 'summary' ||
      tag === 'label'
    ) {
      return true;
    }
    const style = getStyle(element);
    if (style !== null && style !== undefined && style.cursor === 'pointer') return true;
    if (ICON_CLASS_RE.test(classOf(element))) return true;
    if (attr(element, 'aria-label') !== '' || attr(element, 'title') !== '') return true;
    if (attr(element, 'role') !== '') return true;
    if (attr(element, 'data-testid') !== '') return true;
    if (typeof element.onclick === 'function') return true;
    try {
      if (element.hasAttribute && element.hasAttribute('onclick')) return true;
    } catch {
      // Ignore attribute-access failure.
    }
    const tabindex = attr(element, 'tabindex');
    if (tabindex !== '' && tabindex !== '-1') return true;
    return false;
  };

  const seen = new Set<any>();
  const pool: any[] = [];
  const addCandidate = (element: any): void => {
    if (element === null || element === undefined) return;
    if (seen.has(element)) return;
    seen.add(element);
    pool.push(element);
  };
  for (const root of roots) {
    for (const element of qsa(root, ACTIONABLE)) addCandidate(element);
  }
  // Issue #26 P1-1: scan top-layer overlays and high-confidence close/dismiss controls FIRST,
  // outside the bounded generic svg/span/i budget, so a portal dialog's bare `×` appended at
  // the end of <body> is never starved by thousands of earlier icon-carrier nodes before the
  // tier sort runs.
  const OVERLAY_SUBTREE = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
  const HIGH_CONF_CLOSE = '[class*="close" i], [class*="dismiss" i]';
  for (const root of roots) {
    for (const overlay of qsa(root, OVERLAY_SUBTREE)) {
      for (const element of qsa(overlay, ACTIONABLE)) addCandidate(element);
      for (const element of qsa(overlay, ICON_CARRIERS)) {
        if (isInteractiveCarrier(element)) addCandidate(element);
      }
    }
    for (const element of qsa(root, HIGH_CONF_CLOSE)) {
      if (isInteractiveCarrier(element)) addCandidate(element);
    }
  }
  // Remaining budget: ordinary icon carriers in document order (same selector as before, so
  // class-only carriers like `[class*="btn"]` outside an overlay are still covered).
  let scanned = 0;
  for (const root of roots) {
    for (const element of qsa(root, ICON_CARRIERS)) {
      if (scanned >= MAX_ICON_SCAN) break;
      scanned += 1;
      if (isInteractiveCarrier(element)) addCandidate(element);
    }
    if (scanned >= MAX_ICON_SCAN) break;
  }

  const hasLayout = (() => {
    try {
      const bodyRect = doc.body?.getBoundingClientRect?.();
      if (bodyRect && (bodyRect.width > 0 || bodyRect.height > 0)) return true;
      const rootRect = doc.documentElement?.getBoundingClientRect?.();
      return Boolean(rootRect && (rootRect.width > 0 || rootRect.height > 0));
    } catch {
      return false;
    }
  })();
  const viewportWidth = Number(win.innerWidth ?? doc.documentElement?.clientWidth ?? 0);
  const viewportHeight = Number(win.innerHeight ?? doc.documentElement?.clientHeight ?? 0);

  const inOverlay = (element: any): boolean => {
    let node = element;
    while (node !== null && node !== undefined && node.nodeType === 1) {
      try {
        const tag = String(node.tagName ?? '').toLowerCase();
        if (tag === 'dialog') return true;
        const role = attr(node, 'role');
        if (role === 'dialog' || role === 'alertdialog') return true;
        if (attr(node, 'aria-modal') === 'true') return true;
        if (/(?:^|[-_\s])(modal|dialog|overlay|popup|drawer|mask|lightbox)(?:[-_\s]|$)/i.test(classOf(node))) {
          return true;
        }
        const style = getStyle(node);
        if (style !== null && style !== undefined && (style.position === 'fixed' || style.position === 'absolute')) {
          const z = Number.parseInt(String(style.zIndex ?? '0'), 10);
          if (!Number.isNaN(z) && z >= 100) return true;
        }
      } catch {
        // A hostile node simply contributes no cue.
      }
      node =
        node.parentNode !== null && node.parentNode !== undefined && node.parentNode.host !== undefined
          ? node.parentNode.host
          : node.parentElement;
      if (node === doc.body || node === doc.documentElement) break;
    }
    return false;
  };

  const hashPath = (path: string): string => {
    let hash = 5381;
    for (let index = 0; index < path.length; index += 1) {
      hash = ((hash << 5) + hash + path.charCodeAt(index)) >>> 0;
    }
    return hash.toString(36);
  };
  const stablePath = (element: any): string => {
    const segments: string[] = [];
    let node = element;
    while (node !== null && node !== undefined && node.nodeType === 1) {
      const tag = String(node.tagName ?? '').toLowerCase();
      const id = attr(node, 'id');
      let segment = tag;
      if (id !== '') {
        segment += `#${id.replace(/[^A-Za-z0-9_-]/gu, '')}`;
      } else {
        let index = 0;
        let sibling = node.previousElementSibling;
        while (sibling !== null && sibling !== undefined) {
          index += 1;
          sibling = sibling.previousElementSibling;
        }
        segment += `:${index}`;
      }
      segments.unshift(segment);
      const parent = node.parentNode;
      if (parent !== null && parent !== undefined && parent.host !== undefined) {
        segments.unshift('>>>');
        node = parent.host;
      } else {
        node = node.parentElement;
      }
    }
    return segments.join('>');
  };

  const mapRole = (element: any, tag: string, type: string, interactive: boolean): string => {
    const explicit = attr(element, 'role');
    if (explicit !== '') return explicit;
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'input') {
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      return 'textbox';
    }
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'summary') return 'button';
    if (tag === 'label') return 'label';
    return interactive ? 'button' : '';
  };

  /**
   * Accessible-name resolution in accname priority order (Issue #30):
   * aria-labelledby → aria-label → <label> → alt → svg <title> → title → textOf →
   * placeholder / data-testid / value. The returned source is kept so a bare number is
   * distinguishable from a semantic name.
   */
  const accName = (element: any, tag: string, type: string): { name: string; source: AccessibleNameSource } => {
    const fromLabelledBy = (): string => {
      const ids = attr(element, 'aria-labelledby').trim().split(/\s+/u).filter((id) => id !== '').slice(0, 3);
      if (ids.length === 0) return '';
      const parts: string[] = [];
      for (const id of ids) {
        let target: any = null;
        try {
          target = doc.getElementById ? doc.getElementById(id) : null;
        } catch {
          target = null;
        }
        if (target === null || target === undefined) {
          const matches = qsa(doc, `[id="${id.replace(/["\\]/gu, '\\$&')}"]`);
          target = matches[0] ?? null;
        }
        if (target !== null && target !== undefined) {
          const text = textOf(target);
          if (text !== '') parts.push(text);
        }
      }
      return parts.join(' ');
    };
    const fromLabel = (): string => {
      if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') return '';
      const id = attr(element, 'id');
      if (id !== '') {
        for (const label of qsa(doc, 'label[for]')) {
          if (attr(label, 'for') === id) {
            const text = textOf(label);
            if (text !== '') return text;
          }
        }
      }
      let node = element.parentElement;
      let guard = 0;
      while (node !== null && node !== undefined && node.nodeType === 1 && guard < 4) {
        if (String(node.tagName ?? '').toLowerCase() === 'label') {
          const text = textOf(node);
          if (text !== '') return text;
        }
        node = node.parentElement;
        guard += 1;
      }
      return '';
    };
    const fromSvgTitle = (): string => {
      if (tag !== 'svg' && element.ownerSVGElement === null && element.ownerSVGElement === undefined) {
        return '';
      }
      const title = qsa(element, 'title')[0];
      return title === undefined ? '' : textOf(title);
    };
    const valueCandidate =
      tag === 'input' && type === PASSWORD_TYPE ? '' : cleanText(element.value ?? '').replace(/\s+/gu, ' ').trim();
    const candidates: Array<{ text: string; source: AccessibleNameSource }> = [
      { text: fromLabelledBy(), source: 'aria-labelledby' },
      { text: attr(element, 'aria-label'), source: 'aria-label' },
      { text: fromLabel(), source: 'label' },
      { text: attr(element, 'alt'), source: 'alt' },
      { text: fromSvgTitle(), source: 'svg-title' },
      { text: attr(element, 'title'), source: 'title' },
      { text: textOf(element), source: 'text' },
      { text: attr(element, 'placeholder'), source: 'placeholder' },
      { text: attr(element, 'name'), source: 'testid' },
      { text: attr(element, 'data-testid'), source: 'testid' },
      { text: valueCandidate, source: 'value' },
    ];
    for (const candidate of candidates) {
      const cleaned = cleanText(candidate.text).replace(/\s+/gu, ' ').trim();
      if (cleaned !== '') return { name: cleaned.slice(0, 120), source: candidate.source };
    }
    return { name: '', source: 'text' };
  };

  interface Staged {
    el: any;
    order: number;
    tag: string;
    role: string;
    name: string;
    nameSource?: AccessibleNameSource;
    ariaLabel?: string;
    title?: string;
    inputType?: string;
    value?: string;
    checked?: boolean;
    disabled?: boolean;
    rect: SnapshotRect;
    inViewport: boolean;
    tier: SnapshotTier;
    hash: string;
  }

  const staged: Staged[] = [];
  let order = 0;
  for (const element of pool) {
    try {
      const tag = String(element.tagName ?? '').toLowerCase();
      if (tag === 'input' && String(element.type) === 'hidden') continue;
      const style = getStyle(element);
      if (style !== null && style !== undefined) {
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      }
      let domRect: any;
      try {
        domRect = element.getBoundingClientRect();
      } catch {
        continue;
      }
      if (domRect === null || domRect === undefined) continue;
      const width = Number(domRect.width ?? 0);
      const height = Number(domRect.height ?? 0);
      // happy-dom/jsdom have no layout engine; when the document itself has no layout, keep
      // the element on style/attribute evidence rather than the always-zero box.
      if (hasLayout && (width <= 0 || height <= 0)) continue;
      const rect: SnapshotRect = {
        x: Number(domRect.left ?? domRect.x ?? 0),
        y: Number(domRect.top ?? domRect.y ?? 0),
        width,
        height,
      };
      const inView = hasLayout
        ? rect.x < viewportWidth && rect.y < viewportHeight && rect.x + rect.width > 0 && rect.y + rect.height > 0
        : true;
      const interactive = isInteractiveCarrier(element);
      const type = String(element.type ?? '');
      const role = mapRole(element, tag, type, interactive);
      const resolvedName = accName(element, tag, type);
      const rawAriaLabel = attr(element, 'aria-label').replace(/\s+/gu, ' ').trim().slice(0, 120);
      const rawTitle = attr(element, 'title').replace(/\s+/gu, ' ').trim().slice(0, 120);
      const stagedEntry: Staged = {
        el: element,
        order: order += 1,
        tag,
        role,
        name: resolvedName.name,
        ...(resolvedName.name === '' ? {} : { nameSource: resolvedName.source }),
        ...(rawAriaLabel !== '' && rawAriaLabel !== resolvedName.name ? { ariaLabel: rawAriaLabel } : {}),
        ...(rawTitle !== '' && rawTitle !== resolvedName.name ? { title: rawTitle } : {}),
        rect,
        inViewport: inView,
        tier: inOverlay(element) ? 0 : inView ? 1 : 2,
        hash: hashPath(stablePath(element)),
      };
      if (tag === 'input') stagedEntry.inputType = type;
      if ((tag === 'input' || tag === 'textarea' || tag === 'select') && type !== PASSWORD_TYPE) {
        stagedEntry.value = String(element.value ?? '').slice(0, 120);
      }
      if (type === 'checkbox' || type === 'radio') stagedEntry.checked = Boolean(element.checked);
      if (element.disabled === true) stagedEntry.disabled = true;
      staged.push(stagedEntry);
    } catch {
      // A node that throws on inspection is skipped; it never aborts the snapshot.
    }
  }

  staged.sort((a, b) => a.tier - b.tier || a.order - b.order);
  const cap = Math.max(0, Math.floor(Number(opts.cap) || 0));
  const kept = staged.slice(0, cap);
  const truncated = kept.length < staged.length;

  const elements: RawSnapshotElement[] = [];
  kept.forEach((entry, index) => {
    const ref = `${opts.refPrefix}${entry.hash}-${index + 1}`;
    try {
      entry.el.setAttribute('data-sl-ref', ref);
    } catch {
      // Ignore an immutable node.
    }
    let obscuredBy: string | undefined;
    if (entry.inViewport) {
      try {
        const cx = entry.rect.x + entry.rect.width / 2;
        const cy = entry.rect.y + entry.rect.height / 2;
        let top: any = doc.elementFromPoint ? doc.elementFromPoint(cx, cy) : null;
        if (top !== null && top !== undefined) {
          // Pierce nested open shadow roots to the deepest real hit (Issue #26 P1-6a):
          // elementFromPoint otherwise returns the shadow host, whose text/containment is not
          // the target's.
          let shadowGuard = 0;
          while (
            top !== null &&
            top !== undefined &&
            top.shadowRoot !== null &&
            top.shadowRoot !== undefined &&
            shadowGuard < 20
          ) {
            const inner = top.shadowRoot.elementFromPoint
              ? top.shadowRoot.elementFromPoint(cx, cy)
              : null;
            if (inner === null || inner === undefined || inner === top) break;
            top = inner;
            shadowGuard += 1;
          }
          // Composed-tree containment: a shadow root's host and a slot's assigned node are
          // transparent boundaries, so an ancestor/descendant relationship across a shadow or
          // `<slot>` projection still counts as “the same element”, not an obscurer (P1-6a).
          const composedParent = (node: any): any => {
            if (node === null || node === undefined) return null;
            if (node.assignedSlot) return node.assignedSlot;
            const parent = node.parentNode;
            if (parent === null || parent === undefined) return null;
            if (parent.nodeType === 11 && parent.host) return parent.host;
            return parent;
          };
          const composedContains = (ancestor: any, node: any): boolean => {
            let current = node;
            let guard = 0;
            while (current !== null && current !== undefined && guard < 200) {
              if (current === ancestor) return true;
              current = composedParent(current);
              guard += 1;
            }
            return false;
          };
          const covers = composedContains(entry.el, top) || composedContains(top, entry.el);
          if (!covers) {
            const topStyle = getStyle(top);
            if (topStyle === null || topStyle === undefined || topStyle.pointerEvents !== 'none') {
              const topRole = attr(top, 'role') !== '' ? attr(top, 'role') : String(top.tagName ?? '').toLowerCase();
              const topName = (attr(top, 'aria-label') || attr(top, 'title') || textOf(top)).slice(0, 30);
              obscuredBy = topName !== '' ? `${topRole}「${topName}」` : String(topRole);
            }
          }
        }
      } catch {
        // Best-effort occlusion cue.
      }
    }
    const out: RawSnapshotElement = {
      ref,
      role: entry.role,
      name: entry.name,
      tag: entry.tag,
      rect: entry.rect,
      inViewport: entry.inViewport,
      visible: true,
      clickable: true,
    };
    if (entry.nameSource !== undefined) out.nameSource = entry.nameSource;
    if (entry.ariaLabel !== undefined) out.ariaLabel = entry.ariaLabel;
    if (entry.title !== undefined) out.title = entry.title;
    if (entry.inputType !== undefined) out.inputType = entry.inputType;
    if (entry.value !== undefined) out.value = entry.value;
    if (entry.checked !== undefined) out.checked = entry.checked;
    if (entry.disabled !== undefined) out.disabled = entry.disabled;
    if (obscuredBy !== undefined) out.obscuredBy = obscuredBy;
    elements.push(out);
  });

  const bodyText = cleanText(doc.body?.innerText ?? '').slice(0, 12_000);
  const result: CollectSnapshotResult = {
    url: cleanText(g.location?.href ?? win.location?.href ?? ''),
    title: cleanText(doc.title),
    bodyText,
    elements,
    truncated,
  };
  return result;
}

/**
 * Collect list/card items from the current page (Issue #30, site-agnostic).
 *
 * Self-contained by design so Playwright can serialize it straight into `page.evaluate`
 * for both `browser_snapshot({mode:'structured'})` and `browser_extract({mode:'cards'})`.
 *
 * Grouping prefers explicit semantics (`role=listitem` / `article` / `li` / `role=row` /
 * `role=gridcell`); otherwise it falls back to ≥3 visible sibling elements sharing the same
 * structural signature (tag + role + link/heading presence). It never keys on site class names.
 * Metrics come only from page-provided semantics (aria-label / aria-labelledby / title / alt /
 * svg <title> / <label> / short adjacent text); an unlabeled number is reported honestly as
 * `label: null, labelSource: 'none', paired: false` — never guessed.
 */
export function collectCardsInPage(opts: CollectCardsOptions = {}): RawSnapshotCard[] {
  const g = globalThis as unknown as { document: any };
  const doc = g.document;
  if (doc === null || doc === undefined) return [];
  const win: any = doc.defaultView ?? g;
  const qsa = (root: any, selector: string): any[] => {
    try {
      const found = root.querySelectorAll(selector);
      return found === null || found === undefined ? [] : Array.from(found as ArrayLike<any>);
    } catch {
      return [];
    }
  };
  const cleanText = (value: unknown): string =>
    value === null || value === undefined ? '' : String(value);
  const attr = (element: any, name: string): string => {
    try {
      return element.getAttribute ? cleanText(element.getAttribute(name)) : '';
    } catch {
      return '';
    }
  };
  const getStyle = (element: any): any => {
    try {
      if (typeof win.getComputedStyle === 'function') return win.getComputedStyle(element);
    } catch {
      // Detached node.
    }
    return null;
  };
  const textOf = (element: any): string =>
    cleanText(element.innerText ?? element.textContent).replace(/\s+/gu, ' ').trim();
  /** Own visible text only (SVG <title> is a semantic name, not visible text). */
  const visibleTextOf = (element: any): string =>
    typeof element.innerText === 'string' ? element.innerText.replace(/\s+/gu, ' ').trim() : '';
  const hasLayout = (() => {
    try {
      const bodyRect = doc.body?.getBoundingClientRect?.();
      if (bodyRect && (bodyRect.width > 0 || bodyRect.height > 0)) return true;
      const rootRect = doc.documentElement?.getBoundingClientRect?.();
      return Boolean(rootRect && (rootRect.width > 0 || rootRect.height > 0));
    } catch {
      return false;
    }
  })();
  const isVisible = (element: any): boolean => {
    if (element === null || element === undefined || element.nodeType !== 1) return false;
    try {
      if (element.hidden === true) return false;
      const style = getStyle(element);
      if (style !== null && style !== undefined) {
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
      if (hasLayout) {
        const rect = element.getBoundingClientRect?.();
        if (rect && (Number(rect.width) <= 0 || Number(rect.height) <= 0)) return false;
      }
    } catch {
      // A node that throws on style/layout is skipped.
    }
    return true;
  };
  const root: any =
    typeof opts.rootSelector === 'string' && opts.rootSelector !== ''
      ? (() => {
          try {
            return doc.querySelector(opts.rootSelector);
          } catch {
            return null;
          }
        })()
      : (doc.body ?? doc.documentElement);
  if (root === null || root === undefined) return [];

  const PASSWORD_TYPE = 'password';
  const NUMERIC_RE = /^[\d.,]+\s*(?:[万亿kwKW])?$/u;
  const MAX_METRICS = 6;
  const MAX_METRIC_NODES = 300;

  const accName = (element: any): string => {
    const tag = String(element.tagName ?? '').toLowerCase();
    const type = String(element.type ?? '');
    const fromLabelledBy = (): string => {
      const ids = attr(element, 'aria-labelledby').trim().split(/\s+/u).filter((id) => id !== '').slice(0, 3);
      if (ids.length === 0) return '';
      const parts: string[] = [];
      for (const id of ids) {
        let target: any = null;
        try {
          target = doc.getElementById ? doc.getElementById(id) : null;
        } catch {
          target = null;
        }
        if (target !== null && target !== undefined) {
          const text = textOf(target);
          if (text !== '') parts.push(text);
        }
      }
      return parts.join(' ');
    };
    const fromLabel = (): string => {
      if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') return '';
      const id = attr(element, 'id');
      if (id !== '') {
        for (const label of qsa(doc, 'label[for]')) {
          if (attr(label, 'for') === id) {
            const text = textOf(label);
            if (text !== '') return text;
          }
        }
      }
      let node = element.parentElement;
      let guard = 0;
      while (node !== null && node !== undefined && node.nodeType === 1 && guard < 4) {
        if (String(node.tagName ?? '').toLowerCase() === 'label') {
          const text = textOf(node);
          if (text !== '') return text;
        }
        node = node.parentElement;
        guard += 1;
      }
      return '';
    };
    const fromSvgTitle = (): string => {
      if (tag !== 'svg' && (element.ownerSVGElement === null || element.ownerSVGElement === undefined)) return '';
      const title = qsa(element, 'title')[0];
      return title === undefined ? '' : textOf(title);
    };
    const valueCandidate =
      tag === 'input' && type === PASSWORD_TYPE ? '' : cleanText(element.value ?? '').replace(/\s+/gu, ' ').trim();
    const candidates = [
      fromLabelledBy(),
      attr(element, 'aria-label'),
      fromLabel(),
      attr(element, 'alt'),
      fromSvgTitle(),
      attr(element, 'title'),
      textOf(element),
      attr(element, 'placeholder'),
      attr(element, 'name'),
      attr(element, 'data-testid'),
      valueCandidate,
    ];
    for (const candidate of candidates) {
      const cleaned = cleanText(candidate).replace(/\s+/gu, ' ').trim();
      if (cleaned !== '') return cleaned.slice(0, 120);
    }
    return '';
  };

  /** A page-provided semantic label (never the element's own visible text). */
  const semanticLabel = (
    element: any,
  ): { text: string; source: BrowserSnapshotMetric['labelSource'] } | undefined => {
    const tag = String(element.tagName ?? '').toLowerCase();
    const ids = attr(element, 'aria-labelledby').trim().split(/\s+/u).filter((id) => id !== '').slice(0, 3);
    if (ids.length > 0) {
      const parts: string[] = [];
      for (const id of ids) {
        let target: any = null;
        try {
          target = doc.getElementById ? doc.getElementById(id) : null;
        } catch {
          target = null;
        }
        if (target !== null && target !== undefined) {
          const text = textOf(target);
          if (text !== '') parts.push(text);
        }
      }
      const joined = parts.join(' ').trim();
      if (joined !== '') return { text: joined.slice(0, 40), source: 'aria-labelledby' };
    }
    const ariaLabel = attr(element, 'aria-label').replace(/\s+/gu, ' ').trim();
    if (ariaLabel !== '') return { text: ariaLabel.slice(0, 40), source: 'aria-label' };
    const title = attr(element, 'title').replace(/\s+/gu, ' ').trim();
    if (title !== '') return { text: title.slice(0, 40), source: 'title' };
    const alt = attr(element, 'alt').replace(/\s+/gu, ' ').trim();
    if (alt !== '') return { text: alt.slice(0, 40), source: 'alt' };
    if (tag === 'svg' || (element.ownerSVGElement !== null && element.ownerSVGElement !== undefined)) {
      const svgTitle = qsa(element, 'title')[0];
      if (svgTitle !== undefined) {
        const text = textOf(svgTitle);
        if (text !== '') return { text: text.slice(0, 40), source: 'svg-title' };
      }
    }
    if (tag === 'label') {
      const text = textOf(element);
      if (text !== '') return { text: text.slice(0, 40), source: 'label' };
    }
    return undefined;
  };

  /** First semantic label on an icon-like descendant with no visible text of its own. */
  const descendantIconLabel = (
    element: any,
  ): { text: string; source: BrowserSnapshotMetric['labelSource'] } | undefined => {
    const descendants = qsa(element, 'svg, img, i, [aria-label], [title], [aria-labelledby]');
    let scanned = 0;
    for (const descendant of descendants) {
      if (scanned >= 30) break;
      scanned += 1;
      const label = semanticLabel(descendant);
      if (label === undefined) continue;
      const ownText = visibleTextOf(descendant);
      if (ownText !== '' && !NUMERIC_RE.test(ownText)) continue;
      return label;
    }
    return undefined;
  };

  const ancestorLabel = (
    element: any,
    cardNode: any,
    value: string,
  ): { text: string; source: BrowserSnapshotMetric['labelSource'] } | undefined => {
    let node = element.parentElement;
    let depth = 0;
    while (node !== null && node !== undefined && depth < 2) {
      if (node === cardNode) break;
      const label = semanticLabel(node);
      if (label !== undefined) {
        const ownText = visibleTextOf(node);
        if (ownText === '' || NUMERIC_RE.test(ownText) || ownText.replace(/\s+/gu, '') === value.replace(/\s+/gu, '')) {
          return label;
        }
      }
      node = node.parentElement;
      depth += 1;
    }
    return undefined;
  };

  const siblingLabel = (
    element: any,
  ): { text: string; source: BrowserSnapshotMetric['labelSource'] } | undefined => {
    const parent = element.parentElement;
    if (parent === null || parent === undefined) return undefined;
    const siblings: any[] = Array.from(parent.children ?? []);
    const index = siblings.indexOf(element);
    if (index < 0) return undefined;
    const neighbours = [siblings[index - 1], siblings[index - 2], siblings[index + 1], siblings[index + 2]].filter(
      (entry): entry is any => entry !== undefined && entry !== null,
    );
    for (const sibling of neighbours) {
      const label = semanticLabel(sibling);
      if (label === undefined) continue;
      const ownText = visibleTextOf(sibling);
      if (ownText === '' || NUMERIC_RE.test(ownText)) return label;
    }
    for (const sibling of neighbours) {
      const siblingTag = String(sibling.tagName ?? '').toLowerCase();
      // Never treat a card heading/link/button as a metric label.
      if (
        siblingTag === 'a' ||
        siblingTag === 'button' ||
        siblingTag === 'h1' ||
        siblingTag === 'h2' ||
        siblingTag === 'h3' ||
        siblingTag === 'h4' ||
        siblingTag === 'h5' ||
        siblingTag === 'h6' ||
        attr(sibling, 'role') === 'heading'
      ) {
        continue;
      }
      const text = visibleTextOf(sibling);
      if (text === '' || NUMERIC_RE.test(text) || text.length > 12) continue;
      if (!/[\p{L}\p{N}]/u.test(text)) continue;
      return { text: text.slice(0, 40), source: 'sibling-text' };
    }
    return undefined;
  };

  const extractMetrics = (cardNode: any): BrowserSnapshotMetric[] => {
    const out: BrowserSnapshotMetric[] = [];
    const nodes = [cardNode, ...qsa(cardNode, '*')];
    let scanned = 0;
    for (const element of nodes) {
      if (element === cardNode) continue;
      if (scanned >= MAX_METRIC_NODES) break;
      scanned += 1;
      if (!isVisible(element)) continue;
      const value = textOf(element);
      if (value === '' || value.length > 24 || !NUMERIC_RE.test(value)) continue;
      // Nested duplicate: the outer numeric container already represents this value.
      let ancestor = element.parentElement;
      let depth = 0;
      let nested = false;
      while (ancestor !== null && ancestor !== undefined && ancestor !== cardNode && depth < 2) {
        const ancestorText = textOf(ancestor);
        if (NUMERIC_RE.test(ancestorText) && ancestorText === value) {
          nested = true;
          break;
        }
        ancestor = ancestor.parentElement;
        depth += 1;
      }
      if (nested) continue;
      const label =
        semanticLabel(element) ??
        descendantIconLabel(element) ??
        ancestorLabel(element, cardNode, value) ??
        siblingLabel(element);
      out.push({
        label: label?.text ?? null,
        labelSource: label?.source ?? 'none',
        value,
        paired: label !== undefined,
      });
      if (out.length >= MAX_METRICS) break;
    }
    return out;
  };

  const hashPath = (path: string): string => {
    let hash = 5381;
    for (let index = 0; index < path.length; index += 1) {
      hash = ((hash << 5) + hash + path.charCodeAt(index)) >>> 0;
    }
    return hash.toString(36);
  };
  const stablePath = (element: any): string => {
    const segments: string[] = [];
    let node = element;
    while (node !== null && node !== undefined && node.nodeType === 1) {
      const tag = String(node.tagName ?? '').toLowerCase();
      const id = attr(node, 'id');
      let segment = tag;
      if (id !== '') {
        segment += `#${id.replace(/[^A-Za-z0-9_-]/gu, '')}`;
      } else {
        let index = 0;
        let sibling = node.previousElementSibling;
        while (sibling !== null && sibling !== undefined) {
          index += 1;
          sibling = sibling.previousElementSibling;
        }
        segment += `:${index}`;
      }
      segments.unshift(segment);
      const parent = node.parentNode;
      if (parent !== null && parent !== undefined && parent.host !== undefined) {
        segments.unshift('>>>');
        node = parent.host;
      } else {
        node = node.parentElement;
      }
    }
    return segments.join('>');
  };

  const collectLabels = (cardNode: any): string[] => {
    const labels: string[] = [];
    const seen = new Set<string>();
    for (const element of qsa(cardNode, '*')) {
      if (labels.length >= 12) break;
      const label = semanticLabel(element);
      if (label === undefined) continue;
      const ownText = visibleTextOf(element);
      if (ownText !== '' && !NUMERIC_RE.test(ownText)) continue;
      if (seen.has(label.text)) continue;
      seen.add(label.text);
      labels.push(label.text);
    }
    return labels;
  };

  const build = (nodes: any[], groupBy: 'semantic' | 'repeated'): RawSnapshotCard[] => {
    const cap = Number.isFinite(Number(opts.cap)) && Number(opts.cap) > 0 ? Math.floor(Number(opts.cap)) : 30;
    const seenText = new Set<string>();
    const list: RawSnapshotCard[] = [];
    for (const node of nodes) {
      if (list.length >= cap) break;
      if (!isVisible(node)) continue;
      const rawText = cleanText(node.innerText ?? node.textContent).trim();
      const normalized = rawText.replace(/\s+/gu, ' ').trim();
      if (normalized.length < 8 || normalized.length > 1200) continue;
      if (seenText.has(normalized)) continue;
      seenText.add(normalized);
      const nodeTag = String(node.tagName ?? '').toLowerCase();
      const link =
        nodeTag === 'a' && attr(node, 'href') !== '' ? node : qsa(node, 'a[href]')[0];
      let href: string | undefined;
      if (link !== undefined) {
        const resolvedHref =
          typeof link.href === 'string' && link.href !== '' ? link.href : attr(link, 'href');
        if (resolvedHref !== '') href = resolvedHref.slice(0, 300);
      }
      const heading = qsa(node, 'h1, h2, h3, h4, h5, h6, [role="heading"]')[0];
      let title = heading === undefined ? '' : accName(heading);
      if (title === '') {
        const linkName = link === undefined ? '' : accName(link);
        if (linkName !== '' && !NUMERIC_RE.test(linkName)) title = linkName;
      }
      if (title === '') {
        const lines = rawText
          .split(/\r?\n/u)
          .map((line) => line.replace(/\s+/gu, ' ').trim())
          .filter((line) => line !== '');
        let longest = '';
        for (const line of lines) {
          if (line.length > longest.length) longest = line;
        }
        title = longest;
      }
      title = title.slice(0, 120);
      const card: RawSnapshotCard = { title, text: normalized.slice(0, 300), groupBy };
      if (href !== undefined) card.href = href;
      const metrics = extractMetrics(node);
      if (metrics.length > 0) card.metrics = metrics;
      const labels = collectLabels(node);
      if (labels.length > 0) card.labels = labels;
      const existingRef = attr(node, 'data-sl-ref');
      const refPrefix = typeof opts.refPrefix === 'string' ? opts.refPrefix : '';
      // Only reuse a ref minted for this same snapshot generation; a stale ref from an older
      // generation must never leak into the new card list (Issue #30 review P1-2).
      if (existingRef !== '' && (refPrefix === '' || existingRef.startsWith(refPrefix))) {
        card.ref = existingRef.slice(0, 120);
      } else if (refPrefix !== '') {
        const tag = String(node.tagName ?? '').toLowerCase();
        const role = attr(node, 'role');
        if (tag === 'a' || tag === 'button' || role === 'link' || role === 'button') {
          const minted = `${refPrefix}${hashPath(stablePath(node))}-card`;
          try {
            node.setAttribute('data-sl-ref', minted);
            // Expose the ref only after it is actually locatable in the DOM.
            card.ref = minted;
          } catch {
            // An immutable node cannot be located by ref; leave card.ref absent.
          }
        }
      }
      list.push(card);
    }
    return list;
  };

  let selected: { nodes: any[]; groupBy: 'semantic' | 'repeated'; container: any } | undefined;
  // 1) Explicit semantic grouping.
  for (const selector of ['[role="listitem"]', 'article', 'li', '[role="row"]', '[role="gridcell"]']) {
    const nodes = qsa(root, selector).filter((node) => {
      if (!isVisible(node)) return false;
      const text = textOf(node);
      return text.length >= 8 && text.length <= 1200;
    });
    if (nodes.length >= 3) {
      // Lowest common ancestor of the group is the list container.
      let container = nodes[0]?.parentElement ?? null;
      for (const node of nodes.slice(1)) {
        while (container !== null && container !== undefined && !container.contains(node)) {
          container = container.parentElement;
        }
      }
      selected = { nodes, groupBy: 'semantic', container };
      break;
    }
  }
  // 2) Structural repetition fallback: ≥3 visible siblings with the same signature.
  if (selected === undefined) {
    let best: { nodes: any[]; container: any } | undefined;
    const candidates = qsa(root, '*');
    let scannedParents = 0;
    for (const parent of candidates) {
      if (scannedParents >= 4000) break;
      scannedParents += 1;
      const children: any[] = Array.from(parent.children ?? []).filter((child: any) => {
        if (!isVisible(child)) return false;
        const text = textOf(child);
        return text.length >= 8 && text.length <= 1200;
      });
      if (children.length < 3) continue;
      const groups = new Map<string, any[]>();
      for (const child of children) {
        const tag = String(child.tagName ?? '').toLowerCase();
        const role = attr(child, 'role');
        const hasLink = qsa(child, 'a[href]').length > 0;
        const hasHeading = qsa(child, 'h1, h2, h3, h4, h5, h6, [role="heading"]').length > 0;
        const signature = `${tag}|${role}|${hasLink ? 'L' : ''}|${hasHeading ? 'H' : ''}`;
        const bucket = groups.get(signature);
        if (bucket === undefined) groups.set(signature, [child]);
        else bucket.push(child);
      }
      for (const group of groups.values()) {
        if (group.length < 3) continue;
        if (best === undefined || group.length > best.nodes.length) {
          best = { nodes: group, container: parent };
        }
      }
    }
    if (best !== undefined) {
      selected = { nodes: best.nodes, groupBy: 'repeated', container: best.container };
    }
  }
  if (selected === undefined) return [];
  if (opts.markListRoot === true) {
    for (const old of qsa(doc, '[data-sl-list]')) {
      try {
        old.removeAttribute('data-sl-list');
      } catch {
        // Ignore an immutable node.
      }
    }
    const container = selected.container;
    if (
      container !== null &&
      container !== undefined &&
      container !== doc.body &&
      container !== doc.documentElement
    ) {
      try {
        container.setAttribute('data-sl-list', '1');
      } catch {
        // Ignore an immutable node.
      }
    }
  }
  return build(selected.nodes, selected.groupBy);
}
