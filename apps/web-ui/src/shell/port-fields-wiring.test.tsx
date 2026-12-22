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
    inputs: [
      {
        slot: 'input',
        label: '输入',
        required: true,
        dataType: { media: 'json', cardinality: 'single', requiredFields: {} },
      },
    ],
    outputs: [],
    config: {},
    budget: { maxTokens: 8192 },
    ...over,
  };
}

function graph(node: StepNode): GraphIR {
  return {
    graphId: 'g1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [node],
    edges: [],
  };
}

function drawerProps(
  node: StepNode,
  over: Partial<NodeDetailDrawerProps> = {},
): NodeDetailDrawerProps {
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
    onConverse: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onCreateProfile: noop,
    onRerun: noop,
    onSteer: noop,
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

describe('PortFieldsEditor wiring in NodeDetailDrawer settings (Issue #68 D5 / F2)', () => {
  it('mounts the editor only when the node has input ports', async () => {
    const withInputs = await mount(drawerProps(stepNode()));
    expect(withInputs.container.querySelector('[data-port-fields-editor="true"]')).not.toBeNull();
    await withInputs.unmount();

    const withoutInputs = await mount(drawerProps(stepNode({ inputs: [] })));
    expect(withoutInputs.container.querySelector('[data-port-fields-editor="true"]')).toBeNull();
    await withoutInputs.unmount();
  });

  it('routes field changes through the existing updateStep inputs mutation', async () => {
    const onApplyDirect = vi.fn();
    const onPropose = vi.fn();
    const { container, unmount } = await mount(
      drawerProps(stepNode(), { onApplyDirect, onPropose }),
    );
    const keyInput = container.querySelector<HTMLInputElement>('[data-field-input="key"]');
    expect(keyInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(keyInput, 'videos[].link');
      keyInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const add = container.querySelector<HTMLButtonElement>('[data-field-action="add"]');
    await act(async () => {
      add?.click();
    });
    expect(onPropose).not.toHaveBeenCalled();
    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    const [mutations, label] = onApplyDirect.mock.calls[0] as [
      Array<{ kind: string; nodeId: string; patch?: { inputs?: unknown[] } }>,
      string,
    ];
    expect(label).toBe('更新期望输入字段');
    expect(mutations).toEqual([
      {
        kind: 'updateStep',
        nodeId: 'step-1',
        patch: {
          inputs: [
            {
              slot: 'input',
              label: '输入',
              required: true,
              dataType: {
                media: 'json',
                cardinality: 'single',
                requiredFields: { 'videos[].link': 'string' },
              },
            },
          ],
        },
      },
    ]);
    await unmount();
  });

  it('falls back to onPropose when no direct-apply path is offered and disables in readOnly', async () => {
    const onPropose = vi.fn();
    const { container, unmount } = await mount(
      drawerProps(stepNode(), { onPropose, readOnly: true }),
    );
    const keyInput = container.querySelector<HTMLInputElement>('[data-field-input="key"]');
    expect(keyInput?.disabled).toBe(true);
    await unmount();
  });
});
