// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderSettingsView, SettingsResponse } from '@secondloop/core';
import { SettingsDialog } from './SettingsDialog.js';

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

function view(over: Partial<ProviderSettingsView> = {}): ProviderSettingsView {
  return {
    protocol: 'openai',
    baseUrl: '',
    defaultModel: '',
    hasApiKey: false,
    source: 'ui',
    inheritAgent: false,
    advancedParams: {},
    ...over,
  };
}

const settings: SettingsResponse = {
  agent: view({ defaultModel: 'gpt-4.1' }),
  fastText: view(),
  image: view(),
  ready: { agent: true, fastText: false, image: false },
};

async function mount(initialTab?: 'models' | 'accounts') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <SettingsDialog
        settings={settings}
        theme="system"
        onThemeChange={() => undefined}
        onSave={() => undefined}
        onSaveAll={() => undefined}
        onTest={() => undefined}
        testState={{}}
        onClose={() => undefined}
        firstRun={false}
        busy={false}
        error={null}
        browserProfiles={[]}
        onReloadBrowserProfiles={() => undefined}
        {...(initialTab === undefined ? {} : { initialTab })}
      />,
    );
  });
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

function title(container: HTMLElement): string {
  return container.querySelector('#settings-title')?.textContent?.trim() ?? '';
}

describe('SettingsDialog heading follows the active tab', () => {
  it('opens on the models tab under the model-credential heading', async () => {
    const container = await mount();
    expect(title(container)).toBe('模型与生图凭据设置');
    expect(container.textContent).toContain('首次使用只需配置 Agent 模型即可开始');
  });

  it('switches to the accounts heading and drops the model subtitle', async () => {
    const container = await mount();
    await act(async () => {
      buttonByText(container, '网站会话').click();
    });
    expect(title(container)).toBe('网站会话');
    expect(container.textContent).toContain('自动记住已登录的网站');
    // The model-credential subtitle must not sit on top of the accounts tab.
    expect(container.textContent).not.toContain('首次使用只需配置 Agent 模型即可开始');
  });

  it('opens directly on the accounts heading when asked', async () => {
    const container = await mount('accounts');
    expect(title(container)).toBe('网站会话');
  });
});
