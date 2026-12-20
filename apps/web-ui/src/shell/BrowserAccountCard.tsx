import { useState } from 'react';
import type {
  BrowserAccountEnvironment,
  UpdateBrowserAccountMetadataParams,
} from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { describeBrowserError } from './browser-errors.js';

/**
 * One named website-account card (Issue #47 §3A / WP6).
 *
 * Metadata only: alias, purpose note, bound domains, status and usage. The card never shows
 * or accepts cookies / localStorage / tokens / ciphertext — the only way login state changes
 * is the interactive Live View login opened from the 重新登录 / 去登录 action.
 */
export interface BrowserAccountCardProps {
  account: BrowserAccountEnvironment;
  verifying: boolean;
  notice: { tone: 'success' | 'warning' | 'error'; text: string } | null;
  onVerify(): void;
  onLogin(): void;
  onDelete(): void;
  /** Clear the saved login state (keeps the account metadata); confirmed by the caller. */
  onRevoke(): void;
  onSaveMetadata(params: UpdateBrowserAccountMetadataParams): Promise<void>;
}

/** Turn a browser-route failure into operator-friendly Chinese with a retry hint. */
export function describeAccountError(error: unknown): string {
  const message = describeBrowserError(error);
  if (/failed to fetch|network\s*error|networkerror|load failed|fetch failed/iu.test(message)) {
    return '网络连接异常，请检查网络后重试。';
  }
  return message;
}

const STATUS_COPY: Record<
  'active' | 'expired' | 'pending_login' | 'verifying',
  { label: string; className: string; dot: string }
> = {
  active: {
    label: '有效',
    className: 'bg-success-soft text-success-ink',
    dot: 'bg-success',
  },
  expired: {
    label: '已过期',
    className: 'bg-warning-soft text-warning-ink',
    dot: 'bg-warning',
  },
  pending_login: {
    label: '待登录',
    className: 'bg-accent-soft text-accent-ink',
    dot: 'bg-accent',
  },
  verifying: {
    label: '检测中',
    className: 'bg-surface-sunken text-text-secondary',
    dot: 'bg-text-muted',
  },
};

const NOTICE_CLASS: Record<'success' | 'warning' | 'error', string> = {
  success: 'bg-success-soft/60 text-success-ink',
  warning: 'bg-warning-soft/60 text-warning-ink',
  error: 'bg-danger-soft/60 text-danger-ink',
};

const SECONDARY_BUTTON =
  'inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-40';
const PRIMARY_BUTTON =
  'inline-flex h-7 items-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40';
const DANGER_BUTTON =
  'inline-flex h-7 items-center gap-1 rounded-lg px-2.5 font-label-md text-label-md text-danger transition-colors hover:bg-danger-soft/50 disabled:opacity-40';

const FIELD_CLASS =
  'h-8 w-full rounded-lg border border-border bg-surface-raised px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function formatClock(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Friendly "最近验证" copy; the exact timestamp stays available in the title tooltip. */
export function formatVerifiedAt(iso: string | undefined, now = Date.now()): string {
  if (iso === undefined) return '尚未验证';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '尚未验证';
  const diff = now - at;
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < 0) return `${new Date(at).toLocaleString('zh-CN', { hour12: false })} 验证`;
  if (diff < minute) return '刚刚验证';
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前验证`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时前验证`;
  const when = new Date(at);
  const today = new Date(now);
  if (sameLocalDay(when, today)) return `今天 ${formatClock(when)} 验证`;
  const yesterday = new Date(now - day);
  if (sameLocalDay(when, yesterday)) return `昨天 ${formatClock(when)} 验证`;
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前验证`;
  return `${when.toLocaleString('zh-CN', { hour12: false })} 验证`;
}

function parseDomains(raw: string): string[] {
  const out: string[] = [];
  for (const value of raw.split(/[\n,]/u)) {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === '' || out.includes(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

export function BrowserAccountCard(props: BrowserAccountCardProps) {
  const { account } = props;
  const [editing, setEditing] = useState(false);
  const [alias, setAlias] = useState(account.alias);
  const [description, setDescription] = useState(account.description ?? '');
  const [domains, setDomains] = useState(account.domainBindings.join('\n'));
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const legacyAuto = account.legacyAuto || account.profileKey.startsWith('auto.');
  const statusKey = props.verifying ? 'verifying' : account.status;
  const status = STATUS_COPY[statusKey];
  const referencedWorkflows = account.referencedWorkflows ?? [];
  const pending = account.status === 'pending_login';

  const beginEdit = () => {
    setAlias(account.alias);
    setDescription(account.description ?? '');
    setDomains(account.domainBindings.join('\n'));
    setEditError(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    setEditing(false);
    setEditError(null);
  };

  const saveEdit = async () => {
    const nextAlias = alias.trim();
    if (nextAlias === '') {
      setEditError('请填写账号别名');
      return;
    }
    if (nextAlias.length > 100) {
      setEditError('账号别名不能超过 100 个字符');
      return;
    }
    if (description.length > 500) {
      setEditError('用途备注不能超过 500 个字符');
      return;
    }
    const nextDomains = parseDomains(domains);
    if (nextDomains.length === 0) {
      setEditError('请至少填写一个绑定域');
      return;
    }
    if (nextDomains.length > 50) {
      setEditError('绑定域最多 50 个');
      return;
    }
    if (nextDomains.some((domain) => domain.length > 253)) {
      setEditError('单个域名不能超过 253 个字符');
      return;
    }
    setSaving(true);
    setEditError(null);
    try {
      await props.onSaveMetadata({
        alias: nextAlias,
        description,
        domainBindings: nextDomains,
      });
      setEditing(false);
    } catch (error) {
      setEditError(describeAccountError(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <article className="flex flex-col gap-2 rounded-xl border border-border bg-surface px-4 py-3.5 transition-colors hover:border-accent/60">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h4 className="font-title-md text-title-md text-text-primary">{account.alias}</h4>
            <span
              className={`inline-flex h-5 items-center gap-1.5 rounded px-2 font-mono-sm text-mono-sm font-medium ${status.className}`}
            >
              {statusKey === 'verifying' ? (
                <Icon name="progress_activity" size={12} className="animate-spin" />
              ) : (
                <span className={`h-1.5 w-1.5 rounded-full ${status.dot}`} />
              )}
              {status.label}
            </span>
            {legacyAuto ? (
              <span className="inline-flex h-5 items-center rounded border border-border bg-surface-sunken px-1.5 font-label-sm text-label-sm text-text-secondary">
                自动登录（历史）
              </span>
            ) : null}
          </div>
          <p
            className="truncate font-body-sm text-body-sm text-text-secondary"
            title={account.description ?? undefined}
          >
            {account.description !== undefined && account.description.trim() !== ''
              ? `备注：${account.description}`
              : '备注：未填写'}
          </p>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono-sm text-mono-sm text-text-secondary">
            <span className="truncate" title={account.domainBindings.join(', ')}>
              绑定域：
              {account.domainBindings.length > 0 ? account.domainBindings.join('、') : '（未绑定）'}
            </span>
            <span aria-hidden="true" className="text-text-muted">
              ·
            </span>
            <span title={account.lastVerifiedAt}>
              {formatVerifiedAt(account.lastVerifiedAt)}
            </span>
            <span aria-hidden="true" className="text-text-muted">
              ·
            </span>
            <span>
              {referencedWorkflows.length} 个工作流{pending ? '等待' : '使用'}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {pending ? null : (
            <button
              type="button"
              data-browser-action="verify"
              disabled={props.verifying}
              onClick={props.onVerify}
              className={SECONDARY_BUTTON}
            >
              {props.verifying ? (
                <Icon name="progress_activity" size={13} className="animate-spin" />
              ) : null}
              {props.verifying ? '检测中…' : '检测状态'}
            </button>
          )}
          <button
            type="button"
            data-browser-action="login"
            onClick={props.onLogin}
            className={pending || account.status === 'expired' ? PRIMARY_BUTTON : SECONDARY_BUTTON}
          >
            {pending ? '去登录' : '重新登录'}
          </button>
          <button
            type="button"
            data-browser-action="edit"
            onClick={() => {
              if (editing) cancelEdit();
              else beginEdit();
            }}
            className={SECONDARY_BUTTON}
          >
            {editing ? '收起' : '编辑'}
          </button>
          {pending ? null : (
            <button
              type="button"
              data-browser-action="revoke"
              onClick={props.onRevoke}
              className={DANGER_BUTTON}
            >
              清除登录态
            </button>
          )}
          <button
            type="button"
            data-browser-action="delete"
            onClick={props.onDelete}
            className={DANGER_BUTTON}
          >
            删除
          </button>
        </div>
      </div>

      {props.notice === null ? null : (
        <p
          role="status"
          className={`rounded-lg px-2.5 py-1.5 font-body-sm text-body-sm ${NOTICE_CLASS[props.notice.tone]}`}
        >
          {props.notice.text}
        </p>
      )}

      {editing ? (
        <form
          className="flex flex-col gap-2 rounded-lg border border-border bg-surface-sunken/50 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void saveEdit();
          }}
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-0.5">
              <span className="font-label-sm text-label-sm text-text-primary">账号别名</span>
              <input
                className={FIELD_CLASS}
                value={alias}
                maxLength={100}
                aria-label="账号别名"
                onChange={(event) => setAlias(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="font-label-sm text-label-sm text-text-primary">
                绑定域（逗号或换行分隔）
              </span>
              <textarea
                rows={2}
                value={domains}
                aria-label="绑定域"
                placeholder={'douyin.com\n*.douyin.com'}
                onChange={(event) => setDomains(event.target.value)}
                className="w-full resize-none rounded-lg border border-border bg-surface-raised p-2 font-mono-sm text-mono-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
              />
            </label>
          </div>
          <label className="flex flex-col gap-0.5">
            <span className="font-label-sm text-label-sm text-text-primary">用途备注</span>
            <textarea
              rows={2}
              value={description}
              maxLength={500}
              aria-label="用途备注"
              placeholder="如：日常内容发布与数据采集"
              onChange={(event) => setDescription(event.target.value)}
              className="w-full resize-none rounded-lg border border-border bg-surface-raised p-2 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
            />
          </label>
          <p className="font-body-sm text-body-sm text-text-muted">
            仅可修改别名、用途备注与绑定域；会话标识创建后不可变，登录态只能通过真实交互登录更新。
          </p>
          {editError === null ? null : (
            <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
              {editError}
            </p>
          )}
          <div className="flex justify-end gap-1.5">
            <button type="button" onClick={cancelEdit} className={SECONDARY_BUTTON}>
              取消
            </button>
            <button type="submit" disabled={saving} className={PRIMARY_BUTTON}>
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </form>
      ) : null}
    </article>
  );
}
