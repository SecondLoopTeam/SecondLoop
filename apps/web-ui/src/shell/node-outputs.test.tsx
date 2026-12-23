// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphIR, StepNode } from '@secondloop/core';
import { NodeDetailDrawer } from './NodeDetailDrawer.js';
import type { NodeDetailDrawerProps } from './NodeDetailDrawer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
});

const noop = (): void => undefined;

function stepNode(over: Partial<StepNode> = {}): StepNode {
  return {
    id: 'step-1',
    nodeType: 'step',
    label: '抓取视频点赞',
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: 'research', skillVersion: '1' },
    inputs: [],
    outputs: [
      {
        slot: 'out',
        label: '输出',
        required: true,
        dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } },
      },
    ],
    config: {},
    ...over,
  };
}

function graph(node: StepNode): GraphIR {
  return { graphId: 'g1', version: 1, blackboardSchemaVersion: 1, nodes: [node], edges: [] };
}

function drawerProps(node: StepNode, over: Partial<NodeDetailDrawerProps> = {}): NodeDetailDrawerProps {
  return {
    node,
    graph: graph(node),
    run: null,
    events: [],
    runtimes: {},
    streams: {},
    skills: [],
    skillOptions: [],
    browserProfiles: [],
    previews: {},
    previewErrors: {},
    initialTab: 'settings',
    onClose: noop,
    onSelectNode: noop,
    onPropose: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onCreateProfile: noop,
    onRerun: noop,
    onAbort: noop,
    onLoadPreview: noop,
    onReplaceArtifact: noop,
    onRestoreArtifact: noop,
    onUploadSourceAsset: async () => undefined,
    ...over,
  };
}

async function mount(props: NodeDetailDrawerProps): Promise<{
  container: HTMLDivElement;
  unmount(): Promise<void>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<NodeDetailDrawer {...props} />);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

async function addOutputField(container: HTMLElement, key: string): Promise<void> {
  const editor = container.querySelector('[data-port-fields-editor="true"][aria-label="声明输出字段"]');
  expect(editor).not.toBeNull();
  const keyInput = editor!.querySelector<HTMLInputElement>('[data-field-input="key"]');
  expect(keyInput).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(keyInput, key);
    keyInput?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const add = editor!.querySelector<HTMLButtonElement>('[data-field-action="add"]');
  await act(async () => {
    add?.click();
  });
}

describe('声明输出字段 editor (Issue #83 §1)', () => {
  it('renders a symmetric 声明输出字段 editor and writes updateStep.patch.outputs for a no-variant step', async () => {
    const onApplyDirect = vi.fn();
    const { container, unmount } = await mount(drawerProps(stepNode(), { onApplyDirect }));
    await addOutputField(container, 'videos[].link');
    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    const [mutations, label] = onApplyDirect.mock.calls[0] as [
      Array<{ kind: string; nodeId: string; patch?: { outputs?: unknown[] } }>,
      string,
    ];
    expect(label).toBe('更新声明输出字段');
    expect(mutations[0]?.kind).toBe('updateStep');
    expect(mutations[0]?.patch?.outputs).toEqual([
      {
        slot: 'out',
        label: '输出',
        required: true,
        dataType: {
          media: 'json',
          cardinality: 'single',
          requiredFields: { title: 'string', 'videos[].link': 'string' },
        },
      },
    ]);
    await unmount();
  });

  it('routes a variant step through updateStep.patch.variant carrying full scripts (no port drift)', async () => {
    const onApplyDirect = vi.fn();
    const node = stepNode({
      skillRef: {
        skillId: 'research',
        skillVersion: '1',
        variant: {
          baseSkillId: 'research',
          baseSkillVersion: '1',
          variantId: 'v1',
          skillMarkdown: '# custom',
          scripts: { 'build_report.mjs': 'console.log(1)' },
          inputs: [],
          outputs: [
            {
              slot: 'out',
              label: '输出',
              required: true,
              dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } },
            },
          ],
        },
      },
    });
    const { container, unmount } = await mount(drawerProps(node, { onApplyDirect }));
    await addOutputField(container, 'videos[].link');
    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    const [mutations] = onApplyDirect.mock.calls[0] as [
      Array<{ kind: string; patch?: { variant?: Record<string, unknown> } }>,
    ];
    expect(mutations[0]?.kind).toBe('updateStep');
    const variant = mutations[0]?.patch?.variant as {
      variantId: string;
      scripts: Record<string, string>;
      outputs: Array<{ dataType: { requiredFields: Record<string, string> } }>;
    };
    expect(variant.variantId).toBe('v1');
    // The old script is carried forward so patching outputs never clears it.
    expect(variant.scripts).toEqual({ 'build_report.mjs': 'console.log(1)' });
    expect(variant.outputs[0]?.dataType.requiredFields).toEqual({
      title: 'string',
      'videos[].link': 'string',
    });
    await unmount();
  });

  it('does not render an input editor when the step has no input ports', async () => {
    const { container, unmount } = await mount(drawerProps(stepNode()));
    expect(
      container.querySelector('[data-port-fields-editor="true"][aria-label="期望输入字段"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-port-fields-editor="true"][aria-label="声明输出字段"]'),
    ).not.toBeNull();
    await unmount();
  });

  it('routes an input-field edit on a variant step through updateStep.patch.variant (no variant.inputs drift)', async () => {
    const onApplyDirect = vi.fn();
    const node = stepNode({
      inputs: [
        {
          slot: 'in',
          label: '输入',
          required: true,
          dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } },
        },
      ],
      outputs: [],
      skillRef: {
        skillId: 'research',
        skillVersion: '1',
        variant: {
          baseSkillId: 'research',
          baseSkillVersion: '1',
          variantId: 'v1',
          skillMarkdown: '# custom',
          scripts: { 'resolve_account.mjs': 'x' },
          inputs: [
            {
              slot: 'in',
              label: '输入',
              required: true,
              dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } },
            },
          ],
          outputs: [],
        },
      },
    });
    const { container, unmount } = await mount(drawerProps(node, { onApplyDirect }));
    const editor = container.querySelector(
      '[data-port-fields-editor="true"][aria-label="期望输入字段"]',
    );
    expect(editor).not.toBeNull();
    const keyInput = editor!.querySelector<HTMLInputElement>('[data-field-input="key"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(keyInput, 'videos[].link');
      keyInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const add = editor!.querySelector<HTMLButtonElement>('[data-field-action="add"]');
    await act(async () => {
      add?.click();
    });
    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    const [mutations, label] = onApplyDirect.mock.calls[0] as [
      Array<{ kind: string; patch?: { variant?: Record<string, unknown>; inputs?: unknown } }>,
      string,
    ];
    expect(label).toBe('更新期望输入字段');
    expect(mutations[0]?.kind).toBe('updateStep');
    expect(mutations[0]?.patch?.inputs).toBeUndefined();
    const variant = mutations[0]?.patch?.variant as {
      variantId: string;
      scripts: Record<string, string>;
      inputs: Array<{ dataType: { requiredFields: Record<string, string> } }>;
    };
    expect(variant.variantId).toBe('v1');
    expect(variant.scripts).toEqual({ 'resolve_account.mjs': 'x' });
    expect(variant.inputs[0]?.dataType.requiredFields).toEqual({
      title: 'string',
      'videos[].link': 'string',
    });
    await unmount();
  });
});
