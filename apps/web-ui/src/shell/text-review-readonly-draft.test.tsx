// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextReviewModal } from './TextReviewModal.js';
import { clearLocalDraft, loadLocalDraft, saveLocalDraft } from '../local-draft.js';

/**
 * Issue #168 / R1 P1.2: a read-only text review is a pure viewer. It must never read, restore
 * or auto-save a local draft — otherwise an archived/manual artifact could silently show (and
 * re-persist) a stale unpublished edit instead of the server body.
 */

vi.mock('../local-draft.js', () => ({
  loadLocalDraft: vi.fn(async () => 'STALE LOCAL EDIT'),
  saveLocalDraft: vi.fn(async () => undefined),
  clearLocalDraft: vi.fn(async () => undefined),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  vi.clearAllMocks();
});

function mount(over: Partial<React.ComponentProps<typeof TextReviewModal>> = {}) {
  const handlers = {
    onChange: vi.fn(),
    onApprove: vi.fn(),
    onReject: vi.fn(),
    onSaveOnly: vi.fn(),
    onRestore: vi.fn(),
    onClose: vi.fn(),
  };
  const props: React.ComponentProps<typeof TextReviewModal> = {
    label: '文案',
    text: 'SERVER BODY',
    manual: true,
    waitingApproval: true,
    upstream: [],
    sharedSettings: [],
    hasAiOriginal: true,
    draftKey: 'draft-key',
    busy: false,
    onChange: handlers.onChange,
    onApprove: handlers.onApprove,
    onReject: handlers.onReject,
    onSaveOnly: handlers.onSaveOnly,
    onRestore: handlers.onRestore,
    onClose: handlers.onClose,
    ...over,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<TextReviewModal {...props} />);
  });
  mounted.push({ root, container });
  return { container, handlers };
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => (button.textContent ?? '').trim() === text,
  );
}

describe('TextReviewModal readOnly 不读写本地草稿（P1.2）', () => {
  it('readOnly + manual + draftKey 时展示服务端正文，不恢复草稿横幅，不读写本地草稿', () => {
    const { container } = mount({ readOnly: true });
    // Renders the server body, not the mocked stale local draft.
    expect(container.textContent).toContain('SERVER BODY');
    expect(container.textContent).not.toContain('STALE LOCAL EDIT');
    // No restore affordances.
    expect(container.querySelector('[data-draft-restored="true"]')).toBeNull();
    expect(buttonByText(container, '丢弃草稿')).toBeUndefined();
    expect(buttonByText(container, '恢复 AI 原稿')).toBeUndefined();
    // Draft storage is never touched in read-only.
    expect(loadLocalDraft).not.toHaveBeenCalled();
    expect(saveLocalDraft).not.toHaveBeenCalled();
    expect(clearLocalDraft).not.toHaveBeenCalled();
  });

  it('可编辑态仍会读取本地草稿（回归对照）', async () => {
    const { container } = mount({ readOnly: false });
    // Flush the load promise.
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadLocalDraft).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('STALE LOCAL EDIT');
    expect(container.querySelector('[data-draft-restored="true"]')).not.toBeNull();
  });
});
