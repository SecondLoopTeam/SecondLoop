// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { TextReviewModal } from './TextReviewModal.js';
import { JsonReviewModal } from './JsonReviewModal.js';
import { ImageReviewModal } from './ImageReviewModal.js';
import { MediaReviewModal } from './MediaReviewModal.js';
import { FileReviewModal } from './FileReviewModal.js';

/**
 * Issue #168 / T1c: the read-only contract every single-artifact review modal shares.
 *
 * A review opened from history / an archived run is for reading, not editing. Under
 * `readOnly` each of the five modals must (a) drop the shared `ReadOnlyNoticeBanner`, (b)
 * disable or remove every write / review control — replace, restore, reject, save, approve —
 * and (c) leave `readOnly` undefined behaviour byte-for-byte identical to the editable modal.
 */

const noop = (): void => undefined;

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

function theMount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  mounted.push({ root, container });
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => (button.textContent ?? '').trim() === text,
  );
}

const banner = (container: HTMLElement): Element | null =>
  container.querySelector('[data-read-only-notice="true"]');

// ---------------------------------------------------------------------------------------
// TextReviewModal
// ---------------------------------------------------------------------------------------
function textProps(over: Partial<React.ComponentProps<typeof TextReviewModal>> = {}) {
  return {
    label: '文案',
    text: '# 标题\n\n正文',
    manual: true,
    waitingApproval: true,
    upstream: [],
    sharedSettings: [],
    hasAiOriginal: true,
    onChange: noop,
    onApprove: noop,
    onReject: noop,
    onSaveOnly: noop,
    onRestore: noop,
    onClose: noop,
    busy: false,
    ...over,
  };
}

describe('TextReviewModal readOnly', () => {
  it('shows the shared banner, drops every write control and 恢复 AI 原稿', () => {
    const container = theMount(<TextReviewModal {...textProps({ readOnly: true })} />);
    expect(banner(container)).not.toBeNull();
    for (const label of ['打回重做', '采纳放行', '保存修改并放行', '保存修改', '恢复 AI 原稿']) {
      expect(buttonByText(container, label)).toBeUndefined();
    }
    expect(buttonByText(container, '关闭')).toBeDefined();
  });

  it('makes the raw editor read-only', () => {
    const container = theMount(<TextReviewModal {...textProps({ readOnly: true })} />);
    const rawTab = buttonByText(container, '原文编辑');
    act(() => {
      rawTab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.readOnly).toBe(true);
  });

  it('hides the empty 对比 AI 原稿 tab when there is no baseline', () => {
    const container = theMount(
      <TextReviewModal {...textProps({ readOnly: true, hasAiOriginal: false })} />,
    );
    expect(buttonByText(container, '对比 AI 原稿')).toBeUndefined();
  });

  it('keeps the editable footer and no banner when readOnly is undefined', () => {
    const container = theMount(<TextReviewModal {...textProps({ aiOriginal: { text: 'AI 原稿内容' } })} />);
    expect(banner(container)).toBeNull();
    expect(buttonByText(container, '打回重做')).toBeDefined();
    expect(buttonByText(container, '采纳放行')).toBeDefined();
    // 可编辑且有有效基线时才保留对比页签。
    expect(buttonByText(container, '对比 AI 原稿')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------------------
// JsonReviewModal
// ---------------------------------------------------------------------------------------
function jsonProps(over: Partial<React.ComponentProps<typeof JsonReviewModal>> = {}) {
  return {
    label: '结构化',
    text: '{"items":[{"title":"a"}]}',
    manual: true,
    waitingApproval: true,
    upstream: [],
    sharedSettings: [],
    hasAiOriginal: true,
    onChange: noop,
    onApprove: noop,
    onReject: noop,
    onSaveOnly: noop,
    onRestore: noop,
    onClose: noop,
    busy: false,
    ...over,
  };
}

describe('JsonReviewModal readOnly', () => {
  it('shows the shared banner, drops every write control and 恢复 AI 原稿', () => {
    const container = theMount(<JsonReviewModal {...jsonProps({ readOnly: true })} />);
    expect(banner(container)).not.toBeNull();
    for (const label of ['打回重做', '采纳放行', '保存修改并放行', '保存修改', '恢复 AI 原稿']) {
      expect(buttonByText(container, label)).toBeUndefined();
    }
    expect(buttonByText(container, '关闭')).toBeDefined();
  });

  it('hides the empty 对比 AI 原稿 tab when there is no baseline', () => {
    const container = theMount(
      <JsonReviewModal {...jsonProps({ readOnly: true, hasAiOriginal: false })} />,
    );
    expect(container.querySelector('[data-tab="compare"]')).toBeNull();
  });

  it('keeps the editable footer, no banner, and the compare tab when readOnly is undefined', () => {
    const container = theMount(<JsonReviewModal {...jsonProps({ aiOriginal: { json: { a: 1 } } })} />);
    expect(banner(container)).toBeNull();
    expect(buttonByText(container, '打回重做')).toBeDefined();
    expect(buttonByText(container, '采纳放行')).toBeDefined();
    expect(container.querySelector('[data-tab="compare"]')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------------------
// ImageReviewModal
// ---------------------------------------------------------------------------------------
function imageProps(over: Partial<React.ComponentProps<typeof ImageReviewModal>> = {}) {
  return {
    label: '封面',
    activeNodeId: 'n1',
    manual: true,
    waitingApproval: true,
    hasAiOriginal: true,
    candidates: [
      {
        nodeId: 'n1',
        label: '封面',
        artifact: null,
        preview: { artifactId: 'a1', media: 'image' as const, url: 'https://x/one.png', sizeBytes: 1 },
        current: true,
      },
    ],
    onSelect: noop,
    onApprove: noop,
    onReject: noop,
    onReplace: noop,
    onRestore: noop,
    onClose: noop,
    busy: false,
    ...over,
  };
}

describe('ImageReviewModal readOnly', () => {
  it('shows the banner, disables replace, drops restore and the write footer', () => {
    const container = theMount(<ImageReviewModal {...imageProps({ readOnly: true })} />);
    expect(banner(container)).not.toBeNull();
    const replace = buttonByText(container, '上传本地图片替换');
    expect(replace).toBeDefined();
    expect(replace?.disabled).toBe(true);
    expect(buttonByText(container, '恢复 AI 原图')).toBeUndefined();
    for (const label of ['采纳放行', '打回重做']) {
      expect(buttonByText(container, label)).toBeUndefined();
    }
    expect(buttonByText(container, '关闭')).toBeDefined();
  });

  it('disables candidate selection when several branches exist', () => {
    const container = theMount(
      <ImageReviewModal
        {...imageProps({
          readOnly: true,
          candidates: [
            imageProps().candidates[0]!,
            {
              nodeId: 'n2',
              label: '封面 2',
              artifact: null,
              preview: { artifactId: 'a2', media: 'image' as const, url: 'https://x/two.png', sizeBytes: 1 },
              current: false,
            },
          ],
        })}
      />,
    );
    // The branch chip for the inactive candidate is disabled.
    const chip = buttonByText(container, '封面 2');
    expect(chip).toBeDefined();
    expect(chip?.disabled).toBe(true);
  });

  it('keeps replace + restore and the write footer when readOnly is undefined', () => {
    const container = theMount(<ImageReviewModal {...imageProps()} />);
    expect(banner(container)).toBeNull();
    expect(buttonByText(container, '上传本地图片替换')?.disabled).toBe(false);
    expect(buttonByText(container, '恢复 AI 原图')).toBeDefined();
    expect(buttonByText(container, '采纳放行')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------------------
// MediaReviewModal
// ---------------------------------------------------------------------------------------
function mediaProps(over: Partial<React.ComponentProps<typeof MediaReviewModal>> = {}) {
  return {
    label: '宣传片',
    media: 'video' as const,
    url: 'https://x/clip.mp4',
    manual: true,
    waitingApproval: true,
    hasAiOriginal: true,
    busy: false,
    onApprove: noop,
    onReject: noop,
    onReplace: noop,
    onRestore: noop,
    onClose: noop,
    ...over,
  };
}

describe('MediaReviewModal readOnly', () => {
  it('shows the banner, drops replace / restore and the write footer', () => {
    const container = theMount(<MediaReviewModal {...mediaProps({ readOnly: true })} />);
    expect(banner(container)).not.toBeNull();
    expect(buttonByText(container, '替换视频')).toBeUndefined();
    expect(buttonByText(container, '恢复 AI 原稿')).toBeUndefined();
    for (const label of ['采纳放行', '打回重做']) {
      expect(buttonByText(container, label)).toBeUndefined();
    }
    expect(buttonByText(container, '关闭')).toBeDefined();
  });

  it('keeps replace / restore and the write footer when readOnly is undefined', () => {
    const container = theMount(<MediaReviewModal {...mediaProps()} />);
    expect(banner(container)).toBeNull();
    expect(buttonByText(container, '替换视频')).toBeDefined();
    expect(buttonByText(container, '恢复 AI 原稿')).toBeDefined();
    expect(buttonByText(container, '采纳放行')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------------------
// FileReviewModal
// ---------------------------------------------------------------------------------------
function fileProps(over: Partial<React.ComponentProps<typeof FileReviewModal>> = {}) {
  return {
    label: '报告',
    url: 'https://x/report.zip',
    fileName: 'report.zip',
    sizeLabel: '1.0 MB',
    manual: true,
    waitingApproval: true,
    hasAiOriginal: true,
    busy: false,
    onApprove: noop,
    onReject: noop,
    onReplace: noop,
    onRestore: noop,
    onClose: noop,
    ...over,
  };
}

describe('FileReviewModal readOnly', () => {
  it('shows the banner, drops replace and the write footer, keeps the safe download', () => {
    const container = theMount(<FileReviewModal {...fileProps({ readOnly: true })} />);
    expect(banner(container)).not.toBeNull();
    expect(buttonByText(container, '替换文件')).toBeUndefined();
    for (const label of ['采纳放行', '打回重做', '保存修改']) {
      expect(buttonByText(container, label)).toBeUndefined();
    }
    expect(buttonByText(container, '关闭')).toBeDefined();
    // Download is a safe read-only action and stays available.
    expect(buttonByText(container, '下载文件')).toBeDefined();
  });

  it('keeps replace and the write footer when readOnly is undefined', () => {
    const container = theMount(<FileReviewModal {...fileProps()} />);
    expect(banner(container)).toBeNull();
    expect(buttonByText(container, '替换文件')).toBeDefined();
    expect(buttonByText(container, '采纳放行')).toBeDefined();
  });
});
