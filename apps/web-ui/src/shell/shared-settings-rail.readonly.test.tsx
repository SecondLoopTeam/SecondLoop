// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlackboardSnapshot } from '@secondloop/core';
import { SharedSettingsRail } from './SharedSettingsRail.js';

/**
 * Behavioural lock for Issue #52 P1-2: replaying a frozen history snapshot must not let the
 * shared-settings rail write the current draft. Mounts the real rail and drives its controls
 * with real clicks — asserting every write callback stays silent when `readOnly` is on, and
 * that the same click *does* write without it (so the test cannot pass vacuously).
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

function board(over: Partial<BlackboardSnapshot> = {}): BlackboardSnapshot {
  return {
    version: 2,
    contentHash: 'hash',
    entries: { topic: '冷萃咖啡' },
    assetUris: {},
    params: [{ key: 'topic', secret: false }],
    secretRefs: {},
    assets: [],
    ...over,
  } as BlackboardSnapshot;
}

async function mount(readOnly: boolean) {
  const onChange = vi.fn();
  const onUploadAssets = vi.fn();
  const onSaveSecret = vi.fn(async () => undefined);
  const onRenameSecret = vi.fn(async () => undefined);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <SharedSettingsRail
        blackboard={board()}
        readOnly={readOnly}
        onChange={onChange}
        count={1}
        expanded
        onToggle={() => undefined}
        onUploadAssets={onUploadAssets}
        onRevealSecret={async () => ''}
        onSaveSecret={onSaveSecret}
        onRenameSecret={onRenameSecret}
      />,
    );
  });
  return { container, onChange, onUploadAssets, onSaveSecret, onRenameSecret };
}

function byLabel(container: HTMLElement, label: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}

describe('SharedSettingsRail read-only snapshot', () => {
  it('shows a read-only banner and never writes when a parameter is deleted', async () => {
    const { container, onChange } = await mount(true);

    expect(container.querySelector('[data-readonly-banner="true"]')).not.toBeNull();

    const del = byLabel(container, '删除 topic');
    expect(del).not.toBeNull();
    await act(async () => {
      del!.click();
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('never writes when the inline editor is exercised', async () => {
    const { container, onChange, onSaveSecret } = await mount(true);

    const edit = byLabel(container, '编辑 topic');
    expect(edit).not.toBeNull();
    await act(async () => {
      edit!.click();
    });
    // If the disabled fieldset let the click through, a 保存 button would now be present;
    // clicking it must still not write. If it stayed inert, there is nothing to save.
    const save = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '保存',
    );
    if (save !== undefined) {
      await act(async () => {
        save.click();
      });
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(onSaveSecret).not.toHaveBeenCalled();
  });

  it('still writes when not read-only (the guard is the flag, not a broken control)', async () => {
    const { container, onChange } = await mount(false);
    expect(container.querySelector('[data-readonly-banner="true"]')).toBeNull();
    const del = byLabel(container, '删除 topic');
    await act(async () => {
      del!.click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
