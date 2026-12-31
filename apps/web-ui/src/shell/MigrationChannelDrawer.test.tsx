// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  EnvironmentVariableMeta,
  MigrationChannelStatus,
} from '@secondloop/core';
import {
  MigrationChannelDrawer,
  type MigrationChannelDrawerProps,
} from './MigrationChannelDrawer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function status(over: Partial<MigrationChannelStatus> = {}): MigrationChannelStatus {
  return {
    enabled: true,
    port: 54321,
    baseUrl: 'http://127.0.0.1:54321',
    scope: { mode: 'create_only' },
    allowedGraphIds: [],
    connected: true,
    activeTrialCount: 0,
    trialAttempts: 0,
    consecutiveFailures: 0,
    trialCircuitOpen: false,
    recentActivities: [],
    migratedWorkflows: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function secretMeta(over: Partial<EnvironmentVariableMeta> = {}): EnvironmentVariableMeta {
  return {
    key: 'XHS_API_TOKEN',
    scope: 'workspace',
    kind: 'secret',
    status: 'ready',
    filled: true,
    deliveryMode: 'sandbox_env',
    version: 2,
    updatedAt: '2026-01-01T00:00:00.000Z',
    updatedBy: { type: 'user', actorId: 'operator' },
    ...over,
  };
}

function baseProps(
  over: Partial<MigrationChannelDrawerProps> = {},
): MigrationChannelDrawerProps {
  return {
    status: status(),
    guideText: '# SecondLoop 导入指导\n连接地址：http://127.0.0.1:54321',
    onClose: vi.fn(),
    onStartChannel: vi.fn(async () => undefined),
    onStopChannel: vi.fn(async () => undefined),
    onResetCircuit: vi.fn(async () => undefined),
    onImportFromClipboard: vi.fn(async (targetKey: string) => ({
      targetKey,
      kind: 'secret' as const,
      status: 'ready' as const,
      filled: true as const,
      clipboardStillContainsSecret: true as const,
    })),
    onSubmitSecret: vi.fn(async () => ({ ok: true as const, variable: secretMeta() })),
    onOpenWorkflow: vi.fn(),
    onRefreshSecrets: vi.fn(),
    ...over,
  };
}

async function mount(
  over: Partial<MigrationChannelDrawerProps> = {},
): Promise<{
  container: HTMLDivElement;
  props: MigrationChannelDrawerProps;
  rerender: (next: Partial<MigrationChannelDrawerProps>) => Promise<void>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  let props = baseProps(over);
  await act(async () => {
    root.render(<MigrationChannelDrawer {...props} />);
  });
  const rerender = async (next: Partial<MigrationChannelDrawerProps>): Promise<void> => {
    props = { ...props, ...next };
    await act(async () => {
      root.render(<MigrationChannelDrawer {...props} />);
    });
  };
  return { container, props, rerender };
}

async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => (button.textContent ?? '').trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match as HTMLButtonElement;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function pressEnter(input: HTMLInputElement): void {
  input.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  );
}

describe('MigrationChannelDrawer · M2 waiting / M3 active / M4 closed', () => {
  it('M2 waiting state: copy feedback, collapsed guide preview and waiting activity card', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const { container, props } = await mount({
      status: status({
        recentActivities: [
          {
            id: 'connected-1',
            kind: 'connected',
            message: '外部助手已连接',
            timestamp: '2026-01-01T12:34:00.000Z',
          },
        ],
      }),
      guideText: '# 迁移导入指导\nENDPOINT=http://127.0.0.1:54321',
    });

    expect(container.textContent).toContain('从外部助手迁移');
    expect(container.querySelector('[data-migration-status="enabled"]')?.textContent).toContain(
      '通道已开启 · 重启自动关闭',
    );
    expect(container.querySelector('[data-migration-scope="create_only"]')?.textContent).toContain(
      '仅限本次新迁移工作流',
    );
    expect(container.textContent).toContain('1. 已自动打开本机临时通道并生成导入指导');
    const supported = Array.from(container.querySelectorAll('p')).find((p) =>
      p.textContent?.includes('支持 Claude Code、Codex、Cursor、Orca 等外部助手'),
    );
    expect(supported?.className).toContain('text-text-secondary');
    expect(container.querySelector('[data-migration-guidance="full"]')).not.toBeNull();
    expect(container.querySelector('[data-migration-guidance="compact"]')).toBeNull();
    expect(container.textContent).toContain('正在等待外部助手接入…');

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-migration-toggle-preview="true"]',
    );
    expect(toggle?.className).toContain('min-h-[28px]');
    expect(toggle?.className).toContain('py-1');
    expect(container.querySelector('[data-migration-guide-preview="true"]')).toBeNull();
    await click(toggle!);
    expect(container.querySelector('[data-migration-guide-preview="true"]')?.textContent).toContain(
      'ENDPOINT=http://127.0.0.1:54321',
    );
    await click(toggle!);
    expect(container.querySelector('[data-migration-guide-preview="true"]')).toBeNull();

    const primaryCopy = container.querySelector<HTMLButtonElement>(
      '[data-migration-copy-guide="primary"]',
    );
    await click(primaryCopy!);
    await flush();
    expect(writeText).toHaveBeenCalledWith('# 迁移导入指导\nENDPOINT=http://127.0.0.1:54321');
    expect(container.querySelector('[data-migration-copy-guide="primary"]')?.textContent).toContain(
      '已复制导入指导',
    );
    expect(buttonByText(container, '✓ 已复制导入指导')).toBeDefined();
    await click(buttonByText(container, '关闭通道'));
    expect(props.onStopChannel).toHaveBeenCalledTimes(1);
  });

  it('M2 waiting to M3 active transition shows compact guidance and hides it again when closed', async () => {
    const { container, rerender } = await mount({
      status: status({
        recentActivities: [
          {
            id: 'connected-1',
            kind: 'connected',
            message: '外部助手已连接',
            timestamp: '2026-01-01T12:34:00.000Z',
          },
        ],
      }),
    });
    expect(container.querySelector('[data-migration-guidance="full"]')).not.toBeNull();

    await rerender({
      status: status({
        migratedWorkflows: [
          {
            graphId: 'g1',
            title: '小红书图文自动发布',
            stepCount: 3,
            updatedAt: '2026-01-01T12:35:00.000Z',
          },
        ],
        recentActivities: [
          {
            id: 'a1',
            kind: 'workflow_created',
            message: '已创建迁移工作流 小红书图文自动发布',
            timestamp: '2026-01-01T12:35:00.000Z',
          },
        ],
      }),
    });
    expect(container.querySelector('[data-migration-guidance="compact"]')).not.toBeNull();
    expect(container.querySelector('[data-migration-guidance="full"]')).toBeNull();
    expect(container.textContent).not.toContain('正在等待外部助手接入');

    await rerender({
      status: status({
        enabled: false,
        createdAt: null,
        scope: { mode: 'create_only' },
      }),
    });
    expect(container.textContent).toContain('本机迁移通道已关闭');
    expect(container.querySelector('[data-migration-guidance]')).toBeNull();
  });

  it('M3 active state renders activities, workflow card, pending/ready secrets and security hint', async () => {
    const { container, props } = await mount({
      status: status({
        migratedWorkflows: [
          {
            graphId: 'g1',
            title: '小红书图文自动发布',
            stepCount: 3,
            updatedAt: '2026-01-01T12:35:00.000Z',
          },
        ],
        recentActivities: [
          {
            id: 'a1',
            kind: 'workflow_created',
            message: '已创建迁移工作流 小红书图文自动发布',
            timestamp: '2026-01-01T12:35:00.000Z',
          },
          {
            id: 'a2',
            kind: 'trial_step',
            message: '正在试跑第 2 步：生成文案',
            timestamp: '2026-01-01T12:36:00.000Z',
          },
          {
            id: 'a3',
            kind: 'trial_waiting_human',
            message: '等待人工确认登录',
            timestamp: '2026-01-01T12:37:00.000Z',
          },
        ],
      }),
      pendingSecrets: [
        {
          key: 'XHS_API_TOKEN',
          description: '用于调用小红书接口',
          version: 2,
        },
      ],
      readySecrets: [
        {
          key: 'OPENAI_API_KEY',
          description: '用于文案润色步骤',
          version: 4,
        },
      ],
    });

    const activityCard = container.querySelector('[data-migration-activity-card="true"]');
    const activityHeader = container.querySelector('[data-migration-activity-header="true"]');
    expect(activityHeader?.textContent).toContain('实时迁移动态');
    expect(activityHeader?.textContent).toContain('外部助手已连接');
    expect(activityCard?.className).toContain('bg-surface-raised');
    expect(activityCard?.className).not.toContain('bg-surface ');
    expect(container.textContent).not.toContain('迁移已连接');
    expect(container.textContent).not.toContain('迁移进行中');
    expect(container.textContent).not.toContain('外部助手已连接，正在同步');
    expect(container.textContent).toContain('已创建迁移工作流 小红书图文自动发布');
    const timed = Array.from(container.querySelectorAll('span')).find((span) =>
      span.textContent?.includes(':35') || span.textContent?.includes(':36'),
    );
    expect(timed?.className).toContain('tabular-nums');

    const workflowButton = container.querySelector<HTMLButtonElement>(
      '[data-migration-open-workflow="g1"]',
    );
    expect(workflowButton?.textContent).toContain('小红书图文自动发布（3 个步骤）');
    expect(workflowButton?.textContent).toContain('前往画布 →');
    const goToCanvas = Array.from(workflowButton?.querySelectorAll('span') ?? []).find(
      (span) => span.textContent?.trim() === '前往画布 →',
    );
    expect(goToCanvas?.className.split(/\s+/u)).toContain('text-accent-ink');
    expect(goToCanvas?.className.split(/\s+/u)).not.toContain('text-accent');
    await click(workflowButton!);
    expect(props.onOpenWorkflow).toHaveBeenCalledWith('g1');

    expect(container.querySelector('[data-migration-secrets="true"]')).not.toBeNull();
    expect(container.textContent).toContain('待补齐密钥');
    expect(container.textContent).toContain('1 项待填');
    const variable = Array.from(container.querySelectorAll('span')).find(
      (span) => span.textContent === 'XHS_API_TOKEN',
    );
    expect(variable?.className).toContain('min-w-0');
    expect(variable?.className).toContain('break-all');
    expect(variable?.className).not.toContain('truncate');
    const description = Array.from(container.querySelectorAll('span')).find(
      (span) => span.textContent === '用于调用小红书接口',
    );
    expect(description?.className).toContain('min-w-0');
    expect(description?.className).toContain('break-words');
    expect(description?.className).not.toContain('truncate');

    const input = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(input).not.toBeNull();
    expect(input?.placeholder).toBe('粘贴或输入密钥');
    expect(input?.className).toContain('focus:ring-2');
    expect(input?.className).toContain('bg-surface-raised');
    const secretsSection = container.querySelector('[data-migration-secrets="true"]');
    expect(secretsSection?.className).toContain('bg-surface-raised');
    expect(container.querySelector('[data-migration-clipboard-import="XHS_API_TOKEN"]')?.textContent).toBe(
      '从剪贴板安全粘贴',
    );
    expect(
      container.querySelector('[data-migration-secret-ready="OPENAI_API_KEY"]')?.textContent,
    ).toContain('✓ 已就绪');
    expect(
      (container.textContent ?? '').split('密钥直接加密存入本机，不经过外部助手').length - 1,
    ).toBe(1);
    expect(container.textContent).not.toContain('有效期');
    expect(container.textContent).not.toContain('权限档位');
    expect(container.textContent).not.toContain('MCP');
    expect(container.textContent).not.toContain('云端设置');
  });

  it('wraps long migration activity text without truncation and top-aligns the row', async () => {
    const longMessage = '已盲导入敏感变量 HUNYUAN_IMAGE_API_ACCESS_TOKEN';
    const { container } = await mount({
      status: status({
        recentActivities: [
          {
            id: 'a-long-secret',
            kind: 'secret_imported',
            message: longMessage,
            timestamp: '2026-01-01T12:35:00.000Z',
          },
        ],
      }),
    });
    const row = container.querySelector<HTMLElement>('[data-migration-activity-row="true"]');
    expect(row).not.toBeNull();
    expect(row?.className.split(/\s+/u)).toContain('items-start');
    const message = Array.from(row?.querySelectorAll('span') ?? []).find(
      (span) => span.textContent === longMessage,
    );
    expect(message?.textContent).toBe(longMessage);
    expect(message?.className.split(/\s+/u)).toContain('min-w-0');
    expect(message?.className.split(/\s+/u)).toContain('flex-1');
    expect(message?.className.split(/\s+/u)).toContain('break-words');
    expect(message?.className.split(/\s+/u)).not.toContain('truncate');
  });

  it('hides the pending-secrets section when there are no pending or ready rows', async () => {
    const { container } = await mount({
      status: status({
        migratedWorkflows: [
          {
            graphId: 'g1',
            title: '只有流程',
            stepCount: 2,
            updatedAt: '2026-01-01T12:35:00.000Z',
          },
        ],
        recentActivities: [
          {
            id: 'a1',
            kind: 'workflow_created',
            message: '已创建迁移工作流 只有流程',
            timestamp: '2026-01-01T12:35:00.000Z',
          },
        ],
      }),
      pendingSecrets: [],
      readySecrets: [],
    });
    expect(container.querySelector('[data-migration-secrets="true"]')).toBeNull();
    expect(container.textContent).not.toContain('待补齐密钥');
  });

  it('M4 closed state explains impact, lists last migration and offers reopen without copy controls', async () => {
    const { container, props } = await mount({
      status: status({
        enabled: false,
        createdAt: null,
        migratedWorkflows: [
          {
            graphId: 'g-last',
            title: '上次迁移流程',
            stepCount: 3,
            updatedAt: '2026-01-01T12:35:00.000Z',
          },
        ],
      }),
    });
    expect(container.querySelector('[data-migration-status="closed"]')?.textContent).toContain(
      '通道已关闭',
    );
    expect(container.querySelector('[data-migration-closed-card="true"]')?.textContent).toContain(
      '本机迁移通道已关闭',
    );
    expect(container.textContent).toContain('已迁移到 SecondLoop 的工作流和密钥不受影响');
    expect(container.textContent).not.toContain('复制导入指导');
    expect(container.textContent).not.toContain('待补齐密钥');
    expect(container.textContent).toContain('上次迁移');
    const last = container.querySelector<HTMLButtonElement>(
      '[data-migration-open-workflow="g-last"]',
    );
    expect(last?.textContent).toContain('上次迁移流程 · 已同步 3 个步骤');
    expect(last?.textContent).toContain('打开画布 →');
    const openCanvas = Array.from(last?.querySelectorAll('span') ?? []).find(
      (span) => span.textContent?.trim() === '打开画布 →',
    );
    expect(openCanvas?.className.split(/\s+/u)).toContain('text-accent-ink');
    expect(openCanvas?.className.split(/\s+/u)).not.toContain('text-accent');
    await click(last!);
    expect(props.onOpenWorkflow).toHaveBeenCalledWith('g-last');

    const buttons = Array.from(container.querySelectorAll('button')).map((button) =>
      (button.textContent ?? '').trim(),
    );
    expect(buttons.filter((text) => text === '重新开启迁移通道')).toHaveLength(1);
    await click(buttonByText(container, '重新开启迁移通道'));
    expect(props.onStartChannel).toHaveBeenCalledTimes(1);
  });

  it('limits the locked-workflow scope tag to max-w-[210px] with truncation', async () => {
    const { container } = await mount({
      status: status({ scope: { mode: 'locked_workflow', graphId: 'g-lock' } }),
      scopeWorkflowName: '一个非常非常长的当前工作流名称',
    });
    const scopeTag = container.querySelector<HTMLElement>(
      '[data-migration-scope="locked_workflow"]',
    );
    expect(scopeTag?.textContent).toBe('当前工作流：一个非常非常长的当前工作流名称');
    expect(scopeTag?.className).toContain('max-w-[210px]');
    expect(scopeTag?.className).toContain('truncate');
  });

  it('renders loading and error banners for a null status session', async () => {
    const { container, rerender } = await mount({
      status: null,
      guideText: null,
      loading: true,
    });
    expect(container.querySelector('[data-migration-loading="true"]')?.textContent).toContain(
      '正在读取迁移通道状态…',
    );
    await rerender({ status: null, loading: false, error: '开启本机迁移通道失败，请重试' });
    expect(container.querySelector('[data-migration-error="true"]')?.textContent).toContain(
      '开启本机迁移通道失败，请重试',
    );
  });
});

describe('MigrationChannelDrawer · secrets', () => {
  const pending = [
    {
      key: 'XHS_API_TOKEN',
      description: '用于调用小红书接口',
      version: 2,
      graphId: 'g1',
    },
  ];

  it('clipboard import prevents double submit, turns the row green and shows the clipboard clear hint', async () => {
    let resolveImport!: (value: {
      targetKey: string;
      kind: 'secret';
      status: 'ready';
      filled: true;
      clipboardStillContainsSecret: true;
    }) => void;
    const onImportFromClipboard = vi.fn(
      () =>
        new Promise<{
          targetKey: string;
          kind: 'secret';
          status: 'ready';
          filled: true;
          clipboardStillContainsSecret: true;
        }>((resolve) => {
          resolveImport = resolve;
        }),
    );
    const { container } = await mount({
      status: status({ migratedWorkflows: [] }),
      pendingSecrets: pending,
      onImportFromClipboard,
    });
    const button = container.querySelector<HTMLButtonElement>(
      '[data-migration-clipboard-import="XHS_API_TOKEN"]',
    );
    await click(button!);
    expect(button?.disabled).toBe(true);
    expect(button?.textContent).toContain('正在读取剪贴板…');
    await click(button!);
    expect(onImportFromClipboard).toHaveBeenCalledTimes(1);
    expect(onImportFromClipboard).toHaveBeenCalledWith('XHS_API_TOKEN', 'g1');
    await act(async () => {
      resolveImport({
        targetKey: 'XHS_API_TOKEN',
        kind: 'secret',
        status: 'ready',
        filled: true,
        clipboardStillContainsSecret: true,
      });
    });
    await flush();
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).toBeNull();
    expect(
      container.querySelector('[data-migration-secret-ready="XHS_API_TOKEN"]')?.textContent,
    ).toContain('✓ 已就绪');
    expect(container.querySelector('[data-migration-clipboard-notice="true"]')?.textContent).toBe(
      '剪贴板仍含明文，建议及时覆盖或清空',
    );
  });

  it('clipboard conflict explains the existing value and suggests overwrite via the input', async () => {
    const onImportFromClipboard = vi.fn(async () => {
      throw new Error('目标密钥已存在，已拒绝覆盖。');
    });
    const { container } = await mount({
      status: status(),
      pendingSecrets: pending,
      onImportFromClipboard,
    });
    const button = container.querySelector<HTMLButtonElement>(
      '[data-migration-clipboard-import="XHS_API_TOKEN"]',
    );
    await click(button!);
    await flush();
    const row = container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]');
    expect(row?.textContent).toContain('目标密钥已存在，已拒绝覆盖。');
    expect(row?.textContent).toContain('覆盖');
    expect(row?.textContent).toContain('回车确认');
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-migration-clipboard-import="XHS_API_TOKEN"]',
      )?.disabled,
    ).toBe(false);
  });

  it('manual masked input on Enter submits with expectedVersion and switches to ready', async () => {
    const onSubmitSecret = vi.fn(async () => ({
      ok: true as const,
      variable: secretMeta({ key: 'XHS_API_TOKEN', version: 3 }),
    }));
    const { container } = await mount({
      status: status(),
      pendingSecrets: pending,
      onSubmitSecret,
    });
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      setInputValue(input, 'sk-manual-secret');
      pressEnter(input);
    });
    await flush();
    expect(onSubmitSecret).toHaveBeenCalledWith({
      targetKey: 'XHS_API_TOKEN',
      value: 'sk-manual-secret',
      expectedVersion: 2,
      description: '用于调用小红书接口',
      graphId: 'g1',
    });
    expect(
      container.querySelector('[data-migration-secret-ready="XHS_API_TOKEN"]')?.textContent,
    ).toContain('✓ 已就绪');
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')).toBeNull();
    expect(
      (container.textContent ?? '').split('密钥直接加密存入本机，不经过外部助手').length - 1,
    ).toBe(1);
  });

  it('overwrite requires explicit confirmation and sends allowOverwrite with the fresh version', async () => {
    const onSubmitSecret = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        reason: 'exists' as const,
        message: '目标密钥已有值，是否覆盖？',
        variable: secretMeta({ version: 3 }),
      })
      .mockResolvedValueOnce({
        ok: true as const,
        variable: secretMeta({ version: 4 }),
      });
    const { container } = await mount({
      status: status(),
      pendingSecrets: pending,
      onSubmitSecret,
    });
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      setInputValue(input, 'sk-overwrite');
      pressEnter(input);
    });
    await flush();
    expect(container.textContent).toContain('覆盖已有密钥');
    expect(container.textContent).toContain('密钥「XHS_API_TOKEN」已存在');
    expect(onSubmitSecret).toHaveBeenCalledTimes(1);
    await click(buttonByText(container, '覆盖密钥'));
    await flush();
    expect(onSubmitSecret).toHaveBeenCalledTimes(2);
    expect(onSubmitSecret).toHaveBeenLastCalledWith({
      targetKey: 'XHS_API_TOKEN',
      value: 'sk-overwrite',
      expectedVersion: 3,
      description: '用于调用小红书接口',
      graphId: 'g1',
      allowOverwrite: true,
    });
    expect(container.textContent).not.toContain('覆盖已有密钥');
    expect(
      container.querySelector('[data-migration-secret-ready="XHS_API_TOKEN"]')?.textContent,
    ).toContain('✓ 已就绪');
  });

  it('version conflict reports clear copy and asks App to refresh secret metadata', async () => {
    const onSubmitSecret = vi.fn(async () => ({
      ok: false as const,
      reason: 'conflict' as const,
      message: '密钥已被其他操作更新（版本冲突），请刷新后确认最新状态再重试。',
    }));
    const { container, props } = await mount({
      status: status(),
      pendingSecrets: pending,
      onSubmitSecret,
    });
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      setInputValue(input, 'sk-stale');
      pressEnter(input);
    });
    await flush();
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')?.textContent).toContain(
      '版本冲突',
    );
    expect(props.onRefreshSecrets).toHaveBeenCalledTimes(1);
  });

  it('copy fallback removes the temporary textarea even when execCommand throws', async () => {
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const execDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => {
        throw new Error('copy blocked');
      },
    });
    try {
      const { container } = await mount();
      const copyButton = buttonByText(container, '复制导入指导');
      await click(copyButton);
      await flush();
      expect(container.querySelector('[data-migration-error="true"]')?.textContent).toContain(
        '复制失败，请展开预览后手动复制导入指导。',
      );
      expect(document.querySelectorAll('textarea')).toHaveLength(0);
    } finally {
      if (clipboardDescriptor === undefined) {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      } else {
        Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      }
      if (execDescriptor === undefined) {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      } else {
        Object.defineProperty(document, 'execCommand', execDescriptor);
      }
    }
  });

  it('cancelling overwrite leaves the secret unsubmitted and the pending row editable', async () => {
    const onSubmitSecret = vi.fn(async () => ({
      ok: false as const,
      reason: 'exists' as const,
      message: '目标密钥已有值，是否覆盖？',
      variable: secretMeta({ version: 3 }),
    }));
    const { container } = await mount({
      status: status(),
      pendingSecrets: pending,
      onSubmitSecret,
    });
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      setInputValue(input, 'sk-overwrite-cancel');
      pressEnter(input);
    });
    await flush();
    expect(container.textContent).toContain('覆盖已有密钥');
    await click(buttonByText(container, '取消'));
    await flush();
    expect(container.textContent).not.toContain('覆盖已有密钥');
    expect(onSubmitSecret).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).not.toBeNull();
  });

  it('overwrite confirmation version conflict keeps the dialog open and refreshes metadata', async () => {
    const onSubmitSecret = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        reason: 'exists' as const,
        message: '目标密钥已有值，是否覆盖？',
        variable: secretMeta({ version: 3 }),
      })
      .mockResolvedValueOnce({
        ok: false as const,
        reason: 'conflict' as const,
        message: '密钥已被其他操作更新（版本冲突），请刷新后确认最新状态再重试。',
      });
    const { container, props } = await mount({
      status: status(),
      pendingSecrets: pending,
      onSubmitSecret,
    });
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      setInputValue(input, 'sk-overwrite-conflict');
      pressEnter(input);
    });
    await flush();
    await click(buttonByText(container, '覆盖密钥'));
    await flush();
    expect(container.textContent).toContain('覆盖已有密钥');
    expect(container.textContent).toContain('版本冲突');
    expect(props.onRefreshSecrets).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).not.toBeNull();
  });

  it('shows the gentle polling failure warning without clearing existing rows', async () => {
    const { container, rerender } = await mount({
      status: status(),
      pendingSecrets: pending,
      secretsWarning: null,
    });
    await rerender({
      status: status(),
      pendingSecrets: pending,
      secretsWarning: '密钥列表刷新失败，当前显示上次结果，请稍后重试。',
    });
    expect(container.querySelector('[data-migration-secrets-warning="true"]')?.textContent).toContain(
      '密钥列表刷新失败',
    );
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).not.toBeNull();
  });

  it('renders long secret names and descriptions wrapped as stacked lines without truncation in pending and ready rows', async () => {
    const longKey = 'HUNYUAN_IMAGE_API_ACCESS_TOKEN';
    const longDescription = '混元生图接口访问密钥（仅用于封面图生成）';
    const { container } = await mount({
      status: status({
        migratedWorkflows: [
          {
            graphId: 'g1',
            title: '长密钥流程',
            stepCount: 2,
            updatedAt: '2026-01-01T12:35:00.000Z',
          },
        ],
        recentActivities: [
          {
            id: 'a1',
            kind: 'workflow_created',
            message: '已创建迁移工作流 长密钥流程',
            timestamp: '2026-01-01T12:35:00.000Z',
          },
        ],
      }),
      pendingSecrets: [
        { key: longKey, description: longDescription, version: 1, graphId: 'g1' },
      ],
      readySecrets: [{ key: longKey, description: longDescription, version: 2 }],
    });

    const pendingRow = container.querySelector<HTMLElement>(
      `[data-migration-secret-row="${longKey}"]`,
    );
    const readyRow = container.querySelector<HTMLElement>(
      `[data-migration-secret-ready="${longKey}"]`,
    );
    expect(pendingRow).not.toBeNull();
    expect(readyRow).not.toBeNull();
    expect(pendingRow?.textContent).toContain(longKey);
    expect(pendingRow?.textContent).toContain(longDescription);
    expect(readyRow?.textContent).toContain(longKey);
    expect(readyRow?.textContent).toContain(longDescription);

    for (const row of [pendingRow!, readyRow!]) {
      const keyElement = row.querySelector<HTMLElement>('[data-migration-secret-key="true"]');
      const descriptionElement = row.querySelector<HTMLElement>(
        '[data-migration-secret-description="true"]',
      );
      const heading = row.querySelector<HTMLElement>('[data-migration-secret-heading="true"]');
      expect(keyElement?.textContent).toBe(longKey);
      expect(descriptionElement?.textContent).toBe(longDescription);
      expect(keyElement?.className).not.toContain('truncate');
      expect(keyElement?.className).toContain('break-all');
      expect(descriptionElement?.className).not.toContain('truncate');
      expect(descriptionElement?.className).toContain('break-words');
      expect(heading?.className).toContain('flex-col');
      expect(heading?.className).not.toContain('flex-row');
      expect(heading?.contains(keyElement!)).toBe(true);
      expect(heading?.contains(descriptionElement!)).toBe(true);
    }

    const readyBadge = Array.from(readyRow!.querySelectorAll('span')).find((span) =>
      (span.textContent ?? '').includes('✓ 已就绪'),
    );
    expect(readyBadge?.className).toContain('shrink-0');
    expect(readyBadge?.className).toContain('whitespace-nowrap');
  });

  it('trial circuit breaker banner exposes reason and reset action with pending guard', async () => {
    let resolveReset!: () => void;
    const onResetCircuit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveReset = resolve;
        }),
    );
    const { container } = await mount({
      status: status({
        trialCircuitOpen: true,
        trialCircuitReason: '试跑连续失败已达 3 次上限',
        migratedWorkflows: [
          {
            graphId: 'g1',
            title: '连续失败流程',
            stepCount: 2,
            updatedAt: '2026-01-01T12:35:00.000Z',
          },
        ],
      }),
      onResetCircuit,
    });
    const banner = container.querySelector('[data-migration-circuit="true"]');
    expect(banner?.textContent).toContain('试跑连续失败已达 3 次上限');
    const button = container.querySelector<HTMLButtonElement>(
      '[data-migration-reset-circuit="true"]',
    );
    await click(button!);
    expect(onResetCircuit).toHaveBeenCalledTimes(1);
    expect(button?.disabled).toBe(true);
    expect(button?.textContent).toContain('正在重置…');
    await click(button!);
    expect(onResetCircuit).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveReset();
    });
    await flush();
    expect(button?.disabled).toBe(false);
  });
});
