// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProxyNodeInput, ProxyNodeView } from '@secondloop/core';
import { ProxyNodeFormModal } from './ProxyNodeFormModal.js';

/**
 * Layout + 防呆 locks for the add/edit proxy dialog (Issue #57 UX R1).
 *
 * These are the two claims the R1 review could only state from a screenshot:
 *  - P1-1 the 主机与端口 pair must not collapse: the host takes the leftover width
 *    (`min-w-0 flex-1`) and the port keeps a fixed, non-shrinking width with no `w-full` to
 *    fight it. happy-dom has no layout engine, so the assertion is on the classes that decide
 *    it — that is what a regression would change.
 *  - P2 a Shadowsocks node can never be submitted without an AEAD method: the field is
 *    pre-filled with `aes-256-gcm` and a cleared box is refused with a Chinese sentence.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

function nodeFixture(over: Partial<ProxyNodeView> = {}): ProxyNodeView {
  return {
    id: 'n1',
    workspaceId: 'w1',
    name: '公司静态出口',
    protocol: 'http',
    host: '118.24.1.82',
    port: 8080,
    hasCredential: true,
    remoteDns: false,
    tags: ['国内静态'],
    enabled: true,
    health: 'healthy',
    lastCheckedAt: '2026-03-01T00:00:00.000Z',
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T00:00:00.000Z',
    ...over,
  };
}

function setValue(
  element: HTMLInputElement | HTMLSelectElement,
  value: string,
): void {
  const proto =
    element instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function mount(props: { mode: 'create' | 'edit'; node?: ProxyNodeView }): Promise<{
  container: HTMLElement;
  onSubmit: ReturnType<typeof vi.fn>;
  onClose: ReturnType<typeof vi.fn>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const onSubmit = vi.fn(async (_request: ProxyNodeInput) => undefined);
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <ProxyNodeFormModal
        mode={props.mode}
        {...(props.node === undefined ? {} : { node: props.node })}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    );
  });
  return { container, onSubmit, onClose };
}

describe('ProxyNodeFormModal — 主机与端口必须可读（R1 P1-1）', () => {
  it('sizes the host by leftover width and keeps the port fixed, in create and edit mode', async () => {
    for (const props of [
      { mode: 'create' as const },
      { mode: 'edit' as const, node: nodeFixture() },
    ]) {
      const { container } = await mount(props);
      const host = container.querySelector<HTMLInputElement>('#proxy-node-host');
      const port = container.querySelector<HTMLInputElement>('#proxy-node-port');
      expect(host).not.toBeNull();
      expect(port).not.toBeNull();
      // The host must be the flexible half…
      expect(host?.className).toContain('min-w-0');
      expect(host?.className).toContain('flex-1');
      // …and must not carry the `w-full` that used to beat every shrink rule.
      expect(host?.className).not.toContain('w-full');
      // The port keeps a fixed width and must not shrink to a colon-width sliver.
      expect(port?.className).toContain('shrink-0');
      expect(port?.className).toContain('w-20');
      expect(port?.className).not.toContain('w-full');
      // The row itself has to allow its children to shrink below their intrinsic width.
      expect(host?.parentElement?.className).toContain('min-w-0');
      expect(host?.parentElement?.className).toContain('flex');
      // …and the pair needs a wider grid column than 名称, or an 11-character host plus a
      // 5-digit port cannot both be read.
      expect(host?.parentElement?.parentElement?.className).toContain('col-span-5');
      await act(async () => {
        container.remove();
      });
    }
  });
});

describe('ProxyNodeFormModal — Shadowsocks 加密方式防呆（R1 P2）', () => {
  it('pre-fills aes-256-gcm and offers the common AEAD methods when Shadowsocks is chosen', async () => {
    const { container } = await mount({ mode: 'create' });
    const protocol = container.querySelector<HTMLSelectElement>('#proxy-node-protocol');
    setValue(protocol!, 'ss');
    const cipher = container.querySelector<HTMLInputElement>('#proxy-node-cipher');
    expect(cipher?.value).toBe('aes-256-gcm');
    const suggestions = Array.from(
      container.querySelectorAll<HTMLOptionElement>('#proxy-node-cipher-options option'),
    ).map((option) => option.value);
    expect(suggestions).toEqual(['aes-256-gcm', 'aes-128-gcm', 'chacha20-ietf-poly1305']);
  });

  it('refuses a Shadowsocks node whose cipher was cleared, with a Chinese sentence inline', async () => {
    const { container, onSubmit } = await mount({ mode: 'create' });
    setValue(container.querySelector('#proxy-node-name')!, '广州 SS 节点');
    setValue(container.querySelector('#proxy-node-host')!, '118.24.1.9');
    setValue(container.querySelector('#proxy-node-port')!, '8388');
    setValue(container.querySelector('#proxy-node-protocol')!, 'ss');
    setValue(container.querySelector('#proxy-node-cipher')!, '');
    await act(async () => {
      container
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Shadowsocks 需填写加密方式',
    );
  });

  it('keeps the create-mode default on submit so an untouched SS node saves with a method', async () => {
    const { container, onSubmit } = await mount({ mode: 'create' });
    setValue(container.querySelector('#proxy-node-name')!, '广州 SS 节点');
    setValue(container.querySelector('#proxy-node-host')!, '118.24.1.9');
    setValue(container.querySelector('#proxy-node-port')!, '8388');
    setValue(container.querySelector('#proxy-node-protocol')!, 'ss');
    await act(async () => {
      container
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const request = onSubmit.mock.calls[0]?.[0] as ProxyNodeInput;
    expect(request.protocol).toBe('ss');
    expect(request.credential?.extra?.['cipher']).toBe('aes-256-gcm');
  });

  it('leaves the cipher empty on edit (blank = keep the stored method) and still saves', async () => {
    const { container, onSubmit } = await mount({
      mode: 'edit',
      node: nodeFixture({ protocol: 'ss', port: 8388 }),
    });
    expect(container.querySelector<HTMLInputElement>('#proxy-node-cipher')?.value).toBe('');
    setValue(container.querySelector('#proxy-node-name')!, '改名后的 SS 节点');
    await act(async () => {
      container
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const request = onSubmit.mock.calls[0]?.[0] as ProxyNodeInput;
    // No credential is sent at all: the stored blob (and its method) must survive the rename.
    expect(request.credential).toBeUndefined();
  });
});
