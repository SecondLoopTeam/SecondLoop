import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import {
  issueBrowserLiveViewTicket,
  requestBrowserTakeover,
  submitOperatorTakeoverDecision,
  type BrowserLoginSession,
  type BrowserTakeoverResponse,
} from '../api.js';
import { displayUrl, liveWatchPhasePill, type LiveWatchPhase } from './live-watch-helpers.js';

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
  /** Live checkpoint kind for this session, so a parked operator_takeover flips to interactive. */
  checkpointKind?: string;
  checkpointId?: string;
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
    if (startedRef.current) return;
    startedRef.current = true;
    const takeover = props.checkpointKind === 'operator_takeover';
    void openTicket(!takeover, takeover ? 'interactive' : 'readonly');
  }, [openTicket, props.checkpointKind]);

  // A takeover requested while the AI was mid-action parks only when the gateway reaches the
  // tool boundary; the resulting `operator_takeover` checkpoint is what upgrades this panel.
  // It also covers opening the panel right as a takeover checkpoint lands (readonly → interactive).
  const upgradedRef = useRef(false);
  useEffect(() => {
    if (props.checkpointKind !== 'operator_takeover') return;
    if (upgradedRef.current) return;
    if (phase !== 'pausing' && phase !== 'readonly') return;
    upgradedRef.current = true;
    void openTicket(false, 'interactive');
  }, [props.checkpointKind, phase, openTicket]);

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

  const pill = liveWatchPhasePill(phase);
  const interactive = phase === 'interactive';
  const shell = expanded
    ? 'fixed inset-0 z-[78] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]'
    : 'fixed bottom-4 right-4 z-[70] w-[460px] max-w-[calc(100vw-2rem)]';
  const panel = expanded
    ? 'flex w-full max-w-[1100px] flex-col overflow-hidden rounded-2xl border border-border bg-surface modal-shadow'
    : 'flex flex-col overflow-hidden rounded-2xl border border-border bg-surface modal-shadow';

  return (
    <div className={shell} data-live-watch="true" data-live-watch-phase={phase}>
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
                  data-live-watch-state={phase}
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

        {/* Body: the live frame plus, when interactive, the takeover guidance */}
        <div className="flex min-h-0 flex-col bg-surface-sunken/40 p-2">
          {interactive ? (
            <p
              className="mb-1.5 shrink-0 rounded-lg border border-success/40 bg-success-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm leading-snug text-success-ink"
              data-live-watch-guidance="true"
            >
              你现在可以直接点击、滚动或输入操作此网页，完成后点击下方按钮交回 AI 继续。
            </p>
          ) : null}
          <div
            className={`relative mx-auto w-full overflow-hidden rounded-xl border border-border bg-live-view-bg ${
              expanded ? 'aspect-[16/10] max-h-[calc(100vh-260px)]' : 'aspect-[16/10]'
            }`}
          >
            {embedUrl === null ? (
              <div className="absolute inset-0 flex items-center justify-center px-4 text-center font-body-sm text-body-sm text-white/80">
                {error ?? '正在连接实时画面…'}
              </div>
            ) : (
              <iframe
                key={embedUrl}
                title={`实时观看：${props.stepLabel}`}
                src={embedUrl}
                className="h-full w-full border-0"
                allow="clipboard-write"
                data-live-watch-frame="true"
              />
            )}
          </div>
        </div>

        {error !== null && embedUrl !== null ? (
          <p className="mx-2 mb-1 rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
            {error}
          </p>
        ) : null}

        {/* Footer: read-only → 暂停并接管; interactive → hint + 交回 / 停止 */}
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface px-3 py-2">
          {interactive ? (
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
                onClick={() => void startTakeover()}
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
