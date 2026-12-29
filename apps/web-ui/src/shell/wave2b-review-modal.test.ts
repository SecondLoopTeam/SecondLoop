import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ArtifactPreviewResponse } from '@secondloop/core';
import { parseDraft } from './JsonReviewModal.js';
import { albumUrls } from './ImageReviewModal.js';

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

const reviewModal = source('./ReviewModal.tsx');
const textModal = source('./TextReviewModal.tsx');
const jsonModal = source('./JsonReviewModal.tsx');
const imageModal = source('./ImageReviewModal.tsx');
const fileModal = source('./FileReviewModal.tsx');
const mediaModal = source('./MediaReviewModal.tsx');
const footer = source('./ReviewModalFooter.tsx');
const shell = source('./ReviewModalShell.tsx');
const bodies = source('./artifact-review/bodies.tsx');
const app = source('../App.tsx');

describe('text review reads two hops upstream', () => {
  it('walks target artifact -> producer step -> upstream artifacts', () => {
    expect(reviewModal).toContain('producerStepIds');
    expect(reviewModal).toContain('upstreamNodeIds');
    expect(reviewModal).toContain('upstreamArtifacts');
  });

  it('hides the upstream group when there is no upstream reference', () => {
    // The reference column is shared by text and JSON; it renders the upstream group only
    // when it has entries and never an empty placeholder.
    const sidebar = source('./ReviewReferenceSidebar.tsx');
    expect(sidebar).toContain('props.upstream.length === 0 ? null : (');
    expect(textModal).toContain('ReviewReferenceSidebar');
    expect(jsonModal).toContain('ReviewReferenceSidebar');
  });
});

describe('structured JSON review', () => {
  it('defaults to the field form and offers a raw-text toggle', () => {
    expect(jsonModal).toContain("useState<'form' | 'raw'>('form')");
    expect(jsonModal).toContain('字段表单');
    expect(jsonModal).toContain('原始文本');
  });

  it('validates JSON live and blocks saving a malformed body', () => {
    expect(parseDraft('{"a":1}').ok).toBe(true);
    const bad = parseDraft('{a:1');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.length).toBeGreaterThan(0);
    expect(jsonModal).toContain('JSON 语法错误');
  });

  it('saves JSON back as a json artifact, never markdown', () => {
    expect(app).toContain("media === 'json'");
    expect(app).toContain("type: 'json' as const");
    expect(app).toContain('${nodeId}.json');
    // The old hardcoded markdown save must be gone from the media-aware path.
    expect(app).not.toContain("fileName: `${nodeId}.md`,\n          contentType: 'text/markdown',");
  });

  it('saves text as text and markdown as markdown', () => {
    expect(app).toContain("type: 'text' as const");
    expect(app).toContain('${nodeId}.txt');
    expect(app).toContain("type: 'markdown' as const");
  });
});

describe('image review album', () => {
  const preview = (over: Partial<ArtifactPreviewResponse>): ArtifactPreviewResponse => ({
    artifactId: 'a',
    media: 'image',
    url: 'https://x/one.png',
    sizeBytes: 1,
    ...over,
  });

  it('returns every mediaUrls entry for a list artifact', () => {
    expect(
      albumUrls(preview({ mediaUrls: ['https://x/a.png', 'https://x/b.png', 'https://x/c.png'] })),
    ).toEqual(['https://x/a.png', 'https://x/b.png', 'https://x/c.png']);
  });

  it('falls back to the single url when no album is present', () => {
    expect(albumUrls(preview({}))).toEqual(['https://x/one.png']);
    expect(albumUrls(null)).toEqual([]);
  });

  it('renders the album thumbnail strip with an X of N counter', () => {
    // 相册缩略 / 计数器现在由共享 ImageBody 绘制，单份子模态复用它。
    expect(imageModal).toContain('ImageBody');
    expect(imageModal).toContain('mediaUrls');
    expect(bodies).toContain('第 {safeIndex + 1} / {album.length} 张');
    // P2-4：等长切分支靠 resetKey / 相册签名复位，而不是只看 length。
    expect(bodies).toContain('props.resetKey');
  });
});

describe('file (PDF) review approval is not wrongly disabled', () => {
  it('no longer gates 采纳放行 on the old !completed flag', () => {
    // The reversed flag locked the button in exactly the waiting state. It must be gone.
    expect(fileModal).not.toContain('!props.completed');
  });

  it('uses the shared footer keyed on waitingApproval', () => {
    expect(fileModal).toContain('ReviewModalFooter');
    expect(fileModal).toContain('waitingApproval');
  });
});

describe('audio and video review no longer return null', () => {
  it('dispatches audio/video to the media modal', () => {
    expect(reviewModal).toContain("media === 'audio' || media === 'video'");
    expect(reviewModal).toContain('MediaReviewModal');
  });

  it('renders native players for both media kinds', () => {
    // 原生播放器由共享 MediaBody 绘制，单份子模态复用它。
    expect(mediaModal).toContain('MediaBody');
    expect(bodies).toContain('<video');
    expect(bodies).toContain('<audio');
  });
});

describe('shared approval footer', () => {
  it('every media modal reuses the shared footer', () => {
    for (const modal of [textModal, jsonModal, imageModal, fileModal, mediaModal]) {
      expect(modal).toContain('ReviewModalFooter');
    }
  });

  it('labels the revision box for assistive tech and uses border separators not a pipe char', () => {
    expect(footer).toContain('aria-label="修改意见"');
    // The top-bar source separator is a real border element, not a literal pipe character.
    expect(shell).toContain('w-px');
    expect(shell).not.toMatch(/>\|</u);
  });

  it('passes the operator revision instruction through reject for every media kind', () => {
    // The dispatcher's reject helper always forwards the instruction verbatim.
    expect(reviewModal).toContain('revisionInstruction: instruction');
    expect(reviewModal).toContain('onReject={(instruction) => reject(nodeId, instruction)}');
  });
});

describe('unsaved draft Escape guard', () => {
  it('asks before discarding and offers continue / discard', () => {
    expect(shell).toContain('dirty');
    expect(shell).toContain('有未保存的修改，确定放弃并关闭吗？');
    expect(shell).toContain('继续编辑');
    expect(shell).toContain('放弃并关闭');
  });
});
