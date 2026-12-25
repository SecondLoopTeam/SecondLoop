// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { UIMessage } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * WP: the chat body renders assistant text through the shared `MarkdownProse`, so a markdown
 * reply is typeset (a real table instead of `|---|`) and its links carry the shared safe-open
 * attributes — the same renderer the canvas card and the review screens use, not a private
 * `react-markdown` import that would drift on link protocol/safety rules.
 */

const SAMPLE = [
  '# 修改建议',
  '',
  '| 字段 | 值 |',
  '| --- | --- |',
  '| 语气 | 口语化 |',
  '',
  '[查看详情](https://example.com/detail)',
].join('\n');

const messages = [
  { id: 'm1', role: 'assistant', parts: [{ type: 'text', text: SAMPLE }] },
] as unknown as UIMessage[];

vi.mock('@ai-sdk/react', () => ({
  useChat: () => ({
    messages,
    status: 'ready' as const,
    error: undefined,
    sendMessage: vi.fn(),
    stop: vi.fn(async () => undefined),
    setMessages: vi.fn(),
    regenerate: vi.fn(async () => undefined),
    clearError: vi.fn(async () => undefined),
  }),
}));

import { WorkflowAgentPanelBody } from './WorkflowAgentPanelBody.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = (): void => undefined;

function props(): React.ComponentProps<typeof WorkflowAgentPanelBody> {
  return {
    activeGraphId: null,
    open: true,
    onOpen: noop,
    onClose: noop,
    settingsReady: true,
    onOpenSettings: noop,
    busyCanvas: false,
    hasOpenPreview: false,
    proposalStatus: {},
    openPreviewProposalId: null,
    onProposalArrived: noop,
    onResetProposals: noop,
    onPreviewProposal: noop,
    onApplyProposal: async () => ({ ok: true as const }),
  };
}

const mounted: Array<{ unmount(): void }> = [];
afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

describe('WorkflowAgentPanelBody assistant markdown via MarkdownProse', () => {
  it('renders a real GFM table with safe external links', async () => {
    const container = await mount(<WorkflowAgentPanelBody {...props()} />);

    expect(container.querySelector('table')).not.toBeNull();
    expect(container.textContent).toContain('口语化');
    expect(container.textContent).not.toContain('|---|');

    const link = container.querySelector('a[href="https://example.com/detail"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toContain('noopener');
  });
});
