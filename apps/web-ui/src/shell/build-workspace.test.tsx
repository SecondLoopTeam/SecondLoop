// @vitest-environment happy-dom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initBuildProgress } from '@secondloop/ui-canvas';
import type { BuildProgressState } from '@secondloop/ui-canvas';
import type { GraphIR, StepNode } from '@secondloop/core';
import { BuildWorkspace } from './BuildWorkspace.js';

/**
 * The build surface's validation notices (Issue #63, T2-B leftover).
 *
 * A round that stands but had part of its batch dropped publishes `ok: true` with the drops in
 * `conflicts`. That is information — the rest of the batch applies — so it must read as a calm
 * notice, while a failed round keeps its existing conflict highlight. The two paths must never
 * look alike, or "the agent skipped my locked model slot" would be mistaken for "the build
 * broke".
 */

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

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(element));
  roots.push(root);
  return container;
}

const noop = (): void => undefined;

function draft(): GraphIR {
  const step: StepNode = {
    id: 'step-1',
    nodeType: 'step',
    label: '抓取网页与视觉分析',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'browser-agent', skillVersion: '1' },
    inputs: [],
    outputs: [],
    config: {},
  };
  return {
    graphId: 'g1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [step],
    edges: [],
  };
}

function progress(over: Partial<BuildProgressState> = {}): BuildProgressState {
  return { ...initBuildProgress('g1'), status: 'running', draftGraph: draft(), ...over };
}

function workspace(state: BuildProgressState): React.ReactElement {
  return (
    <BuildWorkspace
      progress={state}
      instruction="小红书爆款图文流水线"
      elapsedMs={1234}
      onStop={noop}
      onContinue={noop}
      onRetry={noop}
      onRegenerate={noop}
      onAbandon={noop}
    />
  );
}

const NOTICE = '步骤「抓取网页与视觉分析」的模型已由用户手动指定，主 Agent 不能更改，本次未改动它的模型';

describe('build validation notices', () => {
  it('shows an ok round’s dropped changes as information, not an error', async () => {
    const container = await mount(
      workspace(
        progress({
          status: 'running',
          validation: { round: 2, ok: true, conflicts: [NOTICE] },
        }),
      ),
    );

    const strip = container.querySelector('[data-build-unapplied="true"]');
    expect(strip).not.toBeNull();
    expect(strip?.textContent).toContain('以下改动未应用');
    expect(strip?.textContent).toContain('第 2 轮');
    expect(strip?.textContent).toContain(NOTICE);

    // Information tone: the accent tint, never the danger/amber treatment a failure gets.
    const panel = strip?.firstElementChild as HTMLElement;
    expect(panel.className).toContain('bg-accent-soft');
    expect(panel.className).not.toContain('danger');
    expect(panel.className).not.toContain('warning');

    // The notice is not a graph conflict: nothing on the draft is marked as one.
    expect(container.querySelector('[data-conflicted="true"]')).toBeNull();
  });

  it('keeps a failed round in its existing conflict state, with no notice strip', async () => {
    const container = await mount(
      workspace(
        progress({
          status: 'repairing',
          validation: {
            round: 2,
            ok: false,
            conflicts: ['step-1：端口 in 未连接'],
            reason: '步骤端口未连接',
          },
        }),
      ),
    );

    expect(container.querySelector('[data-build-unapplied="true"]')).toBeNull();
    // The round's own conflict highlight is untouched.
    expect(container.querySelectorAll('[data-conflicted="true"]').length).toBeGreaterThan(0);
  });

  it('keeps the notice once the round’s own empty validation lands', async () => {
    let update: (state: BuildProgressState) => void = () => undefined;
    function Harness(): React.ReactElement {
      const [state, setState] = useState<BuildProgressState>(
        progress({ status: 'running', validation: { round: 2, ok: true, conflicts: [NOTICE] } }),
      );
      update = setState;
      return workspace(state);
    }
    const container = await mount(<Harness />);
    expect(container.querySelector('[data-build-unapplied="true"]')?.textContent).toContain(NOTICE);

    // The emitter publishes the round's real verdict right after the drop notice; an empty
    // `ok: true` list must not erase what the operator has not read yet.
    await act(async () => {
      update(progress({ status: 'running', validation: { round: 2, ok: true, conflicts: [] } }));
    });
    expect(container.querySelector('[data-build-unapplied="true"]')?.textContent).toContain(NOTICE);

    // A newer round's notice replaces it.
    await act(async () => {
      update(
        progress({
          status: 'running',
          validation: { round: 3, ok: true, conflicts: ['第二处改动未应用'] },
        }),
      );
    });
    const strip = container.querySelector('[data-build-unapplied="true"]');
    expect(strip?.textContent).toContain('第 3 轮');
    expect(strip?.textContent).toContain('第二处改动未应用');
  });
});