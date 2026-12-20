import { useCallback, useEffect, useRef, useState } from 'react';
import type { LiveLogEntry } from '@secondloop/core';
import { describeRunError } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import {
  issueBrowserLiveViewTicket,
  requestBrowserTakeover,
  submitOperatorTakeoverDecision,
  type BrowserLoginSession,
  type BrowserTakeoverResponse,
} from '../api.js';
import {
  displayUrl,
  filterNoiseLog,
  liveWatchPhasePill,
  POINTER_HIGHLIGHT_FRESHNESS_MS,
  takeoverBar,
  type LiveWatchPhase,
} from './live-watch-helpers.js';

/**
 * The read-only Live Watch overlay for a running browser step (Issue #23 WP3/WP4).
 *
 * It is a lightweight floating panel (bottom-right) with a one-click 放大 to a full-screen
 * view, so watching never covers the canvas. Watching is read-only by default: the ticket is
 * minted `readOnly:true` and the server hard-blocks keyboard/mouse. The top bar carries the
 * step name, a state capsule (只读观看中 / 正在暂停… / 人工接管中), the current (truncated) URL and
 * the live Chinese action summary. A 暂停并接管 button turns the same panel interactive; from
 * there 交回 AI 继续 (optional one-line hint) or 停止运行 finish the takeover. Closing the panel
 * only detaches the view — it never touches the running step.
 *
 * The server calls are behind an injectable `client` so the whole state machine can be tested
 * without a live browser container.
 */
export interface LiveWatchClient {
  issueTicket(sessionId: string, readOnly: boolean): Promise<BrowserLoginSession>;
  requestTakeover(sessionId: string): Promise<BrowserTakeoverResponse>;
  decideTakeover(
    sessionId: string,
    request: { decision: 'continue' | 'stop'; checkpointId?: string; hint?: string },
  ): Promise<{ ok?: boolean; resolved?: boolean; decision?: string }>;
}

export const defaultLiveWatchClient: LiveWatchClient = {
  issueTicket: (sessionId, readOnly) => issueBrowserLiveViewTicket(sessionId, { readOnly }),
  requestTakeover: (sessionId) => requestBrowserTakeover(sessionId),
  decideTakeover: (sessionId, request) => submitOperatorTakeoverDecision(sessionId, request),
};

export interface LiveWatchOverlayProps {
  sessionId: string;
  /** The step's human label, shown in the top bar. */
  stepLabel: string;
  currentUrl?: string;
  /** A short Chinese summary of what the AI is doing right now (from the live stream). */
  actionSummary?: string;
  /**
   * Set by the parent when the step reached a terminal state (succeeded / failed / aborted).
   * The overlay then stops streaming and shows a gentle "步骤已结束" panel instead of leaving a
   * dead iframe attached; this is the authoritative fallback that does not rely on the cross-frame
   * `secondloop-live-view:ended` postMessage.
   */
  stepEnded?: boolean;
  /**
   * The per-step live execution log (Issue #25 Cap4), built from `canvas_events` by
   * `buildRunLog`. The small window shows it behind a toggle; full screen lays it out beside
   * the live frame. Kept optional so the read-only viewer still works before the stream
   * produces its first tool event.
   */
  log?: readonly LiveLogEntry[];
  /** Live checkpoint kind for this session, so a parked operator_takeover flips to interactive. */
  checkpointKind?: string;
  checkpointId?: string;
  /**
   * A transient click-location highlight (Issue #26). When this changes, the overlay forwards
   * it into the same-origin live-view iframe, which paints a short-lived ring on the frame.
   * `ts` only identifies the source event (repeat posts with the same `ts` are coalesced by
   * the effect); the fade timing lives in the embed page.
   */
  pointerHighlight?: { nx: number; ny: number; ts: number };
  /**
   * Open the interactive login flow for the session's `browser_login` checkpoint (Issue #25
   * P0#5). The gateway is parked inside the login interruption, so requesting a takeover would
   * queue a pause that can never be reached; the login drawer resolves the checkpoint instead.
   */
  onOpenLogin?: () => void;
  client?: LiveWatchClient;
  onClose(): void;
}

export function LiveWatchOverlay(props: LiveWatchOverlayProps) {
  const client = props.client ?? defaultLiveWatchClient;
  const [phase, setPhase] = useState<LiveWatchPhase>('connecting');
  const [embedUrl, setEmbedUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  const [expanded, setExpanded] = useState(false);
  // Small window hides the log until asked; full screen always shows it beside the frame.
  const [showLog, setShowLog] = useState(false);
  // The embed page's normal close (code 1000/1001) posts `status:'ended'`; this mirror lets the
  // same-origin message end the view even before the parent's `stepEnded` prop catches up.
  const [ended, setEnded] = useState(false);

  const openTicket = useCallback(
    async (readOnly: boolean, nextPhase: LiveWatchPhase): Promise<void> => {
      setError(null);
      try {
        const ticket = await client.issueTicket(props.sessionId, readOnly);
        setEmbedUrl(ticket.embedUrl);
        setPhase(nextPhase);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setPhase(nextPhase);
      }
    },
    [client, props.sessionId],
  );

  const startedRef = useRef(false);
  useEffect(() => {
    // A step that is already over must not mint a ticket for a released session (that request
    // can only 404). `stepEnded` flips this on; `ended` can also arrive before the first ticket.
    if (props.stepEnded === true || ended) return;
    if (startedRef.current) return;
    startedRef.current = true;
    const takeover = props.checkpointKind === 'operator_takeover';
    void openTicket(!takeover, takeover ? 'interactive' : 'readonly');
  }, [openTicket, props.checkpointKind, props.stepEnded, ended]);

  // Issue #26: forward a transient click-location highlight into the same-origin embed page.
  // The embed page validates `event.origin === location.origin` on its side too; here we only
  // post to the exact iframe we own (`contentWindow`), targeted at our own origin.
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const highlightRef = useRef<LiveWatchOverlayProps['pointerHighlight']>(undefined);
  const postHighlight = useCallback((pointer: { nx: number; ny: number; ts: number }): void => {
    const target = iframeRef.current?.contentWindow;
    if (target == null) return;
    target.postMessage(
      { type: 'secondloop-live-view-highlight', nx: pointer.nx, ny: pointer.ny, ts: pointer.ts },
      window.location.origin,
    );
  }, []);
  // Depend only on `ts`: a re-render that carries the same pointer must not restart the fade.
  const highlightTs = props.pointerHighlight?.ts;
  useEffect(() => {
    const pointer = props.pointerHighlight;
    highlightRef.current = pointer;
    if (pointer === undefined) return;
    postHighlight(pointer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightTs, postHighlight]);

  // The embed page posts from the same origin when its socket closes normally (the step
  // ended). Only accept that same-origin `ended` signal when it comes from the exact iframe we
  // own: a null `contentWindow` or a different `event.source` is ignored, never treated as
  // trustworthy. This deliberately does not rely on a permissive "source missing = allow" path.
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return;
      const source = iframeRef.current?.contentWindow;
      if (source == null || event.source !== source) return;
      const data = event.data as { type?: unknown; status?: unknown } | null;
      if (data === null || typeof data !== 'object') return;
      if (data.type !== 'secondloop-live-view') return;
      if (data.status === 'ended') setEnded(true);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // A takeover requested while the AI was mid-action parks only when the gateway reaches the
  // tool boundary; the resulting `operator_takeover` checkpoint is what upgrades this panel.
  // It also covers opening the panel right as a takeover checkpoint lands (readonly → interactive).
  const upgradedRef = useRef(false);
  useEffect(() => {
    // Nothing to upgrade once the step is over.
    if (props.stepEnded === true || ended) return;
    if (props.checkpointKind !== 'operator_takeover') return;
    if (upgradedRef.current) return;
    if (phase !== 'pausing' && phase !== 'readonly') return;
    upgradedRef.current = true;
    void openTicket(false, 'interactive');
  }, [props.checkpointKind, phase, openTicket, props.stepEnded, ended]);

  const startTakeover = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await client.requestTakeover(props.sessionId);
      if (response.status === 'paused' && response.embedUrl !== undefined) {
        setEmbedUrl(response.embedUrl);
        setPhase('interactive');
      } else {
        setPhase('pausing');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [client, props.sessionId]);

  const openLoginOrTakeover = useCallback(() => {
    if (props.checkpointKind === 'browser_login') {
      props.onOpenLogin?.();
      return;
    }
    void startTakeover();
  }, [props.checkpointKind, props.onOpenLogin, startTakeover]);

  const decide = useCallback(
    async (decision: 'continue' | 'stop') => {
      setBusy(true);
      setError(null);
      try {
        const trimmed = hint.trim();
        await client.decideTakeover(props.sessionId, {
          decision,
          ...(props.checkpointId === undefined ? {} : { checkpointId: props.checkpointId }),
          ...(decision === 'continue' && trimmed !== '' ? { hint: trimmed } : {}),
        });
        props.onClose();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setBusy(false);
      }
    },
    [client, hint, props],
  );

  const finished = props.stepEnded === true || ended;
  const pill = finished
    ? { text: '已结束', cls: 'bg-surface-sunken text-text-secondary', dot: 'bg-text-muted' }
    : liveWatchPhasePill(phase);
  const interactive = phase === 'interactive' && !finished;
  const logEntries = filterNoiseLog(props.log ?? []);
  // Cap2 × Cap4: a deterministic browser_login checkpoint is a detected auth wall; failing
  // that, repeated consecutive failures mean the agent is likely stuck behind an overlay.
  const takeover = takeoverBar(props.log ?? [], {
    authWall: props.checkpointKind === 'browser_login',
  });
  const showTakeoverBar = takeover.show && !interactive && !finished;
  const logVisible = expanded || showLog;
  const shell = expanded
    ? 'fixed inset-0 z-[78] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]'
    : 'fixed bottom-4 right-4 z-[70] w-[460px] max-w-[calc(100vw-2rem)]';
  const panel = expanded
    ? 'flex h-[calc(100vh-2rem)] max-h-[880px] w-full max-w-[1100px] flex-col overflow-hidden rounded-2xl border border-border bg-surface modal-shadow'
    : 'flex flex-col overflow-hidden rounded-2xl border border-border bg-surface modal-shadow';

  return (
    <div className={shell} data-live-watch="true" data-live-watch-phase={phase} data-live-watch-ended={finished ? 'true' : undefined}>
      <div className={panel} role="dialog" aria-label={`实时观看：${props.stepLabel}`}>
        {/* Top bar: step name · state capsule · current URL (truncated) · live action · actions */}
        <header className="flex shrink-0 items-center gap-2 border-b border-border bg-surface-sunken/70 px-3 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="flex min-w-0 flex-col">
              <div className="flex min-w-0 items-center gap-1.5">
                <h2
                  className="min-w-0 max-w-[180px] truncate font-title-sm text-title-sm text-text-primary"
                  title={props.stepLabel}
                >
                  {props.stepLabel}
                </h2>
                <span
                  className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-label-sm text-label-sm ${pill.cls}`}
                  data-live-watch-state={finished ? 'ended' : phase}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${pill.dot}`} />
                  {pill.text}
                </span>
              </div>
              <div className="mt-1 flex min-w-0 items-center gap-1.5">
                <Icon name="verified_user" size={12} className="shrink-0 text-text-muted" />
                <span
                  className="min-w-0 flex-1 truncate font-mono-sm text-mono-sm text-text-secondary select-all"
                  title={props.currentUrl ?? ''}
                  data-live-watch-url="true"
                >
                  {displayUrl(props.currentUrl) === '' ? '当前页面地址加载中…' : displayUrl(props.currentUrl)}
                </span>
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {props.actionSummary === undefined ? null : (
              <span
                className="hidden max-w-[160px] items-center truncate rounded-lg bg-accent-soft/50 px-2 py-1 font-label-sm text-label-sm text-accent-ink md:inline-flex"
                title={props.actionSummary}
                data-live-watch-action="true"
              >
                {props.actionSummary}
              </span>
            )}
            <button
              type="button"
              aria-label="实时日志"
              aria-pressed={expanded || showLog}
              data-live-watch-log-toggle="true"
              onClick={() => setShowLog((value) => !value)}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="fact_check" size={16} />
            </button>
            <button
              type="button"
              aria-label={expanded ? '退出全屏' : '放大全屏'}
              onClick={() => setExpanded((value) => !value)}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="fit_screen" size={16} />
            </button>
            <button
              type="button"
              aria-label="关闭观看窗口"
              onClick={props.onClose}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>

        {/* Body: the live frame plus the log; the takeover bar sits above both (Cap2 × Cap4). */}
        <div className="flex min-h-0 flex-1 flex-col bg-surface-sunken/40 p-2">
          {showTakeoverBar ? (
            <div
              role="status"
              data-live-watch-takeover-bar="true"
              className="mb-1.5 flex shrink-0 items-center justify-between gap-2 rounded-lg border border-warning/50 bg-warning-soft px-2.5 py-1.5"
            >
              <span className="flex min-w-0 items-center gap-1.5 font-body-sm text-body-sm text-warning-ink">
                <Icon name="warning" size={14} className="shrink-0" />
                <span className="min-w-0 truncate">{takeover.text}</span>
              </span>
              <button
                type="button"
                disabled={busy}
                data-live-watch-takeover-bar-action="true"
                onClick={openLoginOrTakeover}
                className="flex h-7 shrink-0 items-center gap-1 rounded-lg bg-amber-800 px-2.5 font-label-sm text-label-sm text-white hover:bg-amber-900 disabled:opacity-40 dark:bg-amber-400 dark:text-amber-950 dark:hover:bg-amber-300"
              >
                <Icon name="smart_toy" size={14} />
                {takeover.actionText}
              </button>
            </div>
          ) : null}
          {interactive ? (
            <p
              className="mb-1.5 shrink-0 rounded-lg border border-success/40 bg-success-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm leading-snug text-success-ink"
              data-live-watch-guidance="true"
            >
              你现在可以直接点击、滚动或输入操作此网页，完成后点击下方按钮交回 AI 继续。
            </p>
          ) : null}
          <div
            className={
              expanded
                ? 'flex min-h-0 flex-1 flex-col gap-2 md:flex-row'
                : 'flex flex-col gap-2'
            }
          >
            <div
              className={`relative min-h-0 overflow-hidden rounded-xl border border-border bg-live-view-bg ${
                expanded ? 'flex-1' : 'mx-auto w-full aspect-[16/10]'
              }`}
            >
              {finished ? (
                <div
                  data-live-watch-ended-panel="true"
                  className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-live-view-bg/90 px-6 text-center"
                >
                  <Icon name="check_circle" size={28} className="text-white/70" />
                  <p className="font-body-md text-body-md leading-snug text-white/90">
                    步骤已结束，实时画面已关闭
                  </p>
                  <button
                    type="button"
                    onClick={props.onClose}
                    data-live-watch-ended-close="true"
                    className="h-8 rounded-lg border border-white/30 bg-transparent px-3 font-label-md text-label-md text-white/90 hover:bg-white/10"
                  >
                    关闭
                  </button>
                </div>
              ) : embedUrl === null ? (
                <div className="absolute inset-0 flex items-center justify-center px-4 text-center font-body-sm text-body-sm text-white/80">
                  {error ?? '正在连接实时画面…'}
                </div>
              ) : (
                <iframe
                  key={embedUrl}
                  ref={iframeRef}
                  onLoad={() => {
                    const pointer = highlightRef.current;
                    // Issue #26 P2-5: re-posting on (re)load must re-check the freshness window,
                    // so a stale pointer captured just before the iframe reloaded is not replayed.
                    if (
                      pointer !== undefined &&
                      Date.now() - pointer.ts < POINTER_HIGHLIGHT_FRESHNESS_MS
                    ) {
                      postHighlight(pointer);
                    }
                  }}
                  title={`实时观看：${props.stepLabel}`}
                  src={embedUrl}
                  className="h-full w-full border-0"
                  allow="clipboard-write"
                  data-live-watch-frame="true"
                />
              )}
            </div>
            {logVisible ? (
              <aside
                data-live-watch-log="true"
                className={
                  expanded
                    ? 'flex min-h-0 w-full shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-surface md:w-[340px]'
                    : 'flex max-h-[200px] flex-col overflow-hidden rounded-xl border border-border bg-surface'
                }
              >
                <div className="flex shrink-0 items-center gap-1 border-b border-border bg-surface-sunken/60 px-2.5 py-1.5 font-label-sm text-label-sm text-text-secondary">
                  <Icon name="fact_check" size={13} className="shrink-0" />
                  实时执行日志
                  <span className="ml-auto text-text-muted">{logEntries.length} 条</span>
                </div>
                {logEntries.length === 0 ? (
                  <p className="px-3 py-3 font-body-sm text-body-sm text-text-muted">
                    暂无动作记录，稍候…
                  </p>
                ) : (
                  <ul className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
                    {logEntries.map((entry, index) => {
                      const failed = entry.status === 'fail';
                      const detail =
                        entry.detailZh === undefined
                          ? undefined
                          : failed
                            ? describeRunError(entry.detailZh)
                            : entry.detailZh;
                      return (
                        <li
                          key={`${String(entry.ts)}-${String(index)}`}
                          data-live-watch-log-entry={entry.status}
                          className="mb-1 rounded-lg px-2 py-1.5 last:mb-0 hover:bg-surface-sunken/40"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="shrink-0 rounded bg-surface-sunken px-1 py-0.5 font-label-sm text-label-sm text-text-secondary">
                              {entry.phase}
                            </span>
                            <span
                              className={`shrink-0 font-label-sm text-label-sm ${
                                failed ? 'text-danger' : 'text-success'
                              }`}
                            >
                              {failed ? '失败' : '成功'}
                            </span>
                          </div>
                          <p className="mt-0.5 break-words font-body-sm text-body-sm text-text-primary">
                            {entry.summaryZh}
                          </p>
                          {detail === undefined || detail === '' ? null : (
                            <p
                              className={`mt-0.5 break-words font-body-sm text-body-sm ${
                                failed ? 'text-danger' : 'text-text-secondary'
                              }`}
                              data-live-watch-log-detail="true"
                            >
                              {detail}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </aside>
            ) : null}
          </div>
        </div>

        {error !== null && embedUrl !== null && !finished ? (
          <p className="mx-2 mb-1 rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
            {error}
          </p>
        ) : null}

        {/* Footer: read-only → 暂停并接管; interactive → hint + 交回 / 停止 */}
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface px-3 py-2">
          {finished ? (
            <>
              <span className="flex min-w-0 items-center gap-1 font-label-sm text-label-sm text-text-muted">
                <Icon name="check_circle" size={13} className="shrink-0" />
                <span className="truncate">步骤已结束</span>
              </span>
              <button
                type="button"
                onClick={props.onClose}
                data-live-watch-ended-footer-close="true"
                className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
              >
                关闭
              </button>
            </>
          ) : interactive ? (
            <>
              <input
                value={hint}
                onChange={(event) => setHint(event.target.value)}
                placeholder="可选：给 AI 留一句提示，如「已点进作品列表，直接抓前 20 条」"
                aria-label="交回 AI 时附带的提示"
                className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none"
                data-live-watch-hint-input="true"
              />
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void decide('stop')}
                  className="h-8 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
                >
                  停止运行
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void decide('continue')}
                  className="flex h-8 items-center gap-1 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  <Icon name="play_arrow" size={15} />
                  交回 AI 继续
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="flex min-w-0 items-center gap-1 font-label-sm text-label-sm text-text-muted">
                <Icon name="verified_user" size={13} className="shrink-0" />
                <span className="truncate">只读观看，不会干扰 AI 操作；关闭窗口不影响后台运行</span>
              </span>
              <button
                type="button"
                disabled={busy || phase === 'connecting'}
                onClick={openLoginOrTakeover}
                className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
                data-live-watch-takeover="true"
              >
                <Icon name="smart_toy" size={15} />
                {phase === 'pausing' ? '正在暂停…' : '暂停并接管'}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
