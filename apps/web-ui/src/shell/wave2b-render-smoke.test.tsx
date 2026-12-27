import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TextReviewModal } from './TextReviewModal.js';
import { JsonReviewModal } from './JsonReviewModal.js';
import { ImageReviewModal } from './ImageReviewModal.js';
import { FileReviewModal } from './FileReviewModal.js';
import { MediaReviewModal } from './MediaReviewModal.js';
import { BrowserLiveViewModal } from './BrowserLiveViewModal.js';
import { BrowserLoginDrawer } from './BrowserLoginDrawer.js';

const noop = (): void => undefined;

/**
 * A render smoke test for the Wave 2B modals. Source greps prove the wiring exists; this
 * proves each modal actually renders without throwing and emits the controls the acceptance
 * criteria name (an enabled 采纳放行 on a PDF awaiting approval, real audio/video players, an
 * album counter, the shared aria-labelled revision box, and the login top strip).
 */
describe('Wave 2B review modals render', () => {
  it('text modal hides the upstream group when empty and shows it when present', () => {
    const empty = renderToStaticMarkup(
      <TextReviewModal
        label="文案"
        text="正文第一段"
        manual={false}
        waitingApproval
        upstream={[]}
        sharedSettings={[]}
        onChange={noop}
        onApprove={noop}
        onReject={noop}
        onSaveOnly={noop}
        onRestore={noop}
        onClose={noop}
        busy={false}
      />,
    );
    expect(empty).not.toContain('上游参考资料');
    expect(empty).toContain('正文第一段');
    // The shared revision box is present and labelled.
    expect(empty).toContain('aria-label="修改意见"');
    expect(empty).toContain('打回重做');
    expect(empty).toContain('采纳放行');

    const withUpstream = renderToStaticMarkup(
      <TextReviewModal
        label="文案"
        text="正文"
        manual={false}
        waitingApproval
        upstream={[{ label: '竞品卖点摘要', value: '12 小时低温慢萃' }]}
        sharedSettings={[{ key: '目标受众', value: '咖啡爱好者' }]}
        onChange={noop}
        onApprove={noop}
        onReject={noop}
        onSaveOnly={noop}
        onRestore={noop}
        onClose={noop}
        busy={false}
      />,
    );
    expect(withUpstream).toContain('上游参考资料');
    expect(withUpstream).toContain('竞品卖点摘要');
  });

  it('JSON modal defaults to the field form', () => {
    const markup = renderToStaticMarkup(
      <JsonReviewModal
        label="结构化"
        text='{"标题":"冷萃","点赞":128}'
        manual={false}
        waitingApproval
        upstream={[]}
        sharedSettings={[]}
        onChange={noop}
        onApprove={noop}
        onReject={noop}
        onSaveOnly={noop}
        onRestore={noop}
        onClose={noop}
        busy={false}
      />,
    );
    expect(markup).toContain('字段表单');
    expect(markup).toContain('原始文本');
    expect(markup).toContain('冷萃');
  });

  it('image modal renders the album counter for a list artifact', () => {
    const markup = renderToStaticMarkup(
      <ImageReviewModal
        label="封面"
        activeNodeId="n1"
        manual={false}
        waitingApproval
        candidates={[
          {
            nodeId: 'n1',
            label: '封面',
            artifact: null,
            preview: {
              artifactId: 'a1',
              media: 'image',
              url: 'https://x/one.png',
              sizeBytes: 1,
              mediaUrls: ['https://x/one.png', 'https://x/two.png', 'https://x/three.png'],
            },
            current: true,
          },
        ]}
        onSelect={noop}
        onApprove={noop}
        onReject={noop}
        onReplace={noop}
        onRestore={noop}
        onClose={noop}
        busy={false}
      />,
    );
    expect(markup).toContain('第 1 / 3 张');
  });

  it('PDF modal keeps 采纳放行 enabled while awaiting approval', () => {
    const markup = renderToStaticMarkup(
      <FileReviewModal
        label="报告"
        url="https://x/report.pdf"
        fileName="report.pdf"
        sizeLabel="1.0 MB"
        manual={false}
        waitingApproval
        busy={false}
        onApprove={noop}
        onReject={noop}
        onClose={noop}
      />,
    );
    expect(markup).toContain('采纳放行');
    // No disabled attribute is emitted at all for a non-busy waiting PDF, so the primary
    // is live (the class `disabled:opacity-40` is only a hover style, not the attribute).
    expect(markup).not.toContain('disabled=""');
  });

  it('audio and video modals render native players with controls', () => {
    const video = renderToStaticMarkup(
      <MediaReviewModal
        label="宣传片"
        media="video"
        url="https://x/clip.mp4"
        manual={false}
        waitingApproval
        busy={false}
        onApprove={noop}
        onReject={noop}
        onClose={noop}
      />,
    );
    expect(video).toContain('<video');
    expect(video).toContain('controls');

    const audio = renderToStaticMarkup(
      <MediaReviewModal
        label="播客"
        media="audio"
        url="https://x/clip.mp3"
        manual={false}
        waitingApproval
        busy={false}
        onApprove={noop}
        onReject={noop}
        onClose={noop}
      />,
    );
    expect(audio).toContain('<audio');
    expect(audio).toContain('controls');
  });
});

describe('Wave 2B browser login renders', () => {
  it('renders the task-context strip, countdown and actions', () => {
    const now = Date.now();
    const markup = renderToStaticMarkup(
      <BrowserLiveViewModal
        title="请登录目标网站以继续运行"
        stepLabel="抓取小红书竞品笔记"
        accountLabel="小红书主账号"
        domain="xiaohongshu.com"
        addressUrl="https://www.xiaohongshu.com/login"
        guidance="该站点要求登录后继续"
        embedUrl="https://x/embed"
        deadlineAt={new Date(now + 300_000).toISOString()}
        busy={false}
        error={null}
        savingLabel="我已完成登录，继续运行"
        onRefresh={noop}
        onAbort={noop}
        onSave={noop}
        onCancel={noop}
      />,
    );
    expect(markup).toContain('步骤：抓取小红书竞品笔记');
    expect(markup).toContain('账号：小红书主账号');
    expect(markup).toContain('xiaohongshu.com');
    expect(markup).toContain('剩余');
    expect(markup).toContain('放弃等待');
    expect(markup).toContain('我已完成登录，继续运行');
  });

  it('renders the accessible preparing overlay before a session exists', () => {
    const markup = renderToStaticMarkup(
      <BrowserLoginDrawer
        runId="run-1"
        nodeId="node-1"
        attempt={1}
        profileKey="xhs"
        onClose={noop}
      />,
    );
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain('准备登录窗口');
  });
});

describe('FileReviewModal frames only safe PDFs (F-01)', () => {
  const base = {
    label: '报告',
    url: '/storage/object',
    fileName: 'report.pdf',
    sizeLabel: '1.0 MB',
    manual: false,
    waitingApproval: true,
    busy: false,
    onApprove: noop,
    onReject: noop,
    onClose: noop,
  };

  it('renders an inline iframe only for a PDF', () => {
    const pdf = renderToStaticMarkup(<FileReviewModal {...base} mimeType="application/pdf" />);
    expect(pdf).toContain('<iframe');

    for (const [fileName, mimeType] of [
      ['evil.html', 'text/html'],
      ['evil.svg', 'image/svg+xml'],
      ['download.bin', 'application/octet-stream'],
    ] as const) {
      const markup = renderToStaticMarkup(
        <FileReviewModal {...base} fileName={fileName} mimeType={mimeType} />,
      );
      expect(markup).not.toContain('<iframe');
      expect(markup).toContain('下载文件');
    }
  });

  it('rejects an unsafe URL protocol and renders no iframe or download link', () => {
    const markup = renderToStaticMarkup(
      <FileReviewModal {...base} mimeType="application/pdf" url="javascript:alert(1)" />,
    );
    expect(markup).not.toContain('<iframe');
    expect(markup).not.toContain('javascript:alert(1)');
  });

  it('never frames a cross-origin PDF, nor a text/html upload named a.pdf', () => {
    const offsite = renderToStaticMarkup(
      <FileReviewModal {...base} url="https://evil.example.com/a.pdf" mimeType="application/pdf" />,
    );
    expect(offsite).not.toContain('<iframe');
    expect(offsite).toContain('下载文件');

    const htmlNamedPdf = renderToStaticMarkup(
      <FileReviewModal {...base} fileName="a.pdf" mimeType="text/html" />,
    );
    expect(htmlNamedPdf).not.toContain('<iframe');
  });

  it('rejects a tab-straddled protocol-relative and a plain protocol-relative URL', () => {
    for (const url of ['/\t/evil.example/a.pdf', '//evil.example/a.pdf', '/\\evil.example/a.pdf']) {
      const markup = renderToStaticMarkup(
        <FileReviewModal {...base} url={url} mimeType="application/pdf" />,
      );
      expect(markup).not.toContain('<iframe');
    }
  });
});

describe('P1-2 非文本审校弹窗恢复入口以 hasAiOriginal 为守卫', () => {
  it('image：manual 但无 AI 原稿时不显示「恢复 AI 原图」', () => {
    const markup = renderToStaticMarkup(
      <ImageReviewModal
        label="封面"
        activeNodeId="n1"
        manual
        waitingApproval={false}
        hasAiOriginal={false}
        candidates={[
          {
            nodeId: 'n1',
            label: '封面',
            artifact: null,
            preview: { artifactId: 'a1', media: 'image', url: 'https://x/one.png', sizeBytes: 1 },
            current: true,
          },
        ]}
        onSelect={noop}
        onApprove={noop}
        onReject={noop}
        onReplace={noop}
        onRestore={noop}
        onClose={noop}
        busy={false}
      />,
    );
    expect(markup).not.toContain('恢复 AI 原图');
  });

  it('image：manual 且有 AI 原稿时才显示「恢复 AI 原图」', () => {
    const markup = renderToStaticMarkup(
      <ImageReviewModal
        label="封面"
        activeNodeId="n1"
        manual
        waitingApproval={false}
        hasAiOriginal
        candidates={[
          {
            nodeId: 'n1',
            label: '封面',
            artifact: null,
            preview: { artifactId: 'a1', media: 'image', url: 'https://x/one.png', sizeBytes: 1 },
            current: true,
          },
        ]}
        onSelect={noop}
        onApprove={noop}
        onReject={noop}
        onReplace={noop}
        onRestore={noop}
        onClose={noop}
        busy={false}
      />,
    );
    expect(markup).toContain('恢复 AI 原图');
  });

  it('media / file：manual 但无 AI 原稿时不显示「恢复 AI 原稿」', () => {
    const media = renderToStaticMarkup(
      <MediaReviewModal
        label="宣传片"
        media="video"
        url="https://x/clip.mp4"
        manual
        waitingApproval={false}
        hasAiOriginal={false}
        busy={false}
        onApprove={noop}
        onReject={noop}
        onReplace={noop}
        onRestore={noop}
        onClose={noop}
      />,
    );
    expect(media).not.toContain('恢复 AI 原稿');

    const file = renderToStaticMarkup(
      <FileReviewModal
        label="报告"
        url="https://x/report.pdf"
        fileName="report.pdf"
        sizeLabel="1.0 MB"
        manual
        waitingApproval={false}
        hasAiOriginal={false}
        busy={false}
        onApprove={noop}
        onReject={noop}
        onReplace={noop}
        onRestore={noop}
        onClose={noop}
      />,
    );
    expect(file).not.toContain('恢复 AI 原稿');
  });
});
