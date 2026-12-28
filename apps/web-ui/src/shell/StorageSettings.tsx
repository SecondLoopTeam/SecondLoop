import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  cleanupStorage,
  getStorageRetention,
  getStorageUsage,
  putStorageRetention,
} from '../api.js';
import type { StorageRetention, StorageUsage } from '../api.js';
import { Icon } from '../icons/Icon.js';

/**
 * 设置中心 · 存储与清理 (Issue #52 阶段A).
 *
 * Pixel-for-pixel restoration of Stitch screen `3e5ffb460f3c4a3a83122d2b76eb3abc`: a
 * three-card usage summary with a multi-segment bar, the automatic-retention policy controls,
 * and two manual cleanup actions that report how much space they freed. Every colour comes
 * from the shared semantic tokens, so the dark theme is the same markup with the `.dark`
 * tokens swapped in — no second copy of the design.
 *
 * The live numbers (footprint, run count, retention values) are read from the frozen API
 * contract; nothing here is faked. When a read fails the section says so and offers a retry
 * rather than showing `0 B` as if that were the truth.
 */

/** Render a byte count the way the design does: a 1-decimal GB / MB, or KB / B below that. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / 1024 ** 2;
  if (mb >= 1) return `${Math.round(mb)} MB`;
  const kb = bytes / 1024;
  if (kb >= 1) return `${Math.round(kb)} KB`;
  return `${Math.round(bytes)} B`;
}

/**
 * The notice shown when a cleanup action is attempted while auto-cleanup is off.
 *
 * The backend gates BOTH prune sweeps on `autoPruneEnabled`: with the master switch off, a
 * manual "clean now" is a lazy no-op, so the UI must say so rather than reporting "0 B freed"
 * as if the store were already empty. `null` means cleanup may proceed.
 */
export function autoPruneCleanupNotice(autoPruneEnabled: boolean | undefined): string | null {
  return autoPruneEnabled === true
    ? null
    : '自动清理未启用，清理操作不会删除任何记录；请先打开「启用自动清理」';
}

interface RetentionPreset {
  label: string;
  keepLastN: number;
  keepDays: number;
}

const RETENTION_PRESETS: readonly RetentionPreset[] = [
  { label: '保留最近 50 次或 30 天（默认）', keepLastN: 50, keepDays: 30 },
  { label: '保留最近 100 次或 60 天', keepLastN: 100, keepDays: 60 },
  { label: '保留最近 20 次或 14 天', keepLastN: 20, keepDays: 14 },
];

const SUCCESS_TTL_OPTIONS: readonly { label: string; hours: number }[] = [
  { label: '成功运行后 24 小时回收', hours: 24 },
  { label: '成功运行后 12 小时回收', hours: 12 },
  { label: '成功运行后立即回收', hours: 0 },
];

const FAIL_TTL_OPTIONS: readonly { label: string; hours: number }[] = [
  { label: '失败运行后 7 天回收', hours: 168 },
  { label: '失败运行后 3 天回收', hours: 72 },
  { label: '失败运行后 14 天回收', hours: 336 },
];

const SELECT_CLASS =
  'h-[30px] rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary outline-none focus:border-accent focus:ring-2 focus:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-50';

function UsageCard(props: { title: string; value: string; badge?: string; sub?: string }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface-sunken/50 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-label-md text-label-md text-text-secondary">{props.title}</span>
        {props.badge === undefined ? null : (
          <span className="inline-flex items-center rounded bg-success-soft px-1.5 py-0.5 font-label-sm text-label-sm text-success-ink">
            {props.badge}
          </span>
        )}
      </div>
      <div className="flex items-baseline gap-2">
        <span className="font-mono-md text-[24px] font-semibold leading-8 text-text-primary">
          {props.value}
        </span>
        {props.sub === undefined ? null : (
          <span className="font-body-sm text-body-sm text-text-secondary">{props.sub}</span>
        )}
      </div>
    </div>
  );
}

export function StorageSettings() {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [retention, setRetention] = useState<StorageRetention | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState<'temp_dirs' | 'expired_runs' | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [nextUsage, nextRetention] = await Promise.all([
        getStorageUsage(),
        getStorageRetention(),
      ]);
      setUsage(nextUsage);
      setRetention(nextRetention);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const persist = useCallback(
    async (patch: Partial<StorageRetention>) => {
      if (retention === null) return;
      // Optimistic: the control flips immediately, then reconciles with the server's echo.
      const optimistic = { ...retention, ...patch };
      setRetention(optimistic);
      setSaving(true);
      setError(null);
      try {
        // Submit the *whole* current policy, not just the changed field (Issue #52 P1-3). On
        // the first save the server INSERTs a fresh row and any omitted field falls back to
        // its null / `false` defaults — so a lone `{ autoPruneEnabled: true }` would silently
        // clear the keep window and flip 「永久保留」 off. Sending every field keeps the form
        // intact across that first opt-in.
        const full: StorageRetention = {
          keepLastN: optimistic.keepLastN,
          keepDays: optimistic.keepDays,
          permanent: optimistic.permanent,
          autoPruneEnabled: optimistic.autoPruneEnabled === true,
          workdirSuccessTtlHours: optimistic.workdirSuccessTtlHours ?? 24,
          workdirFailTtlHours: optimistic.workdirFailTtlHours ?? 168,
        };
        const saved = await putStorageRetention(full);
        setRetention(saved);
      } catch (cause) {
        setRetention(retention);
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setSaving(false);
      }
    },
    [retention],
  );

  const runCleanup = useCallback(
    async (mode: 'temp_dirs' | 'expired_runs') => {
      // Both prune sweeps are inert until auto-cleanup is opted in; make that explicit
      // instead of firing a request that removes nothing.
      const notice = autoPruneCleanupNotice(retention?.autoPruneEnabled);
      if (notice !== null) {
        setFeedback(notice);
        return;
      }
      setCleaning(mode);
      setError(null);
      try {
        const result = await cleanupStorage(mode);
        const label = mode === 'temp_dirs' ? '已清理已结束的临时目录' : '已按规则清理过期记录';
        setFeedback(`${label}，释放 ${formatBytes(result.bytesFreed ?? result.freedBytes ?? 0)}`);
        // The footprint changed; re-read it rather than guessing the new totals.
        setUsage(await getStorageUsage());
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setCleaning(null);
      }
    },
    [retention],
  );

  // Accept either the frozen-contract field names or the self-host route's names.
  const artifactsBytes = usage?.artifactsBytes ?? usage?.artifactBytes ?? 0;
  const workdirsBytes = usage?.workdirsBytes ?? usage?.tempWorkdirBytes ?? 0;
  const runCount = usage?.runCount ?? usage?.historyRuns ?? 0;

  const bar = useMemo(() => {
    const artifacts = artifactsBytes;
    const workdirs = workdirsBytes;
    const used = artifacts + workdirs;
    // There is no disk-total in the contract, so the bar shows the *composition* of this
    // app's footprint: the two used slices split the left half, the remaining half stands in
    // for free space (with no invented byte number in the legend).
    const half = used > 0 ? used : 1;
    return {
      artifactsPct: used > 0 ? (artifacts / half) * 50 : 0,
      workdirsPct: used > 0 ? (workdirs / half) * 50 : 0,
    };
  }, [artifactsBytes, workdirsBytes]);

  const presetIndex = useMemo(() => {
    if (retention === null) return -1;
    const index = RETENTION_PRESETS.findIndex(
      (preset) =>
        preset.keepLastN === retention.keepLastN && preset.keepDays === retention.keepDays,
    );
    return index;
  }, [retention]);

  if (loading) {
    return (
      <div className="flex flex-col gap-4" data-storage-settings="loading">
        <p className="font-body-sm text-body-sm text-text-secondary">正在读取本机存储占用…</p>
      </div>
    );
  }

  const artifactsLabel = formatBytes(artifactsBytes);
  const workdirsLabel = formatBytes(workdirsBytes);

  return (
    <div className="flex flex-col gap-4 pb-16" data-storage-settings="true">
      <div className="flex flex-col gap-1">
        <h2 className="font-headline-md text-headline-md text-text-primary">存储与清理</h2>
        <p className="font-body-sm text-body-sm text-text-secondary">
          管理本机工作流运行产物、临时沙盒目录及自动保留策略
        </p>
      </div>

      {error === null ? null : (
        <div className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger-soft/50 px-3 py-2 font-body-sm text-body-sm text-danger-ink">
          <Icon name="error" size={15} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" className="shrink-0 underline" onClick={() => void load()}>
            重试
          </button>
        </div>
      )}

      {/* 区块一：本机空间占用概览 */}
      <section className="flex flex-col gap-2">
        <h3 className="font-title-md text-title-md text-text-primary">本机空间占用概览</h3>
        <div className="flex flex-col gap-4 rounded-xl border border-border bg-surface-raised p-3">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <UsageCard title="正式产物与日志" value={artifactsLabel} />
            <UsageCard title="临时沙盒目录" value={workdirsLabel} badge="可安全清理" />
            <UsageCard
              title="历史运行总数"
              value={`${runCount} 次`}
            />
          </div>
          <div className="flex flex-col gap-2">
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-surface-sunken">
              <div
                className="h-full bg-accent-solid"
                style={{ width: `${bar.artifactsPct}%` }}
                title={`正式产物与日志 ${artifactsLabel}`}
              />
              <div
                className="h-full bg-warning transition-all duration-300"
                style={{ width: `${bar.workdirsPct}%` }}
                title={`临时沙盒目录 ${workdirsLabel}`}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 font-body-sm text-body-sm text-text-secondary">
              <div className="flex flex-wrap items-center gap-4">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-accent-solid" />
                  <span>正式产物与日志 ({artifactsLabel})</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-warning" />
                  <span>临时沙盒目录 ({workdirsLabel})</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full border border-border bg-surface-sunken" />
                  <span>剩余可用空间</span>
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 区块二：自动保留策略 */}
      <section className="flex flex-col gap-2">
        <h3 className="font-title-md text-title-md text-text-primary">自动保留策略</h3>
        <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-surface-raised p-3">
          <div className="flex flex-col gap-2.5 pb-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-col gap-0.5">
                <span className="font-label-md text-label-md text-text-primary">启用自动清理</span>
                <span className="font-body-sm text-body-sm text-text-secondary">
                  默认关闭；开启后才会按下方策略自动删除过期运行与临时沙盒目录
                </span>
              </div>
              <label className="inline-flex cursor-pointer select-none items-center gap-2">
                <input
                  type="checkbox"
                  aria-label="启用自动清理"
                  className="peer sr-only"
                  checked={retention?.autoPruneEnabled === true}
                  disabled={retention === null || saving}
                  onChange={(event) => {
                    // P2 (Issue #52 stage B): toggling the switch makes the leftover
                    // 「自动清理未启用…」 cleanup notice stale — clear it at once instead of
                    // leaving it under the switch until the next cleanup attempt.
                    setFeedback((current) =>
                      current !== null && current.startsWith('自动清理未启用') ? null : current,
                    );
                    void persist({ autoPruneEnabled: event.target.checked });
                  }}
                />
                <span className="relative h-[18px] w-8 rounded-full bg-border transition-colors after:absolute after:left-[2px] after:top-[2px] after:h-[14px] after:w-[14px] after:rounded-full after:bg-white after:transition-all peer-checked:bg-accent-solid peer-checked:after:translate-x-[14px] peer-focus-visible:ring-2 peer-focus-visible:ring-focus-ring" />
                <span className="font-label-md text-label-md text-text-secondary">
                  {retention?.autoPruneEnabled === true ? '已启用' : '已关闭'}
                </span>
              </label>
            </div>
            {retention?.autoPruneEnabled === true ? null : (
              <p
                data-auto-prune-off="true"
                className="rounded-lg bg-warning-soft/60 px-2.5 py-1.5 font-body-sm text-body-sm text-warning-ink"
              >
                自动清理已关闭：不会自动删除任何运行或临时目录，下方「立即清理」也不会生效。
              </p>
            )}
          </div>
          <div className="flex flex-col gap-2.5 pb-3 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="font-label-md text-label-md text-text-primary">
                单工作流运行记录保留
              </span>
              <div className="flex flex-wrap items-center gap-4">
                <select
                  aria-label="运行记录保留策略"
                  className={SELECT_CLASS}
                  disabled={retention === null || saving || retention.permanent}
                  value={presetIndex < 0 ? '' : String(presetIndex)}
                  onChange={(event) => {
                    const preset = RETENTION_PRESETS[Number(event.target.value)];
                    if (preset === undefined) return;
                    void persist({ keepLastN: preset.keepLastN, keepDays: preset.keepDays });
                  }}
                >
                  {presetIndex < 0 ? <option value="">自定义策略</option> : null}
                  {RETENTION_PRESETS.map((preset, index) => (
                    <option key={preset.label} value={String(index)}>
                      {preset.label}
                    </option>
                  ))}
                </select>
                <label className="inline-flex cursor-pointer select-none items-center gap-2">
                  <input
                    type="checkbox"
                    className="peer sr-only"
                    checked={retention?.permanent ?? false}
                    disabled={retention === null || saving}
                    onChange={(event) => void persist({ permanent: event.target.checked })}
                  />
                  <span className="relative h-[18px] w-8 rounded-full bg-border transition-colors after:absolute after:left-[2px] after:top-[2px] after:h-[14px] after:w-[14px] after:rounded-full after:bg-white after:transition-all peer-checked:bg-accent-solid peer-checked:after:translate-x-[14px] peer-focus-visible:ring-2 peer-focus-visible:ring-focus-ring" />
                  <span className="font-label-md text-label-md text-text-secondary">
                    切换为永久保留
                  </span>
                </label>
              </div>
            </div>
            <p className="font-body-sm text-body-sm text-text-secondary">
              ⭐ 已收藏锁定的运行不受自动过期清理影响
            </p>
          </div>
          <div className="flex flex-col gap-2.5 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="font-label-md text-label-md text-text-primary">
                临时沙盒工作目录自动回收
              </span>
              <div className="flex flex-wrap items-center gap-3">
                <select
                  aria-label="成功运行后临时目录回收"
                  className={SELECT_CLASS}
                  disabled={retention === null || saving}
                  value={String(retention?.workdirSuccessTtlHours ?? 24)}
                  onChange={(event) =>
                    void persist({ workdirSuccessTtlHours: Number(event.target.value) })
                  }
                >
                  {SUCCESS_TTL_OPTIONS.map((option) => (
                    <option key={option.hours} value={String(option.hours)}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="失败运行后临时目录回收"
                  className={SELECT_CLASS}
                  disabled={retention === null || saving}
                  value={String(retention?.workdirFailTtlHours ?? 168)}
                  onChange={(event) =>
                    void persist({ workdirFailTtlHours: Number(event.target.value) })
                  }
                >
                  {FAIL_TTL_OPTIONS.map((option) => (
                    <option key={option.hours} value={String(option.hours)}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <p className="font-body-sm text-body-sm text-text-secondary">
              仅清理临时浏览器与执行沙盒，正式产物与已入库日志不受影响
            </p>
          </div>
        </div>
      </section>

      {/* 区块三：手动立即清理 */}
      <section className="flex flex-col gap-2">
        <h3 className="font-title-md text-title-md text-text-primary">手动立即清理</h3>
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface-raised">
          <div className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-0.5">
              <span className="font-label-md text-label-md text-text-primary">
                清理已结束的临时沙盒目录
              </span>
              <span className="font-body-sm text-body-sm text-text-secondary">
                安全释放已完成或已终止运行的临时工作区缓存
              </span>
            </div>
            <button
              type="button"
              disabled={cleaning !== null}
              onClick={() => void runCleanup('temp_dirs')}
              className="h-8 shrink-0 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-60 active:scale-95"
            >
              {cleaning === 'temp_dirs'
                ? '正在清理…'
                : `一键清理已结束临时目录（预计释放 ${workdirsLabel}）`}
            </button>
          </div>
          <div className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-0.5">
              <span className="font-label-md text-label-md text-text-primary">
                按当前自动保留策略立即清理过期记录
              </span>
              <span className="font-body-sm text-body-sm text-text-secondary">
                自动跳过所有已收藏锁定的历史运行记录
              </span>
            </div>
            <button
              type="button"
              disabled={cleaning !== null}
              onClick={() => void runCleanup('expired_runs')}
              className="h-8 shrink-0 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-60 active:scale-95"
            >
              {cleaning === 'expired_runs' ? '正在清理…' : '立即按规则清理过期记录'}
            </button>
          </div>
          <div
            className={`flex items-center gap-2 bg-surface-sunken/40 px-4 py-2.5 font-body-sm text-body-sm ${
              feedback?.startsWith('自动清理未启用') === true ? 'text-warning-ink' : 'text-text-secondary'
            }`}
          >
            {feedback?.startsWith('自动清理未启用') === true ? (
              <Icon name="warning" size={15} className="text-warning-ink" />
            ) : (
              <Icon name="check_circle" size={15} className="text-success" />
            )}
            <span>{feedback ?? '尚未执行清理'}</span>
          </div>
        </div>
      </section>
    </div>
  );
}
