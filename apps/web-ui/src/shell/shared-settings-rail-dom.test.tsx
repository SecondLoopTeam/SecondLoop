// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlackboardSnapshot } from '@secondloop/core';
import { SharedSettingsRail } from './SharedSettingsRail.js';

/**
 * The interactive bits of the shared-settings rail that a static-markup test cannot reach
 * (Issue #33 P1-1): an unfilled sensitive row must read 「待填写」 with 「显示」 disabled, a
 * revealed value must re-hide the moment focus leaves its card, and the new-value box must
 * mask its input once the operator flags the parameter sensitive.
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

function board(overrides: Partial<BlackboardSnapshot> = {}): BlackboardSnapshot {
  return {
    version: 2,
    contentHash: 'hash',
    entries: {},
    assetUris: {},
    params: [],
    secretRefs: {},
    assets: [],
    ...overrides,
  };
}

async function mount(
  snapshot: BlackboardSnapshot,
  onRevealSecret: (key: string) => Promise<string> = async () => '',
): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <SharedSettingsRail
        blackboard={snapshot}
        onChange={() => undefined}
        count={(snapshot.params?.length ?? 0) + (snapshot.assets?.length ?? 0)}
        expanded
        onToggle={() => undefined}
        onUploadAssets={() => undefined}
        onRevealSecret={onRevealSecret}
        onSaveSecret={async () => undefined}
      />,
    );
  });
  return container;
}

describe('SharedSettingsRail sensitive interactions (P1-1)', () => {
  it('shows 待填写 for an unfilled sensitive param and disables its 显示 button', async () => {
    const container = await mount(
      board({
        params: [{ key: 'apiKey', secret: true }],
        secretRefs: { apiKey: { vaultId: 'v', version: 0, filled: false } },
      }),
    );
    const card = container.querySelector('[data-rail-key="param:apiKey"]');
    expect(card?.textContent).toContain('待填写');
    const reveal = card?.querySelector('button[aria-label^="显示"]') as HTMLButtonElement | null;
    expect(reveal).not.toBeNull();
    expect(reveal?.disabled).toBe(true);
  });

  it('clears a revealed value when focus leaves the card (blur auto re-hide)', async () => {
    const container = await mount(
      board({
        params: [{ key: 'apiKey', secret: true }],
        secretRefs: { apiKey: { vaultId: 'v', version: 2, filled: true } },
      }),
      async () => 'top-secret',
    );
    const card = container.querySelector('[data-rail-key="param:apiKey"]') as HTMLElement;
    const reveal = card.querySelector('button[aria-label^="显示"]') as HTMLButtonElement;
    await act(async () => {
      reveal.click();
      await Promise.resolve();
    });
    expect(card.textContent).toContain('top-secret');

    await act(async () => {
      card.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }),
      );
    });
    expect(card.textContent).not.toContain('top-secret');
    expect(card.textContent).toContain('••••••••');
  });

  it('masks the new-value input once the new parameter is flagged sensitive', async () => {
    const container = await mount(board());
    const valueInput = container.querySelector('input[aria-label="新参数值"]') as HTMLInputElement;
    expect(valueInput.type).toBe('text');

    const checkbox = container.querySelector(
      'form input[type="checkbox"]',
    ) as HTMLInputElement;
    await act(async () => {
      checkbox.click();
    });
    expect(valueInput.type).toBe('password');
  });
});
