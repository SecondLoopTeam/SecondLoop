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
  sendMessage: vi.fn(async (_msg: unknown, _opts?: unknown) => undefined),
  stop: vi.fn(async () => undefined),
  setMessages: vi.fn(),
  regenerate: vi.fn(async () => undefined),
  clearError: vi.fn(),
}));

vi.mock('@ai-sdk/react', () => ({ useChat: () => chatMock }));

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

function transcriptWithCard(): UIMessage[] {
  return [
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        {
          type: 'tool-request_interaction_card',
          toolCallId: 'tc1',
          state: 'output-available',
          output: { ok: true, persisted: true, cardId: 'card-1', card: singlePayload(), status: 'pending' },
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

interface FetchRouter {
  cards?: InteractionCardView[];
  respond?: { body: unknown; status?: number };
}

function installFetch(router: FetchRouter): { respondCalls: unknown[] } {
  const respondCalls: unknown[] = [];
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url.includes('/workbench/interaction-cards') && method === 'GET') {
      return jsonResponse({ cards: router.cards ?? [] });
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
  chatMock.sendMessage.mockClear();
  chatMock.stop.mockClear();
  chatMock.setMessages.mockClear();
  chatMock.regenerate.mockClear();
  chatMock.clearError.mockClear();
  window.sessionStorage.clear();
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  for (const container of containers.splice(0)) container.remove();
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
    const cards = container.querySelectorAll('[data-interaction-card-id="card-1"]');
    expect(cards).toHaveLength(1);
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
    // 本地切归档态
    expect(container.textContent).toContain('已选择：跳过并记录到异常日志');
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
    const radios = Array.from(container.querySelectorAll('[role="radio"]'));
    await click(radios[0]);
    await click(byText(container, 'button', '确认选择'));

    expect(chatMock.sendMessage).not.toHaveBeenCalled();
    expect(container.textContent).toContain('已选择：跳过并记录到异常日志');
  });

  it('409 已经结算 → 温和提示且不白屏', async () => {
    chatMock.messages = transcriptWithCard();
    installFetch({
      respond: {
        status: 409,
        body: { error: 'interaction_not_pending', message: '这张卡片已处理过了' },
      },
    });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    const radios = Array.from(container.querySelectorAll('[role="radio"]'));
    await click(radios[0]);
    await click(byText(container, 'button', '确认选择'));

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('已经处理过了');
    // 仍是待答卡，未白屏
    expect(container.querySelector('[role="radiogroup"]')).not.toBeNull();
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

  it('空 transcript 且恢复卡也渲染成 pending（失败不白屏）', async () => {
    chatMock.messages = [];
    // list 返回空 → 不做任何事，也不崩
    installFetch({ cards: [] });
    const container = await mountPanel(<WorkflowAgentPanelBody {...panelProps()} />);
    await flush();
    expect(container.textContent).toContain('用自然语言描述你想新建或修改的工作流');
  });
});
