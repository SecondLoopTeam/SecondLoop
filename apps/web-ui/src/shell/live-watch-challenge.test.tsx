// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveWatchOverlay, type LiveWatchClient } from './LiveWatchOverlay.js';
import { CHALLENGE_TAKEOVER } from './live-watch-helpers.js';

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

function fakeClient(over: Partial<LiveWatchClient> = {}): LiveWatchClient {
  return {
    issueTicket: vi.fn(async (sessionId: string) => ({
      sessionId,
      embedUrl: 'https://x/embed',
    })),
    requestTakeover: vi.fn(async (sessionId: string) => ({ status: 'paused' as const, sessionId })),
    decideTakeover: vi.fn(async () => ({ ok: true, resolved: true })),
    trustNow: vi.fn(async () => ({ ok: true, resolved: true, trustSaved: true })),
    challengeOnce: vi.fn(async () => ({ ok: true, resolved: true })),
    challengeStop: vi.fn(async () => ({ ok: true, resolved: true })),
    ...over,
  };
}

async function mount(
  client: LiveWatchClient = fakeClient(),
  overrides: Partial<Parameters<typeof LiveWatchOverlay>[0]> = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <LiveWatchOverlay
        sessionId="sess-1"
        stepLabel="抓取抖音创作者主页"
        currentUrl="https://www.douyin.com/user/MS4wLjABAAAA"
        checkpointKind="challenge"
        checkpointId="cp-1"
        client={client}
        onClose={onClose}
        {...overrides}
      />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { container, client, onClose };
}

describe('LiveWatchOverlay — challenge amber takeover bar (Issue #57 M5)', () => {
  it('shows the amber bar copy and both continue buttons, with no countdown', async () => {
    const { container } = await mount();
    const bar = container.querySelector('[data-live-watch-challenge-bar="true"]');
    expect(bar).not.toBeNull();
    // R1 P1-2: the compact window stacks the buttons *under* the sentence, so the copy has to
    // say 「下方」; the full-screen window says 「右侧」 (asserted in the expanded case below).
    expect(bar?.textContent).toContain(
      '请在下方画面直接拖动完成滑块验证，完成后点击下方按钮记住信任态继续运行',
    );
    expect(bar?.textContent).not.toContain('右侧按钮');
    expect(container.querySelector('[data-live-watch-challenge-trust="true"]')?.textContent).toContain(
      CHALLENGE_TAKEOVER.primaryAction,
    );
    expect(container.querySelector('[data-live-watch-challenge-once="true"]')?.textContent).toContain(
      CHALLENGE_TAKEOVER.secondaryAction,
    );
    expect(container.textContent).not.toContain('剩余');
  });

  it('keeps the amber bar stacked at the ~460px Live Watch width (M6 regression)', async () => {
    const { container } = await mount();
    const bar = container.querySelector<HTMLElement>('[data-live-watch-challenge-bar="true"]');
    expect(bar).not.toBeNull();
    // M6: `md:flex-row` keys off the 768px viewport, but the Live Watch window is only ~460px
    // wide on a 1280/1440 desktop, which squeezed the Chinese guidance into a narrow column.
    // By default the guidance must stay on its own row, above the buttons.
    expect(bar?.className).toContain('flex-col');
    expect(bar?.className).not.toContain('md:flex-row');
    // The flow selectors stay stable.
    expect(container.querySelector('[data-live-watch-challenge-trust="true"]')).not.toBeNull();
    expect(container.querySelector('[data-live-watch-challenge-once="true"]')).not.toBeNull();
    // The buttons sit below and are allowed to wrap instead of overflowing.
    const trustButton = container.querySelector<HTMLElement>(
      '[data-live-watch-challenge-trust="true"]',
    );
    expect(trustButton?.parentElement?.className).toContain('flex-wrap');
  });

  it('switches to the side-by-side row only in expanded (wide) mode', async () => {
    const { container } = await mount();
    const expand = container.querySelector<HTMLButtonElement>('[aria-label="放大全屏"]');
    await act(async () => {
      expand?.click();
      await Promise.resolve();
    });
    const bar = container.querySelector<HTMLElement>('[data-live-watch-challenge-bar="true"]');
    expect(bar?.className).toContain('md:flex-row');
    expect(container.querySelector('[data-live-watch-challenge-trust="true"]')).not.toBeNull();
  });

  it('drops the live-action capsule in the compact window so the amber badge keeps its row (R1 P1-2)', async () => {
    const { container } = await mount(fakeClient(), { actionSummary: '打开 https://www.douyin.com' });
    // Compact (default): no capsule at all — it used to be force-shown by the viewport-level
    // `md:inline-flex` inside a ~460px panel and crowded the 需要人工安全验证 badge.
    expect(container.querySelector('[data-live-watch-action="true"]')).toBeNull();
    expect(
      container.querySelector('[data-live-watch-challenge-badge="true"]')?.textContent,
    ).toContain('需要人工安全验证');
    // The URL line still carries the whole address, so nothing is lost by hiding the capsule.
    expect(
      container.querySelector('[data-live-watch-url="true"]')?.getAttribute('title'),
    ).toBe('https://www.douyin.com/user/MS4wLjABAAAA');

    const expand = container.querySelector<HTMLButtonElement>('[aria-label="放大全屏"]');
    await act(async () => {
      expand?.click();
      await Promise.resolve();
    });
    // Expanded: the capsule is back (there is room for it beside the badge).
    expect(container.querySelector('[data-live-watch-action="true"]')?.textContent).toContain(
      '打开 https://www.douyin.com',
    );
    expect(
      container.querySelector('[data-live-watch-challenge-badge="true"]')?.textContent,
    ).toContain('需要人工安全验证');
  });

  it('switches the amber guidance between 下方 and 右侧 with the layout (R1 P1-2)', async () => {
    const { container } = await mount();
    const guidance = () =>
      container.querySelector('[data-live-watch-challenge-guidance="true"]')?.textContent ?? '';
    expect(guidance()).toContain('完成后点击下方按钮记住信任态继续运行');
    expect(guidance()).not.toContain('右侧按钮');

    const expand = container.querySelector<HTMLButtonElement>('[aria-label="放大全屏"]');
    await act(async () => {
      expand?.click();
      await Promise.resolve();
    });
    expect(guidance()).toContain('完成后点击右侧按钮记住信任态继续运行');
    expect(guidance()).not.toContain('下方按钮');
  });

  it('exposes the truncated footer privacy note as a title in the compact window (P2)', async () => {
    const { container } = await mount();
    const note = Array.from(container.querySelectorAll('span.truncate')).find((element) =>
      element.textContent?.includes('选择记住信任态时'),
    );
    expect(note).not.toBeUndefined();
    expect(note?.getAttribute('title')).toBe(CHALLENGE_TAKEOVER.privacyNote);
  });

  it('primary button saves trust via trust-now and closes', async () => {
    const client = fakeClient();
    const { container, onClose } = await mount(client);
    const primary = container.querySelector<HTMLButtonElement>(
      '[data-live-watch-challenge-trust="true"]',
    );
    await act(async () => {
      primary?.click();
      await Promise.resolve();
    });
    expect(client.trustNow).toHaveBeenCalledWith('sess-1', { saveTrust: true, checkpointId: 'cp-1' });
    expect(onClose).toHaveBeenCalled();
  });

  it('secondary button continues this run only via challenge-once and closes', async () => {
    const client = fakeClient();
    const { container, onClose } = await mount(client);
    const secondary = container.querySelector<HTMLButtonElement>(
      '[data-live-watch-challenge-once="true"]',
    );
    await act(async () => {
      secondary?.click();
      await Promise.resolve();
    });
    expect(client.challengeOnce).toHaveBeenCalledWith('sess-1', { checkpointId: 'cp-1' });
    expect(client.trustNow).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('issues an INTERACTIVE ticket (readOnly:false) for a challenge so the slider can be dragged (P0-2)', async () => {
    const client = fakeClient();
    await mount(client);
    // R3 P0-2: the initial effect must not request a read-only ticket for a challenge, or the
    // server mounts the read-only hub and the operator cannot drag the slider.
    expect(client.issueTicket).toHaveBeenCalledWith('sess-1', false);
    expect(client.issueTicket).not.toHaveBeenCalledWith('sess-1', true);
  });

  it('offers the 重新连接 fallback when the embed frame reports a disconnect (Issue §3 P2-6)', async () => {
    const { container } = await mount();
    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    const win = { postMessage: vi.fn() };
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => win });
    const event = new MessageEvent('message', {
      data: { type: 'secondloop-live-view', status: 'disconnected' },
      origin: window.location.origin,
    });
    Object.defineProperty(event, 'source', { configurable: true, value: win });
    await act(async () => {
      window.dispatchEvent(event);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const reconnect = container.querySelector('[data-live-watch-reconnect="true"]');
    expect(reconnect).not.toBeNull();
    expect(reconnect?.textContent).toContain('重新连接');
    // A disconnect is not a step end: the frame stays mounted and the ended panel is absent.
    expect(container.querySelector('[data-live-watch-ended-panel="true"]')).toBeNull();
  });
});
