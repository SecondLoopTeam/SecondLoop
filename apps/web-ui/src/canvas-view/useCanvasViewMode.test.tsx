// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useCanvasViewMode } from './useCanvasViewMode.js';

/**
 * DOM-level checks for the view-mode router (Issue #122). The pure `url.ts` tests cover the
 * parsing; this pins that the hook actually drives `history.pushState` for navigation,
 * `replaceState` for corrections, and follows `popstate`.
 */

let container: HTMLDivElement;
let root: Root;

function Harness(): React.ReactElement {
  const vm = useCanvasViewMode();
  return (
    <div>
      <span data-mode>{vm.mode}</span>
      <span data-run>{vm.location.runId ?? ''}</span>
      <span data-graph>{vm.location.graphId ?? ''}</span>
      <button data-enter onClick={() => vm.enterHistory('g1', 'r1')}>
        enter
      </button>
      <button data-back onClick={() => vm.returnToDraft('g1')}>
        back
      </button>
      <button data-fallback onClick={() => vm.replaceInvalidRunFallback('g1')}>
        fallback
      </button>
    </div>
  );
}

function text(selector: string): string {
  return container.querySelector(selector)?.textContent ?? '';
}

async function click(selector: string): Promise<void> {
  const el = container.querySelector<HTMLButtonElement>(selector);
  if (el === null) throw new Error(`missing ${selector}`);
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(async () => {
  window.history.replaceState(null, '', '/?graph=g1');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Harness />);
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  window.history.replaceState(null, '', '/');
});

describe('useCanvasViewMode', () => {
  it('starts in draft mode from the workbench URL', () => {
    expect(text('[data-mode]')).toBe('draft');
    expect(text('[data-run]')).toBe('');
  });

  it('pushState into history and back into the draft', async () => {
    const before = window.history.length;
    await click('[data-enter]');
    expect(text('[data-mode]')).toBe('history');
    expect(text('[data-run]')).toBe('r1');
    expect(new URLSearchParams(window.location.search).get('run')).toBe('r1');
    expect(window.history.length).toBe(before + 1);

    await click('[data-back]');
    expect(text('[data-mode]')).toBe('draft');
    expect(text('[data-run]')).toBe('');
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
  });

  it('follows a popstate by re-reading the location', async () => {
    await act(async () => {
      window.history.replaceState(null, '', '/?graph=g1&run=r9');
      window.dispatchEvent(new window.PopStateEvent('popstate'));
    });
    expect(text('[data-mode]')).toBe('history');
    expect(text('[data-run]')).toBe('r9');
  });

  it('corrects a bad run with replaceState (no new history entry)', async () => {
    await click('[data-enter]');
    const before = window.history.length;
    await click('[data-fallback]');
    expect(text('[data-mode]')).toBe('draft');
    expect(window.history.length).toBe(before);
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
  });
});
