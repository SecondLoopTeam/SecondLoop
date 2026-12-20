// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentVariableMeta } from '@secondloop/core';

/**
 * Zero-leak lock for the secret value eye toggle (Issue #47 UX R1 P1-1).
 *
 * Revealing a secret must mask it again the moment attention leaves its value box: a
 * pointerdown outside it, a search-term edit, or a filter switch. The old component only
 * cleared on window blur / a second eye click, so clicking the search field or flipping
 * 普通→全部 left the plaintext on screen. These tests drive the real component through
 * happy-dom and assert the DOM carries no plaintext afterwards.
 */

const apiMocks = vi.hoisted(() => ({
  listEnvironmentVariables: vi.fn(),
  revealEnvironmentVariable: vi.fn(),
  createEnvironmentVariable: vi.fn(),
  updateEnvironmentVariable: vi.fn(),
  deleteEnvironmentVariable: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return { ...actual, ...apiMocks };
});

import { EnvVariablesTab } from './EnvVariablesTab.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

const SECRET_VALUE = 'super-secret-value';

const secretVariable: EnvironmentVariableMeta = {
  key: 'XHS_API_TOKEN',
  scope: 'workspace',
  kind: 'secret',
  status: 'ready',
  filled: true,
  deliveryMode: 'sandbox_env',
  version: 1,
  updatedAt: '2026-01-01T00:00:00.000Z',
  updatedBy: { type: 'user', actorId: 'u' },
};

async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  apiMocks.listEnvironmentVariables.mockResolvedValue({ variables: [secretVariable] });
  apiMocks.revealEnvironmentVariable.mockResolvedValue({
    key: secretVariable.key,
    value: SECRET_VALUE,
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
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
  roots.push(root);
  await act(async () => {
    root.render(<EnvVariablesTab />);
  });
  await flush();
  return container;
}

function revealButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector('button[data-env-action="reveal"]');
  if (!(button instanceof HTMLButtonElement)) throw new Error('reveal button missing');
  return button;
}

function searchInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector('input[aria-label="按变量名或用途搜索"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('search input missing');
  return input;
}

/** Reveal the secret and assert the DOM now carries the plaintext. */
async function reveal(container: HTMLElement): Promise<void> {
  expect(container.querySelector('[data-env-secret-masked]')).not.toBeNull();
  await act(async () => {
    revealButton(container).click();
  });
  await flush();
  expect(container.querySelector('[data-env-secret-visible]')?.textContent).toBe(SECRET_VALUE);
}

function expectMasked(container: HTMLElement): void {
  expect(container.querySelector('[data-env-secret-visible]')).toBeNull();
  expect(container.querySelector('[data-env-secret-masked]')).not.toBeNull();
  expect(container.textContent).not.toContain(SECRET_VALUE);
}

describe('EnvVariablesTab secret reveal zero-leak', () => {
  it('re-masks the plaintext on a pointerdown outside the value box', async () => {
    const container = await mount();
    await reveal(container);
    await act(async () => {
      searchInput(container).dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    await flush();
    expectMasked(container);
  });

  it('re-masks the plaintext when the search term changes', async () => {
    const container = await mount();
    await reveal(container);
    await act(async () => {
      const input = searchInput(container);
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'xhs');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expectMasked(container);
  });

  it('re-masks the plaintext when the filter pill switches', async () => {
    const container = await mount();
    await reveal(container);
    const sensitivePill = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '敏感',
    );
    if (sensitivePill === undefined) throw new Error('filter pill missing');
    await act(async () => {
      sensitivePill.click();
    });
    await flush();
    expectMasked(container);
  });

  it('keeps the plaintext while the pointer stays inside the value box', async () => {
    const container = await mount();
    await reveal(container);
    const box = container.querySelector('[data-env-secret-revealed="true"]');
    if (box === null) throw new Error('revealed box missing');
    await act(async () => {
      box.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-env-secret-visible]')?.textContent).toBe(SECRET_VALUE);
  });
});
