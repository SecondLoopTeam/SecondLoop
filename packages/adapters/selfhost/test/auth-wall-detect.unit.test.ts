// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { detectAuthWall, detectAuthWallInFrames } from '../src/browser-provider.js';

/**
 * Issue #57 M5 — slider / challenge detection expansion.
 *
 * The fixtures are fixed DOM snapshots (happy-dom) so each verdict is exactly the one a human
 * reviewer would reach by looking at the same page. The negative controls matter most: an
 * ordinary page and a video progress bar (`input[type=range]` with a thin box) must never be
 * mistaken for a slider.
 */

const doc = (globalThis as unknown as { document: any }).document;

function setHtml(html: string): void {
  doc.body.innerHTML = html;
}

/** Give an element a real box (happy-dom has no layout engine, so rects default to 0×0). */
function sizeElement(element: any, width: number, height: number): void {
  element.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  });
}

afterEach(() => {
  doc.body.innerHTML = '';
});

describe('detectAuthWall — main-frame class-name slider (high confidence)', () => {
  it('detects a drag-to-verify widget by class name', () => {
    setHtml('<div class="slide-verify" style="position:fixed;z-index:9999">拖动滑块完成拼图</div>');
    const wall = detectAuthWall('https://example.com/');
    expect(wall?.kind).toBe('slider');
    expect(wall?.confidence).toBe('high');
    expect(wall?.signals).toContain('slider:widget');
  });
});

describe('detectAuthWall — expanded captcha iframe whitelist', () => {
  it('recognises a bytedance verifycenter iframe and reports its vendor + src', () => {
    setHtml('<iframe src="https://rmc.bytedance.com/verifycenter/captcha/v2"></iframe>');
    const wall = detectAuthWall('https://www.douyin.com/user/MS4wLjABAAAA');
    expect(wall?.kind).toBe('captcha');
    expect(wall?.confidence).toBe('high');
    expect(wall?.vendor).toBe('bytedance');
    expect(wall?.frameUrl).toBe('https://rmc.bytedance.com/verifycenter/captcha/v2');
  });

  it('recognises a geetest iframe', () => {
    setHtml('<iframe src="https://static.geetest.com/static/tools/gt.html"></iframe>');
    const wall = detectAuthWall('https://example.com/');
    expect(wall?.kind).toBe('captcha');
    expect(wall?.vendor).toBe('geetest');
  });
});

describe('detectAuthWall — main-frame geometric heuristic (low confidence, tightened)', () => {
  const LONG_BODY = `<article><p>${'普通可读的正文内容。'.repeat(120)}</p></article>`;

  it('flags a track+handle widget inside a high-z overlay as low-confidence slider/geometry', () => {
    setHtml(
      `${LONG_BODY}<div id="track" class="drag-track" style="position:fixed;z-index:9999">` +
        '<div class="slider-handle"></div></div>',
    );
    sizeElement(doc.getElementById('track'), 320, 64);
    const wall = detectAuthWall('https://example.com/');
    expect(wall?.kind).toBe('slider');
    expect(wall?.confidence).toBe('low');
    expect(wall?.signals).toContain('slider:geometry');
  });

  it('does NOT treat a swiper-slide carousel as a slider', () => {
    setHtml(
      `${LONG_BODY}<div id="slide" class="swiper-slide swiper-slide-active" style="position:fixed;z-index:9999"></div>`,
    );
    sizeElement(doc.getElementById('slide'), 640, 320);
    expect(detectAuthWall('https://example.com/')).toBeNull();
  });

  it('does NOT treat an ordinary draggable card as a slider', () => {
    setHtml(`${LONG_BODY}<div id="card" class="drag-card" draggable="true"></div>`);
    sizeElement(doc.getElementById('card'), 320, 64);
    expect(detectAuthWall('https://example.com/')).toBeNull();
  });

  it('does NOT flag a same-shaped draggable card even on a short page', () => {
    setHtml('<div id="card" class="drag-card" draggable="true"></div>');
    sizeElement(doc.getElementById('card'), 320, 64);
    expect(detectAuthWall('https://example.com/')).toBeNull();
  });

  it('does NOT flag a wide range input on a readable page outside any overlay', () => {
    setHtml(`${LONG_BODY}<input id="scrubber" type="range" min="0" max="100" />`);
    sizeElement(doc.getElementById('scrubber'), 640, 64);
    expect(detectAuthWall('https://example.com/article/2')).toBeNull();
  });

  it('does NOT mistake a thin video progress bar for a slider', () => {
    setHtml('<input id="progress" type="range" min="0" max="100" />');
    sizeElement(doc.getElementById('progress'), 640, 4);
    expect(detectAuthWall('https://example.com/watch')).toBeNull();
  });

  it('does NOT flag an ordinary page', () => {
    setHtml('<h1>Welcome</h1><article><p>这是一篇很长的正常文章内容。</p></article>');
    expect(detectAuthWall('https://example.com/article/1')).toBeNull();
  });
});

describe('detectAuthWall — captchaFrame host/path precision (R3 P0-4)', () => {
  it('recognises verify.snssdk.com', () => {
    setHtml('<iframe src="https://verify.snssdk.com/verify/page"></iframe>');
    const wall = detectAuthWall('https://www.douyin.com/');
    expect(wall?.kind).toBe('captcha');
    expect(wall?.vendor).toBe('bytedance');
  });

  it('does NOT treat an ordinary in-site *.bytedance.com iframe as a captcha', () => {
    setHtml('<iframe src="https://www.bytedance.com/embed/video"></iframe>');
    expect(detectAuthWall('https://example.com/article')).toBeNull();
  });

  it('does NOT match bare snssdk / risk / challenge paths', () => {
    setHtml('<iframe id="a" src="https://snssdk.com/about"></iframe>');
    expect(detectAuthWall('https://example.com/')).toBeNull();
    setHtml('<iframe id="b" src="https://example.com/risk-assessment"></iframe>');
    expect(detectAuthWall('https://example.com/')).toBeNull();
  });
});

describe('detectAuthWallInFrames — cross-origin verification frame text', () => {
  it('classifies a cross-origin frame whose copy asks for a drag as slider (no login word needed)', () => {
    const wall = detectAuthWallInFrames([
      {
        url: 'https://rmc.bytedance.com/verifycenter/captcha/v2',
        title: '安全验证',
        text: '请拖动下方滑块完成拼图',
      },
    ]);
    expect(wall?.kind).toBe('slider');
    expect(wall?.confidence).toBe('high');
    expect(wall?.vendor).toBe('bytedance');
    expect(wall?.frameUrl).toBe('https://rmc.bytedance.com/verifycenter/captcha/v2');
    expect(wall?.signals).toContain('frame:slider-text');
  });

  it('still reports a login wall for an auth frame carrying login copy', () => {
    const wall = detectAuthWallInFrames([
      { url: 'https://passport.example.com/login', text: '请登录账号' },
    ]);
    expect(wall?.kind).toBe('login_wall');
    expect(wall?.confidence).toBe('medium');
  });

  it('returns null for frames with neither challenge nor login copy', () => {
    expect(
      detectAuthWallInFrames([{ url: 'https://ads.example.com/banner', text: '广告位招租' }]),
    ).toBeNull();
  });
});
