// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkflowAgentTriggerSurface } from './WorkflowAgentTriggerSurface.js';

/**
 * DOM-level contracts for the capsule surface, which the source-string tests cannot reach:
 * a portaled capsule must actually land in the dock target, the preview escape must NOT be
 * portaled, the no-target fallback must stay inline, and suppression must render nothing.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ unmount(): void }> = [];

afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

/** A dock slot appended outside the mounted root, like the real section dock is. */
function portalTarget(): HTMLDivElement {
  const target = document.createElement('div');
  target.setAttribute('data-dock-target', '');
  document.body.appendChild(target);
  return target;
}

function wrapperOf(scope: ParentNode): HTMLElement | null {
  return (scope.querySelector('button')?.parentElement as HTMLElement | null) ?? null;
}

describe('WorkflowAgentTriggerSurface', () => {
  it('portals the docked capsule into the dock target without self-positioning', async () => {
    const target = portalTarget();
    const container = await mount(
      <WorkflowAgentTriggerSurface running={false} onOpen={() => {}} portalTarget={target} />,
    );
    // It must land in the dock target, not where the surface component itself is rendered.
    expect(container.querySelector('button')).toBeNull();
    const button = target.querySelector('button');
    expect(button).not.toBeNull();
    expect((button?.textContent ?? '').trim()).toContain('修改工作流');
    // Docked mode is a plain flex child: the dock owns the position, so no absolute anchoring.
    const wrapper = wrapperOf(target);
    expect(wrapper?.className ?? '').toContain('pointer-events-auto');
    expect(wrapper?.className ?? '').not.toContain('absolute');
    expect(wrapper?.className ?? '').not.toContain('top-24');
  });

  it('escapes to the top-right safe area when a diff preview is open, not into the dock', async () => {
    const target = portalTarget();
    const container = await mount(
      <WorkflowAgentTriggerSurface running={false} hasOpenPreview onOpen={() => {}} portalTarget={target} />,
    );
    // Rendered inline (so it anchors to the canvas row above the diff sheet), not portaled.
    expect(target.querySelector('button')).toBeNull();
    const wrapper = wrapperOf(container);
    expect(wrapper?.className ?? '').toContain('top-24');
    expect(wrapper?.className ?? '').toContain('z-[45]');
  });

  it('falls back to an inline capsule before the dock target exists', async () => {
    const container = await mount(
      <WorkflowAgentTriggerSurface running={false} onOpen={() => {}} portalTarget={null} />,
    );
    const wrapper = wrapperOf(container);
    expect(wrapper).not.toBeNull();
    // Legacy inline placement (bottom-centre) so the entry point is never missing.
    expect(wrapper?.className ?? '').toContain('bottom-16');
    expect(wrapper?.className ?? '').toContain('z-30');
  });

  it('renders nothing while suppressed (run-data panel expanded)', async () => {
    const target = portalTarget();
    const container = await mount(
      <WorkflowAgentTriggerSurface running onOpen={() => {}} suppressed portalTarget={target} />,
    );
    expect(container.querySelector('button')).toBeNull();
    expect(target.querySelector('button')).toBeNull();
  });

  it('shows the running state and fires onOpen when clicked', async () => {
    const target = portalTarget();
    const onOpen = vi.fn();
    await mount(<WorkflowAgentTriggerSurface running onOpen={onOpen} portalTarget={target} />);
    const button = target.querySelector('button') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    expect(button?.textContent ?? '').toContain('正在修改工作流');
    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
