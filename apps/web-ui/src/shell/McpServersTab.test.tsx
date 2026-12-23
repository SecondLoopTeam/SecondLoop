// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpServerView, McpToolView } from './mcp-api.js';

/**
 * Behavioural lock for 设置中心 · MCP 服务器 (Issue #89 WP3).
 *
 * The repo deliberately has no @testing-library/react (see app-wiring.test.ts), so these
 * follow the existing convention: react-dom/client + act under happy-dom against a mocked
 * `mcp-api` module. Every assertion drives the real components an operator uses.
 */

const api = vi.hoisted(() => ({
  listMcpServers: vi.fn(),
  listMcpTools: vi.fn(),
  testMcpServer: vi.fn(),
  setMcpToolEnabled: vi.fn(),
  createMcpServer: vi.fn(),
  updateMcpServer: vi.fn(),
  deleteMcpServer: vi.fn(),
  setMcpServerEnabled: vi.fn(),
  startMcpOAuth: vi.fn(),
}));

vi.mock('./mcp-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mcp-api.js')>();
  return { ...actual, ...api };
});

import { McpServersTab } from './McpServersTab.js';
import { McpHttpError } from './mcp-api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function serverFixture(over: Partial<McpServerView> = {}): McpServerView {
  return {
    id: 's1',
    workspaceId: 'w1',
    scope: 'workspace',
    name: 'Notion 官方 MCP',
    description: '查询与更新团队 Notion 知识库页面与数据库记录',
    transport: 'streamable_http',
    config: { transport: 'streamable_http', url: 'https://mcp.notion.com/mcp', enabled: true },
    credentialRefs: [],
    enabled: true,
    version: 3,
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T00:00:00.000Z',
    toolCount: { total: 12, enabled: 10 },
    authorization: {
      connectionId: 'conn-1',
      status: 'authorized',
      expiresAt: '2027-01-01T00:00:00.000Z',
    },
    status: 'ready',
    ...over,
  };
}

function githubServer(): McpServerView {
  return serverFixture({
    id: 's2',
    name: 'GitHub 本地 MCP',
    description: '检索 Issue 与代码库文件',
    transport: 'stdio',
    config: {
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      enabled: true,
    },
    toolCount: { total: 8, enabled: 6 },
    authorization: null,
    status: 'ready',
  });
}

function feishuExpiredServer(): McpServerView {
  return serverFixture({
    id: 's3',
    name: '飞书文档 MCP',
    description: '读写飞书云文档',
    toolCount: { total: 6, enabled: 4 },
    authorization: { connectionId: 'conn-3', status: 'expired' },
    status: 'needs-auth',
  });
}

function toolFixture(over: Partial<McpToolView> = {}): McpToolView {
  return {
    name: 'query_database',
    description: '按条件检索数据库记录',
    readOnlyHint: true,
    dangerousHint: false,
    enabled: true,
    ...over,
  };
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const matches = Array.from(container.querySelectorAll('button')).filter(
    (button) => button.textContent?.trim() === text,
  );
  if (matches.length === 0) throw new Error(`button not found: ${text}`);
  const visible = matches.find((button) => button.offsetParent !== null);
  return (visible ?? matches[0]) as HTMLButtonElement;
}

function clickButton(container: ParentNode, text: string): void {
  const button = buttonByText(container, text);
  act(() => button.click());
}

async function mount(focusServerId?: string): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <McpServersTab {...(focusServerId === undefined ? {} : { focusServerId })} />,
    );
  });
  await flush();
  return container;
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.listMcpServers.mockResolvedValue({ servers: [serverFixture()] });
  api.listMcpTools.mockResolvedValue({
    tools: [
      toolFixture(),
      toolFixture({
        name: 'delete_block',
        description: '删除指定内容块',
        readOnlyHint: undefined,
        dangerousHint: true,
        enabled: true,
      }),
    ],
  });
  api.testMcpServer.mockResolvedValue({ ok: true, durationMs: 120, tools: [], status: 'ready' });
  api.setMcpToolEnabled.mockImplementation(async (_id: string, name: string, enabled: boolean) => ({
    tool: toolFixture({ name, enabled }),
  }));
  api.createMcpServer.mockResolvedValue({ server: serverFixture({ id: 'new' }) });
  api.updateMcpServer.mockResolvedValue({ server: serverFixture() });
  api.deleteMcpServer.mockResolvedValue({ ok: true, deleted: true });
  api.setMcpServerEnabled.mockImplementation(async (_id: string, enabled: boolean) => ({
    server: serverFixture({ enabled }),
  }));
  api.startMcpOAuth.mockResolvedValue({
    authorizationUrl: 'https://auth.example.com/authorize',
    state: 'state-1',
    redirectUri: 'http://127.0.0.1/api/mcp/oauth/callback',
  });
});

describe('McpServersTab · 空态与列表', () => {
  it('shows the empty state with 新建 / 粘贴 JSON 导入 and opens the shared SideFormDrawer', async () => {
    api.listMcpServers.mockResolvedValue({ servers: [] });
    const container = await mount();
    const empty = container.querySelector('section[aria-label="还没有接入 MCP 服务器"]') as HTMLElement;
    expect(empty).not.toBeNull();
    expect(empty.textContent).toContain('连接 Notion、GitHub、飞书等 MCP 服务');
    expect(Array.from(empty.querySelectorAll('button')).map((b) => b.textContent?.trim())).toEqual([
      '粘贴 JSON 导入',
      '新建 MCP 服务器',
    ]);

    await act(async () => {
      buttonByText(empty, '新建 MCP 服务器').click();
    });
    const panel = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.className).toContain('w-[460px]');
    expect(container.querySelector('#mcp-server-drawer-title')?.textContent).toBe('新建 MCP 服务器');
    expect(panel.contains(document.activeElement)).toBe(true);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
  });

  it('renders type badges, status lights, tool counts and the stdio command', async () => {
    api.listMcpServers.mockResolvedValue({
      servers: [serverFixture(), githubServer(), feishuExpiredServer()],
    });
    const container = await mount();
    expect(container.textContent).toContain('Notion 官方 MCP');
    expect(container.textContent).toContain('已就绪 · OAuth 已授权');
    expect(container.textContent).toContain('已就绪');
    expect(container.textContent).toContain('授权已过期');
    expect(container.textContent).toContain('已启用 10 / 共 12 个工具');
    expect(container.textContent).toContain('已启用 6 / 共 8 个工具');
    expect(container.textContent).toContain('npx -y @modelcontextprotocol/server-github');
    expect(container.textContent).toContain('本地命令');
    expect(container.textContent).toContain('远程');
    expect(buttonByText(container, '重新授权')).toBeTruthy();
    const toggle = container.querySelector('button[aria-label="启用 Notion 官方 MCP"]');
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
  });

  it('shows the disable confirmation and the server affectedWorkflows warning after PATCH', async () => {
    api.setMcpServerEnabled.mockResolvedValue({
      server: serverFixture({ enabled: false, status: 'disabled' }),
      warning: '该 MCP 服务器仍被 1 个工作流引用（内容发布工作流），停用后这些步骤将无法运行。',
      affectedWorkflows: [{ graphId: 'g1', graphName: '内容发布工作流' }],
    });
    const container = await mount();
    const toggle = container.querySelector(
      'button[aria-label="启用 Notion 官方 MCP"]',
    ) as HTMLButtonElement;
    await act(async () => toggle.click());
    expect(container.textContent).toContain('确认停用 Notion 官方 MCP？');
    await act(async () => {
      buttonByText(container, '仍要停用').click();
    });
    await flush();
    expect(api.setMcpServerEnabled).toHaveBeenCalledWith('s1', false, 3);
    const dialogs = Array.from(container.querySelectorAll('[role="alertdialog"]'));
    expect(dialogs.some((d) => d.textContent?.includes('已停用 Notion 官方 MCP'))).toBe(true);
    expect(container.textContent).toContain('内容发布工作流');
  });

  it('shows the card connectivity soft failure in readable Chinese', async () => {
    api.testMcpServer.mockResolvedValue({
      ok: false,
      durationMs: 120,
      tools: [],
      status: 'error',
      reason: 'connect ECONNREFUSED 127.0.0.1:9',
    });
    const container = await mount();
    await act(async () => {
      buttonByText(container, '测通刷新').click();
    });
    await flush();
    expect(container.textContent).toContain('连接失败 · 120ms');
    expect(container.textContent).toContain('连接被拒绝，请检查目标服务是否已启动');
  });
});

describe('McpServersTab · 编辑抽屉、工具开关与 CAS', () => {
  it('reuses SideFormDrawer, toggles a tool via PATCH and saves with expectedVersion', async () => {
    const container = await mount();
    clickButton(container, '编辑');
    await flush();
    const panel = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(panel.className).toContain('w-[460px]');
    expect(container.querySelector('#mcp-server-drawer-title')?.textContent).toBe('编辑 MCP 服务器');
    expect(panel.textContent).toContain('MCP 服务器');
    expect(buttonByText(panel, '删除服务器')).toBeTruthy();
    expect(panel.textContent).toContain('query_database');
    expect(panel.textContent).toContain('只读');
    expect(panel.textContent).toContain('可能修改数据');

    const toolSwitch = panel.querySelector(
      'button[aria-label="允许 AI 使用 delete_block"]',
    ) as HTMLButtonElement;
    await act(async () => toolSwitch.click());
    await flush();
    expect(api.setMcpToolEnabled).toHaveBeenCalledWith('s1', 'delete_block', false);
    expect(
      panel.querySelector('button[aria-label="允许 AI 使用 delete_block"]')?.getAttribute('aria-checked'),
    ).toBe('false');

    setInputValue(container.querySelector('#mcp-name') as HTMLInputElement, 'Notion 新版');
    await act(async () => {
      buttonByText(panel, '保存').click();
    });
    await flush();
    expect(api.updateMcpServer).toHaveBeenCalledTimes(1);
    const [id, body] = api.updateMcpServer.mock.calls[0] as [string, Record<string, unknown>];
    expect(id).toBe('s1');
    expect(body['name']).toBe('Notion 新版');
    expect(body['expectedVersion']).toBe(3);
    expect((body['config'] as Record<string, unknown>)['url']).toBe('https://mcp.notion.com/mcp');
    expect(container.querySelector('#mcp-server-drawer-title')).toBeNull();
  });

  it('shows a Chinese conflict message when PUT hits a version CAS conflict', async () => {
    api.updateMcpServer.mockRejectedValue(
      new McpHttpError(
        409,
        'mcp_version_conflict',
        'MCP 服务器配置已被其他操作更新（期望版本 3，当前版本 4），请刷新后重试。',
      ),
    );
    const container = await mount();
    clickButton(container, '编辑');
    await flush();
    await act(async () => {
      buttonByText(container, '保存').click();
    });
    await flush();
    const alert = container.querySelector('[role="alert"][aria-live="assertive"]');
    expect(alert?.textContent).toContain('MCP 服务器配置已被其他操作更新');
    expect(container.querySelector('#mcp-server-drawer-title')).not.toBeNull();
  });

  it('shows a Chinese failure from the drawer 测试连接并拉取工具 action', async () => {
    api.testMcpServer.mockResolvedValue({
      ok: false,
      durationMs: 180,
      tools: [],
      status: 'needs-auth',
      reason: 'MCP 服务器鉴权失败（HTTP 401）：请检查 API Key / 请求头凭据，或重新完成 OAuth 授权。',
    });
    const container = await mount();
    clickButton(container, '编辑');
    await flush();
    await act(async () => {
      buttonByText(container, '测试连接并拉取工具').click();
    });
    await flush();
    expect(container.textContent).toContain('连接失败 · 180ms');
    expect(container.textContent).toContain('MCP 服务器鉴权失败（HTTP 401）');
  });

  it('saves header {{env:KEY}} references without sending a plaintext credential', async () => {
    const container = await mount();
    clickButton(container, '编辑');
    await flush();
    const headersRadio = container.querySelector('input[value="headers"]') as HTMLInputElement;
    await act(async () => headersRadio.click());
    const valueInput = container.querySelector(
      'input[aria-label="请求头 Authorization 值"]',
    ) as HTMLInputElement;
    setInputValue(valueInput, '{{env:OPENAI_KEY}}');
    await act(async () => {
      buttonByText(container, '保存').click();
    });
    await flush();
    const [, body] = api.updateMcpServer.mock.calls[0] as [string, Record<string, unknown>];
    const config = body['config'] as Record<string, unknown>;
    expect(config['headersRefs']).toEqual({
      Authorization: { kind: 'env', key: 'OPENAI_KEY' },
    });
    expect(body['credentialRefs']).toEqual([{ slot: 'header:Authorization', kind: 'env' }]);
    expect(JSON.stringify(body)).not.toContain('OPENAI_KEY_VALUE');
  });

  it('accepts a differently named stdio env binding and shows target ← source clearly', async () => {
    api.listMcpServers.mockResolvedValue({
      servers: [
        serverFixture({
          ...githubServer(),
          credentialRefs: [{ slot: 'env:GITHUB_TOKEN', kind: 'env', envKey: 'GITHUB_PAT' }],
        }),
      ],
    });
    const container = await mount();
    clickButton(container, '编辑');
    await flush();
    expect(container.textContent).toContain('注入目标 GITHUB_TOKEN ← 源变量 GITHUB_PAT');

    clickButton(container, '本地命令（stdio）');
    await flush();
    setInputValue(
      container.querySelector('input[aria-label="环境变量 GITHUB_TOKEN 值"]') as HTMLInputElement,
      '{{env:GITHUB_PAT_2}}',
    );
    await act(async () => {
      buttonByText(container, '保存').click();
    });
    await flush();
    const [, body] = api.updateMcpServer.mock.calls[0] as [string, Record<string, unknown>];
    expect(body['credentialRefs']).toEqual([
      { slot: 'env:GITHUB_TOKEN', kind: 'env', envKey: 'GITHUB_PAT_2' },
    ]);
    expect(JSON.stringify(body)).not.toContain('GITHUB_PAT_2_VALUE');
  });

  it('highlights the server the pre-run check asked to locate', async () => {
    api.listMcpServers.mockResolvedValue({ servers: [serverFixture(), githubServer()] });
    const container = await mount('s2');
    const focused = container.querySelector('[data-mcp-server-id="s2"]');
    expect(focused?.getAttribute('data-mcp-focused')).toBe('true');
    expect(container.querySelector('[data-mcp-server-id="s1"]')?.getAttribute('data-mcp-focused')).toBeNull();
  });

  it('switches to stdio in place and vaults a literal env secret before POST', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ vaultId: 'mcp.vault', version: 1, filled: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    api.listMcpServers.mockResolvedValue({ servers: [] });
    const container = await mount();
    clickButton(container, '新建 MCP 服务器');
    await act(async () => {
      buttonByText(container, '本地命令（stdio）').click();
    });
    expect(container.querySelector('#mcp-url')).toBeNull();
    expect(container.querySelector('#mcp-command')).not.toBeNull();
    expect(container.textContent).toContain('本地命令将在本机后台运行，请仅接入您信任的 MCP 服务');

    setInputValue(container.querySelector('#mcp-name') as HTMLInputElement, '本地 GitHub');
    setInputValue(container.querySelector('#mcp-command') as HTMLInputElement, 'npx');
    clickButton(container, '添加参数');
    setInputValue(container.querySelector('input[aria-label="参数 1"]') as HTMLInputElement, '-y');
    clickButton(container, '添加变量');
    setInputValue(
      container.querySelector('input[aria-label="环境变量名称 1"]') as HTMLInputElement,
      'GITHUB_TOKEN',
    );
    setInputValue(
      container.querySelector('input[aria-label="环境变量 GITHUB_TOKEN 值"]') as HTMLInputElement,
      'ghp_secret_value',
    );
    await act(async () => {
      buttonByText(container, '保存').click();
    });
    await flush(12);

    expect(fetchSpy).toHaveBeenCalled();
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/workbench/secrets/mcp.');
    expect(init.method).toBe('PUT');
    expect(String(init.body)).toContain('ghp_secret_value');
    expect(api.createMcpServer).toHaveBeenCalledTimes(1);
    const [body] = api.createMcpServer.mock.calls[0] as [Record<string, unknown>];
    const config = body['config'] as Record<string, unknown>;
    expect(config['transport']).toBe('stdio');
    expect(config['command']).toBe('npx');
    expect(config['args']).toEqual(['-y']);
    const refs = body['credentialRefs'] as Array<Record<string, unknown>>;
    expect(refs).toHaveLength(1);
    expect(refs[0]?.['slot']).toBe('env:GITHUB_TOKEN');
    expect(refs[0]?.['kind']).toBe('vault');
    expect(String(refs[0]?.['vaultId'])).toMatch(/^mcp\./);
    expect(JSON.stringify(body)).not.toContain('ghp_secret_value');
  });
});

describe('McpServersTab · 删除引用保护 409', () => {
  it('opens the centred blocked dialog listing affected workflows with no force-delete', async () => {
    api.deleteMcpServer.mockRejectedValue(
      new McpHttpError(
        409,
        'mcp_server_referenced',
        '该 MCP 服务器仍被 1 个工作流引用（内容发布工作流），请先解除引用后再删除。',
        [{ graphId: 'g1', graphName: '内容发布工作流' }],
      ),
    );
    const container = await mount();
    const deleteButton = container.querySelector(
      'button[aria-label="删除 Notion 官方 MCP"]',
    ) as HTMLButtonElement;
    act(() => deleteButton.click());
    await act(async () => {
      buttonByText(container, '删除').click();
    });
    await flush();

    expect(api.deleteMcpServer).toHaveBeenCalledWith('s1');
    const dialog = container.querySelector('[role="alertdialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('无法删除 MCP 服务器 Notion 官方 MCP');
    expect(dialog.textContent).toContain('内容发布工作流');
    const labels = Array.from(dialog.querySelectorAll('button')).map((button) =>
      button.textContent?.trim(),
    );
    expect(labels).toEqual(['知道了']);
  });
});
