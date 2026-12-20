// @vitest-environment happy-dom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeBlackboard, type BlackboardSnapshot } from '@secondloop/core';
import { SharedSettingsRail, withRenamedSecret } from './SharedSettingsRail.js';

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

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function mountStateful(initial: BlackboardSnapshot) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  const calls = {
    rename: [] as Array<[string, string]>,
    save: [] as Array<[string, string, string | undefined]>,
  };
  let current = normalizeBlackboard(initial);

  function Wrapper() {
    const [snapshot, setSnapshot] = useState<BlackboardSnapshot>(initial);
    return (
      <SharedSettingsRail
        blackboard={snapshot}
        onChange={(next) => {
          current = normalizeBlackboard(next);
          setSnapshot(current);
        }}
        count={(snapshot.params?.length ?? 0) + (snapshot.assets?.length ?? 0)}
        expanded
        onToggle={() => undefined}
        onUploadAssets={() => undefined}
        onRevealSecret={async () => ''}
        onSaveSecret={async (key, value, previousKey) => {
          calls.save.push([key, value, previousKey]);
        }}
        onRenameSecret={async (oldKey, newKey) => {
          calls.rename.push([oldKey, newKey]);
          current = withRenamedSecret(current, { oldKey, newKey, vaultId: 'v-new' });
          setSnapshot(current);
        }}
      />
    );
  }

  await act(async () => {
    root.render(<Wrapper />);
  });
  return { container, calls, snapshot: () => current };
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
    // Focus moves to the card so Safari's click-outside still fires its onBlur (P2-4).
    expect(document.activeElement).toBe(card);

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

describe('SharedSettingsRail sensitive rename / delete lifecycle (P1-1)', () => {
  async function openEditor(container: HTMLElement, key: string): Promise<void> {
    const edit = container.querySelector(
      `button[aria-label="编辑 ${key}"]`,
    ) as HTMLButtonElement;
    await act(async () => {
      edit.click();
    });
  }

  async function clickSave(container: HTMLElement): Promise<void> {
    const save = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === '保存',
    ) as HTMLButtonElement;
    await act(async () => {
      save.click();
    });
  }

  it('keeps the vault pointer and metadata when a filled secret is renamed with an empty value', async () => {
    const { container, calls, snapshot } = await mountStateful(
      board({
        params: [{ key: 'apiKey', secret: true, label: '后台密码', description: '登录用' }],
        secretRefs: { apiKey: { vaultId: 'v-old', version: 3, filled: true } },
      }),
    );
    await openEditor(container, 'apiKey');
    const keyInput = container.querySelector('input[aria-label="参数名"]') as HTMLInputElement;
    const valueInput = container.querySelector('input[aria-label="参数值"]') as HTMLInputElement;
    await typeInto(keyInput, 'dbKey');
    expect(valueInput.value).toBe('');
    await clickSave(container);

    expect(calls.rename).toEqual([['apiKey', 'dbKey']]);
    expect(calls.save).toEqual([]);
    const next = snapshot();
    expect(next.secretRefs.apiKey).toBeUndefined();
    expect(next.secretRefs.dbKey).toEqual({ vaultId: 'v-old', version: 3, filled: true });
    expect(next.params).toEqual([
      { key: 'dbKey', secret: true, label: '后台密码', description: '登录用' },
    ]);
    const renamedCard = container.querySelector('[data-rail-key="param:dbKey"]');
    expect(renamedCard?.textContent).toContain('••••••••');
    expect(renamedCard?.textContent).not.toContain('待填写');
  });

  it('writes a new vault value under the renamed key when a new value is typed', async () => {
    const { container, calls } = await mountStateful(
      board({
        params: [{ key: 'apiKey', secret: true, label: '后台密码' }],
        secretRefs: { apiKey: { vaultId: 'v-old', version: 3, filled: true } },
      }),
    );
    await openEditor(container, 'apiKey');
    const keyInput = container.querySelector('input[aria-label="参数名"]') as HTMLInputElement;
    const valueInput = container.querySelector('input[aria-label="参数值"]') as HTMLInputElement;
    await typeInto(keyInput, 'dbKey');
    await typeInto(valueInput, 'new-secret');
    await clickSave(container);

    expect(calls.rename).toEqual([]);
    expect(calls.save).toEqual([['dbKey', 'new-secret', 'apiKey']]);
  });

  it('deletes a filled secret pointer instead of resurrecting it', async () => {
    const { container, snapshot } = await mountStateful(
      board({
        params: [{ key: 'apiKey', secret: true }],
        secretRefs: { apiKey: { vaultId: 'v-old', version: 3, filled: true } },
      }),
    );
    const remove = container.querySelector(
      'button[aria-label="删除 apiKey"]',
    ) as HTMLButtonElement;
    await act(async () => {
      remove.click();
    });
    const next = snapshot();
    expect(next.params).toEqual([]);
    expect(next.secretRefs).toEqual({});
  });
});
