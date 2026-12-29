import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  createCdpStallProbe,
  createFrameStallDetector,
  createLiveViewBridge,
  createLiveViewTicketAuthority,
  createSessionStallMonitor,
  liveViewHeaders,
  renderLiveViewHtml,
  renderLiveViewResponse,
  type FrameStallState,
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

describe('frame stall detector + session monitor (Issue #183 R1 08)', () => {
  async function flushMicrotasks(times = 8): Promise<void> {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  }

  it('does not fabricate lastFrameAtMs before the first frame arrives', async () => {
    let clock = 1000;
    const det = createFrameStallDetector({
      now: () => clock,
      getWindowState: () => 'normal',
      hasActiveViewer: () => true,
      probe: async () => true,
    });
    expect(det.getState().lastFrameAtMs).toBeUndefined();
    expect((await det.evaluate()).lastFrameAtMs).toBeUndefined();
    clock = 2000;
    expect((await det.evaluate()).lastFrameAtMs).toBeUndefined();
    det.dispose();

    let monitorClock = 1000;
    const monitor = createSessionStallMonitor({
      now: () => monitorClock,
      pollIntervalMs: 0,
      probe: async () => true,
    });
    monitor.attachViewer();
    expect(monitor.getFrameHealth().lastFrameAtMs).toBeNull();
    await monitor.evaluate();
    expect(monitor.getFrameHealth().lastFrameAtMs).toBeNull();
    monitorClock = 2000;
    await monitor.evaluate();
    expect(monitor.getFrameHealth().lastFrameAtMs).toBeNull();
    monitor.dispose();
  });

  it('does not report frameStalled on a static page when the CDP probe succeeds', async () => {
    let clock = 0;
    const probe = vi.fn(async () => true);
    const states: FrameStallState[] = [];
    const monitor = createSessionStallMonitor({
      now: () => clock,
      pollIntervalMs: 0,
      probe,
      onStallChange: (state) => states.push(state),
    });
    monitor.attachViewer();
    monitor.noteFrame(0);
    clock = 10_000;
    const health = await monitor.evaluate();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(health.frameStalled).toBe(false);
    expect(health.stalledSinceMs).toBeNull();
    expect(states).toHaveLength(0);
    monitor.dispose();
  });

  it('never probes or reports a stall when minimized/hidden or viewerCount is 0', async () => {
    let clock = 0;
    const probe = vi.fn(async () => false);
    const states: FrameStallState[] = [];
    const monitor = createSessionStallMonitor({
      now: () => clock,
      pollIntervalMs: 0,
      probe,
      onStallChange: (state) => states.push(state),
    });
    monitor.attachViewer();
    monitor.noteFrame(0);
    clock = 10_000;

    monitor.setWindowState('minimized');
    expect((await monitor.evaluate()).frameStalled).toBe(false);
    monitor.setWindowState('hidden');
    expect((await monitor.evaluate()).frameStalled).toBe(false);
    expect(probe).not.toHaveBeenCalled();

    monitor.setWindowState('normal');
    monitor.setViewerCount(0);
    expect((await monitor.evaluate()).frameStalled).toBe(false);
    expect(probe).not.toHaveBeenCalled();

    // A real stall clears immediately when the window becomes non-visible.
    monitor.setViewerCount(1);
    clock = 12_000;
    expect((await monitor.evaluate()).frameStalled).toBe(true);
    expect(states.map((state) => state.frameStalled)).toEqual([true]);
    monitor.setWindowState('closed');
    expect(monitor.getFrameHealth().frameStalled).toBe(false);
    expect(states.map((state) => state.frameStalled)).toEqual([true, false]);
    monitor.dispose();
  });

  it('discards a probe result when a new frame arrives while it is in flight', async () => {
    let clock = 0;
    let resolveProbe!: (alive: boolean) => void;
    const probe = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const states: FrameStallState[] = [];
    const monitor = createSessionStallMonitor({
      now: () => clock,
      pollIntervalMs: 0,
      probe,
      onStallChange: (state) => states.push(state),
    });
    monitor.attachViewer();
    monitor.noteFrame(0);
    clock = 5_000;
    const pending = monitor.evaluate();
    await Promise.resolve();
    expect(probe).toHaveBeenCalledTimes(1);

    clock = 5_100;
    monitor.noteFrame(); // increments the frame generation while the probe is in flight
    resolveProbe(false);
    const health = await pending;
    expect(probe).toHaveBeenCalledTimes(1);
    expect(health.frameStalled).toBe(false);
    expect(health.lastFrameAtMs).toBe(5_100);
    expect(states.filter((state) => state.frameStalled)).toHaveLength(0);
    monitor.dispose();
  });

  it('discards a probe result when the window is minimized while it is in flight', async () => {
    let clock = 0;
    let resolveProbe!: (alive: boolean) => void;
    const probe = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const monitor = createSessionStallMonitor({
      now: () => clock,
      pollIntervalMs: 0,
      probe,
    });
    monitor.attachViewer();
    monitor.noteFrame(0);
    clock = 5_000;
    const pending = monitor.evaluate();
    await Promise.resolve();
    expect(probe).toHaveBeenCalledTimes(1);

    monitor.setWindowState('minimized');
    resolveProbe(false);
    const health = await pending;
    expect(probe).toHaveBeenCalledTimes(1);
    expect(health.frameStalled).toBe(false);
    expect(health.stalledSinceMs).toBeNull();
    monitor.dispose();
  });

  it('clears the probe timeout timer and enforces single-flight probe execution', async () => {
    vi.useFakeTimers();
    try {
      let clock = 0;
      const probe = vi.fn(() => new Promise<boolean>(() => undefined));
      const det = createFrameStallDetector({
        now: () => clock,
        probeTimeoutMs: 100,
        probe,
        getWindowState: () => 'normal',
        hasActiveViewer: () => true,
      });
      det.noteFrame(0);
      clock = 5_000;
      const first = det.evaluate();
      const second = det.evaluate();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      const [s1, s2] = await Promise.all([first, second]);
      expect(s1.frameStalled).toBe(true);
      expect(s2.frameStalled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      det.dispose();

      // A probe that settles before the timeout must clear its timer too.
      const fastProbe = vi.fn(async () => true);
      const det2 = createFrameStallDetector({
        now: () => clock,
        probeTimeoutMs: 100,
        probe: fastProbe,
        getWindowState: () => 'normal',
        hasActiveViewer: () => true,
      });
      det2.noteFrame(0);
      clock = 5_000;
      expect((await det2.evaluate()).frameStalled).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      det2.dispose();

      // dispose() cancels an in-flight probe timeout and never reports a stale stall.
      const det3 = createFrameStallDetector({
        now: () => clock,
        probeTimeoutMs: 100,
        probe: () => new Promise<boolean>(() => undefined),
        getWindowState: () => 'normal',
        hasActiveViewer: () => true,
      });
      det3.noteFrame(0);
      clock = 5_000;
      const inFlight = det3.evaluate();
      expect(vi.getTimerCount()).toBe(1);
      det3.dispose();
      await expect(inFlight).resolves.toMatchObject({ frameStalled: false });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls onStallChange only on state transitions, not on repeated stalled ticks', async () => {
    let clock = 0;
    const states: FrameStallState[] = [];
    const det = createFrameStallDetector({
      now: () => clock,
      thresholdMs: 3000,
      probe: async () => false,
      getWindowState: () => 'normal',
      hasActiveViewer: () => true,
      onStateChange: (state) => states.push(state),
    });
    det.noteFrame(0);
    clock = 4_000;
    await det.evaluate();
    clock = 4_500;
    await det.evaluate();
    clock = 5_000;
    await det.evaluate();
    expect(states.map((state) => state.frameStalled)).toEqual([true]);

    clock = 5_100;
    det.noteFrame();
    expect(states.map((state) => state.frameStalled)).toEqual([true, false]);
    await det.evaluate();
    expect(states.map((state) => state.frameStalled)).toEqual([true, false]);
    expect(states[0]?.stalledSinceMs).toBe(0);
    expect(states[1]?.stalledSinceMs).toBeUndefined();
    det.dispose();
  });

  it('tracks viewer count on attach/detach and stops polling when the last viewer leaves', () => {
    vi.useFakeTimers();
    try {
      const monitor = createSessionStallMonitor({
        pollIntervalMs: 100,
        probe: async () => true,
      });
      expect(monitor.getViewerCount()).toBe(0);
      monitor.attachViewer();
      expect(monitor.getViewerCount()).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      monitor.attachViewer();
      expect(monitor.getViewerCount()).toBe(2);
      monitor.detachViewer();
      expect(monitor.getViewerCount()).toBe(1);
      monitor.detachViewer();
      expect(monitor.getViewerCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      monitor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('default CDP probe reports alive on resolve and cleans up timeout on error/timeout', async () => {
    vi.useFakeTimers();
    try {
      const sendOk = vi.fn(async () => ({ result: { value: 1 } }));
      const ok = createCdpStallProbe(sendOk, 100);
      await expect(ok()).resolves.toBe(true);
      expect(sendOk).toHaveBeenCalledWith('Runtime.evaluate', {
        expression: '1',
        returnByValue: true,
      });
      expect(vi.getTimerCount()).toBe(0);

      const sendThrow = vi.fn(async () => {
        throw new Error('page gone');
      });
      await expect(createCdpStallProbe(sendThrow, 100)()).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      const sendHang = vi.fn(() => new Promise<unknown>(() => undefined));
      const pending = createCdpStallProbe(sendHang, 100)();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      await expect(pending).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bridge lifecycle: start → frame → probe failure stall → frame recovery → stop', async () => {
    vi.useFakeTimers();
    try {
      let clock = 0;
      let probeAlive = false;
      const probe = vi.fn(async () => probeAlive);
      const frameListeners: Array<(frame: { data: string; sessionId: number }) => void> = [];
      const session = {
        async send() {
          return undefined;
        },
        on(event: string, handler: (frame: { data: string; sessionId: number }) => void) {
          if (event === 'Page.screencastFrame') frameListeners.push(handler);
        },
        async detach() {
          /* no-op */
        },
      };
      const page = { id: 'p1' };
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
      };
      const frames: string[] = [];
      const stallStates: FrameStallState[] = [];
      const bridge = await createLiveViewBridge({
        context: context as never,
        page: page as never,
        sink: { onFrame: (frame) => frames.push(frame) },
        stall: {
          thresholdMs: 3000,
          pollIntervalMs: 1000,
          now: () => clock,
          probe,
          onStallChange: (state) => stallStates.push(state),
        },
      });
      expect(bridge.getFrameHealth()).toMatchObject({
        frameCount: 0,
        lastFrameAtMs: null,
        lastAckAtMs: null,
        frameStalled: false,
        stalledSinceMs: null,
      });

      await bridge.start();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      clock = 1_000;
      frameListeners[0]?.({ data: 'a', sessionId: 1 });
      await flushMicrotasks();
      expect(frames).toEqual(['a']);
      expect(bridge.getFrameHealth()).toMatchObject({
        frameCount: 1,
        lastFrameAtMs: 1_000,
        lastAckAtMs: 1_000,
        frameStalled: false,
      });

      // Silence past the threshold: the periodic evaluate probes and fails → stall transition.
      clock = 5_000;
      probeAlive = false;
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(bridge.getFrameHealth()).toMatchObject({
        frameCount: 1,
        lastFrameAtMs: 1_000,
        frameStalled: true,
        stalledSinceMs: 1_000,
      });
      expect(stallStates.map((state) => state.frameStalled)).toEqual([true]);

      // A new frame clears the stall immediately and reports the recovery once.
      clock = 5_500;
      frameListeners[0]?.({ data: 'b', sessionId: 2 });
      await flushMicrotasks();
      expect(frames).toEqual(['a', 'b']);
      expect(bridge.getFrameHealth()).toMatchObject({
        frameCount: 2,
        lastFrameAtMs: 5_500,
        lastAckAtMs: 5_500,
        frameStalled: false,
        stalledSinceMs: null,
      });
      expect(stallStates.map((state) => state.frameStalled)).toEqual([true, false]);

      await bridge.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
