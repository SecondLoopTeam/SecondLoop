// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { sanitizeAuthWallEvidence } from '@secondloop/core';
import {
  detectAuthWall,
  detectAuthWallInFrames,
  collectAuthWallFrameSignals,
  measureFrameElementGeom,
  AUTH_WALL_BLOCK_COVERED,
  AUTH_WALL_QR_MIN_PX,
  SENSITIVE_SCREENSHOT_MASK_SELECTORS,
} from '../src/browser-provider.js';
import {
  composedContains,
  composedParentNode,
  pierceElementFromPoint,
} from '../src/browser-snapshot.js';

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

/**
 * Issue #111 L1 — four-site fixtures with real geometry.
 *
 * `detectAuthWall` runs the 5×5 `elementFromPoint` grid only when the document is laid out, so
 * these fixtures stub body/root rects and `elementFromPoint`. The negative controls (推广卡 /
 * 侧边引导条 / 导航链接 / 隐藏 iframe) are the important part: none may be a wall.
 */
describe('detectAuthWall — Issue #111 L1 geometry fixtures', () => {
  const rect = (w: number, h: number, x = 0, y = 0) => ({
    x,
    y,
    top: y,
    left: x,
    right: x + w,
    bottom: y + h,
    width: w,
    height: h,
    toJSON: () => ({}),
  });
  function sizeEl(el: any, w: number, h: number): void {
    if (el) el.getBoundingClientRect = () => rect(w, h);
  }
  function enableLayout(): void {
    doc.body.getBoundingClientRect = () => rect(1024, 768);
    doc.documentElement.getBoundingClientRect = () => rect(1024, 768);
  }
  /** Every sampled point hits `el` → viewportRatio/hitRatio/coveredRatio all ~1. */
  function occludeWith(el: any): void {
    doc.elementFromPoint = () => el;
  }
  afterEach(() => {
    delete (doc as any).elementFromPoint;
    delete (doc.body as any).getBoundingClientRect;
    delete (doc.documentElement as any).getBoundingClientRect;
  });

  it('电商：promo card with a 登录 word but no auth control is NOT a wall (zero false positive)', () => {
    setHtml(
      '<article><p>' + '这是一篇很长的正常商品正文内容。'.repeat(40) + '</p></article>' +
        '<div id="promo" class="login-promo-card" style="position:fixed;top:10px;right:10px;z-index:60">' +
        '<span>登录领券，立减 50 元</span><button aria-label="关闭">×</button></div>',
    );
    enableLayout();
    sizeEl(doc.getElementById('promo'), 320, 120);
    occludeWith(doc.getElementById('promo'));
    // Old `isOverlay && hasLoginWordInContainer` would have flagged this; L1 returns null.
    expect(detectAuthWall('https://shop.example.com/goods/9')).toBeNull();
  });

  it('电商：a full-screen checkout login modal (visible password) is a high login_modal with ratios', () => {
    setHtml(
      '<div id="content">商品结算页</div>' +
        '<div id="m" role="dialog" aria-modal="true" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<input id="pw" type="password" />' +
        '<button>登录</button></div>',
    );
    enableLayout();
    const modal = doc.getElementById('m');
    sizeEl(modal, 1024, 768);
    sizeEl(doc.getElementById('pw'), 320, 44);
    occludeWith(doc.getElementById('pw'));
    const wall = detectAuthWall('https://shop.example.com/checkout');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('high');
    const cand = wall?.evidence?.candidate;
    expect(cand?.hasVisiblePassword).toBe(true);
    expect(cand?.coveredRatio).toBeGreaterThanOrEqual(AUTH_WALL_BLOCK_COVERED);
    expect(cand?.viewportRatio).toBeGreaterThan(0.08);
    expect(cand?.hitRatio).toBeGreaterThan(0);
    // Evidence is sanitised by construction — no raw page text.
    const sanitized = sanitizeAuthWallEvidence(wall?.evidence);
    expect(sanitized?.kind).toBe('login_modal');
    expect(JSON.stringify(sanitized)).not.toContain('商品结算页');
  });

  it('内容平台：App QR + side promo with no real auth control are NOT a wall', () => {
    setHtml(
      '<article><p>' + '这是一篇很长的正常文章正文内容。'.repeat(40) + '</p></article>' +
        '<aside id="side" class="side-promo" style="position:fixed;right:0;top:100px;z-index:20">' +
        '<span>登录查看更多</span></aside>' +
        '<footer><img id="qr" class="qrcode" alt="下载App" src="/q.png" /><p>扫码下载 App</p></footer>',
    );
    enableLayout();
    sizeEl(doc.getElementById('side'), 200, 300);
    sizeEl(doc.getElementById('qr'), 80, 80); // below the 96px QR gate
    occludeWith(doc.getElementById('side'));
    expect(detectAuthWall('https://news.example.com/article/1')).toBeNull();
  });

  it('内容平台：a full-screen scan-to-login QR wall is a strong intercept', () => {
    setHtml(
      '<div id="q" class="login-qrcode-wrap" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<canvas id="code" class="qrcode"></canvas><p>扫码登录</p></div>',
    );
    enableLayout();
    sizeEl(doc.getElementById('q'), 1024, 768);
    sizeEl(doc.getElementById('code'), AUTH_WALL_QR_MIN_PX, AUTH_WALL_QR_MIN_PX);
    occludeWith(doc.getElementById('code'));
    const wall = detectAuthWall('https://news.example.com/');
    expect(wall?.kind).toBe('qr');
    expect(wall?.confidence).toBe('high');
  });

  it('SaaS：a full-page SSO overlay (visible provider button) is a high login_modal', () => {
    setHtml(
      '<div id="sso" role="dialog" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<button id="g">使用 Google 登录</button></div>',
    );
    enableLayout();
    sizeEl(doc.getElementById('sso'), 1024, 768);
    sizeEl(doc.getElementById('g'), 240, 44);
    occludeWith(doc.getElementById('g'));
    const wall = detectAuthWall('https://app.example.com/login');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('high');
    expect(wall?.evidence?.candidate?.hasVisibleSso).toBe(true);
  });

  it('SaaS：a hidden OAuth iframe is not a wall, but a visible Turnstile iframe is a captcha', () => {
    setHtml(
      '<article><p>' + '这是一篇很长的正常正文内容。'.repeat(40) + '</p></article>' +
        '<iframe id="hid" src="https://accounts.google.com/o/oauth2/auth" style="display:none"></iframe>',
    );
    enableLayout();
    expect(detectAuthWall('https://app.example.com/dashboard')).toBeNull();

    setHtml(
      '<article><p>' + '这是一篇很长的正常正文内容。'.repeat(40) + '</p></article>' +
        '<iframe id="vis" src="https://challenges.cloudflare.com/turnstile/v0/api.js"></iframe>',
    );
    enableLayout();
    sizeEl(doc.getElementById('vis'), 300, 65);
    const wall = detectAuthWall('https://app.example.com/signup');
    expect(wall?.kind).toBe('captcha');
  });

  it('社区：nav 登录 link is not a wall; a high-coverage password modal is a high login_modal', () => {
    setHtml(
      '<nav><a class="login" href="/login">登录</a></nav>' +
        '<article><p>' + '社区帖子正文很长的正常内容。'.repeat(40) + '</p></article>',
    );
    expect(detectAuthWall('https://bbs.example.com/t/1')).toBeNull();

    setHtml(
      '<div id="cm" class="login-dialog" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<input id="cpw" type="password" /><button>登录</button></div>',
    );
    enableLayout();
    sizeEl(doc.getElementById('cm'), 1024, 768);
    sizeEl(doc.getElementById('cpw'), 300, 40);
    occludeWith(doc.getElementById('cpw'));
    const wall = detectAuthWall('https://bbs.example.com/t/1');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('high');
  });

  it('a hidden (opacity:0.001) password field does not make an overlay a wall (Issue #111 fix)', () => {
    setHtml(
      '<div id="hm" role="dialog" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<input id="hpw" type="password" style="opacity:0.001" /><p>登录后继续</p></div>',
    );
    enableLayout();
    sizeEl(doc.getElementById('hm'), 1024, 768);
    sizeEl(doc.getElementById('hpw'), 300, 40);
    occludeWith(doc.getElementById('hm'));
    expect(detectAuthWall('https://example.com/feed')).toBeNull();
  });
});

describe('detectAuthWallInFrames — Issue #111 iframe geom gate', () => {
  const LOGIN = {
    url: 'https://passport.example.com/login',
    title: '登录',
    text: '请登录后继续，输入密码',
  };
  const SLIDER = {
    url: 'https://verify.example.com/verify',
    title: '安全验证',
    text: '请拖动滑块完成拼图',
  };
  const size = (w: number, h: number, extra: Record<string, unknown> = {}) => ({
    visible: true,
    width: w,
    height: h,
    intersectsViewport: true,
    ...extra,
  });

  it('keeps legacy geom-less calls compatible', () => {
    expect(detectAuthWallInFrames([LOGIN])?.kind).toBe('login_wall');
    expect(detectAuthWallInFrames([SLIDER])?.kind).toBe('slider');
  });

  it('rejects a 0×0 login frame and a hidden frame', () => {
    expect(detectAuthWallInFrames([{ ...LOGIN, geom: size(0, 0) }])).toBeNull();
    expect(detectAuthWallInFrames([{ ...LOGIN, geom: size(300, 200, { visible: false }) }])).toBeNull();
  });

  it('rejects a frame that does not intersect the viewport', () => {
    expect(
      detectAuthWallInFrames([{ ...LOGIN, geom: size(300, 200, { intersectsViewport: false }) }]),
    ).toBeNull();
  });

  it('applies the login frame 60×30 threshold exactly', () => {
    expect(
      detectAuthWallInFrames([{ ...LOGIN, geom: size(59, 30) }]),
    ).toBeNull();
    expect(
      detectAuthWallInFrames([{ ...LOGIN, geom: size(60, 29) }]),
    ).toBeNull();
    expect(detectAuthWallInFrames([{ ...LOGIN, geom: size(60, 30) }])?.kind).toBe('login_wall');
    // A hidden OAuth iframe with login copy would be a login_wall without the gate.
    expect(
      detectAuthWallInFrames([{ ...LOGIN, geom: size(300, 200, { visible: false }) }]),
    ).toBeNull();
  });

  it('applies the slider frame 120×60 threshold exactly', () => {
    expect(detectAuthWallInFrames([{ ...SLIDER, geom: size(119, 60) }])).toBeNull();
    expect(detectAuthWallInFrames([{ ...SLIDER, geom: size(120, 59) }])).toBeNull();
    expect(detectAuthWallInFrames([{ ...SLIDER, geom: size(120, 60) }])?.kind).toBe('slider');
    expect(
      detectAuthWallInFrames([{ ...SLIDER, geom: size(120, 60, { visible: false }) }]),
    ).toBeNull();
  });
});

describe('measureFrameElementGeom / collectAuthWallFrameSignals — Issue #111 P0-1', () => {
  const rectOf = (left: number, top: number, right: number, bottom: number) => ({
    x: left,
    y: top,
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({}),
  });

  function appendIframe(opts: {
    wrapperStyle?: string;
    wrapperAriaHidden?: boolean;
    wrapperHidden?: boolean;
    rect?: { left: number; top: number; right: number; bottom: number };
  } = {}): any {
    const wrapper = doc.createElement('div');
    if (opts.wrapperStyle !== undefined) wrapper.setAttribute('style', opts.wrapperStyle);
    if (opts.wrapperAriaHidden === true) wrapper.setAttribute('aria-hidden', 'true');
    if (opts.wrapperHidden === true) wrapper.hidden = true;
    const el = doc.createElement('iframe');
    el.setAttribute('src', 'https://passport.example.com/login');
    wrapper.appendChild(el);
    doc.body.appendChild(wrapper);
    const r = opts.rect ?? { left: 0, top: 0, right: 300, bottom: 200 };
    el.getBoundingClientRect = () => rectOf(r.left, r.top, r.right, r.bottom);
    return el;
  }

  function fakeFrame(el: any, extra?: { url?: string; title?: string; text?: string }): any {
    return {
      url: () => extra?.url ?? 'https://passport.example.com/login',
      title: async () => extra?.title ?? '登录',
      parentFrame: () => null,
      evaluate: async () => extra?.text ?? '请登录后继续，输入密码',
      frameElement: async () => ({
        evaluate: async (fn: any) => fn(el),
        dispose: async () => undefined,
      }),
    };
  }

  afterEach(() => {
    doc.body.innerHTML = '';
  });

  it('measures a visible in-viewport iframe and reports its intersecting rect', async () => {
    const el = appendIframe({ rect: { left: 100, top: 50, right: 400, bottom: 250 } });
    const geom = await measureFrameElementGeom(fakeFrame(el));
    expect(geom).toEqual({
      visible: true,
      width: 300,
      height: 200,
      intersectsViewport: true,
    });
  });

  it('uses the viewport intersection (not the full element size) for width/height', async () => {
    // left -50 → clipped to 0; right 250 → width 250 (full 300). top 700 in 768 → height 68 (full 200).
    const el = appendIframe({ rect: { left: -50, top: 700, right: 250, bottom: 900 } });
    const geom = await measureFrameElementGeom(fakeFrame(el));
    expect(geom?.width).toBe(250);
    expect(geom?.height).toBe(68);
    expect(geom?.intersectsViewport).toBe(true);
    expect(geom?.visible).toBe(true);
  });

  it('reports intersectsViewport false and 0×0 when fully offscreen', async () => {
    const el = appendIframe({ rect: { left: 2000, top: 0, right: 2300, bottom: 200 } });
    const geom = await measureFrameElementGeom(fakeFrame(el));
    expect(geom?.intersectsViewport).toBe(false);
    expect(geom?.width).toBe(0);
    expect(geom?.height).toBe(0);
  });

  it('hides the frame when an ancestor is opacity <= 0.05, display:none, aria-hidden or hidden', async () => {
    const lowOpacity = appendIframe({ wrapperStyle: 'opacity:0.04' });
    expect((await measureFrameElementGeom(fakeFrame(lowOpacity)))?.visible).toBe(false);

    doc.body.innerHTML = '';
    const opacity06 = appendIframe({ wrapperStyle: 'opacity:0.06' });
    expect((await measureFrameElementGeom(fakeFrame(opacity06)))?.visible).toBe(true);

    doc.body.innerHTML = '';
    const displayNone = appendIframe({ wrapperStyle: 'display:none' });
    expect((await measureFrameElementGeom(fakeFrame(displayNone)))?.visible).toBe(false);

    doc.body.innerHTML = '';
    const ariaHidden = appendIframe({ wrapperAriaHidden: true });
    expect((await measureFrameElementGeom(fakeFrame(ariaHidden)))?.visible).toBe(false);

    doc.body.innerHTML = '';
    const hiddenAttr = appendIframe({ wrapperHidden: true });
    expect((await measureFrameElementGeom(fakeFrame(hiddenAttr)))?.visible).toBe(false);
  });

  it('collectAuthWallFrameSignals attaches measured geom (ancestor opacity + viewport intersection)', async () => {
    const el = appendIframe({ rect: { left: -50, top: 700, right: 250, bottom: 900 } });
    const main = { name: 'main' };
    const child = fakeFrame(el, {
      url: 'https://passport.example.com/login',
      title: '登录',
      text: '请登录后继续，输入密码',
    });
    const page = {
      frames: () => [main, child],
    };
    const signals = await collectAuthWallFrameSignals(page as never, main as never);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.url).toBe('https://passport.example.com/login');
    expect(signals[0]?.geom).toEqual({
      visible: true,
      width: 250,
      height: 68,
      intersectsViewport: true,
    });

    // Ancestor opacity <= 0.05 must mark the frame hidden (so a hidden OAuth iframe is not a wall).
    doc.body.innerHTML = '';
    const hiddenEl = appendIframe({ wrapperStyle: 'opacity:0.02' });
    const hiddenChild = fakeFrame(hiddenEl);
    const signals2 = await collectAuthWallFrameSignals(
      { frames: () => [main, hiddenChild] } as never,
      main as never,
    );
    expect(signals2[0]?.geom?.visible).toBe(false);
    expect(detectAuthWallInFrames(signals2)).toBeNull();
  });
});

describe('detectAuthWall — Issue #111 L1 branch geometry (aria / small password / backdrop / edge)', () => {
  const rect = (w: number, h: number, x = 0, y = 0) => ({
    x,
    y,
    left: x,
    top: y,
    right: x + w,
    bottom: y + h,
    width: w,
    height: h,
    toJSON: () => ({}),
  });
  const bodyRect = () => rect(1024, 768);
  function enableLayout(): void {
    doc.body.getBoundingClientRect = bodyRect;
    doc.documentElement.getBoundingClientRect = bodyRect;
  }
  function sizeEl(el: any, w: number, h: number, x = 0, y = 0): void {
    if (el) el.getBoundingClientRect = () => rect(w, h, x, y);
  }
  /** First `k` of the 25 samples hit `target`, the rest hit `rest`. */
  function occludeFirst(k: number, target: any, rest: any = doc.body): void {
    let i = 0;
    doc.elementFromPoint = () => (i++ < k ? target : rest);
  }
  afterEach(() => {
    doc.body.innerHTML = '';
    doc.body.removeAttribute('style');
    delete (doc as any).elementFromPoint;
    delete (doc.body as any).getBoundingClientRect;
    delete (doc.documentElement as any).getBoundingClientRect;
  });

  it('aria-modal branch: coveredRatio in [0.20, 0.35) blocks via ariaModal (SSO control)', () => {
    setHtml(
      '<div id="m" role="dialog" aria-modal="true" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<button id="sso">使用 Google 登录</button></div>',
    );
    enableLayout();
    sizeEl(doc.getElementById('m'), 1024, 768);
    sizeEl(doc.getElementById('sso'), 240, 44, 320, 220);
    // 6/25 = 0.24 → ≥0.20 (aria) but <0.35 (normal block).
    occludeFirst(6, doc.getElementById('sso'));
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('high');
    expect(wall?.evidence?.candidate?.ariaModal).toBe(true);
    expect(wall?.evidence?.candidate?.hasVisibleSso).toBe(true);
    expect(wall?.evidence?.candidate?.coveredRatio).toBeCloseTo(6 / 25, 4);
    expect(wall?.evidence?.candidate?.coveredRatio).toBeLessThan(AUTH_WALL_BLOCK_COVERED);
  });

  it('small password modal branch: aria-modal + visible password + hit >= 0.10 + viewport >= 0.05', () => {
    setHtml(
      '<div id="m" role="dialog" aria-modal="true" style="position:fixed;top:200px;left:300px;width:400px;height:300px;z-index:9999">' +
        '<input id="pw" type="password" /><button>登录</button></div>',
    );
    enableLayout();
    sizeEl(doc.getElementById('m'), 400, 300, 300, 200);
    sizeEl(doc.getElementById('pw'), 200, 40, 320, 220);
    // 3/25 = 0.12 hit ≥ 0.10, covered 0.12 < 0.20 (aria branch off), viewport ~0.15 ≥ 0.05.
    occludeFirst(3, doc.getElementById('pw'));
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('high');
    const cand = wall?.evidence?.candidate;
    expect(cand?.hasVisiblePassword).toBe(true);
    expect(cand?.ariaModal).toBe(true);
    expect(cand?.hitRatio).toBeCloseTo(3 / 25, 4);
    expect(cand?.viewportRatio).toBeGreaterThanOrEqual(0.05);
  });

  it('backdrop + scrollLocked branch: covered >= 0.20 from a fixed backdrop sibling', () => {
    setHtml(
      '<div id="m" role="dialog" style="position:fixed;top:200px;left:300px;width:400px;height:300px;z-index:9999">' +
        '<input id="pw" type="password" /><button>登录</button></div>' +
        '<div id="bd" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9000"></div>',
    );
    doc.body.setAttribute('style', 'overflow:hidden');
    enableLayout();
    sizeEl(doc.getElementById('m'), 400, 300, 300, 200);
    sizeEl(doc.getElementById('pw'), 200, 40, 320, 220);
    const backdrop = doc.getElementById('bd');
    sizeEl(backdrop, 1024, 768);
    const container = doc.getElementById('m');
    // 2 hits on the modal, 4 on the backdrop → covered 6/25=0.24 (<0.35), hasBackdrop true.
    let i = 0;
    doc.elementFromPoint = () => {
      i += 1;
      if (i <= 2) return container;
      if (i <= 6) return backdrop;
      return doc.body;
    };
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('high');
    const cand = wall?.evidence?.candidate;
    expect(cand?.hasBackdrop).toBe(true);
    expect(cand?.scrollLocked).toBe(true);
    expect(cand?.ariaModal).toBe(false);
    expect(cand?.coveredRatio).toBeCloseTo(6 / 25, 4);
  });

  it('edge band: 0.15 <= coveredRatio < 0.35 with a visible auth control → medium + candidate.edge', () => {
    setHtml(
      '<div id="m" role="dialog" style="position:fixed;top:200px;left:300px;width:400px;height:300px;z-index:9999">' +
        '<button id="sso">使用 Google 登录</button></div>',
    );
    enableLayout();
    sizeEl(doc.getElementById('m'), 400, 300, 300, 200);
    sizeEl(doc.getElementById('sso'), 240, 44, 320, 220);
    // 4/25 = 0.16 → edge band (≥0.15, <0.35).
    occludeFirst(4, doc.getElementById('sso'));
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('medium');
    expect(wall?.evidence?.candidate?.hasVisibleSso).toBe(true);
    expect(wall?.evidence?.candidate?.edge).toBeDefined();
    expect(wall?.evidence?.candidate?.coveredRatio).toBeCloseTo(4 / 25, 4);
  });

  it('edge band also covers a high coveredRatio that failed the viewport threshold (P2-3)', () => {
    setHtml(
      '<div id="m" role="dialog" style="position:fixed;top:300px;left:400px;width:200px;height:180px;z-index:9999">' +
        '<button id="sso">使用 Google 登录</button></div>',
    );
    enableLayout();
    sizeEl(doc.getElementById('m'), 200, 180, 400, 300);
    sizeEl(doc.getElementById('sso'), 150, 36, 420, 340);
    // 10/25 = 0.40 covered (>= normal 0.35) but viewportRatio 200*180/(1024*768) ≈ 0.046 < 0.08.
    occludeFirst(10, doc.getElementById('sso'));
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('medium');
    expect(wall?.evidence?.candidate?.hasVisibleSso).toBe(true);
    expect(wall?.evidence?.candidate?.coveredRatio).toBeGreaterThan(AUTH_WALL_BLOCK_COVERED);
    expect(wall?.evidence?.candidate?.viewportRatio).toBeLessThan(0.08);
    expect(wall?.evidence?.candidate?.edge).toBeDefined();
  });

  it('opacity boundary: 0.05 hides the password field, 0.06 keeps it visible', () => {
    const html = (opacity: number) =>
      '<div id="m" role="dialog" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
      `<input id="pw" type="password" style="opacity:${opacity}" /><p>登录</p></div>`;
    for (const [opacity, expected] of [
      [0.05, null],
      [0.06, 'login_modal'],
    ] as const) {
      setHtml(html(opacity));
      enableLayout();
      sizeEl(doc.getElementById('m'), 1024, 768);
      sizeEl(doc.getElementById('pw'), 300, 40);
      occludeFirst(25, doc.getElementById('m'));
      const wall = detectAuthWall('https://example.com/feed');
      if (expected === null) {
        expect(wall).toBeNull();
      } else {
        expect(wall?.kind).toBe(expected);
        expect(wall?.confidence).toBe('high');
      }
    }
  });

  it('shadow DOM: inline composed-tree containment matches the exported helpers', () => {
    setHtml(
      '<div id="m" role="dialog" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<input id="pw" type="password" /></div>',
    );
    enableLayout();
    const container = doc.getElementById('m');
    sizeEl(container, 1024, 768);
    sizeEl(doc.getElementById('pw'), 300, 40);
    const shadow = container.attachShadow({ mode: 'open' });
    const inner = doc.createElement('span');
    shadow.appendChild(inner);
    // The hit-test returns a node inside the container's shadow root; contained-ness must
    // traverse shadowRoot → host in both the exported helper and the in-page implementation.
    expect(composedContains(container, inner)).toBe(true);
    expect(composedParentNode(inner)).toBe(container);
    doc.elementFromPoint = () => inner;
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('high');
    expect(wall?.evidence?.candidate?.coveredRatio).toBe(1);
  });
});

describe('pierceElementFromPoint — Issue #111 shadow-pierce geometry helpers', () => {
  afterEach(() => {
    doc.body.innerHTML = '';
    delete (doc as any).elementFromPoint;
  });

  it('drills through a shadow root retarget to the deepest real hit', () => {
    const host = doc.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const inner = doc.createElement('span');
    shadow.appendChild(inner);
    doc.body.appendChild(host);
    doc.elementFromPoint = () => host;
    (host.shadowRoot as any).elementFromPoint = () => inner;
    expect(pierceElementFromPoint(doc, 10, 10)).toBe(inner);
  });

  it('drills through nested shadow roots and returns null when nothing is hit', () => {
    const outerHost = doc.createElement('div');
    const outerShadow = outerHost.attachShadow({ mode: 'open' });
    const innerHost = doc.createElement('div');
    const innerShadow = innerHost.attachShadow({ mode: 'open' });
    const deepest = doc.createElement('em');
    innerShadow.appendChild(deepest);
    outerShadow.appendChild(innerHost);
    doc.body.appendChild(outerHost);
    doc.elementFromPoint = () => outerHost;
    (outerHost.shadowRoot as any).elementFromPoint = () => innerHost;
    (innerHost.shadowRoot as any).elementFromPoint = () => deepest;
    expect(pierceElementFromPoint(doc, 1, 1)).toBe(deepest);

    doc.elementFromPoint = () => null;
    expect(pierceElementFromPoint(doc, 1, 1)).toBeNull();
  });
});

describe('detectAuthWall — P2-1 backdrop tightening', () => {
  const rect = (w: number, h: number, x = 0, y = 0) => ({
    x,
    y,
    left: x,
    top: y,
    right: x + w,
    bottom: y + h,
    width: w,
    height: h,
    toJSON: () => ({}),
  });
  afterEach(() => {
    doc.body.innerHTML = '';
    delete (doc as any).elementFromPoint;
    delete (doc.body as any).getBoundingClientRect;
    delete (doc.documentElement as any).getBoundingClientRect;
  });

  it('does not count a low-z absolute full-screen sibling as a backdrop', () => {
    setHtml(
      '<div id="m" role="dialog" style="position:fixed;top:200px;left:300px;width:400px;height:300px;z-index:9999">' +
        '<input id="pw" type="password" /><button>登录</button></div>' +
        '<div id="abs" style="position:absolute;top:0;left:0;width:100%;height:100%;z-index:1"></div>',
    );
    doc.body.getBoundingClientRect = () => rect(1024, 768);
    doc.documentElement.getBoundingClientRect = () => rect(1024, 768);
    const container = doc.getElementById('m');
    container.getBoundingClientRect = () => rect(400, 300, 300, 200);
    doc.getElementById('pw').getBoundingClientRect = () => rect(200, 40, 320, 220);
    const abs = doc.getElementById('abs');
    abs.getBoundingClientRect = () => rect(1024, 768);
    // 6 hits on the modal + 6 on the absolute sibling. The absolute sibling is NOT a backdrop
    // (P2-1), so only the 6 modal hits count → covered 0.24 (edge band) and hasBackdrop false.
    let i = 0;
    doc.elementFromPoint = () => {
      i += 1;
      if (i <= 6) return container;
      if (i <= 12) return abs;
      return doc.body;
    };
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('medium');
    expect(wall?.evidence?.candidate?.hasBackdrop).toBe(false);
    expect(wall?.evidence?.candidate?.coveredRatio).toBeCloseTo(6 / 25, 4);
  });
});


describe('Issue #112 — phone + SMS-code auth control counts as a strong auth wall', () => {
  it('detects a login modal with only a phone/tel input + verification-code input (no password field)', () => {
    setHtml(
      '<div role="dialog" aria-modal="true" style="position:fixed;z-index:9999">' +
        '<input type="tel" placeholder="请输入手机号" />' +
        '<input type="text" name="smsCode" placeholder="请输入验证码" />' +
        '<button>获取验证码</button><button>登录</button></div>',
    );
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.confidence).toBe('high');
    expect(wall?.signals).toContain('phone-sms-input');
    expect(wall?.evidence?.candidate?.hasVisiblePassword).not.toBe(true);
    expect(wall?.evidence?.candidate?.hasVisibleAuthControl).toBe(true);
    expect(wall?.evidence?.signals).toContain('verification');
  });

  it('recognises a phone input + "获取验证码" button without a separate sms-code field', () => {
    setHtml(
      '<div role="dialog" style="position:fixed;z-index:60">' +
        '<input name="mobile" placeholder="手机号" />' +
        '<button aria-label="获取验证码">获取验证码</button></div>',
    );
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.signals).toContain('phone-sms-input');
    expect(wall?.evidence?.candidate?.hasVisibleAuthControl).toBe(true);
  });

  it('detects a full-page phone + SMS login wall even without a password input', () => {
    setHtml(
      '<main><h1>登录</h1>' +
        '<input type="tel" placeholder="请输入手机号" />' +
        '<input name="verifyCode" placeholder="验证码" />' +
        '<button>获取验证码</button><button type="submit">登录</button></main>',
    );
    const wall = detectAuthWall('https://example.com/');
    expect(wall?.kind).toBe('login_wall');
    expect(wall?.signals).toContain('phone-sms-input');
    expect(wall?.evidence?.candidate?.hasVisibleAuthControl).toBe(true);
    expect(wall?.evidence?.signals).toContain('login_form');
  });

  it('does not treat a solo newsletter phone input as an auth wall', () => {
    setHtml(
      '<article><p>' +
        'A readable article paragraph. '.repeat(80) +
        '</p><input type="tel" placeholder="手机号" /><button>订阅</button></article>',
    );
    expect(detectAuthWall('https://example.com/article')).toBeNull();
  });
});

describe('Issue #112 — sensitive screenshot mask selectors shared by L3b', () => {
  it('covers password, one-time-code and token/secret/otp fields', () => {
    expect(SENSITIVE_SCREENSHOT_MASK_SELECTORS).toContain('input[type="password"]');
    expect(SENSITIVE_SCREENSHOT_MASK_SELECTORS).toContain('input[autocomplete="one-time-code"]');
    for (const needle of ['token', 'secret', 'otp', 'code', 'pass']) {
      expect(SENSITIVE_SCREENSHOT_MASK_SELECTORS).toContain(`input[name*="${needle}" i]`);
    }
    expect(SENSITIVE_SCREENSHOT_MASK_SELECTORS).toContain('[class*="api-key" i]');
  });
});


describe('Issue #112 review rework — frameUrl sanitising and phone/SMS boundaries', () => {
  it('P2-2: detectAuthWallInFrames sanitises credentials/query/fragment on login_wall frameUrl', () => {
    const verdict = detectAuthWallInFrames([
      {
        url: 'https://user:secret@passport.example.com/login?token=abc#frag',
        title: '登录',
        text: '请登录后继续',
      },
    ]);
    expect(verdict?.kind).toBe('login_wall');
    expect(verdict?.frameUrl).toBe('https://passport.example.com/login');
    expect(verdict?.frameUrl).not.toContain('secret');
    expect(verdict?.frameUrl).not.toContain('token');
    expect(verdict?.frameUrl).not.toContain('frag');
  });

  it('P2-3: a captcha-like class on an SMS-code input does not steal it from phone+SMS recognition', () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button aria-label="关闭">×</button>' +
        '<input type="tel" placeholder="手机号" />' +
        '<input class="verify-box" name="smsCode" placeholder="验证码" />' +
        '<button>获取验证码</button></div>',
    );
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.signals).toContain('phone-sms-input');
    expect(wall?.signals).not.toContain('captcha:widget');
  });

  it('P2-3: non-text/search inputs never count as phone+SMS auth controls', () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button aria-label="关闭">×</button>' +
        '<input type="search" placeholder="搜索手机号" />' +
        '<button>获取验证码</button><p>登录</p></div>',
    );
    expect(detectAuthWall('https://example.com/feed')).toBeNull();

    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button aria-label="关闭">×</button>' +
        '<input type="checkbox" name="phone" />' +
        '<input type="hidden" name="smsCode" />' +
        '<button>获取验证码</button><p>登录</p></div>',
    );
    expect(detectAuthWall('https://example.com/feed')).toBeNull();
  });
});
