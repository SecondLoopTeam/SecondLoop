/**
 * Reading `GET /workflows/:graphId/frozen-lists` defensively.
 *
 * The route is shared with the control plane, and the only thing the UI needs from it is
 * "which list artifact already has a frozen list, and under which id". Envelope differences
 * (an array, a `{ frozenLists: [...] }` object, or a node-id keyed record) are all accepted
 * here rather than in the page, so a shape change cannot break a page load: an unreadable
 * body simply yields no badges.
 */

export interface FrozenListEntry {
  /** The artifact node whose produced list was frozen. */
  nodeId: string;
  frozenListId: string;
  itemCount?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(source: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

function readCount(source: Record<string, unknown>): number | undefined {
  for (const key of ['count', 'itemCount', 'items']) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function entryOf(value: unknown, fallbackNodeId?: string): FrozenListEntry | null {
  const source = asRecord(value);
  if (source === null) return null;
  const nodeId =
    readString(source, ['nodeId', 'sourceNodeId', 'artifactNodeId']) ?? fallbackNodeId ?? null;
  const frozenListId = readString(source, ['frozenListId', 'id', 'listId']);
  if (nodeId === null || frozenListId === null) return null;
  const itemCount = readCount(source);
  return { nodeId, frozenListId, ...(itemCount === undefined ? {} : { itemCount }) };
}

/** Every readable frozen list in a response body, in first-seen order and deduped by node. */
export function parseFrozenLists(body: unknown): FrozenListEntry[] {
  if (body === null || body === undefined) return [];
  const entries: FrozenListEntry[] = [];
  const push = (entry: FrozenListEntry | null): void => {
    if (entry === null) return;
    if (entries.some((existing) => existing.nodeId === entry.nodeId)) return;
    entries.push(entry);
  };

  const asList = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) push(entryOf(item));
      return;
    }
    const record = asRecord(value);
    if (record === null) return;
    // `{ "art-node-id": "frozen-list-id" }` or `{ "art-node-id": { frozenListId } }`.
    for (const [nodeId, inner] of Object.entries(record)) {
      push(entryOf(inner, nodeId));
      if (typeof inner === 'string' && inner.trim() !== '') {
        push({ nodeId, frozenListId: inner });
      }
    }
  };

  if (Array.isArray(body)) {
    asList(body);
    return entries;
  }
  const envelope = asRecord(body);
  if (envelope === null) return entries;
  for (const key of ['frozenLists', 'items', 'lists', 'data']) {
    if (!(key in envelope)) continue;
    asList(envelope[key]);
    if (entries.length > 0) break;
  }
  return entries;
}

/** The map the canvas cards read: artifact node id -> frozen list id. */
export function frozenListIdsOf(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of parseFrozenLists(body)) out[entry.nodeId] = entry.frozenListId;
  return out;
}