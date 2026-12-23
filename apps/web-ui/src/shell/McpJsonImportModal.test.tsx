// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpImportPreviewView } from './mcp-api.js';

const api = vi.hoisted(() => ({
  parseMcpImport: vi.fn(),
  applyMcpImport: vi.fn(),
}));

vi.mock('./mcp-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mcp-api.js')>();
  return { ...actual, ...api };
});

import { McpJsonImportModal } from './McpJsonImportModal.js';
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
});

async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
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
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

const PREVIEW: McpImportPreviewView = {
  total: 2,
  conflicts: 1,
  servers: [
    {
      name: 'notion',
      transport: 'streamable_http',
      description: 'Notion 官方',
      url: 'https://mcp.notion.com/mcp',
      envKeys: [],
      headerNames: ['Authorization'],
      hasSensitiveValues: true,
      conflict: false,
    },
    {
      name: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      envKeys: ['GITHUB_TOKEN'],
      headerNames: [],
      hasSensitiveValues: true,
      conflict: true,
      existingServerId: 's-existing',
    },
  ],
};

async function mount(): Promise<{
  container: HTMLDivElement;
  onApplied: ReturnType<typeof vi.fn>;
  onClose: ReturnType<typeof vi.fn>;
}> {
  const onApplied = vi.fn();
  const onClose = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<McpJsonImportModal onApplied={onApplied} onClose={onClose} />);
  });
  return { container, onApplied, onClose };
}

beforeEach(() => {
  api.parseMcpImport.mockReset();
  api.applyMcpImport.mockReset();
  api.parseMcpImport.mockResolvedValue(PREVIEW);
  api.applyMcpImport.mockResolvedValue({
    ok: true,
    imported: [
      { serverId: 'new-1', name: 'notion', originalName: 'notion', action: 'created' },
      { serverId: 'new-2', name: 'github-2', originalName: 'github', action: 'renamed' },
    ],
    skipped: [],
  });
});

describe('McpJsonImportModal', () => {
  it('traps focus inside the dialog and closes on Escape', async () => {
    const { container, onClose } = await mount();
    const dialog = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog.className).toContain('max-w-[560px]');
    expect(dialog.contains(document.activeElement)).toBe(true);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows a Chinese validation message when pasting nothing', async () => {
    const { container } = await mount();
    await act(async () => {
      buttonByText(container, '解析预览').click();
    });
    await flush();
    expect(api.parseMcpImport).not.toHaveBeenCalled();
    expect(container.textContent).toContain('请先粘贴 MCP 服务器配置 JSON');
  });

  it('parses, shows conflicts + checkbox preview, applies rename and reports results', async () => {
    const { container, onApplied } = await mount();
    const json = '{"mcpServers":{"notion":{"url":"https://mcp.notion.com/mcp"},"github":{"command":"npx"}}}';
    setInputValue(
      container.querySelector('textarea[aria-label="粘贴 MCP 服务器 JSON"]') as HTMLTextAreaElement,
      json,
    );
    await act(async () => {
      buttonByText(container, '解析预览').click();
    });
    await flush();

    expect(api.parseMcpImport).toHaveBeenCalledWith(json);
    expect(container.textContent).toContain('共解析出 2 个 MCP 服务器');
    expect(container.textContent).toContain('1 个与已有服务器同名');
    expect(container.textContent).toContain('同名冲突');
    expect(container.textContent).toContain('环境变量：GITHUB_TOKEN');
    expect(container.textContent).toContain('请求头：Authorization');
    expect(container.textContent).toContain('跳过同名');
    expect(container.textContent).toContain('覆盖同名');
    expect(container.textContent).toContain('重命名');

    const notionCheckbox = container.querySelector(
      'input[aria-label="导入 notion"]',
    ) as HTMLInputElement;
    expect(notionCheckbox.checked).toBe(true);
    await act(async () => {
      notionCheckbox.click();
    });

    const renameRadio = container.querySelector(
      'input[name="mcp-import-conflict"][value="rename"]',
    ) as HTMLInputElement;
    await act(async () => renameRadio.click());
    expect(renameRadio.checked).toBe(true);

    await act(async () => {
      buttonByText(container, '导入 1 个服务器').click();
    });
    await flush();

    expect(api.applyMcpImport).toHaveBeenCalledWith({
      json,
      selectedNames: ['github'],
      conflictResolution: 'rename',
    });
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('导入完成');
    expect(container.textContent).toContain('github-2');
    expect(container.textContent).toContain('重命名');
  });

  it('shows the Chinese parse error from the server', async () => {
    api.parseMcpImport.mockRejectedValue(
      new McpHttpError(400, 'mcp_validation_error', 'JSON 解析失败，请检查粘贴内容是否为合法的 JSON。'),
    );
    const { container } = await mount();
    setInputValue(
      container.querySelector('textarea[aria-label="粘贴 MCP 服务器 JSON"]') as HTMLTextAreaElement,
      '{bad json',
    );
    await act(async () => {
      buttonByText(container, '解析预览').click();
    });
    await flush();
    const alert = container.querySelector('[role="alert"][aria-live="assertive"]');
    expect(alert?.textContent).toContain('JSON 解析失败');
  });
});
