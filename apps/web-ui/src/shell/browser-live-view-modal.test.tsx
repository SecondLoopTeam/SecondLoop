// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { BrowserLiveViewModal } from './BrowserLiveViewModal.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
const noop = (): void => undefined;

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(
  addressUrl: string,
  deadlineAt: string | null = new Date(Date.now() + 300_000).toISOString(),
): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <BrowserLiveViewModal
        title="请登录目标网站以继续运行"
        stepLabel="抓取抖音竞品"
        accountLabel="抖音账号"
        domain="douyin.com"
        addressUrl={addressUrl}
        guidance="该站点要求登录后继续，请在此完成登录。"
        embedUrl="https://x/embed"
        {...(deadlineAt === null ? {} : { deadlineAt })}
        busy={false}
        error={null}
        savingLabel="我已完成登录，继续运行"
        onRefresh={noop}
        onAbort={noop}
        onSave={noop}
        onCancel={noop}
      />,
    );
  });
  return container;
}

describe('BrowserLiveViewModal long URL layout', () => {
  it('truncates a 200+ character address and shows its full value in the title', async () => {
    const longUrl = `https://www.douyin.com/discover?modal_id=${'7'.repeat(220)}&enter_from=web`;
    expect(longUrl.length).toBeGreaterThan(200);
    const container = await mount(longUrl);
    const address = container.querySelector<HTMLElement>('[data-live-view-address="true"]');
    expect(address).not.toBeNull();
    expect(address?.textContent).toBe(longUrl);
    expect(address?.getAttribute('title')).toBe(longUrl);
    expect(address?.className).toContain('truncate');
    expect(address?.className).toContain('min-w-0');
    expect(address?.parentElement?.className).toContain('min-w-0');
    expect(address?.parentElement?.className).toContain('flex-1');
  });

  it('keeps the blue guidance label complete, non-shrinking and free of English engineering words', async () => {
    const container = await mount(`https://www.douyin.com/${'x'.repeat(240)}`);
    const hint = container.querySelector<HTMLElement>('[data-live-view-hint="true"]');
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toBe('点击或输入即可直接操作此网页，完成扫码或账号密码登录');
    expect(hint?.textContent ?? '').not.toMatch(/[A-Za-z]/u);
    expect(hint?.parentElement?.className).toContain('shrink-0');
  });

  it('keeps the visible copy free of the retired ambiguous phrase', async () => {
    const container = await mount(`https://example.com/${'y'.repeat(220)}`);
    expect(container.textContent ?? '').not.toContain('\u6539\u56fe');
  });
});

describe('Issue #30 human login wait without a backend deadline', () => {
  it('shows a steady waiting badge and never a countdown or timeout overlay', async () => {
    const container = await mount('https://example.com/', null);
    const wait = container.querySelector<HTMLElement>('[data-live-view-wait="true"]');
    expect(wait?.getAttribute('data-live-view-wait-mode')).toBe('steady');
    expect(wait?.textContent).toContain('等待登录中');
    expect(container.textContent ?? '').not.toContain('剩余');
    expect(container.textContent ?? '').not.toContain('等待已超时');
    expect(container.textContent ?? '').not.toContain('等待登录已超时');
  });

  it('keeps the countdown and timeout overlay for an explicit backend deadline', async () => {
    const container = await mount(
      'https://example.com/',
      new Date(Date.now() - 1000).toISOString(),
    );
    expect(
      container.querySelector('[data-live-view-wait="true"]')?.getAttribute('data-live-view-wait-mode'),
    ).toBe('timeout');
    expect(container.textContent).toContain('等待已超时');
    expect(container.textContent).toContain('等待登录已超时');
  });
});
