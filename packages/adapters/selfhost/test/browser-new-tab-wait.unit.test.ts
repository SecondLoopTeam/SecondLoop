import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright-core';
import { awaitNewTabOpen, NEW_TAB_FALLBACK_MS } from '../src/browser-provider.js';

/**
 * Post-click new-tab wait (Issue #26 popup reporting).
 *
 * The old code spun for a fixed ~700ms after every click to see whether a popup appeared. The
 * waiter is now event-driven: it resolves the moment the browser's `page` event fires and only
 * falls back to a short scan at {@link NEW_TAB_FALLBACK_MS} (150ms) when nothing opened. These
 * tests pin both paths and the 150ms bound, so a click that opens nothing no longer pays 700ms
 * while a click that does open a page still resolves it.
 */

function pageStub(id: string): Page {
  return { __stubId: id } as unknown as Page;
}

interface Harness {
  pages: Map<string, Page>;
  known: Set<string>;
  emit: () => void;
  subscribe: (listener: () => void) => () => void;
  listenerCount: () => number;
}

function harness(): Harness {
  const pages = new Map<string, Page>();
  const known = new Set<string>();
  const listeners = new Set<() => void>();
  return {
    pages,
    known,
    emit: () => {
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listenerCount: () => listeners.size,
  };
}

function scanFor(h: Harness): () => [string, Page] | undefined {
  return () => [...h.pages.entries()].find(([tabId]) => !h.known.has(tabId));
}

describe('awaitNewTabOpen', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('exposes a 150ms fallback (no more fixed 700ms spin)', () => {
    expect(NEW_TAB_FALLBACK_MS).toBe(150);
  });

  it('resolves the tab the moment a popup event fires, before the fallback', async () => {
    const h = harness();
    const promise = awaitNewTabOpen(scanFor(h), h.subscribe, NEW_TAB_FALLBACK_MS);
    const opened = pageStub('new');
    h.pages.set('t9', opened);
    h.emit();
    await expect(promise).resolves.toEqual(['t9', opened]);
    // The listener is unwound once the wait settles.
    expect(h.listenerCount()).toBe(0);
  });

  it('returns a tab that registered synchronously during the click (first scan)', async () => {
    const h = harness();
    const opened = pageStub('sync');
    // A `target="_blank"` popup can be registered before the wait even starts.
    h.pages.set('t1', opened);
    const promise = awaitNewTabOpen(scanFor(h), h.subscribe, NEW_TAB_FALLBACK_MS);
    await expect(promise).resolves.toEqual(['t1', opened]);
    expect(h.listenerCount()).toBe(0);
  });

  it('does not resolve before 150ms, then resolves undefined when nothing opens', async () => {
    vi.useFakeTimers();
    const h = harness();
    const promise = awaitNewTabOpen(scanFor(h), h.subscribe, NEW_TAB_FALLBACK_MS);

    let settled = false;
    void promise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    vi.advanceTimersByTime(NEW_TAB_FALLBACK_MS - 1);
    await Promise.resolve();
    expect(settled).toBe(false);

    vi.advanceTimersByTime(1);
    await expect(promise).resolves.toBeUndefined();
    expect(settled).toBe(true);
    expect(h.listenerCount()).toBe(0);
  });
});
