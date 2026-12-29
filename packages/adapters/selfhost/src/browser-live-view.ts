import { createHmac, randomBytes } from 'node:crypto';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { deriveSecret, equalText } from './signing.js';

/**
 * Interactive Live View: a short-lived, single-use ticket and the CDP screencast/input bridge.
 *
 * The ticket is an HMAC value under its own purpose subkey, bound to `(sessionId, actorId,
 * workspaceId, nonce, exp)`. It is deliberately NOT a session cookie or a CDP URL: the
 * browser UI never learns where the browser container is or how to reach its DevTools. The
 * WebSocket upgrade consumes the ticket once; a replay or a cross-tenant use is refused.
 *
 * The bridge itself is framework-agnostic: it drives `Page.startScreencast` downward and
 * `Input.dispatch*` upward, and leaves the WebSocket transport to the caller so the same
 * code serves the self-hosted server and, later, a cloud gateway.
 */

const TICKET_PREFIX = 'slvl';
const TICKET_PURPOSE = 'browser-live-view-ticket';
const DEFAULT_TTL_SEC = 60;
/** Hard ceiling: a Live View ticket must never outlive a login session. */
const MAX_TTL_SEC = 600;

export interface LiveViewTicketClaims {
  version: 1;
  sessionId: string;
  actorId: string;
  workspaceId: string;
  interactive: boolean;
  /**
   * Session authorization generation (Issue #183 R2 02). A `reopenLocalSession` bumps the
   * generation, so every ticket minted before the reopen is rejected on verify/consume even
   * though its HMAC and expiry are still valid.
   */
  generation?: number;
  /** Unique per issue; a consumed nonce is remembered for the ticket's lifetime. */
  nonce: string;
  expiresAtSec: number;
}

export interface MintLiveViewTicketParams {
  sessionId: string;
  actorId: string;
  workspaceId: string;
  interactive: boolean;
  generation?: number;
  ttlSec?: number;
}

export interface ConsumeLiveViewTicketExpectation {
  sessionId?: string;
  actorId?: string;
  workspaceId?: string;
  /** When set, the ticket's generation must match exactly (old-generation tickets are refused). */
  generation?: number;
}

export interface LiveViewTicketAuthority {
  readonly defaultTtlSec: number;
  mint(params: MintLiveViewTicketParams): { ticket: string; expiresAt: string };
  /** Verify signature/expiry/binding WITHOUT marking used (for the embed-page GET). */
  verify(ticket: string, expected?: ConsumeLiveViewTicketExpectation): LiveViewTicketClaims;
  /** Verify + atomically mark used. Throws on bad signature, expiry, mismatch or replay. */
  consume(ticket: string, expected?: ConsumeLiveViewTicketExpectation): LiveViewTicketClaims;
}

export function createLiveViewTicketAuthority(options: {
  signingSecret: string;
  defaultTtlSec?: number;
}): LiveViewTicketAuthority {
  const key = deriveSecret(options.signingSecret, TICKET_PURPOSE);
  const defaultTtlSec = options.defaultTtlSec ?? DEFAULT_TTL_SEC;
  /** Consumed nonces → their expiry (ms), pruned opportunistically. */
  const consumed = new Map<string, number>();

  function sign(encoded: string): string {
    return createHmac('sha256', key).update(encoded).digest('base64url');
  }

  function prune(now: number): void {
    if (consumed.size < 512) return;
    for (const [nonce, expMs] of consumed) {
      if (expMs < now) consumed.delete(nonce);
    }
  }

  return {
    defaultTtlSec,
    mint(params) {
      const ttl = Math.max(1, Math.min(params.ttlSec ?? defaultTtlSec, MAX_TTL_SEC));
      const claims: LiveViewTicketClaims = {
        version: 1,
        sessionId: params.sessionId,
        actorId: params.actorId,
        workspaceId: params.workspaceId,
        interactive: params.interactive,
        ...(params.generation === undefined ? {} : { generation: params.generation }),
        nonce: randomBytes(16).toString('base64url'),
        expiresAtSec: Math.floor(Date.now() / 1000) + ttl,
      };
      const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
      return {
        ticket: `${TICKET_PREFIX}.${encoded}.${sign(encoded)}`,
        expiresAt: new Date(claims.expiresAtSec * 1000).toISOString(),
      };
    },
    verify(ticket, expected = {}) {
      return parseTicket(ticket, expected);
    },
    consume(ticket, expected = {}) {
      const claims = parseTicket(ticket, expected);
      const now = Date.now();
      if (consumed.has(claims.nonce)) throw new Error('live view ticket already consumed');
      consumed.set(claims.nonce, claims.expiresAtSec * 1000);
      prune(now);
      return claims;
    },
  };

  function parseTicket(ticket: string, expected: ConsumeLiveViewTicketExpectation): LiveViewTicketClaims {
    const parts = ticket.split('.');
    if (parts.length !== 3 || parts[0] !== TICKET_PREFIX) {
      throw new Error('invalid live view ticket');
    }
    const [, encoded, signature] = parts as [string, string, string];
    if (!equalText(sign(encoded), signature)) {
      throw new Error('live view ticket signature mismatch');
    }
    let claims: LiveViewTicketClaims;
    try {
      claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as LiveViewTicketClaims;
    } catch {
      throw new Error('live view ticket payload is not valid JSON');
    }
    if (claims.version !== 1) throw new Error('unsupported live view ticket version');
    if (claims.expiresAtSec * 1000 < Date.now()) throw new Error('live view ticket expired');
    if (expected.sessionId !== undefined && claims.sessionId !== expected.sessionId) {
      throw new Error('live view ticket is for a different session');
    }
    if (expected.actorId !== undefined && claims.actorId !== expected.actorId) {
      throw new Error('live view ticket actor mismatch');
    }
    if (expected.workspaceId !== undefined && claims.workspaceId !== expected.workspaceId) {
      throw new Error('live view ticket workspace mismatch');
    }
    if (
      expected.generation !== undefined &&
      (claims.generation ?? 0) !== expected.generation
    ) {
      throw new Error('live view ticket is from a stale session generation');
    }
    return claims;
  }
}

/** CSP that permits only the same origin (plus an optional dev front-end origin) to frame it. */
export function liveViewHeaders(frontendOrigin?: string): Record<string, string> {
  const ancestors =
    frontendOrigin === undefined || frontendOrigin === ''
      ? "frame-ancestors 'self'"
      : `frame-ancestors 'self' ${frontendOrigin}`;
  return {
    'Content-Security-Policy': ancestors,
    'X-Frame-Options': 'SAMEORIGIN',
    'Cache-Control': 'no-store',
    'Content-Type': 'text/html; charset=utf-8',
  };
}

/** The tiny embedded page: a canvas fed by the cast WebSocket, forwarding input back. */
export function renderLiveViewHtml(params: {
  sessionId: string;
  castPath: string;
  ticket: string;
}): string {
  const wsPath = `${params.castPath}?ticket=${encodeURIComponent(params.ticket)}`;
  // Built at runtime from `location.host` so the page works behind whatever origin it is
  // framed from; a bare path is not a valid WebSocket URL.
  const wsPathLiteral = JSON.stringify(wsPath).replaceAll('</', '<\\/');
  return `<!doctype html><html><head><meta charset="utf-8"><title>SecondLoop Live View</title>
<style>html,body{margin:0;padding:0;background:#0b0f14;overflow:hidden;height:100%}
#stage{position:relative;margin:0 auto;touch-action:none}
#cv{display:block;width:100%;height:100%}
#hl{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none}
#hint{position:fixed;left:8px;bottom:6px;font:12px sans-serif;color:#678}</style>
</head><body><div id="stage"><canvas id="cv"></canvas><canvas id="hl"></canvas></div><div id="hint"></div>
<textarea id="ime" aria-hidden="true" style="position:fixed;opacity:0;left:-9999px;top:-9999px"></textarea>
<script>
const stage=document.getElementById('stage'),cv=document.getElementById('cv'),ctx=cv.getContext('2d'),hl=document.getElementById('hl'),hctx=hl.getContext('2d'),ime=document.getElementById('ime');
let imgW=1280,imgH=800,last=null,ws;
// Issue #26 click-location highlight: a separate transparent canvas layer above the frame so
// the frame's per-frame redraw never overpaints the fading ring. hl is sized to the decoded
// frame's natural imgW×imgH and CSS-stretched to the same box as cv, so normalized coords
// map identically at the 960×600 hub and the 1280×800 bridge.
let hlState=null,hlRaf=0;
function clamp01(v){return v<0?0:v>1?1:v;}
function hlRadius(){return Math.max(12,Math.round(Math.min(imgW,imgH)*0.045));}
function renderHighlight(){
  if(!hctx)return false;
  hctx.clearRect(0,0,hl.width,hl.height);
  if(hlState===null||last===null)return false;
  const DUR=800,age=Date.now()-hlState.start;
  if(age>=DUR){hlState=null;return false;}
  const p=1-age/DUR;
  const cx=clamp01(hlState.nx)*imgW,cy=clamp01(hlState.ny)*imgH,r=hlRadius();
  // Colour is sampled ONCE per frame arrival (see sampleDark/layout), never per rAF tick: the
  // old per-frame getImageData forced ~48 GPU→CPU readbacks during an 800ms fade (P2-3).
  const dark=hlState.dark!==false;
  const core=dark?'#f59e0b':'#ea580c';
  hctx.save();
  hctx.globalAlpha=0.35+0.65*p;
  hctx.lineWidth=Math.max(4,r*0.34);
  hctx.strokeStyle='rgba(255,255,255,'+(0.9*p)+')';
  hctx.beginPath();hctx.arc(cx,cy,r,0,Math.PI*2);hctx.stroke();
  hctx.lineWidth=Math.max(2,r*0.18);
  hctx.strokeStyle=core;
  hctx.beginPath();hctx.arc(cx,cy,r,0,Math.PI*2);hctx.stroke();
  hctx.beginPath();hctx.arc(cx,cy,Math.max(2,r*0.12),0,Math.PI*2);hctx.fillStyle=core;hctx.fill();
  hctx.restore();
  return true;
}
function sampleDark(nx,ny){try{const sx=Math.round(clamp01(nx)*cv.width),sy=Math.round(clamp01(ny)*cv.height);const d=ctx.getImageData(sx,sy,1,1).data;return (0.2126*d[0]+0.7152*d[1]+0.0722*d[2])/255<0.5;}catch(e){return true;}}
function tickHighlight(){hlRaf=0;if(renderHighlight())hlRaf=requestAnimationFrame(tickHighlight);}
function startHighlight(nx,ny){hlState={nx:nx,ny:ny,start:Date.now(),dark:sampleDark(nx,ny)};if(hlRaf===0)hlRaf=requestAnimationFrame(tickHighlight);}
// layout runs on every new frame and resize: sample the ring colour once, draw, then make sure
// the rAF loop is running so a highlight started before the first frame still fades out (P2-3).
function layout(){const aspect=imgW/imgH;const cw=Math.min(window.innerWidth,window.innerHeight*aspect);const ch=cw/aspect;stage.style.width=cw+'px';stage.style.height=ch+'px';cv.style.width=cw+'px';cv.style.height=ch+'px';cv.width=cw;cv.height=ch;hl.style.width=cw+'px';hl.style.height=ch+'px';hl.width=imgW;hl.height=imgH;if(last)ctx.drawImage(last,0,0,cw,ch);if(hlState!==null&&last!==null)hlState.dark=sampleDark(hlState.nx,hlState.ny);renderHighlight();if(hlState!==null&&hlRaf===0)hlRaf=requestAnimationFrame(tickHighlight);}
function draw(b64){const img=new Image();img.onload=()=>{imgW=img.naturalWidth||imgW;imgH=img.naturalHeight||imgH;last=img;layout();};img.src='data:image/jpeg;base64,'+b64;}
function send(o){try{if(ws&&ws.readyState===1)ws.send(JSON.stringify(o));}catch(e){}}
function coords(e){const r=cv.getBoundingClientRect();return {x:Math.round((e.clientX-r.left)*(imgW/r.width)),y:Math.round((e.clientY-r.top)*(imgH/r.height))};}
function post(status){try{if(window.parent&&window.parent!==window)window.parent.postMessage({type:'secondloop-live-view',status:status},location.origin);}catch(e){}}
function connect(){ws=new WebSocket((location.protocol==='https:'?'wss':'ws')+'://'+location.host+${wsPathLiteral});ws.binaryType='arraybuffer';
 ws.onopen=()=>post('connected');
 // A socket error does not by itself mean the one-time ticket is invalid; keep the hint
 // neutral rather than overwriting it with a misleading "票据已失效" message.
 ws.onerror=()=>{};
 ws.onmessage=(ev)=>{if(typeof ev.data!=='string')return;let m;try{m=JSON.parse(ev.data);}catch(e){return;}if(m.type==='frame'&&m.data)draw(m.data);};
 ws.onclose=(ev)=>{const normal = ev.code === 1000 || ev.code === 1001;post('disconnected');if(normal)post('ended');const h=document.getElementById('hint');if(h)h.textContent=normal?'\u6b65\u9aa4\u5df2\u7ed3\u675f\uff0c\u5b9e\u65f6\u753b\u9762\u5df2\u5173\u95ed':'\u5b9e\u65f6\u753b\u9762\u8fde\u63a5\u5df2\u65ad\u5f00\uff0c\u8bf7\u91cd\u65b0\u6253\u5f00\u67e5\u770b';};}
// A consumed ticket cannot be reused, so reconnecting on a timer just spams 401s; the
// operator gets an explicit hint and the header's 刷新 button instead.

connect();window.addEventListener('resize',layout);
// Issue #26: accept a click-location highlight from the same-origin parent only. A foreign
// origin, or any other message shape, is ignored so a third-party page can never paint here.
window.addEventListener('message',function(e){if(e.origin!==location.origin)return;const d=e.data;if(d===null||typeof d!=='object'||d.type!=='secondloop-live-view-highlight')return;const nx=Number(d.nx),ny=Number(d.ny);if(!isFinite(nx)||!isFinite(ny))return;startHighlight(nx,ny);});
// Issue #57 M5 P0-1: a drag only tracks when the buttons bitmask is forwarded. The pressed
// flag remembers the held state so mouseMoved keeps buttons=1 even if the browser reports
// e.buttons=0 mid-drag, and so a mouseleave/blur can release a stuck press.
let pressed=false,lastX=0,lastY=0;
function mouseButtonState(e){const bits=e.buttons||0;return {button:(bits&1)?'left':'none',buttons:bits};}
cv.addEventListener('mousedown',e=>{const c=coords(e);lastX=c.x;lastY=c.y;pressed=true;send({type:'mouse',event:{type:'mousePressed',x:c.x,y:c.y,button:'left',buttons:1,clickCount:e.detail||1,modifiers:e.ctrlKey?2:0}});});
cv.addEventListener('mouseup',e=>{const c=coords(e);lastX=c.x;lastY=c.y;pressed=false;send({type:'mouse',event:{type:'mouseReleased',x:c.x,y:c.y,button:'left',buttons:0,clickCount:e.detail||1}});});
cv.addEventListener('mousemove',e=>{const c=coords(e);lastX=c.x;lastY=c.y;const b=mouseButtonState(e);send({type:'mouse',event:{type:'mouseMoved',x:c.x,y:c.y,button:b.button,buttons:pressed?1:b.buttons}});});
// A drag that leaves the canvas or loses window focus must not stay stuck down: release it.
function releaseIfPressed(){if(!pressed)return;pressed=false;send({type:'mouse',event:{type:'mouseReleased',x:lastX,y:lastY,button:'left',buttons:0,clickCount:1}});}
cv.addEventListener('mouseleave',releaseIfPressed);
window.addEventListener('blur',releaseIfPressed);
cv.addEventListener('wheel',e=>{e.preventDefault();const c=coords(e);send({type:'wheel',x:c.x,y:c.y,deltaX:e.deltaX,deltaY:e.deltaY});},{passive:false});
function mods(e){return (e.altKey?1:0)|(e.ctrlKey?2:0)|(e.metaKey?4:0)|(e.shiftKey?8:0);}
document.addEventListener('keydown',e=>{const c=coords({clientX:0,clientY:0});send({type:'key',event:{type:'keyDown',key:e.key,code:e.code,keyCode:e.keyCode,text:(e.key.length===1?e.key:undefined),modifiers:mods(e)}});if(e.key.length===1){e.preventDefault();}});
document.addEventListener('keyup',e=>{send({type:'key',event:{type:'keyUp',key:e.key,code:e.code,keyCode:e.keyCode,modifiers:mods(e)}});});
cv.addEventListener('click',()=>{ime.focus({preventScroll:true});});
// IME: input and compositionend both fire for one committed CJK word. Tracking the
// composition state keeps exactly one of them from forwarding the text, so CJK input is not
// inserted twice.
let composing=false;
ime.addEventListener('compositionstart',()=>{composing=true;});
ime.addEventListener('input',e=>{if(composing||e.isComposing)return;const v=ime.value;if(v){send({type:'insertText',text:v});ime.value='';}});
ime.addEventListener('paste',e=>{const t=(e.clipboardData||window.clipboardData).getData('text');if(t){send({type:'paste',text:t});e.preventDefault();}});
ime.addEventListener('compositionend',e=>{composing=false;if(e.data){send({type:'insertText',text:e.data});}ime.value='';});
</script></body></html>`;
}

/** Build the Live View embed Response with its frame-ancestors / no-store headers. */
export function renderLiveViewResponse(
  params: { sessionId: string; castPath: string; ticket: string },
  frontendOrigin?: string,
): Response {
  return new Response(renderLiveViewHtml(params), {
    status: 200,
    headers: liveViewHeaders(frontendOrigin),
  });
}

// ---------------------------------------------------------------------------
// CDP screencast + input bridge
// ---------------------------------------------------------------------------

export interface LiveViewFrameSink {
  /** A JPEG frame as base64 (no data: prefix). */
  onFrame(jpegBase64: string): void;
}

/** Rolling screencast frame statistics (Issue #183 护栏 1). */
export interface LiveViewFrameStats {
  frameCount: number;
  /** Epoch ms of the last `Page.screencastFrame`, or null before the first frame. */
  lastFrameAtMs: number | null;
  /** Epoch ms of the last successful `Page.screencastFrameAck`, or null. */
  lastAckAtMs: number | null;
}

/** Real frame + stall health snapshot for a Live View session (Issue #183 R1 08). */
export interface LiveViewFrameHealth {
  lastFrameAtMs: number | null;
  lastAckAtMs: number | null;
  frameCount: number;
  frameStalled: boolean;
  stalledSinceMs: number | null;
}

/** Lightweight liveness probe: resolves true while the page/CDP session is alive. */
export type LiveViewProbe = () => Promise<boolean>;

export interface LiveViewBridge {
  start(options?: { maxWidth?: number; maxHeight?: number; quality?: number }): Promise<void>;
  /** Forward one parsed input message from the browser UI to the remote Chromium. */
  dispatchInput(message: unknown): Promise<void>;
  stop(): Promise<void>;
  /** Current rolling frame statistics (Issue #183 护栏 1). */
  getFrameStats(): LiveViewFrameStats;
  /** Real frame + stall health snapshot (from the bridge's or session's monitor). */
  getFrameHealth(): LiveViewFrameHealth;
  /**
   * Register an additional viewer. `bridge.start()` already registers the bridge's own
   * viewer once; watcher hubs with multiple sockets can account for each extra socket.
   */
  attachViewer(): void;
  /** Detach one viewer; `stop()` detaches every viewer still registered by this bridge. */
  detachViewer(): void;
  /** Update the window lifecycle state used by stall detection. */
  setWindowState(state: StallWindowState): void;
  /** Subscribe to `frameStalled` transitions only (returns an unsubscribe function). */
  onStallChange(callback: (state: FrameStallState) => void): () => void;
  /** Evaluate stall detection immediately and return the updated health snapshot. */
  evaluateFrameHealth(): Promise<LiveViewFrameHealth>;
}

interface ScreencastOptions {
  maxWidth: number;
  maxHeight: number;
  quality: number;
}

/**
 * Bridge one Playwright page to a frame sink + input dispatcher over CDP.
 *
 * Pop-ups that a login flow opens (an OAuth tab, a 2FA window) are followed automatically:
 * on `context.on('page')` the screencast is re-established against the newest page so the
 * operator keeps seeing and controlling whatever the site just opened.
 */
export async function createLiveViewBridge(params: {
  context: BrowserContext;
  page: Page;
  sink: LiveViewFrameSink;
  /**
   * Optional active-page subscription (from the provider's `onActivePageChanged`). When given,
   * the bridge follows explicit tab switches and newly opened popups by re-attaching its
   * screencast to the new active page (Issue #23 WP3 follow-switch). Without it the bridge
   * falls back to watching `context.on('page')`, which only catches new popups.
   */
  subscribeActivePage?: (cb: (page: Page) => void) => () => void;
  /** Called on every screencast frame/ack with the rolling statistics (Issue #183 护栏 1). */
  onFrameStats?: (stats: LiveViewFrameStats) => void;
  /**
   * Optional session-level stall monitor. When supplied, this bridge reports its frames, acks
   * and viewers into it and `getFrameHealth()` / `onStallChange()` delegate to it. When
   * omitted, the bridge owns a private monitor configured by `stall`.
   */
  stallMonitor?: SessionStallMonitor;
  /** Configuration for the bridge-owned stall monitor (ignored when `stallMonitor` is set). */
  stall?: LiveViewStallOptions;
  /** Convenience subscription to stall transitions for this bridge's monitor. */
  onStallChange?: (state: FrameStallState) => void;
}): Promise<LiveViewBridge> {
  let currentPage = params.page;
  let session: CDPSession = await params.context.newCDPSession(currentPage);
  let started = false;
  let stopped = false;
  let screencastOptions: ScreencastOptions = { maxWidth: 1280, maxHeight: 800, quality: 75 };
  const frameStats: LiveViewFrameStats = { frameCount: 0, lastFrameAtMs: null, lastAckAtMs: null };

  const stallConfig = params.stall ?? {};
  const ownMonitor =
    params.stallMonitor === undefined
      ? createSessionStallMonitor({
          ...stallConfig,
          pollIntervalMs: stallConfig.pollIntervalMs ?? 1000,
        })
      : undefined;
  const monitor = params.stallMonitor ?? ownMonitor!;
  const unsubscribeConfiguredStall =
    params.onStallChange === undefined ? undefined : monitor.onStallChange(params.onStallChange);
  const defaultProbe = createCdpStallProbe((method, probeParams) =>
    (session.send as unknown as CdpProbeSender)(method, probeParams),
  );
  const unregisterFallbackProbe = monitor.registerProbe(defaultProbe);
  let attachedViewers = 0;
  let ownViewerAttached = false;

  function publishFrameStats(): void {
    try {
      params.onFrameStats?.({ ...frameStats });
    } catch {
      // Observability only.
    }
  }

  async function attach(target: Page): Promise<void> {
    // Re-attaching to the page already being cast (e.g. a goto that stays on the same page)
    // would needlessly drop and restart the screencast; ignore it.
    if (target === currentPage && started && !stopped) return;
    currentPage = target;
    try {
      await session.send('Page.stopScreencast');
    } catch {
      // best effort; the old session may already be gone
    }
    try {
      await session.detach();
    } catch {
      // ignore
    }
    // `stop()` may have run while the awaits above were in flight. Without these re-checks the
    // late attach left a screencast running on a CDP session nobody would ever detach.
    if (stopped) return;
    let next: CDPSession;
    try {
      next = await params.context.newCDPSession(target);
    } catch {
      return;
    }
    if (stopped) {
      await next.detach().catch(() => undefined);
      return;
    }
    session = next;
    bindFrameHandler();
    if (started) await startScreencast().catch(() => undefined);
  }

  function bindFrameHandler(): void {
    const bound = session;
    bound.on('Page.screencastFrame', async (frame: { data: string; sessionId: number }) => {
      if (stopped || bound !== session) return;
      frameStats.frameCount += 1;
      frameStats.lastFrameAtMs = Date.now();
      monitor.noteFrame();
      publishFrameStats();
      try {
        params.sink.onFrame(frame.data);
      } catch {
        // a dropped frame must not tear down the session
      }
      try {
        await bound.send('Page.screencastFrameAck', { sessionId: frame.sessionId });
        frameStats.lastAckAtMs = Date.now();
        monitor.noteAck();
        publishFrameStats();
      } catch {
        // ignore ack failures
      }
    });
  }

  async function startScreencast(): Promise<void> {
    await session.send('Page.startScreencast', {
      format: 'jpeg',
      quality: screencastOptions.quality,
      maxWidth: screencastOptions.maxWidth,
      maxHeight: screencastOptions.maxHeight,
      everyNthFrame: 1,
    });
  }

  bindFrameHandler();
  const onNewPage = (newPage: Page): void => {
    if (stopped) return;
    void attach(newPage).catch(() => undefined);
  };
  // Prefer the provider's explicit active-page signal (covers switch_tab + goto + popup). Only
  // fall back to `context.on('page')` when no subscription was supplied, so a popup is not
  // attached twice.
  const unsubscribeActivePage =
    params.subscribeActivePage === undefined ? undefined : params.subscribeActivePage(onNewPage);
  if (params.subscribeActivePage === undefined) params.context.on('page', onNewPage);
  // A released session closes its context; the screencast would otherwise keep a detached CDP
  // session and a frame sink pointed at a browser that is gone.
  const onContextClose = (): void => {
    void stopBridge().catch(() => undefined);
  };
  params.context.on('close', onContextClose);

  async function stopBridge(): Promise<void> {
    if (stopped) return;
    stopped = true;
    while (attachedViewers > 0) {
      attachedViewers -= 1;
      monitor.detachViewer();
    }
    ownViewerAttached = false;
    unsubscribeConfiguredStall?.();
    unregisterFallbackProbe();
    if (ownMonitor !== undefined) ownMonitor.dispose();
    if (params.subscribeActivePage === undefined) params.context.off('page', onNewPage);
    unsubscribeActivePage?.();
    params.context.off('close', onContextClose);
    try {
      await session.send('Page.stopScreencast');
    } catch {
      // ignore
    }
    try {
      await session.detach();
    } catch {
      // ignore
    }
  }

  return {
    async start(options) {
      if (options !== undefined) {
        screencastOptions = {
          maxWidth: options.maxWidth ?? screencastOptions.maxWidth,
          maxHeight: options.maxHeight ?? screencastOptions.maxHeight,
          quality: options.quality ?? screencastOptions.quality,
        };
      }
      if (!started) {
        started = true;
        if (!ownViewerAttached) {
          ownViewerAttached = true;
          attachedViewers += 1;
          monitor.attachViewer();
        }
        await startScreencast();
      }
    },
    async dispatchInput(message) {
      await dispatchCdpInput(session, message);
    },
    async stop() {
      await stopBridge();
    },
    getFrameStats() {
      return { ...frameStats };
    },
    getFrameHealth() {
      return monitor.getFrameHealth();
    },
    attachViewer() {
      if (stopped) return;
      attachedViewers += 1;
      monitor.attachViewer();
    },
    detachViewer() {
      if (attachedViewers <= 0) return;
      attachedViewers -= 1;
      monitor.detachViewer();
      if (attachedViewers === 0) ownViewerAttached = false;
    },
    setWindowState(state) {
      monitor.setWindowState(state);
    },
    onStallChange(callback) {
      return monitor.onStallChange(callback);
    },
    async evaluateFrameHealth() {
      return await monitor.evaluate();
    },
  };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** The window lifecycle state the stall detector reasons about (mirrors core). */
export type StallWindowState = 'normal' | 'minimized' | 'hidden' | 'closed' | 'unavailable';

export interface FrameStallState {
  frameStalled: boolean;
  /** Epoch ms when the current stall began (the last frame before silence), if stalled. */
  stalledSinceMs?: number;
  lastFrameAtMs?: number;
}

export interface FrameStallDetectorOptions {
  /** Silence threshold; clamped to 3000–5000 ms (default 4000). */
  thresholdMs?: number;
  now?: () => number;
  getWindowState: () => StallWindowState;
  /** True while a Live View has an active viewer attached. */
  hasActiveViewer: () => boolean;
  /** Lightweight CDP liveness probe (e.g. `Runtime.evaluate('1')`), resolves true when alive. */
  probe: () => Promise<boolean>;
  probeTimeoutMs?: number;
  /** Called only when `frameStalled` flips (Issue #183: emit on transition only). */
  onStateChange?: (state: FrameStallState) => void;
}

export interface FrameStallDetector {
  noteFrame(atMs?: number): void;
  getState(): FrameStallState;
  /** Evaluate once; returns the possibly-updated state. Never throws. */
  evaluate(): Promise<FrameStallState>;
  /** Cancel an in-flight probe/timeout and discard its result (non-terminal). */
  cancel(): void;
  /** Cancel all timers/probes and stop emitting callbacks permanently. */
  dispose(): void;
}

/**
 * Detect a stalled screencast without false-positives on a static page.
 *
 * A minimized/hidden/closed/unavailable window or an idle (no-viewer) session is expected to
 * produce no frames, so it never reports a stall. Only when the window is `normal`, a viewer is
 * attached and the gap since the last frame (or since the detector started when no frame has
 * arrived yet) exceeds the threshold does it run a single-flight lightweight CDP probe; only a
 * probe that fails/times out flips `frameStalled` to true. The callback fires only on a
 * transition, and a probe result is discarded if a new frame, a non-visible window or a viewer
 * change arrived while it was in flight.
 */
export function createFrameStallDetector(options: FrameStallDetectorOptions): FrameStallDetector {
  const now = options.now ?? Date.now;
  const rawThreshold = options.thresholdMs ?? 4000;
  const thresholdMs = Math.min(5000, Math.max(3000, rawThreshold));
  const probeTimeoutMs = Math.max(1, options.probeTimeoutMs ?? 1500);
  const startedAtMs = now();
  let lastFrameAtMs: number | null = null;
  let frameGeneration = 0;
  let frameStalled = false;
  let stalledSinceMs: number | undefined;
  let disposed = false;
  let activeCancel: (() => void) | undefined;
  let inFlight: Promise<FrameStallState> | null = null;

  function snapshot(): FrameStallState {
    return {
      frameStalled,
      ...(stalledSinceMs === undefined ? {} : { stalledSinceMs }),
      ...(lastFrameAtMs === null ? {} : { lastFrameAtMs }),
    };
  }

  function setStalled(next: boolean, sinceMs?: number): void {
    if (disposed) return;
    if (next === frameStalled) return;
    frameStalled = next;
    stalledSinceMs = next ? sinceMs : undefined;
    try {
      options.onStateChange?.(snapshot());
    } catch {
      // never break the caller on a state callback
    }
  }

  function cancelActiveProbe(): void {
    const cancel = activeCancel;
    activeCancel = undefined;
    cancel?.();
  }

  function runProbe(): Promise<{ alive: boolean }> {
    return new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancel!: () => void;
      const finish = (result: { alive: boolean }): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        if (activeCancel === cancel) activeCancel = undefined;
        resolve(result);
      };
      cancel = () => finish({ alive: false });
      activeCancel = cancel;
      timer = setTimeout(() => finish({ alive: false }), probeTimeoutMs);
      let probeResult: Promise<boolean>;
      try {
        probeResult = Promise.resolve(options.probe());
      } catch {
        finish({ alive: false });
        return;
      }
      probeResult.then(
        (alive) => finish({ alive: alive === true }),
        () => finish({ alive: false }),
      );
    });
  }

  return {
    noteFrame(atMs) {
      if (disposed) return;
      lastFrameAtMs = atMs ?? now();
      frameGeneration += 1;
      // A fresh frame invalidates any in-flight probe and clears the stall immediately.
      cancelActiveProbe();
      setStalled(false);
    },
    getState() {
      return snapshot();
    },
    cancel() {
      cancelActiveProbe();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelActiveProbe();
      inFlight = null;
    },
    async evaluate() {
      if (disposed) return snapshot();
      const current = now();
      const windowState = options.getWindowState();
      const viewerActive = options.hasActiveViewer();
      // A non-visible window or an idle session is expected to be silent: never a stall, and
      // cancel any probe started before visibility/viewers changed.
      if (windowState !== 'normal' || !viewerActive) {
        cancelActiveProbe();
        setStalled(false);
        return snapshot();
      }
      if (inFlight !== null) return await inFlight;
      const silenceSince = lastFrameAtMs ?? startedAtMs;
      if (current - silenceSince <= thresholdMs) {
        setStalled(false);
        return snapshot();
      }
      const generationAtProbeStart = frameGeneration;
      const promise = (async (): Promise<FrameStallState> => {
        const probe = await runProbe();
        if (disposed) return snapshot();
        const afterWindowState = options.getWindowState();
        const afterViewerActive = options.hasActiveViewer();
        const discarded =
          generationAtProbeStart !== frameGeneration ||
          afterWindowState !== windowState ||
          afterWindowState !== 'normal' ||
          !afterViewerActive;
        if (discarded) {
          // A new frame, window hide/minimize/close or last-viewer departure invalidated the
          // probe while it was in flight: never report a stall from stale evidence.
          if (afterWindowState !== 'normal' || !afterViewerActive) setStalled(false);
          return snapshot();
        }
        setStalled(!probe.alive, silenceSince);
        return snapshot();
      })();
      inFlight = promise;
      try {
        return await promise;
      } finally {
        if (inFlight === promise) inFlight = null;
      }
    },
  };
}

/** Configuration accepted by a bridge-owned `SessionStallMonitor`. */
export interface LiveViewStallOptions {
  /** Silence threshold; clamped to 3000–5000 ms (default 4000). */
  thresholdMs?: number;
  probeTimeoutMs?: number;
  /** Poll interval while viewers are attached (default 1000 ms; 0 disables polling). */
  pollIntervalMs?: number;
  now?: () => number;
  /** Cached initial window state when no dynamic getter is supplied (default 'normal'). */
  windowState?: StallWindowState;
  /** Dynamic window-state source; takes precedence over `setWindowState` writes. */
  getWindowState?: () => StallWindowState;
  /** Explicit liveness probe (mocked in tests); defaults to the bridge's CDP probe. */
  probe?: LiveViewProbe;
  /** Called only when `frameStalled` flips. */
  onStallChange?: (state: FrameStallState) => void;
}

export interface SessionStallMonitorOptions extends LiveViewStallOptions {
  /** Initial viewer count; default 0. */
  initialViewerCount?: number;
}

export interface SessionStallMonitor {
  /** Register one attached viewer (starts polling when the count becomes positive). */
  attachViewer(): number;
  /** Unregister one viewer; at zero, polling stops, in-flight probes cancel, stall clears. */
  detachViewer(): number;
  /** Replace the absolute viewer count (e.g. provider/socket-level accounting). */
  setViewerCount(count: number): void;
  getViewerCount(): number;
  /** Update the cached window state (used when no dynamic getter was supplied). */
  setWindowState(state: StallWindowState): void;
  getWindowState(): StallWindowState;
  /** Record a screencast frame (resets any stall). */
  noteFrame(atMs?: number): void;
  /** Record a successful screencast ack. */
  noteAck(atMs?: number): void;
  getFrameHealth(): LiveViewFrameHealth;
  getState(): FrameStallState;
  /** Evaluate once (single-flight inside the detector) and return updated health. */
  evaluate(): Promise<LiveViewFrameHealth>;
  /** Subscribe to stall transitions only; returns an unsubscribe function. */
  onStallChange(callback: (state: FrameStallState) => void): () => void;
  /**
   * Register a fallback CDP probe (e.g. from a bridge's live CDP session). It is used only
   * when no explicit `probe` option was supplied; returns an unregister function.
   */
  registerProbe(probe: LiveViewProbe): () => void;
  /** Start the periodic evaluation timer (idempotent). */
  start(): void;
  /** Stop the periodic timer and cancel any in-flight probe/timeout. */
  stop(): void;
  /** Terminal cleanup: timers, probes and listeners are released. */
  dispose(): void;
}

/**
 * Session-level Live View frame health controller (Issue #183 R1 08).
 *
 * Aggregates real frame/ack statistics and viewer count for one browser session, and owns
 * the stall detector + polling timer. A viewer leaving (count → 0), a non-visible/closed
 * window, or session disposal clears/releases detection promptly.
 */
export function createSessionStallMonitor(
  options: SessionStallMonitorOptions = {},
): SessionStallMonitor {
  const now = options.now ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  let windowState: StallWindowState = options.windowState ?? 'normal';
  let viewerCount = Math.max(0, Math.trunc(options.initialViewerCount ?? 0));
  let frameCount = 0;
  let lastAckAtMs: number | null = null;
  let disposed = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<(state: FrameStallState) => void>();
  if (options.onStallChange !== undefined) listeners.add(options.onStallChange);
  const explicitProbe = options.probe;
  const fallbackProbes = new Map<symbol, LiveViewProbe>();

  function resolveProbe(): Promise<boolean> {
    if (explicitProbe !== undefined) return explicitProbe();
    const probes = [...fallbackProbes.values()];
    if (probes.length === 0) return Promise.resolve(true);
    if (probes.length === 1) return probes[0]!().catch(() => false);
    return Promise.all(probes.map((probe) => probe().catch(() => false))).then((results) =>
      results.some(Boolean),
    );
  }

  const detector = createFrameStallDetector({
    ...(options.thresholdMs === undefined ? {} : { thresholdMs: options.thresholdMs }),
    ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
    now,
    getWindowState: () =>
      options.getWindowState !== undefined ? options.getWindowState() : windowState,
    hasActiveViewer: () => viewerCount > 0,
    probe: resolveProbe,
    onStateChange: (state) => {
      if (disposed) return;
      for (const listener of [...listeners]) {
        try {
          listener(state);
        } catch {
          // Observability only.
        }
      }
    },
  });

  function health(): LiveViewFrameHealth {
    const state = detector.getState();
    return {
      lastFrameAtMs: state.lastFrameAtMs ?? null,
      lastAckAtMs,
      frameCount,
      frameStalled: state.frameStalled,
      stalledSinceMs: state.stalledSinceMs ?? null,
    };
  }

  function clearPollTimer(): void {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  function start(): void {
    if (disposed || pollIntervalMs <= 0 || pollTimer !== undefined) return;
    pollTimer = setInterval(() => {
      void evaluate().catch(() => undefined);
    }, pollIntervalMs);
    const maybeUnref = pollTimer as unknown as { unref?: () => void };
    maybeUnref.unref?.();
  }

  async function evaluate(): Promise<LiveViewFrameHealth> {
    if (disposed) return health();
    await detector.evaluate();
    return health();
  }

  function refreshViewerLifecycle(): void {
    if (disposed) return;
    if (viewerCount <= 0) {
      clearPollTimer();
      void evaluate();
      return;
    }
    start();
  }

  if (viewerCount > 0) start();

  return {
    attachViewer() {
      if (disposed) return viewerCount;
      viewerCount += 1;
      refreshViewerLifecycle();
      return viewerCount;
    },
    detachViewer() {
      if (disposed) return 0;
      viewerCount = Math.max(0, viewerCount - 1);
      refreshViewerLifecycle();
      return viewerCount;
    },
    setViewerCount(count) {
      if (disposed) return;
      viewerCount = Math.max(0, Math.trunc(count));
      refreshViewerLifecycle();
    },
    getViewerCount() {
      return viewerCount;
    },
    setWindowState(state) {
      if (disposed) return;
      windowState = state;
      if (state !== 'normal' || viewerCount <= 0) {
        if (viewerCount <= 0) clearPollTimer();
        void evaluate();
      } else {
        start();
      }
    },
    getWindowState() {
      return options.getWindowState !== undefined ? options.getWindowState() : windowState;
    },
    noteFrame(atMs) {
      if (disposed) return;
      frameCount += 1;
      detector.noteFrame(atMs);
    },
    noteAck(atMs) {
      if (disposed) return;
      lastAckAtMs = atMs ?? now();
    },
    getFrameHealth() {
      return health();
    },
    getState() {
      return detector.getState();
    },
    evaluate,
    onStallChange(callback) {
      if (disposed) return () => undefined;
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    registerProbe(probe) {
      if (disposed) return () => undefined;
      const token = Symbol('live-view-stall-probe');
      fallbackProbes.set(token, probe);
      return () => {
        fallbackProbes.delete(token);
      };
    },
    start,
    stop() {
      clearPollTimer();
      detector.cancel();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearPollTimer();
      detector.dispose();
      listeners.clear();
      fallbackProbes.clear();
    },
  };
}

/** Send function shape needed by the default CDP liveness probe. */
export type CdpProbeSender = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<unknown>;

/**
 * Lightweight default CDP liveness probe (`Runtime.evaluate('1')`). Any resolved response
 * counts as alive; a rejection, synchronous throw or timeout resolves false. The timeout
 * timer is always cleared on every exit path.
 */
export function createCdpStallProbe(send: CdpProbeSender, timeoutMs = 1500): LiveViewProbe {
  const timeout = Math.max(1, timeoutMs);
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => send('Runtime.evaluate', { expression: '1', returnByValue: true })),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('CDP stall probe timed out')), timeout);
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

async function dispatchCdpInput(session: CDPSession, message: unknown): Promise<void> {
  if (typeof message !== 'object' || message === null) return;
  const m = message as Record<string, unknown>;
  const type = typeof m.type === 'string' ? m.type : '';

  const sendInsertText = async (text: string): Promise<void> => {
    if (text !== '') await session.send('Input.insertText', { text });
  };

  if (type === 'insertText' || type === 'paste') {
    await sendInsertText(typeof m.text === 'string' ? m.text : '');
    return;
  }

  if (type === 'selectAll') {
    // Ctrl+A: rawKeyDown + keyUp with the Control modifier (bit 2).
    await session.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: 2,
    });
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: 2,
    });
    return;
  }

  if (type === 'delete' || type === 'backspace') {
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    });
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    });
    return;
  }

  if (type === 'wheel') {
    await session.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: numberOr(m.x, 0),
      y: numberOr(m.y, 0),
      deltaX: numberOr(m.deltaX, 0),
      deltaY: numberOr(m.deltaY, 0),
      button: 'none',
      modifiers: numberOr(m.modifiers, 0),
    });
    return;
  }

  const event = (typeof m.event === 'object' && m.event !== null ? m.event : m) as Record<
    string,
    unknown
  >;

  if (type === 'mouse' || type === 'mouseEvent' || typeof event.type === 'string') {
    const evType = typeof event.type === 'string' ? event.type : '';
    if (evType.startsWith('mouse') || evType === 'mouseWheel') {
      const mapped =
        evType === 'mousePressed' || evType === 'mouseReleased' || evType === 'mouseWheel'
          ? evType
          : 'mouseMoved';
      if (mapped === 'mouseWheel') {
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: numberOr(event.x, 0),
          y: numberOr(event.y, 0),
          deltaX: numberOr(event.deltaX, 0),
          deltaY: numberOr(event.deltaY, 0),
          button: 'none',
          modifiers: numberOr(event.modifiers, 0),
        });
        return;
      }
      await session.send('Input.dispatchMouseEvent', {
        type: mapped,
        x: numberOr(event.x, 0),
        y: numberOr(event.y, 0),
        button: (typeof event.button === 'string' ? event.button : 'left') as 'left' | 'right' | 'middle',
        // Issue #57 M5: a drag only tracks when mouseMoved carries the held-button bitmask.
        // mousePressed forces the left button down (1), mouseReleased clears it (0); a moved
        // event forwards whatever `e.buttons` the browser UI reported so a slider drag stays
        // pressed from mousedown to mouseup.
        buttons:
          mapped === 'mousePressed'
            ? 1
            : mapped === 'mouseReleased'
              ? 0
              : numberOr(event.buttons, 0),
        clickCount: numberOr(event.clickCount, 1),
        modifiers: numberOr(event.modifiers, 0),
      });
      return;
    }
  }

  if (type === 'key' || type === 'keyEvent') {
    const evType = typeof event.type === 'string' ? event.type : 'keyDown';
    const text = typeof event.text === 'string' ? event.text : '';
    const modifiers = numberOr(event.modifiers, 0);
    const keyCode = numberOr(event.keyCode, 0);
    // Printable single characters go through `char`/keyDown-with-text so Chromium inserts
    // them; anything with a Ctrl/Meta chord or a non-printing key is a raw key event.
    // Alt(1) | Ctrl(2) | Meta(4): a chord must go through rawKeyDown, never as text. The mask
    // used to be 0b101, which dropped Ctrl — so Ctrl+A/C/V arrived as literal characters.
    if (evType === 'keyDown' && text !== '' && (modifiers & 0b111) === 0) {
      await session.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: typeof event.key === 'string' ? event.key : text,
        code: typeof event.code === 'string' ? event.code : undefined,
        text,
        unmodifiedText: text,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
        modifiers,
      });
      return;
    }
    const cdpType = evType === 'keyUp' ? 'keyUp' : evType === 'char' ? 'char' : 'rawKeyDown';
    await session.send('Input.dispatchKeyEvent', {
      type: cdpType,
      key: typeof event.key === 'string' ? event.key : undefined,
      code: typeof event.code === 'string' ? event.code : undefined,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers,
    });
  }
}
