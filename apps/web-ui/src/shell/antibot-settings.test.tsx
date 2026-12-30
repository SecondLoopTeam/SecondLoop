// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProxyNodeView,
  ProxyPoolView,
  ProxyRuleView,
} from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import type { ProxyOverviewResponse } from '../api.js';

/**
 * Behavioural lock for 设置中心 · 网络代理与反爬 (Issue #57 M4b).
 *
 * Everything here drives the real component through happy-dom against a mocked API, so the
 * claims are the ones an operator would test: the empty states say the right three things, a
 * password box is empty on create *and* on edit, a bad pasted link is an inline sentence rather
 * than an alert, 测速 has a loading state and two distinct outcomes, and the markup carries
 * semantic tokens only — in both themes, from one source.
 */

const h = vi.hoisted(() => ({
  getProxyOverview: vi.fn(),
  createProxyNode: vi.fn(),
  updateProxyNode: vi.fn(),
  deleteProxyNode: vi.fn(),
  testProxyNode: vi.fn(),
  createProxyPool: vi.fn(),
  updateProxyPool: vi.fn(),
  deleteProxyPool: vi.fn(),
  testProxyPool: vi.fn(),
  getProxyRules: vi.fn(),
  putProxyRules: vi.fn(),
  getProxySettings: vi.fn(),
  putProxySettings: vi.fn(),
  clearProxyTrust: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return { ...actual, ...h };
});

import { AntiBotSettings } from './AntiBotSettings.js';
import { SettingsCenter } from './SettingsCenter.js';
import { describeProxyError, describeTestFailure, toPreflightProxyInput } from './antibot-utils.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  document.documentElement.classList.remove('dark');
});

async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/**
 * One node fixture.
 *
 * `hasCredential` is the only credential fact a node view carries (the M1 review replaced the
 * vault pointer with it), so nothing below can accidentally stand in for a secret.
 */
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

function poolFixture(over: Partial<ProxyPoolView> = {}): ProxyPoolView {
  return {
    id: 'p1',
    workspaceId: 'w1',
    name: '国内住宅代理池',
    mode: 'static_nodes',
    strategy: 'rendezvous',
    stickyWindowSec: 86400,
    onNodeFailure: 'switch_with_trust_invalidation',
    enabled: true,
    nodes: [
      { nodeId: 'n1', weight: 1, position: 0 },
      { nodeId: 'n2', weight: 1, position: 1 },
      { nodeId: 'n3', weight: 1, position: 2 },
    ],
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T00:00:00.000Z',
    ...over,
  };
}

function ruleFixture(over: Partial<ProxyRuleView> = {}): ProxyRuleView {
  return {
    id: 'r1',
    workspaceId: 'w1',
    scope: 'domain',
    pattern: 'douyin.com',
    targetKind: 'pool',
    targetId: 'p1',
    humanizePacing: true,
    trustCookieDomains: [],
    enabled: true,
    position: 0,
    ...over,
  };
}

function overviewFixture(over: Partial<ProxyOverviewResponse> = {}): ProxyOverviewResponse {
  return {
    settings: {
      workspaceId: 'w1',
      defaultEgress: { kind: 'pool' as const, targetId: 'p1' },
      headfulModeAck: true,
      humanizeDefault: false,
      updatedAt: '2026-03-01T00:00:00.000Z',
    },
    nodes: [
      nodeFixture(),
      nodeFixture({ id: 'n2', name: '上海住宅节点', protocol: 'socks5', host: 'sh-res.example.net', port: 1080, tags: ['国内住宅'] }),
      nodeFixture({ id: 'n3', name: '东京加密隧道', protocol: 'trojan', host: 'jp-edge.example.io', port: 443, health: 'unhealthy' }),
    ],
    pools: [poolFixture()],
    rules: [ruleFixture()],
    trust: [
      {
        domain: 'douyin.com',
        updatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        expiresAt: null,
      },
    ],
    ...over,
  };
}

function setValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : element instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

async function click(container: HTMLElement, text: string): Promise<void> {
  const button = buttonByText(container, text);
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
}

async function mountSection(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<AntiBotSettings />);
  });
  await flush();
  return container;
}

beforeEach(() => {
  for (const mock of Object.values(h)) mock.mockReset();
  h.getProxyOverview.mockResolvedValue(overviewFixture());
  h.testProxyNode.mockResolvedValue({
    nodeId: 'n1',
    ok: true,
    latencyMs: 46,
    stage: 'ok',
    checkedAt: '2026-03-01T00:00:00.000Z',
  });
  h.testProxyPool.mockResolvedValue({
    ok: true,
    onlineNodes: 3,
    totalNodes: 4,
    results: [
      { ok: true, latencyMs: 82, stage: 'ok' },
      { ok: true, latencyMs: 68, stage: 'ok' },
      { ok: true, latencyMs: 120, stage: 'ok' },
      { ok: false, latencyMs: null, stage: 'timeout' },
    ],
  });
  h.createProxyNode.mockResolvedValue(nodeFixture());
  h.updateProxyNode.mockResolvedValue(nodeFixture());
  h.putProxyRules.mockResolvedValue([]);
  h.putProxySettings.mockResolvedValue(overviewFixture().settings);
  h.clearProxyTrust.mockResolvedValue(undefined);
});

describe('网络代理与反爬 · 空态', () => {
  it('says the three things: no proxies, no rules, nothing under the current filter', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({ nodes: [], pools: [], rules: [], trust: [] }),
    );
    const container = await mountSection();
    expect(container.textContent).toContain('暂未配置代理，当前所有网站默认使用本机直连');
    expect(container.textContent).toContain('暂无站点专属规则，所有网站将遵循上方全局默认出口');
    const emptyState = container.querySelector('[data-antibot-empty="proxies"]');
    expect(emptyState).not.toBeNull();
    // The Issue's empty-state CTA is the literal 「＋ 添加代理」.
    expect(
      Array.from(emptyState?.querySelectorAll('button') ?? []).map((button) =>
        button.textContent?.trim(),
      ),
    ).toContain('＋ 添加代理');

    // A single node, filtered away: the second empty state names the filter, not the workspace.
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({ nodes: [nodeFixture()], pools: [], rules: [], trust: [] }),
    );
    const second = await mountSection();
    await click(second, '代理池');
    expect(second.querySelector('[data-antibot-empty="filtered"]')?.textContent).toContain(
      '当前筛选下暂无匹配的代理',
    );
  });
});

describe('网络代理与反爬 · 全局策略栏', () => {
  it('drives the default exit select and both switches from the server policy', async () => {
    const container = await mountSection();
    const exit = container.querySelector<HTMLSelectElement>('#antibot-global-exit');
    expect(exit?.value).toBe('pool:p1');
    const badges = Array.from(
      container.querySelectorAll('[data-antibot-policy] [role="switch"]'),
    );
    expect(badges).toHaveLength(2);
    expect(badges[0]?.getAttribute('aria-checked')).toBe('true');
    expect(badges[1]?.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[data-antibot-stealth-badge]')?.getAttribute('data-antibot-stealth-badge')).toBe('on');
    expect(container.textContent).toContain('已开启');
    expect(container.textContent).not.toContain('只记录');
  });

  it('applies the headful mode through PUT /proxy/settings', async () => {
    const container = await mountSection();
    const stealth = container.querySelector('[data-antibot-policy] [role="switch"]');
    await act(async () => {
      stealth?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(h.putProxySettings).toHaveBeenCalledWith({ headfulModeAck: false });
  });

  it('shows the disabled badge truthfully and reflects the server echo after toggling', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        settings: { ...overviewFixture().settings, headfulModeAck: false },
      }),
    );
    const container = await mountSection();
    const badge = () =>
      container.querySelector('[data-antibot-stealth-badge]')?.getAttribute(
        'data-antibot-stealth-badge',
      );
    expect(badge()).toBe('off');
    expect(container.textContent).toContain('已关闭');
    expect(container.textContent).not.toContain('只记录意愿');

    h.putProxySettings.mockResolvedValueOnce({
      ...overviewFixture().settings,
      headfulModeAck: true,
    });
    const stealth = container.querySelector('[data-antibot-policy] [role="switch"]');
    await act(async () => {
      stealth?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(h.putProxySettings).toHaveBeenCalledWith({ headfulModeAck: true });
    expect(badge()).toBe('on');
    expect(container.textContent).toContain('已开启');
  });

  it('saves the global browser concurrency limit 1-8 and rejects out-of-range input', async () => {
    h.putProxySettings.mockResolvedValueOnce({
      ...overviewFixture().settings,
      browserMaxConcurrency: 5,
      effectiveBrowserMaxConcurrency: 5,
      browserMaxConcurrencyMin: 1,
      browserMaxConcurrencyMax: 8,
      estimatedMemoryMbPerWindow: 320,
    });
    const container = await mountSection();
    expect(container.textContent).toContain('浏览器同时运行上限');
    expect(container.textContent).toContain('当前生效：2 个并发窗口');
    const input = container.querySelector(
      '[data-browser-max-concurrency-input="true"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    setValue(input, '5');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    expect(h.putProxySettings).toHaveBeenCalledWith({ browserMaxConcurrency: 5 });

    setValue(input, '9');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    expect(h.putProxySettings).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('1–8');
  });

  it('rolls back the concurrency draft and maps backend validation errors to plain Chinese', async () => {
    const initial = {
      ...overviewFixture().settings,
      browserMaxConcurrency: 4,
      effectiveBrowserMaxConcurrency: 4,
      browserMaxConcurrencyMin: 1,
      browserMaxConcurrencyMax: 8,
    };
    h.getProxyOverview.mockResolvedValue(overviewFixture({ settings: initial }));
    h.putProxySettings.mockRejectedValueOnce(
      new ApiRequestError(400, { error: 'browserMaxConcurrency 必须是 1-8 的整数或 null' }),
    );
    const container = await mountSection();
    const input = container.querySelector(
      '[data-browser-max-concurrency-input="true"]',
    ) as HTMLInputElement;
    expect(input.value).toBe('4');
    setValue(input, '5');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    expect(h.putProxySettings).toHaveBeenCalledWith({ browserMaxConcurrency: 5 });
    expect(input.value).toBe('4');
    expect(container.textContent).toContain('浏览器同时运行上限需要是 1–8 之间的整数');
    expect(container.textContent).not.toContain('browserMaxConcurrency');
    expect(container.textContent).not.toContain('null');
  });

  it('restores the deployment default with null and shows the dynamic effective value', async () => {
    const initial = {
      ...overviewFixture().settings,
      browserMaxConcurrency: 5,
      effectiveBrowserMaxConcurrency: 5,
      browserMaxConcurrencyMin: 1,
      browserMaxConcurrencyMax: 8,
      estimatedMemoryMbPerWindow: 320,
    };
    h.getProxyOverview.mockResolvedValue(overviewFixture({ settings: initial }));
    h.putProxySettings.mockResolvedValueOnce({
      ...initial,
      browserMaxConcurrency: null,
      effectiveBrowserMaxConcurrency: 6,
    });
    const container = await mountSection();
    expect(container.textContent).toContain('当前生效：5 个并发窗口');
    expect(container.textContent).not.toContain('默认 2 个');
    const reset = container.querySelector(
      '[data-browser-max-concurrency-reset="true"]',
    ) as HTMLButtonElement;
    expect(reset).not.toBeNull();
    await act(async () => {
      reset.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(h.putProxySettings).toHaveBeenCalledWith({ browserMaxConcurrency: null });
    const input = container.querySelector(
      '[data-browser-max-concurrency-input="true"]',
    ) as HTMLInputElement;
    expect(input.value).toBe('');
    expect(container.textContent).toContain('部署默认');
    expect(container.textContent).toContain('当前生效：6 个并发窗口');
    expect(container.textContent).not.toContain('默认 2 个');
    const message = describeProxyError(
      new ApiRequestError(400, { error: 'browserMaxConcurrency 必须是 1-8 的整数或 null' }),
    );
    expect(message).toContain('浏览器同时运行上限');
    expect(message).not.toContain('browserMaxConcurrency');
    expect(message).not.toContain('null');
  });

  it('persists null when an existing override is cleared and blurred', async () => {
    const initial = {
      ...overviewFixture().settings,
      browserMaxConcurrency: 5,
      effectiveBrowserMaxConcurrency: 5,
      browserMaxConcurrencyMin: 1,
      browserMaxConcurrencyMax: 8,
    };
    h.getProxyOverview.mockResolvedValue(overviewFixture({ settings: initial }));
    h.putProxySettings.mockResolvedValueOnce({
      ...initial,
      browserMaxConcurrency: null,
      effectiveBrowserMaxConcurrency: 3,
    });
    const container = await mountSection();
    const input = container.querySelector(
      '[data-browser-max-concurrency-input="true"]',
    ) as HTMLInputElement;
    expect(input.value).toBe('5');
    setValue(input, '');
    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await flush();
    expect(h.putProxySettings).toHaveBeenCalledWith({ browserMaxConcurrency: null });
    expect(input.value).toBe('');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('当前生效：3 个并发窗口');
  });

  it('rolls the stealth switch back with a Chinese error when the PUT fails', async () => {
    const container = await mountSection();
    const badge = () =>
      container.querySelector('[data-antibot-stealth-badge]')?.getAttribute(
        'data-antibot-stealth-badge',
      );
    expect(badge()).toBe('on');
    h.putProxySettings.mockRejectedValueOnce(new TypeError('offline'));
    const stealth = container.querySelector('[data-antibot-policy] [role="switch"]');
    await act(async () => {
      stealth?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(badge()).toBe('on');
    expect(container.textContent).toContain('无法连接控制面，请确认服务正在运行后重试');
  });
});

describe('网络代理与反爬 · 列表', () => {
  it('renders a desensitised address, the protocol badge, tags, health and online ratio', async () => {
    const container = await mountSection();
    const node = container.querySelector('[data-proxy-node-id="n1"]');
    expect(node?.textContent).toContain('公司静态出口');
    expect(node?.textContent).toContain('HTTP');
    expect(node?.textContent).toContain('118.24.1.82:8080');
    expect(node?.querySelector('[data-proxy-address]')?.getAttribute('title')).toBe(
      '118.24.1.82:8080',
    );
    expect(node?.textContent).toContain('国内静态');
    expect(node?.textContent).toContain('已配置凭据');
    expect(node?.querySelector('[data-proxy-status]')?.textContent).toContain('正常');

    const pool = container.querySelector('[data-proxy-pool-id="p1"]');
    expect(pool?.textContent).toContain('国内住宅代理池');
    // Two of the three members are available; the unhealthy one is not counted as online.
    expect(pool?.textContent).toContain('2/3 在线');
    expect(pool?.textContent).toContain('同站粘性出口');
    expect(pool?.textContent).toContain('全局默认');

    // The section never carries a credential or a vault pointer.
    const html = container.innerHTML;
    expect(html).not.toContain('vaultId');
    expect(html).not.toContain('hasCredential');
  });

  it('filters the card list by the three chips', async () => {
    const container = await mountSection();
    expect(container.querySelector('[data-proxy-node-id="n1"]')).not.toBeNull();
    await click(container, '代理池');
    expect(container.querySelector('[data-proxy-node-id="n1"]')).toBeNull();
    expect(container.querySelector('[data-proxy-pool-id="p1"]')).not.toBeNull();
    expect(
      container.querySelector('[data-antibot-filter="pool"]')?.getAttribute('aria-pressed'),
    ).toBe('true');
    await click(container, '单个代理');
    expect(container.querySelector('[data-proxy-pool-id="p1"]')).toBeNull();
    expect(container.querySelector('[data-proxy-node-id="n1"]')).not.toBeNull();
  });

  it('separates 已停用 from 最近探测失败', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        nodes: [
          nodeFixture({ id: 'n1', name: '已停用的出口', enabled: false, health: 'unhealthy' }),
          nodeFixture({ id: 'n2', name: '探测失败的出口', health: 'unhealthy' }),
        ],
        pools: [],
      }),
    );
    const container = await mountSection();
    const stopped = container.querySelector('[data-proxy-node-id="n1"]');
    expect(stopped?.querySelector('[data-proxy-status]')?.textContent).toContain('已停用');
    const failing = container.querySelector('[data-proxy-node-id="n2"]');
    expect(failing?.querySelector('[data-proxy-status]')?.textContent).toContain('最近探测失败');
    expect(failing?.querySelector('[data-proxy-status]')?.textContent).not.toContain('已停用');
  });
});

describe('网络代理与反爬 · 表单', () => {
  it('leaves the password box empty on create and sends no credential when untouched', async () => {
    const container = await mountSection();
    await click(container, '＋ 添加代理');
    const password = container.querySelector<HTMLInputElement>('#proxy-node-secret');
    expect(password?.value).toBe('');
    expect(password?.value).not.toContain('•');

    setValue(container.querySelector('#proxy-node-name')!, '广州移动住宅节点');
    setValue(container.querySelector('#proxy-node-host')!, 'gz-res.example.net');
    setValue(container.querySelector('#proxy-node-port')!, '1080');
    await click(container, '保存代理');

    expect(h.createProxyNode).toHaveBeenCalledTimes(1);
    const request = h.createProxyNode.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(request['name']).toBe('广州移动住宅节点');
    expect(request['host']).toBe('gz-res.example.net');
    expect(request['port']).toBe(1080);
    expect(request['credential']).toBeUndefined();
  });

  it('never prefills an existing password on edit', async () => {
    const container = await mountSection();
    const card = container.querySelector<HTMLElement>('[data-proxy-node-id="n1"]');
    const edit = card?.querySelector<HTMLButtonElement>('[data-proxy-action="edit"]');
    await act(async () => {
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const password = container.querySelector<HTMLInputElement>('#proxy-node-secret');
    expect(password?.value).toBe('');
    expect(password?.getAttribute('placeholder')).toBe('留空表示不修改');
    expect(container.textContent).toContain('已配置凭据');
  });

  it('shows a pasted-link failure inline in red, never as an alert', async () => {
    const alertSpy = vi.fn();
    vi.stubGlobal('alert', alertSpy);
    const container = await mountSection();
    await click(container, '＋ 添加代理');
    setValue(container.querySelector('#proxy-node-paste')!, 'ftp://1.2.3.4:21');
    await click(container, '解析填入');
    expect(alertSpy).not.toHaveBeenCalled();
    const error = container.querySelector('[role="alert"]');
    expect(error?.textContent).toContain('不支持的代理协议');
    expect(error?.className).toContain('text-danger-ink');
    vi.unstubAllGlobals();
  });

  it('fills host / port / username from a parsed link', async () => {
    const container = await mountSection();
    await click(container, '＋ 添加代理');
    setValue(
      container.querySelector('#proxy-node-paste')!,
      'socks5://user-name:shh@1.2.3.4:1080#东京住宅节点',
    );
    await click(container, '解析填入');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-host')?.value).toBe('1.2.3.4');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-port')?.value).toBe('1080');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-user')?.value).toBe('user-name');
    expect(container.querySelector<HTMLSelectElement>('#proxy-node-protocol')?.value).toBe(
      'socks5',
    );
    expect(container.querySelector<HTMLInputElement>('#proxy-node-name')?.value).toBe(
      '东京住宅节点',
    );
  });

  it('previews the {session} substitution for a dynamic pool', async () => {
    const container = await mountSection();
    await click(container, '＋ 新建代理池');
    await click(container, '动态粘性网关');
    const preview = container.querySelector('[data-session-preview="true"]');
    expect(preview?.textContent).toContain('user-session-');
    expect(preview?.textContent).not.toContain('{session}');
  });
});

describe('网络代理与反爬 · 粘贴解析与 extra（P1-6）', () => {
  it('clears the pasted link after a successful parse and carries a Shadowsocks cipher into the credential', async () => {
    const container = await mountSection();
    await click(container, '＋ 添加代理');
    const link = `ss://${btoa('aes-256-gcm:password')}@ss.example.net:8388#东京住宅`;
    setValue(container.querySelector('#proxy-node-paste')!, link);
    await click(container, '解析填入');

    // The pasted link held the credential in clear text; it must not stay in the input's DOM value.
    expect(container.querySelector<HTMLInputElement>('#proxy-node-paste')?.value).toBe('');
    expect(container.querySelector<HTMLSelectElement>('#proxy-node-protocol')?.value).toBe('ss');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-host')?.value).toBe(
      'ss.example.net',
    );
    expect(container.querySelector<HTMLInputElement>('#proxy-node-port')?.value).toBe('8388');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-cipher')?.value).toBe(
      'aes-256-gcm',
    );

    await click(container, '保存代理');
    expect(h.createProxyNode).toHaveBeenCalledTimes(1);
    const request = h.createProxyNode.mock.calls[0]?.[0] as {
      credential?: { password?: string; extra?: Record<string, string> };
    };
    expect(request.credential?.['password']).toBe('password');
    expect(request.credential?.['extra']).toEqual({ cipher: 'aes-256-gcm' });
  });

  it('keeps the non-cipher extra params a VLESS link carries (uuid / sni / type)', async () => {
    const container = await mountSection();
    await click(container, '＋ 添加代理');
    setValue(
      container.querySelector('#proxy-node-paste')!,
      'vless://uuid-1234@vless.example.net:443?sni=example.com&type=ws#vless节点',
    );
    await click(container, '解析填入');

    expect(container.querySelector<HTMLInputElement>('#proxy-node-paste')?.value).toBe('');
    const note = container.querySelector('[data-extra-param-keys]');
    expect(note?.getAttribute('data-extra-param-keys')).toContain('uuid');
    expect(note?.textContent).toContain('uuid');
    // The values themselves are never printed.
    expect(note?.textContent).not.toContain('uuid-1234');

    await click(container, '保存代理');
    const request = h.createProxyNode.mock.calls[0]?.[0] as {
      credential?: { extra?: Record<string, string>; username?: string };
    };
    expect(request.credential?.['extra']).toEqual({
      uuid: 'uuid-1234',
      sni: 'example.com',
      type: 'ws',
    });
    // A UUID is key-equivalent material, so it must not be routed into the display username.
    expect(request.credential?.['username']).toBeUndefined();
  });

  it('does not carry a stale cipher when a second pasted link is not Shadowsocks', async () => {
    const container = await mountSection();
    await click(container, '＋ 添加代理');
    setValue(
      container.querySelector('#proxy-node-paste')!,
      `ss://${btoa('aes-256-gcm:first-secret')}@ss.example.net:8388#ss节点`,
    );
    await click(container, '解析填入');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-cipher')?.value).toBe(
      'aes-256-gcm',
    );
    setValue(container.querySelector('#proxy-node-paste')!, 'http://1.2.3.4:8080#http节点');
    await click(container, '解析填入');
    expect(container.querySelector<HTMLSelectElement>('#proxy-node-protocol')?.value).toBe('http');
    await click(container, '保存代理');
    const request = h.createProxyNode.mock.calls[0]?.[0] as { credential?: { extra?: unknown } };
    expect(request.credential?.extra).toBeUndefined();
  });

  it('never echoes a stored extra: edit mode starts with an empty cipher box', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        nodes: [nodeFixture({ protocol: 'ss', host: 'ss.example.net', port: 8388 })],
      }),
    );
    const container = await mountSection();
    const edit = container.querySelector<HTMLButtonElement>(
      '[data-proxy-node-id="n1"] [data-proxy-action="edit"]',
    );
    await act(async () => {
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector<HTMLInputElement>('#proxy-node-cipher')?.value).toBe('');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-cipher')?.getAttribute('placeholder')).toBe(
      '例如 aes-256-gcm',
    );
  });
});

describe('网络代理与反爬 · 编辑凭据（P2-5 / P2-6）', () => {
  it('refuses a username-only edit instead of silently clearing the stored password', async () => {
    const container = await mountSection();
    const edit = container.querySelector<HTMLButtonElement>(
      '[data-proxy-node-id="n1"] [data-proxy-action="edit"]',
    );
    await act(async () => {
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    setValue(container.querySelector('#proxy-node-user')!, 'new-user');
    await click(container, '保存代理');
    expect(h.updateProxyNode).not.toHaveBeenCalled();
    const error = container.querySelector('[role="alert"]');
    expect(error?.textContent).toContain('整体替换已保存的凭据');
    expect(error?.textContent).toContain('一并重填密码');

    // Refilling both halves is the explicit path the sentence asks for.
    setValue(container.querySelector('#proxy-node-secret')!, 'new-pass');
    await click(container, '保存代理');
    expect(h.updateProxyNode).toHaveBeenCalledTimes(1);
    const request = h.updateProxyNode.mock.calls[0]?.[1] as {
      credential?: { username?: string; password?: string };
    };
    expect(request.credential).toEqual({ username: 'new-user', password: 'new-pass' });
  });

  it('leaves the stored credential alone when every credential field stays empty', async () => {
    const container = await mountSection();
    const edit = container.querySelector<HTMLButtonElement>(
      '[data-proxy-node-id="n1"] [data-proxy-action="edit"]',
    );
    await act(async () => {
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    setValue(container.querySelector('#proxy-node-name')!, '改名后的出口');
    await click(container, '保存代理');
    expect(h.updateProxyNode).toHaveBeenCalledTimes(1);
    const request = h.updateProxyNode.mock.calls[0]?.[1] as { credential?: unknown };
    expect(request.credential).toBeUndefined();
  });

  it('enables 测试连通 in edit mode and shows the probe result inline', async () => {
    const container = await mountSection();
    const edit = container.querySelector<HTMLButtonElement>(
      '[data-proxy-node-id="n1"] [data-proxy-action="edit"]',
    );
    await act(async () => {
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const testButton = buttonByText(container, '测试连通');
    expect(testButton.disabled).toBe(false);
    await click(container, '测试连通');
    expect(h.testProxyNode).toHaveBeenCalledWith('n1');
    expect(container.querySelector('[data-probe-note="ok"]')?.textContent).toContain(
      '连通正常 · 46ms',
    );
  });

  it('reports a failed 测试连通 with the stage reason, and explains why create mode cannot test', async () => {
    h.testProxyNode.mockResolvedValueOnce({
      ok: false,
      latencyMs: null,
      stage: 'auth',
      checkedAt: '2026-03-01T00:00:00.000Z',
    });
    const container = await mountSection();
    const edit = container.querySelector<HTMLButtonElement>(
      '[data-proxy-node-id="n1"] [data-proxy-action="edit"]',
    );
    await act(async () => {
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    await click(container, '测试连通');
    expect(container.querySelector('[data-probe-note="fail"]')?.textContent).toContain(
      '连通失败：代理认证失败',
    );

    const close = container.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="关闭"]');
    await act(async () => {
      close?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    await click(container, '＋ 添加代理');
    const createButton = buttonByText(container, '测试连通');
    expect(createButton.disabled).toBe(true);
    expect(container.textContent).toContain('新代理需先保存落库才能拨号');
  });
});

describe('将 overview 转成预检输入（P1-8）', () => {
  it('keeps wildcard patterns verbatim and passes remoteDns through from the active egress', () => {
    const input = toPreflightProxyInput(
      overviewFixture({
        settings: {
          workspaceId: 'w1',
          defaultEgress: { kind: 'direct' as const },
          headfulModeAck: false,
          humanizeDefault: false,
          updatedAt: '2026-03-01T00:00:00.000Z',
        },
        nodes: [
          nodeFixture({ id: 'n1', remoteDns: true }),
          nodeFixture({ id: 'n2', remoteDns: false }),
          nodeFixture({ id: 'n3', remoteDns: false }),
        ],
        pools: [
          poolFixture({
            nodes: [{ nodeId: 'n1', weight: 1, position: 0 }],
          }),
        ],
        rules: [
          ruleFixture({
            id: 'r1',
            pattern: '*.douyin.com',
            targetKind: 'pool',
            targetId: 'p1',
            enabled: true,
            position: 0,
          }),
        ],
      }),
    );
    expect(input.siteRules).toHaveLength(1);
    expect(input.siteRules[0]?.domain).toBe('*.douyin.com');
    expect(input.siteRules[0]?.egressKind).toBe('pool');
    expect(input.siteRules[0]?.available).toBe(true);
    // The default is direct, but the site rule egresses through a remote-DNS node.
    expect(input.remoteDns).toBe(true);
  });

  it('omits remoteDns when only local-DNS egresses are configured', () => {
    const input = toPreflightProxyInput(
      overviewFixture({
        nodes: [nodeFixture({ id: 'n1', remoteDns: false })],
        pools: [poolFixture({ nodes: [{ nodeId: 'n1', weight: 1, position: 0 }] })],
        rules: [ruleFixture({ id: 'r1', pattern: 'douyin.com', targetId: 'p1' })],
      }),
    );
    expect(input.remoteDns).toBeUndefined();
    expect(input.defaultEgress).toEqual({ kind: 'pool', available: true });
  });

  it('flags remoteDns from the default egress node even with no site rules', () => {
    const input = toPreflightProxyInput(
      overviewFixture({
        settings: {
          workspaceId: 'w1',
          defaultEgress: { kind: 'node' as const, targetId: 'n1' },
          headfulModeAck: false,
          humanizeDefault: false,
          updatedAt: '2026-03-01T00:00:00.000Z',
        },
        nodes: [nodeFixture({ id: 'n1', remoteDns: true })],
        pools: [],
        rules: [],
      }),
    );
    expect(input.remoteDns).toBe(true);
    expect(input.siteRules).toEqual([]);
    expect(input.defaultEgress).toEqual({ kind: 'node', available: true });
  });
});

describe('网络代理与反爬 · 测速', () => {
  it('goes loading → 正常 · 46ms', async () => {
    let resolve!: (value: unknown) => void;
    h.testProxyNode.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const container = await mountSection();
    const card = container.querySelector<HTMLElement>('[data-proxy-node-id="n1"]');
    const test = card?.querySelector<HTMLButtonElement>('[data-proxy-action="test"]');
    await act(async () => {
      test?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(2);
    const busy = container.querySelector('[data-proxy-node-id="n1"]');
    expect(busy?.querySelector('[data-proxy-status]')?.textContent).toContain('测速中…');
    expect(
      busy?.querySelector<HTMLButtonElement>('[data-proxy-action="test"]')?.textContent,
    ).toContain('测速中…');

    await act(async () => {
      resolve({
        nodeId: 'n1',
        ok: true,
        latencyMs: 46,
        stage: 'ok',
        checkedAt: '2026-03-01T00:00:00.000Z',
      });
    });
    await flush();
    const done = container.querySelector('[data-proxy-node-id="n1"]');
    expect(done?.querySelector('[data-proxy-status]')?.textContent).toContain('正常 · 46ms');
    expect(done?.querySelector('[data-proxy-status]')?.className).toContain('text-success-ink');
    expect(done?.querySelector('[data-proxy-status]')?.className).toContain('bg-success');
  });

  it('shows the failure reason in the danger tone', async () => {
    h.testProxyNode.mockResolvedValue({
      nodeId: 'n1',
      ok: false,
      latencyMs: null,
      stage: 'timeout',
      checkedAt: '2026-03-01T00:00:00.000Z',
    });
    const container = await mountSection();
    const test = container.querySelector<HTMLButtonElement>(
      '[data-proxy-node-id="n1"] [data-proxy-action="test"]',
    );
    await act(async () => {
      test?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const status = container.querySelector('[data-proxy-node-id="n1"] [data-proxy-status]');
    expect(status?.textContent).toContain('最近探测失败：连接超时');
    expect(status?.className).toContain('bg-danger-soft/50');
    expect(status?.className).toContain('text-danger-ink');
  });
});

describe('网络代理与反爬 · 代理池测速', () => {
  it('reports the sweep online count and the best member latency', async () => {
    const container = await mountSection();
    const test = container.querySelector<HTMLButtonElement>(
      '[data-proxy-pool-id="p1"] [data-proxy-action="test"]',
    );
    await act(async () => {
      test?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const pool = container.querySelector('[data-proxy-pool-id="p1"]');
    expect(pool?.querySelector('[data-proxy-online]')?.textContent).toBe('3/4 在线');
    expect(pool?.querySelector('[data-proxy-status]')?.textContent).toContain('正常 · 68ms');
  });
});

describe('网络代理与反爬 · 站点规则', () => {
  it('shows the device-trust state and clears it through the frozen route', async () => {
    const container = await mountSection();
    const row = container.querySelector('[data-antibot-rule="douyin.com"]');
    expect(row?.textContent).toContain('douyin.com');
    expect(row?.querySelector('[data-antibot-trust="active"]')?.textContent).toContain(
      '已记住信任态',
    );
    await click(container, '清除信任态');
    expect(h.clearProxyTrust).toHaveBeenCalledWith('douyin.com');
  });

  it('keeps 清除信任态 on the row, disabled with a reason when there is no trust state', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        rules: [
          ruleFixture({ id: 'r1', pattern: 'douyin.com', position: 0 }),
          ruleFixture({ id: 'r2', pattern: 'xiaohongshu.com', position: 1 }),
        ],
        trust: [],
      }),
    );
    const container = await mountSection();
    const row = container.querySelector('[data-antibot-rule="douyin.com"]');
    expect(row?.querySelector('[data-antibot-trust="none"]')?.textContent).toContain(
      '未记录信任态',
    );
    const clear = Array.from(row?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === '清除信任态',
    );
    expect(clear).toBeDefined();
    expect(clear?.disabled).toBe(true);
    expect(clear?.getAttribute('title')).toContain('尚无设备信任态');
    await act(async () => {
      clear?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(h.clearProxyTrust).not.toHaveBeenCalled();
  });

  it('shows only domain rows and never re-sends a legacy global rule', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        rules: [
          ruleFixture({
            id: 'legacy-global',
            scope: 'global',
            pattern: '',
            targetKind: 'direct',
            targetId: null,
            position: 0,
          }),
          ruleFixture({ id: 'r1', position: 1 }),
        ],
      }),
    );
    const container = await mountSection();
    // One row: the global row is not a site rule any more, so it is neither shown nor managed here.
    expect(container.querySelectorAll('[data-antibot-rule]')).toHaveLength(1);
    expect(container.querySelector('[data-antibot-rule="douyin.com"]')).not.toBeNull();

    const humanize = container.querySelector<HTMLElement>(
      '[data-antibot-rule="douyin.com"] [role="switch"]',
    );
    await act(async () => {
      humanize?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const sent = h.putProxyRules.mock.calls[0]?.[0] as Array<Record<string, unknown>>;
    expect(sent).toHaveLength(1);
    expect(sent[0]?.['pattern']).toBe('douyin.com');
  });

  it('treats 跟随全局默认 as “this site has no rule” by removing the row', async () => {
    const container = await mountSection();
    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="douyin.com 出口绑定"]',
    );
    expect(select?.value).toBe('pool:p1');
    setValue(select!, 'inherit');
    await flush();
    expect(h.putProxyRules).toHaveBeenCalledTimes(1);
    expect(h.putProxyRules.mock.calls[0]?.[0]).toEqual([]);
    // The saved set is domain-only: no `scope: 'global'` row is invented for the default.
    const sent = h.putProxyRules.mock.calls[0]?.[0] as Array<Record<string, unknown>>;
    expect(sent.some((rule) => rule['scope'] === 'global')).toBe(false);
  });

  it('validates a new rule domain inline and saves a valid one', async () => {
    const container = await mountSection();
    await click(container, '＋ 添加网站规则');
    setValue(container.querySelector('input[aria-label="站点域名"]')!, 'https://www.douyin.com/');
    await click(container, '取消');
    await click(container, '＋ 添加网站规则');
    setValue(container.querySelector('input[aria-label="站点域名"]')!, 'not-a-domain');
    await click(container, '添加规则');
    expect(h.putProxyRules).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('需包含点号');

    setValue(container.querySelector('input[aria-label="站点域名"]')!, 'xiaohongshu.com');
    await click(container, '添加规则');
    expect(h.putProxyRules).toHaveBeenCalledTimes(1);
    const sent = h.putProxyRules.mock.calls[0]?.[0] as Array<Record<string, unknown>>;
    expect(sent).toHaveLength(2);
    expect(sent[1]?.['pattern']).toBe('xiaohongshu.com');
    // Existing rows carry their id back; the new row has none, so the server draws the line
    // between "preserve an unchanged dangling rule" and "validate a new one".
    expect(sent[0]?.['id']).toBe('r1');
    expect('id' in (sent[1] ?? {})).toBe(false);
  });

  it('re-resets the draft egress to the current default every time the add form opens', async () => {
    const poolDefault = overviewFixture();
    const nodeDefault = overviewFixture({
      settings: {
        workspaceId: 'w1',
        defaultEgress: { kind: 'node' as const, targetId: 'n1' },
        headfulModeAck: true,
        humanizeDefault: false,
        updatedAt: '2026-03-01T00:00:00.000Z',
      },
    });
    h.getProxyOverview.mockReset();
    h.getProxyOverview.mockResolvedValueOnce(poolDefault).mockResolvedValue(nodeDefault);
    h.putProxySettings.mockResolvedValueOnce(nodeDefault.settings);

    const container = await mountSection();
    await click(container, '＋ 添加网站规则');
    const draftSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="新规则出口绑定"]',
    );
    expect(draftSelect?.value).toBe('pool:p1');
    // The operator pokes the draft, backs out, then the workspace default changes.
    setValue(draftSelect!, 'direct');
    await click(container, '取消');
    const stealth = container.querySelector<HTMLElement>('[data-antibot-policy] [role="switch"]');
    await act(async () => {
      stealth?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    await click(container, '＋ 添加网站规则');
    expect(
      container.querySelector<HTMLSelectElement>('select[aria-label="新规则出口绑定"]')?.value,
    ).toBe('node:n1');
  });
  it('falls back to 本机直连 and clears the whole draft when the workspace default is dangling', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        settings: {
          workspaceId: 'w1',
          defaultEgress: { kind: 'node' as const, targetId: 'ghost-node' },
          headfulModeAck: false,
          humanizeDefault: false,
          updatedAt: '2026-03-01T00:00:00.000Z',
        },
      }),
    );
    const container = await mountSection();
    // Precondition: the policy bar itself flags the deleted default.
    expect(container.querySelector('[data-antibot-dangling-default="true"]')).not.toBeNull();

    const draftSelect = () =>
      container.querySelector<HTMLSelectElement>('select[aria-label="新规则出口绑定"]');
    const domainInput = () =>
      container.querySelector<HTMLInputElement>('input[aria-label="站点域名"]')!;
    const humanizeBox = () =>
      domainInput().parentElement!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

    await click(container, '＋ 添加网站规则');
    // A brand-new rule must never be born pointing at the deleted default: it starts on 本机直连,
    // and the dangling target is not even offered as a choice in this form.
    expect(draftSelect()?.value).toBe('direct');
    expect(draftSelect()?.querySelector('option[value="node:ghost-node"]')).toBeNull();

    // Dirty every draft field — invalid domain (inline error), a picked egress, 拟人 on.
    setValue(domainInput(), 'not-a-domain');
    await click(container, '添加规则');
    expect(h.putProxyRules).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('需包含点号');
    setValue(domainInput(), 'kuaishou.com');
    setValue(draftSelect()!, 'pool:p1');
    await act(async () => {
      humanizeBox().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(humanizeBox().checked).toBe(true);
    await click(container, '取消');

    // Reopening starts from a clean draft: the default-derived egress again (still 本机直连,
    // since the default is still dangling), an empty domain, no error, 拟人 off.
    await click(container, '＋ 添加网站规则');
    expect(draftSelect()?.value).toBe('direct');
    expect(domainInput().value).toBe('');
    expect(humanizeBox().checked).toBe(false);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('网络代理与反爬 · 主题', () => {
  it('is one markup in both themes and every class is a semantic token', async () => {
    h.getProxyOverview.mockResolvedValue(overviewFixture());
    const light = await mountSection();
    const lightHtml = light.innerHTML;
    document.documentElement.classList.add('dark');
    const dark = await mountSection();
    const darkHtml = dark.innerHTML;

    expect(darkHtml).toBe(lightHtml);
    expect(lightHtml).not.toMatch(/#[0-9a-fA-F]{3,8}/u);
    expect(lightHtml).not.toMatch(/rgb\(/u);
    for (const token of ['bg-surface-raised', 'text-text-primary', 'border-border']) {
      expect(lightHtml).toContain(token);
    }
  });
});

describe('R5 · 二次粘贴与切协议不残留凭据（P1-B）', () => {
  it('clears the previous username / password when the next pasted link carries none', async () => {
    const container = await mountSection();
    await click(container, '＋ 添加代理');
    setValue(
      container.querySelector('#proxy-node-paste')!,
      `socks5://user-name:shh@1.2.3.4:1080#带凭据节点`,
    );
    await click(container, '解析填入');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-user')?.value).toBe('user-name');

    setValue(container.querySelector('#proxy-node-paste')!, 'http://5.6.7.8:8080#无凭据节点');
    await click(container, '解析填入');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-user')?.value).toBe('');
    expect(container.querySelector<HTMLInputElement>('#proxy-node-secret')?.value).toBe('');

    await click(container, '保存代理');
    const request = h.createProxyNode.mock.calls[0]?.[0] as { credential?: unknown };
    expect(request.credential).toBeUndefined();
  });

  it('drops pasted extras when the protocol is switched by hand', async () => {
    const container = await mountSection();
    await click(container, '＋ 添加代理');
    setValue(
      container.querySelector('#proxy-node-paste')!,
      'vless://uuid-1234@vless.example.net:443?sni=example.com&type=ws#vless节点',
    );
    await click(container, '解析填入');
    const parsedKeys = container
      .querySelector('[data-extra-param-keys]')
      ?.getAttribute('data-extra-param-keys')
      ?.split(',');
    expect([...(parsedKeys ?? [])].sort()).toEqual(['sni', 'type', 'uuid']);

    // http understands no `extra` at all, so everything must go — including the VLESS uuid.
    setValue(container.querySelector('#proxy-node-protocol')!, 'http');
    expect(container.querySelector('[data-extra-param-keys]')).toBeNull();
    await click(container, '保存代理');
    const request = h.createProxyNode.mock.calls[0]?.[0] as { credential?: unknown };
    expect(request.credential).toBeUndefined();

    // vmess keeps only the keys vmess itself uses: `sni` survives, `uuid` must not.
    await click(container, '＋ 添加代理');
    setValue(
      container.querySelector('#proxy-node-paste')!,
      'vless://uuid-1234@vless.example.net:443?sni=example.com#again',
    );
    await click(container, '解析填入');
    setValue(container.querySelector('#proxy-node-protocol')!, 'vmess');
    const keys = container.querySelector('[data-extra-param-keys]')?.getAttribute(
      'data-extra-param-keys',
    );
    if (keys !== undefined && keys !== null) expect(keys.split(',')).not.toContain('uuid');
  });
});

describe('R5 · VLESS/VMess 轮换不被误拒（P1-C）', () => {
  it('accepts a pasted VLESS rotation link that carries its key in extra.uuid', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        nodes: [
          nodeFixture({ protocol: 'vless', host: 'vless.example.net', port: 443, remoteDns: true }),
        ],
      }),
    );
    const container = await mountSection();
    const edit = container.querySelector<HTMLButtonElement>(
      '[data-proxy-node-id="n1"] [data-proxy-action="edit"]',
    );
    await act(async () => {
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    setValue(
      container.querySelector('#proxy-node-paste')!,
      'vless://rotated-uuid@vless.example.net:443?sni=example.com#轮换',
    );
    await click(container, '解析填入');
    await click(container, '保存代理');

    // No inline refusal: the uuid is the credential, so a password box is not required.
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(h.updateProxyNode).toHaveBeenCalledTimes(1);
    const request = h.updateProxyNode.mock.calls[0]?.[1] as {
      credential?: { extra?: Record<string, string>; password?: string };
    };
    expect(request.credential?.extra?.['uuid']).toBe('rotated-uuid');
    expect(request.credential?.['password']).toBeUndefined();
  });
});

describe('R7 · 代理池表单的悬空网关与成员（P2）', () => {
  it('shows a dangling gateway node as a disabled option and keeps it on save', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        pools: [
          poolFixture({
            mode: 'dynamic_template',
            templateNodeId: 'ghost-node',
            sessionUsernameTemplate: 'user-session-{session}',
            nodes: [],
          }),
        ],
      }),
    );
    const container = await mountSection();
    const edit = container.querySelector<HTMLButtonElement>(
      '[data-proxy-pool-id="p1"] [data-proxy-action="edit"]',
    );
    await act(async () => {
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const gateway = container.querySelector<HTMLSelectElement>('#proxy-pool-gateway');
    expect(gateway?.value).toBe('ghost-node');
    const dangling = gateway?.querySelector<HTMLOptionElement>('option[value="ghost-node"]');
    expect(dangling?.disabled).toBe(true);
    expect(dangling?.textContent).toBe('已删除的代理（请重新指定）');
    expect(gateway?.className).toContain('text-danger-ink');
    expect(
      container.querySelector('[data-pool-dangling-gateway="true"]')?.textContent,
    ).toContain('已删除的网关节点');

    await click(container, '保存代理池');
    expect(h.updateProxyPool).toHaveBeenCalledTimes(1);
    const request = h.updateProxyPool.mock.calls[0]?.[1] as {
      templateNodeId?: string;
      mode?: string;
    };
    expect(request.templateNodeId).toBe('ghost-node');
    expect(request.mode).toBe('dynamic_template');
  });

  it('keeps a deleted pool member as a danger placeholder and only drops it when removed', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        pools: [
          poolFixture({
            nodes: [
              { nodeId: 'ghost-node', weight: 2, position: 0 },
              { nodeId: 'n1', weight: 1, position: 1 },
            ],
          }),
        ],
      }),
    );
    const container = await mountSection();
    const edit = container.querySelector<HTMLButtonElement>(
      '[data-proxy-pool-id="p1"] [data-proxy-action="edit"]',
    );
    await act(async () => {
      edit?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const placeholder = container.querySelector('[data-pool-dangling-member="ghost-node"]');
    expect(placeholder).not.toBeNull();
    expect(placeholder?.className).toContain('bg-danger-soft/20');
    expect(placeholder?.textContent).toContain('已删除的代理');
    // Read-only: no weight box for a node that no longer exists.
    expect(placeholder?.querySelector('input[type="number"]')).toBeNull();

    // Saving an unrelated edit preserves the dangling member untouched.
    setValue(container.querySelector('#proxy-pool-name')!, '改名后的池');
    await click(container, '保存代理池');
    const first = h.updateProxyPool.mock.calls[0]?.[1] as {
      nodes?: Array<{ nodeId: string; weight: number }>;
    };
    expect(first.nodes).toEqual([
      { nodeId: 'ghost-node', weight: 2 },
      { nodeId: 'n1', weight: 1 },
    ]);

    // Removing it is an explicit, visible action (in a fresh edit session, since the save closed
    // the modal).
    const editAgain = container.querySelector<HTMLButtonElement>(
      '[data-proxy-pool-id="p1"] [data-proxy-action="edit"]',
    );
    await act(async () => {
      editAgain?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const remove = container.querySelector<HTMLButtonElement>(
      '[aria-label="移除已删除的节点 ghost-node"]',
    );
    await act(async () => {
      remove?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-pool-dangling-member="ghost-node"]')).toBeNull();
    await click(container, '保存代理池');
    const second = h.updateProxyPool.mock.calls[1]?.[1] as {
      nodes?: Array<{ nodeId: string; weight: number }>;
    };
    expect(second.nodes).toEqual([{ nodeId: 'n1', weight: 1 }]);
  });
});

describe('R5 · 悬空 targetId 不再视觉误导（P1-D）', () => {
  it('shows a deleted rule target as a disabled option and danger-tones the row', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        rules: [
          ruleFixture({ id: 'r1', pattern: 'douyin.com', targetKind: 'node', targetId: 'ghost-node' }),
        ],
      }),
    );
    const container = await mountSection();
    const row = container.querySelector('[data-antibot-rule="douyin.com"]');
    expect(row?.getAttribute('data-antibot-dangling-exit')).toBe('true');
    expect(row?.className).toContain('bg-danger-soft/20');
    expect(row?.querySelector('[data-antibot-dangling-chip]')?.textContent).toContain('出口已删除');

    const select = row?.querySelector<HTMLSelectElement>('select');
    expect(select?.value).toBe('node:ghost-node');
    const dangling = select?.querySelector<HTMLOptionElement>('option[value="node:ghost-node"]');
    expect(dangling?.disabled).toBe(true);
    expect(dangling?.textContent).toBe('已删除的出口（请重新指定）');
    expect(select?.className).toContain('text-danger-ink');

    // An unrelated edit must not quietly rewrite the dangling target.
    const humanize = row?.querySelector<HTMLElement>('[role="switch"]');
    await act(async () => {
      humanize?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const sent = h.putProxyRules.mock.calls[0]?.[0] as Array<Record<string, unknown>>;
    // The existing row's id rides along so the route recognises the unchanged (dangling) rule
    // and lets the save through instead of re-validating it as a brand-new target.
    expect(sent[0]?.['id']).toBe('r1');
    expect(sent[0]?.['targetId']).toBe('ghost-node');
    expect(sent[0]?.['targetKind']).toBe('node');
  });

  it('shows a deleted global default as a disabled option plus a danger hint', async () => {
    h.getProxyOverview.mockResolvedValue(
      overviewFixture({
        settings: {
          workspaceId: 'w1',
          defaultEgress: { kind: 'node' as const, targetId: 'ghost-node' },
          headfulModeAck: false,
          humanizeDefault: false,
          updatedAt: '2026-03-01T00:00:00.000Z',
        },
      }),
    );
    const container = await mountSection();
    const select = container.querySelector<HTMLSelectElement>('#antibot-global-exit');
    expect(select?.value).toBe('node:ghost-node');
    const dangling = select?.querySelector<HTMLOptionElement>('option[value="node:ghost-node"]');
    expect(dangling?.disabled).toBe(true);
    expect(dangling?.textContent).toBe('已删除的出口（请重新指定）');
    expect(
      container.querySelector('[data-antibot-dangling-default="true"]')?.textContent,
    ).toContain('默认出口已删除');
  });
});

describe('测速失败阶段文案（ProxyProbeStage 九值）', () => {
  it('maps every stage to its own Chinese sentence and falls back for unknown values', () => {
    expect(describeTestFailure('dns')).toBe('DNS 解析失败');
    expect(describeTestFailure('tcp_connect')).toBe('无法连接代理端口');
    expect(describeTestFailure('tls')).toBe('TLS 握手失败');
    expect(describeTestFailure('auth')).toBe('代理认证失败');
    expect(describeTestFailure('proxy_handshake')).toBe('代理握手被拒');
    expect(describeTestFailure('probe_http')).toBe('代理探测请求失败');
    expect(describeTestFailure('timeout')).toBe('连接超时');
    expect(describeTestFailure('error')).toBe('探测失败');
    expect(describeTestFailure('ok')).toBe('探测通过');
    // Anything the table does not know (or no stage at all) is a blanket failure, never the raw
    // machine word.
    expect(describeTestFailure('unsupported')).toBe('探测失败');
    expect(describeTestFailure(undefined)).toBe('探测失败');
    const labels = new Set(
      (
        [
          'dns',
          'tcp_connect',
          'tls',
          'auth',
          'proxy_handshake',
          'probe_http',
          'timeout',
        ] as const
      ).map((stage) => describeTestFailure(stage)),
    );
    expect(labels.size).toBe(7);
  });
});

describe('设置中心 · 五个分区', () => {
  it('lists the proxy section between 网站账号 and 模型与外观 and opens it', async () => {
    const onSectionChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <SettingsCenter
          section="proxy"
          onSectionChange={onSectionChange}
          onClose={() => undefined}
          theme="light"
          onThemeChange={() => undefined}
          browserProfiles={[]}
          onReloadBrowserProfiles={() => undefined}
        />,
      );
    });
    await flush();

    const labels = Array.from(container.querySelectorAll('nav[aria-label="设置分组导航"] button')).map(
      (button) => button.textContent?.trim(),
    );
    expect(labels).toEqual([
      '环境变量',
      '网站账号',
      '网络代理与反爬',
      'MCP 服务器',
      '模型与外观',
      '存储与清理',
    ]);
    expect(container.querySelector('[data-antibot-settings="true"]')).not.toBeNull();

    await click(container, '存储与清理');
    expect(onSectionChange).toHaveBeenCalledWith('storage');
    await click(container, '网络代理与反爬');
    expect(onSectionChange).toHaveBeenCalledWith('proxy');
  });
});
describe('桌面端本地直连回退（Issue #184）', () => {
  it('shows the local-egress notice, disables tunnel choices and resets legacy config in one click', async () => {
    h.getProxyOverview.mockResolvedValueOnce(
      overviewFixture({
        localEgressOnly: true,
        rules: [ruleFixture({ targetKind: 'pool', targetId: 'p1', enabled: true })],
      }),
    );
    const container = await mountSection();

    expect(
      container.querySelector('[data-antibot-local-egress-notice="true"]')?.textContent,
    ).toContain('检测到旧代理配置，请一键重置或清理后再运行本地浏览器');

    const globalSelect = container.querySelector<HTMLSelectElement>('#antibot-global-exit');
    expect(globalSelect?.getAttribute('data-antibot-local-only')).toBe('true');
    expect(globalSelect?.querySelector<HTMLOptionElement>('option[value="pool:p1"]')?.disabled).toBe(
      true,
    );
    expect(globalSelect?.querySelector<HTMLOptionElement>('option[value="direct"]')?.disabled).toBe(
      false,
    );

    const ruleSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="douyin.com 出口绑定"]',
    );
    expect(ruleSelect?.querySelector<HTMLOptionElement>('option[value="pool:p1"]')?.disabled).toBe(
      true,
    );

    await act(async () => {
      buttonByText(container, '＋ 添加网站规则').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const draftSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="新规则出口绑定"]',
    );
    expect(draftSelect?.value).toBe('direct');
    expect(draftSelect?.querySelector<HTMLOptionElement>('option[value="pool:p1"]')?.disabled).toBe(
      true,
    );

    const resetButton = buttonByText(container, '一键重置为本机直连');
    await act(async () => {
      resetButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(h.putProxySettings).toHaveBeenCalledWith({ defaultEgress: { kind: 'direct' } });
    expect(h.putProxyRules).toHaveBeenCalledTimes(1);
    const savedRules = h.putProxyRules.mock.calls[0]?.[0] as Array<{
      targetKind: string;
      targetId: string | null;
    }>;
    expect(savedRules.length).toBe(1);
    expect(savedRules[0]?.targetKind).toBe('direct');
    expect(savedRules[0]?.targetId).toBeNull();

    const headful = container.querySelector('[data-antibot-stealth-badge]');
    expect(headful?.getAttribute('title')).toContain('以独立可见窗口模式启动，降低站点误判');
  });

  it('P1-15: one-click reset only rewrites enabled non-direct rules and preserves disabled rules', async () => {
    h.getProxyOverview.mockResolvedValueOnce(
      overviewFixture({
        localEgressOnly: true,
        rules: [
          ruleFixture({ id: 'r-enabled', targetKind: 'pool', targetId: 'p1', enabled: true }),
          ruleFixture({
            id: 'r-disabled',
            pattern: 'example.com',
            targetKind: 'node',
            targetId: 'n1',
            enabled: false,
            humanizePacing: true,
          }),
        ],
      }),
    );
    const container = await mountSection();
    expect(
      container.querySelector('[data-antibot-local-egress-notice="true"]')?.textContent,
    ).toContain('检测到旧代理配置，请一键重置或清理后再运行本地浏览器');
    expect(container.textContent).not.toContain('自动直连');
    await act(async () => {
      buttonByText(container, '一键重置为本机直连').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();
    const savedRules = h.putProxyRules.mock.calls[0]?.[0] as Array<{
      id?: string;
      pattern?: string;
      targetKind: string;
      targetId: string | null;
      enabled?: boolean;
      humanizePacing?: boolean;
    }>;
    expect(savedRules).toHaveLength(2);
    expect(savedRules[0]).toMatchObject({ id: 'r-enabled', targetKind: 'direct', targetId: null, enabled: true });
    expect(savedRules[1]).toMatchObject({
      id: 'r-disabled',
      pattern: 'example.com',
      targetKind: 'node',
      targetId: 'n1',
      enabled: false,
      humanizePacing: true,
    });
  });

  it('hides the reset button when local-only config is already direct', async () => {
    h.getProxyOverview.mockResolvedValueOnce(
      overviewFixture({
        localEgressOnly: true,
        settings: {
          workspaceId: 'w1',
          defaultEgress: { kind: 'direct' as const },
          headfulModeAck: true,
          humanizeDefault: false,
          updatedAt: '2026-03-01T00:00:00.000Z',
        },
        rules: [],
      }),
    );
    const container = await mountSection();
    expect(
      container.querySelector('[data-antibot-local-egress-notice="true"]')?.textContent,
    ).toContain('桌面端仅支持本机直连，代理与隧道转发已停用');
    expect(container.querySelector('[data-antibot-reset-local-egress="true"]')).toBeNull();
  });

  it('treats the desktop preload bridge as local-egress-only even without the overview flag', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    try {
      h.getProxyOverview.mockResolvedValueOnce(
        overviewFixture({
          settings: {
            workspaceId: 'w1',
            defaultEgress: { kind: 'direct' as const },
            headfulModeAck: true,
            humanizeDefault: false,
            updatedAt: '2026-03-01T00:00:00.000Z',
          },
          rules: [],
        }),
      );
      const container = await mountSection();
      expect(
        container.querySelector('[data-antibot-local-egress-notice="true"]')?.textContent,
      ).toContain('桌面端仅支持本机直连，代理与隧道转发已停用');
    } finally {
      Reflect.deleteProperty(window, 'secondloopDesktop');
    }
  });
});
