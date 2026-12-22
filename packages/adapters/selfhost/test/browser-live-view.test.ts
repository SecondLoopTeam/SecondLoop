import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  createLiveViewBridge,
  createLiveViewTicketAuthority,
  liveViewHeaders,
  renderLiveViewHtml,
  renderLiveViewResponse,
} from '../src/browser-live-view.js';

/**
 * Pure tests for the Live View ticket and the embed `frame-ancestors` policy.
 *
 * These do not need a browser: the ticket is an HMAC over claims and the embed page is a
 * string, so the security properties (single-use, expiry, tenant binding, CSP header) are
 * fully checkable in-process.
 */

const SECRET = 'contract-root-secret';

describe('live view ticket authority', () => {
  it('verifies without consuming, then consumes exactly once', () => {
    const authority = createLiveViewTicketAuthority({ signingSecret: SECRET });
    const { ticket } = authority.mint({
      sessionId: 's1',
      actorId: 'a1',
      workspaceId: 'w1',
      interactive: true,
      ttlSec: 60,
    });
    // verify does not burn the ticket
    expect(authority.verify(ticket, { sessionId: 's1' }).sessionId).toBe('s1');
    expect(authority.verify(ticket, { sessionId: 's1' }).sessionId).toBe('s1');
    expect(authority.consume(ticket, { actorId: 'a1', workspaceId: 'w1' }).sessionId).toBe('s1');
    expect(() => authority.consume(ticket, { actorId: 'a1', workspaceId: 'w1' })).toThrow(/already consumed/);
  });

  it('rejects a forged ticket, an expired ticket and a cross-tenant use', () => {
    const authority = createLiveViewTicketAuthority({ signingSecret: SECRET });
    expect(() => authority.consume('slvl.not.valid')).toThrow();

    const live = authority.mint({ sessionId: 's3', actorId: 'a3', workspaceId: 'w3', interactive: true });
    // Cross-tenant binding is refused before the ticket is consumed.
    expect(() => authority.consume(live.ticket, { actorId: 'intruder', workspaceId: 'w3' })).toThrow(/actor mismatch/);
    expect(() => authority.consume(live.ticket, { actorId: 'a3', workspaceId: 'other' })).toThrow(/workspace mismatch/);
    expect(() => authority.consume(live.ticket, { sessionId: 'other' })).toThrow(/different session/);

    // Expiry: advance the clock past the TTL, then verification must refuse.
    vi.useFakeTimers();
    try {
      const shortLived = authority.mint({ sessionId: 's4', actorId: 'a4', workspaceId: 'w4', interactive: true, ttlSec: 30 });
      vi.advanceTimersByTime(60_000);
      expect(() => authority.verify(shortLived.ticket, {})).toThrow(/expired/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps the TTL at ten minutes', () => {
    const authority = createLiveViewTicketAuthority({ signingSecret: SECRET });
    const { ticket } = authority.mint({
      sessionId: 's',
      actorId: 'a',
      workspaceId: 'w',
      interactive: true,
      ttlSec: 99_999,
    });
    const claims = authority.verify(ticket, {});
    const ttlSec = claims.expiresAtSec - Math.floor(Date.now() / 1000);
    expect(ttlSec).toBeLessThanOrEqual(600);
  });
});

describe('live view embed client', () => {
  const html = renderLiveViewHtml({
    sessionId: 's1',
    castPath: '/api/browser/sessions/s1/cast',
    ticket: 'tkt',
  });

  it('does not reconnect on a timer with a ticket that is already consumed', () => {
    // The old client retried every 600ms with a one-time ticket, which can only ever 401 and
    // floods the server. The operator gets a hint and the header's refresh button instead.
    expect(html).not.toContain('setTimeout(connect,600)');
    // The old every-close "一次性票据已失效 … 请点击刷新" wording is gone entirely.
    expect(html).not.toContain('一次性票据已失效');
  });

  it('branches the close hint on the WebSocket close code (Layer 1)', () => {
    // A normal close (1000/1001) is a step that finished; only an abnormal close (1006 etc) is
    // a dropped connection. The old client wrote the ticket-expired text for *every* close, so
    // a finished step looked like an expired-ticket failure.
    expect(html).toContain('ev.code === 1000');
    expect(html).toContain('1001');
    expect(html).toContain('步骤已结束，实时画面已关闭');
    expect(html).toContain('实时画面连接已断开，请重新打开查看');
    // The misleading ticket wording never appears on any path any more.
    expect(html).not.toContain('一次性票据已失效');
    expect(html).not.toContain('请点击刷新');
    // A normal close still posts 'disconnected' (so the legacy BrowserLiveViewModal keeps
    // flipping to its reconnect state, no regression) AND additionally posts 'ended' for the
    // LiveWatchOverlay; a socket error must not overwrite the hint with a misleading message.
    expect(html).toContain("post('disconnected');if(normal)post('ended');");
    expect(html).toContain('ws.onerror=()=>{}');
  });

  it('reports the socket state to the parent frame', () => {
    expect(html).toContain('secondloop-live-view');
    expect(html).toContain("post('connected')");
    // 'disconnected' is always posted; 'ended' is only added on a normal (1000/1001) close.
    expect(html).toContain("post('disconnected')");
    expect(html).toContain("if(normal)post('ended')");
  });

  it('forwards one committed CJK word, not two', () => {
    // `input` and `compositionend` both fire for an IME commit; tracking the composition keeps
    // exactly one of them from inserting the text.
    expect(html).toContain('compositionstart');
    expect(html).toContain('e.isComposing');
    expect(html).toContain('composing=false');
  });

  it('treats Ctrl as a chord modifier in the CDP key dispatch', () => {
    const source = readFileSync(new URL('../src/browser-live-view.ts', import.meta.url), 'utf8');
    // Alt | Ctrl | Meta. The mask used to be 0b101, which dropped Ctrl and sent Ctrl+A/C/V as
    // literal characters.
    expect(source).toContain('(modifiers & 0b111) === 0');
    expect(source).not.toContain('(modifiers & 0b101) === 0');
  });

  it('samples the highlight colour once per frame instead of every rAF tick (P2-3b)', () => {
    // The old renderHighlight called getImageData on every animation frame (~48 GPU→CPU
    // readbacks per fade). Only one getImageData remains, inside sampleDark, and renderHighlight
    // reads the cached flag.
    const occurrences = html.split('ctx.getImageData').length - 1;
    expect(occurrences).toBe(1);
    expect(html).toContain('sampleDark');
    expect(html).toContain('hlState.dark');
  });

  it('restarts the highlight rAF when a new frame arrives after an early start (P2-3a)', () => {
    // A highlight started before the first frame stops the rAF (last===null); layout() runs on
    // every new frame and must restart it so the ring actually fades to completion.
    expect(html).toContain('if(hlState!==null&&hlRaf===0)hlRaf=requestAnimationFrame(tickHighlight);');
  });
});

describe('live view embed → CDP mouse buttons (Issue #57 M5 P0-1)', () => {
  const html = renderLiveViewHtml({
    sessionId: 's1',
    castPath: '/api/browser/sessions/s1/cast',
    ticket: 'tkt',
  });

  it('forwards the buttons bitmask so a drag stays pressed', () => {
    expect(html).toContain('let pressed=false');
    // mousePressed forces buttons:1, mouseReleased/release force buttons:0, mouseMoved carries
    // the held state (pressed?1:e.buttons). The old no-buttons mousemove is gone.
    expect(html).toContain('buttons:1');
    expect(html).toContain('buttons:0');
    expect(html).toContain('buttons:pressed?1:b.buttons');
    expect(html).toContain("(bits&1)?'left':'none'");
    expect(html).not.toContain("type:'mouseMoved',x:c.x,y:c.y,button:'none'}}");
  });

  it('releases a stuck press on mouseleave and window blur', () => {
    expect(html).toContain('function releaseIfPressed()');
    expect(html).toContain("cv.addEventListener('mouseleave',releaseIfPressed)");
    expect(html).toContain("window.addEventListener('blur',releaseIfPressed)");
    // The release is a mouseReleased with buttons:0.
    expect(html).toContain("type:'mouseReleased',x:lastX,y:lastY,button:'left',buttons:0");
  });

  it('maps the buttons bitmask through to CDP Input.dispatchMouseEvent', async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const session = {
      async send(method: string, params: Record<string, unknown>) {
        sent.push({ method, params });
      },
      on() {
        /* no frames in this fake */
      },
      async detach() {
        /* no-op */
      },
    };
    const context = {
      async newCDPSession() {
        return session;
      },
      on() {
        /* no-op */
      },
      off() {
        /* no-op */
      },
      close() {
        /* no-op */
      },
    };
    const bridge = await createLiveViewBridge({
      context: context as never,
      page: {} as never,
      sink: { onFrame: () => undefined },
    });

    await bridge.dispatchInput({ type: 'mouse', event: { type: 'mouseMoved', x: 3, y: 4, buttons: 1, button: 'left' } });
    const moved = sent.find(
      (entry) => entry.method === 'Input.dispatchMouseEvent' && entry.params['type'] === 'mouseMoved',
    );
    expect(moved?.params['buttons']).toBe(1);
    expect(moved?.params['button']).toBe('left');

    await bridge.dispatchInput({ type: 'mouse', event: { type: 'mousePressed', x: 3, y: 4, button: 'left' } });
    const pressed = sent.filter((entry) => entry.method === 'Input.dispatchMouseEvent').at(-1);
    expect(pressed?.params['buttons']).toBe(1);

    await bridge.dispatchInput({ type: 'mouse', event: { type: 'mouseReleased', x: 3, y: 4, button: 'left' } });
    const released = sent.filter((entry) => entry.method === 'Input.dispatchMouseEvent').at(-1);
    expect(released?.params['buttons']).toBe(0);

    await bridge.stop();
  });
});

describe('live view embed response', () => {
  it('sets frame-ancestors, SAMEORIGIN and no-store', () => {
    const headers = liveViewHeaders();
    expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'self'");
    expect(headers['X-Frame-Options']).toBe('SAMEORIGIN');
    expect(headers['Cache-Control']).toBe('no-store');
  });

  it('returns a Response carrying the CSP header and a WebSocket cast client', () => {
    const response = renderLiveViewResponse({
      sessionId: 's1',
      castPath: '/api/browser/sessions/s1/cast',
      ticket: 'tkt',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    return response.text().then((html) => {
      expect(html).toContain('/api/browser/sessions/s1/cast?ticket=tkt');
      expect(html).toContain('new WebSocket');
      expect(html).toContain('<canvas');
    });
  });
});

describe('live view bridge — follow the active page (Issue #23 WP3)', () => {
  async function flush(): Promise<void> {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }

  function fakeBridge() {
    const sessions: Array<{ page: unknown; sent: string[] }> = [];
    const frames: string[] = [];
    const context = {
      async newCDPSession(page: unknown) {
        const session = {
          page,
          sent: [] as string[],
          async send(method: string) {
            session.sent.push(method);
          },
          on() {
            /* no frames in this fake */
          },
          async detach() {
            /* no-op */
          },
        };
        sessions.push(session);
        return session;
      },
      on() {
        /* no-op */
      },
      off() {
        /* no-op */
      },
      close() {
        /* no-op */
      },
    };
    let activeCb: ((page: unknown) => void) | undefined;
    const subscribeActivePage = (cb: (page: unknown) => void) => {
      activeCb = cb;
      return () => {
        activeCb = undefined;
      };
    };
    return { context, sessions, frames, subscribeActivePage, emitActive: (p: unknown) => activeCb?.(p) };
  }

  it('re-attaches the screencast to the new active page on an explicit switch / new page', async () => {
    const h = fakeBridge();
    const page1 = { id: 'p1' };
    const page2 = { id: 'p2' };
    const bridge = await createLiveViewBridge({
      context: h.context as never,
      page: page1 as never,
      sink: { onFrame: (frame) => h.frames.push(frame) },
      subscribeActivePage: h.subscribeActivePage as never,
    });
    await bridge.start();
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0]?.sent).toContain('Page.startScreencast');

    // The provider signals the active page changed (switch_tab / new popup).
    h.emitActive(page2);
    await flush();

    expect(h.sessions).toHaveLength(2);
    expect(h.sessions[1]?.page).toBe(page2);
    expect(h.sessions[1]?.sent).toContain('Page.startScreencast');
    expect(h.sessions[0]?.sent).toContain('Page.stopScreencast');
  });

  it('does not re-attach when the active-page signal names the page already being cast', async () => {
    const h = fakeBridge();
    const page1 = { id: 'p1' };
    const bridge = await createLiveViewBridge({
      context: h.context as never,
      page: page1 as never,
      sink: { onFrame: () => undefined },
      subscribeActivePage: h.subscribeActivePage as never,
    });
    await bridge.start();
    h.emitActive(page1);
    await flush();
    expect(h.sessions).toHaveLength(1);
  });
});
