// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZoomCluster } from './CanvasFloating.js';

const mounted: Array<() => void> = [];

afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  mounted.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return container;
}

function button(container: HTMLDivElement, label: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (found === null) throw new Error(`no button labelled ${label}`);
  return found;
}

const base = {
  zoomPercent: 83,
  onZoomIn: () => undefined,
  onZoomOut: () => undefined,
  onFitView: () => undefined,
  onTidy: () => undefined,
};

describe('ZoomCluster', () => {
  it('shows the reported zoom percentage', async () => {
    const container = await mount(<ZoomCluster {...base} zoomPercent={83} />);
    expect(container.textContent).toContain('83%');
  });

  it('calls the zoom handlers while both directions have room', async () => {
    const onZoomIn = vi.fn();
    const onZoomOut = vi.fn();
    const container = await mount(
      <ZoomCluster {...base} onZoomIn={onZoomIn} onZoomOut={onZoomOut} />,
    );
    act(() => button(container, '放大').click());
    act(() => button(container, '缩小').click());
    expect(onZoomIn).toHaveBeenCalledTimes(1);
    expect(onZoomOut).toHaveBeenCalledTimes(1);
  });

  it('disables and blocks zoom-out at the canvas minimum', async () => {
    const onZoomOut = vi.fn();
    const container = await mount(
      <ZoomCluster {...base} onZoomOut={onZoomOut} zoomOutDisabled />,
    );
    const out = button(container, '缩小');
    expect(out.disabled).toBe(true);
    act(() => out.click());
    expect(onZoomOut).not.toHaveBeenCalled();
    expect(button(container, '放大').disabled).toBe(false);
  });

  it('disables and blocks zoom-in at the canvas maximum', async () => {
    const onZoomIn = vi.fn();
    const container = await mount(
      <ZoomCluster {...base} onZoomIn={onZoomIn} zoomInDisabled />,
    );
    const inButton = button(container, '放大');
    expect(inButton.disabled).toBe(true);
    act(() => inButton.click());
    expect(onZoomIn).not.toHaveBeenCalled();
    expect(button(container, '缩小').disabled).toBe(false);
  });
});
