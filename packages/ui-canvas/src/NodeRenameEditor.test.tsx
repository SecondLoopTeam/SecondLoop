// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeRenameEditor } from './NodeRenameEditor.js';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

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

function setValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function key(input: HTMLInputElement, name: string): void {
  act(() => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  });
}

function editor(over: {
  onCommit?: () => void;
  onCancel?: () => void;
} = {}): React.ReactElement {
  return React.createElement(NodeRenameEditor, {
    nodeId: 'n1',
    initialLabel: '原始名称',
    anchor: { x: 30, y: 30 },
    onCommit: over.onCommit ?? (() => undefined),
    onCancel: over.onCancel ?? (() => undefined),
  });
}

describe('NodeRenameEditor', () => {
  it('pre-fills the current label', async () => {
    const container = await mount(editor());
    const input = container.querySelector('input');
    if (input === null) throw new Error('input missing');
    expect(input.value).toBe('原始名称');
  });

  it('commits a trimmed, non-empty label on Enter', async () => {
    const onCommit = vi.fn();
    const container = await mount(editor({ onCommit }));
    const input = container.querySelector('input');
    if (input === null) throw new Error('input missing');
    setValue(input, '  新名称  ');
    key(input, 'Enter');
    expect(onCommit).toHaveBeenCalledWith('新名称');
  });

  it('does not commit an empty (or whitespace) label', async () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const container = await mount(editor({ onCommit, onCancel }));
    const input = container.querySelector('input');
    if (input === null) throw new Error('input missing');
    setValue(input, '   ');
    key(input, 'Enter');
    expect(onCommit).not.toHaveBeenCalled();
    // The editor stays open so the operator can type a real name.
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('cancels on Escape without committing', async () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const container = await mount(editor({ onCommit, onCancel }));
    const input = container.querySelector('input');
    if (input === null) throw new Error('input missing');
    setValue(input, '新名称');
    key(input, 'Escape');
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('refuses Enter while an IME composition is active', async () => {
    const onCommit = vi.fn();
    const container = await mount(editor({ onCommit }));
    const input = container.querySelector('input');
    if (input === null) throw new Error('input missing');
    setValue(input, '半成品');
    await act(async () => {
      // The candidate list's confirm Enter arrives mid-composition; it must not commit the
      // half-typed name.
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }),
      );
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('refuses the legacy keyCode 229 Enter from an IME', async () => {
    const onCommit = vi.fn();
    const container = await mount(editor({ onCommit }));
    const input = container.querySelector('input');
    if (input === null) throw new Error('input missing');
    setValue(input, '半成品');
    const composing = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    // Browsers that predate `isComposing` report 229 for a composition Enter.
    Object.defineProperty(composing, 'keyCode', { value: 229 });
    await act(async () => {
      input.dispatchEvent(composing);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });
});
