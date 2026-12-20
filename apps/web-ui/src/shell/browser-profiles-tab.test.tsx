// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BrowserAccountEnvironment,
  BrowserAccountVerifyResult,
  LocalAccessGrant,
} from '@secondloop/core';

const apiMocks = vi.hoisted(() => ({
  listBrowserAccounts: vi.fn(),
  createPendingBrowserAccount: vi.fn(),
  updateBrowserAccountMetadata: vi.fn(),
  verifyBrowserAccount: vi.fn(),
  requestBrowserAccountLogin: vi.fn(),
  deleteBrowserAccount: vi.fn(),
  revokeBrowserAccount: vi.fn(),
  completeBrowserLogin: vi.fn(),
  issueBrowserLiveViewTicket: vi.fn(),
  releaseBrowserSession: vi.fn(),
  listLocalAccessGrants: vi.fn(),
  deleteLocalAccessGrant: vi.fn(),
}));

vi.mock('../api.js', () => ({ ...apiMocks }));

import { BrowserProfilesTab, domainFromTargetUrl, suggestAllowedDomains } from './BrowserProfilesTab.js';
import { formatVerifiedAt } from './BrowserAccountCard.js';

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
  apiMocks.listBrowserAccounts.mockResolvedValue({ accounts: [] });
  apiMocks.releaseBrowserSession.mockResolvedValue(undefined);
  apiMocks.deleteBrowserAccount.mockResolvedValue(undefined);
  apiMocks.revokeBrowserAccount.mockResolvedValue({ ok: true });
  apiMocks.completeBrowserLogin.mockResolvedValue({ status: 'active', resumed: false });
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

function account(over: Partial<BrowserAccountEnvironment> = {}): BrowserAccountEnvironment {
  return {
    profileKey: 'account.1',
    alias: '抖音主号',
    description: '日常内容发布与数据采集',
    workspaceId: 'ws',
    ownerActorId: 'owner',
    domainBindings: ['douyin.com'],
    status: 'active',
    lastVerifiedAt: new Date(Date.now() - 2.5 * 3600_000).toISOString(),
    loginMethod: 'interactive_local',
    legacyAuto: false,
    stateVersion: 1,
    referencedWorkflows: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...over,
  };
}

function ticket(over: { sessionId?: string; embedUrl?: string } = {}) {
  return {
    ticket: 't1',
    sessionId: over.sessionId ?? 'sess-1',
    embedUrl: over.embedUrl ?? '/api/browser/sessions/sess-1/live-view?ticket=t1',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    interactive: true,
  };
}

function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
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

function cardByKey(container: HTMLElement, profileKey: string): HTMLElement {
  const card = container.querySelector<HTMLElement>(
    `[data-browser-profile="${profileKey}"]`,
  );
  if (card === null) throw new Error(`card not found: ${profileKey}`);
  return card;
}

interface MountOptions {
  accounts?: BrowserAccountEnvironment[];
  focusProfileKey?: string;
  listError?: unknown;
}

async function mount(options: MountOptions = {}) {
  const { accounts = [], focusProfileKey, listError } = options;
  if (listError !== undefined) apiMocks.listBrowserAccounts.mockRejectedValueOnce(listError);
  else apiMocks.listBrowserAccounts.mockResolvedValue({ accounts });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  const onReload = vi.fn().mockResolvedValue(undefined);
  const render = (focus?: string) => {
    root.render(
      <BrowserProfilesTab
        profiles={[]}
        onReload={onReload}
        {...(focus === undefined ? {} : { focusProfileKey: focus })}
      />,
    );
  };
  await act(async () => {
    render(focusProfileKey);
  });
  await flush();
  return { container, root, onReload, render };
}

describe('domain helpers', () => {
  it('derives the bare main domain and wildcard from a URL', () => {
    expect(suggestAllowedDomains('https://www.douyin.com/')).toEqual(['douyin.com', '*.douyin.com']);
    expect(suggestAllowedDomains('https://github.com/login')).toEqual(['github.com', '*.github.com']);
    expect(suggestAllowedDomains('douyin.com')).toEqual(['douyin.com', '*.douyin.com']);
    expect(suggestAllowedDomains('')).toEqual([]);
    expect(suggestAllowedDomains('not a url')).toEqual([]);
  });

  it('parses a target URL into its registrable domain', () => {
    expect(domainFromTargetUrl('https://www.douyin.com/')).toBe('douyin.com');
    expect(domainFromTargetUrl('xiaohongshu.com')).toBe('xiaohongshu.com');
    expect(domainFromTargetUrl('feishu.cn/docs')).toBe('feishu.cn');
    expect(domainFromTargetUrl('http://localhost:3000')).toBeNull();
    expect(domainFromTargetUrl('')).toBeNull();
  });

  it('formats relative verification time', () => {
    const now = Date.parse('2026-06-15T12:00:00Z');
    expect(formatVerifiedAt(undefined, now)).toBe('尚未验证');
    expect(formatVerifiedAt(new Date(now - 30_000).toISOString(), now)).toBe('刚刚验证');
    expect(formatVerifiedAt(new Date(now - 5 * 60_000).toISOString(), now)).toBe('5 分钟前验证');
    expect(formatVerifiedAt(new Date(now - 2 * 3600_000).toISOString(), now)).toBe('2 小时前验证');
    expect(formatVerifiedAt(new Date(now - 3 * 24 * 3600_000).toISOString(), now)).toBe('3 天前验证');
  });
});

describe('account groups and status badges', () => {
  it('groups by registrable domain and shows metadata, status and references', async () => {
    const { container } = await mount({
      accounts: [
        account({ profileKey: 'account.1', alias: '抖音主号', referencedWorkflows: [{ id: 'w1', name: '采集' }, { id: 'w2', name: '发布' }] }),
        account({
          profileKey: 'account.2',
          alias: '抖音测试号',
          description: '新脚本灰度验证专用',
          domainBindings: ['www.douyin.com'],
          status: 'expired',
          referencedWorkflows: [{ id: 'w3', name: '灰度' }],
        }),
        account({
          profileKey: 'account.3',
          alias: '小红书品牌号',
          description: '品牌笔记评论监控',
          domainBindings: ['xiaohongshu.com'],
          referencedWorkflows: [{ id: 'w4', name: '监控' }, { id: 'w5', name: '笔记' }, { id: 'w6', name: '评论' }],
        }),
        account({
          profileKey: 'account.4',
          alias: '飞书运营号',
          description: '由建流 Agent 自动创建，完成后即可运行',
          domainBindings: ['feishu.cn'],
          status: 'pending_login',
          lastVerifiedAt: undefined,
          referencedWorkflows: [{ id: 'w7', name: '飞书流程' }],
        }),
        account({
          profileKey: 'auto.weibo.com',
          alias: 'weibo.com',
          description: undefined,
          domainBindings: ['weibo.com'],
          legacyAuto: true,
          status: 'active',
        }),
      ],
    });

    const groups = container.querySelectorAll<HTMLElement>('section[data-domain]');
    expect(Array.from(groups).map((group) => group.dataset['domain'])).toEqual([
      'douyin.com',
      'xiaohongshu.com',
      'feishu.cn',
      'weibo.com',
    ]);
    expect(container.textContent).toContain('2 个账号 · 工作流需指定账号');
    expect(container.textContent).toContain('1 个账号 · 待完成登录');
    expect(container.textContent).toContain('1 个账号 · 自动沿用');
    expect(container.textContent).toContain('网站登录态经加密保护且不支持手动编辑');

    const douyin = groups[0]!;
    expect(douyin.textContent).toContain('抖音主号');
    expect(douyin.textContent).toContain('备注：日常内容发布与数据采集');
    expect(douyin.textContent).toContain('有效');
    expect(douyin.textContent).toContain('2 个工作流使用');
    expect(douyin.textContent).toContain('绑定域：douyin.com');
    expect(douyin.textContent).toContain('抖音测试号');
    expect(douyin.textContent).toContain('已过期');
    expect(douyin.textContent).toContain('1 个工作流使用');

    const feishu = groups[2]!;
    expect(feishu.textContent).toContain('待登录');
    expect(feishu.textContent).toContain('尚未验证');
    expect(feishu.textContent).toContain('1 个工作流等待');
    expect(feishu.textContent).toContain('去登录');

    const legacyCard = cardByKey(container, 'auto.weibo.com');
    expect(legacyCard.textContent).toContain('自动登录（历史）');
    expect(legacyCard.textContent).toContain('备注：未填写');
  });

  it('filters by status and searches alias or domain', async () => {
    const { container } = await mount({
      accounts: [
        account({ profileKey: 'account.1', alias: '抖音主号' }),
        account({ profileKey: 'account.2', alias: '小红书品牌号', domainBindings: ['xiaohongshu.com'], status: 'expired' }),
        account({ profileKey: 'account.3', alias: '飞书运营号', domainBindings: ['feishu.cn'], status: 'pending_login' }),
      ],
    });
    const tab = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find(
        (button) => button.textContent?.trim() === label,
      )!;

    await act(async () => {
      tab('待登录').click();
    });
    expect(container.textContent).toContain('飞书运营号');
    expect(container.textContent).not.toContain('抖音主号');

    await act(async () => {
      tab('全部').click();
    });
    const search = container.querySelector<HTMLInputElement>('input[aria-label="搜索网站账号"]')!;
    await act(async () => {
      setValue(search, '小红书');
    });
    expect(container.textContent).toContain('小红书品牌号');
    expect(container.textContent).not.toContain('飞书运营号');

    await act(async () => {
      setValue(search, '不存在');
    });
    expect(container.textContent).toContain('没有符合当前筛选条件的网站账号');
    await act(async () => {
      buttonByText(container, '清除筛选').click();
    });
    expect(container.textContent).toContain('抖音主号');
  });

  it('shows an empty state with a primary add action', async () => {
    const { container } = await mount({ accounts: [] });
    expect(container.textContent).toContain('还没有网站账号');
    const addButtons = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim() === '＋ 新增网站账号',
    );
    // One in the toolbar and one in the empty state itself.
    expect(addButtons.length).toBeGreaterThanOrEqual(1);
  });

  it('shows a gentle retryable message when loading accounts fails', async () => {
    const { container } = await mount({ listError: new Error('Failed to fetch') });
    expect(container.textContent).toContain('网络连接异常，请检查网络后重试。');
    apiMocks.listBrowserAccounts.mockResolvedValue({ accounts: [account()] });
    await act(async () => {
      buttonByText(container, '重试').click();
    });
    await flush();
    expect(container.textContent).toContain('抖音主号');
  });
});

describe('creating an account and interactive login', () => {
  it('creates a pending account from alias / note / URL and launches interactive login', async () => {
    const created = account({
      profileKey: 'account.new',
      alias: '抖音主号',
      description: '日常内容发布与数据采集',
      domainBindings: ['douyin.com'],
      status: 'pending_login',
      lastVerifiedAt: undefined,
    });
    apiMocks.createPendingBrowserAccount.mockResolvedValue({ account: created });
    apiMocks.requestBrowserAccountLogin.mockResolvedValue(ticket({ sessionId: 'sess-new' }));
    const { container, onReload } = await mount({ accounts: [] });

    await act(async () => {
      buttonByText(container, '＋ 新增网站账号').click();
    });
    expect(container.querySelector('form[aria-label="新增网站账号"]')).not.toBeNull();

    await act(async () => {
      setValue(container.querySelector<HTMLInputElement>('input[placeholder="如 抖音主号"]')!, '抖音主号');
    });
    await act(async () => {
      setValue(
        container.querySelector<HTMLInputElement>('input[placeholder="如：日常内容发布与数据采集"]')!,
        '日常内容发布与数据采集',
      );
    });
    await act(async () => {
      setValue(
        container.querySelector<HTMLInputElement>('input[placeholder="https://www.douyin.com/"]')!,
        'https://www.douyin.com/',
      );
    });
    apiMocks.listBrowserAccounts.mockResolvedValue({ accounts: [created] });
    await act(async () => {
      buttonByText(container, '创建并去登录').click();
    });
    await flush();

    expect(apiMocks.createPendingBrowserAccount).toHaveBeenCalledWith({
      alias: '抖音主号',
      description: '日常内容发布与数据采集',
      domainBindings: ['douyin.com'],
      loginMethod: 'interactive_local',
    });
    expect(apiMocks.requestBrowserAccountLogin).toHaveBeenCalledWith('account.new');
    expect(onReload).toHaveBeenCalled();
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('ticket=t1');
  });

  it('validates the create form before calling the API', async () => {
    const { container } = await mount({ accounts: [] });
    await act(async () => {
      buttonByText(container, '＋ 新增网站账号').click();
    });
    await act(async () => {
      setValue(container.querySelector<HTMLInputElement>('input[placeholder="如 抖音主号"]')!, '账号');
    });
    await act(async () => {
      setValue(
        container.querySelector<HTMLInputElement>('input[placeholder="https://www.douyin.com/"]')!,
        'http://localhost:3000',
      );
    });
    await act(async () => {
      buttonByText(container, '创建并去登录').click();
    });
    expect(container.textContent).toContain('请输入有效的目标网址');
    expect(apiMocks.createPendingBrowserAccount).not.toHaveBeenCalled();
  });

  it('opens the prelogin Live View without a countdown or abandon action', async () => {
    apiMocks.requestBrowserAccountLogin.mockResolvedValue(ticket());
    const { container } = await mount({ accounts: [account()] });

    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '重新登录').click();
    });
    await flush();

    const labels = Array.from(container.querySelectorAll('button')).map((button) =>
      button.textContent?.trim(),
    );
    expect(labels).not.toContain('放弃等待');
    expect(labels).toContain('刷新重连');
    expect(labels).toContain('保存登录态');
    expect(container.querySelector('iframe')).not.toBeNull();
    expect(container.textContent).not.toContain('正在拉起登录窗口…');
    expect(container.textContent).not.toContain('等待已超时');
    expect(container.textContent).toContain('等待登录中');
  });

  it('refreshes the embed ticket and saves the login state through completion', async () => {
    apiMocks.requestBrowserAccountLogin.mockResolvedValue(ticket());
    apiMocks.issueBrowserLiveViewTicket.mockResolvedValue({
      sessionId: 'sess-1',
      embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t2',
    });
    const { container, onReload } = await mount({ accounts: [account()] });

    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '重新登录').click();
    });
    await flush();
    await act(async () => {
      buttonByText(container, '刷新重连').click();
    });
    await flush();
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('ticket=t2');

    await act(async () => {
      buttonByText(container, '保存登录态').click();
    });
    await flush();
    expect(apiMocks.completeBrowserLogin).toHaveBeenCalledWith('sess-1', 'account.1');
    expect(onReload).toHaveBeenCalled();
  });

  it('shows a retryable error when opening the login window fails', async () => {
    apiMocks.requestBrowserAccountLogin.mockRejectedValueOnce(new Error('Failed to fetch'));
    apiMocks.requestBrowserAccountLogin.mockResolvedValueOnce(ticket());
    const { container } = await mount({ accounts: [account()] });

    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '重新登录').click();
    });
    await flush();
    expect(container.textContent).toContain('网络连接异常，请检查网络后重试。');
    expect(container.textContent).toContain('重试');

    await act(async () => {
      buttonByText(container, '重试').click();
    });
    await flush();
    expect(container.querySelector('iframe')).not.toBeNull();
  });

  it('auto-opens login once for the focused account and does not repeat on rerender', async () => {
    apiMocks.requestBrowserAccountLogin.mockResolvedValue(ticket());
    const { container, render } = await mount({
      accounts: [account({ profileKey: 'account.1' })],
      focusProfileKey: 'account.1',
    });
    expect(cardByKey(container, 'account.1').getAttribute('data-focused-profile')).toBe('true');
    expect(apiMocks.requestBrowserAccountLogin).toHaveBeenCalledTimes(1);
    expect(apiMocks.requestBrowserAccountLogin).toHaveBeenCalledWith('account.1');

    await act(async () => {
      render('account.1');
    });
    await flush();
    expect(apiMocks.requestBrowserAccountLogin).toHaveBeenCalledTimes(1);
  });

  it('never renders an input for cookies, localStorage, tokens or ciphertext', async () => {
    const { container } = await mount({ accounts: [account()] });
    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '编辑').click();
    });
    const fields = Array.from(container.querySelectorAll('input, textarea, select'));
    for (const field of fields) {
      const label = [
        field.getAttribute('aria-label') ?? '',
        field.getAttribute('name') ?? '',
        field.getAttribute('placeholder') ?? '',
      ].join(' ');
      expect(label).not.toMatch(/cookie|localstorage|token|密文|sessionstorage/iu);
    }
  });
});

describe('status verification', () => {
  it('shows lightweight per-card loading without blocking other cards', async () => {
    let resolveVerify: (value: BrowserAccountVerifyResult) => void = () => undefined;
    apiMocks.verifyBrowserAccount.mockImplementation(
      () =>
        new Promise<BrowserAccountVerifyResult>((resolve) => {
          resolveVerify = resolve;
        }),
    );
    const { container } = await mount({
      accounts: [
        account({ profileKey: 'account.1', alias: '抖音主号' }),
        account({ profileKey: 'account.2', alias: '小红书品牌号', domainBindings: ['xiaohongshu.com'] }),
      ],
    });

    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '检测状态').click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(cardByKey(container, 'account.1').textContent).toContain('检测中');
    expect(cardByKey(container, 'account.1').textContent).toContain('检测中…');
    // The other card stays interactive while the first probe runs.
    const otherButton = buttonByText(cardByKey(container, 'account.2'), '检测状态');
    expect(otherButton.disabled).toBe(false);

    await act(async () => {
      resolveVerify({ status: 'active', checkedAt: new Date().toISOString() });
    });
    await flush();
    expect(cardByKey(container, 'account.1').textContent).toContain('检测完成：登录态有效');
  });

  it('gently reports busy:true and leaves the stored status untouched', async () => {
    apiMocks.verifyBrowserAccount.mockResolvedValue({
      status: 'active',
      checkedAt: new Date().toISOString(),
      busy: true,
      reason: '浏览器忙，请稍后重试',
    });
    const { container } = await mount({ accounts: [account({ status: 'expired' })] });
    expect(apiMocks.listBrowserAccounts).toHaveBeenCalledTimes(1);

    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '检测状态').click();
    });
    await flush();

    const card = cardByKey(container, 'account.1');
    expect(card.textContent).toContain('浏览器忙，请稍后重试');
    expect(card.textContent).toContain('已过期');
    // No reload on busy: the server status was not changed.
    expect(apiMocks.listBrowserAccounts).toHaveBeenCalledTimes(1);
  });

  it('shows a gentle retryable failure when verification rejects', async () => {
    apiMocks.verifyBrowserAccount.mockRejectedValue(new Error('Failed to fetch'));
    const { container } = await mount({ accounts: [account()] });
    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '检测状态').click();
    });
    await flush();
    const card = cardByKey(container, 'account.1');
    expect(card.textContent).toContain('网络连接异常，请检查网络后重试。');
    expect(buttonByText(card, '检测状态').disabled).toBe(false);
  });
});

describe('editing metadata and deletion', () => {
  it('edits only alias, note and domain bindings', async () => {
    apiMocks.updateBrowserAccountMetadata.mockResolvedValue(account({ alias: '抖音主号改' }));
    const { container, onReload } = await mount({ accounts: [account()] });

    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '编辑').click();
    });
    const alias = container.querySelector<HTMLInputElement>('input[aria-label="账号别名"]')!;
    const description = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="用途备注"]')!;
    const domains = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="绑定域"]')!;
    await act(async () => {
      setValue(alias, '抖音主号改');
    });
    await act(async () => {
      setValue(description, '新备注');
    });
    await act(async () => {
      setValue(domains, 'douyin.com\n*.douyin.com');
    });
    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '保存').click();
    });
    await flush();

    expect(apiMocks.updateBrowserAccountMetadata).toHaveBeenCalledWith('account.1', {
      alias: '抖音主号改',
      description: '新备注',
      domainBindings: ['douyin.com', '*.douyin.com'],
    });
    expect(onReload).toHaveBeenCalled();
  });

  it('rejects an empty alias before saving metadata', async () => {
    const { container } = await mount({ accounts: [account()] });
    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '编辑').click();
    });
    await act(async () => {
      setValue(container.querySelector<HTMLInputElement>('input[aria-label="账号别名"]')!, '  ');
    });
    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '保存').click();
    });
    expect(cardByKey(container, 'account.1').textContent).toContain('请填写账号别名');
    expect(apiMocks.updateBrowserAccountMetadata).not.toHaveBeenCalled();
  });

  it('confirms deletion with affected workflow names and deletes on confirm', async () => {
    const confirmSpy = vi.fn(() => true);
    const alertSpy = vi.fn(() => undefined);
    vi.stubGlobal('confirm', confirmSpy);
    vi.stubGlobal('alert', alertSpy);
    const { container, onReload } = await mount({
      accounts: [
        account({
          referencedWorkflows: [
            { id: 'w1', name: '抖音采集流程' },
            { id: 'w2', name: '抖音发布流程' },
          ],
        }),
      ],
    });

    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '删除').click();
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    const dialog = container.querySelector('[role="alertdialog"][aria-label="删除网站账号"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('抖音主号');
    expect(dialog?.textContent).toContain('抖音采集流程');
    expect(dialog?.textContent).toContain('抖音发布流程');
    expect(dialog?.textContent).toContain('立即作废已加密保存的登录态');

    await act(async () => {
      buttonByText(dialog as HTMLElement, '删除').click();
    });
    await flush();
    expect(apiMocks.deleteBrowserAccount).toHaveBeenCalledWith('account.1');
    expect(onReload).toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('shows a deletion failure inside the confirmation layer', async () => {
    const alertSpy = vi.fn(() => undefined);
    vi.stubGlobal('alert', alertSpy);
    apiMocks.deleteBrowserAccount.mockRejectedValue(new Error('网络开小差了，请稍后重试'));
    const { container } = await mount({ accounts: [account()] });

    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '删除').click();
    });
    const dialog = container.querySelector('[role="alertdialog"][aria-label="删除网站账号"]') as HTMLElement;
    await act(async () => {
      buttonByText(dialog, '删除').click();
    });
    await flush();

    expect(alertSpy).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain('网络开小差了，请稍后重试');
  });

  it('clears the login state after a second confirmation that explains metadata is kept', async () => {
    const { container, onReload } = await mount({
      accounts: [account({ profileKey: 'account.1', alias: '抖音主号', status: 'active' })],
    });

    await act(async () => {
      buttonByText(cardByKey(container, 'account.1'), '清除登录态').click();
    });
    // Nothing cleared until the operator confirms in the dialog layer.
    expect(apiMocks.revokeBrowserAccount).not.toHaveBeenCalled();
    const dialog = container.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-label="清除登录态"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('抖音主号');
    expect(dialog?.textContent).toContain('立即作废底层已加密保存的登录态');
    expect(dialog?.textContent).toContain('元数据会保留');

    await act(async () => {
      buttonByText(dialog as HTMLElement, '清除登录态').click();
    });
    await flush();
    expect(apiMocks.revokeBrowserAccount).toHaveBeenCalledWith('account.1');
    expect(onReload).toHaveBeenCalled();
  });

  it('has no clear-login action for an account that has never logged in', async () => {
    const { container } = await mount({
      accounts: [account({ profileKey: 'account.pending', alias: '待登录号', status: 'pending_login' })],
    });
    const card = cardByKey(container, 'account.pending');
    expect(Array.from(card.querySelectorAll('button')).some((button) => button.textContent?.trim() === '清除登录态')).toBe(false);
  });
});

describe('allowed local addresses', () => {
  it('lists persisted grants and revokes one after confirmation', async () => {
    const grant: LocalAccessGrant = {
      workspaceId: 'ws',
      ownerActorId: 'owner',
      origin: 'http://localhost:3000',
      createdAt: '2026-01-01T00:00:00Z',
    };
    apiMocks.listLocalAccessGrants.mockResolvedValue({ grants: [grant] });
    const { container } = await mount({ accounts: [] });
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
    const { container } = await mount({ accounts: [] });
    await flush();
    expect(container.textContent).toContain('尚未放行任何本地地址');
  });
});
