// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageReviewModal } from './ImageReviewModal.js';
import type { ArtifactEnvelope, ArtifactPreviewResponse } from '@secondloop/core';

/**
 * Issue #168 / R2 P1-6 + P2-4: the album body and the footer download must agree on the
 * currently selected picture, and switching to an equal-length branch must snap back to the
 * first picture of the new branch instead of keeping the previous index.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  vi.restoreAllMocks();
});

const noop = (): void => undefined;

function candidate(
  nodeId: string,
  urls: string[],
  current = false,
  primary?: string,
): { nodeId: string; label: string; artifact: ArtifactEnvelope | null; preview: ArtifactPreviewResponse | null; current: boolean } {
  return {
    nodeId,
    label: nodeId,
    artifact: null,
    preview: {
      artifactId: nodeId,
      media: 'image',
      url: primary ?? urls[0],
      mediaUrls: urls,
    } as unknown as ArtifactPreviewResponse,
    current,
  };
}

function baseProps(cands: ReturnType<typeof candidate>[], activeNodeId: string) {
  return {
    label: '封面',
    candidates: cands,
    activeNodeId,
    manual: false,
    waitingApproval: false,
    onSelect: noop,
    onApprove: noop,
    onReject: noop,
    onReplace: noop,
    onRestore: noop,
    onClose: noop,
    busy: false,
  };
}

function mountImage(props: React.ComponentProps<typeof ImageReviewModal>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<ImageReviewModal {...props} />);
  });
  mounted.push({ root, container });
  return {
    container,
    rerender(next: React.ComponentProps<typeof ImageReviewModal>) {
      act(() => {
        root.render(<ImageReviewModal {...next} />);
      });
    },
  };
}

function buttonsByText(scope: Element | null, text: string): HTMLButtonElement[] {
  if (scope === null) return [];
  return Array.from(scope.querySelectorAll('button')).filter(
    (button) => (button.textContent ?? '').trim() === text,
  ) as HTMLButtonElement[];
}

describe('相册切图后正文下载与底栏下载一致（P1-6）', () => {
  it('首次挂载未切图时两处下载都打开首图 /a1（而非 preview.url=/primary）', () => {
    const openSpy = vi.spyOn(globalThis, 'open').mockImplementation(() => null as never);
    const { container } = mountImage(
      baseProps([candidate('a', ['/a1', '/a2'], true, '/primary')], 'a'),
    );

    const bodyDownload = buttonsByText(container.querySelector('[data-artifact-body="image"]'), '下载');
    expect(bodyDownload.length).toBe(1);
    act(() => {
      bodyDownload[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const footerDownload = buttonsByText(container.querySelector('footer'), '下载');
    expect(footerDownload.length).toBe(1);
    act(() => {
      footerDownload[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(openSpy.mock.calls.map((call) => call[0])).toEqual(['/a1', '/a1']);
  });

  it('切到第 2 张 /a2 后两处下载都指向 /a2', () => {
    const openSpy = vi.spyOn(globalThis, 'open').mockImplementation(() => null as never);
    const { container } = mountImage(baseProps([candidate('a', ['/a1', '/a2'], true)], 'a'));

    act(() => {
      container.querySelector('[aria-label="查看第 2 张"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const bodyDownload = buttonsByText(container.querySelector('[data-artifact-body="image"]'), '下载');
    expect(bodyDownload.length).toBe(1);
    act(() => {
      bodyDownload[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const footerDownload = buttonsByText(container.querySelector('footer'), '下载');
    expect(footerDownload.length).toBe(1);
    act(() => {
      footerDownload[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const opened = openSpy.mock.calls.map((call) => call[0]);
    expect(opened).toEqual(['/a2', '/a2']);
  });
});

describe('等长切分支复位到新分支首图（P2-4）', () => {
  it('[\u0027/a1\u0027,\u0027/a2\u0027] → [\u0027/b1\u0027,\u0027/b2\u0027] 复位到 /b1', () => {
    const openSpy = vi.spyOn(globalThis, 'open').mockImplementation(() => null as never);
    const cands = [candidate('a', ['/a1', '/a2'], true), candidate('b', ['/b1', '/b2'])];
    const { container, rerender } = mountImage(baseProps(cands, 'a'));

    // Move the first branch to its second picture.
    act(() => {
      container.querySelector('[aria-label="查看第 2 张"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Switch to the equal-length second branch.
    rerender(baseProps(cands, 'b'));

    const bodyDownload = buttonsByText(container.querySelector('[data-artifact-body="image"]'), '下载');
    act(() => {
      bodyDownload[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(openSpy.mock.calls[0]?.[0]).toBe('/b1');
  });
});
