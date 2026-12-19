// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { dismissAuthWallInPage, detectAuthWall, detectAuthWallInFrames } from '../src/browser-provider.js';

/**
 * Deterministic auth-wall detector (Issue #25 Cap2) against fixed DOM fixtures.
 *
 * `detectAuthWall` is the in-page half of the detector and reads only URL/DOM signals, so each
 * fixture below is a real DOM snippet and the assertion is the kind a human reviewer would agree
 * on by looking at the same page. The two readable fixtures are the important negative controls:
 * a `登录` link in the navigation must never be mistaken for a wall.
 */

const doc = (globalThis as unknown as { document: any }).document;

function setHtml(html: string): void {
  doc.body.innerHTML = html;
}

afterEach(() => {
  doc.body.innerHTML = '';
});

describe('detectAuthWall — readable pages are not walls', () => {
  it('returns null for an ordinary content page', () => {
    setHtml('<h1>Welcome</h1><article><p>这是一篇很长的正常文章内容。</p></article>');
    expect(detectAuthWall('https://example.com/article/1')).toBeNull();
  });

  it('returns null when the navigation merely carries a login link', () => {
    setHtml(
      '<nav><a class="login" href="/login">登录</a></nav>' +
        '<article><p>正文内容很长，页面本身是完全可读的，只是导航里有一个登录入口。</p></article>',
    );
    expect(detectAuthWall('https://example.com/news/42')).toBeNull();
  });
});

describe('detectAuthWall — login modal', () => {
  it('detects a closable login overlay inside a readable page', () => {
    setHtml(
      '<div id="content">正常文章内容</div>' +
        '<div role="dialog" aria-modal="true" class="login-modal" ' +
        'style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<button aria-label="关闭">×</button>' +
        '<input type="password" placeholder="密码" />' +
        '<button>登录</button>' +
        '</div>',
    );
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.closable).toBe(true);
    expect(wall?.signals).toContain('password-input');
    expect(wall?.signals).toContain('close-control');
  });

  it('reports a modal with no close control as not closable', () => {
    setHtml(
      '<div class="login-dialog" style="position:fixed;z-index:9999">' +
        '<input type="password" placeholder="密码" />' +
        '<button>登录</button>' +
        '</div>',
    );
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.closable).toBe(false);
  });
});

describe('detectAuthWall — forced login wall', () => {
  it('detects a full-page login form with no dismiss affordance', () => {
    setHtml(
      '<form class="login-form"><input type="password" placeholder="密码" />' +
        '<button>登录</button></form>',
    );
    const wall = detectAuthWall('https://example.com/login');
    expect(wall?.kind).toBe('login_wall');
    expect(wall?.closable).toBe(false);
    expect(wall?.signals).toContain('url:login');
  });
});

describe('detectAuthWall — challenge overlays win over the surrounding form', () => {
  it('detects a QR scan-to-login code', () => {
    setHtml(
      '<div class="login-qrcode-wrap" style="position:fixed;z-index:9999">' +
        '<canvas class="qrcode"></canvas><p>扫码登录</p></div>',
    );
    expect(detectAuthWall('https://example.com/')?.kind).toBe('qr');
  });

  it('detects a drag-to-verify slider', () => {
    setHtml(
      '<div class="slide-verify" style="position:fixed;z-index:9999">拖动滑块完成拼图</div>',
    );
    expect(detectAuthWall('https://example.com/')?.kind).toBe('slider');
  });

  it('detects a captcha challenge widget', () => {
    setHtml('<div class="geetest_panel"><p>请完成安全验证</p></div>');
    expect(detectAuthWall('https://example.com/')?.kind).toBe('captcha');
  });
});

describe('dismissAuthWallInPage — one strong close click', () => {
  it('clicks the close control inside a login overlay and returns true', () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button id="x" aria-label="关闭">×</button>' +
        '<input type="password" />' +
        '<button>登录</button>' +
        '</div>',
    );
    let clicks = 0;
    doc.getElementById('x').addEventListener('click', () => {
      clicks += 1;
    });
    expect(dismissAuthWallInPage()).toBe(true);
    expect(clicks).toBe(1);
  });

  it('returns false when the overlay has no strong close control', () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<input type="password" /><button>登录</button></div>',
    );
    expect(dismissAuthWallInPage()).toBe(false);
  });

  it('does not throw when the close control is an <svg> icon without .click()', () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<svg class="icon-close" aria-label="关闭"></svg>' +
        '<input type="password" /><button>登录</button></div>',
    );
    // SVGElement has no `.click()`; the fallback must dispatch a click instead of throwing.
    expect(() => dismissAuthWallInPage()).not.toThrow();
    expect(dismissAuthWallInPage()).toBe(true);
  });
});

describe('detectAuthWall — no false positives from footer widgets / technical pages', () => {
  it('ignores a footer app-download QR on a readable article', () => {
    setHtml(
      '<article><p>' +
        '这是一篇很长的正常文章内容，用来模拟真实可读的正文页面。'.repeat(30) +
        '</p></article>' +
        '<footer><img class="qrcode" alt="关注公众号二维码" src="/qr.png" />' +
        '<p>扫描二维码关注公众号，下载 App</p></footer>',
    );
    expect(detectAuthWall('https://example.com/article/1')).toBeNull();
  });

  it('ignores an invisible (display:none) reCAPTCHA iframe', () => {
    setHtml(
      '<div id="content"><p>' +
        '这是一篇完整的正常文章正文内容，页面本身完全可读。'.repeat(30) +
        '</p></div>' +
        '<iframe src="about:blank#recaptcha/api2/anchor" style="display:none"></iframe>',
    );
    expect(detectAuthWall('https://example.com/article')).toBeNull();
  });

  it('ignores a technical doc that merely mentions captcha', () => {
    setHtml(
      '<article><p>' +
        'CAPTCHA 是一种人机验证机制，本文介绍 reCAPTCHA v3 的接入方式与注意事项。'.repeat(20) +
        '</p></article>',
    );
    expect(detectAuthWall('https://example.com/docs/captcha')).toBeNull();
  });

  it('does not treat a readable docs page with a nav login button as a login wall', () => {
    setHtml(
      '<nav><button>登录</button></nav>' +
        '<article><p>' +
        '这是完整的技术文档正文内容，页面本身完全可读，只是导航栏有一个登录入口。'.repeat(30) +
        '</p></article>',
    );
    expect(detectAuthWall('https://example.com/docs/auth')).toBeNull();
  });
});

describe('detectAuthWall — a closable QR login popup is a login_modal, not an unclosable qr', () => {
  it('classifies a QR popup with a strong close control as login_modal closable', () => {
    setHtml(
      '<div id="content">正常文章内容</div>' +
        '<div role="dialog" class="login-modal" style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999">' +
        '<button aria-label="关闭">×</button>' +
        '<canvas class="qrcode"></canvas><p>扫码登录</p></div>',
    );
    const wall = detectAuthWall('https://example.com/feed');
    expect(wall?.kind).toBe('login_modal');
    expect(wall?.closable).toBe(true);
  });
});

describe('detectAuthWall — ancestor hidden is not visible', () => {
  it('returns null for a login modal whose wrapper has display:none', () => {
    setHtml(
      '<div style="display:none">' +
        '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button aria-label="关闭">×</button>' +
        '<input type="password" /><button>登录</button>' +
        '</div></div>',
    );
    expect(detectAuthWall('https://example.com/feed')).toBeNull();
  });
});

describe('detectAuthWallInFrames — cross-origin login-wall fallback', () => {
  it('detects an auth-looking iframe that carries login copy', () => {
    const wall = detectAuthWallInFrames([
      { url: 'https://passport.example.com/login', title: '登录', text: '请登录后继续，输入密码' },
    ]);
    expect(wall?.kind).toBe('login_wall');
    expect(wall?.signals).toContain('frame:auth');
  });

  it('ignores a normal embedded iframe', () => {
    expect(
      detectAuthWallInFrames([
        { url: 'https://player.example.com/embed', title: '视频', text: '正在播放' },
      ]),
    ).toBeNull();
  });

  it('returns null when there are no frames', () => {
    expect(detectAuthWallInFrames(undefined)).toBeNull();
  });
});
