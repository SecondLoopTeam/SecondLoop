import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MigrationActivityItem,
  MigrationChannelStatus,
  MigrationClipboardSecretImportResult,
} from '@secondloop/core';
import type {
  MigrationSecretRow,
  MigrationSecretSubmitInput,
  MigrationSecretSubmitResult,
} from '../desktop/bridge.js';
import { Icon } from '../icons/Icon.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { SideFormDrawer } from './SideFormDrawer.js';

/**
 * 「从外部助手迁移」460px right-side drawer (Issue #206, screens M2 / M3 / M3-Dark / M4).
 *
 * Purely presentational over the channel snapshot: App owns the bridge calls and event
 * subscriptions, the drawer owns only ephemeral UI state (copied feedback, collapsed guide
 * preview, per-row masked input, overwrite confirmation). Every colour is one of the
 * semantic `theme.css` tokens so light and dark stay in lockstep, and the container is the
 * shared `SideFormDrawer` (focus trap + LIFO Escape + sticky 56px rails).
 */

export interface MigrationChannelDrawerProps {
  status: MigrationChannelStatus | null;
  /**
   * Guide text captured once when the current channel session started. After App hydrates it
   * in renderer memory it contains the one-time bearer token; never persisted or logged.
   */
  guideText: string | null;
  loading?: boolean;
  error?: string | null;
  /** True while App is starting/stopping the channel (e.g. menu-triggered start). */
  busy?: boolean;
  pendingSecrets?: readonly MigrationSecretRow[];
  readySecrets?: readonly MigrationSecretRow[];
  /** Gentle inline warning when metadata polling fails; the last rows stay visible. */
  secretsWarning?: string | null;
  /** Display name used by the `locked_workflow` scope tag. */
  scopeWorkflowName?: string;
  onClose(): void;
  onStartChannel(): Promise<void> | void;
  onStopChannel(): Promise<void> | void;
  onResetCircuit(): Promise<void> | void;
  onImportFromClipboard(
    targetKey: string,
    graphId?: string,
  ): Promise<MigrationClipboardSecretImportResult | null> | MigrationClipboardSecretImportResult | null;
  onSubmitSecret(
    input: MigrationSecretSubmitInput,
  ): Promise<MigrationSecretSubmitResult> | MigrationSecretSubmitResult;
  onOpenWorkflow(graphId: string): void;
  onRefreshSecrets?(): void;
}

interface SecretRowUiState {
  input: string;
  busy: 'clipboard' | 'submit' | null;
  error: string | null;
}

interface ConfirmOverwriteState {
  key: string;
  value: string;
  expectedVersion?: number;
  description?: string;
  graphId?: string;
  message: string;
}

const SCOPE_CREATE_ONLY_LABEL = '仅限本次新迁移工作流';
const CLIPBOARD_CLEAR_HINT = '剪贴板仍含明文，建议及时覆盖或清空';
const LOCAL_ENCRYPT_HINT = '密钥直接加密存入本机，不经过外部助手';

function errorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim() !== '') return cause.message;
  if (typeof cause === 'string' && cause.trim() !== '') return cause;
  return '操作失败，请重试。';
}

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function isClipboardConflict(cause: unknown): boolean {
  const text = errorMessage(cause);
  return /已存在|拒绝覆盖|secret_already_filled/iu.test(text);
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard !== undefined &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy selection copy below.
  }
  let textarea: HTMLTextAreaElement | null = null;
  try {
    if (typeof document === 'undefined') return false;
    textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    return typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  } catch {
    return false;
  } finally {
    textarea?.remove();
  }
}

function activityVisual(kind: MigrationActivityItem['kind']): {
  tone: 'success' | 'accent' | 'warning' | 'danger';
  icon: 'check_circle' | 'progress_activity' | 'warning' | 'error' | null;
} {
  switch (kind) {
    case 'workflow_created':
    case 'draft_updated':
    case 'secret_imported':
    case 'trial_succeeded':
      return { tone: 'success', icon: 'check_circle' };
    case 'trial_started':
    case 'trial_step':
      return { tone: 'accent', icon: 'progress_activity' };
    case 'trial_waiting_human':
      return { tone: 'warning', icon: null };
    case 'trial_failed':
    case 'trial_circuit_open':
      return { tone: 'danger', icon: 'error' };
    case 'connected':
    default:
      return { tone: 'accent', icon: 'progress_activity' };
  }
}

function ActivityRow(props: { item: MigrationActivityItem }) {
  const visual = activityVisual(props.item.kind);
  const iconClass =
    visual.tone === 'success'
      ? 'text-success'
      : visual.tone === 'warning'
        ? 'text-warning'
        : visual.tone === 'danger'
          ? 'text-danger'
          : 'text-accent animate-spin';
  return (
    <div
      data-migration-activity-row="true"
      className="flex min-w-0 items-start justify-between gap-2.5 font-body-sm text-body-sm"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        {visual.icon === null ? (
          <span className="flex h-4 w-4 shrink-0 items-center justify-center">
            <span className="h-2 w-2 rounded-full bg-warning" />
          </span>
        ) : (
          <Icon name={visual.icon} size={16} className={`shrink-0 ${iconClass}`} />
        )}
        <span className="min-w-0 flex-1 break-words text-text-primary">{props.item.message}</span>
      </div>
      <span className="shrink-0 font-mono-sm text-mono-sm tabular-nums text-text-secondary">
        {formatClock(props.item.timestamp)}
      </span>
    </div>
  );
}

/** The two-step guidance card shared by the waiting (full) and active (compact) states. */
function GuidanceCard(props: {
  compact: boolean;
  copied: boolean;
  guideText: string | null;
  previewOpen: boolean;
  onCopy(): void;
  onTogglePreview(): void;
}) {
  const preview = props.guideText === null || props.guideText.trim() === ''
    ? '导入指导将在本次通道启动后生成；如需新的指导，请关闭通道后重新开启。'
    : props.guideText;
  return (
    <section
      data-migration-guidance={props.compact ? 'compact' : 'full'}
      className={
        props.compact
          ? 'space-y-space-sm rounded-xl border border-border bg-surface p-3.5'
          : 'space-y-4 rounded-xl border border-border bg-surface-sunken p-4'
      }
    >
      {props.compact ? (
        <p className="font-body-sm text-body-sm text-text-secondary">
          已自动打开本机临时通道，将指导发给外部助手即可继续同步
        </p>
      ) : (
        <div className="space-y-3">
          <p className="font-body-md text-body-md font-medium text-text-primary">
            1. 已自动打开本机临时通道并生成导入指导
          </p>
          <button
            type="button"
            data-migration-copy-guide="primary"
            onClick={props.onCopy}
            className={`flex h-9 w-full items-center justify-center gap-2 rounded-lg px-4 font-label-md text-label-md transition-all active:scale-[0.99] ${
              props.copied
                ? 'border border-success/30 bg-success-soft text-success-ink'
                : 'bg-accent-solid text-white hover:bg-accent-solid-hover'
            }`}
          >
            <Icon name={props.copied ? 'check_circle' : 'content_copy'} size={16} />
            <span>{props.copied ? '✓ 已复制导入指导' : '复制导入指导'}</span>
          </button>
          <div>
            <button
              type="button"
              data-migration-toggle-preview="true"
              aria-expanded={props.previewOpen}
              onClick={props.onTogglePreview}
              className="inline-flex min-h-[28px] items-center gap-1 rounded-lg px-1.5 py-1 font-body-sm text-body-sm text-text-secondary transition-colors hover:text-text-primary"
            >
              <span>{props.previewOpen ? '▾' : '▸'}</span>
              <span>预览导入指导内容</span>
            </button>
            {props.previewOpen ? (
              <pre
                data-migration-guide-preview="true"
                className="mt-2 max-h-[280px] overflow-y-auto rounded-lg border border-border bg-surface p-2.5 whitespace-pre-wrap break-words font-mono-sm text-mono-sm leading-relaxed text-text-secondary"
              >
                {preview}
              </pre>
            ) : null}
          </div>
        </div>
      )}
      {props.compact ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            data-migration-copy-guide="compact"
            onClick={props.onCopy}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 font-label-md text-label-md transition-all active:scale-95 ${
              props.copied
                ? 'border border-success/30 bg-success-soft text-success-ink'
                : 'border border-border bg-surface text-text-primary hover:bg-surface-sunken'
            }`}
          >
            <Icon name={props.copied ? 'check_circle' : 'content_copy'} size={16} />
            <span>{props.copied ? '✓ 已复制导入指导' : '复制导入指导'}</span>
          </button>
          <button
            type="button"
            data-migration-toggle-preview="true"
            aria-expanded={props.previewOpen}
            onClick={props.onTogglePreview}
            className="inline-flex min-h-[28px] items-center gap-1 rounded-lg px-1.5 py-1 font-label-md text-label-md text-text-secondary transition-colors hover:text-text-primary"
          >
            <span>{props.previewOpen ? '▾' : '▸'}</span>
            <span>预览导入指导内容</span>
          </button>
        </div>
      ) : null}
      {props.compact && props.previewOpen ? (
        <div className="border-t border-border/60 pt-space-sm">
          <pre
            data-migration-guide-preview="true"
            className="max-h-[280px] overflow-y-auto rounded-lg bg-surface-sunken p-2.5 whitespace-pre-wrap break-words font-mono-sm text-mono-sm leading-relaxed text-text-secondary"
          >
            {preview}
          </pre>
        </div>
      ) : null}
      {props.compact ? null : (
        <>
          <div className="border-t border-border/70" />
          <div className="space-y-1.5">
            <p className="font-body-md text-body-md font-medium text-text-primary">
              2. 直接粘贴发给你正在跑旧工作流的外部 AI 助手，无需改配置、无需重启。
            </p>
            <p className="font-body-sm text-body-sm text-text-secondary">
              支持 Claude Code、Codex、Cursor、Orca 等外部助手
            </p>
          </div>
        </>
      )}
    </section>
  );
}

export function MigrationChannelDrawer(props: MigrationChannelDrawerProps) {
  const status = props.status;
  const enabled = status?.enabled === true;
  const closed = !enabled;
  const sessionKey = status?.createdAt ?? (enabled ? 'enabled' : 'closed');

  const [copied, setCopied] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  const [rowStates, setRowStates] = useState<Record<string, SecretRowUiState>>({});
  const [localReady, setLocalReady] = useState<Record<string, MigrationSecretRow>>({});
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = useState<ConfirmOverwriteState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    };
  }, []);

  // A fresh channel session (or closing it) clears every ephemeral per-session UI state.
  useEffect(() => {
    setCopied(false);
    setPreviewOpen(false);
    setLocalError(null);
    setActionBusy(null);
    setResetBusy(false);
    setRowStates({});
    setLocalReady({});
    setClipboardNotice(null);
    setConfirmOverwrite(null);
    setConfirmBusy(false);
    setConfirmError(null);
    if (copyTimer.current !== null) {
      clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  }, [sessionKey]);

  const pendingRows = useMemo(
    () =>
      (props.pendingSecrets ?? []).filter(
        (row) => localReady[row.key] === undefined,
      ),
    [props.pendingSecrets, localReady],
  );
  const readyRows = useMemo(() => {
    const merged = new Map<string, MigrationSecretRow>();
    for (const row of props.readySecrets ?? []) merged.set(row.key, row);
    for (const row of Object.values(localReady)) merged.set(row.key, row);
    return Array.from(merged.values());
  }, [props.readySecrets, localReady]);
  const showSecrets = pendingRows.length > 0 || readyRows.length > 0;

  const activities = useMemo(
    () =>
      (status?.recentActivities ?? []).filter((item) => item.kind !== 'connected').slice(-5),
    [status?.recentActivities],
  );
  const migratedWorkflows = status?.migratedWorkflows ?? [];
  const latestWorkflow =
    migratedWorkflows.length === 0 ? null : migratedWorkflows[migratedWorkflows.length - 1] ?? null;
  const hasMigrationActivity = migratedWorkflows.length > 0 || activities.length > 0;
  const waiting =
    enabled &&
    !hasMigrationActivity &&
    (status?.activeTrialCount ?? 0) === 0 &&
    status?.trialCircuitOpen !== true;

  const scopeLabel =
    status?.scope.mode === 'locked_workflow'
      ? `当前工作流：${props.scopeWorkflowName ?? status.scope.graphId}`
      : SCOPE_CREATE_ONLY_LABEL;

  const updateRow = (key: string, patch: Partial<SecretRowUiState>): void => {
    setRowStates((current) => {
      const base: SecretRowUiState = current[key] ?? { input: '', busy: null, error: null };
      return { ...current, [key]: { ...base, ...patch } };
    });
  };

  const markReady = (row: MigrationSecretRow, targetKey: string): void => {
    const nextKey = targetKey.trim() === '' ? row.key : targetKey;
    setLocalReady((current) => ({
      ...current,
      [nextKey]: {
        key: nextKey,
        ...(row.description === undefined ? {} : { description: row.description }),
        ...(row.version === undefined ? {} : { version: row.version }),
        ...(row.graphId === undefined ? {} : { graphId: row.graphId }),
        status: 'ready',
      },
    }));
  };

  const handleCopyGuide = async (): Promise<void> => {
    const startSessionKey = sessionKeyRef.current;
    const text = props.guideText ?? '';
    if (text.trim() === '') {
      setLocalError('暂无导入指导可复制，请关闭通道后重新开启以生成新的导入指导。');
      return;
    }
    setLocalError(null);
    const ok = await copyTextToClipboard(text);
    if (!ok) {
      if (mountedRef.current && sessionKeyRef.current === startSessionKey) {
        setLocalError('复制失败，请展开预览后手动复制导入指导。');
      }
      return;
    }
    if (!mountedRef.current || sessionKeyRef.current !== startSessionKey) return;
    setCopied(true);
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => {
      copyTimer.current = null;
      if (mountedRef.current) setCopied(false);
    }, 2000);
  };

  const runAction = async (label: string, action: () => Promise<void> | void): Promise<void> => {
    if (actionBusy !== null || props.busy === true) return;
    setLocalError(null);
    setActionBusy(label);
    try {
      await action();
    } catch (cause) {
      if (mountedRef.current) setLocalError(errorMessage(cause));
    } finally {
      if (mountedRef.current) setActionBusy(null);
    }
  };

  const handleResetCircuit = async (): Promise<void> => {
    if (resetBusy || props.busy === true) return;
    setLocalError(null);
    setResetBusy(true);
    try {
      await props.onResetCircuit();
    } catch (cause) {
      if (mountedRef.current) setLocalError(errorMessage(cause));
    } finally {
      if (mountedRef.current) setResetBusy(false);
    }
  };

  const handleClipboardImport = async (row: MigrationSecretRow): Promise<void> => {
    const startSessionKey = sessionKeyRef.current;
    const current = rowStates[row.key];
    if (current?.busy === 'clipboard' || current?.busy === 'submit') return;
    updateRow(row.key, { busy: 'clipboard', error: null });
    setClipboardNotice(null);
    try {
      const result = await props.onImportFromClipboard(row.key, row.graphId);
      if (!mountedRef.current || sessionKeyRef.current !== startSessionKey) return;
      if (result === null) {
        updateRow(row.key, { busy: null, error: '当前环境不支持从剪贴板安全导入，请手动输入密钥。' });
        return;
      }
      markReady(row, result.targetKey);
      updateRow(row.key, { busy: null, input: '', error: null });
      if (result.clipboardStillContainsSecret) setClipboardNotice(CLIPBOARD_CLEAR_HINT);
    } catch (cause) {
      if (!mountedRef.current || sessionKeyRef.current !== startSessionKey) return;
      const message = errorMessage(cause);
      if (isClipboardConflict(cause)) {
        updateRow(row.key, {
          busy: null,
          error: `${message} 如需覆盖，请在输入框填入新值后按回车确认。`,
        });
      } else {
        updateRow(row.key, { busy: null, error: message });
      }
    }
  };

  const handleSubmitManual = async (row: MigrationSecretRow): Promise<void> => {
    const startSessionKey = sessionKeyRef.current;
    const current = rowStates[row.key];
    if (current?.busy === 'clipboard' || current?.busy === 'submit') return;
    const value = current?.input ?? '';
    if (value === '') {
      updateRow(row.key, { error: '请输入密钥内容后再提交。' });
      return;
    }
    updateRow(row.key, { busy: 'submit', error: null });
    setClipboardNotice(null);
    try {
      const result = await props.onSubmitSecret({
        targetKey: row.key,
        value,
        ...(row.version === undefined ? {} : { expectedVersion: row.version }),
        ...(row.description === undefined ? {} : { description: row.description }),
        ...(row.graphId === undefined ? {} : { graphId: row.graphId }),
      });
      if (!mountedRef.current || sessionKeyRef.current !== startSessionKey) return;
      if (result.ok) {
        markReady(row, result.variable.key);
        updateRow(row.key, { busy: null, input: '', error: null });
          return;
      }
      updateRow(row.key, { busy: null, error: null });
      if (result.reason === 'exists') {
        setConfirmError(null);
        setConfirmOverwrite({
          key: row.key,
          value,
          ...(result.variable?.version === undefined
            ? row.version === undefined
              ? {}
              : { expectedVersion: row.version }
            : { expectedVersion: result.variable.version }),
          ...(row.description === undefined ? {} : { description: row.description }),
          ...(row.graphId === undefined ? {} : { graphId: row.graphId }),
          message: result.message,
        });
        return;
      }
      updateRow(row.key, { error: result.message });
      if (result.reason === 'conflict') props.onRefreshSecrets?.();
    } catch (cause) {
      if (mountedRef.current && sessionKeyRef.current === startSessionKey) {
        updateRow(row.key, { busy: null, error: errorMessage(cause) });
      }
    }
  };

  const handleConfirmOverwrite = async (): Promise<void> => {
    const startSessionKey = sessionKeyRef.current;
    const target = confirmOverwrite;
    if (target === null || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const result = await props.onSubmitSecret({
        targetKey: target.key,
        value: target.value,
        ...(target.expectedVersion === undefined
          ? {}
          : { expectedVersion: target.expectedVersion }),
        ...(target.description === undefined ? {} : { description: target.description }),
        ...(target.graphId === undefined ? {} : { graphId: target.graphId }),
        allowOverwrite: true,
      });
      if (!mountedRef.current || sessionKeyRef.current !== startSessionKey) return;
      if (result.ok) {
        markReady(
          {
            key: target.key,
            ...(target.description === undefined ? {} : { description: target.description }),
            ...(target.graphId === undefined ? {} : { graphId: target.graphId }),
          },
          result.variable.key,
        );
        updateRow(target.key, { busy: null, input: '', error: null });
        setConfirmOverwrite(null);
        setConfirmBusy(false);
          return;
      }
      setConfirmBusy(false);
      setConfirmError(result.message);
      if (result.reason === 'conflict') props.onRefreshSecrets?.();
    } catch (cause) {
      if (!mountedRef.current || sessionKeyRef.current !== startSessionKey) return;
      setConfirmBusy(false);
      setConfirmError(errorMessage(cause));
    }
  };

  const busy = actionBusy !== null || props.busy === true;
  const primaryLabel = closed
    ? '重新开启迁移通道'
    : copied
      ? '✓ 已复制导入指导'
      : '复制导入指导';
  const primaryDisabled = status === null || busy;
  const onPrimary = (): void => {
    if (closed) {
      void runAction('start', () => props.onStartChannel());
    } else {
      void handleCopyGuide();
    }
  };
  const footerLeft = enabled ? (
    <button
      type="button"
      data-migration-stop-channel="true"
      disabled={busy}
      onClick={() => void runAction('stop', () => props.onStopChannel())}
      className="h-8 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
    >
      {actionBusy === 'stop' ? '正在关闭…' : '关闭通道'}
    </button>
  ) : undefined;

  const errorBanner = props.error ?? localError;

  return (
    <>
      <SideFormDrawer
        title="从外部助手迁移"
        titleId="migration-channel-drawer-title"
        onClose={props.onClose}
        footerLeft={footerLeft}
        cancelLabel="关闭"
        primaryLabel={primaryLabel}
        onPrimary={onPrimary}
        primaryDisabled={primaryDisabled}
      >
        {status === null ? (
          errorBanner !== null && errorBanner !== undefined && errorBanner !== '' ? (
            <div
              data-migration-error="true"
              className="rounded-lg border border-danger/30 bg-danger-soft/70 px-3 py-2 font-body-sm text-body-sm text-danger-ink"
            >
              {errorBanner}
            </div>
          ) : props.loading === true ? (
            <div
              data-migration-loading="true"
              className="flex items-start gap-3 rounded-xl border border-border bg-surface p-4"
            >
              <span className="mt-1.5 h-2 w-2 shrink-0 animate-pulse rounded-full bg-accent-solid" />
              <div className="space-y-1">
                <p className="font-body-md text-body-md font-medium text-text-primary">
                  正在读取迁移通道状态…
                </p>
                <p className="font-body-sm text-body-sm text-text-secondary">
                  请稍候，通道就绪后会自动显示导入指导
                </p>
              </div>
            </div>
          ) : (
            <div
              data-migration-empty="true"
              className="space-y-2 rounded-xl border border-border bg-surface p-4 text-center"
            >
              <p className="font-title-md text-title-md text-text-primary">本机迁移通道不可用</p>
              <p className="font-body-sm text-body-sm text-text-secondary">
                请确认当前运行在 SecondLoop 桌面端，或重新开启迁移通道后再试。
              </p>
            </div>
          )
        ) : (
          <>
            {/* Compact status head */}
            <div className="flex items-center justify-between gap-2">
              {enabled ? (
                <div
                  data-migration-status="enabled"
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-success-soft px-2.5 py-1 font-label-sm text-label-sm text-success-ink"
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success animate-pulse-dot" />
                  <span>通道已开启 · 重启自动关闭</span>
                </div>
              ) : (
                <div
                  data-migration-status="closed"
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-surface-sunken px-2.5 py-1 font-label-sm text-label-sm text-text-secondary"
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-text-muted" />
                  <span>通道已关闭</span>
                </div>
              )}
              {enabled ? (
                <span
                  data-migration-scope={status.scope.mode}
                  title={scopeLabel}
                  className="min-w-0 max-w-[210px] truncate rounded-lg bg-surface-sunken px-2 py-1 font-label-sm text-label-sm text-text-secondary"
                >
                  {scopeLabel}
                </span>
              ) : null}
            </div>

            {errorBanner !== null && errorBanner !== undefined && errorBanner !== '' ? (
              <div
                data-migration-error="true"
                className="rounded-lg border border-danger/30 bg-danger-soft/70 px-3 py-2 font-body-sm text-body-sm text-danger-ink"
              >
                {errorBanner}
              </div>
            ) : null}

            {enabled && props.secretsWarning ? (
              <p
                data-migration-secrets-warning="true"
                className="rounded-lg border border-warning/30 bg-warning-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-warning-ink"
              >
                {props.secretsWarning}
              </p>
            ) : null}

            {closed ? (
              <>
                {/* M4: closed state explanation card */}
                <section
                  data-migration-closed-card="true"
                  className="flex flex-col items-center rounded-xl border border-border bg-surface px-6 py-8 text-center"
                >
                  <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-surface-sunken text-text-secondary">
                    <Icon name="close" size={24} />
                  </div>
                  <h2 className="mb-2 font-headline-sm text-headline-sm text-text-primary">
                    本机迁移通道已关闭
                  </h2>
                  <p className="max-w-[360px] font-body-md text-body-md leading-relaxed text-text-secondary">
                    外部助手已无法继续写入当前软件。已迁移到 SecondLoop 的工作流和密钥不受影响，随时可重新开启通道继续搬迁。
                  </p>
                </section>

                {latestWorkflow === null ? null : (
                  <div className="flex flex-col gap-2">
                    <span className="font-label-sm text-label-sm text-text-secondary">上次迁移</span>
                    <button
                      type="button"
                      data-migration-open-workflow={latestWorkflow.graphId}
                      onClick={() => props.onOpenWorkflow(latestWorkflow.graphId)}
                      className="flex min-h-[42px] w-full items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-left transition-colors hover:bg-surface-sunken"
                    >
                      <span className="min-w-0 truncate font-body-md text-body-md text-text-primary">
                        {latestWorkflow.title} · 已同步 {latestWorkflow.stepCount} 个步骤
                      </span>
                      <span className="inline-flex shrink-0 items-center whitespace-nowrap px-1.5 py-1 font-label-md text-label-md text-accent-ink">
                        打开画布 →
                      </span>
                    </button>
                  </div>
                )}
              </>
            ) : (
              <>
                <GuidanceCard
                  compact={!waiting}
                  copied={copied}
                  guideText={props.guideText}
                  previewOpen={previewOpen}
                  onCopy={() => void handleCopyGuide()}
                  onTogglePreview={() => setPreviewOpen((open) => !open)}
                />

                {/* Real-time migration activity */}
                <section className="space-y-2.5">
                  {waiting ? (
                    <>
                      <h2 className="font-label-md text-label-md font-semibold text-text-primary">
                        实时迁移动态
                      </h2>
                      <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface-raised p-4">
                        <div className="flex items-start gap-3">
                          <span className="mt-1.5 h-2 w-2 shrink-0 animate-pulse rounded-full bg-accent-solid" />
                          <div className="space-y-1">
                            <p className="font-body-md text-body-md font-medium text-text-primary">
                              正在等待外部助手接入…
                            </p>
                            <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
                              将导入指导发给外部助手后，新工作流和试跑进度会自动出现在这里
                            </p>
                          </div>
                        </div>
                      </div>
                    </>
                  ) : (
                    <div
                      data-migration-activity-card="true"
                      className="flex flex-col gap-3 rounded-xl border border-border bg-surface-raised p-4"
                    >
                      <div
                        data-migration-activity-header="true"
                        className="flex items-center justify-between gap-2"
                      >
                        <h2 className="font-title-md text-title-md text-text-primary">
                          实时迁移动态
                        </h2>
                        <span className="inline-flex shrink-0 items-center gap-1 font-label-sm text-label-sm text-success-ink">
                          <span className="h-1.5 w-1.5 rounded-full bg-success" />
                          外部助手已连接
                        </span>
                      </div>

                      {status.trialCircuitOpen === true ? (
                        <div
                          data-migration-circuit="true"
                          className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning-soft/60 px-3 py-2"
                        >
                          <div className="flex items-start gap-2 font-body-sm text-body-sm text-warning-ink">
                            <Icon name="warning" size={15} className="mt-0.5 shrink-0" />
                            <span className="min-w-0 break-words">
                              {status.trialCircuitReason ??
                                '外部试跑已触及熔断上限，修复问题后可重置并继续试跑。'}
                            </span>
                          </div>
                          <div className="flex justify-end">
                            <button
                              type="button"
                              data-migration-reset-circuit="true"
                              disabled={resetBusy || busy}
                              onClick={() => void handleResetCircuit()}
                              className="h-7 rounded-lg bg-accent-solid px-2.5 font-label-sm text-label-sm text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
                            >
                              {resetBusy ? '正在重置…' : '重置并继续试跑'}
                            </button>
                          </div>
                        </div>
                      ) : null}

                      {activities.length === 0 ? (
                        <p className="font-body-sm text-body-sm text-text-secondary">
                          正在同步迁移进度…
                        </p>
                      ) : (
                        <div className="space-y-2.5 pl-1">
                          {activities.map((item) => (
                            <ActivityRow key={item.id} item={item} />
                          ))}
                        </div>
                      )}

                      {latestWorkflow === null ? null : (
                        <button
                          type="button"
                          data-migration-open-workflow={latestWorkflow.graphId}
                          onClick={() => props.onOpenWorkflow(latestWorkflow.graphId)}
                          className="flex min-h-[36px] w-full items-center justify-between gap-2 rounded-xl border border-border bg-surface-raised px-3 py-2 text-left transition-colors hover:bg-surface-sunken"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <Icon name="account_tree" size={17} className="shrink-0 text-accent" />
                            <span className="min-w-0 truncate font-label-md text-label-md text-text-primary">
                              {latestWorkflow.title}（{latestWorkflow.stepCount} 个步骤）
                            </span>
                          </div>
                          <span className="shrink-0 whitespace-nowrap font-label-md text-label-md text-accent-ink">
                            前往画布 →
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                </section>

                {showSecrets ? (
                  <section
                    data-migration-secrets="true"
                    className="space-y-3 rounded-xl border border-border bg-surface-raised p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="font-title-md text-title-md text-text-primary">待补齐密钥</h2>
                      {pendingRows.length > 0 ? (
                        <span className="rounded-lg bg-warning-soft px-2 py-0.5 font-label-sm text-label-sm text-warning-ink">
                          {pendingRows.length} 项待填
                        </span>
                      ) : null}
                    </div>

                    {pendingRows.map((row) => {
                      const ui = rowStates[row.key] ?? { input: '', busy: null, error: null };
                      const rowBusy = ui.busy !== null || busy;
                      return (
                        <div
                          key={row.key}
                          data-migration-secret-row={row.key}
                          className="space-y-2 border-b border-border/60 pb-3"
                        >
                          <div
                            data-migration-secret-heading="true"
                            className="flex min-w-0 flex-col gap-0.5"
                          >
                            <span
                              data-migration-secret-key="true"
                              className="min-w-0 break-all font-mono-md text-mono-md text-text-primary"
                            >
                              {row.key}
                            </span>
                            <span
                              data-migration-secret-description="true"
                              className="min-w-0 break-words font-body-sm text-body-sm text-text-secondary"
                            >
                              {row.description ?? '迁移工作流所需密钥'}
                            </span>
                          </div>
                          <div className="flex items-center gap-2">
                            <input
                              type="password"
                              aria-label={`${row.key} 密钥（按回车确认填入）`}
                              placeholder="粘贴或输入密钥"
                              value={ui.input}
                              disabled={rowBusy}
                              onChange={(event) => updateRow(row.key, { input: event.target.value, error: null })}
                              onKeyDown={(event) => {
                                if (event.key !== 'Enter') return;
                                event.preventDefault();
                                void handleSubmitManual(row);
                              }}
                              className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-surface-raised px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
                            />
                            <button
                              type="button"
                              data-migration-clipboard-import={row.key}
                              disabled={rowBusy}
                              onClick={() => void handleClipboardImport(row)}
                              className="h-8 shrink-0 whitespace-nowrap rounded-lg bg-accent-solid px-2.5 font-label-md text-label-md text-white transition-all hover:bg-accent-solid-hover active:scale-95 disabled:opacity-40"
                            >
                              {ui.busy === 'clipboard' ? '正在读取剪贴板…' : '从剪贴板安全粘贴'}
                            </button>
                          </div>
                          {ui.error === null || ui.error === '' ? null : (
                            <p className="font-body-sm text-body-sm text-danger-ink break-words">
                              {ui.error}
                            </p>
                          )}
                        </div>
                      );
                    })}

                    {readyRows.map((row) => (
                      <div
                        key={row.key}
                        data-migration-secret-ready={row.key}
                        className="flex items-center justify-between gap-2"
                      >
                        <div
                          data-migration-secret-heading="true"
                          className="flex min-w-0 flex-1 flex-col gap-0.5"
                        >
                          <div
                            data-migration-secret-key="true"
                            className="min-w-0 break-all font-mono-md text-mono-md text-text-primary"
                          >
                            {row.key}
                          </div>
                          <div
                            data-migration-secret-description="true"
                            className="min-w-0 break-words font-body-sm text-body-sm text-text-secondary"
                          >
                            {row.description ?? '迁移工作流所需密钥'}
                          </div>
                        </div>
                        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-success-soft px-2 py-0.5 font-label-sm text-label-sm text-success-ink">
                          ✓ 已就绪
                        </span>
                      </div>
                    ))}

                    {clipboardNotice === null ? null : (
                      <p
                        data-migration-clipboard-notice="true"
                        className="rounded-lg border border-warning/30 bg-warning-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-warning-ink"
                      >
                        {clipboardNotice}
                      </p>
                    )}

                    <div className="flex items-center gap-1.5 pt-1 font-body-sm text-body-sm text-text-secondary">
                      <Icon name="verified_user" size={14} />
                      <span>{LOCAL_ENCRYPT_HINT}</span>
                    </div>
                  </section>
                ) : null}
              </>
            )}
          </>
        )}
      </SideFormDrawer>

      {confirmOverwrite === null ? null : (
        <ConfirmDialog
          title="覆盖已有密钥"
          message={`密钥「${confirmOverwrite.key}」已存在。${confirmOverwrite.message} 覆盖后外部助手与后续运行会改用新值。`}
          confirmLabel="覆盖密钥"
          tone="default"
          busy={confirmBusy}
          error={confirmError}
          onConfirm={() => void handleConfirmOverwrite()}
          onCancel={() => {
            if (confirmBusy) return;
            setConfirmOverwrite(null);
            setConfirmError(null);
          }}
        />
      )}
    </>
  );
}
