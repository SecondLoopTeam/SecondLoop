import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DesktopBrowserInstallSnapshot,
  DesktopBrowserStatus,
  DesktopPrefs,
  DesktopSystemInfo,
  DesktopUpdateCheckResult,
} from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import {
  cancelDesktopBrowserInstall,
  clearDesktopBrowserCache,
  detectDesktopBrowser,
  getDesktopBrowserStatus,
  selectDesktopBrowserEngine,
  startDesktopBrowserInstall,
  subscribeDesktopBrowserInstall,
  type DesktopBrowserEnginePreference,
} from '../api.js';
import { AntiBotSwitch } from '../shell/AntiBotSwitch.js';
import { ConfirmDialog } from '../shell/ConfirmDialog.js';
import { SideFormDrawer } from '../shell/SideFormDrawer.js';
import { getDesktopBridge } from './bridge.js';

export interface DesktopManagerDrawerProps {
  onClose(): void;
}

function formatStorage(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= 1_073_741_824) return `${(safe / 1_073_741_824).toFixed(1)} GB`;
  return `${Math.round(safe / 1_048_576).toString()} MB`;
}

function formatMegabytes(bytes: number): string {
  const mb = Math.max(0, bytes) / 1_048_576;
  if (mb >= 100) return `${Math.round(mb).toString()} MB`;
  return `${mb.toFixed(1)} MB`;
}

function formatSpeed(bytesPerSec: number): string {
  return `${(Math.max(0, bytesPerSec) / 1_048_576).toFixed(1)} MB/s`;
}

function installPercent(snapshot: DesktopBrowserInstallSnapshot | null): number {
  if (snapshot === null || snapshot.progress === null) return 0;
  const progress = snapshot.progress;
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

function browserEngineLabel(status: DesktopBrowserStatus | null): string {
  if (status === null) return '正在检测浏览器引擎…';
  if (!status.available) return '未检测到可用浏览器';
  if (status.channel === 'chrome') return '本机 Chrome（独立隔离模式）';
  if (status.channel === 'msedge') return '本机 Edge';
  if (status.channel === 'cft') return '内置独立浏览器';
  return status.source === '' ? '可用浏览器' : status.source;
}

type DesktopBrowserStatusWithPreference = DesktopBrowserStatus & {
  preferredEngine?: DesktopBrowserEnginePreference;
};

function preferredEngineOf(status: DesktopBrowserStatus | null): DesktopBrowserEnginePreference | null {
  if (status === null) return null;
  const value = (status as DesktopBrowserStatusWithPreference).preferredEngine;
  return value === 'auto' || value === 'system' || value === 'managed' ? value : null;
}

type DesktopUpdateStatus = DesktopUpdateCheckResult & {
  installing?: boolean;
  revision?: number;
};

function updateResultText(result: DesktopUpdateStatus): string {
  if (result.status === 'available' && result.latestVersion !== undefined) {
    // The card below already shows the version; keep the summary line compact.
    return '发现新版本，可点击下载更新。';
  }
  if (result.status === 'downloading') {
    return result.latestVersion === undefined
      ? '正在下载更新…'
      : `正在下载新版本 ${result.latestVersion}…`;
  }
  const message = result.message.trim();
  if (message !== '') {
    return message;
  }
  switch (result.status) {
    case 'up-to-date':
      return '当前已是最新版本。';
    case 'available':
      return result.latestVersion === undefined
        ? '发现新版本，可前往下载更新。'
        : `发现新版本 ${result.latestVersion}，可前往下载更新。`;
    case 'unconfigured':
      return '当前环境尚未配置更新源。';
    case 'checking':
      return '正在检查更新…';
    case 'downloaded':
      return '新版本已下载完成，重启应用即可安装。';
    case 'error':
      return '检查更新失败，请稍后重试。';
    default:
      return '尚未检查更新。';
  }
}

async function copyToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (typeof document === 'undefined') throw new Error('clipboard unavailable');
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  textarea.remove();
  if (!ok) throw new Error('copy failed');
}

/**
 * Desktop shell management drawer (Issue #184).
 *
 * Four sections — runtime status, browser engine, version/update, local security — inside the
 * shared 460px SideFormDrawer. Every path/version/OS value comes from `bridge.getSystemInfo()`
 * so nothing is hard-coded to one platform, and the drawer keeps semantic tokens in dark mode.
 */
export function DesktopManagerDrawer(props: DesktopManagerDrawerProps) {
  const [systemInfo, setSystemInfo] = useState<DesktopSystemInfo | null>(null);
  const [prefs, setPrefs] = useState<DesktopPrefs | null>(null);
  const [browserStatus, setBrowserStatus] =
    useState<DesktopBrowserStatusWithPreference | null>(null);
  const [install, setInstall] = useState<DesktopBrowserInstallSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [confirmClearMode, setConfirmClearMode] = useState<'cache' | 'engine' | null>(null);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  const [installStreamError, setInstallStreamError] = useState<string | null>(null);
  const [enginePreference, setEnginePreference] =
    useState<DesktopBrowserEnginePreference>('auto');
  const [switchingEngine, setSwitchingEngine] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<DesktopUpdateStatus | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updatingPrefs, setUpdatingPrefs] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false);
  const [exportingBackup, setExportingBackup] = useState(false);
  const [backupNotice, setBackupNotice] = useState<
    { kind: 'success'; path: string | null } | { kind: 'error'; message: string } | null
  >(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const disposedRef = useRef(false);
  const lifecycleRef = useRef(0);
  const statusSeqRef = useRef(0);
  const detectSeqRef = useRef(0);
  const installSeqRef = useRef(0);
  const engineSeqRef = useRef(0);
  const engineBusyRef = useRef(false);
  const checkingUpdateRef = useRef(false);
  const downloadBusyRef = useRef(false);
  const installingUpdateRef = useRef(false);
  const updateRevisionRef = useRef<number | null>(null);

  const closeSubscription = useCallback(() => {
    const unsubscribe = unsubscribeRef.current;
    unsubscribeRef.current = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // Closing the SSE stream is best-effort.
      }
    }
  }, []);

  const applyBrowserStatus = useCallback((status: DesktopBrowserStatus): void => {
    setBrowserStatus(status as DesktopBrowserStatusWithPreference);
    const preference = preferredEngineOf(status);
    if (preference !== null) setEnginePreference(preference);
  }, []);

  const applyUpdateStatus = useCallback((status: DesktopUpdateStatus): boolean => {
    const revision =
      typeof status.revision === 'number' && Number.isFinite(status.revision)
        ? status.revision
        : null;
    if (
      revision !== null &&
      updateRevisionRef.current !== null &&
      revision < updateRevisionRef.current
    ) {
      return false;
    }
    if (revision !== null) updateRevisionRef.current = revision;
    setUpdateResult(status);
    return true;
  }, []);

  const refreshStatus = useCallback(async (): Promise<DesktopBrowserStatus | null> => {
    if (typeof getDesktopBrowserStatus !== 'function') return null;
    const lifecycle = lifecycleRef.current;
    const requestSeq = statusSeqRef.current + 1;
    statusSeqRef.current = requestSeq;
    try {
      const status = await getDesktopBrowserStatus();
      if (
        disposedRef.current ||
        lifecycle !== lifecycleRef.current ||
        requestSeq !== statusSeqRef.current
      ) {
        return null;
      }
      applyBrowserStatus(status);
      return status;
    } catch {
      if (
        disposedRef.current ||
        lifecycle !== lifecycleRef.current ||
        requestSeq !== statusSeqRef.current
      ) {
        return null;
      }
      setActionError('读取浏览器引擎状态失败，请稍后重试。');
      return null;
    }
  }, [applyBrowserStatus]);

  const subscribeInstall = useCallback(
    (generation: number) => {
      closeSubscription();
      if (typeof subscribeDesktopBrowserInstall !== 'function') return;
      const isCurrent = (): boolean =>
        !disposedRef.current && generation === lifecycleRef.current;
      unsubscribeRef.current = subscribeDesktopBrowserInstall({
        onSnapshot(snapshot) {
          if (!isCurrent()) return;
          setInstall(snapshot);
          setInstallStreamError(null);
          const status = snapshot.progress?.status;
          if (snapshot.active) {
            // P1-09/P1-11: a progress status alone (even `cancelled`/`completed` while
            // `active` is still true) is not the end of the install/cancel work. Keep the
            // 「正在取消中…」 state and SSE subscription until active becomes false or done.
            setInstalling(true);
            return;
          }
          setInstalling(false);
          setCancelling(false);
          closeSubscription();
          if (status === 'completed') {
            setActionError(null);
            void refreshStatus();
          } else if (status === 'failed') {
            setActionError(snapshot.errorMessage ?? '独立浏览器组件下载失败，请稍后重试。');
          }
        },
        onDone(snapshot) {
          if (!isCurrent()) return;
          setInstall(snapshot);
          setInstallStreamError(null);
          setInstalling(false);
          setCancelling(false);
          closeSubscription();
        },
        onError(message) {
          if (!isCurrent()) return;
          setInstallStreamError(message || '实时进度连接中断，请稍后重试。');
        },
        onClose() {
          if (!isCurrent()) return;
          unsubscribeRef.current = null;
        },
      });
    },
    [closeSubscription, refreshStatus],
  );

  const syncInstallFromStatus = useCallback(
    (status: DesktopBrowserStatus, lifecycle: number): void => {
      if (disposedRef.current || lifecycle !== lifecycleRef.current) return;
      const nextInstall = status.install;
      if (nextInstall === undefined || nextInstall === null) {
        setInstalling(false);
        setCancelling(false);
        closeSubscription();
        return;
      }
      setInstall(nextInstall);
      if (nextInstall.active) {
        // P2-1 (R3): if the stream is still running, leave it alone; if a dead/reconnected
        // stream left the drawer stuck, reopen the subscription so progress can settle.
        setInstalling(true);
        if (unsubscribeRef.current === null) subscribeInstall(lifecycle);
        return;
      }
      setInstalling(false);
      setCancelling(false);
      closeSubscription();
    },
    [closeSubscription, subscribeInstall],
  );

  useEffect(() => {
    disposedRef.current = false;
    const generation = lifecycleRef.current + 1;
    lifecycleRef.current = generation;
    let cancelled = false;
    const isStale = (): boolean =>
      cancelled || disposedRef.current || generation !== lifecycleRef.current;
    const bridge = getDesktopBridge();
    if (bridge === null) {
      setLoading(false);
      setActionError('未检测到桌面端运行环境，无法读取本机信息。');
      return () => {
        cancelled = true;
        disposedRef.current = true;
        lifecycleRef.current += 1;
        closeSubscription();
      };
    }
    let unsubscribeUpdate: (() => void) | null = null;
    if (typeof bridge.onUpdateStatus === 'function') {
      try {
        const unsubscribe = bridge.onUpdateStatus((status) => {
          if (isStale()) return;
          const incoming = status as DesktopUpdateStatus;
          if (!applyUpdateStatus(incoming)) return;
          setUpdateError(null);
          if (incoming.installing === true) {
            installingUpdateRef.current = true;
            setInstallingUpdate(true);
          } else {
            installingUpdateRef.current = false;
            setInstallingUpdate(false);
          }
        });
        unsubscribeUpdate = typeof unsubscribe === 'function' ? unsubscribe : null;
      } catch {
        unsubscribeUpdate = null;
      }
    }
    void (async () => {
      try {
        const info = await bridge.getSystemInfo();
        if (!isStale()) setSystemInfo(info);
      } catch {
        if (!isStale()) setActionError('读取本机系统信息失败，请稍后重试。');
      }
      try {
        const loadedPrefs = await bridge.getPrefs();
        // Prefs only feed the last-known-text fallback; live update statuses are guarded by
        // the monotonic revision above so this older snapshot cannot overwrite them.
        if (!isStale()) setPrefs(loadedPrefs);
      } catch {
        // Preferences can be re-read later; the drawer still shows the other sections.
      }
      const status = await refreshStatus();
      if (isStale()) return;
      if (status?.install !== undefined && status.install !== null) {
        setInstall(status.install);
        if (status.install.active) {
          setInstalling(true);
          subscribeInstall(generation);
        }
      }
      if (!isStale()) setLoading(false);
    })();
    return () => {
      cancelled = true;
      disposedRef.current = true;
      lifecycleRef.current += 1;
      detectSeqRef.current += 1;
      installSeqRef.current += 1;
      engineSeqRef.current += 1;
      closeSubscription();
      if (unsubscribeUpdate !== null) {
        try {
          unsubscribeUpdate();
        } catch {
          // Removing the update-status listener is best-effort.
        }
      }
    };
  }, [applyUpdateStatus, closeSubscription, refreshStatus, subscribeInstall]);

  const detectBrowser = useCallback(async () => {
    const lifecycle = lifecycleRef.current;
    const requestSeq = detectSeqRef.current + 1;
    detectSeqRef.current = requestSeq;
    statusSeqRef.current += 1;
    setDetecting(true);
    setActionError(null);
    const isCurrent = (): boolean =>
      !disposedRef.current &&
      lifecycle === lifecycleRef.current &&
      requestSeq === detectSeqRef.current;
    try {
      let next: DesktopBrowserStatus | null = null;
      if (typeof detectDesktopBrowser === 'function') {
        next = await detectDesktopBrowser();
        if (!isCurrent()) return;
        applyBrowserStatus(next);
      } else {
        next = await refreshStatus();
        if (!isCurrent()) return;
      }
      if (next !== null) {
        setInstallStreamError(null);
        // P2-1 (R3): re-detect also reconciles the install snapshot and cancelling flags so a
        // settled cancel (or a still-active install after a broken stream) never deadlocks.
        syncInstallFromStatus(next, lifecycle);
      }
    } catch {
      if (!isCurrent()) return;
      setActionError('重新检测本机浏览器失败，请稍后重试。');
    } finally {
      if (isCurrent()) setDetecting(false);
    }
  }, [applyBrowserStatus, refreshStatus, syncInstallFromStatus]);

  const refreshBrowserStatus = useCallback(async () => {
    const lifecycle = lifecycleRef.current;
    setRefreshingStatus(true);
    setActionError(null);
    try {
      const status = await refreshStatus();
      if (disposedRef.current || lifecycle !== lifecycleRef.current) return;
      if (status !== null) {
        setInstallStreamError(null);
        // P2-1 (R3): explicit refresh exits the stream-error deadlock: active:false releases
        // the cancel/download locks, active:true reopens the progress subscription if needed.
        syncInstallFromStatus(status, lifecycle);
      }
    } finally {
      if (!disposedRef.current && lifecycle === lifecycleRef.current) {
        setRefreshingStatus(false);
      }
    }
  }, [refreshStatus, syncInstallFromStatus]);

  const startInstall = useCallback(async () => {
    const lifecycle = lifecycleRef.current;
    const requestSeq = installSeqRef.current + 1;
    installSeqRef.current = requestSeq;
    detectSeqRef.current += 1;
    statusSeqRef.current += 1;
    setDetecting(false);
    const isCurrent = (): boolean =>
      !disposedRef.current &&
      lifecycle === lifecycleRef.current &&
      requestSeq === installSeqRef.current;
    setActionError(null);
    setInstallStreamError(null);
    setCancelling(false);
    setInstalling(true);
    try {
      if (typeof startDesktopBrowserInstall === 'function') {
        const next = await startDesktopBrowserInstall();
        if (!isCurrent()) return;
        if (next !== null) {
          applyBrowserStatus(next);
          if (next.install !== undefined && next.install !== null) setInstall(next.install);
        }
      }
    } catch {
      if (!isCurrent()) return;
      setInstalling(false);
      setActionError('无法开始下载独立浏览器，请检查网络后重试。');
      return;
    }
    if (!isCurrent()) return;
    subscribeInstall(lifecycle);
  }, [applyBrowserStatus, subscribeInstall]);

  const cancelInstall = useCallback(async () => {
    const lifecycle = lifecycleRef.current;
    const requestSeq = installSeqRef.current + 1;
    installSeqRef.current = requestSeq;
    setActionError(null);
    setCancelling(true);
    try {
      let result: Awaited<ReturnType<typeof cancelDesktopBrowserInstall>> | null = null;
      if (typeof cancelDesktopBrowserInstall === 'function') {
        result = await cancelDesktopBrowserInstall();
      }
      if (
        disposedRef.current ||
        lifecycle !== lifecycleRef.current ||
        requestSeq !== installSeqRef.current
      ) {
        return;
      }
      const snapshot =
        result !== null && typeof result === 'object' ? (result.install ?? null) : null;
      if (snapshot !== null) setInstall(snapshot);
      if (snapshot?.active === true) {
        // P1-09 (R2): cancellation is cooperative; the server keeps active true until the
        // in-flight download/extraction actually settles. Keep 「正在取消中…」 and the SSE
        // subscription open until done / active:false.
        setInstalling(true);
        setCancelling(true);
        if (unsubscribeRef.current === null) subscribeInstall(lifecycle);
        return;
      }
      closeSubscription();
      setInstalling(false);
      setCancelling(false);
    } catch {
      if (
        disposedRef.current ||
        lifecycle !== lifecycleRef.current ||
        requestSeq !== installSeqRef.current
      ) {
        return;
      }
      setCancelling(false);
      setActionError('取消下载失败，请稍后重试。');
    }
  }, [closeSubscription, subscribeInstall]);

  const confirmClearCache = useCallback(async () => {
    if (confirmClearMode === null) return;
    const mode = confirmClearMode;
    const lifecycle = lifecycleRef.current;
    statusSeqRef.current += 1;
    detectSeqRef.current += 1;
    setClearing(true);
    setClearError(null);
    try {
      let result: Awaited<ReturnType<typeof clearDesktopBrowserCache>> | null = null;
      if (typeof clearDesktopBrowserCache === 'function') {
        result = await clearDesktopBrowserCache({ removeManaged: mode === 'engine' });
      }
      if (disposedRef.current || lifecycle !== lifecycleRef.current) return;
      const failures =
        result !== null && typeof result === 'object' && Array.isArray(result.failures)
          ? result.failures
          : [];
      const failed =
        result !== null &&
        typeof result === 'object' &&
        (result.ok === false || failures.length > 0);
      if (failed) {
        // P1-08 (R2): partial clear failures must never look like success. Keep the confirm
        // dialog open, show cleared bytes + failure details, and refresh actual occupancy.
        const clearedBytes =
          typeof result?.clearedBytes === 'number' && Number.isFinite(result.clearedBytes)
            ? result.clearedBytes
            : 0;
        const details = failures
          .map((failure) => {
            const path =
              typeof failure.path === 'string' && failure.path.trim() !== ''
                ? failure.path.trim()
                : '';
            const error =
              typeof failure.error === 'string' && failure.error.trim() !== ''
                ? failure.error.trim()
                : '未知错误';
            return path === '' ? error : `${path}（${error}）`;
          })
          .join('；');
        setClearError(
          `已清理 ${clearedBytes} 字节，但仍有文件未能清理${details === '' ? '' : `：${details}`}`,
        );
        await refreshStatus();
        if (result?.status !== null && result?.status !== undefined) {
          applyBrowserStatus(result.status);
        }
        return;
      }
      setConfirmClearMode(null);
      await refreshStatus();
    } catch (cause) {
      if (disposedRef.current || lifecycle !== lifecycleRef.current) return;
      const fallback =
        mode === 'engine' ? '卸载独立浏览器失败，请稍后重试。' : '清理下载残留失败，请稍后重试。';
      setClearError(
        cause instanceof Error && cause.message.trim() !== '' ? cause.message : fallback,
      );
    } finally {
      if (!disposedRef.current && lifecycle === lifecycleRef.current) {
        setClearing(false);
      }
    }
  }, [applyBrowserStatus, confirmClearMode, refreshStatus]);

  const switchEngine = useCallback(
    async (preference: DesktopBrowserEnginePreference) => {
      if (engineBusyRef.current) return;
      if (typeof selectDesktopBrowserEngine !== 'function') {
        setActionError('当前环境暂不支持切换浏览器引擎。');
        return;
      }
      const lifecycle = lifecycleRef.current;
      const requestSeq = engineSeqRef.current + 1;
      engineSeqRef.current = requestSeq;
      statusSeqRef.current += 1;
      detectSeqRef.current += 1;
      setDetecting(false);
      const isCurrent = (): boolean =>
        !disposedRef.current &&
        lifecycle === lifecycleRef.current &&
        requestSeq === engineSeqRef.current;
      engineBusyRef.current = true;
      setSwitchingEngine(true);
      setActionError(null);
      try {
        const next = await selectDesktopBrowserEngine(preference);
        if (!isCurrent()) return;
        const nextPreference = preferredEngineOf(next) ?? preference;
        setEnginePreference(nextPreference);
        if (next !== null && next !== undefined) {
          applyBrowserStatus(next);
          if (next.install !== undefined && next.install !== null) setInstall(next.install);
        } else {
          await refreshStatus();
        }
      } catch {
        if (!isCurrent()) return;
        setActionError('切换浏览器引擎失败，请稍后重试。');
      } finally {
        if (lifecycle === lifecycleRef.current) {
          engineBusyRef.current = false;
          if (!disposedRef.current) setSwitchingEngine(false);
        }
      }
    },
    [applyBrowserStatus, refreshStatus],
  );

  const checkUpdate = useCallback(async () => {
    if (checkingUpdateRef.current || downloadBusyRef.current || installingUpdateRef.current) return;
    if (updateResult?.status === 'downloaded' || updateResult?.installing === true) return;
    checkingUpdateRef.current = true;
    setCheckingUpdate(true);
    setUpdateError(null);
    const bridge = getDesktopBridge();
    if (bridge === null) {
      checkingUpdateRef.current = false;
      setCheckingUpdate(false);
      setUpdateError('当前环境无法检查更新，请稍后重试。');
      return;
    }
    try {
      const result = await bridge.checkForUpdates();
      applyUpdateStatus(result as DesktopUpdateStatus);
    } catch {
      setUpdateError('暂时无法检查更新，请稍后重试。');
    } finally {
      checkingUpdateRef.current = false;
      setCheckingUpdate(false);
    }
  }, [applyUpdateStatus, updateResult]);

  const downloadUpdate = useCallback(async () => {
    if (
      downloadBusyRef.current ||
      updateResult?.status === 'downloading' ||
      updateResult?.status === 'downloaded' ||
      updateResult?.installing === true
    ) {
      return;
    }
    const bridge = getDesktopBridge();
    if (bridge === null || typeof bridge.downloadUpdate !== 'function') return;
    downloadBusyRef.current = true;
    setUpdateError(null);
    setDownloadBusy(true);
    setUpdateResult((current) => {
      if (current === null || current.status !== 'available') return current;
      return {
        ...current,
        status: 'downloading',
        downloadProgress: current.downloadProgress ?? 0,
        message:
          current.latestVersion === undefined
            ? '正在下载更新…'
            : `正在下载新版本 ${current.latestVersion}…`,
      };
    });
    const failDownload = (
      current: DesktopUpdateStatus | null,
    ): DesktopUpdateStatus | null => {
      if (current === null || current.status !== 'downloading') return current;
      return {
        status: 'error',
        message: '暂时无法连接更新源，请稍后重试。',
        checkedAt: new Date().toISOString(),
        ...(current.latestVersion === undefined
          ? {}
          : { latestVersion: current.latestVersion }),
      };
    };
    try {
      const result = await bridge.downloadUpdate();
      if (result !== null && typeof result === 'object') {
        applyUpdateStatus(result as DesktopUpdateStatus);
      } else {
        setUpdateResult(failDownload);
      }
    } catch {
      setUpdateResult(failDownload);
    } finally {
      downloadBusyRef.current = false;
      setDownloadBusy(false);
    }
  }, [applyUpdateStatus, updateResult]);

  const installUpdate = useCallback(async () => {
    if (
      installingUpdateRef.current ||
      updateResult?.status !== 'downloaded' ||
      updateResult?.installing === true
    ) {
      return;
    }
    const bridge = getDesktopBridge();
    if (bridge === null || typeof bridge.installUpdate !== 'function') return;
    installingUpdateRef.current = true;
    setUpdateError(null);
    setInstallingUpdate(true);
    setUpdateResult((current) =>
      current !== null && current.status === 'downloaded'
        ? { ...current, installing: true }
        : current,
    );
    try {
      const result = await bridge.installUpdate();
      if (result.ok !== true) {
        installingUpdateRef.current = false;
        setInstallingUpdate(false);
        setUpdateResult((current) =>
          current !== null && current.installing === true
            ? { ...current, installing: false }
            : current,
        );
        setUpdateError(result.message ?? '暂时无法安装更新，请稍后重试。');
      }
    } catch {
      installingUpdateRef.current = false;
      setInstallingUpdate(false);
      setUpdateResult((current) =>
        current !== null && current.installing === true
          ? { ...current, installing: false }
          : current,
      );
      setUpdateError('暂时无法安装更新，请稍后重试。');
    }
  }, [updateResult]);

  const toggleAutoUpdate = useCallback(
    async (next: boolean) => {
      setUpdatingPrefs(true);
      setActionError(null);
      const previous = prefs;
      setPrefs((current) => (current === null ? current : { ...current, autoCheckUpdates: next }));
      const bridge = getDesktopBridge();
      if (bridge === null) {
        setPrefs(previous);
        setUpdatingPrefs(false);
        setActionError('保存自动更新设置失败，请稍后重试。');
        return;
      }
      try {
        const updated = await bridge.updatePrefs({ autoCheckUpdates: next });
        if (updated !== null && typeof updated === 'object') {
          setPrefs(updated);
        } else {
          setPrefs((current) =>
            current === null ? current : { ...current, autoCheckUpdates: next },
          );
        }
      } catch {
        setPrefs(previous);
        setActionError('保存自动更新设置失败，请稍后重试。');
      } finally {
        setUpdatingPrefs(false);
      }
    },
    [prefs],
  );

  const openDataDir = useCallback(async () => {
    setActionError(null);
    const bridge = getDesktopBridge();
    if (bridge === null) return;
    try {
      const result = await bridge.openDataDir();
      if (result.ok === false) {
        setActionError(result.error ?? '无法打开数据目录，请稍后重试。');
      }
    } catch {
      setActionError('无法打开数据目录，请稍后重试。');
    }
  }, []);

  const copyDiagnostics = useCallback(async () => {
    setActionError(null);
    setDiagnosticsCopied(false);
    const bridge = getDesktopBridge();
    if (bridge === null) return;
    try {
      const result = await bridge.copyDiagnostics();
      if (result.ok === false) {
        setActionError(result.error ?? '复制诊断信息失败，请稍后重试。');
        return;
      }
      setDiagnosticsCopied(true);
    } catch {
      setActionError('复制诊断信息失败，请稍后重试。');
    }
  }, []);

  const copyLocalUrl = useCallback(async () => {
    if (systemInfo === null) return;
    setActionError(null);
    setUrlCopied(false);
    try {
      await copyToClipboard(systemInfo.controlPlaneUrl);
      setUrlCopied(true);
    } catch {
      setActionError('复制本地地址失败，请手动选择文本复制。');
    }
  }, [systemInfo]);

  const exportBackup = useCallback(async () => {
    setExportingBackup(true);
    setBackupNotice(null);
    const bridge = getDesktopBridge();
    if (bridge === null) {
      setExportingBackup(false);
      setBackupNotice({ kind: 'error', message: '导出本地备份失败，请稍后重试。' });
      return;
    }
    try {
      const result = await bridge.exportLocalBackup();
      if (result.cancelled === true) {
        // Cancelling the native save dialog stays silent.
        setBackupNotice(null);
        return;
      }
      if (result.ok) {
        setBackupNotice({ kind: 'success', path: result.filePath ?? null });
        return;
      }
      setBackupNotice({
        kind: 'error',
        message: result.error ?? '导出本地备份失败，请稍后重试。',
      });
    } catch {
      setBackupNotice({ kind: 'error', message: '导出本地备份失败，请稍后重试。' });
    } finally {
      setExportingBackup(false);
    }
  }, []);

  const percent = Math.round(installPercent(install) * 100);
  const receivedBytes = install?.progress?.receivedBytes ?? 0;
  const totalBytes = install?.progress?.totalBytes ?? 0;
  const speed = install?.speedBytesPerSec ?? null;
  const cacheBytes = browserStatus?.cacheBytes ?? 0;
  const downloadDirBytes = browserStatus?.downloadDirBytes ?? 0;
  const updateText =
    updateResult !== null
      ? updateResultText(updateResult)
      : prefs?.lastUpdateMessage !== null && prefs?.lastUpdateMessage !== undefined
        ? prefs.lastUpdateMessage
        : '尚未检查更新。';
  const updateStatus = updateResult?.status;
  const isCheckingUpdate = checkingUpdate || updateStatus === 'checking';
  const isDownloadingUpdate = updateStatus === 'downloading';
  const isDownloadedUpdate = updateStatus === 'downloaded';
  const isInstallingUpdate = installingUpdate || updateResult?.installing === true;
  const updateProgress = Math.min(
    100,
    Math.max(0, Math.round(updateResult?.downloadProgress ?? 0)),
  );
  const updateBridge = getDesktopBridge();
  const canDownloadUpdate = typeof updateBridge?.downloadUpdate === 'function';
  const canInstallUpdate = typeof updateBridge?.installUpdate === 'function';

  return (
    <>
      <SideFormDrawer
        title="桌面端管理"
        titleId="desktop-manager-title"
        badgeLabel="桌面端"
        onClose={props.onClose}
        cancelLabel="关闭"
        primaryLabel="完成"
        onPrimary={props.onClose}
      >
        <div className="flex flex-col gap-3 pb-4" data-desktop-manager="true">
          {loading ? (
            <p className="rounded-lg border border-border bg-surface-sunken/50 px-3 py-2 font-body-sm text-body-sm text-text-secondary">
              正在读取本机桌面端信息…
            </p>
          ) : null}

          {actionError === null ? null : (
            <p
              role="status"
              data-desktop-manager-error="true"
              className="rounded-lg border border-step-fail-border bg-step-fail-bg px-3 py-2 font-body-sm text-body-sm text-danger-ink"
            >
              {actionError}
            </p>
          )}

          {/* 1. 运行状态 */}
          <section className="flex flex-col gap-2.5" data-desktop-section="status">
            <h2 className="font-title-sm text-title-sm text-text-primary">运行状态</h2>
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-success-soft px-2.5 py-1 font-label-sm text-label-sm text-success-ink">
                <span className="h-1.5 w-1.5 rounded-full bg-success" />
                本机服务运行中
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-lg bg-surface-sunken px-2.5 py-1 font-label-sm text-label-sm text-text-secondary">
                <Icon name="verified_user" size={14} />
                仅限本机访问保护已开启
              </span>
            </div>

            <div className="rounded-xl border border-border bg-surface-sunken/40 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-label-sm text-label-sm text-text-secondary">本地地址</span>
                <button
                  type="button"
                  data-desktop-action="copy-url"
                  onClick={() => void copyLocalUrl()}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                >
                  <Icon name="content_copy" size={13} />
                  {urlCopied ? '已复制' : '复制'}
                </button>
              </div>
              <p
                data-desktop-local-url="true"
                title={systemInfo?.controlPlaneUrl ?? undefined}
                className="mt-1 truncate font-mono-sm text-mono-sm text-text-primary select-all"
              >
                {systemInfo?.controlPlaneUrl ?? '—'}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-surface-sunken/40 px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-label-sm text-label-sm text-text-secondary">数据目录</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-desktop-action="open-data-dir"
                    onClick={() => void openDataDir()}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                  >
                    <Icon name="description" size={13} />
                    打开数据目录
                  </button>
                  <button
                    type="button"
                    data-desktop-action="copy-diagnostics"
                    onClick={() => void copyDiagnostics()}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                  >
                    <Icon name="content_copy" size={13} />
                    {diagnosticsCopied ? '已复制' : '复制诊断信息'}
                  </button>
                </div>
              </div>
              <p
                data-desktop-data-dir="true"
                title={systemInfo?.userDataDir ?? undefined}
                className="mt-1 truncate font-mono-sm text-mono-sm text-text-primary select-all"
              >
                {systemInfo?.userDataDir ?? '—'}
              </p>
            </div>
          </section>

          <hr className="border-border/60" />

          {/* 2. 浏览器引擎 */}
          <section className="flex flex-col gap-2.5" data-desktop-section="browser">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-title-sm text-title-sm text-text-primary">浏览器引擎</h2>
              <span
                data-desktop-browser-ready={browserStatus?.available === true ? 'true' : 'false'}
                className={`inline-flex items-center rounded-lg px-2 py-0.5 font-label-sm text-label-sm ${
                  browserStatus?.available === true
                    ? 'bg-success-soft text-success-ink'
                    : 'bg-surface-sunken text-text-secondary'
                }`}
              >
                {browserStatus?.available === true ? '已就绪' : '未就绪'}
              </span>
            </div>
            <div className="flex items-center gap-2 rounded-xl border border-border bg-surface-sunken/40 px-3 py-2.5">
              <Icon name="fact_check" size={17} className="shrink-0 text-accent-ink" />
              <div className="min-w-0 flex-1">
                <p data-desktop-browser-engine="true" className="truncate font-body-sm text-body-sm text-text-primary">
                  {browserEngineLabel(browserStatus)}
                </p>
                <p
                  data-desktop-cache-note="true"
                  className="mt-0.5 whitespace-normal font-body-sm text-body-sm leading-relaxed text-text-secondary"
                >
                  已安装浏览器引擎占用 {formatStorage(cacheBytes)}（{cacheBytes} 字节） · 位于独立配置目录，不碰日常浏览记录
                </p>
              </div>
            </div>

            {browserStatus?.managedInstalled === true ? (
              <div
                data-desktop-engine-select="true"
                className="flex flex-col gap-2 rounded-xl border border-border bg-surface-sunken/40 px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-label-sm text-label-sm text-text-primary">浏览器引擎选择</span>
                  <span
                    data-desktop-engine-current={enginePreference}
                    className="font-label-sm text-label-sm text-text-secondary"
                  >
                    {enginePreference === 'auto'
                      ? '自动选择'
                      : enginePreference === 'system'
                        ? '优先使用本机浏览器'
                        : '优先使用独立内置浏览器'}
                  </span>
                </div>
                <div
                  role="group"
                  aria-label="浏览器引擎选择"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {(
                    [
                      ['auto', '自动选择'],
                      ['system', '优先使用本机浏览器'],
                      ['managed', '优先使用独立内置浏览器'],
                    ] as const
                  ).map(([preference, label]) => (
                    <button
                      key={preference}
                      type="button"
                      data-desktop-engine-option={preference}
                      aria-pressed={enginePreference === preference}
                      disabled={switchingEngine}
                      onClick={() => void switchEngine(preference)}
                      className={`inline-flex h-7 items-center rounded-lg border px-2.5 font-label-sm text-label-sm transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                        enginePreference === preference
                          ? 'border-accent bg-accent-soft text-accent-ink'
                          : 'border-border bg-surface text-text-primary hover:bg-surface-sunken'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <p className="font-body-sm text-body-sm text-text-secondary">
                  自动选择会优先使用本机浏览器，不可用时回退到独立内置浏览器；手动选择某一引擎时，不可用也会回退到另一种可用引擎。
                </p>
              </div>
            ) : null}

            {install !== null && (install.active || install.progress !== null) ? (
              <div
                data-desktop-install-progress="true"
                className="rounded-xl border border-border bg-surface-sunken/40 px-3 py-2.5"
              >
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="font-label-sm text-label-sm text-text-primary">
                    {install.active ? '正在下载独立浏览器组件' : '独立浏览器组件下载'}
                  </span>
                  <span className="font-mono-sm text-mono-sm tabular-nums text-accent-ink">
                    {percent}%
                  </span>
                </div>
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                >
                  <div
                    className="h-full rounded-full bg-accent-solid"
                    style={{ width: `${String(percent)}%` }}
                  />
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono-sm text-mono-sm text-text-secondary">
                  <span data-desktop-install-metrics="true">
                    {totalBytes > 0
                      ? `${formatMegabytes(receivedBytes)} / ${formatMegabytes(totalBytes)}`
                      : formatMegabytes(receivedBytes)}
                    {speed !== null ? ` · ${formatSpeed(speed)}` : ''}
                  </span>
                  {install.active && typeof cancelDesktopBrowserInstall === 'function' ? (
                    <button
                      type="button"
                      data-desktop-action="cancel-install"
                      disabled={cancelling}
                      onClick={() => void cancelInstall()}
                      className="inline-flex h-6 items-center rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {cancelling ? '正在取消中…' : '取消下载'}
                    </button>
                  ) : null}
                </div>
                {install.errorMessage === null ? null : (
                  <p className="mt-1.5 font-body-sm text-body-sm text-danger-ink">
                    {install.errorMessage}
                  </p>
                )}
              </div>
            ) : null}

            {installStreamError === null ? null : (
              <p
                role="status"
                data-desktop-install-stream-error="true"
                className="rounded-lg border border-step-fail-border bg-step-fail-bg px-3 py-2 font-body-sm text-body-sm text-danger-ink"
              >
                {installStreamError}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-desktop-action="refresh-status"
                disabled={refreshingStatus}
                onClick={() => void refreshBrowserStatus()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
              >
                <Icon name="refresh" size={14} />
                {refreshingStatus ? '刷新中…' : '刷新状态'}
              </button>
              <button
                type="button"
                data-desktop-action="detect-browser"
                disabled={detecting}
                onClick={() => void detectBrowser()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
              >
                <Icon name="refresh" size={14} />
                {detecting ? '检测中…' : '重新检测本机浏览器'}
              </button>
              <button
                type="button"
                data-desktop-action="install-browser"
                disabled={installing}
                onClick={() => void startInstall()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
              >
                <Icon name="download" size={14} />
                {installing ? '正在下载…' : '下载 / 切换独立浏览器'}
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-sunken/40 px-3 py-2.5">
              <p
                data-desktop-download-residue="true"
                className="min-w-0 font-body-sm text-body-sm text-text-secondary"
              >
                下载残留 {formatStorage(downloadDirBytes)}（{downloadDirBytes} 字节）
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-desktop-action="clear-cache"
                  onClick={() => {
                    setClearError(null);
                    setConfirmClearMode('cache');
                  }}
                  className="inline-flex h-8 w-fit items-center gap-1.5 rounded-lg border bg-surface border-step-fail-border text-danger-ink hover:bg-step-fail-bg px-3 font-label-sm text-label-sm transition-colors"
                >
                  <Icon name="delete" size={14} />
                  清理缓存
                </button>
                {browserStatus?.managedInstalled === true ? (
                  <button
                    type="button"
                    data-desktop-action="remove-managed-browser"
                    onClick={() => {
                      setClearError(null);
                      setConfirmClearMode('engine');
                    }}
                    className="inline-flex h-8 w-fit items-center gap-1.5 rounded-lg border border-border bg-surface px-3 font-label-sm text-label-sm text-text-primary transition-colors hover:bg-surface-sunken"
                  >
                    <Icon name="delete" size={14} />
                    卸载独立浏览器
                  </button>
                ) : null}
              </div>
            </div>
          </section>

          <hr className="border-border/60" />

          {/* 3. 版本与更新 */}
          <section className="flex flex-col gap-2.5" data-desktop-section="version">
            <h2 className="font-title-sm text-title-sm text-text-primary">版本与更新</h2>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-sunken/40 px-3 py-2.5">
              <div className="min-w-0">
                <p className="font-label-sm text-label-sm text-text-secondary">当前版本</p>
                <p
                  data-desktop-version="true"
                  title={systemInfo === null ? undefined : `v${systemInfo.appVersion} (${systemInfo.osLabel})`}
                  className="mt-0.5 truncate font-mono-md text-mono-md text-text-primary"
                >
                  {systemInfo === null
                    ? '—'
                    : `v${systemInfo.appVersion} (${systemInfo.osLabel})`}
                </p>
              </div>
              <button
                type="button"
                data-desktop-action="check-update"
                disabled={
                  isCheckingUpdate ||
                  isDownloadingUpdate ||
                  isDownloadedUpdate ||
                  isInstallingUpdate
                }
                onClick={() => void checkUpdate()}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
              >
                <Icon name="refresh" size={14} />
                {isCheckingUpdate ? '检查中…' : '检查更新'}
              </button>
            </div>
            <p
              data-desktop-update-result="true"
              className="rounded-lg border border-border bg-surface-sunken/40 px-3 py-2 font-body-sm text-body-sm text-text-secondary"
            >
              {updateError ?? updateText}
            </p>
            {updateResult?.status === 'available' ? (
              <div
                data-desktop-update-available="true"
                className="flex flex-col gap-2 rounded-lg border border-border bg-surface-sunken/40 px-3 py-2.5"
              >
                {updateResult.latestVersion === undefined ? null : (
                  <p className="font-label-sm text-label-sm text-text-primary">
                    新版本 v{updateResult.latestVersion}
                  </p>
                )}
                {updateResult.releaseNotesSummary === undefined ||
                updateResult.releaseNotesSummary.trim() === '' ? null : (
                  <p
                    data-desktop-update-notes="true"
                    className="font-body-sm text-body-sm leading-relaxed text-text-secondary"
                  >
                    {updateResult.releaseNotesSummary}
                  </p>
                )}
                {canDownloadUpdate ? (
                  <button
                    type="button"
                    data-desktop-action="download-update"
                    disabled={downloadBusy || isDownloadingUpdate}
                    onClick={() => void downloadUpdate()}
                    className="inline-flex h-8 w-fit items-center gap-1.5 rounded-lg border border-accent bg-accent-soft px-3 font-label-sm text-label-sm text-accent-ink transition-colors hover:bg-accent-soft/80 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Icon name="download" size={14} />
                    {downloadBusy ? '准备下载…' : '下载更新'}
                  </button>
                ) : null}
              </div>
            ) : null}
            {isDownloadingUpdate ? (
              <div
                data-desktop-update-progress="true"
                className="rounded-lg border border-border bg-surface-sunken/40 px-3 py-2.5"
              >
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="font-label-sm text-label-sm text-text-primary">正在下载更新</span>
                  <span className="font-mono-sm text-mono-sm tabular-nums text-accent-ink">
                    {updateProgress}%
                  </span>
                </div>
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken"
                  role="progressbar"
                  aria-label="更新下载进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={updateProgress}
                >
                  <div
                    className="h-full rounded-full bg-accent-solid"
                    style={{ width: `${String(updateProgress)}%` }}
                  />
                </div>
              </div>
            ) : null}
            {updateResult?.status === 'downloaded' ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-sunken/40 px-3 py-2.5">
                <p className="font-body-sm text-body-sm text-text-primary">已下载完成</p>
                {canInstallUpdate ? (
                  <button
                    type="button"
                    data-desktop-action="install-update"
                    disabled={isInstallingUpdate}
                    onClick={() => void installUpdate()}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent-solid px-3 font-label-sm text-label-sm text-white transition-colors hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {isInstallingUpdate ? '正在安装…' : '重启并安装'}
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-2">
              <span className="font-body-sm text-body-sm text-text-primary">启动时自动检查更新</span>
              <AntiBotSwitch
                checked={prefs?.autoCheckUpdates === true}
                label="启动时自动检查更新"
                disabled={updatingPrefs || prefs === null}
                onChange={(next) => void toggleAutoUpdate(next)}
              />
            </div>
          </section>

          <hr className="border-border/60" />

          {/* 4. 本地安全说明 */}
          <section className="flex flex-col gap-2.5" data-desktop-section="security">
            <h2 className="font-title-sm text-title-sm text-text-primary">本地安全说明</h2>
            <div className="flex items-start gap-2.5 rounded-xl border border-border bg-accent-soft/40 px-3 py-2.5">
              <Icon name="verified_user" size={18} className="mt-0.5 shrink-0 text-accent-ink" />
              <p className="font-body-sm text-body-sm leading-relaxed text-text-primary">
                工作流脚本将在本机直接运行，并默认开启仅本机访问保护与运行超时保护。请仅运行您创建或信任的工作流与技能。
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-sunken/40 px-3 py-2.5">
              <div className="min-w-0">
                <p className="font-body-sm text-body-sm text-text-primary">
                  需要备份本机工作流与本地数据？
                </p>
                <p className="mt-0.5 font-body-sm text-body-sm text-warning-ink">
                  备份包含本地加密密钥，请妥善保管
                </p>
              </div>
              <button
                type="button"
                data-desktop-action="export-backup"
                disabled={exportingBackup}
                onClick={() => void exportBackup()}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface px-3 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
              >
                {exportingBackup ? '正在导出…' : '导出本地备份 →'}
              </button>
            </div>
            {backupNotice === null ? null : backupNotice.kind === 'success' ? (
              <p
                data-desktop-backup-result="success"
                className="break-words rounded-lg border border-border bg-success-soft px-3 py-2 font-mono-sm text-mono-sm text-success-ink"
              >
                {backupNotice.path === null
                  ? '本地备份已导出。'
                  : `本地备份已导出到：${backupNotice.path}`}
              </p>
            ) : (
              <p
                role="status"
                data-desktop-backup-result="error"
                className="rounded-lg border border-step-fail-border bg-step-fail-bg px-3 py-2 font-body-sm text-body-sm text-danger-ink"
              >
                {backupNotice.message}
              </p>
            )}
          </section>
        </div>
      </SideFormDrawer>

      {confirmClearMode === null ? null : (
        <ConfirmDialog
          title={confirmClearMode === 'engine' ? '卸载独立浏览器引擎' : '清理浏览器缓存'}
          message={
            confirmClearMode === 'engine'
              ? `将卸载已安装的独立浏览器引擎（占用 ${cacheBytes} 字节），下次使用时需要重新下载；不会影响本机日常浏览器或已保存的登录态。`
              : `将清理下载残留文件（共 ${downloadDirBytes} 字节），不会卸载已安装的独立浏览器引擎，也不会影响本机日常浏览器或已保存的登录态。`
          }
          confirmLabel={confirmClearMode === 'engine' ? '卸载' : '清理'}
          tone="danger"
          busy={clearing}
          error={clearError}
          onConfirm={() => void confirmClearCache()}
          onCancel={() => {
            if (!clearing) {
              setConfirmClearMode(null);
              setClearError(null);
            }
          }}
        />
      )}
    </>
  );
}
