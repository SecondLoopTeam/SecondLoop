// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { MediaKind } from '@secondloop/core';
import { NodeCreatorPopover } from './NodeCreatorPopover.js';
import type { SkillOption } from './skill-variant.js';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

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

function port(slot: string, media: MediaKind, requiredFields?: Record<string, 'string'>) {
  return {
    slot,
    label: slot,
    required: true,
    dataType: {
      media,
      cardinality: 'single' as const,
      ...(requiredFields === undefined ? {} : { requiredFields }),
    },
  };
}

function skill(id: string, over: Partial<SkillOption> = {}): SkillOption {
  return {
    skillId: id,
    name: id,
    executionTier: 'fast',
    inputs: [port('source', 'markdown')],
    outputs: [port('out', 'image')],
    configSchema: [],
    ...over,
  };
}

const noop = (): void => undefined;

describe('NodeCreatorPopover skill grouping', () => {
  it('renders the three sections and the media filter hint', async () => {
    const container = await mount(
      React.createElement(NodeCreatorPopover, {
        direction: 'artifact_to_step',
        anchor: { x: 10, y: 10 },
        upstream: { media: 'markdown', cardinality: 'single' },
        skills: [
          skill('md-in'),
          skill('md-missing', { inputs: [port('source', 'markdown', { summary: 'string' })] }),
          skill('img-in', { inputs: [port('source', 'image')] }),
        ],
        onChooseSkill: noop,
        onChooseMedia: noop,
        onCancel: noop,
      }),
    );
    const text = container.textContent ?? '';

    expect(text).toContain('仅显示可接收『文案』的技能');
    expect(text).toContain('完全匹配');
    expect(text).toContain('需微调字段');
    expect(text).toContain('其他技能 (1)');
  });
});

describe('NodeCreatorPopover media ordering', () => {
  it('puts the step output media first and marks it recommended', async () => {
    const container = await mount(
      React.createElement(NodeCreatorPopover, {
        direction: 'step_to_artifact',
        anchor: { x: 10, y: 10 },
        upstream: null,
        stepOutputMedia: 'image',
        skills: [],
        onChooseSkill: noop,
        onChooseMedia: noop,
        onCancel: noop,
      }),
    );
    const buttons = Array.from(container.querySelectorAll('button')).map((button) =>
      (button.textContent ?? '').trim(),
    );

    expect(buttons[0]).toContain('图片');
    expect(buttons[0]).toContain('推荐');
    // The design order is preserved behind the recommendation.
    // The hint and the media buttons share `MEDIA_LABEL_ZH` with the refused-drop toast, so
    // a markdown artifact is 「文案」 here too rather than 「Markdown」.
    expect(buttons[1]).toBe('文案');
  });
});
