// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthWallInfo } from '@secondloop/core';
import {
  dismissAuthWallInPage,
  detectAuthWall,
  detectAuthWallInFrames,
  locateAuthWallDismissControlInPage,
  performAuthWallDismiss,
  allowSafeDismiss,
  type AuthWallDismissPage,
} from '../src/browser-provider.js';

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

/**
 * Issue #111 L2 — fail-closed safe dismiss + same-layer verification.
 */
describe('allowSafeDismiss — fail-closed gate (Issue #111 L2)', () => {
  function wall(candidate: Record<string, unknown>): AuthWallInfo {
    return {
      kind: 'login_modal',
      signals: ['login-modal'],
      closable: true,
      confidence: 'high',
      evidence: {
        schemaVersion: 1,
        evaluatedAt: new Date(0).toISOString(),
        detector: 'rules',
        branch: 'login_modal',
        kind: 'login_modal',
        confidence: 'high',
        signals: [],
        candidate: candidate as never,
      },
    };
  }

  it('rejects a real login modal with a visible password field (unsafe_real_wall, 0 clicks)', async () => {
    const realWall = wall({
      hasVisiblePassword: true,
      hasVisibleAuthControl: true,
      ariaModal: true,
      coveredRatio: 1,
      closable: true,
    });
    const decision = allowSafeDismiss(realWall, 'https://example.com/feed');
    expect(decision.allowed).toBe(false);
    expect(decision.reasonCode).toBe('unsafe_real_wall');

    // The gateway only clicks when the gate allows it; here it must not click at all.
    let clicks = 0;
    const page: AuthWallDismissPage = {
      async evaluate<T>(): Promise<T> {
        return undefined as T;
      },
      locator() {
        return {
          first() {
            return {
              async click() {
                clicks += 1;
              },
            };
          },
        };
      },
    };
    if (decision.allowed) await performAuthWallDismiss(page);
    expect(clicks).toBe(0);
  });

  it('rejects a non-aria, low-coverage overlay that still has a QR / SSO control', () => {
    expect(
      allowSafeDismiss(
        wall({ hasVisibleQr: true, ariaModal: false, coveredRatio: 0.05, closable: true }),
      ).allowed,
    ).toBe(false);
    expect(
      allowSafeDismiss(
        wall({ hasVisibleSso: true, ariaModal: false, coveredRatio: 0.05, closable: true }),
      ).allowed,
    ).toBe(false);
  });

  it('rejects a login-path URL and an over-edge coverage', () => {
    const safeShape = {
      hasVisiblePassword: false,
      hasVisibleQr: false,
      hasVisibleSso: false,
      hasVisibleAuthControl: false,
      ariaModal: false,
      coveredRatio: 0.05,
      closable: true,
    };
    expect(allowSafeDismiss(wall(safeShape), 'https://example.com/login').allowed).toBe(false);
    expect(
      allowSafeDismiss(wall({ ...safeShape, coveredRatio: 0.2 }), 'https://example.com/feed').allowed,
    ).toBe(false);
  });

  it('allows a provably-safe, low-coverage overlay with a close control', () => {
    const safeShape = {
      hasVisiblePassword: false,
      hasVisibleQr: false,
      hasVisibleSso: false,
      hasVisibleAuthControl: false,
      ariaModal: false,
      coveredRatio: 0.05,
      closable: true,
    };
    expect(allowSafeDismiss(wall(safeShape), 'https://example.com/feed').allowed).toBe(true);
  });
});

class FakeDismissPage implements AuthWallDismissPage {
  clickCalls = 0;
  constructor(private readonly clickThrows: boolean) {}
  async evaluate<T>(fn: (arg?: unknown) => T, arg?: unknown): Promise<T> {
    return fn(arg);
  }
  locator() {
    const self = this;
    return {
      first() {
        return {
          async click() {
            self.clickCalls += 1;
            if (self.clickThrows) throw new Error('locator click failed');
          },
        };
      },
    };
  }
}

describe('performAuthWallDismiss / same-layer locate (Issue #111 L2)', () => {
  it('rejects a nested promo sub-banner close button (same-layer failed, 0 clicks)', async () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<div class="promo-banner"><button id="x" aria-label="关闭">×</button>推广条</div>' +
        '<input type="password" /><button>登录</button></div>',
    );
    let clicks = 0;
    doc.getElementById('x').addEventListener('click', () => {
      clicks += 1;
    });
    expect(dismissAuthWallInPage()).toBe(false);
    expect(clicks).toBe(0);
    const located = locateAuthWallDismissControlInPage();
    expect(located.found).toBe(false);
    expect(located.reason).toBe('same_layer_failed');
  });

  it('clicks a safe overlay via Playwright and clears the temporary tag', async () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button id="x" aria-label="关闭">×</button><p>登录推荐内容</p></div>',
    );
    const page = new FakeDismissPage(false);
    const result = await performAuthWallDismiss(page);
    expect(result.attempted).toBe(true);
    expect(result.clicked).toBe(true);
    expect(result.clickMode).toBe('selector');
    expect(result.sameLayerVerified).toBe(true);
    expect(page.clickCalls).toBe(1);
    // The temporary attribute is always cleared in `finally`.
    expect(doc.querySelector('[data-sl-dismiss]')).toBeNull();
  });

  it('falls back to a single DOM click when the Playwright click fails, still clears the tag', async () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button id="x" aria-label="关闭">×</button><p>登录推荐内容</p></div>',
    );
    let domClicks = 0;
    doc.getElementById('x').addEventListener('click', () => {
      domClicks += 1;
    });
    const page = new FakeDismissPage(true);
    const result = await performAuthWallDismiss(page);
    expect(result.clicked).toBe(true);
    expect(result.clickMode).toBe('js');
    expect(domClicks).toBe(1);
    expect(doc.querySelector('[data-sl-dismiss]')).toBeNull();
  });
});

describe('performAuthWallDismiss — safe mode skips real auth surfaces (Issue #111 P1-3)', () => {
  it('skips a container with a visible password field (0 clicks)', async () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button id="x" aria-label="关闭">×</button>' +
        '<input type="password" /><p>登录</p></div>',
    );
    let clicks = 0;
    doc.getElementById('x').addEventListener('click', () => {
      clicks += 1;
    });
    const page = new FakeDismissPage(false);
    const result = await performAuthWallDismiss(page);
    expect(result.attempted).toBe(false);
    expect(result.clicked).toBe(false);
    expect(result.reasonCode).toBe('no_control');
    expect(page.clickCalls).toBe(0);
    expect(clicks).toBe(0);
  });

  it('skips an aria-modal="true" container (0 clicks)', async () => {
    setHtml(
      '<div role="dialog" aria-modal="true" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button id="x" aria-label="关闭">×</button><p>登录后继续</p></div>',
    );
    let clicks = 0;
    doc.getElementById('x').addEventListener('click', () => {
      clicks += 1;
    });
    const page = new FakeDismissPage(false);
    const result = await performAuthWallDismiss(page);
    expect(result.attempted).toBe(false);
    expect(result.clicked).toBe(false);
    expect(page.clickCalls).toBe(0);
    expect(clicks).toBe(0);
  });

  it('skips a container with a visible QR code (0 clicks)', async () => {
    setHtml(
      '<div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<button id="x" aria-label="关闭">×</button>' +
        '<canvas class="qrcode"></canvas><p>扫码登录</p></div>',
    );
    let clicks = 0;
    doc.getElementById('x').addEventListener('click', () => {
      clicks += 1;
    });
    const page = new FakeDismissPage(false);
    const result = await performAuthWallDismiss(page);
    expect(result.attempted).toBe(false);
    expect(result.clicked).toBe(false);
    expect(page.clickCalls).toBe(0);
    expect(clicks).toBe(0);
  });

  it('never climbs past the container to tag an outer button (P1-3)', () => {
    setHtml(
      '<button id="outer"><div role="dialog" class="login-modal" style="position:fixed;z-index:9999">' +
        '<span id="x" aria-label="关闭">×</span><p>登录</p></div></button>',
    );
    const located = locateAuthWallDismissControlInPage();
    expect(located.found).toBe(true);
    expect(located.sameLayerVerified).toBe(true);
    // The tag lands on the in-container close control, never on the outer button.
    expect(doc.getElementById('x')?.getAttribute('data-sl-dismiss')).toBe('1');
    expect(doc.getElementById('outer')?.getAttribute('data-sl-dismiss')).toBeNull();
    doc.getElementById('x')?.removeAttribute('data-sl-dismiss');
  });
});
