// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyMutations, validateGraph } from '@secondloop/core';
import type {
  ArtifactNode,
  ArtifactPreviewResponse,
  GraphIR,
  MediaKind,
  RunView,
  SkillSummary,
  StepNode,
} from '@secondloop/core';
import type { BrokenLink, LinkingAction, NodeStream, SkillOption } from '@secondloop/ui-canvas';
import { NodeDetailDrawer } from './NodeDetailDrawer.js';
import type { NodeDetailDrawerProps, DrawerTab } from './NodeDetailDrawer.js';
import { EdgeWarningPanel } from './EdgeWarningPanel.js';

/**
 * Rendered with `renderToStaticMarkup` (there is no DOM in this package), so these lock the
 * markup the drawer emits: which controls exist, which forbidden controls are gone, and what
 * the badges read. Behaviour that needs clicks is covered by the pure-helper tests and the
 * source-level wiring assertions.
 */

function graph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'entry',
        nodeType: 'artifact',
        label: '需求与素材入口',
        dataType: { media: 'text', cardinality: 'single' },
        sourceInput: {
          value: '帮我写一篇冷萃咖啡种草文案',
          attachments: [
            { assetUri: 'sl://a/one.md', name: '卖点清单.md', sizeBytes: 128 },
            { assetUri: 'sl://a/two.png', name: '竞品截图.png', sizeBytes: 2048 },
          ],
        },
      },
      {
        id: 'step-1',
        nodeType: 'step',
        label: '小红书爆款图文改写',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'xhs', skillVersion: '1' },
        inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'text', cardinality: 'single' } }],
        outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        config: {},
        budget: { maxTokens: 8192 },
      },
      {
        id: 'step-2',
        nodeType: 'step',
        label: '合规校对',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'builtin_transform', transformOp: 'format_transform' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 8192 },
      },
      {
        id: 'art-1',
        nodeType: 'artifact',
        label: '小红书首图文案',
        dataType: { media: 'markdown', cardinality: 'single' },
        requiresApproval: true,
        deliverable: true,
      },
    ],
    edges: [
      { id: 'e1', source: 'entry', target: 'step-1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

const skill: SkillSummary = {
  uri: 'skill://xhs',
  name: 'xhs',
  description: '把卖点改写成小红书口语化正文',
  role: 'business',
  allowedTools: ['browser_goto'],
  executionTier: 'fast',
  inputs: [],
  outputs: [],
  configSchema: [{ key: 'tone', label: '语气', type: 'string', required: false }],
};

const skillOption: SkillOption = {
  skillId: 'xhs',
  name: 'xhs',
  description: '把卖点改写成小红书口语化正文',
  executionTier: 'fast',
  inputs: [],
  outputs: [],
  configSchema: [{ key: 'tone', label: '语气', type: 'string', required: false }],
};

function runView(): RunView {
  return {
    runId: 'run-1',
    workspaceId: 'ws',
    graphId: 'g-1',
    graphVersion: 1,
    runNumber: 3,
    status: 'succeeded',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastSeq: 10,
    nodes: [
      {
        nodeId: 'step-1',
        state: 'succeeded',
        attempt: 1,
        usage: { promptTokens: 900, completionTokens: 334, sandboxSeconds: 0, modelCalls: 1, durationMs: 12_400, estimatedCostUsdMicros: 30_000 },
      },
      {
        nodeId: 'art-1',
        state: 'succeeded',
        attempt: 1,
        fromCache: true,
        artifact: {
          artifactId: 'a1',
          runId: 'run-1',
          nodeId: 'art-1',
          attempt: 1,
          inputHash: 'h',
          type: 'markdown',
          summary: '通勤党救命！冰箱放一夜的冷萃咖啡',
          storageUri: 'sl://x',
          sizeBytes: 186,
          origin: 'manual',
        },
        artifactUrl: '/storage/x.md',
      },
    ],
  };
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  );
}

function clickButton(container: HTMLElement, text: string): void {
  const button = buttonByText(container, text);
  if (button === undefined) throw new Error(`button not found: ${text}`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function pressEnter(input: HTMLInputElement): void {
  act(() => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

const noop = (): void => undefined;

function baseProps(node: StepNode | ArtifactNode, initialTab?: DrawerTab): NodeDetailDrawerProps {
  return {
    node,
    graph: graph(),
    run: runView(),
    hasAiOriginal: true,
    events: [],
    runtimes: {
      'step-1': { state: 'succeeded', attempt: 1, awaitingApproval: false, branchCandidates: [], usage: { durationMs: 12_400, tokens: 1234, estimatedCostUsdMicros: 30_000 } },
      'art-1': { state: 'succeeded', attempt: 1, awaitingApproval: false, branchCandidates: [] },
    },
    streams: {},
    skills: [skill],
    skillOptions: [skillOption],
    browserProfiles: [],
    previews: {},
    previewErrors: {},
    ...(initialTab === undefined ? {} : { initialTab }),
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
  };
}

function render(node: StepNode | ArtifactNode, initialTab?: DrawerTab): string {
  return renderToStaticMarkup(<NodeDetailDrawer {...baseProps(node, initialTab)} />);
}

const step = (): StepNode => graph().nodes.find((n) => n.id === 'step-1') as StepNode;
const lightStep = (): StepNode => graph().nodes.find((n) => n.id === 'step-2') as StepNode;
const artifact = (): ArtifactNode => graph().nodes.find((n) => n.id === 'art-1') as ArtifactNode;
const entry = (): ArtifactNode => graph().nodes.find((n) => n.id === 'entry') as ArtifactNode;

describe('unified 400px drawer', () => {
  it('renders a single 400px column with the four step tabs', () => {
    const html = render(step());
    expect(html).toContain('w-[400px]');
    expect(html).toContain('概览与运行');
    expect(html).toContain('设置与指令');
    expect(html).toContain('执行记录');
    expect(html).toContain('修改历史');
    expect(html).toContain('data-node-drawer="true"');
  });

  it('keeps the version list out of the 设置与指令 tab and on 修改历史', () => {
    const settingsHtml = render(step(), 'settings');
    expect(settingsHtml).not.toContain('data-step-modify-history="true"');
    expect(settingsHtml).not.toContain('停用当前生效版本');
    const versionsHtml = render(step(), 'versions');
    expect(versionsHtml).toContain('data-step-modify-history="true"');
  });

  it('shows no run-budget inputs anywhere in the step drawer', () => {
    const html = render(step(), 'settings');
    expect(html).not.toContain('运行上限');
    expect(html).not.toContain('maxTokens');
    expect(html).not.toContain('步数');
  });

  it('shows human input/output pills for the real upstream and downstream nodes', () => {
    const html = render(step());
    expect(html).toContain('需求与素材入口');
    expect(html).toContain('小红书首图文案');
    // No English media list is spliced together as the design forbids.
    expect(html).not.toContain('markdown、json');
  });
});

describe('light step settings', () => {
  it('exposes the builtin transforms in Chinese and never to_markdown', () => {
    const html = render(lightStep(), 'settings');
    expect(html).toContain('提取字段');
    expect(html).toContain('合并输入');
    expect(html).toContain('格式转换');
    expect(html).not.toContain('to_markdown');
    expect(html).not.toContain('extract_fields');
  });
});

describe('skill step settings', () => {
  it('offers an editable instruction and a skill switcher', () => {
    const html = render(step(), 'settings');
    expect(html).toContain('保存为本图定制指令');
    expect(html).toContain('更换技能');
    expect(html).toContain('步骤指令');
  });

  it('hides “发布为公共技能” for a public-skill step', () => {
    const html = render(step(), 'settings');
    expect(html).not.toContain('发布为公共技能');
  });

  it('shows “发布为公共技能” once the step owns a variant', () => {
    const variantStep: StepNode = {
      ...step(),
      skillRef: {
        skillId: 'xhs',
        skillVersion: '1',
        variant: { baseSkillId: 'xhs', baseSkillVersion: '1', variantId: 'v', skillMarkdown: '# custom', inputs: [], outputs: [] },
      },
    };
    expect(render(variantStep, 'settings')).toContain('发布为公共技能');
  });

  it('renders the browser account picker with Chinese status labels', () => {
    const props = baseProps(step(), 'settings');
    const html = renderToStaticMarkup(
      <NodeDetailDrawer
        {...props}
        browserProfiles={[
          { id: 'p1', profileKey: 'pk', displayName: '小红书主号', status: 'active', allowedDomains: ['xiaohongshu.com'], createdAt: '', updatedAt: '' } as never,
        ]}
      />,
    );
    expect(html).toContain('指定登录会话（可选）');
    expect(html).toContain('自动按网站匹配');
    expect(html).toContain('已登录');
  });

  it('writes a website-account switch straight through onApplyDirect, never a preview', async () => {
    const onApplyDirect = vi.fn();
    const onPropose = vi.fn();
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(step(), 'settings')}
        onApplyDirect={onApplyDirect}
        onPropose={onPropose}
        browserProfiles={[
          { id: 'p1', profileKey: 'pk', displayName: '小红书主号', status: 'active', allowedDomains: ['xiaohongshu.com'], createdAt: '', updatedAt: '' } as never,
        ]}
      />,
    );
    const accountSelect = Array.from(container.querySelectorAll('select')).find((select) =>
      Array.from(select.options).some((option) => option.textContent?.includes('自动按网站匹配')),
    ) as HTMLSelectElement | undefined;
    expect(accountSelect).toBeTruthy();
    setSelectValue(accountSelect!, 'pk');
    expect(onApplyDirect).toHaveBeenCalledWith(
      [{ kind: 'updateStep', nodeId: 'step-1', patch: { config: { browserProfileKey: 'pk' } } }],
      '选择网站账号',
    );
    expect(onPropose).not.toHaveBeenCalled();
  });

  it('renders the objective description and hides legacy browser config keys', () => {
    const legacyStep: StepNode = {
      ...step(),
      config: {
        objective: '抓取最近 20 个视频点赞数',
        targetUrl: 'https://www.douyin.com/user/example',
        maxPages: 25,
        scope: '仅抓取公开视频，不登录',
      },
    };
    const html = renderToStaticMarkup(
      <NodeDetailDrawer
        {...baseProps(legacyStep, 'settings')}
        skills={[
          {
            ...skill,
            configSchema: [
              {
                key: 'objective',
                label: 'Objective',
                type: 'string',
                required: false,
                description: 'What the operator wants to accomplish on the web.',
              },
            ],
          },
        ]}
      />,
    );
    expect(html).toContain('Objective');
    expect(html).toContain('What the operator wants to accomplish on the web.');
    expect(html).not.toContain('targetUrl');
    expect(html).not.toContain('maxPages');
    expect(html).not.toContain('仅抓取公开视频，不登录');
    expect(html).not.toContain('格式不正确');
  });

  it('commits a 技能参数 edit straight through onApplyDirect, never a preview', async () => {
    const onApplyDirect = vi.fn();
    const onPropose = vi.fn();
    const tuned: StepNode = { ...step(), config: { tone: '温柔' } };
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(tuned, 'settings')}
        onApplyDirect={onApplyDirect}
        onPropose={onPropose}
      />,
    );
    const toneInput = Array.from(container.querySelectorAll('input')).find(
      (input) => (input as HTMLInputElement).value === '温柔',
    ) as HTMLInputElement | undefined;
    expect(toneInput).toBeTruthy();
    setInputValue(toneInput!, '活泼');
    pressEnter(toneInput!);
    expect(onApplyDirect).toHaveBeenCalledWith(
      [{ kind: 'updateStep', nodeId: 'step-1', patch: { config: { tone: '活泼' } } }],
      '修改技能参数',
    );
    expect(onPropose).not.toHaveBeenCalled();
  });
});

describe('artifact drawer', () => {
  it('shows role badges, cache hit and the producing step’s “查看过程” link', () => {
    const html = render(artifact());
    expect(html).toContain('待确认');
    expect(html).toContain('最终交付物');
    expect(html).toContain('已复用缓存结果（未重跑）');
    expect(html).toContain('由「小红书爆款图文改写」生成');
    expect(html).toContain('查看过程');
    expect(html).toContain('展开审校 / 编辑');
    // The two live role switches.
    expect(html).toContain('设成审批点（跑完先让我确认）');
    expect(html).toContain('标成最终交付物');
    // The four secondary actions are present.
    for (const label of ['复制', '下载', '替换文件', '恢复 AI 原稿']) {
      expect(html).toContain(label);
    }
  });

  it('hides “恢复 AI 原稿” when the node has no AI original row (hasAiOriginal=false)', () => {
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(artifact())} hasAiOriginal={false} />,
    );
    expect(html).not.toContain('恢复 AI 原稿');
    // The bottom action bar drops to three columns so it leaves no empty slot.
    expect(html).toContain('grid-cols-3');
  });
});

describe('entry drawer', () => {
  it('keeps the textarea and every attachment in one place', () => {
    const html = render(entry());
    expect(html).toContain('<textarea');
    expect(html).toContain('帮我写一篇冷萃咖啡种草文案');
    expect(html).toContain('卖点清单.md');
    expect(html).toContain('竞品截图.png');
    expect(html).toContain('放大编辑');
    expect(html).toContain('data-entry-attachments="true"');
  });
});

describe('edge warning panel', () => {
  function link(): BrokenLink {
    const actions: LinkingAction[] = [
      { kind: 'agent_adapt', label: 'Let the agent adapt', reason: 'r', edgeId: 'e1', nodeId: 'step-1' },
      { kind: 'sync_neighbour_type', label: 'sync', reason: 'r', edgeId: 'e1', nodeId: 'step-1', dataType: { media: 'text', cardinality: 'single' } },
      { kind: 'disconnect', label: 'disconnect', reason: 'r', edgeId: 'e1', nodeId: 'art-1' },
      { kind: 'replace_skill', label: 'replace', reason: 'r', nodeId: 'step-1' },
      { kind: 'escalate_tier', label: 'upgrade', reason: 'r', nodeId: 'step-1' },
      { kind: 'insert_adapter', label: 'adapter', reason: 'r', nodeId: 'step-1' },
    ];
    return {
      edgeId: 'e1',
      slot: 'in',
      artifactNodeId: 'art-1',
      stepNodeId: 'step-1',
      state: 'warning',
      changedSide: 'artifact',
      message: '上游输出的字段类型与这个产物不兼容',
      actions,
    };
  }

  it('keeps only the two real repairs and one real agent handoff', () => {
    const html = renderToStaticMarkup(
      <EdgeWarningPanel link={link()} onAction={noop} onAskAgent={noop} onClose={noop} />,
    );
    expect(html).toContain('同步改类型');
    expect(html).toContain('断开');
    expect(html).toContain('交给助手修复');
    // The four dead buttons must be gone.
    for (const dead of ['一键 Agent 适配', '换技能', '提升执行档位', '插入转换步骤']) {
      expect(html).not.toContain(dead);
    }
  });

  it('gives the header text a min-w-0 flex child so long warnings cannot push the close button out', async () => {
    const container = await mount(
      <EdgeWarningPanel
        link={{ ...link(), message: '字段名'.repeat(80) }}
        onAction={noop}
        onAskAgent={noop}
        onClose={noop}
      />,
    );
    const header = container.querySelector('[role="dialog"] header');
    const textColumn = header?.firstElementChild;
    expect(textColumn?.className).toContain('min-w-0');
    expect(textColumn?.className).toContain('flex-1');
    expect(textColumn?.querySelector('p')?.className).toContain('break-words');
    const close = header?.querySelector<HTMLButtonElement>('button[aria-label="关闭"]');
    expect(close?.className).toContain('shrink-0');
  });
});

describe('node switching distinctness', () => {
  it('renders each node with only its own title and body, never a neighbour’s', () => {
    const a = { ...step(), id: 'step-a', label: '步骤甲' };
    const b = { ...step(), id: 'step-b', label: '步骤乙' };
    const htmlA = render(a);
    const htmlB = render(b);
    expect(htmlA).toContain('步骤甲');
    expect(htmlA).not.toContain('步骤乙');
    expect(htmlB).toContain('步骤乙');
    expect(htmlB).not.toContain('步骤甲');
  });

  it('renders distinct markups for step, artifact and entry nodes', () => {
    const stepHtml = render(step());
    const artifactHtml = render(artifact());
    const entryHtml = render(entry());
    // Step: three tabs. Artifact: review button, no tabs. Entry: editable textarea.
    expect(stepHtml).toContain('data-drawer-tabs="true"');
    expect(artifactHtml).not.toContain('data-drawer-tabs="true"');
    expect(artifactHtml).toContain('展开审校 / 编辑');
    expect(entryHtml).toContain('data-entry-textarea="true"');
  });
});


function runWithNodes(
  nodes: RunView['nodes'],
  status: RunView['status'] = 'failed',
): RunView {
  return { ...runView(), status, nodes };
}

describe('single-step AI edit entries & runtime 临时纠偏 (Issue #82 WP2B)', () => {
  it('no longer renders the old ConverseBlock dual-mode form anywhere', () => {
    const html = render(lightStep(), 'settings');
    expect(html).not.toContain('让助手微调此步骤');
    expect(html).not.toContain('改流程模板');
    expect(html).not.toContain('data-converse-mode');
  });

  it('shows the header 「AI 修改此步」 button that opens the step-edit drawer', async () => {
    const onOpenAgent = vi.fn();
    const container = await mount(
      <NodeDetailDrawer {...baseProps(step(), 'overview')} onOpenAgent={onOpenAgent} />,
    );
    const btn = buttonByText(container, 'AI 修改此步');
    expect(btn).toBeDefined();
    act(() => btn?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenAgent).toHaveBeenCalledWith('step-1');
  });

  it('hides the header entry and the runtime steer entry in a read-only snapshot', () => {
    const html = renderToStaticMarkup(
      <NodeDetailDrawer
        {...baseProps(step(), 'overview')}
        readOnly
        onOpenAgent={() => undefined}
        onRuntimeSteer={() => undefined}
      />,
    );
    expect(html).not.toContain('AI 修改此步');
    expect(html).not.toContain('向本次运行发送临时纠偏');
  });

  it('shows the temporary steering entry only while run is queued/running/waiting_approval', () => {
    for (const status of ['queued', 'running', 'waiting_approval'] as const) {
      const html = renderToStaticMarkup(
        <NodeDetailDrawer
          {...baseProps(step(), 'overview')}
          run={{ ...runView(), status }}
          onRuntimeSteer={() => undefined}
        />,
      );
      expect(html).toContain('向本次运行发送临时纠偏');
    }
    const ended = renderToStaticMarkup(
      <NodeDetailDrawer
        {...baseProps(step(), 'overview')}
        run={{ ...runView(), status: 'succeeded' }}
        onRuntimeSteer={() => undefined}
      />,
    );
    expect(ended).not.toContain('向本次运行发送临时纠偏');
  });

  it('sends a temporary correction through onRuntimeSteer with the honest waiting_approval hint', async () => {
    const onRuntimeSteer = vi.fn();
    const activeRun: RunView = { ...runView(), status: 'waiting_approval' };
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(step(), 'overview')}
        run={activeRun}
        onRuntimeSteer={onRuntimeSteer}
      />,
    );
    expect(container.textContent).toContain('该步骤待审批');
    const input = container.querySelector('[data-runtime-steer="true"] input') as HTMLInputElement;
    setInputValue(input, '这次只把语气调轻松');
    clickButton(container, '发送纠偏');
    expect(onRuntimeSteer).toHaveBeenCalledWith('step-1', '这次只把语气调轻松');
  });

  it('keeps the send-correction button on one line without overflowing its input row', async () => {
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(step(), 'overview')}
        run={{ ...runView(), status: 'running' }}
        onRuntimeSteer={() => undefined}
      />,
    );
    const input = container.querySelector<HTMLInputElement>('[data-runtime-steer="true"] input');
    const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (candidate) => candidate.textContent?.trim() === '发送纠偏',
    );
    expect(input?.className).toContain('min-w-0');
    expect(button?.className).toContain('whitespace-nowrap');
    expect(button?.className).toContain('shrink-0');
  });
});

describe('artifact drawer failure state', () => {
  it('shows the failure pill, plain-Chinese reason, both retry scopes and the settings shortcut', () => {
    const failedRun = runWithNodes([
      { nodeId: 'step-1', state: 'succeeded', attempt: 1 },
      { nodeId: 'art-1', state: 'failed', attempt: 1, error: 'fetch failed' },
    ]);
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(artifact())} run={failedRun} />,
    );
    expect(html).toContain('失败');
    expect(html).toContain('连不上模型服务，请检查设置里的 Base URL 与网络');
    expect(html).toContain('仅重试此步');
    expect(html).toContain('重跑下游');
    expect(html).toContain('去检查模型设置');
    expect(html).toContain('data-artifact-failure="true"');
  });

  it('attributes a missing artifact error to the producing step', () => {
    const failedRun = runWithNodes([
      { nodeId: 'step-1', state: 'failed', attempt: 1, error: 'fetch failed' },
      { nodeId: 'art-1', state: 'failed', attempt: 1 },
    ]);
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(artifact())} run={failedRun} />,
    );
    expect(html).toContain('上游「小红书爆款图文改写」执行失败：连不上模型服务');
  });

  it('omits the model-settings shortcut for a business failure', () => {
    const failedRun = runWithNodes([
      { nodeId: 'step-1', state: 'succeeded', attempt: 1 },
      {
        nodeId: 'art-1',
        state: 'failed',
        attempt: 1,
        error: 'cannot read output manifest: missing',
      },
    ]);
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(artifact())} run={failedRun} />,
    );
    expect(html).toContain('这个节点没有产出约定的产物文件，请重跑一次');
    expect(html).not.toContain('去检查模型设置');
  });

  it('invokes the retry and settings callbacks from the failure block', async () => {
    const onRerun = vi.fn();
    const onOpenSettings = vi.fn();
    const failedRun = runWithNodes([
      { nodeId: 'step-1', state: 'succeeded', attempt: 1 },
      { nodeId: 'art-1', state: 'failed', attempt: 1, error: 'fetch failed' },
    ]);
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(artifact())}
        run={failedRun}
        onRerun={onRerun}
        onOpenSettings={onOpenSettings}
      />,
    );
    clickButton(container, '仅重试此步');
    clickButton(container, '重跑下游');
    clickButton(container, '去检查模型设置');
    expect(onRerun).toHaveBeenCalledWith('art-1', 'single');
    expect(onRerun).toHaveBeenCalledWith('art-1', 'downstream');
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

describe('step drawer failure state', () => {
  it('offers both explicit retry scopes and the conditional settings shortcut', () => {
    const failedRun = runWithNodes([
      { nodeId: 'step-1', state: 'failed', attempt: 1, error: 'fetch failed' },
      { nodeId: 'art-1', state: 'skipped', attempt: 1 },
    ]);
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(step())} run={failedRun} />,
    );
    expect(html).toContain('连不上模型服务，请检查设置里的 Base URL 与网络');
    expect(html).toContain('仅重试此步');
    expect(html).toContain('重跑下游');
    expect(html).toContain('去检查模型设置');
    expect(html).not.toContain('重试此步骤');
  });

  it('hides the settings shortcut when the step failed for a business reason', () => {
    const failedRun = runWithNodes([
      { nodeId: 'step-1', state: 'failed', attempt: 1, error: 'node n1 timed out' },
      { nodeId: 'art-1', state: 'skipped', attempt: 1 },
    ]);
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(step())} run={failedRun} />,
    );
    expect(html).toContain('这个节点运行超时，请重试');
    expect(html).not.toContain('去检查模型设置');
  });

  it('lays out the three recovery zones: retry, retry with an opinion, and relay', () => {
    const failedRun = runWithNodes([
      { nodeId: 'step-1', state: 'failed', attempt: 1, error: 'fetch failed' },
      { nodeId: 'art-1', state: 'skipped', attempt: 1 },
    ]);
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(step())} run={failedRun} />,
    );
    // Zone 1: plain retry.
    expect(html).toContain('仅重试此步');
    // Zone 2: retry carrying a revision instruction.
    expect(html).toContain('带修改意见重试');
    expect(html).toContain('带上意见仅重试此步');
    expect(html).toContain('带上意见重跑下游');
    expect(html).toContain('告诉 AI 怎么调整');
    // Zone 3: the human-relay panel.
    expect(html).toContain('data-relay-panel="true"');
    expect(html).toContain('使用此内容接力跑下游');
    expect(html).toContain('跳过此步 · 用我手填的替代内容继续跑');
  });

  it('does not call onRerun for an empty opinion and passes the instruction when filled', async () => {
    const onRerun = vi.fn();
    const failedRun = runWithNodes([
      { nodeId: 'step-1', state: 'failed', attempt: 1, error: 'fetch failed' },
      { nodeId: 'art-1', state: 'skipped', attempt: 1 },
    ]);
    const container = await mount(
      <NodeDetailDrawer {...baseProps(step())} run={failedRun} onRerun={onRerun} />,
    );

    // Empty opinion: the buttons are disabled and a click must not fire the handler.
    const emptyButton = buttonByText(container, '带上意见仅重试此步') as HTMLButtonElement;
    expect(emptyButton.disabled).toBe(true);
    act(() => {
      emptyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onRerun).not.toHaveBeenCalled();

    const revision = container.querySelector('textarea[data-revision-input="true"]') as HTMLTextAreaElement;
    setTextareaValue(revision, '语言更口语化，控制在 300 字以内');
    clickButton(container, '带上意见仅重试此步');
    expect(onRerun).toHaveBeenCalledWith('step-1', 'single', '语言更口语化，控制在 300 字以内');
  });
});

describe('step drawer aborted terminal state (Issue #25 UX R1)', () => {
  it('shows the 已中止 badge, not 失败, and the persisted token usage', () => {
    const abortedRun = runWithNodes(
      [
        {
          nodeId: 'step-1',
          state: 'aborted',
          attempt: 1,
          error: '操作员手动中止本次运行',
          usage: {
            promptTokens: 800,
            completionTokens: 220,
            sandboxSeconds: 0,
            modelCalls: 1,
            durationMs: 8000,
            estimatedCostUsdMicros: 2600,
          },
        },
        { nodeId: 'art-1', state: 'skipped', attempt: 1 },
      ],
      'aborted',
    );
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(step())} run={abortedRun} />,
    );
    // The badge reads 已中止 on the neutral/amber tone, never the red 失败.
    expect(html).toContain('已中止');
    expect(html).not.toContain('>失败<');
    expect(html).toContain('bg-warning-soft');
    expect(html).not.toContain('bg-danger-soft');
    // The persisted token usage is shown even though the step did not succeed.
    expect(html).toContain('data-usage-line="true"');
    expect(html).toContain('1,020 Token');
    expect(html).toContain('8.0 秒');
  });
});

describe('human-relay artifact', () => {
  it('shows the relay badge and hides “恢复 AI 原稿” for a human-relay artifact', () => {
    const relayRun = runWithNodes([
      { nodeId: 'step-1', state: 'succeeded', attempt: 1 },
      {
        nodeId: 'art-1',
        state: 'succeeded',
        attempt: 1,
        artifact: {
          artifactId: 'a1',
          runId: 'run-1',
          nodeId: 'art-1',
          attempt: 1,
          inputHash: 'h',
          type: 'markdown',
          summary: '人工填写的接力文案',
          storageUri: 'sl://x',
          sizeBytes: 20,
          origin: 'human_relay',
        },
      },
    ]);
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(artifact())} run={relayRun} />,
    );
    expect(html).toContain('已人工接力');
    expect(html).not.toContain('恢复 AI 原稿');
    // Viewing stays available; there is no AI original to restore.
    expect(html).toContain('展开审校 / 编辑');
  });
});

describe('secret reference hint (Issue #33)', () => {
  const secretStep = (): StepNode => ({
    id: 'step-secret',
    nodeType: 'step',
    label: '受控调用',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: '用 {{param:accessToken}} 调用受控接口' },
    inputs: [],
    outputs: [],
    config: {},
    budget: { maxTokens: 1024 },
  });

  it('warns gently when a prompt references a sensitive shared parameter', () => {
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(secretStep(), 'settings')} secretParamKeys={['accessToken']} />,
    );
    expect(html).toContain('引用了敏感共享参数');
    expect(html).toContain('accessToken');
  });

  it('stays quiet when the referenced key is not sensitive', () => {
    const html = renderToStaticMarkup(
      <NodeDetailDrawer {...baseProps(secretStep(), 'settings')} secretParamKeys={['otherKey']} />,
    );
    expect(html).not.toContain('引用了敏感共享参数');
  });
});

describe('skill unavailable state (Issue #51)', () => {
  const missingStep = (): StepNode => ({
    ...step(),
    skillRef: { skillId: 'deleted-skill', skillVersion: '1' },
  });
  const availability = (ids: string[], loaded = true) => ({
    knownSkillIds: new Set(ids),
    loaded,
  });

  it('shows the unavailable notice instead of the public-skill entry points', () => {
    const html = renderToStaticMarkup(
      <NodeDetailDrawer
        {...baseProps(missingStep(), 'settings')}
        skillAvailability={availability(['xhs'])}
      />,
    );
    expect(html).toContain('技能不可用：步骤引用的技能已不存在或被删除');
    expect(html).toContain('转为轻量步骤');
    expect(html).not.toContain('公共技能原文');
    expect(html).not.toContain('保存为本图定制指令');
    // The header badge says 技能不可用, never 公共.
    expect(html).not.toContain('>公共<');
  });

  it('does not misreport while the skill list is still loading or failed', () => {
    const html = renderToStaticMarkup(
      <NodeDetailDrawer
        {...baseProps(missingStep(), 'settings')}
        skillAvailability={availability(['xhs'], false)}
      />,
    );
    expect(html).not.toContain('技能不可用：步骤引用的技能已不存在或被删除');
    expect(html).toContain('公共技能原文');
    expect(html).toContain('保存为本图定制指令');
  });

  it('offers a missing placeholder for the deleted skill and filters meta skills out of the switcher', async () => {
    const metaOption: SkillOption = {
      skillId: 'skill-creator',
      name: 'skill-creator',
      description: '系统元技能',
      role: 'meta',
      executionTier: 'agentic',
      inputs: [],
      outputs: [],
      configSchema: [],
    };
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(missingStep(), 'settings')}
        skillOptions={[skillOption, metaOption]}
        skillAvailability={availability(['xhs', 'skill-creator'])}
      />,
    );
    const switcher = Array.from(container.querySelectorAll('select')).find((select) =>
      Array.from(select.options).some((option) => option.textContent?.includes('xhs')),
    ) as HTMLSelectElement | undefined;
    expect(switcher).toBeTruthy();
    expect(switcher!.value).toBe('deleted-skill');
    const values = Array.from(switcher!.options).map((option) => option.value);
    expect(values).toContain('deleted-skill');
    expect(values).not.toContain('skill-creator');
    const placeholder = Array.from(switcher!.options).find(
      (option) => option.value === 'deleted-skill',
    );
    expect(placeholder?.textContent).toContain('技能不可用（已失效）');
  });

  it('converts an unavailable step to a valid light step through updateStep', async () => {
    const onApplyDirect = vi.fn();
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(missingStep(), 'settings')}
        skillAvailability={availability(['xhs'])}
        onApplyDirect={onApplyDirect}
      />,
    );
    clickButton(container, '转为轻量步骤');
    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    const [mutations] = onApplyDirect.mock.calls[0] as [
      Array<{ kind: string; nodeId: string; patch: { lightPrompt?: string } }>,
      string,
    ];
    expect(mutations).toEqual([
      {
        kind: 'updateStep',
        nodeId: 'step-1',
        patch: { lightPrompt: '请完成「小红书爆款图文改写」，按上游输入产出结果。' },
      },
    ]);
    const baseGraph = graph();
    const testGraph: GraphIR = {
      ...baseGraph,
      nodes: baseGraph.nodes.filter((candidate) => candidate.id !== 'step-2'),
    };
    const applied = applyMutations(testGraph, mutations as never);
    const converted = applied.graph.nodes.find((candidate) => candidate.id === 'step-1') as StepNode;
    expect(converted.kind).toBe('light');
    expect(converted.lightSpec?.mode).toBe('inline_prompt');
    expect(converted.lightSpec?.prompt).not.toBe('');
    expect(converted.skillRef).toBeUndefined();
    expect(validateGraph(applied.graph)).toEqual([]);
  });

  it('prefers the original objective when converting to a light step', async () => {
    const onPropose = vi.fn();
    const objectiveStep: StepNode = {
      ...missingStep(),
      config: { objective: '抓取最近 20 条视频的点赞数' },
    };
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(objectiveStep, 'settings')}
        skillAvailability={availability(['xhs'])}
        onPropose={onPropose}
      />,
    );
    clickButton(container, '转为轻量步骤');
    expect(onPropose).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: { lightPrompt: '抓取最近 20 条视频的点赞数' },
        },
      ],
      '转为轻量步骤',
    );
  });
});


describe('skill unavailable state behavior (Issue #51 P2-4)', () => {
  const missingStep = (): StepNode => ({
    ...step(),
    skillRef: { skillId: 'deleted-skill', skillVersion: '1' },
  });
  const availability = (ids: string[], loaded = true) => ({
    knownSkillIds: new Set(ids),
    loaded,
  });

  it('keeps a variant whose base skill was deleted on 定制, never 技能不可用', () => {
    const variantStep: StepNode = {
      ...step(),
      skillRef: {
        skillId: 'deleted-base',
        skillVersion: '1',
        variant: {
          baseSkillId: 'deleted-base',
          baseSkillVersion: '1',
          variantId: 'step-1-variant',
          skillMarkdown: '# 本图定制',
          inputs: [],
          outputs: [],
        },
      },
    };
    const html = renderToStaticMarkup(
      <NodeDetailDrawer
        {...baseProps(variantStep, 'settings')}
        skillAvailability={availability([])}
      />,
    );
    expect(html).toContain('>定制<');
    expect(html).not.toContain('技能不可用');
  });

  it('does not fetch getSkill for an unavailable step', async () => {
    const fetchSpy = vi.fn(
      (..._args: unknown[]) => new Promise<Response>(() => undefined),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      await mount(
        <NodeDetailDrawer
          {...baseProps(missingStep(), 'settings')}
          skillAvailability={availability(['xhs'])}
        />,
      );
      await act(async () => { await Promise.resolve(); });
      const requested = fetchSpy.mock.calls.map((call) => String(call[0]));
      expect(requested.some((url) => url.includes('/skills/deleted-skill'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('fetches getSkill for a healthy public step (positive control)', async () => {
    const fetchSpy = vi.fn(
      (..._args: unknown[]) => new Promise<Response>(() => undefined),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      await mount(
        <NodeDetailDrawer
          {...baseProps(step(), 'settings')}
          skillAvailability={availability(['xhs'])}
        />,
      );
      await act(async () => { await Promise.resolve(); });
      const requested = fetchSpy.mock.calls.map((call) => String(call[0]));
      expect(requested.some((url) => url.includes('/skills/xhs'))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('emits updateStep{skillId} when the switcher selects a legal skill', async () => {
    const other: SkillOption = {
      ...skillOption,
      skillId: 'other-skill',
      name: 'other-skill',
      description: '另一个公共技能',
    };
    const onPropose = vi.fn();
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(step(), 'settings')}
        skillOptions={[skillOption, other]}
        skillAvailability={availability(['xhs', 'other-skill'])}
        onPropose={onPropose}
      />,
    );
    const switcher = Array.from(container.querySelectorAll('select')).find((select) =>
      Array.from(select.options).some((option) => option.textContent?.includes('xhs')),
    ) as HTMLSelectElement | undefined;
    expect(switcher).toBeTruthy();
    setSelectValue(switcher!, 'other-skill');
    expect(onPropose).toHaveBeenCalledWith(
      [{ kind: 'updateStep', nodeId: 'step-1', patch: { skillId: 'other-skill' } }],
      '更换技能',
    );
  });

  it('re-renders a converted step as the light form and saves its prompt again', async () => {
    const applied: Array<{ mutations: unknown[]; label: string }> = [];
    const proposed = vi.fn();
    const initialGraph: GraphIR = {
      ...graph(),
      nodes: graph()
        .nodes.filter((node) => node.id !== 'step-2')
        .map((node) => (node.id === 'step-1' ? missingStep() : node)),
    };
    function Harness(): React.ReactElement {
      const [currentGraph, setCurrentGraph] = React.useState<GraphIR>(initialGraph);
      const current = currentGraph.nodes.find((node) => node.id === 'step-1') as StepNode;
      return (
        <NodeDetailDrawer
          {...baseProps(current, 'settings')}
          graph={currentGraph}
          skillAvailability={availability(['xhs'])}
          onApplyDirect={(mutations, label) => {
            applied.push({ mutations, label });
            setCurrentGraph(applyMutations(currentGraph, mutations as never).graph);
          }}
          onPropose={proposed}
        />
      );
    }
    const container = await mount(<Harness />);
    clickButton(container, '转为轻量步骤');
    expect(applied).toHaveLength(1);
    expect(container.textContent).toContain('执行提示词');
    expect(container.textContent).not.toContain('技能不可用：步骤引用的技能已不存在或被删除');

    const prompt = container.querySelector(
      'textarea[placeholder="这一步要做什么…"]',
    ) as HTMLTextAreaElement | undefined;
    expect(prompt).toBeTruthy();
    setTextareaValue(prompt!, '请根据上游输入写一段总结。');
    act(() => {
      prompt!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(proposed).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: { lightPrompt: '请根据上游输入写一段总结。' },
        },
      ],
      '编辑执行提示词',
    );
  });
});

describe('技能参数 draft sync on external config change (stale-overwrite regression)', () => {
  const objectiveSkill: SkillSummary = {
    ...skill,
    configSchema: [{ key: 'objective', label: 'Objective', type: 'string', required: false }],
  };
  const objectiveStep = (objective: string): StepNode => ({ ...step(), config: { objective } });

  function harness(initial: StepNode, onApplyDirect: () => void) {
    let update: (node: StepNode) => void = () => undefined;
    function Harness(): React.ReactElement {
      const [current, setCurrent] = React.useState<StepNode>(initial);
      update = setCurrent;
      return (
        <NodeDetailDrawer
          {...baseProps(current, 'settings')}
          skills={[objectiveSkill]}
          onApplyDirect={onApplyDirect}
        />
      );
    }
    return { Harness, applyExternal: (node: StepNode) => update(node) };
  }

  function inputByValue(container: HTMLElement, value: string): HTMLInputElement {
    const input = Array.from(container.querySelectorAll('input')).find(
      (candidate) => (candidate as HTMLInputElement).value === value,
    ) as HTMLInputElement | undefined;
    if (input === undefined) throw new Error(`input not found for value: ${value}`);
    return input;
  }

  it('resyncs an untouched objective and never writes the stale value back on blur', async () => {
    const onApplyDirect = vi.fn();
    const { Harness, applyExternal } = harness(
      objectiveStep('旧的 objective：抓取最近 10 个视频'),
      onApplyDirect,
    );
    const container = await mount(<Harness />);

    expect(inputByValue(container, '旧的 objective：抓取最近 10 个视频')).toBeTruthy();

    // An agent edit / undo / redo changes node.config.objective while the drawer stays open.
    await act(async () => {
      applyExternal(objectiveStep('新的 objective：抓取最近 20 个视频'));
    });

    // The clean (never typed into) input immediately shows the latest value.
    const refreshed = inputByValue(container, '新的 objective：抓取最近 20 个视频');

    // Blurring the untouched field must not echo the old draft back over the new value.
    act(() => {
      refreshed.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });

    expect(onApplyDirect).not.toHaveBeenCalled();
    expect(inputByValue(container, '新的 objective：抓取最近 20 个视频').value).toBe(
      '新的 objective：抓取最近 20 个视频',
    );
    // The stale objective text is nowhere left in the form.
    expect(
      Array.from(container.querySelectorAll('input')).some(
        (candidate) => (candidate as HTMLInputElement).value === '旧的 objective：抓取最近 10 个视频',
      ),
    ).toBe(false);
  });

  it('keeps the operator’s in-progress text when config changes externally (dirty wins)', async () => {
    const onApplyDirect = vi.fn();
    const { Harness, applyExternal } = harness(objectiveStep('初始值'), onApplyDirect);
    const container = await mount(<Harness />);

    const input = inputByValue(container, '初始值');
    setInputValue(input, '用户正在输入');

    await act(async () => {
      applyExternal(objectiveStep('外部新值'));
    });

    // A field the operator is actively editing keeps the typed text, not the external value.
    expect(inputByValue(container, '用户正在输入')).toBeTruthy();
    expect(onApplyDirect).not.toHaveBeenCalled();
  });
});

describe('执行记录 auto-follow', () => {
  /** happy-dom has no layout engine: give the panel the box a real overflowing log would have. */
  function stubBox(element: HTMLElement, box: { content: number; viewport: number }): void {
    Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => box.content });
    Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => box.viewport });
  }

  /** Mounting the 执行记录 tab fetches the trace; hold it pending so no test dials the network. */
  async function mountTab(initialTab: DrawerTab): Promise<HTMLDivElement> {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    try {
      return await mount(<NodeDetailDrawer {...baseProps(step(), initialTab)} />);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it('arms follow-tail on the 执行记录 panel only', async () => {
    const history = await mountTab('history');
    expect(
      history.querySelector('[data-drawer-panel="history"]')?.getAttribute('data-follow-tail'),
    ).toBe('true');

    const settings = await mountTab('settings');
    expect(
      settings.querySelector('[data-drawer-panel="settings"]')?.getAttribute('data-follow-tail'),
    ).toBeNull();
  });

  it('turns a wheel gesture over the pill into panel scrolling', async () => {
    const container = await mountTab('history');
    const panel = container.querySelector<HTMLElement>('[data-drawer-panel="history"]');
    if (panel === null) throw new Error('execution log panel missing');
    stubBox(panel, { content: 900, viewport: 300 });
    act(() => {
      panel.scrollTop = 200;
      panel.dispatchEvent(new Event('scroll'));
    });
    const jump = panel.parentElement?.querySelector<HTMLElement>('[data-jump-to-latest="true"]');
    expect(jump).not.toBeNull();

    act(() => {
      jump?.dispatchEvent(new WheelEvent('wheel', { deltaY: 90, bubbles: true }));
    });

    expect(panel.scrollTop).toBe(290);

    // The empty part of the reserved band forwards the wheel as well.
    const strip = panel.parentElement?.querySelector<HTMLElement>('[data-jump-to-latest-strip="true"]');
    expect(strip).not.toBeNull();
    act(() => {
      strip?.dispatchEvent(new WheelEvent('wheel', { deltaY: 50, bubbles: true }));
    });

    expect(panel.scrollTop).toBe(340);
  });

  it('offers 回到底部 after the operator scrolls up and returns to the newest entry on click', async () => {
    const container = await mountTab('history');
    const panel = container.querySelector<HTMLElement>('[data-drawer-panel="history"]');
    if (panel === null) throw new Error('execution log panel missing');
    stubBox(panel, { content: 900, viewport: 300 });

    act(() => {
      panel.scrollTop = 0;
      panel.dispatchEvent(new Event('scroll'));
    });

    expect(panel.getAttribute('data-follow-tail')).toBe('false');
    const jump = panel.parentElement?.querySelector<HTMLElement>('[data-jump-to-latest="true"]');
    expect(jump?.textContent).toContain('回到底部');

    act(() => {
      jump?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(panel.scrollTop).toBe(900);
    expect(panel.getAttribute('data-follow-tail')).toBe('true');
    expect(panel.parentElement?.querySelector('[data-jump-to-latest="true"]')).toBeNull();
  });
});

/*
 * WP-B (Issue #67 AC-1/AC-2/AC-4): the artifact drawer body is the shared `ArtifactPreview`
 * at drawer density, not a bespoke switch. These lock what that means in the rendered DOM —
 * a JSON artifact is a real collapsible tree, a markdown one is a real table, and the
 * download button carries a save-as URL with the right extension — plus the "no second
 * full-screen review button" rule.
 */

function mediaGraph(media: MediaKind): GraphIR {
  const base = graph();
  return {
    ...base,
    nodes: base.nodes.map((node) =>
      node.id === 'art-1'
        ? { ...(node as ArtifactNode), dataType: { ...(node as ArtifactNode).dataType, media } }
        : node,
    ),
  };
}

function mediaRun(
  media: MediaKind,
  opts: { downloadUrl?: string; artifactUrl?: string } = {},
): RunView {
  const base = runView();
  return {
    ...base,
    nodes: base.nodes.map((node) =>
      node.nodeId === 'art-1'
        ? {
            ...node,
            ...(opts.artifactUrl === undefined ? { artifactUrl: undefined } : { artifactUrl: opts.artifactUrl }),
            ...(opts.downloadUrl === undefined ? {} : { downloadUrl: opts.downloadUrl }),
            artifact: node.artifact === undefined ? undefined : { ...node.artifact, type: media },
          }
        : node,
    ),
  };
}

function previewFor(media: MediaKind): ArtifactPreviewResponse {
  if (media === 'json') {
    return {
      artifactId: 'a1',
      media,
      json: { ok: true },
      url: '/storage/obj',
      sizeBytes: 10,
    };
  }
  return { artifactId: 'a1', media, text: '正文', url: '/storage/obj', sizeBytes: 10 };
}

function drawerNode(
  media: MediaKind,
  opts: {
    run?: RunView;
    preview?: ArtifactPreviewResponse;
    withPreview?: boolean;
  } = {},
): React.ReactElement {
  const g = mediaGraph(media);
  const node = g.nodes.find((candidate) => candidate.id === 'art-1') as ArtifactNode;
  return (
    <NodeDetailDrawer
      {...baseProps(node)}
      graph={g}
      run={opts.run ?? mediaRun(media, { artifactUrl: undefined })}
      previews={opts.withPreview === false ? {} : { 'art-1': opts.preview ?? previewFor(media) }}
    />
  );
}

describe('artifact drawer preview body (WP-B)', () => {
  it('renders a JSON artifact as the shared collapsible tree, with paging for a big array', async () => {
    const preview: ArtifactPreviewResponse = {
      artifactId: 'a1',
      media: 'json',
      json: {
        meta: { title: '示例' },
        tags: ['a', 'b', 'c'],
        big: Array.from({ length: 50 }, (_, index) => index),
      },
      url: '/storage/a.json',
      sizeBytes: 120,
    };
    const container = await mount(drawerNode('json', { preview }));

    // The full tree, not the card's field summary.
    expect(container.querySelector('[data-json-tree="drawer"]')).not.toBeNull();
    expect(container.textContent).toContain('列表 · 3 项');

    // Expand a folded nested branch and fold it again.
    const expandMeta = container.querySelector('button[aria-label="展开 meta"]') as HTMLButtonElement;
    expect(expandMeta).not.toBeNull();
    act(() => expandMeta.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(container.querySelector('[data-json-path="$.meta.title"]')).not.toBeNull();
    const collapseMeta = container.querySelector('button[aria-label="折叠 meta"]') as HTMLButtonElement;
    act(() => collapseMeta.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(container.querySelector('[data-json-path="$.meta.title"]')).toBeNull();

    // The 50-entry array is paged, not dumped: expanding it offers 展开更多.
    const expandBig = container.querySelector('button[aria-label="展开 big"]') as HTMLButtonElement;
    act(() => expandBig.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const loadMore = container.querySelector('[data-json-load-more="true"]');
    expect(loadMore).not.toBeNull();
    expect(loadMore?.textContent).toContain('展开更多');
  });

  it('typesets a markdown artifact into a real table, never raw pipe syntax', async () => {
    const preview: ArtifactPreviewResponse = {
      artifactId: 'a1',
      media: 'markdown',
      text: '| 名称 | 数量 |\n| --- | --- |\n| 冷萃 | 2 |',
      url: '/storage/x.md',
      sizeBytes: 40,
    };
    const container = await mount(drawerNode('markdown', { preview }));
    expect(container.querySelector('[data-markdown-prose="drawer"]')).not.toBeNull();
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.textContent).not.toContain('|---|');
    expect(container.textContent).toContain('冷萃');
  });

  it('downloads text-like artifacts with a save-as URL and the correct extension', async () => {
    const cases: Array<{ media: MediaKind; ext: string }> = [
      { media: 'json', ext: 'json' },
      { media: 'markdown', ext: 'md' },
      { media: 'text', ext: 'txt' },
    ];
    for (const { media, ext } of cases) {
      // No run downloadUrl: the drawer must still derive a *named* save-as URL with the
      // canonical extension (the old fallback used only the bare label).
      const container = await mount(drawerNode(media));
      const button = container.querySelector('[data-download-url]');
      expect(button, `download button for ${media}`).not.toBeNull();
      const raw = button?.getAttribute('data-download-url') ?? '';
      const url = decodeURIComponent(raw);
      expect(url).toContain('download=1');
      expect(url).toContain('name=');
      expect(url).toContain('小红书首图文案');
      expect(url.endsWith(`.${ext}`)).toBe(true);
      // The button is enabled because a real URL exists.
      expect((button as HTMLButtonElement).disabled).toBe(false);
    }
  });

  it("prefers the backend's downloadUrl when the run view carries one", async () => {
    const backendUrl = '/storage/obj?download=1&name=%E5%B0%8F%E7%BA%A2%E4%B9%A6.json';
    const container = await mount(
      drawerNode('json', { run: mediaRun('json', { artifactUrl: undefined, downloadUrl: backendUrl }) }),
    );
    const button = container.querySelector('[data-download-url]');
    expect(button?.getAttribute('data-download-url')).toBe(backendUrl);
  });

  it('restores the album counter and image alt for a multi-image artifact (P2-3)', async () => {
    const base = mediaRun('image', { artifactUrl: undefined });
    const run: RunView = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.nodeId === 'art-1'
          ? { ...node, mediaUrls: ['/storage/a.png', '/storage/b.png', '/storage/c.png'] }
          : node,
      ),
    };
    const preview: ArtifactPreviewResponse = {
      artifactId: 'a1',
      media: 'image',
      url: '/storage/a.png',
      sizeBytes: 10,
    };
    const container = await mount(drawerNode('image', { run, preview }));

    // The drawer regained what the shared single-image body dropped: the album count...
    expect(container.querySelector('[data-image-count="true"]')?.textContent).toContain(
      '共 3 张图片',
    );
    // ...and an `alt` of the node's readable label on the shown frame, sourced from node.label.
    const img = container.querySelector('[data-media-frame="image"] img') as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img?.getAttribute('alt')).toBe('小红书首图文案');
  });

  it('shows exactly one review entry point and never a second full-screen button', async () => {
    const container = await mount(<NodeDetailDrawer {...baseProps(artifact())} />);
    // One bottom "展开审校 / 编辑" primary button, and no added top "全屏审校" control.
    const entries = Array.from(container.querySelectorAll('button')).filter(
      (button) => (button.textContent ?? '').trim() === '展开审校 / 编辑',
    );
    expect(entries).toHaveLength(1);
    expect(container.textContent).not.toContain('全屏审校');
  });
});

describe('底栏重跑下游 entry (Issue #83 UX R1 P1)', () => {
  it('dispatches the footer 重跑下游 button as downstream scope (shared degradation path)', async () => {
    const onRerun = vi.fn();
    const container = await mount(
      <NodeDetailDrawer {...baseProps(step(), 'settings')} onRerun={onRerun} />,
    );
    // The footer pair 「单步重跑」「重跑下游」 is unique to the fixed bottom bar; locate the
    // downstream sibling from the single-run button so we do not hit a same-labelled button
    // elsewhere (e.g. the failed-overview recovery block).
    const single = buttonByText(container, '单步重跑');
    expect(single).toBeDefined();
    const footer = single!.parentElement as HTMLElement;
    const downstream = Array.from(footer.querySelectorAll('button')).find(
      (candidate) => (candidate.textContent ?? '').trim() === '重跑下游',
    ) as HTMLButtonElement | undefined;
    expect(downstream).toBeDefined();
    act(() => single!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    act(() => downstream!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onRerun).toHaveBeenCalledWith('step-1', 'single');
    expect(onRerun).toHaveBeenCalledWith('step-1', 'downstream');
  });
});

describe('read-only history replay (Issue #122 review P0-1)', () => {
  it('disables every settings control and artifact approval switch in a snapshot', async () => {
    const settings = await mount(
      <NodeDetailDrawer {...baseProps(step(), 'settings')} readOnly />,
    );
    expect(settings.querySelector('fieldset')?.disabled).toBe(true);
    expect(settings.querySelector('select')?.disabled).toBe(true);
    expect(buttonByText(settings, '保存为本图定制指令')?.disabled).toBe(true);
    const artifactView = await mount(<NodeDetailDrawer {...baseProps(artifact())} readOnly />);
    const switches = Array.from(artifactView.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
    expect(switches.length).toBeGreaterThan(0);
    expect(switches.every((control) => control.disabled)).toBe(true);
  });

  it('hides the empty 本次使用 line when the step has no model usage snapshot', () => {
    const html = render(step());
    expect(html).not.toContain('本次使用：—');
  });

  it('hides the AI diagnosis and revision-retry controls and disables retry in the step drawer', async () => {
    const failedRun = runWithNodes([
      { nodeId: 'step-1', state: 'failed', attempt: 1, error: 'fetch failed' },
      { nodeId: 'art-1', state: 'skipped', attempt: 1 },
    ]);
    const onDiagnoseFailure = vi.fn();
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(step())}
        run={failedRun}
        readOnly
        onDiagnoseFailure={onDiagnoseFailure}
      />,
    );
    // The #95 diagnose entry is gone, and the "带修改意见重试" block is withheld.
    expect(container.querySelector('[data-node-diagnose]')).toBeNull();
    expect(container.textContent).not.toContain('按本次报错 AI 诊断修复');
    expect(container.querySelector('[data-rerun-instruction]')).toBeNull();
    // The retry scopes remain visible but disabled, so nothing can be written.
    const single = buttonByText(container, '仅重试此步');
    const downstream = buttonByText(container, '重跑下游');
    expect(single?.disabled).toBe(true);
    expect(downstream?.disabled).toBe(true);
  });
});

describe('drawer alignment and interruption entries (Issue #136)', () => {
  function alignmentGraph(): GraphIR {
    const base = graph();
    return {
      ...base,
      nodes: base.nodes.map((node) => {
        if (node.id === 'step-1' && node.nodeType === 'step') {
          return {
            ...node,
            outputs: [
              {
                slot: 'out',
                label: 'out',
                required: true,
                dataType: {
                  media: 'json',
                  cardinality: 'single',
                  requiredFields: { title: 'string', 'videos[].likes': 'number' },
                },
              },
            ],
          };
        }
        if (node.id === 'art-1' && node.nodeType === 'artifact') {
          return { ...node, dataType: { media: 'json', cardinality: 'single' } };
        }
        return node;
      }),
    };
  }

  it('renders the alignment entry for the focused artifact and calls onOpenAlignment', async () => {
    const onOpenAlignment = vi.fn();
    const props = {
      ...baseProps(artifact()),
      graph: alignmentGraph(),
      onOpenAlignment,
    };
    const html = renderToStaticMarkup(<NodeDetailDrawer {...props} />);
    expect(html).toContain('data-drawer-alignment-entry="true"');
    expect(html).toContain('上下游联动对齐');
    expect(html).toContain('产物「小红书首图文案」尚未同步');
    expect(html).toContain('title、videos[].likes');

    const container = await mount(<NodeDetailDrawer {...props} />);
    const button = container.querySelector<HTMLButtonElement>('[data-drawer-alignment-action="true"]');
    expect(button).not.toBeNull();
    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenAlignment).toHaveBeenCalledWith('art-1');
  });

  it('hides the alignment entry when the callback is absent or the graph is aligned', () => {
    expect(render(artifact())).not.toContain('data-drawer-alignment-entry');
    expect(
      renderToStaticMarkup(
        <NodeDetailDrawer
          {...baseProps(artifact())}
          graph={alignmentGraph()}
          onOpenAlignment={() => undefined}
        />,
      ),
    ).toContain('data-drawer-alignment-entry="true"');
    expect(
      renderToStaticMarkup(
        <NodeDetailDrawer
          {...baseProps(artifact())}
          onOpenAlignment={() => undefined}
        />,
      ),
    ).not.toContain('data-drawer-alignment-entry');
  });

  it('renders local_network_access and sensitive_action interruption entries and forwards the checkpoint', async () => {
    const checkpoint: NonNullable<NodeStream['checkpoint']> = {
      checkpointKind: 'local_network_access',
      reason: '需要访问局域网内的打印机服务：' + '很长的说明'.repeat(12),
      browserSessionId: 'sess-1',
    };
    const stream: NodeStream = {
      attempt: 1,
      text: '',
      tools: [],
      waiting: true,
      lastSeq: 1,
      fromCache: false,
      edited: false,
      checkpoint,
    };
    const onOpenInterruption = vi.fn();
    const props = {
      ...baseProps(step()),
      streams: { 'step-1': stream },
      onOpenInterruption,
    };
    const html = renderToStaticMarkup(<NodeDetailDrawer {...props} />);
    expect(html).toContain('data-drawer-interruption-entry="true"');
    expect(html).toContain('需要本地地址授权');
    expect(html).toContain('处理授权');
    expect(html).toContain('break-words');

    const container = await mount(<NodeDetailDrawer {...props} />);
    const button = container.querySelector<HTMLButtonElement>(
      '[data-drawer-interruption-action="true"]',
    );
    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenInterruption).toHaveBeenCalledWith('step-1', checkpoint);

    const sensitive = renderToStaticMarkup(
      <NodeDetailDrawer
        {...baseProps(step())}
        streams={{
          'step-1': {
            ...stream,
            checkpoint: {
              checkpointKind: 'sensitive_action',
              action: '提交订单并扣款',
            },
          },
        }}
        onOpenInterruption={() => undefined}
      />,
    );
    expect(sensitive).toContain('需要确认高危操作');
    expect(sensitive).toContain('提交订单并扣款');
    expect(sensitive).toContain('确认操作');
  });

  it('wraps long error and failure copy in the drawer', () => {
    const props = baseProps(step());
    const html = renderToStaticMarkup(
      <NodeDetailDrawer
        {...props}
        run={{
          ...props.run!,
          nodes: [
            {
              nodeId: 'step-1',
              state: 'failed',
              attempt: 1,
              error: '技能执行失败：' + '非常长的错误原因'.repeat(20),
            },
          ],
        }}
      />,
    );
    expect(html).toContain('break-words font-body-sm text-body-sm leading-relaxed text-danger-ink');
  });
});

describe('artifact 展开查看 / 展开审校 entry (Issue #170)', () => {
  it('keeps the bottom expand button enabled and clickable in read-only with 展开查看 copy', async () => {
    const onOpenReview = vi.fn();
    const container = await mount(
      <NodeDetailDrawer {...baseProps(artifact())} readOnly onOpenReview={onOpenReview} />,
    );
    const button = buttonByText(container, '展开查看');
    expect(button).toBeDefined();
    expect(button?.disabled).toBe(false);
    expect(button?.getAttribute('title')).toBe('展开查看');
    act(() => button!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenReview).toHaveBeenCalledWith('art-1');
    // Every other write control stays disabled in a read-only snapshot.
    expect(buttonByText(container, '替换文件')?.disabled).toBe(true);
  });

  it('keeps the 展开审校 / 编辑 copy and fires the callback when editable', async () => {
    const onOpenReview = vi.fn();
    const container = await mount(
      <NodeDetailDrawer {...baseProps(artifact())} onOpenReview={onOpenReview} />,
    );
    const button = buttonByText(container, '展开审校 / 编辑');
    expect(button).toBeDefined();
    expect(button?.disabled).toBe(false);
    expect(button?.getAttribute('title')).toBe('展开审校 / 编辑');
    act(() => button!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenReview).toHaveBeenCalledWith('art-1');
  });
});
