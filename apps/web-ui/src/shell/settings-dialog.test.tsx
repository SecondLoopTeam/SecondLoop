// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderSettingsView, SettingsResponse } from '@secondloop/core';
import { SettingsDialog, type SettingsDialogProps } from './SettingsDialog.js';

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

async function mount(
  initialTab?: 'models' | 'accounts',
  settingsOverride: SettingsResponse = settings,
  testState: SettingsDialogProps['testState'] = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <SettingsDialog
        settings={settingsOverride}
        theme="system"
        onThemeChange={() => undefined}
        onSave={() => undefined}
        onSaveAll={() => undefined}
        onTest={() => undefined}
        testState={testState}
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

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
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

describe('SettingsDialog vision badge (Issue #25 Cap1)', () => {
  it('shows 「已开启视觉增强」 when the agent model supports vision', async () => {
    const container = await mount(undefined, {
      ...settings,
      agent: view({ defaultModel: 'gpt-4.1', supportsVision: 'true' }),
    });
    expect(container.textContent).toContain('已开启视觉增强');
  });

  it('shows 「纯文本模式」 with a gentle note when the model is text-only', async () => {
    const container = await mount(undefined, {
      ...settings,
      agent: view({ defaultModel: 'gpt-4.1', supportsVision: 'false' }),
    });
    expect(container.textContent).toContain('纯文本模式');
    expect(container.textContent).toContain('常规网页操作可正常使用');
  });

  it('shows 「识图能力待确认」 when the verdict is unknown', async () => {
    const container = await mount(undefined, {
      ...settings,
      agent: view({ defaultModel: 'gpt-4.1', supportsVision: 'unknown' }),
    });
    expect(container.textContent).toContain('识图能力待确认');
  });

  it.each(['defaultModel', 'baseUrl', 'protocol', 'apiKey'] as const)(
    'hides the old badge once %s is edited (dirty draft -> pending)',
    async (field) => {
      const container = await mount(
        undefined,
        {
          ...settings,
          agent: view({ defaultModel: 'gpt-4.1', supportsVision: 'true' }),
        },
        { agent: { busy: false, ok: true, message: '联通成功', supportsVision: 'true' } },
      );
      expect(container.textContent).toContain('已开启视觉增强');

      const agentSection = container.querySelector('section');
      if (agentSection === null) throw new Error('agent section not found');
      await act(async () => {
        if (field === 'protocol') {
          const select = agentSection.querySelector('select');
          if (select === null) throw new Error('protocol select not found');
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLSelectElement.prototype,
            'value',
          )?.set;
          setter?.call(select, 'anthropic');
          select.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (field === 'apiKey') {
          const input = agentSection.querySelector('input[type="password"]');
          if (!(input instanceof HTMLInputElement)) throw new Error('apiKey input not found');
          setInputValue(input, 'sk-new-key');
        } else {
          const inputs = agentSection.querySelectorAll('input[type="text"]');
          const input = inputs[field === 'defaultModel' ? 0 : 1];
          if (!(input instanceof HTMLInputElement)) throw new Error(`${field} input not found`);
          setInputValue(input, 'edited-value');
        }
      });

      expect(container.textContent).not.toContain('已开启视觉增强');
      expect(container.textContent).toContain('识图能力待确认');
    },
  );
});

describe('SettingsDialog advanced reasoning options (Issue #78)', () => {
  it('offers all seven concrete tiers with shared Chinese labels', async () => {
    const container = await mount();
    const agentSection = container.querySelector('section');
    if (agentSection === null) throw new Error('agent section not found');
    const advanced = Array.from(agentSection.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('高级参数'),
    );
    if (advanced === undefined) throw new Error('advanced toggle not found');
    await act(async () => {
      advanced.click();
    });
    const selects = Array.from(agentSection.querySelectorAll('select'));
    const reasoningSelect = selects[selects.length - 1] as HTMLSelectElement | undefined;
    if (reasoningSelect === undefined) throw new Error('reasoning select not found');
    const options = Array.from(reasoningSelect.querySelectorAll('option')).map((option) => [
      option.value,
      option.textContent,
    ]);
    expect(options).toEqual([
      ['', '模型默认'],
      ['none', '关闭'],
      ['minimal', '极低'],
      ['low', '低'],
      ['medium', '中'],
      ['high', '高'],
      ['xhigh', '超高'],
      ['max', '极限'],
    ]);
  });

  it('shows shared Chinese labels for a legacy off value and lets the operator pick max', async () => {
    const container = await mount(undefined, {
      ...settings,
      agent: view({
        defaultModel: 'gpt-4.1',
        advancedParams: { reasoningEffort: 'off' as never },
      }),
    });
    expect(container.textContent).toContain('推理强度：关闭');

    const agentSection = container.querySelector('section');
    if (agentSection === null) throw new Error('agent section not found');
    const advanced = Array.from(agentSection.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('高级参数'),
    );
    if (advanced === undefined) throw new Error('advanced toggle not found');
    await act(async () => {
      advanced.click();
    });
    const selects = Array.from(agentSection.querySelectorAll('select'));
    const reasoningSelect = selects[selects.length - 1] as HTMLSelectElement | undefined;
    if (reasoningSelect === undefined) throw new Error('reasoning select not found');
    expect(reasoningSelect.value).toBe('none');

    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(reasoningSelect, 'max');
      reasoningSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('推理强度：极限');
  });
});
