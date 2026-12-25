// @vitest-environment happy-dom
import React, { act, useCallback, useReducer, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { UIMessage } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const chat = {
    messages: [] as UIMessage[],
    version: 0,
    listeners: new Set<() => void>(),
  };
  const setMessages = (messages: UIMessage[]): void => {
    chat.messages = messages;
    chat.version += 1;
    for (const listener of [...chat.listeners]) listener();
  };
  return { chat, setMessages };
});

vi.mock('@ai-sdk/react', async () => {
  const React = await import('react');
  const subscribe = (listener: () => void): (() => void) => {
    h.chat.listeners.add(listener);
    return () => {
      h.chat.listeners.delete(listener);
    };
  };
  const getSnapshot = (): number => h.chat.version;
  return {
    useChat: () => {
      React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
      return {
        messages: h.chat.messages,
        status: 'ready' as const,
        error: undefined,
        sendMessage: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        setMessages: vi.fn(),
        regenerate: vi.fn(async () => undefined),
        clearError: vi.fn(async () => undefined),
      };
    },
  };
});

import { WorkflowAgentPanelBody } from './WorkflowAgentPanelBody.js';
import {
  proposalStatusReducer,
  type ProposalStatusAction,
  type ProposalStatusMap,
} from './proposal-status.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  h.chat.messages = [];
  h.chat.version = 0;
  h.chat.listeners.clear();
  window.sessionStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('network disabled in test');
  }));
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })),
  });
});

function outputPart(toolCallId: string | undefined, summary: string): Record<string, unknown> {
  return {
    type: 'tool-propose_workflow_changes',
    ...(toolCallId === undefined ? {} : { toolCallId }),
    state: 'output-available',
    output: {
      ok: true,
      summary,
      mutations: [
        { kind: 'updateArtifactType', nodeId: 'n1', dataType: { media: 'text', cardinality: 'single' } },
      ],
      baseRevision: 1,
      conflicts: [],
    },
  };
}

function message(id: string, parts: Record<string, unknown>[]): UIMessage {
  return { id, role: 'assistant', parts } as unknown as UIMessage;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await Promise.resolve();
  });
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  ) as HTMLButtonElement | undefined;
}

async function click(el: HTMLElement | undefined): Promise<void> {
  if (el === undefined) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function Harness(props: {
  initialManualPreview?: boolean;
  initialStatus?: ProposalStatusMap;
  busyCanvas?: boolean;
  onPreview?: (proposalId: string) => void;
  onApply?: (proposalId: string) => void;
}) {
  const [proposalStatus, dispatchStatus] = useReducer(
    proposalStatusReducer,
    props.initialStatus ?? ({} as ProposalStatusMap),
  );
  const [preview, setPreview] = useState<{ hasOpen: boolean; proposalId: string | null }>({
    hasOpen: props.initialManualPreview === true,
    proposalId: null,
  });
  const updateStatus = useCallback((action: ProposalStatusAction) => {
    dispatchStatus(action);
  }, []);
  return (
    <WorkflowAgentPanelBody
      activeGraphId="g1"
      open
      onOpen={() => undefined}
      onClose={() => undefined}
      settingsReady
      onOpenSettings={() => undefined}
      busyCanvas={props.busyCanvas === true}
      hasOpenPreview={preview.hasOpen}
      openPreviewProposalId={preview.proposalId}
      proposalStatus={proposalStatus}
      onProposalArrived={(proposalId, supersededIds) => {
        updateStatus({ type: 'superseded', ids: supersededIds });
        setPreview((current) => {
          if (
            current.proposalId !== null &&
            current.proposalId !== proposalId &&
            supersededIds.includes(current.proposalId)
          ) {
            return { hasOpen: false, proposalId: null };
          }
          return current;
        });
      }}
      onResetProposals={() => updateStatus({ type: 'reset' })}
      onPreviewProposal={(proposalId) => {
        props.onPreview?.(proposalId);
        setPreview({ hasOpen: true, proposalId });
      }}
      onApplyProposal={async (proposalId) => {
        props.onApply?.(proposalId);
        updateStatus({ type: 'applied', id: proposalId });
        setPreview({ hasOpen: false, proposalId: null });
        return { ok: true as const };
      }}
      suppressed={false}
    />
  );
}

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(element);
  });
  await flush();
  return container;
}

describe('WorkflowAgentPanelBody proposal auto-preview guards', () => {
  it('never reopens a cached auto-preview after the proposal was applied directly', async () => {
    const onPreview = vi.fn();
    const container = await mount(
      <Harness initialManualPreview onPreview={onPreview} />,
    );

    h.setMessages([
      message('a1', [
        { type: 'text', text: '修改说明：新方案' },
        outputPart('tc1', '新方案'),
      ]),
    ]);
    await flush();

    // The hand-opened manual preview holds the slot, so the new proposal is only queued.
    expect(onPreview).not.toHaveBeenCalled();
    expect(buttonByText(container, '直接应用到画布')).toBeDefined();

    await click(buttonByText(container, '直接应用到画布'));
    await flush();

    // Applying clears the manual preview; the queued candidate must not pop back as a ghost.
    expect(onPreview).not.toHaveBeenCalled();
    expect(buttonByText(container, '预览差异')).toBeUndefined();
    expect(buttonByText(container, '直接应用到画布')).toBeUndefined();
    expect(container.textContent).toContain('已应用');
  });

  it('disables both actions for a proposal without a toolCallId', async () => {
    h.chat.messages = [message('a1', [outputPart(undefined, '缺少 id 的方案')])];
    h.chat.version = 1;
    const container = await mount(<Harness />);

    expect(buttonByText(container, '预览差异')?.disabled).toBe(true);
    expect(buttonByText(container, '直接应用到画布')?.disabled).toBe(true);
  });

  it('treats an empty-string toolCallId as missing and disables both actions', async () => {
    h.chat.messages = [message('a1', [outputPart('', '空 id 的方案')])];
    h.chat.version = 1;
    const container = await mount(<Harness />);

    expect(buttonByText(container, '预览差异')?.disabled).toBe(true);
    expect(buttonByText(container, '直接应用到画布')?.disabled).toBe(true);
  });

  it('disables both actions while the canvas is busy', async () => {
    h.chat.messages = [message('a1', [outputPart('tc1', '忙碌时方案')])];
    h.chat.version = 1;
    const container = await mount(<Harness busyCanvas />);

    expect(buttonByText(container, '预览差异')?.disabled).toBe(true);
    expect(buttonByText(container, '直接应用到画布')?.disabled).toBe(true);
  });

  it('shows distinct read-only 已放弃 and 已覆盖 badges without mislabeling them as 已应用', async () => {
    h.chat.messages = [
      message('a1', [outputPart('tc1', '放弃方案')]),
      message('a2', [outputPart('tc2', '被覆盖方案')]),
    ];
    h.chat.version = 1;
    const container = await mount(
      <Harness initialStatus={{ tc1: 'dismissed', tc2: 'superseded' }} />,
    );

    const dismissed = container.querySelector('[data-proposal-status="dismissed"]');
    const superseded = container.querySelector('[data-proposal-status="superseded"]');
    expect(dismissed?.textContent).toBe('已放弃');
    expect(dismissed?.className).toContain('bg-surface-sunken');
    expect(dismissed?.className).toContain('text-text-muted');
    expect(superseded?.textContent).toBe('已覆盖');
    expect(superseded?.className).toContain('bg-surface-sunken');
    expect(superseded?.className).toContain('text-text-muted');
    expect(container.querySelector('[data-proposal-status="applied"]')).toBeNull();
    expect(container.textContent).not.toContain('已应用');
    expect(buttonByText(container, '预览差异')).toBeUndefined();
    expect(buttonByText(container, '直接应用到画布')).toBeUndefined();
  });
});
