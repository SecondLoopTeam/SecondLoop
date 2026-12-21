// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StorageRetention } from '../api.js';

/**
 * Issue #52 P1-3 (frontend): the storage section must submit the *whole* current policy when a
 * control changes. On the first save the server INSERTs a fresh row and any omitted field
 * falls back to its null/`false` defaults, so a lone `{ autoPruneEnabled: true }` would
 * silently wipe the keep window and flip 「永久保留」 off. These mount the real component
 * against a mocked API and assert the exact payload the first opt-in sends.
 */

const mocks = vi.hoisted(() => ({
  getStorageUsage: vi.fn(),
  getStorageRetention: vi.fn(),
  putStorageRetention: vi.fn(),
  cleanupStorage: vi.fn(),
}));

vi.mock('../api.js', () => ({
  getStorageUsage: mocks.getStorageUsage,
  getStorageRetention: mocks.getStorageRetention,
  putStorageRetention: mocks.putStorageRetention,
  cleanupStorage: mocks.cleanupStorage,
}));

import { StorageSettings } from './StorageSettings.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DEFAULT_POLICY: StorageRetention = {
  keepLastN: 50,
  keepDays: 30,
  permanent: true,
  autoPruneEnabled: false,
  workdirSuccessTtlHours: 24,
  workdirFailTtlHours: 168,
};

const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(React.createElement(StorageSettings));
  });
  // Let the load() promise resolve and re-render the ready state.
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

describe('StorageSettings first auto-prune opt-in', () => {
  it('submits the complete current policy instead of a lone autoPruneEnabled patch', async () => {
    mocks.getStorageUsage.mockResolvedValue({
      artifactsBytes: 0,
      workdirsBytes: 0,
      runCount: 0,
    });
    mocks.getStorageRetention.mockResolvedValue({ ...DEFAULT_POLICY });
    mocks.putStorageRetention.mockImplementation((patch: Partial<StorageRetention>) =>
      Promise.resolve({ ...DEFAULT_POLICY, ...patch }),
    );

    const container = await mount();
    const toggle = container.querySelector<HTMLInputElement>('input[aria-label="启用自动清理"]');
    expect(toggle).not.toBeNull();

    await act(async () => {
      toggle!.click();
    });
    // Flush the awaited PUT.
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.putStorageRetention).toHaveBeenCalledTimes(1);
    expect(mocks.putStorageRetention).toHaveBeenCalledWith({
      keepLastN: 50,
      keepDays: 30,
      permanent: true,
      autoPruneEnabled: true,
      workdirSuccessTtlHours: 24,
      workdirFailTtlHours: 168,
    });
  });
});
