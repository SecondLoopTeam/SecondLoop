import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBrowserInstallSnapshot, DesktopBrowserStatus, DesktopPrefs } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import {
  cancelDesktopBrowserInstall,
  detectDesktopBrowser,
  getDesktopBrowserStatus,
  startDesktopBrowserInstall,
  subscribeDesktopBrowserInstall,
} from '../api.js';
import { getDesktopBridge, isDesktopRuntime } from './bridge.js';

export interface DesktopOnboardingScreenProps {
  onDone?(): void;
  /**
   * Only called by 「取消 / 稍后再试」 after a previously persisted trust acceptance was read
   * successfully — never as a way to skip the first-run safety confirmation (P0-1).
   */
  onSkip?(): void;
}

type OnboardingPhase = 'loading' | 'downloading' | 'failed' | 'trust' | 'done';

function formatMegabytes(bytes: number): string {
  const mb = Math.max(0, bytes) / 1_048_576;
  if (mb >= 100) return `${Math.round(mb).toString()} MB`;
  return `${mb.toFixed(1)} MB`;
}

function formatSpeed(bytesPerSec: number): string {
  return `${(Math.max(0, bytesPerSec) / 1_048_576).toFixed(1)} MB/s`;
}

function progressFraction(snapshot: DesktopBrowserInstallSnapshot | null): number {
  if (snapshot === null) return 0;
  const progress = snapshot.progress;
  if (progress === null) return 0;
  if (
    typeof progress.fraction === 'number' &&
    Number.isFinite(progress.fraction) &&
    progress.fraction >= 0
  ) {
    return Math.min(1, Math.max(0, progress.fraction));
  }
  const totalBytes = progress.totalBytes ?? 0;
  if (totalBytes > 0) {
    return Math.min(1, Math.max(0, progress.receivedBytes / totalBytes));
  }
  return 0;
}

function logTimeLabel(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function StepDot(props: { index: number; label: string; state: 'done' | 'active' | 'pending' }) {
  const { index, label, state } = props;
  return (
    <div
      className="flex min-w-0 flex-1 flex-col items-center gap-1.5 text-center"
      data-onboarding-progress-step={index}
      data-onboarding-progress-state={state}
    >
      <span
        className={`flex h-5 w-5 items-center justify-center rounded-full font-mono-sm text-[10px] font-semibold ${
          state === 'done'
            ? 'bg-success-soft text-success-ink'
            : state === 'active'
              ? 'bg-accent-solid text-white'
              : 'border border-border bg-surface-sunken text-text-muted'
        }`}
      >
        {state === 'done' ? <Icon name="check" size={12} /> : String(index)}
      </span>
      <span
        className={`max-w-full truncate font-label-sm text-label-sm ${
          state === 'pending' ? 'text-text-muted' : 'text-text-primary'
        }`}
      >
        {label}
      </span>
    </div>
  );
}

/**
 * Desktop-only first-run onboarding (Issue #184).
 *
 * Runs three visible steps: local environment check → browser detection / on-demand isolated
 * component download with live SSE progress → local-script trust confirmation (default
 * unchecked). Ordinary web browsers never render it because App only mounts it when the
 * desktop preload bridge exists.
 */
export function DesktopOnboardingScreen(props: DesktopOnboardingScreenProps) {
  const [phase, setPhase] = useState<OnboardingPhase>('loading');
  const [prefs, setPrefs] = useState<DesktopPrefs | null>(null);
  const [browserStatus, setBrowserStatus] = useState<DesktopBrowserStatus | null>(null);
  const [install, setInstall] = useState<DesktopBrowserInstallSnapshot | null>(null);
  const [downloadComplete, setDownloadComplete] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(true);
  const [trusted, setTrusted] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [savingTrustError, setSavingTrustError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState<string | null>(null);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [prefsReadFailed, setPrefsReadFailed] = useState(false);
  const [trustNotice, setTrustNotice] = useState<string | null>(null);
  const [installStreamError, setInstallStreamError] = useState<string | null>(null);
  const [bypassed, setBypassed] = useState(false);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const prefsRef = useRef<DesktopPrefs | null>(null);
  const prefsLoadedRef = useRef(false);
  const lifecycleRef = useRef(0);
  const detectSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const onDoneRef = useRef(props.onDone);
  const onSkipRef = useRef(props.onSkip);
  onDoneRef.current = props.onDone;
  onSkipRef.current = props.onSkip;
  prefsRef.current = prefs;
  prefsLoadedRef.current = prefsLoaded;

  const closeSubscription = useCallback(() => {
    const unsubscribe = unsubscribeRef.current;
    unsubscribeRef.current = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // Ignore: closing an SSE stream is best-effort.
      }
    }
  }, []);

  const subscribeInstall = useCallback(
    (generation: number) => {
      closeSubscription();
      if (typeof subscribeDesktopBrowserInstall !== 'function') return;
      const isCurrent = (): boolean =>
        !unmountedRef.current && generation === lifecycleRef.current;
      unsubscribeRef.current = subscribeDesktopBrowserInstall({
        onSnapshot(snapshot) {
          if (!isCurrent()) return;
          setInstall(snapshot);
          setInstallStreamError(null);
          const status = snapshot.progress?.status;
          if (status === 'failed') {
            const resumable = snapshot.resumable === true;
            const base = snapshot.errorMessage?.trim() ?? '';
            setPhase('failed');
            setErrorText(
              base !== ''
                ? resumable
                  ? base
                  : base.includes('已保留')
                    ? '独立浏览器组件下载中断，未完成的安装文件已清理，可稍后重新下载。'
                    : `${base.replace(/[。.]$/u, '')}，未完成的安装文件已清理，可稍后重新下载。`
                : resumable
                  ? '独立浏览器组件下载中断，已下载的部分已保留，可稍后继续。'
                  : '独立浏览器组件下载中断，未完成的安装文件已清理，可稍后重新下载。',
            );
            return;
          }
          if (status === 'cancelled') {
            const resumable = snapshot.resumable === true;
            setPhase('failed');
            setErrorText(
              resumable
                ? '下载已取消，已下载的部分已保留，可稍后继续。'
                : '下载已取消，未完成的安装文件已清理，可稍后重新下载。',
            );
            return;
          }
          if (status === 'completed') {
            setDownloadComplete(true);
            setErrorText(null);
            if (prefsRef.current?.trustedLocalScriptsAccepted === true) {
              setPhase('done');
              onDoneRef.current?.();
            } else {
              setPhase('trust');
            }
          }
        },
        onError(message) {
          if (!isCurrent()) return;
          setInstallStreamError(message || '实时进度连接中断，请稍后重试。');
        },
      });
    },
    [closeSubscription],
  );

  const beginDownload = useCallback(async () => {
    const generation = lifecycleRef.current + 1;
    lifecycleRef.current = generation;
    closeSubscription();
    setPhase('downloading');
    setErrorText(null);
    setInstallStreamError(null);
    setTrustNotice(null);
    try {
      if (typeof startDesktopBrowserInstall === 'function') {
        const started = await startDesktopBrowserInstall();
        if (unmountedRef.current || generation !== lifecycleRef.current) {
          return;
        }
        if (started?.install !== undefined && started.install !== null) {
          setInstall(started.install);
        }
      }
    } catch {
      if (unmountedRef.current || generation !== lifecycleRef.current) return;
      setPhase('failed');
      setErrorText('无法开始下载独立浏览器组件，请检查网络后重试，或先安装 Chrome / Edge。');
      return;
    }
    if (unmountedRef.current || generation !== lifecycleRef.current) return;
    subscribeInstall(generation);
  }, [closeSubscription, subscribeInstall]);

  useEffect(() => {
    unmountedRef.current = false;
    if (!isDesktopRuntime()) return;
    const generation = lifecycleRef.current + 1;
    lifecycleRef.current = generation;
    let cancelled = false;
    const bridge = getDesktopBridge();
    if (bridge === null) return;
    const isStale = (): boolean =>
      cancelled || unmountedRef.current || generation !== lifecycleRef.current;
    void (async () => {
      let loadedPrefs: DesktopPrefs | null = null;
      try {
        loadedPrefs = await bridge.getPrefs();
      } catch {
        if (isStale()) return;
        prefsRef.current = null;
        prefsLoadedRef.current = false;
        setPrefsLoaded(false);
        setPrefsReadFailed(true);
        setTrustNotice('读取本机偏好设置失败，请先阅读并确认本地运行安全说明后继续。');
        setPhase('trust');
        return;
      }
      if (isStale()) return;
      setPrefs(loadedPrefs);
      prefsRef.current = loadedPrefs;
      prefsLoadedRef.current = true;
      setPrefsLoaded(true);
      setPrefsReadFailed(false);
      let loadedStatus: DesktopBrowserStatus | null = null;
      try {
        loadedStatus =
          typeof getDesktopBrowserStatus === 'function'
            ? await getDesktopBrowserStatus()
            : null;
      } catch {
        if (isStale()) return;
        setPhase('failed');
        setErrorText('读取本机浏览器状态失败，请稍后重试。');
        return;
      }
      if (isStale()) return;
      if (loadedStatus !== null) setBrowserStatus(loadedStatus);
      if (loadedPrefs.trustedLocalScriptsAccepted === true && loadedStatus?.available === true) {
        setPhase('done');
        onDoneRef.current?.();
        return;
      }
      if (loadedStatus?.available === true) {
        setDownloadComplete(true);
        setPhase('trust');
        return;
      }
      if (loadedStatus?.install !== undefined && loadedStatus.install !== null) {
        setInstall(loadedStatus.install);
      }
      if (loadedStatus?.install?.active === true) {
        setPhase('downloading');
        subscribeInstall(generation);
        return;
      }
      await beginDownload();
    })();
    return () => {
      cancelled = true;
      unmountedRef.current = true;
      lifecycleRef.current += 1;
      detectSeqRef.current += 1;
      closeSubscription();
    };
  }, [beginDownload, closeSubscription, subscribeInstall]);

  const retryDownload = useCallback(() => {
    void beginDownload();
  }, [beginDownload]);

  const copyDiagnostics = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (bridge === null) return;
    setCopyFailed(false);
    try {
      const result = await bridge.copyDiagnostics();
      setCopied(result.ok !== false);
      setCopyFailed(result.ok === false);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
  }, []);

  const redetect = useCallback(async () => {
    const generation = lifecycleRef.current;
    const requestSeq = detectSeqRef.current + 1;
    detectSeqRef.current = requestSeq;
    setDetecting(true);
    setDetectError(null);
    try {
      let next: DesktopBrowserStatus | null = null;
      if (typeof detectDesktopBrowser === 'function') {
        next = await detectDesktopBrowser();
      } else if (typeof getDesktopBrowserStatus === 'function') {
        next = await getDesktopBrowserStatus();
      }
      if (
        unmountedRef.current ||
        generation !== lifecycleRef.current ||
        requestSeq !== detectSeqRef.current
      ) {
        return;
      }
      if (next !== null) {
        setBrowserStatus(next);
        if (next.available) {
          closeSubscription();
          setDownloadComplete(true);
          setErrorText(null);
          if (prefsRef.current?.trustedLocalScriptsAccepted === true) {
            setPhase('done');
            onDoneRef.current?.();
          } else {
            setPhase('trust');
          }
          return;
        }
      }
      setDetectError('仍未检测到本机 Chrome / Edge，安装完成后可再次检测。');
    } catch {
      if (
        unmountedRef.current ||
        generation !== lifecycleRef.current ||
        requestSeq !== detectSeqRef.current
      ) {
        return;
      }
      setDetectError('重新检测失败，请稍后重试。');
    } finally {
      if (
        !unmountedRef.current &&
        generation === lifecycleRef.current &&
        requestSeq === detectSeqRef.current
      ) {
        setDetecting(false);
      }
    }
  }, [closeSubscription]);

  /**
   * P0-1: cancelling the download/loading view must never skip the first-run safety
   * confirmation. Only an already-persisted acceptance (successfully read from the bridge)
   * may leave via `onSkip`; every other path lands on the blocking trust card.
   */
  const skip = useCallback(() => {
    const trustedAndLoaded =
      prefsLoadedRef.current === true &&
      prefsRef.current?.trustedLocalScriptsAccepted === true;
    lifecycleRef.current += 1;
    detectSeqRef.current += 1;
    closeSubscription();
    if (typeof cancelDesktopBrowserInstall === 'function') {
      void cancelDesktopBrowserInstall().catch(() => undefined);
    }
    if (trustedAndLoaded) {
      setBypassed(true);
      setPhase('done');
      onSkipRef.current?.();
      return;
    }
    setTrusted(false);
    setTrustNotice(
      prefsLoadedRef.current
        ? '请先阅读并勾选确认本地运行安全说明，再进入工作台。'
        : '尚未读取到本机偏好设置，请先阅读并勾选确认本地运行安全说明。',
    );
    setSavingTrustError(null);
    setPhase('trust');
  }, [closeSubscription]);

  const acceptTrust = useCallback(async () => {
    if (!trusted || accepting) return;
    const generation = lifecycleRef.current;
    setAccepting(true);
    setSavingTrustError(null);
    const bridge = getDesktopBridge();
    try {
      if (bridge === null) throw new Error('missing desktop bridge');
      await bridge.updatePrefs({ trustedLocalScriptsAccepted: true });
      if (unmountedRef.current || generation !== lifecycleRef.current) return;
      prefsRef.current = { ...(prefsRef.current ?? {}), trustedLocalScriptsAccepted: true } as DesktopPrefs;
      prefsLoadedRef.current = true;
      setPrefsLoaded(true);
      setPrefsReadFailed(false);
      setTrustNotice(null);
      setAccepting(false);
      setPhase('done');
      onDoneRef.current?.();
    } catch {
      if (unmountedRef.current || generation !== lifecycleRef.current) return;
      setAccepting(false);
      setSavingTrustError('保存安全确认失败，请稍后重试。');
    }
  }, [accepting, trusted]);

  if (!isDesktopRuntime() || bypassed || phase === 'done') return null;

  const progress = progressFraction(install);
  const percent = Math.round(progress * 100);
  const receivedBytes = install?.progress?.receivedBytes ?? 0;
  const totalBytes = install?.progress?.totalBytes ?? 0;
  const speed = install?.speedBytesPerSec ?? null;
  const eta = install?.etaSeconds ?? null;
  const logs = install?.logs ?? [];
  const failedResumable = install?.resumable === true;
  const step1State: 'done' | 'active' | 'pending' = 'done';
  const step2State: 'done' | 'active' | 'pending' =
    phase === 'trust' || downloadComplete ? 'done' : 'active';
  const step3State: 'done' | 'active' | 'pending' = phase === 'trust' ? 'active' : 'pending';

  return (
    <div
      data-desktop-onboarding="true"
      data-onboarding-view={phase}
      className="sl-onboarding-root dot-grid-canvas fixed inset-0 z-[100] flex min-h-full w-full items-center justify-center overflow-y-auto bg-canvas-bg px-4 pb-5 pt-8 text-text-primary antialiased selection:bg-accent-soft selection:text-accent-ink"
    >
      <div
        data-desktop-titlebar-drag-region="true"
        aria-hidden="true"
        className="sl-titlebar-drag-strip"
      />
      <div
        data-desktop-onboarding-card="true"
        className="w-full max-w-[540px] overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        {/* macOS traffic-light safe area: pt-8 on the root (56px under the macOS inset title bar) leaves the traffic lights and drag strip clear of this header. */}
        <header className="border-b border-border/60 px-6 py-4" data-desktop-traffic-light-safe-area="true">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-solid text-white">
              <Icon name="auto_awesome" size={20} />
            </div>
            <div className="min-w-0">
              <h1 className="font-headline-sm text-headline-sm text-text-primary">
                正在准备 SecondLoop 桌面工作台
              </h1>
              <p className="mt-0.5 font-body-sm text-body-sm text-text-secondary">
                首次启动会自动完成本地环境检查，无需任何命令行配置
              </p>
            </div>
          </div>
        </header>

        <div className="border-b border-border/60 bg-surface-sunken/40 px-6 py-3.5">
          <div className="flex items-start gap-2">
            <StepDot index={1} label="本地环境准备" state={step1State} />
            <StepDot index={2} label="浏览器检测与组件准备" state={step2State} />
            <StepDot index={3} label="启动工作台" state={step3State} />
          </div>
        </div>

        {phase === 'loading' ? (
          <div className="flex flex-col gap-4 p-6" data-onboarding-loading="true">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-ink">
                <Icon name="progress_activity" size={20} className="animate-spin" />
              </div>
              <div className="min-w-0">
                <h2 className="font-title-sm text-title-sm text-text-primary">
                  正在检查本机环境与浏览器引擎
                </h2>
                <p className="mt-0.5 font-body-sm text-body-sm text-text-secondary">
                  请稍候，完成后会提示您确认本地运行安全说明
                </p>
              </div>
            </div>
            <div className="flex items-center justify-center">
              <button
                type="button"
                data-onboarding-skip="true"
                onClick={skip}
                className="rounded-lg px-3 py-1.5 font-body-sm text-body-sm text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-secondary"
              >
                取消 / 稍后再试
              </button>
            </div>
          </div>
        ) : phase === 'trust' ? (
          <div className="flex flex-col gap-4 p-6" data-onboarding-trust-card="true">
            <div className="rounded-xl border border-border bg-surface-sunken/50 p-4">
              <div className="mb-2 flex items-center gap-2 text-accent-ink">
                <Icon name="verified_user" size={18} />
                <h2 className="font-title-sm text-title-sm">本地运行安全说明</h2>
              </div>
              <p className="font-body-sm text-body-sm leading-relaxed text-text-primary">
                工作流脚本将在本机直接运行，请仅运行您创建或信任的工作流与技能。
              </p>
            </div>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-surface px-3.5 py-3">
              <input
                type="checkbox"
                data-onboarding-trust-checkbox="true"
                checked={trusted}
                onChange={(event) => setTrusted(event.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent-solid"
              />
              <span className="font-body-sm text-body-sm text-text-primary">
                我已了解，仅运行可信工作流与技能
              </span>
            </label>

            {trustNotice === null && !prefsReadFailed ? null : (
              <p
                role="status"
                data-onboarding-trust-notice="true"
                className="rounded-lg border border-step-fail-border bg-step-fail-bg px-3 py-2 font-body-sm text-body-sm text-danger-ink"
              >
                {trustNotice ??
                  '读取本机偏好设置失败，请先阅读并确认本地运行安全说明后继续。'}
              </p>
            )}

            {savingTrustError === null ? null : (
              <p
                role="status"
                className="rounded-lg border border-step-fail-border bg-step-fail-bg px-3 py-2 font-body-sm text-body-sm text-danger-ink"
              >
                {savingTrustError}
              </p>
            )}

            <button
              type="button"
              data-onboarding-start="true"
              disabled={!trusted || accepting}
              onClick={() => void acceptTrust()}
              className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name="arrow_forward" size={17} />
              知道了，开始使用
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-4 p-6">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-ink">
                <Icon name="download" size={20} />
              </div>
              <div className="min-w-0">
                <h2 className="font-title-sm text-title-sm text-text-primary">
                  {phase === 'failed'
                    ? '独立浏览器组件下载未完成'
                    : '未检测到本机 Chrome / Edge，正在准备独立浏览器组件'}
                </h2>
                <p className="mt-0.5 font-body-sm text-body-sm text-text-secondary">
                  正在为桌面端下载独立隔离的浏览器组件（不修改系统设置，也不读取日常浏览器数据）
                </p>
              </div>
            </div>

            <div className="rounded-xl border border-border bg-surface-sunken/50 p-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="font-label-md text-label-md text-text-primary">
                  {phase === 'failed'
                    ? failedResumable
                      ? '已保留进度'
                      : '下载未完成'
                    : '正在下载浏览器组件'}
                </span>
                <span
                  data-onboarding-progress-percent="true"
                  className="font-mono-sm text-mono-sm tabular-nums text-accent-ink"
                >
                  {percent}%
                </span>
              </div>
              <div
                className="h-2 w-full overflow-hidden rounded-full bg-surface-sunken"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
              >
                <div
                  className="h-full rounded-full bg-accent-solid transition-[width]"
                  style={{ width: `${String(percent)}%` }}
                />
              </div>
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 font-mono-sm text-mono-sm text-text-secondary">
                <span data-onboarding-metrics-bytes="true">
                  {totalBytes > 0
                    ? `${formatMegabytes(receivedBytes)} / ${formatMegabytes(totalBytes)}`
                    : `${formatMegabytes(receivedBytes)}`}
                  {speed !== null ? ` · ${formatSpeed(speed)}` : ''}
                  {eta !== null ? ` · 预计剩余 ${String(Math.max(0, Math.round(eta)))} 秒` : ''}
                </span>
                <span className="inline-flex items-center gap-1 text-text-muted">
                  <Icon name="bolt" size={13} />
                  {phase === 'failed' && !failedResumable
                    ? '已自动启用国内高速镜像 · 不支持断点续传'
                    : '已自动启用国内高速镜像 · 支持断点续传'}
                </span>
              </div>
            </div>

            {phase === 'failed' ? (
              <div
                role="status"
                data-onboarding-error="true"
                className="flex items-start gap-2 rounded-lg border border-step-fail-border bg-step-fail-bg px-3 py-2.5 font-body-sm text-body-sm text-danger-ink"
              >
                <Icon name="warning" size={16} className="mt-0.5 shrink-0" />
                <span className="min-w-0">
                  {errorText ??
                    (failedResumable
                      ? '网络连接中断，独立浏览器组件未能下载完成（已下载部分已保留）。'
                      : '网络连接中断，独立浏览器组件未能下载完成（未完成的安装文件已清理）。')}
                </span>
              </div>
            ) : null}

            {installStreamError === null ? null : (
              <p
                role="status"
                data-onboarding-stream-error="true"
                className="rounded-lg border border-step-fail-border bg-step-fail-bg px-3 py-2 font-body-sm text-body-sm text-danger-ink"
              >
                {installStreamError}
              </p>
            )}

            <div className="rounded-lg border border-border bg-surface">
              <button
                type="button"
                data-onboarding-log-toggle="true"
                onClick={() => setLogsOpen((open) => !open)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 font-label-sm text-label-sm text-text-secondary hover:text-text-primary"
              >
                <span>{logsOpen ? '收起运行记录' : '查看运行记录'}</span>
                <Icon name={logsOpen ? 'expand_more' : 'chevron_right'} size={17} />
              </button>
              {logsOpen ? (
                <div
                  data-onboarding-logs="true"
                  className="max-h-36 overflow-y-auto border-t border-border px-3 py-2 font-mono-sm text-mono-sm leading-relaxed text-text-secondary"
                >
                  {logs.length === 0 ? (
                    <p className="text-text-muted">正在读取运行记录…</p>
                  ) : (
                    logs.map((entry, index) => (
                      <p key={`${entry.ts}-${String(index)}`} className="break-words">
                        [{logTimeLabel(entry.ts)}] {entry.message}
                      </p>
                    ))
                  )}
                </div>
              ) : null}
            </div>

            {phase === 'failed' ? (
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-onboarding-retry="true"
                    onClick={retryDownload}
                    className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover"
                  >
                    <Icon name="refresh" size={16} />
                    {failedResumable ? '断点续传重试' : '重新下载'}
                  </button>
                  <button
                    type="button"
                    data-onboarding-copy-diagnostics="true"
                    onClick={() => void copyDiagnostics()}
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken"
                  >
                    <Icon name="content_copy" size={16} />
                    {copied ? '已复制诊断信息' : '复制诊断信息'}
                  </button>
                </div>
                {copyFailed ? (
                  <p className="font-body-sm text-body-sm text-danger-ink">
                    复制诊断信息失败，请稍后重试。
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-sunken/50 px-3 py-2 font-body-sm text-body-sm text-text-secondary">
                  <span>也可先安装 Chrome / Edge 浏览器，然后重新检测</span>
                  <button
                    type="button"
                    data-onboarding-redetect="true"
                    disabled={detecting}
                    onClick={() => void redetect()}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
                  >
                    <Icon name="refresh" size={14} />
                    {detecting ? '检测中…' : '重新检测'}
                  </button>
                </div>
                {detectError === null ? null : (
                  <p role="status" className="font-body-sm text-body-sm text-warning-ink">
                    {detectError}
                  </p>
                )}
              </div>
            ) : null}

            <div className="flex items-center justify-center">
              <button
                type="button"
                data-onboarding-skip="true"
                onClick={skip}
                className="rounded-lg px-3 py-1.5 font-body-sm text-body-sm text-text-muted transition-colors hover:bg-surface-sunken hover:text-text-secondary"
              >
                取消 / 稍后再试
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
