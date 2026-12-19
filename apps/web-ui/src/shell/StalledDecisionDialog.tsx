import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import {
  issueBrowserLiveViewTicket,
  submitStalledDecision,
  type BrowserLoginSession,
} from '../api.js';
import { stalledDeadlineText, stalledDecisionTitle } from './live-watch-helpers.js';

/**
 * The 2A stall decision window (Issue #23 WP2).
 *
 * When a step is parked on a `checkpoint_waiting(kind=stalled)` the operator gets a clear
 * Chinese decision window with the current live frame (for a browser step), the stall reason
 * and the recent actions, plus exactly three choices:
 *
 * - 人工接管 → hand the interactive page to the operator;
 * - 给一句提示继续 → inject a one-line hint and resume in place;
 * - 停止运行 → end the step cleanly, keeping its execution record.
 *
 * The unattended 10-minute timeout is the backend's job; the dialog only shows its deadline.
 * The server call sits behind an injectable `client` so the three paths can be tested without
 * a running step.
 */
export interface StalledDecisionClient {
  decide(
    runId: string,
    nodeId: string,
    request: { decision: 'continue' | 'takeover' | 'stop'; attempt: number; hint?: string },
  ): Promise<{ ok?: boolean }>;
  issueTicket(sessionId: string, readOnly: boolean): Promise<BrowserLoginSession>;
}

export const defaultStalledDecisionClient: StalledDecisionClient = {
  decide: (runId, nodeId, request) => submitStalledDecision(runId, nodeId, request),
  issueTicket: (sessionId, readOnly) => issueBrowserLiveViewTicket(sessionId, { readOnly }),
};

export interface StalledDecisionDialogProps {
  runId: string;
  nodeId: string;
  attempt: number;
  stepLabel: string;
  stallReason: string;
  recentActions: string[];
  currentUrl?: string;
  browserSessionId?: string;
  deadlineAtMs?: number;
  client?: StalledDecisionClient;
  /** 人工接管: the shell opens the interactive Live Watch for this session. */
  onTakeover(): void;
  /** Called after continue/stop resolves so the shell refreshes the run and closes. */
  onResolved(): void;
  onDismiss(): void;
}

type Mode = 'decide' | 'hint';

export function StalledDecisionDialog(props: StalledDecisionDialogProps) {
  const client = props.client ?? defaultStalledDecisionClient;
  const [mode, setMode] = useState<Mode>('decide');
  const [hint, setHint] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [embedUrl, setEmbedUrl] = useState<string | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Best-effort live preview for a browser step; a failure just leaves the placeholder.
  useEffect(() => {
    if (props.browserSessionId === undefined) return;
    let active = true;
    client
      .issueTicket(props.browserSessionId, true)
      .then((ticket) => {
        if (active) setEmbedUrl(ticket.embedUrl);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [client, props.browserSessionId]);

  const decide = useCallback(
    async (decision: 'continue' | 'takeover' | 'stop') => {
      setBusy(true);
      setError(null);
      try {
        const trimmed = hint.trim();
        await client.decide(props.runId, props.nodeId, {
          decision,
          attempt: props.attempt,
          ...(decision === 'continue' && trimmed !== '' ? { hint: trimmed } : {}),
        });
        if (decision === 'takeover') {
          props.onTakeover();
        } else {
          props.onResolved();
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setBusy(false);
      }
    },
    [client, hint, props],
  );

  const deadline = stalledDeadlineText(props.deadlineAtMs, now);
  const title = stalledDecisionTitle(props.stallReason);

  return (
    <div className="fixed inset-0 z-[76] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="flex max-h-[calc(100vh-2rem)] w-full max-w-[680px] flex-col overflow-hidden rounded-2xl border border-border bg-surface modal-shadow"
        data-stalled-dialog="true"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border bg-danger-soft/40 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-danger-soft text-danger-ink">
              <Icon name="warning" size={18} />
            </div>
            <div className="min-w-0">
              <h2 className="font-title-md text-title-md text-text-primary">{title}</h2>
              <p className="mt-0.5 truncate font-label-sm text-label-sm text-text-secondary" title={props.stepLabel}>
                步骤：{props.stepLabel}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onDismiss}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-4">
          <p className="rounded-lg border border-warning/40 bg-warning-soft/50 px-3 py-2 font-body-sm text-body-sm leading-relaxed text-warning-ink">
            {props.stallReason}
          </p>

          <div className="rounded-lg border border-border bg-surface-sunken/50 px-3 py-2">
            <p className="font-label-md text-label-md text-text-primary">最近的动作</p>
            {props.recentActions.length === 0 ? (
              <p className="mt-1 font-body-sm text-body-sm text-text-muted">暂无动作记录</p>
            ) : (
              <ol className="mt-1 space-y-0.5">
                {props.recentActions.map((action, index) => (
                  <li key={`${String(index)}-${action}`} className="truncate font-body-sm text-body-sm text-text-secondary">
                    <span className="text-text-muted">{index + 1}.</span> {action}
                  </li>
                ))}
              </ol>
            )}
          </div>

          {props.browserSessionId === undefined ? null : (
            <div className="relative mx-auto aspect-[16/10] w-full max-w-[520px] overflow-hidden rounded-lg border border-border bg-live-view-bg">
              {embedUrl === null ? (
                <div className="absolute inset-0 flex items-center justify-center px-4 text-center font-body-sm text-body-sm text-white/70">
                  {props.currentUrl ?? '正在加载当前画面…'}
                </div>
              ) : (
                <iframe
                  title="当前实时画面"
                  src={embedUrl}
                  className="h-full w-full border-0"
                  allow="clipboard-write"
                  data-stalled-frame="true"
                />
              )}
            </div>
          )}

          <p className="font-label-sm text-label-sm text-text-muted" data-stalled-deadline="true">
            {deadline.text}
          </p>

          {mode === 'hint' ? (
            <textarea
              rows={2}
              value={hint}
              onChange={(event) => setHint(event.target.value)}
              aria-label="给 AI 的一句提示"
              placeholder="例如：先关掉右上角登录弹窗再往下滚动"
              data-stalled-hint-input="true"
              className="w-full resize-none rounded-lg border border-border bg-surface px-3 py-2 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none"
            />
          ) : null}

          {error === null ? null : (
            <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">{error}</p>
          )}
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-surface px-4 py-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void decide('stop')}
            className="h-9 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
            data-stalled-action="stop"
          >
            停止运行
          </button>
          {mode === 'hint' ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void decide('continue')}
              className="flex h-9 items-center gap-1 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
              data-stalled-action="continue"
            >
              <Icon name="send" size={15} />
              带着提示继续
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setMode('hint')}
              className="h-9 rounded-lg border border-accent/50 bg-accent-soft/40 px-3.5 font-label-md text-label-md text-accent-ink hover:bg-accent-soft disabled:opacity-40"
              data-stalled-action="hint"
            >
              给一句提示继续
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void decide('takeover')}
            className="flex h-9 items-center gap-1 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            data-stalled-action="takeover"
          >
            <Icon name="smart_toy" size={15} />
            人工接管
          </button>
        </footer>
      </div>
    </div>
  );
}
