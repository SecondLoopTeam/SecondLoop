// @vitest-environment happy-dom
import React, { act, useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ArtifactNode,
  ArtifactPreviewResponse,
  GraphIR,
  RunView,
} from '@secondloop/core';
import { ReviewModal } from './ReviewModal.js';
import { NodeDetailDrawer } from './NodeDetailDrawer.js';
import type { NodeDetailDrawerProps } from './NodeDetailDrawer.js';
import { emptyPreviewCache, previewCacheReducer } from '../preview-cache.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Regression guard for the "Maximum update depth exceeded" crash.
 *
 * Root cause: `ArtifactDrawer`'s preview effect had no per-artifact guard. Opening the review
 * modal cleared the error slot (`loadStarted`) for the same artifact, so the drawer's effect
 * saw "no preview and no error" on the next render and fired `onLoadPreview` again — which
 * cleared the error again, spinning React into an infinite setState loop. It was specific to
 * text / JSON / markdown artifacts (the media kinds that auto-fetch a body); an image review
 * never tripped it because an image artifact does not auto-fetch via this effect.
 *
 * These tests mount the real components in a DOM with a reducer-backed preview store that
 * behaves like the shell's (`loadStarted` clears the error, `failed` sets it), which is what
 * makes the regression observable: without the guard `onLoadPreview` is called without bound
 * and React throws.
 */

const noop = (): void => undefined;

type HarnessMedia = 'json' | 'text' | 'markdown' | 'image' | 'video' | 'audio' | 'bundle';

function artifactNode(media: HarnessMedia): ArtifactNode {
  return {
    id: 'art-1',
    nodeType: 'artifact',
    label: '发布包 Note（JSON）',
    dataType: { media, cardinality: 'single' },
    requiresApproval: true,
  };
}

function graphFor(media: HarnessMedia): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'entry',
        nodeType: 'artifact',
        label: '入口',
        dataType: { media: 'text', cardinality: 'single' },
        sourceInput: { value: '素材' },
      },
      {
        id: 'step-up',
        nodeType: 'step',
        label: '上游步骤',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 100 },
      },
      {
        id: 'up-1',
        nodeType: 'artifact',
        label: '上游素材',
        dataType: { media: 'text', cardinality: 'single' },
      },
      {
        id: 'step-1',
        nodeType: 'step',
        label: '生成',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 100 },
      },
      { ...artifactNode(media), id: 'art-1' },
    ],
    edges: [
      { id: 'e0', source: 'entry', target: 'step-up', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e0b', source: 'step-up', target: 'up-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e1', source: 'up-1', target: 'step-1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

function runView(media: HarnessMedia): RunView {
  return {
    runId: 'run-1',
    workspaceId: 'ws',
    graphId: 'g-1',
    graphVersion: 1,
    runNumber: 1,
    status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastSeq: 1,
    nodes: [
      {
        nodeId: 'up-1',
        state: 'succeeded',
        attempt: 1,
        artifact: {
          artifactId: 'u1',
          runId: 'run-1',
          nodeId: 'up-1',
          attempt: 1,
          inputHash: 'h',
          type: 'text',
          summary: 's',
          storageUri: 'sl://u',
          sizeBytes: 10,
          origin: 'run',
        },
      },
      {
        nodeId: 'art-1',
        state: 'waiting_approval',
        attempt: 1,
        artifact: {
          artifactId: 'a1',
          runId: 'run-1',
          nodeId: 'art-1',
          attempt: 1,
          inputHash: 'h',
          type: media,
          summary: 's',
          storageUri: 'sl://x',
          sizeBytes: 10,
          origin: 'run',
        },
      },
    ],
  };
}

/**
 * Mirrors the shell's preview dispatcher + filtering closely enough to trip the loop:
 * `loadStarted` clears the error slot and each failure records one.
 */
function PreviewHarness(props: {
  media: 'json' | 'text' | 'markdown';
  fail: boolean;
  onCalls?: (count: number) => void;
}) {
  const [previewCache, dispatchPreviewCache] = useReducer(previewCacheReducer, emptyPreviewCache);
  const run = useMemo(() => runView(props.media), [props.media]);
  const graph = useMemo(() => graphFor(props.media), [props.media]);
  const runArtifactIds = useMemo(() => {
    const ids: Record<string, string> = {};
    for (const node of run.nodes) {
      if (node.artifact?.artifactId !== undefined) ids[node.nodeId] = node.artifact.artifactId;
    }
    return ids;
  }, [run]);
  const { artifactIds: previewArtifactIds, errors: cachedPreviewErrors } = previewCache;
  const previews = useMemo(() => {
    const current: Record<string, ArtifactPreviewResponse> = {};
    for (const [nodeId, body] of Object.entries(previewCache.previews)) {
      const artifactId = runArtifactIds[nodeId];
      if (artifactId !== undefined && previewArtifactIds[nodeId] === artifactId) current[nodeId] = body;
    }
    return current;
  }, [previewCache.previews, previewArtifactIds, runArtifactIds]);
  const previewErrors = useMemo(() => {
    const current: Record<string, string> = {};
    for (const [nodeId, message] of Object.entries(cachedPreviewErrors)) {
      const artifactId = runArtifactIds[nodeId];
      if (artifactId !== undefined && previewArtifactIds[nodeId] === artifactId) current[nodeId] = message;
    }
    return current;
  }, [cachedPreviewErrors, previewArtifactIds, runArtifactIds]);

  const calls = useRef(0);
  const seqRef = useRef(0);
  const onLoadPreview = useCallback(
    (nodeId: string) => {
      calls.current += 1;
      props.onCalls?.(calls.current);
      const artifactId = runArtifactIds[nodeId];
      if (artifactId === undefined) return;
      const seq = ++seqRef.current;
      dispatchPreviewCache({ type: 'loadStarted', nodeId, artifactId, seq });
      Promise.resolve().then(() => {
        if (props.fail) {
          dispatchPreviewCache({ type: 'failed', nodeId, artifactId, seq, message: '预览读取失败（HTTP 500），请重试' });
          return;
        }
        const preview: ArtifactPreviewResponse =
          nodeId === 'art-1'
            ? {
                artifactId: 'a1',
                media: props.media,
                url: '/storage/a1',
                sizeBytes: 10,
                ...(props.media === 'json'
                  ? { json: { a: 1 }, text: '{"a":1}' }
                  : { text: '正文第一段\n\n正文第二段' }),
              }
            : { artifactId: 'u1', media: 'text', url: '/storage/u1', sizeBytes: 10, text: '上游正文' };
        dispatchPreviewCache({ type: 'loaded', nodeId, artifactId, seq, preview });
      });
    },
    [props.fail, props.media, runArtifactIds],
  );

  // Mount the drawer for `art-1` AND the review modal together, exactly as the shell lays
  // them out — the loop only happens when both are subscribed to the same preview state.
  const drawerProps: NodeDetailDrawerProps = {
    node: artifactNode(props.media),
    graph,
    run,
    events: [],
    runtimes: {},
    streams: {},
    skills: [],
    skillOptions: [],
    browserProfiles: [],
    previews,
    previewErrors,
    onClose: noop,
    onSelectNode: noop,
    onPropose: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onCreateProfile: noop,
    onRerun: noop,
    onAbort: noop,
    onLoadPreview,
    onReplaceArtifact: noop,
    onRestoreArtifact: noop,
    onUploadSourceAsset: async () => undefined,
  };

  return (
    <>
      <NodeDetailDrawer {...drawerProps} />
      <ReviewModal
        nodeId="art-1"
        run={run}
        graph={graph}
        previews={previews}
        previewErrors={previewErrors}
        onLoadPreview={onLoadPreview}
        onRetryPreview={(nodeId) => onLoadPreview(nodeId)}
        onDecision={noop}
        onReplace={noop}
        onRestore={noop}
        onChange={noop}
        onSaveOnly={noop}
        onClose={noop}
        busy={false}
        sharedSettings={[]}
      />
    </>
  );
}

async function flush(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mount(node: React.ReactNode): Promise<HTMLDivElement> {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(node);
  });
  await flush();
  return el;
}

let errorSpy: ReturnType<typeof vi.spyOn>;
const maxDepthErrors: string[] = [];

beforeEach(() => {
  maxDepthErrors.length = 0;
  const original = console.error;
  errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    const text = args.map(String).join(' ');
    if (text.includes('Maximum update depth')) maxDepthErrors.push(text);
    original(...args);
  });
});

afterEach(() => {
  errorSpy.mockRestore();
  document.body.innerHTML = '';
});

describe('review modal / drawer preview loop regression', () => {
  for (const media of ['json', 'text'] as const) {
    for (const fail of [false, true]) {
      it(`mounts ${media} drawer + review without looping (fail=${String(fail)})`, async () => {
        let count = 0;
        await mount(<PreviewHarness media={media} fail={fail} onCalls={(n) => (count = n)} />);
        expect(maxDepthErrors).toEqual([]);
        // One auto-fetch for the artifact (plus one upstream). Without the guard this climbs
        // until React throws "Maximum update depth exceeded".
        expect(count).toBeLessThanOrEqual(3);
      });
    }
  }
});

function reviewModalProps(
  media: HarnessMedia,
  state: 'body' | 'empty' | 'error',
): React.ComponentProps<typeof ReviewModal> {
  const preview =
    state === 'body'
      ? {
          artifactId: 'a1',
          media,
          url: '/storage/a1',
          sizeBytes: 10,
          ...(media === 'json'
            ? { json: { 标题: '冷萃' }, text: '{"标题":"冷萃"}' }
            : media === 'text' || media === 'markdown'
              ? { text: '正文第一段\n\n正文第二段' }
              : {}),
        }
      : undefined;
  return {
    nodeId: 'art-1',
    run: runView(media),
    graph: graphFor(media),
    previews: preview === undefined ? {} : { 'art-1': preview },
    previewErrors: state === 'error' ? { 'art-1': '预览读取失败（HTTP 500），请重试' } : {},
    onLoadPreview: noop,
    onRetryPreview: noop,
    onDecision: noop,
    onReplace: noop,
    onRestore: noop,
    onChange: noop,
    onSaveOnly: noop,
    onClose: noop,
    busy: false,
    sharedSettings: [],
  };
}

function reviewModalPropsWithApproval(approval: boolean): React.ComponentProps<typeof ReviewModal> {
  const base = reviewModalProps('text', 'body');
  const run = base.run as RunView;
  return {
    ...base,
    run: {
      ...run,
      nodes: run.nodes.map((node) =>
        node.nodeId === 'art-1'
          ? {
              ...node,
              ...(approval ? { awaitingApproval: { attempt: 1, branchCandidates: [] } } : {}),
            }
          : node,
      ),
    },
  };
}

function clickButton(el: HTMLElement, predicate: (text: string) => boolean): void {
  const button = Array.from(el.querySelectorAll('button')).find((candidate) =>
    predicate(`${candidate.textContent ?? ''} ${candidate.getAttribute('aria-label') ?? ''}`),
  );
  expect(button).toBeDefined();
  act(() => {
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('review modal renders stably in every state', () => {
  for (const media of ['json', 'text'] as const) {
    for (const state of ['body', 'empty', 'error'] as const) {
      it(`mounts and interacts with ${media} review (${state})`, async () => {
        const el = await mount(<ReviewModal {...reviewModalProps(media, state)} />);
        expect(maxDepthErrors).toEqual([]);
        // Toggle the view and close; neither may throw or loop.
        if (media === 'json') {
          clickButton(el, (text) => text.includes('原始文本'));
        } else {
          clickButton(el, (text) => text.includes('原文编辑'));
        }
        await flush(4);
        expect(maxDepthErrors).toEqual([]);
        clickButton(el, (text) => text.includes('关闭'));
        await flush(2);
        expect(maxDepthErrors).toEqual([]);
      });
    }
  }
});

describe('review modal read-only snapshot (Issue #170)', () => {
  // Every sub-modal (JSON / Text / Image / Video+Audio / File+Bundle) must open read-only:
  // a banner, no approval/save buttons, and no hidden file input to replace the artifact.
  for (const media of ['json', 'text', 'image', 'video', 'audio', 'bundle'] as const) {
    it(`renders ${media} as a read-only viewer even with a historical awaitingApproval`, async () => {
      const base = reviewModalProps(media, 'body');
      const run = base.run as RunView;
      const withApproval = {
        ...base,
        run: {
          ...run,
          nodes: run.nodes.map((node) =>
            node.nodeId === 'art-1'
              ? { ...node, awaitingApproval: { attempt: 1, branchCandidates: [] } }
              : node,
          ),
        },
      } as React.ComponentProps<typeof ReviewModal>;
      const el = await mount(<ReviewModal {...withApproval} readOnly />);
      expect(el.querySelector('[data-read-only-notice="true"]')).not.toBeNull();
      const hasButton = (text: string): boolean =>
        Array.from(el.querySelectorAll('button')).some(
          (button) => (button.textContent ?? '').trim() === text,
        );
      for (const label of ['采纳放行', '打回重做', '保存修改', '保存修改并放行']) {
        expect(hasButton(label), label).toBe(false);
      }
      // No write affordance: every file picker that still exists is disabled, so a read-only
      // viewer can never replace the artifact.
      for (const input of Array.from(el.querySelectorAll('input[type="file"]'))) {
        expect((input as HTMLInputElement).disabled, input.outerHTML).toBe(true);
      }
      expect(maxDepthErrors).toEqual([]);
    });
  }
});

describe('review modal approval footer keys on the runtime flag', () => {
  it('shows the approval footer when the runtime carries awaitingApproval', async () => {
    const el = await mount(<ReviewModal {...reviewModalPropsWithApproval(true)} />);
    expect(el.textContent).toContain('采纳放行');
    expect(el.textContent).toContain('打回重做');
  });

  it('does not show the approval footer when only state=waiting_approval is set', async () => {
    // runView's art-1 node keeps state 'waiting_approval' but sets no awaitingApproval.
    const el = await mount(<ReviewModal {...reviewModalPropsWithApproval(false)} />);
    expect(el.textContent).not.toContain('采纳放行');
    expect(el.textContent).not.toContain('打回重做');
  });
});
