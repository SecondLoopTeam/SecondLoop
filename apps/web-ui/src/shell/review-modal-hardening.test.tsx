// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageReviewModal } from './ImageReviewModal.js';
import { ReviewSurfaceShell } from './ReviewModalShell.js';
import { JsonContentPanel } from './artifact-review/JsonContentPanel.js';
import {
  REVIEW_MODAL_ESCAPE_SCOPE,
  escapeScopeDepth,
  isTopEscapeScope,
} from './modal-escape-scope.js';

/**
 * Issue #168 / R1 P2.7 + P2.8:
 * - a read-only image review must not let a stray file-input change reach `onReplace`;
 * - pressing Escape inside a JSON cell editor cancels the edit and must NOT close the modal.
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

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  mounted.push({ root, container });
  return container;
}

const noop = (): void => undefined;

describe('ImageReviewModal readOnly 文件输入守卫（P2.7）', () => {
  it('只读时 file input 禁用且 change 不触发 onReplace', () => {
    const onReplace = vi.fn();
    const container = mount(
      <ImageReviewModal
        label="封面"
        activeNodeId="n1"
        manual
        waitingApproval
        hasAiOriginal
        readOnly
        candidates={[
          {
            nodeId: 'n1',
            label: '封面',
            artifact: null,
            preview: { artifactId: 'a1', media: 'image', url: '/storage/one.png', sizeBytes: 1 },
            current: true,
          },
        ]}
        onSelect={noop}
        onApprove={noop}
        onReject={noop}
        onReplace={onReplace}
        onRestore={noop}
        onClose={noop}
        busy={false}
      />,
    );
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.disabled).toBe(true);

    const file = new File(['x'], 'evil.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    act(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onReplace).not.toHaveBeenCalled();
  });
});

describe('单元格编辑按 Esc 取消且不关闭弹窗（P2.8）', () => {
  it('Esc 于行内编辑器只取消编辑，不触发 onRequestClose', () => {
    const onClose = vi.fn();
    const onChange = vi.fn();
    const container = mount(
      <ReviewSurfaceShell icon="data_object" title="结构化" dirty={false} onRequestClose={onClose}>
        <JsonContentPanel value={{ items: [{ a: 1 }] }} onChange={onChange} />
      </ReviewSurfaceShell>,
    );
    // Enter a table cell's inline editor.
    const cellEdit = container.querySelector('[data-json-cell-edit]');
    expect(cellEdit).not.toBeNull();
    act(() => {
      cellEdit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const editor = container.querySelector('[data-scalar-editor] input') as HTMLInputElement | null;
    expect(editor).not.toBeNull();

    act(() => {
      editor?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    // Edit cancelled...
    expect(container.querySelector('[data-scalar-editor]')).toBeNull();
    // ...and the modal stayed open.
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('表格单元格 Esc 两段式（原生 window keydown，P1）', () => {
  it('第一次 Esc 只取消编辑、弹窗仍开；第二次 Esc 才关闭', () => {
    const onClose = vi.fn();
    const onChange = vi.fn();
    const container = mount(
      <ReviewSurfaceShell icon="data_object" title="结构化" dirty={false} onRequestClose={onClose}>
        <JsonContentPanel value={{ items: [{ title: 'hello' }] }} onChange={onChange} />
      </ReviewSurfaceShell>,
    );
    act(() => {
      container
        .querySelector('[data-json-cell-edit]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const editor = container.querySelector('[data-scalar-editor] input') as HTMLInputElement | null;
    expect(editor).not.toBeNull();

    // The inline editor claims a HIGHER escape scope, so the shell is no longer the top scope
    // while editing — even if its native listener fired first it could not close the modal.
    const baseDepth = escapeScopeDepth() - 1; // depth before the editor pushed its scope
    expect(escapeScopeDepth()).toBe(baseDepth + 1);
    expect(isTopEscapeScope(REVIEW_MODAL_ESCAPE_SCOPE)).toBe(false);

    // First Escape: native event on the editor input cancels the edit only.
    act(() => {
      editor?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[data-scalar-editor]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // Editor scope released: the shell owns Escape again.
    expect(escapeScopeDepth()).toBe(baseDepth);
    expect(isTopEscapeScope(REVIEW_MODAL_ESCAPE_SCOPE)).toBe(true);

    // Second Escape: no editor open, so the shell's window listener closes the modal once.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
