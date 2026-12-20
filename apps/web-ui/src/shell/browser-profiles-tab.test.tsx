// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserProfileSummary } from '@secondloop/core';

const apiMocks = vi.hoisted(() => ({
  startBrowserLoginSession: vi.fn(),
  issueBrowserLiveViewTicket: vi.fn(),
  completeBrowserLogin: vi.fn(),
  releaseBrowserSession: vi.fn(),
  createBrowserProfile: vi.fn(),
  updateBrowserProfile: vi.fn(),
  deleteBrowserProfile: vi.fn(),
  revokeBrowserProfile: vi.fn(),
  listLocalAccessGrants: vi.fn(),
  deleteLocalAccessGrant: vi.fn(),
}));

vi.mock('../api.js', () => ({ ...apiMocks }));

import { BrowserProfilesTab, suggestAllowedDomains } from './BrowserProfilesTab.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

async function flush(times = 14): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  for (const mock of Object.values(apiMocks)) mock.mockReset();
  apiMocks.releaseBrowserSession.mockResolvedValue(undefined);
  apiMocks.deleteBrowserProfile.mockResolvedValue(undefined);
  apiMocks.revokeBrowserProfile.mockResolvedValue({ ok: true });
  apiMocks.listLocalAccessGrants.mockResolvedValue({ grants: [] });
  apiMocks.deleteLocalAccessGrant.mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function profile(over: Partial<BrowserProfileSummary> = {}): BrowserProfileSummary {
  return {
    id: 'p1',
    workspaceId: 'ws',
    ownerActorId: 'owner',
    profileKey: 'xhs',
    displayName: '小红书账号',
    startUrl: 'https://www.xiaohongshu.com/',
    allowedDomains: ['xiaohongshu.com'],
    status: 'pending_login',
    stateVersion: 1,
    updatedAt: '2024-01-01T00:00:00Z',
    ...over,
  };
}

function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

function session(over: { sessionId?: string; embedUrl?: string; expiresAt?: string } = {}) {
  return {
    sessionId: over.sessionId ?? 'sess-1',
    embedUrl: over.embedUrl ?? '/api/browser/sessions/sess-1/live-view?ticket=t1',
    // A settings-page login session omits `expiresAt` (Issue #30 removed the human-login
    // timeout); only a legacy backend supplies it, and tests opt in explicitly.
    ...(over.expiresAt === undefined ? {} : { expiresAt: over.expiresAt }),
  };
}

function countdownSeconds(container: HTMLElement): number | null {
  const match = container.textContent?.match(/剩余 (\d{2}):(\d{2})/u);
  if (match === null || match === undefined) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

async function mount(focusProfileKey?: string, profiles: BrowserProfileSummary[] = [profile()]) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  const onReload = vi.fn().mockResolvedValue(undefined);
  const render = (nextProfiles: BrowserProfileSummary[], focus?: string) => {
    root.render(
      <BrowserProfilesTab
        profiles={nextProfiles}
        onReload={onReload}
        {...(focus === undefined ? {} : { focusProfileKey: focus })}
      />,
    );
  };
  await act(async () => {
    render(profiles, focusProfileKey);
  });
  await flush();
  return { container, root, onReload, render };
}

describe('suggestAllowedDomains', () => {
  it('derives the bare main domain and its wildcard, stripping www', () => {
    expect(suggestAllowedDomains('https://www.douyin.com/')).toEqual(['douyin.com', '*.douyin.com']);
    expect(suggestAllowedDomains('https://github.com/login')).toEqual(['github.com', '*.github.com']);
    expect(suggestAllowedDomains('douyin.com')).toEqual(['douyin.com', '*.douyin.com']);
  });

  it('returns nothing for an empty or unusable URL', () => {
    expect(suggestAllowedDomains('')).toEqual([]);
    expect(suggestAllowedDomains('not a url')).toEqual([]);
  });
});

describe('new-account form domain prefill', () => {
  it('prefills the allowlist from the login URL until the operator edits it', async () => {
    const { container } = await mount(undefined, []);
    const url = container.querySelector<HTMLInputElement>('input[placeholder="https://github.com/login"]')!;
    const domains = container.querySelector<HTMLTextAreaElement>('textarea')!;

    await act(async () => {
      setValue(url, 'https://www.douyin.com/');
    });
    expect(domains.value).toBe('douyin.com\n*.douyin.com');

    // The operator takes over the allowlist; a later URL change must not overwrite it.
    await act(async () => {
      setValue(domains, 'foo.com');
    });
    await act(async () => {
      setValue(url, 'https://www.example.com/');
    });
    expect(domains.value).toBe('foo.com');
  });
});

describe('pre-login Live View (prelogin mode)', () => {
  it('hides 放弃等待 and keeps refresh / close / save', async () => {
    apiMocks.startBrowserLoginSession.mockResolvedValue(session());
    const { container } = await mount();

    await act(async () => {
      buttonByText(container, '重新登录').click();
    });
    await flush();

    const labels = Array.from(container.querySelectorAll('button')).map((button) =>
      button.textContent?.trim(),
    );
    expect(labels).not.toContain('放弃等待');
    expect(labels).toContain('刷新重连');
    expect(labels).toContain('保存登录态');
  });

  it('enters the modal without expiresAt and never sticks on the preparing overlay', async () => {
    // The real backend returns only { sessionId, embedUrl } for a settings-page login session.
    apiMocks.startBrowserLoginSession.mockResolvedValue(session());
    const { container } = await mount();

    await act(async () => {
      buttonByText(container, '重新登录').click();
    });
    await flush();

    // No forever-loading overlay: the modal is rendered and the iframe is live.
    expect(container.textContent).not.toContain('正在拉起登录窗口…');
    expect(container.querySelector('iframe')).not.toBeNull();
    // No deadline means a steady wait: no countdown and no timeout overlay.
    expect(countdownSeconds(container)).toBeNull();
    expect(container.textContent).not.toContain('等待已超时');
    expect(container.textContent).toContain('等待登录中');
  });

  it('keeps a legacy expiresAt countdown across a ticket refresh', async () => {
    apiMocks.startBrowserLoginSession.mockResolvedValue(
      session({ expiresAt: new Date(Date.now() + 300_000).toISOString() }),
    );
    // The ticket re-issue reports the short 60s handshake expiry; it must not shorten the
    // visible login countdown.
    apiMocks.issueBrowserLiveViewTicket.mockResolvedValue(
      session({ embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t2', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    const { container } = await mount();

    await act(async () => {
      buttonByText(container, '重新登录').click();
    });
    await flush();
    const before = countdownSeconds(container);
    expect(before).not.toBeNull();
    expect(before!).toBeGreaterThan(250);

    await act(async () => {
      buttonByText(container, '刷新重连').click();
    });
    await flush();

    // The iframe was re-pointed at the fresh ticket...
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('ticket=t2');
    // ...but the countdown still reflects the five-minute session window, not the 60s ticket.
    const after = countdownSeconds(container);
    expect(after).not.toBeNull();
    expect(after!).toBeGreaterThan(250);
  });
});

describe('pre-run 去登录 focus', () => {
  it('auto-opens the login modal once for the focused account and does not repeat on reload', async () => {
    apiMocks.startBrowserLoginSession.mockResolvedValue(session());
    const { root, render } = await mount('xhs', [profile()]);

    expect(apiMocks.startBrowserLoginSession).toHaveBeenCalledTimes(1);
    expect(apiMocks.startBrowserLoginSession).toHaveBeenCalledWith('xhs');

    // A profiles reload (new array identity) must not pop a second login window.
    await act(async () => {
      render([profile()], 'xhs');
    });
    await flush();
    expect(apiMocks.startBrowserLoginSession).toHaveBeenCalledTimes(1);
  });
});

describe('delete uses the shared ConfirmDialog, not native dialogs', () => {
  it('confirms in a custom layer and deletes on confirm', async () => {
    const confirmSpy = vi.fn(() => true);
    const alertSpy = vi.fn(() => undefined);
    vi.stubGlobal('confirm', confirmSpy);
    vi.stubGlobal('alert', alertSpy);
    const { container } = await mount(undefined, [profile()]);

    await act(async () => {
      buttonByText(container, '删除').click();
    });
    expect(confirmSpy).not.toHaveBeenCalled();

    const dialog = container.querySelector('[role="alertdialog"][aria-label="删除网站会话"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('确定要删除网站会话「小红书账号」吗？');

    await act(async () => {
      buttonByText(dialog as HTMLElement, '删除').click();
    });
    await flush();
    expect(apiMocks.deleteBrowserProfile).toHaveBeenCalledWith('xhs');
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('shows a failure inside the layer instead of a native alert', async () => {
    const alertSpy = vi.fn(() => undefined);
    vi.stubGlobal('alert', alertSpy);
    apiMocks.deleteBrowserProfile.mockRejectedValue(new Error('网络开小差了，请稍后重试'));
    const { container } = await mount(undefined, [profile()]);

    await act(async () => {
      buttonByText(container, '删除').click();
    });
    const dialog = container.querySelector('[role="alertdialog"][aria-label="删除网站会话"]') as HTMLElement;
    await act(async () => {
      buttonByText(dialog, '删除').click();
    });
    await flush();

    expect(alertSpy).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain('网络开小差了，请稍后重试');
  });
});

describe('website sessions status, expiry and clearing', () => {
  it('labels 已登录 / 需重新登录 / 已过期 and shows last verified and expiry times', async () => {
    const { container } = await mount(undefined, [
      profile({
        id: 'p1',
        profileKey: 'auto.douyin.com',
        displayName: 'douyin.com',
        status: 'active',
        lastVerifiedAt: '2026-01-02T03:04:05Z',
        expiresAt: '2026-02-01T03:04:05Z',
      }),
      profile({ id: 'p2', profileKey: 'auto.xhs.com', displayName: 'xhs.com', status: 'pending_login' }),
      profile({ id: 'p3', profileKey: 'auto.weibo.com', displayName: 'weibo.com', status: 'expired' }),
    ]);
    expect(container.textContent).toContain('网站会话');
    expect(container.textContent).toContain('已登录');
    expect(container.textContent).toContain('需重新登录');
    expect(container.textContent).toContain('已过期');
    expect(container.textContent).toContain('自动记忆');
    expect(container.textContent).toContain('最近验证：');
    expect(container.textContent).toContain('有效期至：');
  });

  it('clears a session through the shared ConfirmDialog and calls revoke', async () => {
    apiMocks.revokeBrowserProfile.mockResolvedValue({ ok: true });
    const { container, onReload } = await mount(undefined, [profile({ status: 'active' })]);
    await act(async () => {
      buttonByText(container, '清除登录态').click();
    });
    const dialog = container.querySelector('[role="alertdialog"][aria-label="清除登录态"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('确定要清除网站会话「小红书账号」的登录态吗？');
    await act(async () => {
      buttonByText(dialog as HTMLElement, '清除登录态').click();
    });
    await flush();
    expect(apiMocks.revokeBrowserProfile).toHaveBeenCalledWith('xhs');
    expect(onReload).toHaveBeenCalled();
  });

  it('accepts dotted auto keys when adding a pre-login site', async () => {
    const { container } = await mount(undefined, []);
    const inputs = container.querySelectorAll<HTMLInputElement>('input');
    const name = inputs[0]!;
    const key = inputs[1]!;
    const url = container.querySelector<HTMLInputElement>('input[placeholder="https://github.com/login"]')!;
    await act(async () => {
      setValue(name, '抖音');
    });
    await act(async () => {
      setValue(key, 'auto.douyin.com');
    });
    await act(async () => {
      setValue(url, 'https://www.douyin.com/');
    });
    await act(async () => {
      buttonByText(container, '添加预登录站点').click();
    });
    await flush();
    expect(apiMocks.createBrowserProfile).toHaveBeenCalledWith({
      profileKey: 'auto.douyin.com',
      displayName: '抖音',
      startUrl: 'https://www.douyin.com/',
      allowedDomains: ['douyin.com', '*.douyin.com'],
    });
  });
});

describe('allowed local addresses', () => {
  it('lists persisted grants and revokes one after confirmation', async () => {
    apiMocks.listLocalAccessGrants.mockResolvedValue({
      grants: [
        { workspaceId: 'ws', ownerActorId: 'owner', origin: 'http://localhost:3000', createdAt: '2026-01-01T00:00:00Z' },
      ],
    });
    const { container } = await mount(undefined, []);
    await flush();
    expect(container.textContent).toContain('已放行的本地地址');
    expect(container.textContent).toContain('http://localhost:3000');

    await act(async () => {
      buttonByText(container, '撤销放行').click();
    });
    const dialog = container.querySelector('[role="alertdialog"][aria-label="撤销本地地址放行"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('http://localhost:3000');
    await act(async () => {
      buttonByText(dialog as HTMLElement, '撤销放行').click();
    });
    await flush();
    expect(apiMocks.deleteLocalAccessGrant).toHaveBeenCalledWith('http://localhost:3000');
  });

  it('shows an empty state when no local address has been granted', async () => {
    const { container } = await mount(undefined, []);
    await flush();
    expect(container.textContent).toContain('尚未放行任何本地地址');
  });
});
