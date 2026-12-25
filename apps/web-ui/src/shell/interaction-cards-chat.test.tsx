// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UIMessage } from 'ai';
import type { InteractionCardV1, InteractionCardView } from '@secondloop/core';

const chatMock = vi.hoisted(() => ({
  messages: [] as unknown[],
  status: 'ready' as string,
  error: undefined as Error | undefined,
  sendMessage: vi.fn(async (_msg: unknown, _opts?: unknown) => undefined),
  stop: vi.fn(async () => undefined),
  setMessages: vi.fn(),
  regenerate: vi.fn(async () => undefined),
  clearError: vi.fn(),
  options: undefined as
    | {
        onError?: (error: unknown) => void;
        onFinish?: (arg: { isError?: boolean }) => void;
      }
    | undefined,
}));

vi.mock('@ai-sdk/react', () => ({
  useChat: (opts?: {
    onError?: (error: unknown) => void;
    onFinish?: (arg: { isError?: boolean }) => void;
  }) => {
    chatMock.options = opts;
    return chatMock;
  },
}));

import { WorkflowAgentPanelBody } from './WorkflowAgentPanelBody.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const containers: HTMLElement[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mountPanel(element: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  await act(async () => {
    root.render(element);
  });
  return container;
}

/** Unmount the currently mounted tree but keep sessionStorage (simulates a refresh). */
async function unmountPanel(): Promise<void> {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  for (const container of containers.splice(0)) container.remove();
}

function panelProps(): React.ComponentProps<typeof WorkflowAgentPanelBody> {
  return {
    activeGraphId: 'g1',
    open: true,
    onOpen: () => undefined,
    onClose: () => undefined,
    settingsReady: true,
    onOpenSettings: () => undefined,
    busyCanvas: false,
    hasOpenPreview: false,
    proposalStatus: {},
    openPreviewProposalId: null,
    onProposalArrived: () => undefined,
    onResetProposals: () => undefined,
    onPreviewProposal: () => undefined,
    onApplyProposal: async () => ({ ok: true as const }),
  };
}

function singlePayload(): InteractionCardV1 {
  return {
    version: 1,
    kind: 'single_choice',
    title: '遇到私密或已删除视频如何处理？',
    description: '请确认异常项处理策略',
    options: [
      { id: 'skip', label: '跳过并记录到异常日志', recommended: true },
      { id: 'stop', label: '终止整次运行' },
    ],
  };
}

function cardView(overrides: Partial<InteractionCardView> = {}): InteractionCardView {
  const card = singlePayload();
  return {
    id: 'card-1',
    graphId: 'g1',
    scope: 'chat',
    kind: 'single_choice',
    version: 1,
    status: 'pending',
    card,
    response: null,
    answerSummary: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function transcriptWithCard(output?: unknown): UIMessage[] {
  return [
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        {
          type: 'tool-request_interaction_card',
          toolCallId: 'tc1',
          state: 'output-available',
          output:
            output ?? {
              ok: true,
              persisted: true,
              cardId: 'card-1',
              card: singlePayload(),
              status: 'pending',
            },
        },
      ],
    },
  ] as unknown as UIMessage[];
}

async function click(element: Element | null | undefined): Promise<void> {
  if (element === null || element === undefined) throw new Error('click target missing');
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
}

async function typeIntoComposer(container: HTMLElement, text: string): Promise<void> {
  const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
  if (textarea === null) throw new Error('composer textarea missing');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function byText<T extends Element>(container: HTMLElement, selector: string, text: string): T {
  const found = Array.from(container.querySelectorAll<T>(selector)).find((el) =>
    (el.textContent ?? '').includes(text),
  );
  if (found === undefined) throw new Error(`no ${selector} containing ${text}`);
  return found;
}

function buttonByExactText(container: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (el) => (el.textContent ?? '').trim() === text,
  );
  if (found === undefined) throw new Error(`no button exactly ${text}`);
  return found;
}

interface FetchRouter {
  cards?: InteractionCardView[] | ((listCallIndex: number) => InteractionCardView[]);
  respond?: { body: unknown; status?: number };
}

let listCallCount = 0;

function installFetch(router: FetchRouter): { respondCalls: unknown[] } {
  const respondCalls: unknown[] = [];
  listCallCount = 0;
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url.includes('/workbench/interaction-cards') && method === 'GET') {
      const cards =
        typeof router.cards === 'function' ? router.cards(listCallCount) : (router.cards ?? []);
      listCallCount += 1;
      return jsonResponse({ cards });
    }
    if (url.includes('/respond')) {
      respondCalls.push(JSON.parse(String(init?.body)));
      return jsonResponse(router.respond?.body ?? {}, router.respond?.status ?? 200);
    }
    return jsonResponse({});
  });
  vi.stubGlobal('fetch', mock);
  return { respondCalls };
}

beforeEach(() => {
  chatMock.messages = [];
  chatMock.status = 'ready';
  chatMock.error = undefined;
  chatMock.options = undefined;
  chatMock.sendMessage.mockReset();
  chatMock.sendMessage.mockImplementation(async () => undefined);
  chatMock.stop.mockClear();
  chatMock.setMessages.mockClear();
  chatMock.regenerate.mockClear();
  chatMock.clearError.mockClear();
  window.sessionStorage.clear();
});

afterEach(async () => {
  await unmountPanel();
  vi.unstubAllGlobals();
});

describe('WorkflowAgentPanelBody · 交互卡片接线', () => {
  it('渲染对话流中的 tool-request_interaction_card part', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({});
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(container.textContent).toContain('遇到私密或已删除视频如何处理？');
    expect(container.querySelector('[role="radiogroup"]')).not.toBeNull();
  });

  it('挂载时从 GET 恢复 pending 卡（transcript 无则显示）', async () => {
    chatMock.messages = [];
    installFetch({ cards: [cardView()] });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(container.textContent).toContain('遇到私密或已删除视频如何处理？');
  });

  it('transcript 已有该卡时不重复渲染恢复卡', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({ cards: [cardView()] });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(container.querySelectorAll('[data-interaction-card-id="card-1"]')).toHaveLength(1);
  });

  it('persisted:false 的 tool output 不渲染且不计入去重（GET 恢复卡仍显示）', async () => {
    chatMock.messages = transcriptWithCard({
      ok: true,
      persisted: false,
      cardId: 'card-1',
      card: singlePayload(),
    });
    installFetch({ cards: [cardView()] });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(container.querySelectorAll('[data-interaction-card-id="card-1"]')).toHaveLength(1);
    expect(container.textContent).toContain('遇到私密或已删除视频如何处理？');
  });

  it('提交调用 respond，并把 answerSummary 作为用户消息带 interactionId 续跑', async () => {
    chatMock.messages = transcriptWithCard();
    const { respondCalls } = installFetch({
      respond: {
        body: {
          ok: true,
          card: cardView({ status: 'answered', answerSummary: '已选择：跳过并记录到异常日志' }),
          continuation: { kind: 'chat_resume', interactionId: 'int-1' },
        },
      },
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();

    const radios = Array.from(container.querySelectorAll('[role="radio"]'));
    await click(radios[0]);
    await click(byText(container, 'button', '确认选择'));

    expect(respondCalls).toEqual([{ answer: { kind: 'single_choice', optionId: 'skip' } }]);
    expect(chatMock.sendMessage).toHaveBeenCalledWith(
      { text: '已选择：跳过并记录到异常日志' },
      { body: { interactionId: 'int-1' } },
    );
    expect(container.textContent).toContain('已选择：跳过并记录到异常日志');
  });

  it('answerSummary 为空串时用 core 摘要兜底，不发空文本', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({
      respond: {
        body: {
          ok: true,
          card: cardView({ status: 'answered', answerSummary: '   ' }),
          continuation: { kind: 'chat_resume', interactionId: 'int-empty' },
        },
      },
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await click(Array.from(container.querySelectorAll('[role="radio"]'))[0]);
    await click(byText(container, 'button', '确认选择'));

    expect(chatMock.sendMessage).toHaveBeenCalledWith(
      { text: '已选择：跳过并记录到异常日志' },
      { body: { interactionId: 'int-empty' } },
    );
  });

  it('恢复卡提交也能调用 respond 并续跑', async () => {
    chatMock.messages = [];
    const { respondCalls } = installFetch({
      cards: [cardView()],
      respond: {
        body: {
          ok: true,
          card: cardView({ status: 'answered', answerSummary: '已选择：终止整次运行' }),
          continuation: { kind: 'chat_resume', interactionId: 'int-restored' },
        },
      },
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    const radios = Array.from(container.querySelectorAll('[role="radio"]'));
    await click(radios[1]);
    await click(byText(container, 'button', '确认选择'));
    expect(respondCalls).toEqual([{ answer: { kind: 'single_choice', optionId: 'stop' } }]);
    expect(chatMock.sendMessage).toHaveBeenCalledWith(
      { text: '已选择：终止整次运行' },
      { body: { interactionId: 'int-restored' } },
    );
  });

  it('replayed=true 时归档但不重复续跑', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({
      respond: {
        body: {
          ok: true,
          replayed: true,
          card: cardView({ status: 'answered', answerSummary: '已选择：跳过并记录到异常日志' }),
        },
      },
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await click(Array.from(container.querySelectorAll('[role="radio"]'))[0]);
    await click(byText(container, 'button', '确认选择'));

    expect(chatMock.sendMessage).not.toHaveBeenCalled();
    expect(container.textContent).toContain('已选择：跳过并记录到异常日志');
  });

  it('409 已结算 → 刷新为归档/已跳过当前状态并保留温和提示，不再可提交', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({
      // call 0 is the mount fetch (no settled card); call 1 is the 409 refresh.
      cards: (index) =>
        index === 0 ? [] : [cardView({ status: 'skipped', answerSummary: '已跳过' })],
      respond: {
        status: 409,
        body: { error: 'interaction_not_pending', message: '这张卡片已处理过了' },
      },
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await click(Array.from(container.querySelectorAll('[role="radio"]'))[0]);
    await click(byText(container, 'button', '确认选择'));

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('已经处理过了');
    expect(container.querySelector('[role="radiogroup"]')).toBeNull();
    expect(container.querySelector('[data-interaction-status="skipped"]')).not.toBeNull();
  });

  it('面板内点击跳过 → POST {skip:true}、不续跑、聚焦输入框并给提示', async () => {
    chatMock.messages = transcriptWithCard();
    const { respondCalls } = installFetch({
      respond: {
        body: { ok: true, card: cardView({ status: 'skipped', answerSummary: '已跳过' }) },
      },
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await click(buttonByExactText(container, '跳过'));

    expect(respondCalls).toEqual([{ skip: true }]);
    expect(chatMock.sendMessage).not.toHaveBeenCalled();
    expect(container.querySelector('[data-interaction-status="skipped"]')).not.toBeNull();
    expect(container.textContent).toContain('已跳过，可继续输入你的想法');
    expect(document.activeElement).toBe(container.querySelector('textarea'));
  });

  it('续跑失败 → 归档卡下方「继续」带 interactionId 重试', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({
      respond: {
        body: {
          ok: true,
          card: cardView({ status: 'answered', answerSummary: '已选择：跳过并记录到异常日志' }),
          continuation: { kind: 'chat_resume', interactionId: 'int-retry' },
        },
      },
    });
    let call = 0;
    chatMock.sendMessage.mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        chatMock.error = new Error('network down');
        chatMock.status = 'error';
        chatMock.options?.onError?.(new Error('network down'));
      }
      return undefined;
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await click(Array.from(container.querySelectorAll('[role="radio"]'))[0]);
    await click(byText(container, 'button', '确认选择'));

    // Card stays archived; a 继续 button appears under it.
    expect(container.querySelector('[role="radiogroup"]')).toBeNull();
    const continueButton = buttonByExactText(container, '继续');
    await click(continueButton);

    expect(chatMock.sendMessage).toHaveBeenCalledTimes(2);
    expect(chatMock.sendMessage.mock.calls[0]?.[1]).toEqual({
      body: { interactionId: 'int-retry' },
    });
    expect(chatMock.sendMessage.mock.calls[1]?.[1]).toEqual({
      body: { interactionId: 'int-retry' },
    });
  });

  it('续跑失败后错误条重试带 interactionId（不裸 regenerate）', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({
      respond: {
        body: {
          ok: true,
          card: cardView({ status: 'answered', answerSummary: '已选择：跳过并记录到异常日志' }),
          continuation: { kind: 'chat_resume', interactionId: 'int-banner' },
        },
      },
    });
    let call = 0;
    chatMock.sendMessage.mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        chatMock.error = new Error('network down');
        chatMock.status = 'error';
        chatMock.options?.onError?.(new Error('network down'));
      }
      return undefined;
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await click(Array.from(container.querySelectorAll('[role="radio"]'))[0]);
    await click(byText(container, 'button', '确认选择'));

    await click(buttonByExactText(container, '重试'));
    expect(chatMock.regenerate).not.toHaveBeenCalled();
    expect(chatMock.sendMessage).toHaveBeenCalledTimes(2);
    expect(chatMock.sendMessage.mock.calls[1]?.[1]).toEqual({
      body: { interactionId: 'int-banner' },
    });
  });

  it('同步 in-flight guard：同一 tick 双击只发一次 respond', async () => {
    chatMock.messages = transcriptWithCard();
    const { respondCalls } = installFetch({
      respond: {
        body: {
          ok: true,
          card: cardView({ status: 'answered', answerSummary: '已选择：跳过并记录到异常日志' }),
        },
      },
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await click(Array.from(container.querySelectorAll('[role="radio"]'))[0]);
    await act(async () => {
      const button = byText(container, 'button', '确认选择');
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(respondCalls).toHaveLength(1);
  });

  it('自由文本打断：乐观把 pending 卡置为「已由新消息替代」', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({});
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();

    await typeIntoComposer(container, '其实我想换成导出 CSV');
    await click(byText(container, 'button', '发送'));

    expect(chatMock.sendMessage).toHaveBeenCalledWith({ text: '其实我想换成导出 CSV' });
    expect(container.textContent).toContain('已由新消息替代');
  });

  it('刷新恢复：已答卡显示归档态且不可再提交', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({
      respond: {
        body: {
          ok: true,
          card: cardView({ status: 'answered', answerSummary: '已选择：跳过并记录到异常日志' }),
        },
      },
    });
    const first = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await click(Array.from(first.querySelectorAll('[role="radio"]'))[0]);
    await click(byText(first, 'button', '确认选择'));

    await unmountPanel();
    // After refresh: transcript still carries pending-only tool output and GET returns nothing.
    installFetch({ cards: [] });
    const second = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(second.textContent).toContain('已选择：跳过并记录到异常日志');
    expect(second.querySelector('[role="radiogroup"]')).toBeNull();
    expect(second.querySelector('[data-interaction-status="answered"]')).not.toBeNull();
  });

  it('刷新恢复：已跳过卡显示已跳过态且不可再提交', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({
      respond: {
        body: { ok: true, card: cardView({ status: 'skipped', answerSummary: '已跳过' }) },
      },
    });
    const first = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await click(buttonByExactText(first, '跳过'));
    await unmountPanel();

    installFetch({ cards: [] });
    const second = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(second.querySelector('[data-interaction-status="skipped"]')).not.toBeNull();
    expect(second.querySelector('[role="radiogroup"]')).toBeNull();
  });

  it('刷新恢复：superseded 卡保持已替代态（本地终态优先于远端 stale pending）', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({ cards: [] });
    const first = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    await typeIntoComposer(first, '换成导出 CSV');
    await click(byText(first, 'button', '发送'));
    expect(first.textContent).toContain('已由新消息替代');
    await unmountPanel();

    // Even if the server still reports pending, the persisted terminal state must win.
    installFetch({ cards: [cardView()] });
    const second = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(second.textContent).toContain('已由新消息替代');
    expect(second.querySelector('[role="radiogroup"]')).toBeNull();
  });

  it('新对话清空已恢复卡与卡片状态', async () => {
    chatMock.messages = [];
    installFetch({ cards: [cardView()] });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(container.textContent).toContain('遇到私密或已删除视频如何处理？');

    await click(buttonByExactText(container, '新对话'));
    expect(container.querySelector('[data-interaction-card-id="card-1"]')).toBeNull();
  });

  it('空 transcript 且无恢复卡时显示引导文案', async () => {
    chatMock.messages = [];
    installFetch({ cards: [] });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(container.textContent).toContain('用自然语言描述你想新建或修改的工作流');
  });
});
